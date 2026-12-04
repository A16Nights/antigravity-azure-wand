import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  sanitizeLiveSenseConfig,
  isUrlAllowed,
  isProcessBlocked,
  redactSensitiveText
} from "../lib/live-sense-config.mjs";
import {
  LiveSenseBridge,
  matchTabByUrl,
  fetchBridgeStatus,
  callBridgeReadPage
} from "../lib/live-sense-bridge.mjs";
import { WandStore } from "../lib/wand-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

test("LiveSense config sanitization, strict hostname filtering, and secret redaction", () => {
  const cfg = sanitizeLiveSenseConfig({
    bridgePort: 19988,
    extractMode: "structured",
    pageMaxChars: 24000,
    urlStrategy: "tab_only",
    allowSilentOpenTab: true, // urlStrategy is single source of truth
    domainFilterMode: "blacklist",
    domainRules: ["*bank*", "bank", "secret.internal"]
  });
  assert.equal(cfg.bridgePort, 19988);
  assert.equal(cfg.extractMode, "structured");
  assert.equal(cfg.pageMaxChars, 24000);
  assert.equal(cfg.urlStrategy, "tab_only");
  assert.equal(cfg.allowSilentOpenTab, false);
  assert.ok(cfg.bridgeToken.startsWith("aw_"));

  // Blacklist strict hostname match: never false-positive on path substring /codebank
  assert.equal(isUrlAllowed("https://github.com/A16Nights", cfg).allowed, true);
  assert.equal(isUrlAllowed("https://github.com/codebank/app", cfg).allowed, true);
  assert.equal(isUrlAllowed("https://mybank.example.com/account", cfg).allowed, false);
  assert.equal(isUrlAllowed("https://sub.secret.internal/page", cfg).allowed, false);

  // Whitelist strict hostname & boundary-checked URL/path prefix match
  const wl = sanitizeLiveSenseConfig({
    domainFilterMode: "whitelist",
    domainRules: ["github.com", "*.bilibili.com", "https://docs.example.com", "myorg.example.org/team"]
  });
  assert.equal(isUrlAllowed("https://github.com/test", wl).allowed, true);
  assert.equal(isUrlAllowed("https://www.bilibili.com/video/BV123", wl).allowed, true);
  assert.equal(isUrlAllowed("https://evil.com/?r=github.com", wl).allowed, false);
  assert.equal(isUrlAllowed("https://evil.com/github.com", wl).allowed, false);
  assert.equal(isUrlAllowed("https://docs.example.com/guide", wl).allowed, true);
  assert.equal(isUrlAllowed("https://docs.example.com.evil.com/phish", wl).allowed, false);
  assert.equal(isUrlAllowed("https://myorg.example.org/team/repo", wl).allowed, true);
  assert.equal(isUrlAllowed("https://myorg.example.org/team-evil/repo", wl).allowed, false);
  assert.equal(isUrlAllowed("https://example.com", wl).allowed, false);

  assert.equal(isProcessBlocked("KeePassXC.exe", cfg), true);
  assert.equal(isProcessBlocked("msedge.exe", cfg), false);

  const redacted = redactSensitiveText(
    "Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456 sk-1234567890abcdef12345 aw_0123456789abcdef0123456789abcdef https://example.com/?access_token=secret12345678 AKIAIOSFODNN7EXAMPLE",
    true
  );
  assert.ok(!redacted.includes("eyJhbGciOi"));
  assert.ok(!redacted.includes("sk-1234567890"));
  assert.ok(!redacted.includes("aw_0123456789"));
  assert.ok(!redacted.includes("secret12345678"));
  assert.ok(!redacted.includes("AKIAIOSFODNN7EXAMPLE"));
  assert.ok(redacted.includes("[REDACTED]"));
});

test("matchTabByUrl prevents site homepage from swallowing subpath URLs", () => {
  const tabs = [
    { id: 1, url: "https://github.com/" },
    { id: 2, url: "https://example.com/docs/intro?lang=zh" },
    { id: 3, url: "https://example.com/app" }
  ];
  assert.equal(matchTabByUrl(tabs, "https://github.com/A16Nights/antigravity-azure-wand/issues/42"), null);
  assert.equal(matchTabByUrl(tabs, "https://example.com/apple"), null);
  assert.equal(matchTabByUrl(tabs, "https://example.com/docs/intro#section-1")?.id, 2);
  assert.equal(matchTabByUrl(tabs, "https://github.com/")?.id, 1);
});

