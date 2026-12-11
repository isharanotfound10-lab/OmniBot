import importlib.util
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "direct_file_downloader.py"
SPEC = importlib.util.spec_from_file_location("direct_file_downloader", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class FakeResponse:
    def __init__(self, url="https://files.example.test/download", headers=None):
        self.url = url
        self.headers = headers or {}


class DirectDownloaderTests(unittest.TestCase):
    def test_accepts_public_https_ip(self):
        MODULE.validate_public_url("https://8.8.8.8/file")

    def test_rejects_private_ip(self):
        with self.assertRaisesRegex(ValueError, "non-public"):
            MODULE.validate_public_url("http://127.0.0.1/file")

    def test_rejects_non_http_scheme(self):
        with self.assertRaisesRegex(ValueError, "HTTP or HTTPS"):
            MODULE.validate_public_url("file:///etc/passwd")

    def test_uses_content_disposition_filename(self):
        response = FakeResponse(headers={"Content-Disposition": "attachment; filename*=UTF-8''hello%20world.bin"})
        self.assertEqual(MODULE.filename_from_response(response), "hello world.bin")

    def test_falls_back_to_url_path_filename(self):
        response = FakeResponse(url="https://files.example.test/files/archive.data?token=abc")
        self.assertEqual(MODULE.filename_from_response(response), "archive.data")

    def test_detects_html_content_type(self):
        self.assertTrue(MODULE.is_html_response("text/html", b"binary"))

    def test_detects_html_signature_without_html_mime(self):
        self.assertTrue(MODULE.is_html_response("application/octet-stream", b"<!doctype html><html>"))

    def test_accepts_unknown_binary_type(self):
        self.assertFalse(MODULE.is_html_response("application/octet-stream", b"\\x00\\x01\\x02"))

    def test_recognizes_media_url_by_extension(self):
        self.assertTrue(MODULE.looks_like_media_url("https://example.test/video.mp4"))
        self.assertFalse(MODULE.looks_like_media_url("https://example.test/watch?id=1"))

    def test_uses_browser_like_request_headers(self):
        session = MODULE.make_session()
        try:
            self.assertIn("Chrome/", session.headers["User-Agent"])
            self.assertEqual(session.headers["Accept-Language"], "en-US,en;q=0.9")
        finally:
            session.close()

    def test_adds_html_extension(self):
        self.assertEqual(MODULE.html_filename("example"), "example.html")
        self.assertEqual(MODULE.html_filename("example.html"), "example.html")
        self.assertEqual(MODULE.html_filename("example.htm"), "example.htm")


if __name__ == "__main__":
    unittest.main()
