# LaTeX OCR

使用 [NSH](https://nsh.dev/) 重构的公式 OCR 网页应用：粘贴、拖拽或选择公式图片，调用 SimpleTex 识别为 LaTeX，并在浏览器内生成、复制和下载 PNG 预览。

在线体验：<https://latex.bitw.top>

## 界面预览

![LaTeX OCR 首页](assets/app-preview.png)

![识别结果与 LaTeX 导出](assets/app-preview-result.png)

## 功能

- 支持 **标准模型 / Turbo 模型**，切换模型会自动重新识别当前图片
- 支持 Ctrl/⌘ + V 粘贴截图、拖拽图片、选择本地图片
- 展示识别置信度、耗时、请求 ID 与 LaTeX 代码
- 一键复制 LaTeX、复制 PNG、下载 PNG
- 使用统计仅保存在当前浏览器的 `localStorage`（通过 NSH `Storage`），不跨设备同步
- 响应式界面，使用 NSH + Tailwind CSS 构建

## 安全与限制

- 单次上传最多 **4 MB**；解码像素不超过 **2400 万**，长边会压缩到 **4096 px**。
- 识别和公式渲染均有 **15–25 秒**客户端超时，可随时取消。
- LaTeX 最多 **4000 字符**，请求体不超过 **64 KB**，生成的 SVG 不超过 **1 MB**。
- `/api/recognize` 与 `/api/formula` 的目标限流为每 IP **12 次/分钟**；Vercel Firewall 同时配置了 12 次/分钟规则（按区域计数，跨区域可能略有偏差）。
- 应用层还会按转发头中的真实客户端 IP 做实例级兜底；站点经过 Cloudflare 代理时，不同函数实例的计数彼此独立，因此这是尽力而为的额外保护。
- SimpleTex 凭据仅存在于服务端环境变量，前端不会接触 App Secret。

## 技术结构

| 路径 | 说明 |
| --- | --- |
| `App.tsx` | NSH 前端应用入口 |
| `host.js` | Web 宿主模块：图片选择/压缩、剪贴板、下载、拖拽与 API 请求 |
| `api/recognize.py` | Vercel Python Function：SimpleTex OCR 代理 |
| `api/formula.mjs` | Vercel Node Function：MathJax LaTeX → SVG 渲染 |
| `scripts/build.mjs` | 安装/定位 NSH，打包 Web 静态站到 `dist/` |
| `scripts/dev.mjs` | 本地构建并启动静态站 + API 预览 |
| `tests/`、`App.test.tsx` | Node、Python 与 NSH UI 测试 |

## 环境变量

在 `.env`（本地）或 Vercel 项目环境变量中配置：

```bash
SIMPLETEX_APP_ID=...
SIMPLETEX_APP_SECRET=...
```

## 本地开发

```bash
npm install
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
npm run dev
```

打开 `http://127.0.0.1:3000`。也可以使用 `nsh run App.tsx --target web --port 8790` 进行前端热更新开发（API 需另行代理到 `/api`）。

## 测试与构建

```bash
npm test        # Formula API + NSH UI + Python API 测试
npm run build   # 生成本地 dist/ 静态站点（Vercel 远程构建直接使用仓库内预构建的 dist/）
```

> 说明：`nsh` Linux CLI 需要较新的运行环境，Vercel 构建镜像中无法执行，因此 `dist/` 会随仓库提交；修改前端后请先在本地执行 `npm run build` 并提交更新后的 `dist/`。CI 会校验 `dist/` 是否与源码同步。

## CI

`.github/workflows/ci.yml` 会在 Node 22 / Python 3.12 环境执行：

```bash
npm ci
python -m pip install -r requirements.txt
npm run build
npm test
git diff --exit-code -- dist
```

构建脚本会校验 NSH 发布包的 SHA-256，避免下载被篡改的 CLI。依赖版本固定在 `requirements.txt` 与 `package-lock.json` 中。

## 安全响应头与 SEO

`vercel.json` 为全站设置 `X-Content-Type-Options`、`Referrer-Policy`、`Permissions-Policy`、`X-Frame-Options` 和 CSP `frame-ancestors` 等响应头；构建后处理会写入中文 `lang`、页面标题、描述、canonical、favicon、Open Graph/Twitter 卡片和 PWA manifest。

## 部署

项目已配置 `vercel.json`：构建命令为 `npm run build`，静态产物目录为 `dist/`，`api/` 下两个接口自动作为 Vercel Functions 部署。

```bash
vercel --prod
```
