import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import {
  UI_PREFS_FILE,
  DEFAULT_UI_PREFS,
  createUiPrefsStore,
  handleUiStateRequest
} from "../dsh/ui-prefs.js";
import { createWandConsoleLauncher, defaultWandDataDir } from "../dsh/ui-launcher.js";
import { registerUiStateRoutes, apply, name, version, createDshWandRuntime, resolveWandDataDir } from "../dsh/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mockRes() {
  return {
    statusCode: 0,
    body: "",
    headers: {},
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers || {};
    },
    end(chunk) {
      if (chunk) this.body += chunk;
    },
    json() {
      return JSON.parse(this.body);
    }
  };
}

function mockReq({ method = "GET", body = "" } = {}) {
  const req = {
    method,
    destroyed: false,
    _handlers: {},
    on(event, cb) {
      this._handlers[event] = cb;
      return this;
    },
    destroy() {
      this.destroyed = true;
    }
  };
  setImmediate(() => {
    if (body) req._handlers.data?.(Buffer.from(body, "utf8"));
    req._handlers.end?.();
  });
  return req;
}

function requestJson(port, pathname, { method = "GET", body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      { host: "127.0.0.1", port, path: pathname, method, headers: payload ? { "Content-Type": "application/json" } : {} },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode, text: raw });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test("dsh-adapter: ui-prefs defaults, persistence and corrupt-file fallback", () => {
  const dir = tmpDir("dsh-prefs-");
  const store = createUiPrefsStore(dir);
  assert.equal(path.basename(store.filePath), UI_PREFS_FILE);
  assert.deepEqual(store.read(), { ...DEFAULT_UI_PREFS });

  const saved = store.write({ showInSidebar: false });
  assert.equal(saved.showInSidebar, false);
  assert.equal(saved.showInRightSidebar, true);

  const store2 = createUiPrefsStore(dir);
  assert.deepEqual(store2.read(), { showInSidebar: false, showInRightSidebar: true });

  fs.writeFileSync(store.filePath, "{ not json !!!", "utf8");
  const store3 = createUiPrefsStore(dir);
  assert.deepEqual(store3.read(), { ...DEFAULT_UI_PREFS });

  fs.writeFileSync(store.filePath, JSON.stringify({ showInSidebar: "yes", showInRightSidebar: false }), "utf8");
  const store4 = createUiPrefsStore(dir);
  assert.deepEqual(store4.read(), { showInSidebar: true, showInRightSidebar: false });
});

