import importlib.util
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "hentaifox_common.py"
SPEC = importlib.util.spec_from_file_location("hentaifox_common", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class HentaiFoxUrlTests(unittest.TestCase):
    def test_normalizes_gallery_url(self):
        self.assertEqual(
            MODULE.validate_gallery_url("https://hentaifox.com/gallery/12345/"),
            "https://hentaifox.com/gallery/12345/",
        )

    def test_accepts_hentaifox_subdomain(self):
        self.assertEqual(
            MODULE.validate_gallery_url("https://www.hentaifox.com/gallery/12345"),
            "https://hentaifox.com/gallery/12345/",
        )

    def test_rejects_other_hosts(self):
        with self.assertRaises(ValueError):
            MODULE.validate_gallery_url("https://example.com/gallery/12345/")

    def test_rejects_non_gallery_paths(self):
        with self.assertRaises(ValueError):
            MODULE.validate_gallery_url("https://hentaifox.com/search/test")

    def test_rejects_credentials(self):
        with self.assertRaises(ValueError):
            MODULE.validate_gallery_url("https://user:pass@hentaifox.com/gallery/12345/")


if __name__ == "__main__":
    unittest.main()
