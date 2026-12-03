"""Collect HLTV headline candidates from local month archives or one public RSS request."""
import argparse
from datetime import date
from email.utils import parsedate_to_datetime
import json
from pathlib import Path
import re
import sqlite3
from contextlib import closing
from tempfile import TemporaryDirectory
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from xml.etree import ElementTree

FEED = "https://www.hltv.org/rss/news"


def jsonl(path):
    with path.open(encoding="utf-8-sig") as stream:
        for line in stream:
            if line.strip():
                yield json.loads(line)


def rss_items(content):
    items = ElementTree.fromstring(content).findall("./channel/item")
    if not items:
        raise ValueError("RSS has no news items; check the saved response.")
    for item in items:
        link = (item.findtext("link") or "").strip()
        parts = urlsplit(link)
        match = re.fullmatch(r"/news/([1-9]\d*)/[^/]+/?", parts.path)
        if parts.hostname not in {"www.hltv.org", "hltv.org"} or not match:
            continue
        published = parsedate_to_datetime(item.findtext("pubDate") or "")
        if published.tzinfo is None:
            raise ValueError("RSS publication time lacks an offset: " + link)
        yield dict(id=int(match[1]), title=(item.findtext("title") or "").strip(),
                   published_date=published.date().isoformat(), url=link)


def fetch():
    try:
        with urlopen(Request(FEED, headers={"User-Agent": "Friberg-Timeline/1.0", "Accept": "application/rss+xml"}), timeout=25) as response:
            if urlsplit(response.url).hostname not in {"hltv.org", "www.hltv.org"}:
                raise ValueError("Unexpected feed host.")
            content = response.read(4_000_001)
    except HTTPError as err:
        raise SystemExit(f"HLTV HTTP {err.code}; Retry-After={err.headers.get('Retry-After', 'unspecified')}. No retry was sent.")
    if len(content) > 4_000_000:
        raise ValueError("Unexpected RSS size.")
    return content


def run(args):
    if args.since > args.through or not (args.archive or args.feed_file or args.fetch_rss):
        raise ValueError("Supply a valid date range and at least one source.")
    if args.out.exists():
        raise FileExistsError(args.out)
    with closing(sqlite3.connect(args.db.resolve().as_uri()+"?mode=ro", uri=True)) as db:
        db.execute("BEGIN")
        live = {n for n, in db.execute("SELECT news_id FROM timeline_news_rows WHERE version=(SELECT version FROM timeline_news_pointer WHERE id=1)")}
        manifest = json.loads(db.execute("SELECT payload FROM timeline_releases WHERE version=(SELECT version FROM timeline_catalog WHERE id=1)").fetchone()[0])
        has_card = {c.get("news_source_id") for c in manifest["cards"]}
        # Older imported cards may only carry a source URL.
        for c in manifest["cards"]:
            if not c.get("news_source_id") and (m:=re.match(r"https?://(?:www\.)?hltv\.org/news/(\d+)(?:/|$)",c.get("news_url") or "")):
                has_card.add(int(m[1]))
    withdrawn = set()
    for ledger in args.withdrawals:
        for row in jsonl(ledger):
            withdrawn.add(int(row["news_id"]))
    rows, origins = {}, {}
    def add(raw, origin):
        day = date.fromisoformat(raw["published_date"])
        if not args.since <= day <= args.through:
            return
        nid = int(raw["id"])
        url = urlsplit(raw["url"])
        title = raw["title"].strip()
        if (nid < 1 or not title or url.scheme not in {"https","http"} or url.hostname not in {"hltv.org","www.hltv.org"}
                or not re.fullmatch(fr"/news/{nid}/[^/]+/?",url.path)):
            raise ValueError(f"Bad headline record in {origin}: {nid}")
        item = dict(id=nid, title=title, published_date=day.isoformat(), url="https://www.hltv.org"+url.path.rstrip("/"))
        if nid in rows and item != rows[nid]:
            raise ValueError(f"Conflicting title/date/URL for {nid}: {origins[nid]} and {origin}")
        rows[nid], origins[nid] = item, origin
    for path in args.archive:
        for raw in jsonl(path):
            add(raw, str(path))
    feed = args.feed_file.read_bytes() if args.feed_file else (fetch() if args.fetch_rss else None)
    span = None
    if feed is not None:
        items = list(rss_items(feed))
        if not items:
            raise ValueError("The feed contains no HLTV news links.")
        dates = [i["published_date"] for i in items]
        span = [min(dates),max(dates)]
        for raw in items:
            add(raw, "RSS")
    candidates = []
    for n, row in sorted(rows.items(),key=lambda kv:(kv[1]["published_date"],kv[0])):
        if n in has_card or n in withdrawn:
            continue
        candidates.append({**row,"status":"existing_news_without_card" if n in live else "new_news","source":origins[n]})
    summary = dict(since=str(args.since),through=str(args.through),unique_in_window=len(rows),
                   already_carded=len(rows.keys() & has_card), previously_withdrawn=len((rows.keys() & withdrawn)-has_card),
                   candidates=len(candidates),rss_span=span,archive_files=[str(p) for p in args.archive])
    args.out.parent.mkdir(parents=True,exist_ok=True)
    with TemporaryDirectory(dir=args.out.parent) as tmp:
        stage=Path(tmp)/"batch"
        stage.mkdir()
        (stage/"candidates.jsonl").write_text("".join(json.dumps(r,ensure_ascii=False)+"\n" for r in candidates),encoding="utf-8")
        (stage/"collection.json").write_text(json.dumps(summary,ensure_ascii=False,indent=2)+"\n",encoding="utf-8")
        if args.fetch_rss:
            (stage/"source.rss").write_bytes(feed)
        stage.rename(args.out)
    print(json.dumps(summary,ensure_ascii=False))


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db",type=Path,required=True)
    parser.add_argument("--since",type=date.fromisoformat,required=True)
    parser.add_argument("--through",type=date.fromisoformat,required=True)
    parser.add_argument("--archive",type=Path,action="append",default=[])
    feeds=parser.add_mutually_exclusive_group()
    feeds.add_argument("--feed-file",type=Path)
    feeds.add_argument("--fetch-rss",action="store_true")
    parser.add_argument("--withdrawals",type=Path,action="append",default=[])
    parser.add_argument("--out",type=Path,required=True)
    run(parser.parse_args())
