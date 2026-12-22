export const POINTER_LANE_MODES = Object.freeze(["off", "local_dexter", "external_api", "auto"]);
export const DEFAULT_POINTER_LANE_CONFIG = Object.freeze({
  mode: "off",
  autoFallbackToOcr: true,
  localDexter: Object.freeze({
    url: "http://127.0.0.1:8790/locate",
    healthUrl: "http://127.0.0.1:8790/health",
    startCommand: "",
    cwd: "",
    autoStart: false,
    idleReleaseEnabled: true,
    idleReleaseSeconds: 300,
    timeoutMs: 8000
  }),
  externalApi: Object.freeze({
    baseUrl: "http://127.0.0.1:8317/v1",
    model: "",
    timeoutMs: 12000,
    coordScale: "auto"
  })
});

const text = value => typeof value === "string" ? value.trim() : "";
const flag = (value, fallback) => typeof value === "boolean" ? value : fallback;
function positive(value, fallback, max = 2147483647) {
  const n = typeof value === "number" ? value : Number(text(value));
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(1, Math.round(n))) : fallback;
}

export function normalizePointerLaneConfig(raw) {
  const local = raw?.localDexter ?? {};
  const api = raw?.externalApi ?? {};
  const { localDexter: l, externalApi: a } = DEFAULT_POINTER_LANE_CONFIG;
  const mode = text(raw?.mode).toLowerCase();
  const scale = api.coordScale === 1000 ? "1000" : text(api.coordScale).toLowerCase();
  return {
    mode: POINTER_LANE_MODES.includes(mode) ? mode : "off",
    autoFallbackToOcr: flag(raw?.autoFallbackToOcr, true),
    localDexter: {
      url: text(local.url) || l.url,
      healthUrl: text(local.healthUrl) || l.healthUrl,
      startCommand: text(local.startCommand),
      cwd: text(local.cwd),
      autoStart: flag(local.autoStart, false),
      idleReleaseEnabled: flag(local.idleReleaseEnabled, true),
      idleReleaseSeconds: positive(local.idleReleaseSeconds, l.idleReleaseSeconds, 2147483),
      timeoutMs: positive(local.timeoutMs, l.timeoutMs)
    },
    externalApi: {
      baseUrl: text(api.baseUrl).replace(/\/+$/, "") || a.baseUrl,
      model: text(api.model),
      timeoutMs: positive(api.timeoutMs, a.timeoutMs),
      coordScale: ["pixel", "1000"].includes(scale) ? scale : "auto"
    }
  };
}

export function isPointerLaneEnabled(cfg) {
  return normalizePointerLaneConfig(cfg).mode !== "off";
}
