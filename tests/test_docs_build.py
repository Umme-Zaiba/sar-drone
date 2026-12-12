"""The website's first page is generated from docs-src/chapters/: keep the two in sync."""

import importlib.util
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("build_docs", ROOT / "tools" / "build_docs.py")
build_docs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build_docs)


def test_generated_pages_are_up_to_date(tmp_path):
    for name, text in build_docs.build(tmp_path).items():
        assert (ROOT / "docs" / name).read_text(encoding="utf-8") == text, (
            f"docs/{name} is stale: run  python tools/build_docs.py"
        )


def test_every_in_page_link_has_a_target():
    """Links look like #/view, #/docs/<chapter> or #/docs/<chapter>/<section>."""
    page = (ROOT / "docs" / "index.html").read_text(encoding="utf-8")
    ids = set(re.findall(r'\bid="([^"]+)"', page))
    chapters = set(re.findall(r'data-ch="([^"]+)"', page))
    views = {"home", "docs", "sim", "live", "analysis"}
    for target in set(re.findall(r'href="#([^"]*)"', page)):
        if target in ids:  # e.g. the skip link
            continue
        assert target.startswith("/"), f"old-style link #{target}"
        parts = target[1:].split("/")
        assert parts[0] in views, f"unknown view #{target}"
        if parts[0] != "docs" or len(parts) == 1:
            continue
        assert parts[1] in chapters, f"unknown chapter #{target}"
        if len(parts) > 2 and parts[1] != "terms":  # terms rows are drawn by script
            assert f"{parts[1]}--{parts[2]}" in ids, f"broken link #{target}"
