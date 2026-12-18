import { computed, effect, host, mount, Scroll, signal, Storage, Text, View, Image } from "nsh";
import { Button } from "nsh/base";

type ModelId = "standard" | "turbo";

interface ImagePayload {
  dataUrl: string;
  name?: string;
  size?: number;
  mime?: string;
  width?: number;
  height?: number;
}

interface RecognitionResponse {
  latex: string;
  confidence: number | null;
  requestId: string | null;
  model: ModelId;
}

interface RenderedPng {
  dataUrl: string;
  width: number;
  height: number;
}

interface ModelUsage {
  count: number;
  totalElapsed: number;
}

interface Usage {
  total: number;
  models: Record<ModelId, ModelUsage>;
}

interface ResultState {
  latex: string;
  confidence: number | null;
  requestId: string | null;
  model: ModelId;
  elapsed: number;
  preview: string | null;
  previewWidth: number;
  previewHeight: number;
  previewError: string | null;
}

type Status = "idle" | "recognizing" | "ready" | "error";

const USAGE_KEY = "latexocr.usage.v1";
const EMPTY_USAGE: Usage = {
  total: 0,
  models: {
    standard: { count: 0, totalElapsed: 0 },
    turbo: { count: 0, totalElapsed: 0 },
  },
};

function errorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return fallback;
}

function readUsage(raw: string | null): Usage {
  if (!raw) return EMPTY_USAGE;
  try {
    const parsed = JSON.parse(raw) as Partial<Usage>;
    const models = parsed && parsed.models ? parsed.models : ({} as Partial<Usage["models"]>);
    return {
      total: typeof parsed?.total === "number" && parsed.total >= 0 ? parsed.total : 0,
      models: {
        standard: {
          count: typeof models.standard?.count === "number" ? models.standard.count : 0,
          totalElapsed: typeof models.standard?.totalElapsed === "number" ? models.standard.totalElapsed : 0,
        },
        turbo: {
          count: typeof models.turbo?.count === "number" ? models.turbo.count : 0,
          totalElapsed: typeof models.turbo?.totalElapsed === "number" ? models.turbo.totalElapsed : 0,
        },
      },
    };
  } catch {
    return EMPTY_USAGE;
  }
}

