import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import hentaigasm_engine as engine


class HentaiGasmEngineTests(unittest.TestCase):
    def test_search_url_uses_site_path_format(self):
        self.assertEqual(
            engine.build_search_url("step sis"),
            "https://hentaigasm.com/?s=step+sis",
        )

    def test_extracts_cards_from_loop_content(self):
        html = """
        <div class="loop-content switchable-view grid-small">
          <div class="nag cf">
            <div class="item" id="post-3271">
              <div class="thumb">
                <a class="clip-link" title="Episode One" href="/episode-one/">
                  <span class="clip"><img src="https://hgasm1.com/preview/one.jpg" alt="Episode One"></span>
                </a>
              </div>
              <div class="data"><h2 class="title"><a href="/episode-one/">Episode One</a></h2></div>
            </div>
          </div>
        </div>
        """
        result = engine.extract_cards(html, "https://hentaigasm.com/s=episode")
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]["title"], "Episode One")
        self.assertEqual(result[0]["url"], "https://hentaigasm.com/episode-one/")
        self.assertEqual(result[0]["thumbnail"], "https://hgasm1.com/preview/one.jpg")

    def test_extracts_series_category_link(self):
        html = """
        <h4>Hentai:
          <a href="https://hentaigasm.com/hentai/amanee-uncensored/" rel="category tag">
            Amanee! Uncensored
          </a>
        </h4>
        """
        self.assertEqual(
            engine.extract_series_url(html, "https://hentaigasm.com/amanee-1-subbed/"),
            "https://hentaigasm.com/hentai/amanee-uncensored/",
        )

    def test_rejects_offsite_episode_category(self):
        html = '<h4>Hentai: <a href="https://evil.example/series/">Series</a></h4>'
        with self.assertRaises(ValueError):
            engine.extract_series_url(html, "https://hentaigasm.com/episode/")

    def test_finds_next_page_link(self):
        html = '<div class="pagination"><a class="next" href="/page/2/?s=episode">Next</a></div>'
        self.assertEqual(
            engine.next_page_url(html, "https://hentaigasm.com/s=episode"),
            "https://hentaigasm.com/page/2/?s=episode",
        )


if __name__ == "__main__":
    unittest.main()
