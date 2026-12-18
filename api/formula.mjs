import { mathjax } from "mathjax-full/js/mathjax.js";
import { TeX } from "mathjax-full/js/input/tex.js";
import { SVG } from "mathjax-full/js/output/svg.js";
import { liteAdaptor } from "mathjax-full/js/adaptors/liteAdaptor.js";
import { RegisterHTMLHandler } from "mathjax-full/js/handlers/html.js";
import { AllPackages } from "mathjax-full/js/input/tex/AllPackages.js";

const MAX_LATEX_LENGTH = 20000;
const BASE_FONT_PX = 16;

const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);
const tex = new TeX({ packages: AllPackages });
const svgOutput = new SVG({ fontCache: "none" });
const document = mathjax.document("", { InputJax: tex, OutputJax: svgOutput });
document.updateDocument();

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
  // Anchors are not needed in a raster formula and could carry arbitrary URLs.
  inner = inner.replace(/<a\b[^>]*>/gi, "").replace(/<\/a>/gi, "");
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

function readRequestBody(request) {
  if (request.body !== undefined) {
    if (typeof request.body === "string") return request.body;
    if (Buffer.isBuffer(request.body)) return request.body.toString("utf8");
    if (request.body && typeof request.body === "object") return JSON.stringify(request.body);
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Content-Length", Buffer.byteLength(body));
  response.setHeader("Cache-Control", "no-store");
  response.end(body);
}

export default async function handler(request, response) {
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    sendJson(response, 405, { error: "仅支持 POST 请求。" });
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
  } catch {
    sendJson(response, 500, { error: "公式渲染服务发生异常，请稍后重试。" });
  }
}
