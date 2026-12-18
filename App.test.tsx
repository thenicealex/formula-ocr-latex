import { expect, open, test } from "nsh/test";

const IMAGE = {
  dataUrl:
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  name: "formula.png",
  size: 2048,
  mime: "image/png",
  width: 640,
  height: 240,
};

const PREVIEW = {
  dataUrl:
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  width: 320,
  height: 96,
};

type Handler = unknown | ((data: unknown) => unknown);

function makeHandlers(overrides: Record<string, Handler> = {}) {
  const handlers: Record<string, Handler> = {
    "latexocr.chooseImage": () => IMAGE,
    "latexocr.readClipboardImage": () => IMAGE,
    "latexocr.recognize": (data: unknown) => {
      const model = (data as { model?: string })?.model === "turbo" ? "turbo" : "standard";
      return { latex: "E = mc^2", confidence: 0.98, requestId: "req-1", model };
    },
    "latexocr.cancelRecognition": () => ({ cancelled: true }),
    "latexocr.renderPng": () => PREVIEW,
    "latexocr.copyText": () => ({ copied: true }),
    "latexocr.copyPng": () => ({ copied: true }),
    "latexocr.downloadPng": () => ({ downloaded: true }),
    "latexocr.openUrl": () => ({ opened: true }),
    ...overrides,
  };
  return handlers;
}

test("renders the dashboard and empty state", async () => {
  const app = await open("./App.tsx", { host: { handlers: makeHandlers() } });
  expect(app.texts()).toContain("LaTeX OCR");
  expect(app.texts()).toContain("累计识别 0 次");
  expect(app.shows("id:choose-image")).toBe(true);
  expect(app.shows("id:paste-image")).toBe(true);
  expect(app.shows("id:result-card")).toBe(false);
});

test("recognizes an image, shows preview, copies and downloads", async () => {
  const app = await open("./App.tsx", { host: { handlers: makeHandlers() } });
  await app.press("id:choose-image");
  await app.waitFor("id:result-card");
  expect(app.texts()).toContain("E = mc^2");
  await app.waitUntil(() => app.shows("id:formula-preview"));
  expect(app.texts()).toContain("累计识别 1 次");

  const stored = JSON.parse(Object.values(app.storage())[0] || "{}");
  expect(stored.total).toBe(1);
  expect(stored.models.standard.count).toBe(1);

  await app.press("id:copy-latex");
  await app.waitUntil(() => app.host.calls().some((call) => call.name === "latexocr.copyText"));
  const copyCall = app.host.calls().find((call) => call.name === "latexocr.copyText");
  expect(copyCall?.data).toEqual({ text: "E = mc^2" });

  await app.press("id:copy-png");
  await app.waitUntil(() => app.host.calls().some((call) => call.name === "latexocr.copyPng"));

  await app.press("id:download-png");
  await app.waitUntil(() => app.host.calls().some((call) => call.name === "latexocr.downloadPng"));
  const downloadCall = app.host.calls().find((call) => call.name === "latexocr.downloadPng");
  expect((downloadCall?.data as { dataUrl?: string })?.dataUrl).toBe(PREVIEW.dataUrl);
});

test("switching models re-recognizes and tracks per-model usage", async () => {
  const app = await open("./App.tsx", { host: { handlers: makeHandlers() } });
  await app.press("id:choose-image");
  await app.waitFor("id:result-card");

  await app.press("id:model-turbo");
  await app.waitUntil(
    () => app.host.calls().filter((call) => call.name === "latexocr.recognize").length === 2,
  );
  await app.waitFor("id:result-card");
  const recognizes = app.host.calls().filter((call) => call.name === "latexocr.recognize");
  expect((recognizes[1].data as { model?: string }).model).toBe("turbo");
  await app.waitUntil(() => app.texts().some((text) => text.startsWith("Turbo 模型 1 次")));
  expect(app.texts()).toContain("累计识别 2 次");
});

test("shows an error and retries", async () => {
  let attempts = 0;
  const handlers = makeHandlers({
    "latexocr.recognize": (data: unknown) => {
      attempts += 1;
      if (attempts === 1) throw new Error("服务暂时不可用，请稍后重试。");
      const model = (data as { model?: string })?.model === "turbo" ? "turbo" : "standard";
      return { latex: "x^2 + y^2 = z^2", confidence: null, requestId: null, model };
    },
  });
  const app = await open("./App.tsx", { host: { handlers } });
  await app.press("id:choose-image");
  await app.waitFor("id:error-banner");
  expect(app.texts()).toContain("服务暂时不可用，请稍后重试。");
  expect(app.texts()).toContain("累计识别 0 次");

  await app.press("id:retry");
  await app.waitFor("id:result-card");
  expect(app.texts()).toContain("x^2 + y^2 = z^2");
  expect(app.texts()).toContain("累计识别 1 次");
});

test("handles pasted images and clipboard errors from the host", async () => {
  const app = await open("./App.tsx", { host: { handlers: makeHandlers() } });
  await app.host.send("latexocr.imagePasted", IMAGE);
  await app.waitFor("id:result-card");
  expect(app.texts()).toContain("E = mc^2");

  await app.host.send("latexocr.pasteError", { message: "剪贴板中没有图片。" });
  await app.waitFor("id:error-banner");
  expect(app.texts()).toContain("剪贴板中没有图片。");
});
