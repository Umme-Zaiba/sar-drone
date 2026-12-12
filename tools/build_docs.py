"""Build the website's first page (docs/index.html: Simulation + Guide) from docs-src/chapters/.

The site has two pages:
  docs/index.html   Simulation (the whole software in the browser) + the Guide (every chapter)
  docs/drone.html   Live drone: setup steps, then the live ground-station view (hand-written)

Edit a chapter in docs-src/chapters/<id>.html, then run:   python tools/build_docs.py
The page around the chapters is docs-src/index.template.html.
Each chapter starts with   <!-- id | Title | notoc,nolink -->   and is plain HTML.
Links between chapters are written as normal files (commands.html#pi); this script turns them
into in-page links (#commands--pi) and prefixes ids so chapters never clash.
Old page URLs (docs/<id>.html) become small redirects to the new address.
"""

from __future__ import annotations

import html
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "docs-src" / "chapters"

NAV = [
    ("Start", ["overview", "research"]),
    (
        "Software guide",
        [
            "guide-start",
            "guide-hardware",
            "guide-architecture",
            "guide-connection",
            "guide-images",
            "guide-modes",
            "guide-ai",
            "guide-next",
        ],
    ),
    ("Try it", ["sim-hardware", "sim-geolocation"]),
    (
        "Documentation",
        ["doc-research", "doc-review", "doc-storage", "doc-stack", "doc-safety", "doc-sources"],
    ),
    ("Command book", ["commands"]),
    ("The software", ["build", "gaps"]),
    ("Reference", ["terms"]),
]
FILE_OF = {"overview": "index"}  # chapter id -> its old file name, when different
# ids that the page scripts (hw.js, sims.js, terms) look up: never prefix these
JS_IDS = set(
    "gAlt gAltO gFrame gOut gPitch gPitchO gPlot gRoll gRollO gTgt gYaw gYawO hwBlock hwBoot "
    "hwForm hwLog hwRes tq tCount tList".split()
)


def load() -> dict[str, dict]:
    chapters = {}
    for f in SRC.glob("*.html"):
        first, body = f.read_text(encoding="utf-8").split("\n", 1)
        m = re.match(r"<!--\s*(\S+)\s*\|\s*(.*?)\s*\|\s*(.*?)\s*-->", first)
        cid = "overview" if m.group(1) == "index" else m.group(1)
        flags = {x.strip() for x in m.group(3).split(",") if x.strip()}
        chapters[cid] = {"title": m.group(2), "flags": flags, "body": body}
    return chapters


def rewrite(cid: str, body: str, known: set[str]) -> str:
    files = {FILE_OF.get(k, k): k for k in known}

    def href(m: re.Match) -> str:
        url = m.group(1)
        if url in ("app-sim.html", "sim-mission.html") or url.startswith("app-sim.html#"):
            return 'href="#/sim"'
        if url.startswith(("app-drone.html", "drone.html")):
            return 'href="#/live"'
        if url.startswith("#") and len(url) > 1 and not url.startswith("#/"):
            return f'href="#/docs/{cid}/{url[1:]}"'
        mm = re.fullmatch(r"([a-z0-9-]+)\.html(?:#(.+))?", url)
        if mm and mm.group(1) in files:
            target = files[mm.group(1)]
            if mm.group(2):
                return f'href="#/docs/{target}/{mm.group(2)}"'
            return f'href="#/docs/{target}"'
        return m.group(0)

    body = re.sub(r'href="([^"]*)"', href, body)
    # ids that a chapter's own <script> looks up stay as they are
    keep = JS_IDS | {
        w
        for js in re.findall(r"<script>(.*?)</script>", body, re.S)
        for w in re.findall(r"['\"]([A-Za-z][\w-]*)['\"]", js)
    }
    body = re.sub(
        r'\bid="([^"$]+)"',
        lambda m: m.group(0) if m.group(1) in keep else f'id="{cid}--{m.group(1)}"',
        body,
    )
    n = 0

    def h2(m: re.Match) -> str:
        nonlocal n
        n += 1
        slug = re.sub(r"[^a-z0-9]+", "-", re.sub(r"<[^>]+>", "", m.group(1)).lower())[:40]
        return f'<h2 id="{cid}--s{n}-{slug.strip("-")}">{m.group(1)}</h2>'

    return re.sub(r"<h2>(.*?)</h2>", h2, body)


