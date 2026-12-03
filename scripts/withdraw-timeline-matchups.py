"""Prepare a source-only edition for pure player/opponent clip titles and preserve the active card manifest."""
import argparse
import hashlib
import importlib
import json
from pathlib import Path
from timeline_title_disposition import bare_matchup, MATCHUP_REASON

edition = importlib.import_module("prepare-timeline-edition")


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--db",type=Path,default=edition.ROOT/"server/data/csgofriberg.sqlite3")
    p.add_argument("--work",type=Path,required=True)
    p.add_argument("--ledger",type=Path,required=True)
    args=p.parse_args()
    rows,deck,players,base=edition.cards.read_database(args.db)
    known=edition.previous.known_entities(args.db,players)
    removed=[r for r in rows if r["published_date"]<edition.OPENING and bare_matchup(r,known)]
    ids={r["news_id"] for r in removed}
    kept=[r for r in rows if r["news_id"] not in ids]
    sources={c.get("news_source_id") or edition.cards.source_id(c["news_url"]) for c in deck["cards"]}
    if ids & sources or any(ids.intersection(r.get("related_news_ids") or []) for r in kept):
        raise ValueError("A selected article is referenced by the active edition")
    args.work.mkdir(parents=True,exist_ok=True)
    args.ledger.parent.mkdir(parents=True,exist_ok=True)
    edition.write_lines(args.work/"news.jsonl",map(edition.clean_article,kept))
    (args.work/"cards.json").write_text(json.dumps(deck,ensure_ascii=False,separators=(",",":")),encoding="utf8")
    edition.write_lines(args.ledger,(dict(news_id=r["news_id"],url=r["url"],published_date=r["published_date"],
        original_title=r["original_title"],reason=MATCHUP_REASON) for r in removed))
    print(json.dumps(dict(base=base,removed=len(ids),retained=len(kept),cards=len(deck["cards"]),
                          ledger_sha256=hashlib.sha256(args.ledger.read_bytes()).hexdigest()),ensure_ascii=False))


if __name__=="__main__":
    main()
