import hashlib
import io
import json
import os
import re
import secrets
import string
import threading
import time
from http.server import BaseHTTPRequestHandler
from pathlib import Path

import requests
from dotenv import load_dotenv
from PIL import Image, ImageOps, UnidentifiedImageError

try:
    from curl_cffi import CurlMime
    from curl_cffi import requests as browser_requests
except ImportError:  # pragma: no cover - fallback for minimal local installs
    CurlMime = None
    browser_requests = None

load_dotenv(Path(__file__).resolve().parent.parent / ".env")

MAX_UPLOAD_BYTES = 4 * 1024 * 1024
MAX_IMAGE_PIXELS = 24_000_000
MAX_IMAGE_SIDE = 4096
MAX_PNG_BYTES = 8 * 1024 * 1024
UPSTREAM_TIMEOUT_SECONDS = 18
RATE_LIMIT_REQUESTS = 12
RATE_LIMIT_WINDOW_SECONDS = 60
Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
MODEL_URLS = {
    "standard": "https://server.simpletex.cn/api/latex_ocr",
    "turbo": "https://server.simpletex.cn/api/latex_ocr_turbo",
}
ALLOWED_IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp"}
SIGN_CHARS = string.ascii_letters + string.digits
UPSTREAM_MESSAGES = {
    "req_unauthorized": "鉴权失败，请检查 APP ID 与 APP Secret。",
    "resource_no_valid": "没有可用识别额度，请检查 SimpleTex 账户余额或资源包。",
    "image_missing": "未收到图片，请重新上传或粘贴。",
    "image_oversize": "图片过大，请压缩后重试。",
    "exceed_max_qps": "请求过于频繁，请稍后重试。",
    "exceed_max_ccy": "当前请求过多，请稍后重试。",
    "sever_closed": "SimpleTex 服务维护中，请稍后重试。",
    "server_inference_error": "SimpleTex 推理失败，请重新识别或切换模型。",
    "image_proc_error": "图片处理失败，请换一张清晰的图片重试。",
}
STATUS_MESSAGES = {
    401: "鉴权失败，请检查 APP ID 与 APP Secret。",
    402: "没有可用识别额度，请检查 SimpleTex 账户余额或资源包。",
    413: "图片缺失或过大，请重新上传或压缩后重试。",
    429: "请求过于频繁，请稍后重试。",
    503: "SimpleTex 服务维护中，请稍后重试。",
}


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


class RecognitionResult(dict):
    pass


_rate_limit_buckets: dict[str, tuple[float, int]] = {}
_rate_limit_lock = threading.Lock()


def _client_ip(headers) -> str:
    for name in ("cf-connecting-ip", "x-real-ip", "x-forwarded-for"):
        value = headers.get(name)
        if value:
            return value.split(",")[0].strip() or "unknown"
    return "unknown"


def check_rate_limit(headers) -> None:
    """Fail-safe per-instance limiter; Vercel Firewall provides the global limit."""
    if RATE_LIMIT_REQUESTS <= 0:
        return
    now = time.monotonic()
    key = _client_ip(headers)
    with _rate_limit_lock:
        reset_at, count = _rate_limit_buckets.get(key, (0.0, 0))
        if now >= reset_at:
            reset_at = now + RATE_LIMIT_WINDOW_SECONDS
            count = 0
        count += 1
        _rate_limit_buckets[key] = (reset_at, count)
        if len(_rate_limit_buckets) > 10_000:
            _rate_limit_buckets.clear()
    if count > RATE_LIMIT_REQUESTS:
        raise ApiError(429, "请求过于频繁，请稍后重试。")


def build_signed_headers(
    data: dict,
    app_id: str,
    app_secret: str,
    timestamp: int | None = None,
    random_str: str | None = None,
) -> dict[str, str]:
    """Generate SimpleTex request headers, including the sorted md5 signature."""
    headers = {
        "app-id": app_id,
        "random-str": random_str
        if random_str is not None
        else "".join(secrets.choice(SIGN_CHARS) for _ in range(16)),
        "timestamp": str(int(time.time()) if timestamp is None else timestamp),
    }
    values = {**data, **headers}
    sign_source = "&".join(f"{key}={values[key]}" for key in sorted(values))
    headers["sign"] = hashlib.md5(f"{sign_source}&secret={app_secret}".encode()).hexdigest()
    return headers


