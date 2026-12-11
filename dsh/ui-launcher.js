import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, "..", "sidecars", "wand", "server.mjs");

export function defaultWandDataDir() {
  return process.env.AZURE_WAND_DATA_DIR || path.join(os.homedir(), ".gemini", "azure-wand");
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.unref();
    probe.on("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => {
      const { port: bound } = probe.address();
      probe.close(() => resolve(bound === port));
    });
  });
}

async function findFreePort(startPort, range = 20) {
  for (let offset = 0; offset < range; offset += 1) {
    const candidate = startPort + offset;
    if (await isPortFree(candidate)) return candidate;
  }
  return 0;
}

function httpOk(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(false);
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createWandConsoleLauncher({ dataDir, port = 39782, autoOpenBrowser = false } = {}) {
  let child = null;
  let starting = null;
  let chosenPort = port;

  function isRunning() {
    return Boolean(child && child.exitCode === null && child.pid);
  }

  function childPid() {
    return isRunning() ? child.pid : 0;
  }

  async function stop() {
    const target = child;
    child = null;
    starting = null;
    if (!target) return;
    if (target.exitCode !== null) return;
    const exited = new Promise((resolve) => target.once("exit", () => resolve()));
    try {
      target.kill();
    } catch {}
    if (process.platform === "win32") {
      try {
        spawnSync("taskkill", ["/PID", String(target.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      } catch {}
    }
    await Promise.race([exited, delay(3000)]);
  }

  async function spawnConsole() {
    if (isRunning()) return;
    chosenPort = await findFreePort(port);
    if (!chosenPort) throw new Error(`No free port found in [${port}, ${port + 20})`);
    const env = {
      ...process.env,
      WAND_STANDALONE: "1",
      PORT: String(chosenPort),
      ...(dataDir ? { AZURE_WAND_DATA_DIR: path.resolve(dataDir) } : {}),
      ANTIGRAVITY_SIDECAR_UI_TOKEN: ""
    };
    child = spawn(process.execPath, [SERVER_PATH], {
      env,
      stdio: "ignore",
      windowsHide: true
    });
    child.on("error", () => {});
    child.unref();
    const healthUrl = `http://127.0.0.1:${chosenPort}/healthz`;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (await httpOk(healthUrl)) return;
      await delay(200);
    }
    throw new Error(`Console failed to become healthy on port ${chosenPort}`);
  }

  async function ensureRunning() {
    if (isRunning()) {
      if (await httpOk(`http://127.0.0.1:${chosenPort}/healthz`)) {
        return { pid: child.pid, port: chosenPort, url: `http://127.0.0.1:${chosenPort}/` };
      }
      await stop();
    }
    if (!starting) {
      starting = spawnConsole().finally(() => {
        starting = null;
      });
    }
    await starting;
    return { pid: childPid(), port: chosenPort, url: `http://127.0.0.1:${chosenPort}/` };
  }

  return { ensureRunning, stop, isRunning, childPid, defaultPort: port };
}
