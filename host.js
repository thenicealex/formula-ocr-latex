const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 2400;
const OUTPUT_PIXELS_PER_EM = 16;
const PNG_SCALE = 5;
const PNG_PADDING = 16 * PNG_SCALE;
const MAX_CANVAS_SIDE = 8000;
const MAX_CANVAS_PIXELS = 24_000_000;
const RECOGNIZE_TIMEOUT_MS = 25_000;
const FORMULA_TIMEOUT_MS = 15_000;
const ACCEPTED_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

let activeRecognition = null;
let activeFormula = null;

function dataUrlToBlob(dataUrl) {
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) {
    throw new Error("图片数据无效。");
  }
  const comma = dataUrl.indexOf(",");
  if (comma < 0) throw new Error("图片数据无效。");
  const meta = dataUrl.slice(5, comma);
  const payload = dataUrl.slice(comma + 1);
  const isBase64 = /;base64$/i.test(meta);
  const mime = meta.split(";")[0] || "application/octet-stream";
  if (!isBase64) {
    return new Blob([decodeURIComponent(payload)], { type: mime });
  }
  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

function readAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("无法读取图片文件。"));
    reader.readAsDataURL(blob);
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("无法读取该图片，请使用 PNG、JPG 或 WEBP 格式。"));
    image.src = src;
  });
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("图片处理失败，请重试。"))),
      type,
      quality,
    );
  });
}

