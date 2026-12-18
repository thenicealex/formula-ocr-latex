import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(root, "dist");
const port = Number(process.env.PORT || 3000);
const recognizePort = Number(process.env.RECOGNIZE_PORT || 8791);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".br": "application/octet-stream",
  ".gz": "application/octet-stream",
};

function pythonBinary() {
  const venv = join(root, ".venv", "bin", "python");
  return existsSync(venv) ? venv : "python3";
}

async function build() {
  const result = spawnSync(process.execPath, [join(root, "scripts", "build.mjs")], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function startRecognizeServer() {
  return spawn(
    pythonBinary(),
    [join(root, "scripts", "recognize_dev_server.py"), String(recognizePort)],
    { cwd: root, stdio: "inherit" },
  );
}

function proxyRecognize(req, res) {
  const upstream = httpRequest(
    {
      hostname: "127.0.0.1",
      port: recognizePort,
      path: req.url,
      method: req.method,
      headers: req.headers,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstream.on("error", () => {
    res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "无法连接本地识别服务，请确认 Python 依赖已安装。" }));
  });
  req.pipe(upstream);
}

async function handleFormula(req, res) {
  try {
    const module = await import("../api/formula.mjs");
    await module.default(req, res);
  } catch {
    res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "公式渲染服务发生异常，请稍后重试。" }));
  }
}

function serveStatic(req, res) {
  const urlPath = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  const relative = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  let filePath = resolve(distDir, relative);
  if (!filePath.startsWith(distDir)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    filePath = join(distDir, "index.html");
  }
  if (!existsSync(filePath)) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  const data = readFileSync(filePath);
  const type = MIME[extname(filePath)] || "application/octet-stream";
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(data);
}

await build();
const pythonServer = startRecognizeServer();
process.on("exit", () => pythonServer.kill());
process.on("SIGINT", () => {
  pythonServer.kill();
  process.exit(0);
});
process.on("SIGTERM", () => {
  pythonServer.kill();
  process.exit(0);
});

createServer(async (req, res) => {
  const pathname = new URL(req.url, "http://localhost").pathname;
  if (pathname === "/api/recognize") {
    proxyRecognize(req, res);
    return;
  }
  if (pathname === "/api/formula") {
    await handleFormula(req, res);
    return;
  }
  serveStatic(req, res);
}).listen(port, "127.0.0.1", () => {
  console.log(`Local preview: http://127.0.0.1:${port}`);
});
