import crypto from "node:crypto";

export const LIVE_SENSE_DEFAULTS = Object.freeze({
  enabled: true,
  // 4 major perception channels
  browserBridgeEnabled: true,
  browserActEnabled: false,
  includeInteractive: false,
  maxInteractive: 150,
  actTimeoutMs: 6000,
  actDomainAllowlist: [],
  desktopUiaEnabled: true,
  explorerEnabled: true,
  clipboardEnabled: true,

  // Bridge network & auth
  bridgePort: 18876,
  bridgeAuthRequired: false,
  bridgeToken: "",

  // Browser URL resolution & extraction fine-tuning
  urlStrategy: "tab_first_fallback", // tab_first_fallback | tab_only | silent_open_if_missing
  extractMode: "smart", // smart | full_text | structured
  pageMaxChars: 16000,
  includeSelection: true,
  includeLinks: true,
  maxLinks: 40,
  includeTables: true,
  includeFormDrafts: false,
  includeMeta: true,
  skipIncognito: true,
  allowSilentOpenTab: false, // Derived from urlStrategy === "silent_open_if_missing"
  silentOpenWaitMs: 2200,
  flashBadgeOnRead: true,

  // Desktop / Explorer / Clipboard fine-tuning
  uiaMaxDepth: 6,
  desktopMaxChars: 8000,
  clipboardMaxChars: 3000,

  // One-click live_sense_context composition toggles
  contextIncludeBrowser: true,
  contextIncludeBrowserBody: true,
  contextBrowserBodyMaxChars: 4000,
  contextIncludeExplorer: true,
  contextIncludeClipboard: false,
  contextIncludeForegroundText: true,

  // Privacy & filtering
  domainFilterMode: "blacklist", // blacklist | whitelist
  domainRules: [
    "*bank*",
    "*alipay*",
    "*paypal*",
    "*.gov.cn",
    "*1password*",
    "*bitwarden*"
  ],
  processBlacklist: [
    "KeePass",
    "KeePassXC",
    "1Password",
    "Bitwarden",
    "LastPass"
  ],
  redactSecrets: true
});

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeStringList(raw, fallback = [], maxItems = 100) {
  if (raw === undefined || raw === null) return [...fallback];
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\r\n,;]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const s = String(item || "").trim();
    if (!s || s.length > 160) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function generateBridgeToken() {
  return `aw_${crypto.randomBytes(18).toString("hex")}`;
}

export function sanitizeLiveSenseConfig(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const merged = { ...LIVE_SENSE_DEFAULTS, ...src };
  const token = String(merged.bridgeToken || "").trim().slice(0, 96) || generateBridgeToken();

  // Single source of truth for urlStrategy (backward-compatible with legacy allowSilentOpenTab)
  let urlStrategy = ["tab_first_fallback", "tab_only", "silent_open_if_missing"].includes(src.urlStrategy)
    ? src.urlStrategy
    : (src.urlStrategy === undefined && src.allowSilentOpenTab === true
      ? "silent_open_if_missing"
      : (["tab_first_fallback", "tab_only", "silent_open_if_missing"].includes(merged.urlStrategy)
        ? merged.urlStrategy
        : LIVE_SENSE_DEFAULTS.urlStrategy));
  const allowSilentOpenTab = urlStrategy === "silent_open_if_missing";

  return {
    enabled: merged.enabled !== false,
    browserBridgeEnabled: merged.browserBridgeEnabled !== false,
    browserActEnabled: merged.browserActEnabled === true,
    includeInteractive: merged.includeInteractive === true,
    maxInteractive: clampInt(merged.maxInteractive, 10, 400, LIVE_SENSE_DEFAULTS.maxInteractive),
    actTimeoutMs: clampInt(merged.actTimeoutMs, 1000, 20000, LIVE_SENSE_DEFAULTS.actTimeoutMs),
    actDomainAllowlist: normalizeStringList(merged.actDomainAllowlist, [], 120),
    desktopUiaEnabled: merged.desktopUiaEnabled !== false,
    explorerEnabled: merged.explorerEnabled !== false,
    clipboardEnabled: merged.clipboardEnabled !== false,

    bridgePort: clampInt(merged.bridgePort, 1024, 65535, LIVE_SENSE_DEFAULTS.bridgePort),
    bridgeAuthRequired: Boolean(merged.bridgeAuthRequired),
    bridgeToken: token,

    urlStrategy,
    extractMode: ["smart", "full_text", "structured"].includes(merged.extractMode)
      ? merged.extractMode
      : LIVE_SENSE_DEFAULTS.extractMode,
    pageMaxChars: clampInt(merged.pageMaxChars, 1000, 80000, LIVE_SENSE_DEFAULTS.pageMaxChars),
    includeSelection: merged.includeSelection !== false,
    includeLinks: merged.includeLinks !== false,
    maxLinks: clampInt(merged.maxLinks, 5, 200, LIVE_SENSE_DEFAULTS.maxLinks),
    includeTables: merged.includeTables !== false,
    includeFormDrafts: Boolean(merged.includeFormDrafts),
    includeMeta: merged.includeMeta !== false,
    skipIncognito: merged.skipIncognito !== false,
    allowSilentOpenTab,
    silentOpenWaitMs: clampInt(merged.silentOpenWaitMs, 500, 12000, LIVE_SENSE_DEFAULTS.silentOpenWaitMs),
    flashBadgeOnRead: merged.flashBadgeOnRead !== false,

    uiaMaxDepth: clampInt(merged.uiaMaxDepth, 2, 12, LIVE_SENSE_DEFAULTS.uiaMaxDepth),
    desktopMaxChars: clampInt(merged.desktopMaxChars, 500, 40000, LIVE_SENSE_DEFAULTS.desktopMaxChars),
    clipboardMaxChars: clampInt(merged.clipboardMaxChars, 200, 20000, LIVE_SENSE_DEFAULTS.clipboardMaxChars),

    contextIncludeBrowser: merged.contextIncludeBrowser !== false,
    contextIncludeBrowserBody: merged.contextIncludeBrowserBody !== false,
    contextBrowserBodyMaxChars: clampInt(merged.contextBrowserBodyMaxChars, 500, 20000, LIVE_SENSE_DEFAULTS.contextBrowserBodyMaxChars),
    contextIncludeExplorer: merged.contextIncludeExplorer !== false,
    contextIncludeClipboard: Boolean(merged.contextIncludeClipboard),
    contextIncludeForegroundText: merged.contextIncludeForegroundText !== false,

    domainFilterMode: merged.domainFilterMode === "whitelist" ? "whitelist" : "blacklist",
    domainRules: normalizeStringList(src.domainRules, LIVE_SENSE_DEFAULTS.domainRules, 120),
    processBlacklist: normalizeStringList(src.processBlacklist, LIVE_SENSE_DEFAULTS.processBlacklist, 120),
    redactSecrets: merged.redactSecrets !== false
  };
}

