import importlib.util
import unittest
import tempfile
import requests
from types import SimpleNamespace
from unittest.mock import patch
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "direct_file_downloader.py"
SPEC = importlib.util.spec_from_file_location("direct_file_downloader", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class FakeResponse:
    def __init__(self, url="https://files.example.test/download", headers=None):
        self.url = url
        self.headers = headers or {}


class DownloadResponse:
    def __init__(self, url, body, headers=None, status_code=200):
        self.url = url
        self.body = body
        self.headers = headers or {}
        self.status_code = status_code
        self.history = []
        self.closed = False

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")

    def iter_content(self, chunk_size=4096):
        for offset in range(0, len(self.body), chunk_size):
            yield self.body[offset:offset + chunk_size]

    def close(self):
        self.closed = True


class DownloadSession:
    def __init__(self, responses):
        self.responses = list(responses)
        self.headers = {}
        self.calls = []

    def get(self, url, **kwargs):
        self.calls.append((url, kwargs))
        return self.responses.pop(0)

    def close(self):
        pass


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

    def test_redirect_adds_origin_only_referer_across_hosts(self):
        session = MODULE.BrowserRedirectSession()
        try:
            previous = requests.Request("GET", "https://source.example.test/path/file.mp4?token=secret").prepare()
            redirected = requests.Request("GET", "https://cdn.example.test/file.mp4").prepare()
            session.rebuild_auth(redirected, SimpleNamespace(request=previous))
            self.assertEqual(redirected.headers["Referer"], "https://source.example.test/")
            self.assertNotIn("secret", redirected.headers["Referer"])
        finally:
            session.close()

    def test_redirect_keeps_full_referer_for_same_host(self):
        session = MODULE.BrowserRedirectSession()
        try:
            previous = requests.Request("GET", "https://files.example.test/start?id=7").prepare()
            redirected = requests.Request("GET", "https://files.example.test/final.bin").prepare()
            session.rebuild_auth(redirected, SimpleNamespace(request=previous))
            self.assertEqual(redirected.headers["Referer"], previous.url)
        finally:
            session.close()

    def test_explicit_referer_is_not_overwritten(self):
        session = MODULE.BrowserRedirectSession()
        try:
            previous = requests.Request("GET", "https://source.example.test/file").prepare()
            redirected = requests.Request(
                "GET", "https://cdn.example.test/file",
                headers={"Referer": "https://page.example.test/watch"}
            ).prepare()
            session.rebuild_auth(redirected, SimpleNamespace(request=previous))
            self.assertEqual(redirected.headers["Referer"], "https://page.example.test/watch")
        finally:
            session.close()


    def test_download_starts_with_plain_get_not_range_probe(self):
        body = b"hello"
        response = DownloadResponse(
            "https://8.8.8.8/file.bin", body,
            {"Content-Type": "application/octet-stream", "Content-Length": "5"}
        )
        session = DownloadSession([response])
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(MODULE, "make_session", return_value=session):
                result = MODULE.download("https://8.8.8.8/file.bin", Path(directory))
            self.assertEqual(Path(result["path"]).read_bytes(), body)
            self.assertNotIn("Range", session.calls[0][1].get("headers", {}))

    def test_rejects_html_returned_for_media_download_url(self):
        response = DownloadResponse(
            "https://8.8.8.8/video.mp4", b"<!doctype html><html>blocked</html>",
            {"Content-Type": "text/html", "Content-Length": "39"}
        )
        session = DownloadSession([response])
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(MODULE, "make_session", return_value=session):
                with self.assertRaisesRegex(RuntimeError, "returned HTML"):
                    MODULE.download("https://8.8.8.8/video.mp4", Path(directory))


    def test_browser_fallback_runs_only_after_normal_download_fails(self):
        expected = {"path": "/tmp/browser-file.bin", "filename": "browser-file.bin"}
        with patch.object(MODULE, "download", side_effect=RuntimeError("normal failed")) as normal:
            with patch.object(MODULE, "download_with_browser", return_value=expected) as browser:
                result = MODULE.download_with_fallback(
                    "https://8.8.8.8/file.bin", Path("/tmp"), 32
                )
        self.assertEqual(result, expected)
        normal.assert_called_once()
        browser.assert_called_once()

    def test_browser_fallback_is_skipped_when_normal_download_succeeds(self):
        expected = {"path": "/tmp/normal-file.bin", "filename": "normal-file.bin"}
        with patch.object(MODULE, "download", return_value=expected) as normal:
            with patch.object(MODULE, "download_with_browser") as browser:
                result = MODULE.download_with_fallback(
                    "https://8.8.8.8/file.bin", Path("/tmp"), 32
                )
        self.assertEqual(result, expected)
        normal.assert_called_once()
        browser.assert_not_called()

    def test_both_download_errors_are_reported(self):
        with patch.object(MODULE, "download", side_effect=RuntimeError("normal failed")):
            with patch.object(MODULE, "download_with_browser", side_effect=RuntimeError("browser failed")):
                with self.assertRaisesRegex(RuntimeError, "normal failed.*browser failed"):
                    MODULE.download_with_fallback(
                        "https://8.8.8.8/file.bin", Path("/tmp"), 32
                    )


if __name__ == "__main__":
    unittest.main()
