import path from "node:path";
import { createWandConsoleLauncher, defaultWandDataDir } from "./ui-launcher.js";
import { createUiPrefsStore, handleUiStateRequest } from "./ui-prefs.js";

export const name = "dsh-azure-wand";
export const version = "1.8.1";

export function resolveWandDataDir(config) {
  const explicit = String(config?.dataDir || "").trim();
  return explicit ? path.resolve(explicit) : defaultWandDataDir();
}

export function createDshWandRuntime(config = {}) {
  const dataDir = resolveWandDataDir(config);
  const prefs = createUiPrefsStore(dataDir);
  const launcher = createWandConsoleLauncher({
    dataDir,
    port: Number(config?.uiPort || config?.port) > 0 ? Number(config?.uiPort || config?.port) : 39782,
    autoOpenBrowser: Boolean(config?.autoOpenBrowser)
  });

  async function ensureConsole() {
    const info = await launcher.ensureRunning();
    if (info?.port) runtime._port = info.port;
    return info;
  }

  const runtime = {
    dataDir,
    prefs,
    launcher,
    _port: 0,
    ensureConsole,
    getState() {
      const running = launcher.isRunning();
      const port = runtime._port || launcher.defaultPort;
      return {
        running,
        pid: launcher.childPid(),
        port,
        url: running ? `http://127.0.0.1:${port}/` : "",
        dataDir
      };
    },
    async ensureRunning() {
      const info = await launcher.ensureRunning();
      runtime._port = info.port;
      return info;
    },
    async dispose() {
      try {
        await launcher.stop();
      } catch {}
    }
  };
  return runtime;
}

export function registerUiStateRoutes(ctx, runtime) {
  const handler = async (req, res) => {
    try {
      await handleUiStateRequest(runtime, runtime.prefs, req, res);
    } catch (err) {
      try {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
      } catch {}
    }
  };

  const register = (webServer) => {
    try {
      if (!webServer) return false;
      if (typeof webServer.register === "function") {
        webServer.register({ kind: "exact", path: "/api/azure-wand/ui-state", handler });
        return true;
      }
      if (typeof webServer.registerRoute === "function") {
        webServer.registerRoute("/api/azure-wand/ui-state", handler);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  // Cordis strict mode: ctx.webServer may be a lazy getter that throws when the
  // service has not been injected yet. Always prefer ctx.inject(["webServer"]).
  if (typeof ctx?.inject === "function") {
    try {
      ctx.inject(["webServer"], (subCtx) => {
        try {
          register(subCtx?.webServer);
        } catch {}
      });
      return;
    } catch {}
  }

  try {
    register(ctx?.webServer);
  } catch {}
}

export function apply(ctx, config) {
  const runtime = createDshWandRuntime(config || {});
  registerUiStateRoutes(ctx, runtime);
  try {
    ctx.effect(() => () => {
      try {
        runtime.dispose();
      } catch {}
    });
  } catch {}
  try {
    ctx.provide?.("azureWand", runtime);
  } catch {}
  return runtime;
}

export default { name, version, apply, registerUiStateRoutes, createDshWandRuntime, resolveWandDataDir };
