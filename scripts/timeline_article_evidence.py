"""Cache short source excerpts for timeline cards whose archived headline needs context."""
import argparse
import html
import json
import re
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

import requests

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / "output/hltv-news/pre-singapore-2026"


def clean(fragment):
    fragment = re.sub(r"(?is)<(?:script|style)\b[^>]*>.*?</(?:script|style)>", "", fragment)
    fragment = re.sub(r"<[^>]+>", " ", fragment)
    return " ".join(html.unescape(fragment).replace("\u2060", "").split())


def identity(title):
    return re.sub(r"[^\w]+", "", clean(title).casefold())


def excerpt(session, item):
    url = item["url"]
    nid = item["news_id"]
    if urlsplit(url).hostname != "www.hltv.org" or not urlsplit(url).path.startswith(f"/news/{nid}/"):
        raise ValueError("invalid source URL")
    with session.get(url, stream=True, timeout=(8, 15)) as response:
        response.raise_for_status()
        if urlsplit(response.url).hostname != "www.hltv.org" or not urlsplit(response.url).path.startswith(f"/news/{nid}/"):
            raise ValueError("different source ID after redirect")
        chunks = bytearray()
        for chunk in response.iter_content(16384):
            chunks.extend(chunk)
            if b'news-forum-spacer' in chunks or len(chunks) >= 512 * 1024:
                break
    page = chunks.decode("utf-8", errors="replace")
    header = re.search(r'<h1 class="headline"[^>]*>(.*?)</h1>', page, re.S)
    if not header or identity(header[1]) != identity(item["original_title"]):
        raise ValueError("live headline differs from archive")
    section = page.partition('class="newsdsl">')[2]
    if not section:
        raise ValueError("article body unavailable")
    section = re.split(r'class="(?:newsitem-tooltips|news-forum-spacer|news-comments-wrapper)', section, maxsplit=1)[0]
    paras = [clean(p) for p in re.findall(r'<p\b[^>]*>(.*?)</p>', section, re.S)]
    paras = [p for p in paras if len(p) > 15 and "YouTube channel" not in p]
    fields = {}
    for row in re.findall(r'<tr\b[^>]*>(.*?)</tr>', section, re.S):
        cells = [clean(c).strip(": ") for c in re.findall(r'<td\b[^>]*>(.*?)</td>', row, re.S)]
        if len(cells) == 2 and cells[0] in {"Player", "Match", "Final result", "Match date", "Map", "Event", "Weapon", "Action situation"}:
            fields[cells[0]] = cells[1]
    head = page.split('<h1 class="headline"', 1)[0].rsplit('class="author-date-con"', 1)[-1]
    event = re.search(r'<a href="(/events/\d+/[^"]+)"[^>]*>(.*?)</a>', head, re.S)
    return dict(news_id=nid, url=url, headline=clean(header[1]), fetched_at=datetime.now(timezone.utc).isoformat(),
                event=clean(event[2]) if event else None, event_path=event[1] if event else None,
                fields=fields, paragraphs=[p[:750] for p in paras[:3]])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ids", nargs="*", type=int)
    parser.add_argument("--ids-file", type=Path)
    parser.add_argument("--cache", type=Path, default=BASE / "evidence/articles.jsonl")
    args = parser.parse_args()
    ids = args.ids + ([int(v) for v in args.ids_file.read_text().split()] if args.ids_file else [])
    args.cache.parent.mkdir(parents=True, exist_ok=True)
    cached = {json.loads(s)["news_id"] for s in args.cache.read_text(encoding="utf-8").splitlines() if s} if args.cache.exists() else set()
    db = sqlite3.connect((BASE / "facts.sqlite3").as_uri() + "?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    with requests.Session() as session, args.cache.open("a", encoding="utf-8") as out:
        for nid in dict.fromkeys(ids):
            if nid in cached:
                continue
            row = db.execute("SELECT * FROM sources WHERE news_id=? AND origin_set='活动新闻库'", (nid,)).fetchone()
            if row is None:
                raise ValueError(f"missing source {nid}")
            try:
                record = excerpt(session, row)
            except requests.HTTPError as error:
                if error.response.status_code in {403, 429, 503}:
                    print(f"Stopped at {nid}: HTTP {error.response.status_code}, Retry-After={error.response.headers.get('Retry-After')}", flush=True)
                    return 2
                print(nid, str(error), flush=True)
            except (ValueError, requests.RequestException) as error:
                print(nid, str(error), flush=True)
            else:
                out.write(json.dumps(record, ensure_ascii=False) + "\n")
                out.flush()
            time.sleep(1)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