async function normalizeImage(blob, fallbackName = "formula.png") {
  if (!blob || typeof blob.size !== "number") {
    throw new Error("没有收到图片，请重新粘贴或上传。");
  }
  if (blob.type && !blob.type.startsWith("image/")) {
    throw new Error("请选择图片文件（PNG、JPG 或 WEBP）。");
  }
  const sourceUrl = URL.createObjectURL(blob);
  try {
    let image;
    try {
      image = await loadImage(sourceUrl);
    } catch {
      throw new Error("无法读取该图片，请使用 PNG、JPG 或 WEBP 格式。");
    }
    const sourceWidth = image.naturalWidth || image.width;
    const sourceHeight = image.naturalHeight || image.height;
    if (!sourceWidth || !sourceHeight) {
      throw new Error("图片尺寸无效，请换一张图片重试。");
    }

    const needsResize = Math.max(sourceWidth, sourceHeight) > MAX_IMAGE_DIMENSION;
    const needsTranscode = !ACCEPTED_TYPES.has(blob.type);
    const needsCompression = blob.size > MAX_IMAGE_BYTES;
    let outputBlob = blob;
    let outputWidth = sourceWidth;
    let outputHeight = sourceHeight;

    if (needsResize || needsTranscode || needsCompression) {
      let width = sourceWidth;
      let height = sourceHeight;
      const scale = Math.min(1, MAX_IMAGE_DIMENSION / Math.max(width, height));
      width = Math.max(1, Math.round(width * scale));
      height = Math.max(1, Math.round(height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("当前浏览器无法处理图片。");
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, width, height);
      context.drawImage(image, 0, 0, width, height);

      // PNG keeps screenshots crisp. If it is still too large, use high-quality JPEG.
      let candidate = await canvasToBlob(canvas, "image/png");
      if (candidate.size > MAX_IMAGE_BYTES) {
        candidate = await canvasToBlob(canvas, "image/jpeg", 0.92);
      }
      if (candidate.size > MAX_IMAGE_BYTES) {
        const smallerScale = Math.min(1, 1600 / Math.max(width, height), Math.sqrt(MAX_IMAGE_BYTES / candidate.size) * 0.92);
        const smallCanvas = document.createElement("canvas");
        smallCanvas.width = Math.max(1, Math.round(width * smallerScale));
        smallCanvas.height = Math.max(1, Math.round(height * smallerScale));
        const smallContext = smallCanvas.getContext("2d");
        if (!smallContext) throw new Error("当前浏览器无法处理图片。");
        smallContext.fillStyle = "#ffffff";
        smallContext.fillRect(0, 0, smallCanvas.width, smallCanvas.height);
        smallContext.drawImage(image, 0, 0, smallCanvas.width, smallCanvas.height);
        candidate = await canvasToBlob(smallCanvas, "image/jpeg", 0.86);
        width = smallCanvas.width;
        height = smallCanvas.height;
      }
      if (candidate.size > MAX_IMAGE_BYTES) {
        throw new Error("图片超过 3 MB，请裁剪或压缩后再试。");
      }
      outputBlob = candidate;
      outputWidth = width;
      outputHeight = height;
    }

    const dataUrl = await readAsDataUrl(outputBlob);
    const mime = outputBlob.type || blob.type || "image/png";
    return {
      dataUrl,
      name: blob.name || fallbackName,
      size: outputBlob.size,
      mime,
      width: outputWidth,
      height: outputHeight,
    };
  } finally {
    URL.revokeObjectURL(sourceUrl);
  }
}

function abortMessage(request, timeoutMessage) {
  return request.timedOut ? timeoutMessage : "已取消识别。";
}

async function readResponseText(request, response, label) {
  try {
    return await response.text();
  } catch (error) {
    if (error?.name === "AbortError") throw new Error(abortMessage(request, `${label}超时，请稍后重试。`));
    throw new Error(`${label}响应中断，请重试。`);
  }
}

function tooManyRequests(response) {
  return response.status === 403 || response.status === 429;
}

async function recognizeImage({ dataUrl, model = "standard" }) {
  if (activeRecognition) activeRecognition.controller.abort();
  const request = { controller: new AbortController(), timedOut: false, timer: null };
  activeRecognition = request;
  request.timer = setTimeout(() => {
    request.timedOut = true;
    request.controller.abort();
  }, RECOGNIZE_TIMEOUT_MS);

  try {
    const blob = dataUrlToBlob(dataUrl);
    let response;
    try {
      response = await fetch("/api/recognize", {
        method: "POST",
        headers: {
          "Content-Type": blob.type || "image/png",
          "X-Model": model === "turbo" ? "turbo" : "standard",
        },
        body: blob,
        signal: request.controller.signal,
      });
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new Error(abortMessage(request, "识别超时，请稍后重试。"));
      }
      throw new Error("无法连接识别服务，请检查网络后重试。");
    }
    if (tooManyRequests(response)) throw new Error("请求过于频繁，请稍后重试。");

    const text = await readResponseText(request, response, "识别服务");
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`识别服务返回了无效响应（HTTP ${response.status}）。`);
    }
    if (!response.ok) {
      throw new Error(payload?.error || "识别失败，请稍后重试。");
    }
    if (!payload?.latex) {
      throw new Error("识别服务未返回 LaTeX 结果。");
    }
    return {
      latex: String(payload.latex),
      confidence: typeof payload.confidence === "number" ? payload.confidence : null,
      requestId: typeof payload.requestId === "string" ? payload.requestId : null,
      model: model === "turbo" ? "turbo" : "standard",
    };
  } finally {
    clearTimeout(request.timer);
    if (activeRecognition === request) activeRecognition = null;
  }
}

