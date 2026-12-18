import { randomUUID } from "node:crypto";
import { mathjax } from "mathjax-full/js/mathjax.js";
import { TeX } from "mathjax-full/js/input/tex.js";
import { SVG } from "mathjax-full/js/output/svg.js";
import { liteAdaptor } from "mathjax-full/js/adaptors/liteAdaptor.js";
import { RegisterHTMLHandler } from "mathjax-full/js/handlers/html.js";
import { AllPackages } from "mathjax-full/js/input/tex/AllPackages.js";

const MAX_LATEX_LENGTH = 4000;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_SVG_BYTES = 1024 * 1024;
const RATE_LIMIT_REQUESTS = 12;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_KEYS = 10_000;
const BASE_FONT_PX = 16;
const ALLOWED_TEX_PACKAGES = new Set([
  "base",
  "ams",
  "newcommand",
  "noundefined",
  "color",
  "boldsymbol",
  "braket",
  "mathtools",
  "mhchem",
  "cases",
  "cancel",
  "textcomp",
  "unicode",
  "upgreek",
  "gensymb",
  "tagformat",
  "configmacros",
  "textmacros",
]);

const rateLimitBuckets = new Map();

function clientIp(request) {
  const headers = request?.headers || {};
  for (const name of ["cf-connecting-ip", "x-real-ip", "x-forwarded-for"]) {
    const value = headers[name];
    if (value) return String(value).split(",")[0].trim() || "unknown";
  }
  return request?.socket?.remoteAddress || "unknown";
}

export function checkRateLimit(request) {
  if (RATE_LIMIT_REQUESTS <= 0) return false;
  const now = Date.now();
  const key = clientIp(request);
  let bucket = rateLimitBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { resetAt: now + RATE_LIMIT_WINDOW_MS, count: 0 };
  }
  bucket.count += 1;
  rateLimitBuckets.set(key, bucket);
  if (rateLimitBuckets.size > RATE_LIMIT_MAX_KEYS) {
    for (const [candidate, entry] of rateLimitBuckets) {
      if (entry.resetAt <= now) rateLimitBuckets.delete(candidate);
    }
  }
  return bucket.count > RATE_LIMIT_REQUESTS;
}

const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);
const tex = new TeX({
  packages: AllPackages.filter((name) => ALLOWED_TEX_PACKAGES.has(name)),
});
const svgOutput = new SVG({ fontCache: "none" });
const document = mathjax.document("", { InputJax: tex, OutputJax: svgOutput });
document.updateDocument();

function sanitizeSvgInner(inner) {
  return inner
    .replace(/<\s*(script|style|iframe|object|embed|foreignObject|image|a)\b[^>]*>/gi, "")
    .replace(/<\s*\/\s*(script|style|iframe|object|embed|foreignObject|image|a)\s*>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s(?:href|xlink:href)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/javascript\s*:/gi, "");
}

export function normalizeLatex(value) {
  if (typeof value !== "string") {
    throw new Error("请提供需要渲染的 LaTeX 文本。");
  }
  const cleaned = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
  if (!cleaned) throw new Error("公式内容不能为空。");
  if (cleaned.length > MAX_LATEX_LENGTH) throw new Error("公式过长，请缩短后重试。");
  return cleaned;
}

export function renderLatexSvg(value) {
  const latex = normalizeLatex(value);
  const node = document.convert(latex, { display: true });
  const svgNode = node ? adaptor.firstChild(node) : null;
  if (!svgNode || svgNode.kind !== "svg") {
    throw new Error("公式渲染失败。");
  }

  const viewBox = adaptor.getAttribute(svgNode, "viewBox");
  const values = String(viewBox || "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (values.length !== 4 || values.some((part) => !Number.isFinite(part)) || values[2] <= 0 || values[3] <= 0) {
    throw new Error("无法计算公式尺寸。");
  }
  let inner = adaptor.innerHTML(svgNode);
  if (/data-mjx-error|data-mml-node="merror"/.test(inner)) {
    throw new Error("LaTeX 语法有误，无法渲染该公式。");
  }
  // Keep only the SVG features MathJax needs for a raster formula. This also
  // removes links and event handlers that user-supplied TeX must never emit.
  inner = sanitizeSvgInner(inner);
  if (Buffer.byteLength(inner, "utf8") > MAX_SVG_BYTES) {
    throw new Error("公式图形过大，请缩短或简化后重试。");
  }
  const style = adaptor.getAttribute(svgNode, "style");
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${values.join(" ")}" ` +
    `width="${(values[2] / 1000) * BASE_FONT_PX}" height="${(values[3] / 1000) * BASE_FONT_PX}" ` +
    `${style ? `style="${style}" ` : ""}>${inner}</svg>`;
  return {
    svg,
    width: Math.max(1, Math.round((values[2] / 1000) * BASE_FONT_PX * 100) / 100),
    height: Math.max(1, Math.round((values[3] / 1000) * BASE_FONT_PX * 100) / 100),
  };
}

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requestTooLarge() {
  return new RequestError(413, "公式请求内容不能超过 64 KB。");
}