def page(chapters: dict[str, dict]) -> str:
    known = set(chapters)
    order = [c for _, ids in NAV for c in ids]
    missing = known - set(order)
    assert not missing, f"chapters not in NAV: {missing}"
    nav = "".join(
        f"<h4>{html.escape(group)}</h4>"
        + "".join(
            f'<a class="nav" href="#/docs/{c}" data-ch="{c}">'
            f"{html.escape(chapters[c]['title'])}</a>"
            for c in ids
        )
        for group, ids in NAV
    )
    group_of = {c: g for g, ids in NAV for c in ids}
    arts = []
    for i, c in enumerate(order):
        ch = chapters[c]
        attrs = "".join(f" data-{f}" for f in sorted(ch["flags"]))
        prev = order[i - 1] if i else None
        nxt = order[i + 1] if i + 1 < len(order) else None
        pager = '<nav class="pager" aria-label="Previous and next chapter">'
        pager += (
            f'<a href="#/docs/{prev}"><small>Previous</small>'
            f"{html.escape(chapters[prev]['title'])}</a>"
            if prev
            else "<span></span>"
        )
        if nxt:
            pager += (
                f'<a href="#/docs/{nxt}" class="next"><small>Next</small>'
                f"{html.escape(chapters[nxt]['title'])}</a>"
            )
        pager += "</nav>"
        crumb = f'<div class="crumb">{html.escape(group_of[c])}</div>' if c != "overview" else ""
        arts.append(
            f'<article class="chapter" data-ch="{c}"{attrs} hidden>\n{crumb}'
            f"{rewrite(c, ch['body'], known).strip()}\n{pager}\n</article>"
        )
    live = (ROOT / "docs-src" / "live.html").read_text(encoding="utf-8")
    live = re.sub(r'href="index\.html#([a-z0-9-]+)--([^"]+)"', r'href="#/docs/\1/\2"', live)
    live = re.sub(r'href="index\.html#([a-z0-9-]+)"', r'href="#/docs/\1"', live)
    return (
        TEMPLATE.replace("{{NAV}}", nav)
        .replace("{{CHAPTERS}}", "\n".join(arts))
        .replace("{{LIVE}}", live.strip())
    )


def redirect(target: str, title: str) -> str:
    return (
        '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n'
        f"<title>Moved: {html.escape(title)} · SAR Drone</title>\n"
        f'<meta http-equiv="refresh" content="0; url={target}">\n'
        f'<link rel="canonical" href="{target}">\n</head>\n'
        f'<body><p>This page moved: <a href="{target}">{html.escape(title)}</a>.</p></body>\n'
        "</html>\n"
    )


def build(out: Path) -> dict[str, str]:
    chapters = load()
    files = {"index.html": page(chapters)}
    for c, ch in chapters.items():
        if c != "overview":
            files[f"{FILE_OF.get(c, c)}.html"] = redirect(f"index.html#/docs/{c}", ch["title"])
    files["app-sim.html"] = redirect("index.html#/sim", "Simulation")
    files["sim-mission.html"] = redirect("index.html#/sim", "Simulation")
    files["app-drone.html"] = redirect("index.html#/live", "Live drone")
    files["drone.html"] = redirect("index.html#/live", "Live drone")
    for name, text in files.items():
        (out / name).write_text(text, encoding="utf-8")
    return files


TEMPLATE = (ROOT / "docs-src" / "index.template.html").read_text(encoding="utf-8")

if __name__ == "__main__":
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "docs"
    print(f"wrote {len(build(out))} files to {out}")
