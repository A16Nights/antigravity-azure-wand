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
import { LiveSenseBridge, matchTabByUrl, fetchBridgeStatus, callBridgeReadPage } from "../lib/live-sense-bridge.mjs";
import { WandStore } from "../lib/wand-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

test("LiveSense config sanitization, domain/process filtering, and secret redaction", () => {
  const cfg = sanitizeLiveSenseConfig({
    bridgePort: 19988,
    extractMode: "structured",
    pageMaxChars: 24000,
    domainFilterMode: "blacklist",
    domainRules: ["*bank*", "secret.internal"]
  });
  assert.equal(cfg.bridgePort, 19988);
  assert.equal(cfg.extractMode, "structured");
  assert.equal(cfg.pageMaxChars, 24000);
  assert.ok(cfg.bridgeToken.startsWith("aw_"));

  assert.equal(isUrlAllowed("https://github.com/A16Nights", cfg).allowed, true);
  assert.equal(isUrlAllowed("https://mybank.example.com/account", cfg).allowed, false);
  assert.equal(isUrlAllowed("https://sub.secret.internal/page", cfg).allowed, false);

  const wl = sanitizeLiveSenseConfig({
    domainFilterMode: "whitelist",
    domainRules: ["github.com", "*.bilibili.com"]
  });
  assert.equal(isUrlAllowed("https://github.com/test", wl).allowed, true);
  assert.equal(isUrlAllowed("https://www.bilibili.com/video/BV123", wl).allowed, true);
  assert.equal(isUrlAllowed("https://example.com", wl).allowed, false);

  assert.equal(isProcessBlocked("KeePassXC.exe", cfg), true);
  assert.equal(isProcessBlocked("msedge.exe", cfg), false);

  const redacted = redactSensitiveText("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456 and key sk-1234567890abcdef12345", true);
  assert.ok(!redacted.includes("eyJhbGciOi"));
  assert.ok(!redacted.includes("sk-1234567890"));
  assert.ok(redacted.includes("[REDACTED]"));
});

test("LiveSenseBridge end-to-end heartbeat, long-poll, URL match, and page read", async () => {
  const cfg = sanitizeLiveSenseConfig({
    bridgePort: 19876,
    bridgeAuthRequired: true,
    bridgeToken: "aw_test_token_123456",
    redactSecrets: true
  });
  const bridge = new LiveSenseBridge(() => cfg);
  const started = await bridge.start(0);
  assert.equal(started.ok, true);
  cfg.bridgePort = started.port;

  try {
    const base = `http://127.0.0.1:${started.port}`;
    const headers = {
      "Content-Type": "application/json",
      "X-Wand-Bridge-Token": cfg.bridgeToken
    };

    // 1. Extension heartbeat
    const hbRes = await fetch(`${base}/bridge/heartbeat`, {
      method: "POST",
      headers,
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
    assert.equal(matchTabByUrl(status.tabs, "https://example.com/docs/intro#section-1")?.id, 101);

    // 2. Start simulated extension long-poll & answer read command
    const pollPromise = fetch(`${base}/bridge/poll`, { headers }).then((r) => r.json());
    const readPromise = callBridgeReadPage(cfg, { url: "https://example.com/docs/intro#top" });

    const polled = await pollPromise;
    assert.equal(polled.ok, true);
    assert.equal(polled.command.type, "read_tab");
    assert.equal(polled.command.tabId, 101);

    await fetch(`${base}/bridge/result`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        requestId: polled.command.requestId,
        ok: true,
        data: {
          tabId: 101,
          title: "Antigravity Docs",
          url: "https://example.com/docs/intro",
          selection: "选中文本",
          content: "正文内容，包含测试密钥 sk-1234567890abcdef123456"
        }
      })
    });

    const pageRes = await readPromise;
    assert.equal(pageRes.ok, true);
    assert.equal(pageRes.source, "browser_live_tab");
    assert.equal(pageRes.selection, "选中文本");
    assert.ok(pageRes.content.includes("[REDACTED]"));
    assert.ok(!pageRes.content.includes("sk-1234567890"));

    // 3. Blocked domain check
    const blocked = await callBridgeReadPage(cfg, { url: "https://mybank.example.com/home" });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.blocked, true);
  } finally {
    await bridge.stop();
  }
});

test("MCP sense server advertises 4 live_sense tools and reads active Windows processes", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "azure-wand-sense-mcp-"));
  try {
    const store = new WandStore(tmpDir);
    store.ensureInitialized();

    const input = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "live_sense_read_app", arguments: { mode: "processes" } } })
    ].join("\n") + "\n";

    const out = spawnSync(process.execPath, [path.join(ROOT_DIR, "mcp-sense.mjs")], {
      input,
      encoding: "utf8",
      env: { ...process.env, AZURE_WAND_DATA_DIR: tmpDir },
      timeout: 15000
    });
    assert.equal(out.status, 0, out.stderr);
    const msgs = out.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(msgs[0].result.serverInfo.name, "azure-wand-sense");
    const toolNames = msgs[1].result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      "live_sense_context",
      "live_sense_browser_tabs",
      "live_sense_read_page",
      "live_sense_read_app"
    ]);
    const procPayload = JSON.parse(msgs[2].result.content[0].text);
    assert.equal(procPayload.ok, true);
    assert.ok(Array.isArray(procPayload.apps));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