test("dsh-adapter: ui-state GET / ensure / POST validation / 405", async () => {
  const dir = tmpDir("dsh-state-");
  const prefs = createUiPrefsStore(dir);
  let ensureCalls = 0;
  const runtime = {
    prefs,
    ensureConsole: async () => {
      ensureCalls += 1;
      return { port: 39782 };
    },
    getState: () => ({ running: true, url: "http://127.0.0.1:39782/", port: 39782, dataDir: dir })
  };

  let res = mockRes();
  await handleUiStateRequest(runtime, prefs, mockReq(), res, new URL("http://x/api/azure-wand/ui-state"));
  assert.equal(res.statusCode, 200);
  let data = res.json();
  assert.equal(data.ok, true);
  assert.equal(data.running, true);
  assert.equal(data.port, 39782);
  assert.equal(data.dataDir, dir);
  assert.equal(ensureCalls, 0);

  res = mockRes();
  await handleUiStateRequest(runtime, prefs, mockReq(), res, new URL("http://x/api/azure-wand/ui-state?ensure=1"));
  assert.equal(res.statusCode, 200);
  assert.equal(ensureCalls, 1);

  res = mockRes();
  await handleUiStateRequest(
    runtime,
    prefs,
    mockReq({ method: "POST", body: JSON.stringify({ showInSidebar: false }) }),
    res,
    new URL("http://x/api/azure-wand/ui-state")
  );
  assert.equal(res.statusCode, 200);
  data = res.json();
  assert.equal(data.showInSidebar, false);
  assert.deepEqual(prefs.read(), { showInSidebar: false, showInRightSidebar: true });

  res = mockRes();
  await handleUiStateRequest(
    runtime,
    prefs,
    mockReq({ method: "POST", body: JSON.stringify({ showInSidebar: "nope" }) }),
    res,
    new URL("http://x/api/azure-wand/ui-state")
  );
  assert.equal(res.statusCode, 400);

  res = mockRes();
  await handleUiStateRequest(runtime, prefs, mockReq({ method: "GET", url: "/api/azure-wand/ui-state" }), res);
  assert.equal(res.statusCode, 200, "未传 url 参数时也应从 req.url 解析且不报 500");

  res = mockRes();
  const nonUrlThirdArg = { params: {}, next: () => {} };
  await handleUiStateRequest(
    runtime,
    prefs,
    Object.assign(mockReq({ method: "GET" }), { url: "/api/azure-wand/ui-state?ensure=1" }),
    res,
    nonUrlThirdArg
  );
  assert.equal(res.statusCode, 200, "DSH 传入非 URL 第三参数时应自动从 req.url 解析且不报 500");
  assert.equal(ensureCalls, 2);

  res = mockRes();
  await handleUiStateRequest(runtime, prefs, mockReq({ method: "DELETE" }), res, new URL("http://x/api/azure-wand/ui-state"));
  assert.equal(res.statusCode, 405);
});

test("dsh-adapter: strict Cordis getter regression for registerUiStateRoutes", () => {
  const strictCtx = {};
  Object.defineProperty(strictCtx, "webServer", {
    get() {
      throw new Error("cannot get webServer without inject");
    }
  });
  assert.throws(() => strictCtx.webServer, /without inject/);

  const runtime = createDshWandRuntime({ dataDir: tmpDir("dsh-strict-"), port: 39899 });
  const registered = [];
  strictCtx.inject = (deps, callback) => {
    assert.deepEqual(deps, ["webServer"]);
    callback({ webServer: { register: (def) => registered.push({ p: def.path, kind: def.kind, h: typeof def.handler }) } });
  };
  assert.doesNotThrow(() => registerUiStateRoutes(strictCtx, runtime));
  assert.equal(registered.length, 1);
  assert.equal(registered[0].p, "/api/azure-wand/ui-state");
  assert.equal(registered[0].kind, "exact");

  // 无 inject 时安全 try/catch 直读 webServer（getter 抛错也零报错）
  const noopCtx = {};
  Object.defineProperty(noopCtx, "webServer", {
    get() {
      throw new Error("cannot get webServer without inject");
    }
  });
  assert.doesNotThrow(() => registerUiStateRoutes(noopCtx, runtime));
});

test("dsh-adapter: ui-launcher boots sidecars/wand/server.mjs standalone and releases the port", { timeout: 60000 }, async () => {
  const dir = tmpDir("dsh-launch-");
  const launcher = createWandConsoleLauncher({ dataDir: dir, port: 39882 });
  assert.equal(launcher.defaultPort, 39882);
  assert.equal(typeof defaultWandDataDir(), "string");

  const info = await launcher.ensureRunning();
  assert.ok(info.port >= 39882 && info.port < 39882 + 20, `unexpected port ${info.port}`);
  assert.equal(launcher.isRunning(), true);

  const root = await requestJson(info.port, "/");
  assert.equal(root.status, 200);
  assert.ok(root.text.length > 0);
  const health = await requestJson(info.port, "/healthz");
  assert.equal(health.status, 200);
  assert.equal(JSON.parse(health.text).ok, true);

  const concurrent = await Promise.all([launcher.ensureRunning(), launcher.ensureRunning()]);
  assert.equal(concurrent[0].port, concurrent[1].port);

  await launcher.stop();
  assert.equal(launcher.isRunning(), false);
  await new Promise((r) => setTimeout(r, 300));
  const after = await requestJson(info.port, "/healthz").catch(() => null);
  assert.equal(after, null, "port should be released after stop()");
});

