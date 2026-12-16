import unittest
from scripts.hentaifox_common import is_blocked, validate_gallery_url

class HentaiFoxFilterTests(unittest.TestCase):
    """Regression coverage for fail-closed gallery filtering."""
    def test_builtin_age_coded_terms_are_blocked(self):
        self.assertTrue(is_blocked("An ordinary title", "loli tag"))
        self.assertTrue(is_blocked("schoolgirl fantasy"))

    def test_user_blacklist_is_case_insensitive(self):
        self.assertTrue(is_blocked("Artist Example", user_terms=["ARTIST EXAMPLE"]))
        self.assertFalse(is_blocked("Adult fantasy", user_terms=["forbidden-tag"]))

    def test_gallery_url_validation(self):
        self.assertEqual(validate_gallery_url("https://hentaifox.com/gallery/12345/"), "https://hentaifox.com/gallery/12345/")
        with self.assertRaises(ValueError): validate_gallery_url("https://example.com/gallery/12345/")
        with self.assertRaises(ValueError): validate_gallery_url("https://hentaifox.com/search/?q=test")

if __name__ == "__main__": unittest.main()