test("LiveSenseBridge blocks Origin: null, evil origins, and enforces /local/* token isolation", async () => {
  const cfg = sanitizeLiveSenseConfig({
    bridgePort: 0,
    bridgeAuthRequired: false,
    bridgeToken: "aw_local_isolation_token_99999999"
  });
  const bridge = new LiveSenseBridge(() => cfg);
  const started = await bridge.start(0);
  assert.equal(started.ok, true);
  const base = `http://127.0.0.1:${started.port}`;

  try {
    // 1. Origin: null and evil.com must be rejected with 403 and no wildcard ACAO
    for (const badOrigin of ["null", "https://evil.com"]) {
      const r1 = await fetch(`${base}/local/status`, { headers: { Origin: badOrigin } });
      assert.equal(r1.status, 403);
      assert.notEqual(r1.headers.get("access-control-allow-origin"), "*");

      const r2 = await fetch(`${base}/local/read-page`, {
        method: "POST",
        headers: { Origin: badOrigin, "Content-Type": "application/json" },
        body: "{}"
      });
      assert.equal(r2.status, 403);
      assert.notEqual(r2.headers.get("access-control-allow-origin"), "*");

      const r3 = await fetch(`${base}/bridge/heartbeat`, {
        method: "POST",
        headers: { Origin: badOrigin, "Content-Type": "application/json" },
        body: "{}"
      });
      assert.equal(r3.status, 403);
      assert.notEqual(r3.headers.get("access-control-allow-origin"), "*");
    }

    // 2. Any browser extension origin cannot call /local/*
    const extLocal = await fetch(`${base}/local/status`, {
      headers: { Origin: "chrome-extension://abcdefghijklmnop", "X-Wand-Bridge-Token": cfg.bridgeToken }
    });
    assert.equal(extLocal.status, 403);

    // 3. /local/* requires token even when bridgeAuthRequired is false
    const noTok = await fetch(`${base}/local/status`);
    assert.equal(noTok.status, 401);

    const okTok = await fetch(`${base}/local/status`, {
      headers: { "X-Wand-Bridge-Token": cfg.bridgeToken }
    });
    assert.equal(okTok.status, 200);
  } finally {
    await bridge.stop();
  }
});