def _resize_for_ocr(image: Image.Image) -> Image.Image:
    width, height = image.size
    if width <= 0 or height <= 0:
        raise ApiError(400, "图片尺寸无效，请换一张图片重试。")
    if width * height > MAX_IMAGE_PIXELS:
        raise ApiError(413, "图片像素过大，请裁剪或压缩后重试。")

    scale = min(1.0, MAX_IMAGE_SIDE / max(width, height))
    if scale < 1.0:
        image = image.resize(
            (max(1, round(width * scale)), max(1, round(height * scale))),
            Image.Resampling.LANCZOS,
        )
    return image


def convert_image_to_png(image_bytes: bytes) -> bytes:
    """Orient, downscale, flatten transparency and encode as PNG for SimpleTex."""
    try:
        with Image.open(io.BytesIO(image_bytes)) as source:
            width, height = source.size
            if width * height > MAX_IMAGE_PIXELS:
                raise ApiError(413, "图片像素过大，请裁剪或压缩后重试。")

            image = ImageOps.exif_transpose(source)
            image = _resize_for_ocr(image)
            if image.mode in ("RGBA", "LA", "PA") or (image.mode == "P" and "transparency" in image.info):
                rgba = image.convert("RGBA")
                background = Image.new("RGB", rgba.size, (255, 255, 255))
                background.paste(rgba, mask=rgba.getchannel("A"))
                image = background
            elif image.mode != "RGB":
                image = image.convert("RGB")

            for _ in range(3):
                output = io.BytesIO()
                image.save(output, format="PNG")
                png = output.getvalue()
                if len(png) <= MAX_PNG_BYTES:
                    return png
                ratio = (MAX_PNG_BYTES / len(png)) ** 0.5 * 0.92
                width, height = image.size
                image = image.resize(
                    (max(1, round(width * ratio)), max(1, round(height * ratio))),
                    Image.Resampling.LANCZOS,
                )
            raise ApiError(413, "图片过大，请裁剪或压缩后重试。")
    except ApiError:
        raise
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError) as exc:
        raise ApiError(400, "无法读取图片，请使用 PNG、JPG 或 WEBP 格式的图片。") from exc


def simpletex_error_message(status_code: int, payload: dict) -> str:
    error_type = payload.get("errType") or payload.get("error_type")
    message = UPSTREAM_MESSAGES.get(error_type) or STATUS_MESSAGES.get(
        status_code, f"SimpleTex 识别失败（HTTP {status_code}）。"
    )
    request_id = payload.get("request_id")
    if request_id:
        message += f" 请求 ID：{request_id}"
    return message


def post_to_simpletex(api_url: str, data: dict, png_bytes: bytes, headers: dict):
    """Send the multipart request with a browser TLS fingerprint when possible.

    SimpleTex sits behind Cloudflare and rejects datacenter requests with
    Cloudflare error 1010 when they look like a stock Python HTTP client.
    """
    if browser_requests is not None and CurlMime is not None:
        multipart = CurlMime()
        try:
            multipart.addpart(
                name="file",
                filename="formula.png",
                content_type="image/png",
                data=png_bytes,
            )
            return browser_requests.post(
                api_url,
                multipart=multipart,
                headers=headers,
                timeout=UPSTREAM_TIMEOUT_SECONDS,
                impersonate="chrome110",
            )
        finally:
            close = getattr(multipart, "close", None)
            if callable(close):
                close()
    return requests.post(
        api_url,
        data=data,
        files={"file": ("formula.png", png_bytes, "image/png")},
        headers=headers,
        timeout=UPSTREAM_TIMEOUT_SECONDS,
    )


def call_simpletex(
    png_bytes: bytes, model: str, app_id: str, app_secret: str
) -> RecognitionResult:
    api_url = MODEL_URLS[model]
    data: dict = {}
    try:
        headers = build_signed_headers(data, app_id, app_secret)
        headers.update({"Accept": "application/json, text/plain, */*"})
        response = post_to_simpletex(api_url, data, png_bytes, headers)
    except requests.Timeout as exc:
        raise ApiError(504, "连接 SimpleTex 超时，请稍后重新识别。") from exc
    except requests.RequestException as exc:
        raise ApiError(502, "无法连接 SimpleTex，请检查网络后重试。") from exc
    except Exception as exc:  # curl_cffi raises its own exception hierarchy
        if exc.__class__.__name__ in {"Timeout", "TimeoutException"}:
            raise ApiError(504, "连接 SimpleTex 超时，请稍后重新识别。") from exc
        raise ApiError(502, "无法连接 SimpleTex，请检查网络后重试。") from exc

    try:
        payload = response.json()
    except ValueError as exc:
        raise ApiError(502, f"SimpleTex 返回了无效响应（HTTP {response.status_code}）。") from exc
    if not isinstance(payload, dict):
        raise ApiError(502, f"SimpleTex 返回了无效响应（HTTP {response.status_code}）。")
    if not response.ok or not payload.get("status"):
        status = response.status_code if 400 <= response.status_code < 600 else 502
        raise ApiError(status, simpletex_error_message(response.status_code, payload))

    result = payload.get("res")
    latex = result.get("latex") if isinstance(result, dict) else None
    if not isinstance(latex, str) or not latex:
        raise ApiError(502, "SimpleTex 未返回 LaTeX 结果。")
    confidence = result.get("conf")
    request_id = payload.get("request_id")
    return {
        "latex": latex,
        "confidence": confidence if isinstance(confidence, (int, float)) else None,
        "requestId": request_id if isinstance(request_id, str) else None,
    }