async function renderFormulaPng({ latex }) {
  if (activeFormula) activeFormula.controller.abort();
  const request = { controller: new AbortController(), timedOut: false, timer: null };
  activeFormula = request;
  request.timer = setTimeout(() => {
    request.timedOut = true;
    request.controller.abort();
  }, FORMULA_TIMEOUT_MS);

  try {
    let response;
    try {
      response = await fetch("/api/formula", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ latex }),
        signal: request.controller.signal,
      });
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new Error(abortMessage(request, "公式预览生成超时，请稍后重试。"));
      }
      throw new Error("无法连接公式渲染服务，请检查网络后重试。");
    }
    if (tooManyRequests(response)) throw new Error("请求过于频繁，请稍后重试。");

    const text = await readResponseText(request, response, "公式渲染服务");
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`公式渲染服务返回了无效响应（HTTP ${response.status}）。`);
    }
    if (!response.ok) {
      throw new Error(payload?.error || "公式预览生成失败，请稍后重试。");
    }
    if (!payload?.svg) throw new Error("公式渲染服务未返回图像。");

    const width = Number(payload.width);
    const height = Number(payload.height);
    if (!(width > 0 && height > 0)) throw new Error("公式尺寸无效，无法生成 PNG。");

    const image = await loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(payload.svg)}`);
    const scale = Math.min(
      PNG_SCALE,
      MAX_CANVAS_SIDE / width,
      MAX_CANVAS_SIDE / height,
      Math.sqrt(MAX_CANVAS_PIXELS / (width * height)),
    );
    if (!(scale > 0)) throw new Error("公式尺寸无效，无法生成 PNG。");
    const padding = PNG_PADDING * (scale / PNG_SCALE);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.ceil(width * scale + padding * 2));
    canvas.height = Math.max(1, Math.ceil(height * scale + padding * 2));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("当前浏览器无法生成 PNG。");
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, padding, padding, width * scale, height * scale);
    return {
      dataUrl: canvas.toDataURL("image/png"),
      width: canvas.width,
      height: canvas.height,
      sourceWidth: width,
      sourceHeight: height,
    };
  } finally {
    clearTimeout(request.timer);
    if (activeFormula === request) activeFormula = null;
  }
}

function downloadPng({ dataUrl, filename }) {
  const blob = dataUrlToBlob(dataUrl);
  if (blob.type !== "image/png") throw new Error("PNG 数据无效。");
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = String(filename || "latex-ocr.png").replace(/[\\/:*?"<>|]+/g, "-");
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return { downloaded: true };
}

async function readClipboardImage() {
  if (!navigator.clipboard || typeof navigator.clipboard.read !== "function") {
    throw new Error("当前浏览器不支持直接读取剪贴板，请直接按 Ctrl/⌘ + V 粘贴截图，或点击“选择图片”。");
  }
  let items;
  try {
    items = await navigator.clipboard.read();
  } catch (error) {
    if (error && (error.name === "NotAllowedError" || error.name === "SecurityError")) {
      throw new Error("浏览器未允许读取剪贴板。请直接按 Ctrl/⌘ + V 粘贴截图，或点击“选择图片”。");
    }
    throw new Error("无法读取剪贴板，请直接按 Ctrl/⌘ + V 粘贴截图。");
  }
  for (const item of items) {
    const type = item.types.find((candidate) => candidate.startsWith("image/"));
    if (!type) continue;
    try {
      const blob = await item.getType(type);
      return await normalizeImage(blob, "clipboard.png");
    } catch (error) {
      throw error instanceof Error ? error : new Error("无法读取剪贴板中的图片。");
    }
  }
  throw new Error("剪贴板中没有图片，请先截图或复制一张公式图片。");
}

async function chooseImage() {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/png,image/jpeg,image/webp,image/*";
    input.style.position = "fixed";
    input.style.left = "-9999px";
    document.body.appendChild(input);

    let settled = false;
    const cleanup = () => {
      window.removeEventListener("focus", onWindowFocus);
      input.remove();
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const onWindowFocus = () => {
      setTimeout(() => {
        if (!input.files || input.files.length === 0) finish(null);
      }, 400);
    };
    window.addEventListener("focus", onWindowFocus);

    input.addEventListener("change", () => {
      const file = input.files && input.files[0];
      if (!file) {
        finish(null);
        return;
      }
      normalizeImage(file, file.name || "formula.png")
        .then((image) => finish(image))
        .catch((error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        });
    });
    input.addEventListener("cancel", () => finish(null));
    input.click();
  });
}

async function copyText({ text }) {
  const value = String(text ?? "");
  if (!value) throw new Error("没有可复制的 LaTeX 内容。");
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(value);
      return { copied: true };
    } catch {
      /* Fall through to the legacy path. */
    }
  }
  const area = document.createElement("textarea");
  area.value = value;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.left = "-9999px";
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } finally {
    area.remove();
  }
  if (!ok) throw new Error("复制失败，请手动选择 LaTeX 文本复制。");
  return { copied: true };
}

async function copyPng({ dataUrl }) {
  const blob = dataUrlToBlob(dataUrl);
  if (blob.type !== "image/png") throw new Error("PNG 数据无效。");
  if (!navigator.clipboard || typeof navigator.clipboard.write !== "function" || typeof ClipboardItem === "undefined") {
    throw new Error("当前浏览器不支持复制图片到剪贴板，请使用“下载 PNG”。");
  }
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
  } catch (error) {
    if (error && (error.name === "NotAllowedError" || error.name === "SecurityError")) {
      throw new Error("浏览器未允许写入剪贴板，请使用“下载 PNG”。");
    }
    throw new Error("复制图片失败，请使用“下载 PNG”。");
  }
  return { copied: true };
}

function cancelRecognition() {
  let cancelled = false;
  if (activeRecognition) {
    activeRecognition.controller.abort();
    activeRecognition = null;
    cancelled = true;
  }
  if (activeFormula) {
    activeFormula.controller.abort();
    activeFormula = null;
    cancelled = true;
  }
  return { cancelled };
}

function openUrl({ url }) {
  const value = String(url ?? "");
  if (!/^https?:\/\//i.test(value)) throw new Error("链接地址无效。");
  window.open(value, "_blank", "noopener,noreferrer");
  return { opened: true };
}

export function createHost(player) {
  const emit = (event, payload) => {
    try {
      player?.hostEvent(event, payload);
    } catch {
      /* The page may be closing. */
    }
  };

  if (typeof window !== "undefined") {
  window.addEventListener("paste", (event) => {
    const files = Array.from(event.clipboardData?.files || []).filter((file) => file.type.startsWith("image/"));
    if (!files.length) return;
    event.preventDefault();
    normalizeImage(files[0], "clipboard.png")
      .then((image) => emit("latexocr.imagePasted", image))
      .catch((error) => emit("latexocr.pasteError", { message: error?.message || "粘贴图片失败，请重试。" }));
  });

  window.addEventListener("dragover", (event) => {
    if (event.dataTransfer && Array.from(event.dataTransfer.types || []).includes("Files")) {
      event.preventDefault();
      emit("latexocr.dragEnter", {});
    }
  });

  window.addEventListener("dragleave", (event) => {
    if (!event.relatedTarget) emit("latexocr.dragLeave", {});
  });

  window.addEventListener("drop", (event) => {
    const files = Array.from(event.dataTransfer?.files || []).filter((file) => file.type.startsWith("image/"));
    if (!files.length) {
      emit("latexocr.dragDrop", {});
      return;
    }
    event.preventDefault();
    emit("latexocr.dragDrop", {});
    normalizeImage(files[0], files[0].name || "dropped.png")
      .then((image) => emit("latexocr.imagePasted", image))
      .catch((error) => emit("latexocr.pasteError", { message: error?.message || "拖入图片失败，请重试。" }));
  });

  }

  return {
    async call(name, args) {
      switch (name) {
        case "latexocr.recognize":
          return recognizeImage(args || {});
        case "latexocr.cancelRecognition":
          return cancelRecognition();
        case "latexocr.renderPng":
          return renderFormulaPng(args || {});
        case "latexocr.downloadPng":
          return downloadPng(args || {});
        case "latexocr.readClipboardImage":
          return readClipboardImage();
        case "latexocr.chooseImage":
          return chooseImage();
        case "latexocr.copyText":
          return copyText(args || {});
        case "latexocr.copyPng":
          return copyPng(args || {});
        case "latexocr.openUrl":
          return openUrl(args || {});
        default:
          throw new Error(`未知的宿主功能：${name}`);
      }
    },
  };
}
