import hashlib
import io
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from api import recognize  # noqa: E402
from api.recognize import (  # noqa: E402
    ApiError,
    build_signed_headers,
    call_simpletex,
    check_rate_limit,
    convert_image_to_png,
    recognize_image,
    simpletex_error_message,
)


class SigningTests(unittest.TestCase):
    def test_build_signed_headers_is_deterministic(self):
        headers = build_signed_headers(
            {"foo": "bar"},
            "app-id-value",
            "app-secret-value",
            timestamp=1700000000,
            random_str="abcdef1234567890",
        )
        values = {"foo": "bar", **headers}
        values.pop("sign")
        source = "&".join(f"{key}={values[key]}" for key in sorted(values))
        expected = hashlib.md5(f"{source}&secret=app-secret-value".encode()).hexdigest()
        self.assertEqual(headers["sign"], expected)
        self.assertEqual(headers["app-id"], "app-id-value")
        self.assertEqual(headers["timestamp"], "1700000000")
        self.assertEqual(headers["random-str"], "abcdef1234567890")


class ImageConversionTests(unittest.TestCase):
    def test_transparent_image_is_flattened_onto_white(self):
        source = Image.new("RGBA", (2, 2), (255, 0, 0, 0))
        buffer = io.BytesIO()
        source.save(buffer, format="PNG")

        png = convert_image_to_png(buffer.getvalue())
        with Image.open(io.BytesIO(png)) as result:
            self.assertEqual(result.mode, "RGB")
            self.assertEqual(result.getpixel((0, 0)), (255, 255, 255))

    def test_invalid_image_raises_api_error(self):
        with self.assertRaises(ApiError) as context:
            convert_image_to_png(b"not an image")
        self.assertEqual(context.exception.status, 400)

    def test_oversized_pixel_count_is_rejected(self):
        source = Image.new("RGB", (2, 2), (255, 255, 255))
        buffer = io.BytesIO()
        source.save(buffer, format="PNG")

        with patch("api.recognize.MAX_IMAGE_PIXELS", 1):
            with self.assertRaises(ApiError) as context:
                convert_image_to_png(buffer.getvalue())
        self.assertEqual(context.exception.status, 413)
        self.assertIn("像素过大", context.exception.message)

    def test_wide_image_is_downscaled_before_png_encoding(self):
        source = Image.new("RGB", (5000, 100), (255, 255, 255))
        buffer = io.BytesIO()
        source.save(buffer, format="PNG")

        with patch("api.recognize.MAX_IMAGE_SIDE", 1000):
            png = convert_image_to_png(buffer.getvalue())
        with Image.open(io.BytesIO(png)) as result:
            self.assertLessEqual(max(result.size), 1000)


class RateLimitTests(unittest.TestCase):
    def test_rate_limit_blocks_after_twelve_requests(self):
        recognize._rate_limit_buckets.clear()
        headers = {"cf-connecting-ip": "198.51.100.88"}
        try:
            for _ in range(12):
                check_rate_limit(headers)
            with self.assertRaises(ApiError) as context:
                check_rate_limit(headers)
            self.assertEqual(context.exception.status, 429)
            self.assertIn("请求过于频繁", context.exception.message)
        finally:
            recognize._rate_limit_buckets.clear()


class SimpleTexTests(unittest.TestCase):
    def test_error_message_maps_known_types_and_includes_request_id(self):
        message = simpletex_error_message(401, {"errType": "req_unauthorized", "request_id": "abc"})
        self.assertIn("鉴权失败", message)
        self.assertIn("abc", message)
        self.assertIn("HTTP 500", simpletex_error_message(500, {}))

    @patch("api.recognize.post_to_simpletex")
    def test_call_simpletex_parses_result(self, post):
        response = Mock()
        response.status_code = 200
        response.ok = True
        response.json.return_value = {
            "status": True,
            "res": {"latex": "x^2", "conf": 0.95},
            "request_id": "rid-1",
        }
        post.return_value = response

        result = call_simpletex(b"png", "standard", "id", "secret")
        self.assertEqual(result["latex"], "x^2")
        self.assertEqual(result["confidence"], 0.95)
        self.assertEqual(result["requestId"], "rid-1")

    @patch("api.recognize.post_to_simpletex")
    def test_call_simpletex_maps_upstream_errors(self, post):
        response = Mock()
        response.status_code = 429
        response.ok = False
        response.json.return_value = {"status": False, "errType": "exceed_max_qps"}
        post.return_value = response

        with self.assertRaises(ApiError) as context:
            call_simpletex(b"png", "standard", "id", "secret")
        self.assertEqual(context.exception.status, 429)
        self.assertIn("请求过于频繁", context.exception.message)

    def test_recognize_image_validates_before_network(self):
        with self.assertRaises(ApiError) as model_error:
            recognize_image(b"x", "image/png", "unknown")
        self.assertEqual(model_error.exception.status, 400)

        with self.assertRaises(ApiError) as type_error:
            recognize_image(b"x", "text/plain", "standard")
        self.assertEqual(type_error.exception.status, 415)

        with self.assertRaises(ApiError) as empty_error:
            recognize_image(b"", "image/png", "standard")
        self.assertEqual(empty_error.exception.status, 400)


if __name__ == "__main__":
    unittest.main()