function formatSeconds(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0.0s";
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatPercent(value: number): string {
  const percent = value <= 1 ? value * 100 : value;
  return `${Math.max(0, Math.min(100, percent)).toFixed(1)}%`;
}

function App() {
  const model = signal<ModelId>("standard");
  const image = signal<ImagePayload | null>(null);
  const result = signal<ResultState | null>(null);
  const status = signal<Status>("idle");
  const error = signal<string | null>(null);
  const dragging = signal(false);
  const previewLoading = signal(false);
  const copied = signal<"latex" | "image" | null>(null);
  const downloading = signal(false);
  const usage = signal<Usage>(EMPTY_USAGE);

  const busy = computed(() => status() === "recognizing");
  let requestSeq = 0;
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  function recordUsage(usedModel: ModelId, elapsed: number) {
    usage.update((previous) => {
      const modelUsage = previous.models[usedModel];
      const next: Usage = {
        total: previous.total + 1,
        models: {
          ...previous.models,
          [usedModel]: {
            count: modelUsage.count + 1,
            totalElapsed: modelUsage.totalElapsed + Math.max(0, elapsed),
          },
        },
      };
      Storage.setItem(USAGE_KEY, JSON.stringify(next)).catch(() => {
        /* Usage statistics are best-effort and stay on this device. */
      });
      return next;
    });
  }

  async function processImage(payload: ImagePayload | null | undefined) {
    if (!payload || typeof payload.dataUrl !== "string" || !payload.dataUrl.startsWith("data:")) {
      return;
    }
    const token = ++requestSeq;
    const selectedModel = model();
    image.set(payload);
    result.set(null);
    error.set(null);
    previewLoading.set(false);
    copied.set(null);
    status.set("recognizing");

    const started = Date.now();
    let recognized: RecognitionResponse;
    try {
      recognized = (await host.call("latexocr.recognize", {
        dataUrl: payload.dataUrl,
        model: selectedModel,
      })) as RecognitionResponse;
    } catch (caught) {
      if (token !== requestSeq) return;
      status.set("error");
      error.set(errorMessage(caught, "识别失败，请稍后重试。"));
      return;
    }
    if (token !== requestSeq) return;

    const elapsed = Date.now() - started;
    recordUsage(recognized.model || selectedModel, elapsed);
    result.set({
      latex: String(recognized.latex || ""),
      confidence: typeof recognized.confidence === "number" ? recognized.confidence : null,
      requestId: recognized.requestId || null,
      model: recognized.model || selectedModel,
      elapsed,
      preview: null,
      previewWidth: 0,
      previewHeight: 0,
      previewError: null,
    });
    status.set("ready");
    previewLoading.set(true);

    try {
      const rendered = (await host.call("latexocr.renderPng", {
        latex: String(recognized.latex || ""),
      })) as RenderedPng;
      if (token !== requestSeq) return;
      result.update((previous) =>
        previous
          ? {
              ...previous,
              preview: rendered.dataUrl,
              previewWidth: rendered.width,
              previewHeight: rendered.height,
              previewError: null,
            }
          : previous,
      );
    } catch (caught) {
      if (token !== requestSeq) return;
      const message = errorMessage(caught, "公式预览生成失败，可继续复制 LaTeX 或重新识别。");
      result.update((previous) => (previous ? { ...previous, previewError: message } : previous));
    } finally {
      if (token === requestSeq) previewLoading.set(false);
    }
  }

  async function chooseImage() {
    if (busy()) return;
    error.set(null);
    try {
      const picked = (await host.call("latexocr.chooseImage")) as ImagePayload | null;
      if (picked) await processImage(picked);
    } catch (caught) {
      error.set(errorMessage(caught, "选择图片失败，请重试。"));
    }
  }

  async function pasteFromClipboard() {
    if (busy()) return;
    error.set(null);
    try {
      const pasted = (await host.call("latexocr.readClipboardImage")) as ImagePayload;
      if (pasted) await processImage(pasted);
    } catch (caught) {
      error.set(errorMessage(caught, "无法读取剪贴板图片，请直接按 Ctrl/⌘ + V 粘贴或选择图片。"));
    }
  }

  function selectModel(next: ModelId) {
    if (busy() || model() === next) return;
    model.set(next);
    const current = image();
    if (current) processImage(current);
  }

  async function copyLatex() {
    const current = result();
    if (!current?.latex) return;
    error.set(null);
    try {
      await host.call("latexocr.copyText", { text: current.latex });
      copied.set("latex");
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => copied.set(null), 1800);
    } catch (caught) {
      error.set(errorMessage(caught, "复制 LaTeX 失败，请手动复制。"));
    }
  }

  async function copyImage() {
    const current = result();
    if (!current?.preview) return;
    error.set(null);
    try {
      await host.call("latexocr.copyPng", { dataUrl: current.preview });
      copied.set("image");
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => copied.set(null), 1800);
    } catch (caught) {
      error.set(errorMessage(caught, "复制图片失败，请使用“下载 PNG”。"));
    }
  }

  async function downloadPng() {
    const current = result();
    if (!current?.preview || downloading()) return;
    error.set(null);
    downloading.set(true);
    try {
      await host.call("latexocr.downloadPng", {
        dataUrl: current.preview,
        filename: `latex-ocr-${Date.now()}.png`,
      });
    } catch (caught) {
      error.set(errorMessage(caught, "下载 PNG 失败，请重试。"));
    } finally {
      downloading.set(false);
    }
  }

  function retry() {
    const current = image();
    if (current) processImage(current);
  }

  function cancelRecognition() {
    if (!busy()) return;
    requestSeq += 1;
    try {
      void host.call("latexocr.cancelRecognition");
    } catch {
      /* The request is already ignored locally. */
    }
    status.set("idle");
    previewLoading.set(false);
    error.set("已取消识别，可重新选择图片或重试。");
  }

  async function openSimpleTex() {
    try {
      await host.call("latexocr.openUrl", { url: "https://simpletex.cn/" });
    } catch {
      /* Opening an external link is optional. */
    }
  }

  effect(() => {
    let alive = true;
    Storage.getItem(USAGE_KEY)
      .then((raw) => {
        if (alive) usage.set(readUsage(raw));
      })
      .catch(() => {
        /* Storage may be unavailable in private contexts. */
      });

    const offPaste = host.on("latexocr.imagePasted", (payload) => {
      processImage(payload as unknown as ImagePayload);
    });
    const offPasteError = host.on("latexocr.pasteError", (payload) => {
      const message =
        payload && typeof payload === "object" && "message" in payload
          ? String((payload as { message?: unknown }).message || "")
          : "";
      error.set(message || "粘贴图片失败，请重试。");
    });
    const offDragEnter = host.on("latexocr.dragEnter", () => dragging.set(true));
    const offDragLeave = host.on("latexocr.dragLeave", () => dragging.set(false));
    const offDrop = host.on("latexocr.dragDrop", () => dragging.set(false));

    return () => {
      alive = false;
      offPaste();
      offPasteError();
      offDragEnter();
      offDragLeave();
      offDrop();
      if (copyTimer) clearTimeout(copyTimer);
    };
  });

  return (
    <Scroll class="flex-1 bg-slate-50" contentClass="px-4 py-5 md:px-8 md:py-8">
      <View class="w-full max-w-5xl mx-auto flex flex-col gap-5">
        <View class="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <View class="flex flex-row items-center gap-3">
            <View class="w-12 h-12 rounded-2xl bg-linear-to-br from-indigo-600 to-blue-500 items-center justify-center shadow-lg shadow-indigo-500/20">
              <Text class="text-white text-2xl font-bold">∑</Text>
            </View>
            <View class="flex flex-col gap-0.5">
              <Text class="text-2xl font-bold text-slate-900 tracking-tight">LaTeX OCR</Text>
              <Text class="text-sm text-slate-500">截图识别公式，生成可编辑的 LaTeX 与清晰预览</Text>
            </View>
          </View>

          <View class="flex flex-row items-center gap-1 self-start md:self-auto rounded-2xl bg-slate-200/70 p-1">
            <Button
              testID="model-standard"
              disabled={busy()}
              selected={model() === "standard"}
              onPress={() => selectModel("standard")}
              class={
                model() === "standard"
                  ? "px-3 py-2 rounded-xl bg-white shadow-sm"
                  : "px-3 py-2 rounded-xl"
              }
            >
              <Text class={model() === "standard" ? "text-sm font-semibold text-indigo-700" : "text-sm font-medium text-slate-600"}>
                标准模型
              </Text>
            </Button>
            <Button
              testID="model-turbo"
              disabled={busy()}
              selected={model() === "turbo"}
              onPress={() => selectModel("turbo")}
              class={
                model() === "turbo"
                  ? "px-3 py-2 rounded-xl bg-white shadow-sm"
                  : "px-3 py-2 rounded-xl"
              }
            >
              <Text class={model() === "turbo" ? "text-sm font-semibold text-indigo-700" : "text-sm font-medium text-slate-600"}>
                Turbo 模型
              </Text>
            </Button>
          </View>
        </View>

        <View
          class={
            dragging()
              ? "rounded-3xl border-2 border-dashed border-indigo-500 bg-indigo-50 p-5 md:p-6 flex flex-col gap-4"
              : "rounded-3xl border-2 border-dashed border-slate-300 bg-white p-5 md:p-6 flex flex-col gap-4"
          }
        >
          <View class="flex flex-col gap-4 md:flex-row md:items-center">
            <View class="flex-1 flex flex-col gap-2">
              <Text class="text-base font-semibold text-slate-800">上传或粘贴公式图片</Text>
              <Text class="text-sm text-slate-500">支持 PNG、JPG、WEBP；可直接按 Ctrl/⌘ + V 粘贴截图，或把图片拖到页面中。</Text>
            </View>
            <View class="flex flex-row flex-wrap gap-2">
              <Button
                testID="choose-image"
                disabled={busy()}
                busy={busy()}
                onPress={chooseImage}
                class="px-4 py-2.5 rounded-xl bg-indigo-600 active:bg-indigo-700 disabled:opacity-50"
              >
                <Text class="text-white text-sm font-semibold">选择图片</Text>
              </Button>
              <Button
                testID="paste-image"
                disabled={busy()}
                onPress={pasteFromClipboard}
                class="px-4 py-2.5 rounded-xl bg-white border border-slate-200 active:bg-slate-50 disabled:opacity-50"
              >
                <Text class="text-slate-700 text-sm font-semibold">粘贴截图</Text>
              </Button>
            </View>
          </View>

          {image() ? (
            <View class="flex flex-col gap-2">
              <Image
                testID="source-preview"
                src={image()!.dataUrl}
                class="w-full h-44 rounded-2xl bg-slate-100"
                style={{ objectFit: "contain" }}
              />
              <Text class="text-xs text-slate-400">
                {image()!.width && image()!.height ? `${image()!.width} × ${image()!.height} px` : "已选择图片"}
                {image()!.size ? ` · ${(image()!.size! / 1024).toFixed(0)} KB` : ""}
              </Text>
            </View>
          ) : null}
        </View>

        {error() ? (
          <View testID="error-banner" class="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <Text testID="error-message" class="text-sm text-red-700">{error()!}</Text>
            {image() ? (
              <Button
                testID="retry"
                disabled={busy()}
                onPress={retry}
                class="px-4 py-2 rounded-xl bg-white border border-red-200 active:bg-red-100 disabled:opacity-50 self-start"
              >
                <Text class="text-red-700 text-sm font-semibold">重试</Text>
              </Button>
            ) : null}
          </View>
        ) : null}

        {busy() ? (
          <View testID="recognizing" class="rounded-3xl bg-white border border-slate-200 p-6 flex flex-col gap-2 items-center">
            <Text class="text-base font-semibold text-slate-800">正在识别公式…</Text>
            <Text class="text-sm text-slate-500">使用{model() === "turbo" ? " Turbo " : "标准"}模型，请稍候</Text>
            <Button
              testID="cancel-recognition"
              onPress={cancelRecognition}
              class="mt-2 px-4 py-2 rounded-xl bg-white border border-slate-200 active:bg-slate-50"
            >
              <Text class="text-slate-700 text-sm font-semibold">取消识别</Text>
            </Button>
          </View>
        ) : null}

        {result() ? (
          <View testID="result-card" class="rounded-3xl bg-white border border-slate-200 p-5 md:p-6 flex flex-col gap-5 shadow-sm">
            <View class="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
              <View class="flex flex-row items-center gap-2">
                <Text class="text-lg font-bold text-slate-900">识别结果</Text>
                <View class="px-2 py-0.5 rounded-full bg-indigo-50">
                  <Text class="text-xs font-semibold text-indigo-700">
                    {result()!.model === "turbo" ? "Turbo" : "标准"}
                  </Text>
                </View>
              </View>
              <View class="flex flex-row flex-wrap gap-3">
                <Text class="text-xs text-slate-500">耗时 {formatSeconds(result()!.elapsed)}</Text>
                {result()!.confidence !== null ? (
                  <Text class="text-xs text-slate-500">置信度 {formatPercent(result()!.confidence!)}</Text>
                ) : null}
              </View>
            </View>

            <View class="rounded-2xl border border-slate-200 bg-slate-50 p-4 items-center justify-center min-h-24">
              {previewLoading() ? (
                <Text testID="preview-loading" class="text-sm text-slate-500">正在生成公式预览…</Text>
              ) : result()!.preview ? (
                <Image
                  testID="formula-preview"
                  src={result()!.preview!}
                  class="w-full h-36"
                  style={{ objectFit: "contain" }}
                />
              ) : result()!.previewError ? (
                <Text testID="preview-error" class="text-sm text-amber-700">{result()!.previewError!}</Text>
              ) : (
                <Text class="text-sm text-slate-400">暂无预览</Text>
              )}
            </View>

            <View class="flex flex-col gap-2">
              <Text class="text-sm font-semibold text-slate-700">LaTeX 代码</Text>
              <View class="rounded-2xl bg-slate-900 px-4 py-3">
                <Text testID="latex-output" class="text-sm text-slate-100 font-mono">
                  {result()!.latex}
                </Text>
              </View>
            </View>

            <View class="flex flex-row flex-wrap gap-2">
              <Button
                testID="copy-latex"
                onPress={copyLatex}
                class="px-4 py-2.5 rounded-xl bg-indigo-600 active:bg-indigo-700"
              >
                <Text class="text-white text-sm font-semibold">{copied() === "latex" ? "已复制 LaTeX" : "复制 LaTeX"}</Text>
              </Button>
              <Button
                testID="copy-png"
                disabled={!result()!.preview || previewLoading()}
                onPress={copyImage}
                class="px-4 py-2.5 rounded-xl bg-white border border-slate-200 active:bg-slate-50 disabled:opacity-50"
              >
                <Text class="text-slate-700 text-sm font-semibold">{copied() === "image" ? "已复制图片" : "复制图片"}</Text>
              </Button>
              <Button
                testID="download-png"
                disabled={!result()!.preview || previewLoading() || downloading()}
                busy={downloading()}
                onPress={downloadPng}
                class="px-4 py-2.5 rounded-xl bg-white border border-slate-200 active:bg-slate-50 disabled:opacity-50"
              >
                <Text class="text-slate-700 text-sm font-semibold">{downloading() ? "正在准备…" : "下载 PNG"}</Text>
              </Button>
              <Button
                testID="retry"
                disabled={busy()}
                onPress={retry}
                class="px-4 py-2.5 rounded-xl bg-white border border-slate-200 active:bg-slate-50 disabled:opacity-50"
              >
                <Text class="text-slate-700 text-sm font-semibold">重新识别</Text>
              </Button>
            </View>

            {result()!.requestId ? (
              <Text class="text-xs text-slate-400">请求 ID：{result()!.requestId!}</Text>
            ) : null}
          </View>
        ) : null}

        {!busy() && !result() ? (
          <View class="rounded-3xl bg-white border border-slate-200 p-6 flex flex-col gap-2 items-center">
            <Text class="text-3xl">📐</Text>
            <Text class="text-base font-semibold text-slate-800">粘贴、拖拽或选择一张公式图片开始识别</Text>
            <Text class="text-sm text-slate-500">识别结果会显示 LaTeX 代码，并生成可直接复制或下载的 PNG 预览。</Text>
          </View>
        ) : null}

        <View testID="usage-panel" class="rounded-2xl bg-white border border-slate-200 px-4 py-3 flex flex-col gap-2">
          <View class="flex flex-row items-center justify-between">
            <Text class="text-sm font-semibold text-slate-700">使用统计</Text>
            <Text testID="usage-total" class="text-sm text-slate-500">累计识别 {usage().total} 次</Text>
          </View>
          <View class="flex flex-row flex-wrap gap-4">
            <Text testID="usage-standard" class="text-xs text-slate-500">
              标准模型 {usage().models.standard.count} 次
              {usage().models.standard.count > 0
                ? ` · 平均 ${formatSeconds(usage().models.standard.totalElapsed / usage().models.standard.count)}`
                : ""}
            </Text>
            <Text testID="usage-turbo" class="text-xs text-slate-500">
              Turbo 模型 {usage().models.turbo.count} 次
              {usage().models.turbo.count > 0
                ? ` · 平均 ${formatSeconds(usage().models.turbo.totalElapsed / usage().models.turbo.count)}`
                : ""}
            </Text>
          </View>
          <Text class="text-xs text-slate-400">统计仅保存在当前浏览器中，不会跨设备同步。</Text>
        </View>

        <View class="flex flex-row flex-wrap items-center justify-between gap-2 pb-2">
          <Text class="text-xs text-slate-400">由 SimpleTex 提供识别能力 · 预览与导出均在浏览器内完成</Text>
          <Button testID="open-simpletex" role="link" onPress={openSimpleTex} class="px-2 py-1">
            <Text class="text-xs font-medium text-indigo-600">SimpleTex ↗</Text>
          </Button>
        </View>
      </View>
    </Scroll>
  );
}

mount(App);