test("dsh-adapter: client.js registers all DSH slots via node:vm without errors", () => {
  const registeredSlots = [];
  const registeredRightTabs = [];
  let loaded = null;
  const sandbox = {
    console,
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, ...DEFAULT_UI_PREFS, dataDir: "/tmp" }) }),
    window: {
      open() {},
      __ModuleLoader__: {
        load(def) {
          loaded = def;
        }
      }
    },
    setTimeout
  };
  vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(ROOT_DIR, "dsh", "client.js"), "utf8");
  vm.runInContext(code, sandbox, { filename: "dsh/client.js" });

  assert.ok(loaded, "__ModuleLoader__.load should have been invoked");
  assert.equal(loaded.id, "dsh-azure-wand");
  const mod = loaded.factory((dep) => {
    if (dep === "react") return { createElement: () => ({}), useState: (v) => [v, () => {}], useEffect: () => {}, useCallback: (f) => f };
    throw new Error(`unexpected dep: ${dep}`);
  });
  assert.equal(typeof mod.apply, "function");
  assert.deepEqual(Array.from(mod.inject), ["slots"]);
  assert.equal(mod.name, "dsh-azure-wand");

  const dispose = mod.apply({
    inject(deps, cb) {
      if (deps.includes("sidebarRightTabs")) {
        cb({ sidebarRightTabs: { register: (def) => { registeredRightTabs.push(def); return () => {}; } } });
      }
    },
    slots: {
      inject(_name, cb) { return cb(); },
      register(meta) { registeredSlots.push(meta.name); return () => {}; }
    }
  });
  for (const expected of [
    "main",
    "sidebar.panellist",
    "sidebar.right.pane.tab",
    "sidebar.right.pane.tab.title",
    "plugins.bundle.config"
  ]) {
    assert.ok(registeredSlots.includes(expected), `missing slot ${expected}`);
  }
  assert.ok(registeredRightTabs.some((t) => t.id === "azure-wand-console"), "missing sidebarRightTabs registration");
  if (typeof dispose === "function") dispose();
});

test("dsh-adapter: versions unified at 1.8.1 and server.mjs has IS_STANDALONE guard", () => {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
  const plugin = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "plugin.json"), "utf8"));
  const dshPkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "dsh", "package.json"), "utf8"));
  assert.equal(rootPkg.version, "1.8.1");
  assert.equal(plugin.version, "1.8.1");
  assert.equal(dshPkg.version, "1.8.1");
  assert.equal(dshPkg.name, "dsh-azure-wand");
  assert.equal(version, "1.8.1");
  assert.equal(name, "dsh-azure-wand");
  assert.equal(resolveWandDataDir({ dataDir: "/tmp/x" }), path.resolve("/tmp/x"));

  const server = fs.readFileSync(path.join(ROOT_DIR, "sidecars", "wand", "server.mjs"), "utf8");
  assert.match(server, /const IS_STANDALONE = process\.env\.WAND_STANDALONE === "1";/);
  assert.match(server, /if \(!IS_STANDALONE\) registerSidecarRuntime\(/);
  assert.match(server, /IS_STANDALONE \? html : injectSidebarToggleWidget\(html, PLUGIN_ID\)/);

  // apply() 注册 effect 与 provide，并返回 runtime
  const effects = [];
  const provides = [];
  const runtime = apply(
    {
      effect: (fn) => effects.push(fn),
      provide: (key, value) => provides.push({ key, value })
    },
    { dataDir: tmpDir("dsh-apply-"), port: 39898 }
  );
  assert.equal(typeof runtime.ensureRunning, "function");
  assert.equal(effects.length, 1);
  assert.equal(provides[0].key, "azureWand");
});