test("LiveSenseBridge end-to-end read, URL/meta/links redaction, and post-redirect blacklist guard", async () => {
  const cfg = sanitizeLiveSenseConfig({
    bridgePort: 0,
    bridgeAuthRequired: true,
    bridgeToken: "aw_test_token_1234567890abcdef1234",
    urlStrategy: "silent_open_if_missing",
    redactSecrets: true
  });
  const bridge = new LiveSenseBridge(() => cfg);
  const started = await bridge.start(0);
  assert.equal(started.ok, true);
  cfg.bridgePort = started.port;

  try {
    const base = `http://127.0.0.1:${started.port}`;
    const extHeaders = {
      "Content-Type": "application/json",
      "X-Wand-Bridge-Token": cfg.bridgeToken
    };

    // 1. Extension heartbeat
    const hbRes = await fetch(`${base}/bridge/heartbeat`, {
      method: "POST",
      headers: extHeaders,
      body: JSON.stringify({
        browser: { name: "Microsoft Edge", extensionVersion: "1.0.0" },
        tabs: [
          { id: 101, windowId: 1, title: "Antigravity Docs", url: "https://example.com/docs/intro", active: true },
          { id: 102, windowId: 1, title: "Bank Portal", url: "https://mybank.example.com/home", active: false }
        ]
      })
    });
    assert.equal(hbRes.status, 200);

    const status = await fetchBridgeStatus(cfg);
    assert.equal(status.ok, true);
    assert.equal(status.connected, true);
    assert.equal(status.tabCount, 2);

    // 2. Read live tab + verify url/meta/links/content redaction
    const poll1 = fetch(`${base}/bridge/poll`, { headers: extHeaders }).then((r) => r.json());
    const read1 = callBridgeReadPage(cfg, { url: "https://example.com/docs/intro#top" });

    const polled1 = await poll1;
    assert.equal(polled1.command.type, "read_tab");
    assert.equal(polled1.command.tabId, 101);

    await fetch(`${base}/bridge/result`, {
      method: "POST",
      headers: extHeaders,
      body: JSON.stringify({
        requestId: polled1.command.requestId,
        ok: true,
        data: {
          tabId: 101,
          title: "Docs aw_0123456789abcdef0123456789abcdef",
          url: "https://example.com/docs/intro?access_token=secret12345678",
          selection: "选中文本",
          content: "正文包含 sk-1234567890abcdef123456",
          meta: { description: "token=my_secret_value_12345" },
          links: [{ text: "Link", href: "https://example.com/cb?token=xyz987654321" }]
        }
      })
    });

    const pageRes = await read1;
    assert.equal(pageRes.ok, true);
    assert.equal(pageRes.source, "browser_live_tab");
    assert.ok(!pageRes.title.includes("aw_0123456789"));
    assert.ok(!pageRes.url.includes("secret12345678"));
    assert.ok(!pageRes.content.includes("sk-1234567890"));
    assert.ok(!pageRes.meta.description.includes("my_secret_value_12345"));
    assert.ok(!pageRes.links[0].href.includes("xyz987654321"));

    // 3. open_and_read redirect to blacklisted domain must be blocked
    const poll2 = fetch(`${base}/bridge/poll`, { headers: extHeaders }).then((r) => r.json());
    const read2 = callBridgeReadPage(cfg, { url: "https://short.example.com/go-pay" });

    const polled2 = await poll2;
    assert.equal(polled2.command.type, "open_and_read");

    await fetch(`${base}/bridge/result`, {
      method: "POST",
      headers: extHeaders,
      body: JSON.stringify({
        requestId: polled2.command.requestId,
        ok: true,
        data: {
          tabId: 205,
          title: "Bank Login",
          url: "https://mybank.example.com/login",
          content: "sensitive banking data"
        }
      })
    });

    const redirected = await read2;
    assert.equal(redirected.ok, false);
    assert.equal(redirected.blocked, true);

    // 4. Direct blacklisted domain check
    const blocked = await callBridgeReadPage(cfg, { url: "https://mybank.example.com/home" });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.blocked, true);
  } finally {
    await bridge.stop();
  }
});

test("MCP sense server enforces disabled channel toggles and handles cross-platform processes", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "azure-wand-sense-mcp-"));
  try {
    const store = new WandStore(tmpDir);
    store.ensureInitialized();
    store.updateConfig({
      liveSense: {
        clipboardEnabled: false,
        browserBridgeEnabled: false,
        explorerEnabled: false,
        contextIncludeForegroundText: false
      }
    });

    const input = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "live_sense_read_app", arguments: { mode: "processes" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "live_sense_context", arguments: { includeClipboard: true, includeExplorer: true } } })
    ].join("\n") + "\n";

    const out = spawnSync(process.execPath, [path.join(ROOT_DIR, "mcp-sense.mjs")], {
      input,
      encoding: "utf8",
      env: { ...process.env, AZURE_WAND_DATA_DIR: tmpDir },
      timeout: 15000
    });
    assert.equal(out.status, 0, out.stderr);
    const msgs = out.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const byId = (id) => msgs.find((m) => m.id === id);
    assert.equal(byId(1).result.serverInfo.name, "azure-wand-sense");
    const toolNames = byId(2).result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      "live_sense_context",
      "live_sense_browser_tabs",
      "live_sense_read_page",
      "live_sense_read_app"
    ]);

    const procPayload = JSON.parse(byId(3).result.content[0].text);
    if (process.platform === "win32") {
      assert.equal(procPayload.ok, true);
      assert.ok(Array.isArray(procPayload.apps));
    } else {
      assert.equal(procPayload.ok, false);
      assert.match(String(procPayload.error || ""), /Windows/i);
    }

    // Even when includeClipboard/includeExplorer are explicitly true, disabled panel toggles must win
    const ctxPayload = JSON.parse(byId(4).result.content[0].text);
    assert.equal(ctxPayload.ok, true);
    assert.equal(ctxPayload.clipboard, undefined);
    assert.equal(ctxPayload.explorer, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