function checkSize(length) {
  if (length > MAX_REQUEST_BYTES) throw requestTooLarge();
}

function readRequestBody(request) {
  const contentLength = Number(request.headers?.["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
    throw requestTooLarge();
  }

  if (request.body !== undefined) {
    if (typeof request.body === "string") {
      checkSize(Buffer.byteLength(request.body, "utf8"));
      return request.body;
    }
    if (Buffer.isBuffer(request.body)) {
      checkSize(request.body.length);
      return request.body.toString("utf8");
    }
    if (request.body && typeof request.body === "object") {
      const raw = JSON.stringify(request.body);
      checkSize(Buffer.byteLength(raw, "utf8"));
      return raw;
    }
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let finished = false;

    const fail = (error) => {
      if (finished) return;
      finished = true;
      reject(error);
    };

    request.on("data", (chunk) => {
      if (finished) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_REQUEST_BYTES) {
        fail(requestTooLarge());
        request.destroy();
        return;
      }
      chunks.push(buffer);
    });
    request.on("end", () => {
      if (finished) return;
      finished = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", fail);
  });
}

function requestIdFor(request) {
  const supplied = request.headers?.["x-request-id"];
  if (typeof supplied === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(supplied)) return supplied;
  return randomUUID();
}

function sendJson(response, status, payload) {
  const state = response.__latexOcrState;
  const body = JSON.stringify(payload);
  response.statusCode = status;
  if (state?.id) response.setHeader("X-Request-Id", state.id);
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Content-Length", Buffer.byteLength(body));
  response.setHeader("Cache-Control", "no-store");
  response.end(body);
  if (state && !state.logged) {
    state.logged = true;
    console.log(
      JSON.stringify({
        event: "formula_request",
        route: "/api/formula",
        request_id: state.id,
        status,
        duration_ms: Date.now() - state.started,
        latex_length: state.latexLength || 0,
      }),
    );
  }
}

export default async function handler(request, response) {
  response.__latexOcrState = {
    id: requestIdFor(request),
    started: Date.now(),
    latexLength: 0,
    logged: false,
  };
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    sendJson(response, 405, { error: "仅支持 POST 请求。" });
    return;
  }
  if (checkRateLimit(request)) {
    sendJson(response, 429, { error: "请求过于频繁，请稍后重试。" });
    return;
  }
  try {
    const raw = await readRequestBody(request);
    let body;
    try {
      body = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      sendJson(response, 400, { error: "请求格式无效。" });
      return;
    }
    const latex = body && typeof body === "object" ? body.latex : undefined;
    if (typeof latex === "string") response.__latexOcrState.latexLength = latex.length;
    if (typeof latex !== "string" || !latex.trim()) {
      sendJson(response, 400, { error: "公式内容不能为空。" });
      return;
    }
    if (latex.length > MAX_LATEX_LENGTH) {
      sendJson(response, 400, { error: "公式过长，请缩短后重试。" });
      return;
    }
    let result;
    try {
      result = renderLatexSvg(latex);
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "LaTeX 语法有误，无法渲染该公式。" });
      return;
    }
    sendJson(response, 200, result);
  } catch (error) {
    if (error instanceof RequestError) {
      sendJson(response, error.status, { error: error.message });
      return;
    }
    sendJson(response, 500, { error: "公式渲染服务发生异常，请稍后重试。" });
  }
}