def recognize_image(
    image_bytes: bytes,
    content_type: str,
    model: str,
    app_id: str | None = None,
    app_secret: str | None = None,
) -> RecognitionResult:
    if model not in MODEL_URLS:
        raise ApiError(400, "不支持的识别模型。")
    mime = (content_type or "").split(";")[0].strip().lower()
    if mime == "image/jpg":
        mime = "image/jpeg"
    if mime not in ALLOWED_IMAGE_TYPES:
        raise ApiError(415, "仅支持 PNG、JPG 或 WEBP 图片。")
    if not image_bytes:
        raise ApiError(400, "未收到图片，请重新上传或粘贴。")
    if len(image_bytes) > MAX_UPLOAD_BYTES:
        raise ApiError(413, "图片不能超过 4 MB，请裁剪或压缩后重试。")

    png_bytes = convert_image_to_png(image_bytes)

    resolved_id = (app_id if app_id is not None else os.getenv("SIMPLETEX_APP_ID", "")).strip()
    resolved_secret = (
        app_secret if app_secret is not None else os.getenv("SIMPLETEX_APP_SECRET", "")
    ).strip()
    if not resolved_id or not resolved_secret:
        raise ApiError(500, "未配置 SimpleTex 凭据。请设置 SIMPLETEX_APP_ID 和 SIMPLETEX_APP_SECRET。")
    return call_simpletex(png_bytes, model, resolved_id, resolved_secret)


class handler(BaseHTTPRequestHandler):
    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        request_id = getattr(self, "request_id", "")
        if request_id:
            self.send_header("X-Request-Id", request_id)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        started = time.monotonic()
        supplied = (self.headers.get("X-Request-Id") or "").strip()
        self.request_id = (
            supplied
            if re.fullmatch(r"[A-Za-z0-9._-]{1,64}", supplied)
            else secrets.token_hex(8)
        )
        status = 500
        model = "standard"
        image_size = 0
        try:
            check_rate_limit(self.headers)
            raw_length = self.headers.get("Content-Length")
            if raw_length is None:
                raise ApiError(411, "请求缺少图片内容。")
            try:
                length = int(raw_length)
            except ValueError as exc:
                raise ApiError(400, "请求格式无效。") from exc
            if length <= 0:
                raise ApiError(400, "未收到图片，请重新上传或粘贴。")
            if length > MAX_UPLOAD_BYTES:
                raise ApiError(413, "图片不能超过 4 MB，请裁剪或压缩后重试。")
            image_bytes = self.rfile.read(length)
            image_size = len(image_bytes)
            model = (self.headers.get("X-Model") or "standard").strip().lower()
            result = recognize_image(image_bytes, self.headers.get("Content-Type", ""), model)
            status = 200
            self.send_json(status, result)
        except ApiError as exc:
            status = exc.status
            self.send_json(status, {"error": exc.message})
        except Exception:  # noqa: BLE001 - never leak internals to the browser
            self.send_json(status, {"error": "识别服务发生异常，请稍后重试。"})
        finally:
            print(
                json.dumps(
                    {
                        "event": "recognize_request",
                        "route": "/api/recognize",
                        "request_id": self.request_id,
                        "status": status,
                        "duration_ms": round((time.monotonic() - started) * 1000),
                        "model": model,
                        "image_bytes": image_size,
                    },
                    ensure_ascii=False,
                ),
                flush=True,
            )

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.send_header("Allow", "POST, OPTIONS")
        self.send_header("Content-Length", "0")
        self.end_headers()
