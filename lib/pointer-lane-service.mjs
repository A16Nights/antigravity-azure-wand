import { spawn, execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { normalizePointerLaneConfig } from "./pointer-lane-config.mjs";

// Split quoted arguments without shell expansion, preserving Windows path separators.
function argv(command) {
  const args = [];
  let quote = "", word = "", active = false;
  for (const ch of command) {
    if (quote) {
      if (quote === ch) quote = "";
      else word += ch;
    } else if (/\s/.test(ch)) {
      if (active) args.push(word);
      word = "";
      active = false;
    } else {
      active = true;
      if (ch === '"' || ch === "'") quote = ch;
      else word += ch;
    }
  }
  if (quote) throw new Error("startCommand 引号未闭合");
  if (active) args.push(word);
  return args;
}

async function probe(cfg, fetchImpl, limit = 1200) {
  try {
    const response = await fetchImpl(cfg.healthUrl, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(Math.min(limit, cfg.timeoutMs))
    });
    await response.body?.cancel?.();
    return response.ok;
  } catch { return false; }
}

function taskkill(pid, force) {
  return new Promise(resolve => {
    const args = ["/PID", String(pid), "/T"];
    if (force) args.push("/F");
    execFile("taskkill.exe", args, { windowsHide: true, timeout: 2000 }, () => resolve());
  });
}

export class PointerLaneServiceManager {
  #child = null;
  #cfg = normalizePointerLaneConfig().localDexter;
  #started = null;
  #used = null;
  #error = "";
  #timer;
  #queue = Promise.resolve();
  #count = 0;
  get inflightCount() { return this.#count; }

  #serialize(fn) {
    const result = this.#queue.then(fn);
    this.#queue = result.catch(() => {});
    return result;
  }

  #configure(cfg) {
    if (cfg) this.#cfg = normalizePointerLaneConfig({ localDexter: cfg.localDexter ?? cfg }).localDexter;
    this.#schedule();
    return this.#cfg;
  }

  #remaining() {
    if (!this.#child || this.#count || !this.#cfg.idleReleaseEnabled) return null;
    return Math.max(0, this.#used + this.#cfg.idleReleaseSeconds * 1000 - Date.now());
  }

  #schedule() {
    clearTimeout(this.#timer);
    const delay = this.#remaining();
    if (delay !== null) this.#timer = setTimeout(() => {
      // Recheck after queueing: another request may have arrived during startup.
      this.stop(true).catch(() => { this.#error = "空闲卸载失败"; });
    }, delay).unref();
  }

  beginRequest(cfg) {
    this.#count++;
    this.#used = Date.now();
    this.#configure(cfg);
  }

  endRequest() {
    if (!this.#count) return;
    this.#count--;
    this.#used = Date.now();
    this.#schedule();
  }

  async status(cfg, fetchImpl = globalThis.fetch) {
    const local = this.#configure(cfg);
    const healthy = await probe(local, fetchImpl);
    const remaining = this.#remaining();
    return {
      running: Boolean(this.#child) || healthy, pid: this.#child?.pid ?? null,
      managedByUs: Boolean(this.#child), healthy,
      startedAt: this.#started, lastUsedAt: this.#used,
      idleReleaseEnabled: local.idleReleaseEnabled, idleReleaseSeconds: local.idleReleaseSeconds,
      idleRemainingSec: remaining === null ? null : Math.ceil(remaining / 1000), lastError: this.#error
    };
  }

  start(cfg, fetchImpl = globalThis.fetch) {
    return this.#serialize(async () => {
      const local = this.#configure(cfg);
      const fail = detail => {
        this.#error = detail;
        return { ok: false, pid: this.#child?.pid ?? null, detail };
      };
      if (await probe(local, fetchImpl)) {
        this.#error = "";
        return { ok: true, pid: this.#child?.pid ?? null, detail: "本地服务已就绪" };
      }
      if (!this.#child) {
        if (!local.startCommand) return fail("本地服务不可用，请配置 startCommand 或手动启动 Dexter");
        const env = { ...process.env };
        delete env.AZURE_WAND_POINTER_API_KEY;
        let child;
        try {
          const [file, ...args] = argv(local.startCommand);
          child = spawn(file, args, { cwd: local.cwd || undefined, env, shell: false, windowsHide: true, stdio: "ignore" });
        } catch { return fail("无法启动 Dexter，请检查 startCommand 和 cwd"); }
        this.#child = child;
        this.#started = this.#used = Date.now();
        this.#error = "";
        child.on("error", error => { if (this.#child === child) this.#error = `启动或管理进程失败：${error.code ?? "未知错误"}`; });
        child.once("close", code => {
          if (this.#child !== child) return;
          this.#child = null;
          this.#started = null;
          clearTimeout(this.#timer);
          if (code && !this.#error) this.#error = `Dexter 退出，代码 ${code}`;
        });
      }
      const deadline = Date.now() + Math.min(local.timeoutMs, 5000);
      while (this.#child && Date.now() < deadline) {
        await sleep(100);
        if (this.#child && await probe(local, fetchImpl, 500) && this.#child) {
          this.#used = Date.now();
          this.#schedule();
          this.#error = "";
          return { ok: true, pid: this.#child.pid, detail: "本地服务已就绪" };
        }
      }
      this.#schedule();
      return fail(this.#child ? "Dexter 启动后尚未通过健康检查" : this.#error || "Dexter 启动后已退出");
    });
  }

  stop(idleOnly = false) {
    return this.#serialize(async () => {
      const child = this.#child;
      if (!child) return { ok: true, detail: "没有托管进程" };
      if (idleOnly && this.#remaining() !== 0) {
        this.#schedule();
        return { ok: false, detail: "未达到空闲释放条件" };
      }
      clearTimeout(this.#timer);
      for (const force of [false, true]) {
        if (this.#child !== child) break;
        if (process.platform === "win32") await taskkill(child.pid, force);
        else child.kill(force ? "SIGKILL" : "SIGTERM");
        for (let i = 0; i < 20 && this.#child === child; i++) await sleep(50);
      }
      const ok = this.#child !== child;
      this.#error = ok ? "" : "无法停止托管进程";
      return { ok, detail: this.#error || "托管进程已停止" };
    });
  }
}

const manager = new PointerLaneServiceManager();
export function getPointerServiceManager() { return manager; }