function wildcardToRegex(pattern) {
  const escaped = String(pattern || "")
    .trim()
    .toLowerCase()
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

export function isUrlAllowed(urlStr, liveSenseCfg) {
  const cfg = liveSenseCfg || LIVE_SENSE_DEFAULTS;
  const raw = String(urlStr || "").trim();
  if (!raw) return { allowed: false, reason: "空 URL" };
  let host = "";
  let hostAndPath = "";
  let fullLower = "";
  try {
    const u = new URL(raw);
    if (!["http:", "https:", "file:"].includes(u.protocol)) {
      return { allowed: false, reason: `不支持的页面协议: ${u.protocol}` };
    }
    host = (u.hostname || "").toLowerCase();
    hostAndPath = `${host}${u.pathname || ""}`.toLowerCase();
    fullLower = raw.toLowerCase();
  } catch {
    return { allowed: false, reason: "无效 URL" };
  }

  const rules = Array.isArray(cfg.domainRules) ? cfg.domainRules : [];
  const matched = rules.find((r) => {
    const clean = String(r || "").trim().toLowerCase();
    if (!clean) return false;
    const hasPathOrScheme = clean.includes("/") || clean.includes("://");
    if (!hasPathOrScheme) {
      // Strict hostname-only matching (prevents ?next=github.com or /codebank bypass/false-positive)
      if (clean.includes("*")) {
        return wildcardToRegex(clean).test(host);
      }
      return host === clean || host.endsWith(`.${clean}`);
    }
    // Path or full-URL rule (with boundary separator check to block https://github.com.evil.com or /myorg-evil)
    const target = clean.includes("://") ? fullLower : hostAndPath;
    if (clean.includes("*")) {
      return wildcardToRegex(clean).test(target);
    }
    if (target === clean) return true;
    if (clean.endsWith("/")) return target.startsWith(clean);
    const next = target[clean.length];
    return target.startsWith(clean) && (next === "/" || next === "?" || next === "#");
  });

  if (cfg.domainFilterMode === "whitelist") {
    return matched
      ? { allowed: true, matchedRule: matched }
      : { allowed: false, reason: `白名单模式下域名 ${host || raw} 未命中放行规则` };
  }
  return matched
    ? { allowed: false, reason: `命中隐私黑名单规则: ${matched}`, matchedRule: matched }
    : { allowed: true };
}

export function isProcessBlocked(processName, liveSenseCfg) {
  const cfg = liveSenseCfg || LIVE_SENSE_DEFAULTS;
  const p = String(processName || "").trim().toLowerCase().replace(/\.exe$/i, "");
  if (!p) return false;
  const list = Array.isArray(cfg.processBlacklist) ? cfg.processBlacklist : [];
  return list.some((item) => {
    const rule = String(item || "").trim().toLowerCase().replace(/\.exe$/i, "");
    if (!rule) return false;
    if (rule.includes("*")) return wildcardToRegex(rule).test(p);
    return p === rule || p.includes(rule);
  });
}

export function redactSensitiveText(text, enabled = true) {
  if (!enabled || typeof text !== "string" || !text) return text || "";
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,})\b/g, "[REDACTED]")
    .replace(/\b(aw_[0-9a-f]{24,})\b/gi, "[REDACTED]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, "[REDACTED]")
    .replace(/\b(AIza[0-9A-Za-z_-]{25,})\b/g, "[REDACTED]")
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, "[REDACTED]")
    .replace(/\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[REDACTED]")
    .replace(/([?&](?:token|access_token|refresh_token|client_secret|api_key|apikey|secret|password|passwd|session_id)=)[^&\s#]+/gi, "$1[REDACTED]")
    .replace(/(["']?(?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|token)["']?\s*[:=]\s*["']?)([^\s"',;]{8,})(["']?)/gi, "$1[REDACTED]$3");
}
