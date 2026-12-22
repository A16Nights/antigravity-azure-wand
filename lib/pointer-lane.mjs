import { normalizePointerLaneConfig } from "./pointer-lane-config.mjs";
import { getPointerApiKey, scrubSecret } from "./pointer-lane-secrets.mjs";
import { getPointerServiceManager } from "./pointer-lane-service.mjs";

const dimension = n => Number.isSafeInteger(n) && n > 0;
const numeric = n => typeof n === "number" || (typeof n === "string" && n.trim()) ? Number(n) : NaN;
const clamp = (n, max) => Math.min(max, Math.max(0, n));
const missing = () => ({ found: false, x: null, y: null, confidence: 0 });

export function parseCoordinateReply(text, width, height, coordScale = "auto") {
  if (!dimension(width) || !dimension(height)) throw new Error("图像尺寸无效");
  const raw = typeof text === "string" ? text.trim() : JSON.stringify(text ?? {});
  let obj;
  try { obj = JSON.parse(raw); } catch {
    const block = raw.match(/\{[^{}]*\}/)?.[0];
    if (block) try { obj = JSON.parse(block); } catch { /* use coordinate patterns below */ }
  }
  if (obj?.found === false || obj?.found === 0 || /["']?found["']?\s*[:=]\s*["']?false\b/i.test(raw)) return missing();
  const box = Array.isArray(obj?.bbox_2d) ? obj.bbox_2d : (Array.isArray(obj?.bbox) ? obj.bbox : null);
  const point = Array.isArray(obj) ? obj : obj?.point;
  let x = numeric(obj?.x ?? (box?.length === 4 ? (Number(box[0]) + Number(box[2])) / 2 : (point?.length === 4 ? (Number(point[0]) + Number(point[2])) / 2 : point?.[0])));
  let y = numeric(obj?.y ?? (box?.length === 4 ? (Number(box[1]) + Number(box[3])) / 2 : (point?.length === 4 ? (Number(point[1]) + Number(point[3])) / 2 : point?.[1])));
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    const quad = raw.match(/\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]/);
    if (quad) {
      x = (Number(quad[1]) + Number(quad[3])) / 2;
      y = (Number(quad[2]) + Number(quad[4])) / 2;
    }
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    const pair = raw.match(/(?:^|[\[(]|point\s*[:=]?)\s*(-?\d+(?:\.\d+)?)\s*[,，]\s*(-?\d+(?:\.\d+)?)/i);
    x = numeric(raw.match(/\bx["']?\s*[:=]\s*["']?(-?\d+(?:\.\d+)?)/i)?.[1] ?? pair?.[1]);
    y = numeric(raw.match(/\by["']?\s*[:=]\s*["']?(-?\d+(?:\.\d+)?)/i)?.[1] ?? pair?.[2]);
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("视觉模型未返回有效坐标");
  const marked = obj?.normalized === true || /(?:coord_?scale|scale)["']?\s*[:=]\s*["']?1000\b|0\s*(?:\.\.|-|~|到)\s*1000|(?:\bnormalized\b|归一化)(?!["']?\s*[:=]\s*false)/i.test(raw);
  if (String(coordScale) === "1000" || (coordScale === "auto" && marked && width > 1000 && x >= 0 && x <= 1000 && y >= 0 && y <= 1000)) {
    x = x / 1000 * width;
    y = y / 1000 * height;
  }
  const confidence = numeric(obj?.confidence);
  return { found: true, x: clamp(Math.round(x), width - 1), y: clamp(Math.round(y), height - 1),
    confidence: Number.isFinite(confidence) ? clamp(confidence, 1) : 1 };
}

async function request(fetchImpl, url, timeoutMs, body, key) {
  const headers = {};
  if (key) headers.Authorization = `Bearer ${key}`;
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetchImpl(url, {
    method: body ? "POST" : "GET", headers, redirect: "error",
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok || !body) {
    await response.body?.cancel?.();
    if (!response.ok) throw new Error(`HTTP ${Number(response.status) || 0}`);
    return;
  }
  if (typeof response.text === "function") {
    const text = await response.text();
    try { return JSON.parse(text); } catch { return text; }
  }
  return response.json();
}

async function localLocate(cfg, input, fetchImpl) {
  const { imageBase64, imageWidth: width, imageHeight: height, instruction } = input;
  const local = cfg.localDexter;
  const manager = getPointerServiceManager();
  manager.beginRequest(cfg);
  try {
    if (local.autoStart) {
      const started = await manager.start(cfg, fetchImpl);
      if (!started.ok) throw new Error(started.detail);
    }
    if (/\/v1\/?$|\/chat\/completions$/i.test(local.url)) {
      const endpoint = /\/chat\/completions$/i.test(local.url) ? local.url : `${local.url.replace(/\/+$/, "")}/chat/completions`;
      const reply = await request(fetchImpl, endpoint, local.timeoutMs, {
        model: "local-gui-grounding",
        temperature: 0,
        max_tokens: 128,
        messages: [
          { role: "system", content: `定位目标中心，以左上角为原点，使用 ${width}×${height} 图像的像素坐标。只输出严格 JSON：{"found":true,"x":0,"y":0,"confidence":0.95}，找不到仅输出 {"found":false}。` },
          { role: "user", content: [
            { type: "text", text: instruction },
            { type: "image_url", image_url: { url: `data:image/png;base64,${imageBase64}` } }
          ] }
        ]
      });
      return parseCoordinateReply(reply?.choices?.[0]?.message?.content, width, height, "auto");
    }
    const reply = await request(fetchImpl, local.url, local.timeoutMs, {
      instruction, image_base64: imageBase64, width, height
    });
    return parseCoordinateReply(reply, width, height, "pixel");
  } finally { manager.endRequest(); }
}

async function externalLocate(api, input, fetchImpl, key) {
  const { imageBase64, imageWidth: width, imageHeight: height, instruction } = input;
  if (!api.model) throw new Error("请配置外部视觉模型 model");
  const units = api.coordScale === "1000" ? "按宽高分别归一化到 0..1000" : `使用 ${width}×${height} 图像的像素坐标`;
  const reply = await request(fetchImpl, `${api.baseUrl}/chat/completions`, api.timeoutMs, {
    model: api.model, temperature: 0,
    messages: [
      { role: "system", content: `定位目标中心，以左上角为原点，${units}。只输出严格 JSON：{"found":true,"x":0,"y":0,"confidence":0.95}，找不到仅输出 {"found":false}。` },
      { role: "user", content: [
        { type: "text", text: instruction },
        { type: "image_url", image_url: { url: `data:image/png;base64,${imageBase64}` } }
      ] }
    ]
  }, key);
  return parseCoordinateReply(reply?.choices?.[0]?.message?.content, width, height, api.coordScale);
}

function backends(mode) {
  if (mode === "off") return [];
  return mode === "auto" ? ["local_dexter", "external_api"] : [mode];
}

export async function locateVisualTarget(input = {}) {
  const { config, dataDir, fetchImpl = globalThis.fetch, imageWidth, imageHeight, instruction } = input;
  const cfg = normalizePointerLaneConfig(config);
  const imageBase64 = input.imageBase64?.replace(/^data:image\/[^;]+;base64,/i, "").trim();
  const failed = (backend, error) => ({ ok: false, backend, ...missing(), error });
  if (cfg.mode === "off") return failed("off", "视觉定位已关闭");
  if (!dimension(imageWidth) || !dimension(imageHeight) || !imageBase64 || !instruction?.trim()) {
    return failed(cfg.mode, "请提供有效图像、尺寸和定位指令");
  }
  const args = { ...input, imageBase64 };
  for (const backend of backends(cfg.mode)) {
    let key = "";
    try {
      if (backend === "external_api") key = getPointerApiKey(dataDir);
      const result = backend === "local_dexter" ? await localLocate(cfg, args, fetchImpl)
        : await externalLocate(cfg.externalApi, args, fetchImpl, key);
      if (!result.found && backend === "local_dexter" && cfg.mode === "auto") continue;
      return { ok: true, backend, ...result };
    } catch (error) {
      if (backend === "local_dexter" && cfg.mode === "auto") continue;
      return failed(backend, scrubSecret(error?.message || "视觉定位失败", key));
    }
  }
}

export async function testPointerLaneConnection({ config, dataDir, fetchImpl = globalThis.fetch } = {}) {
  const { mode, localDexter, externalApi } = normalizePointerLaneConfig(config);
  const start = performance.now();
  const results = await Promise.all(backends(mode).map(async backend => {
    const local = backend === "local_dexter";
    try {
      if (local) await request(fetchImpl, localDexter.healthUrl, Math.min(localDexter.timeoutMs, 1500));
      else await request(fetchImpl, `${externalApi.baseUrl}/models`, externalApi.timeoutMs, null, getPointerApiKey(dataDir));
      return { backend, ok: true };
    } catch { return { backend, ok: false }; }
  }));
  const ready = results.find(result => result.ok);
  return {
    ok: Boolean(ready), mode, latencyMs: Math.round(performance.now() - start),
    backend: ready?.backend ?? mode,
    detail: results.map(r => `${r.backend}: ${r.ok ? "可用" : "连接失败"}`).join("；") || "视觉定位已关闭"
  };
}
