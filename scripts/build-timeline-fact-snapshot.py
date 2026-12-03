"""Build the admin review/playtest catalog from a full edition; activate only a published pair."""
import argparse
from collections import Counter, defaultdict
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
from tempfile import TemporaryDirectory

import timeline_fact_schema as baseline
BASE = baseline.ROOT / "output/hltv-news/pre-singapore-2026"
RANKS = ("reference", "routine", "general", "important", "historical")
TOPICS = dict(baseline.CARD_TOPICS, team_event="赛事与俱乐部")


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def readonly(path):
    return closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True))


def load_edition(directory):
    # Hash the same bytes that are parsed, so a rebuilt release cannot silently
    # pair a stale snapshot with a receipt for newer data.
    card_bytes = (directory / "cards.json").read_bytes()
    cards = json.loads(card_bytes)["cards"]
    card_hash = hashlib.sha256(card_bytes).hexdigest()
    news = {}
    digest = hashlib.sha256()
    with (directory / "news.jsonl").open("rb") as file:
        for line in file:
            digest.update(line)
            if not line.strip():
                continue
            row = json.loads(line)
            if row["news_id"] in news:
                raise ValueError(f"Duplicate news ID {row['news_id']}")
            news[row["news_id"]] = row
    return news, cards, {"newsFileHash": digest.hexdigest(), "cardFileHash": card_hash}


def build(directory, old_file):
    target = directory / "facts.sqlite3"
    if target.resolve() == old_file.resolve():
        raise ValueError("The editorial baseline must remain available for rebuilding.")
    news, cards, hashes = load_edition(directory)
    summary = json.loads((directory / "summary.json").read_text(encoding="utf-8"))
    if not cards or summary["blocked_sources"] or len(cards) != summary["cards"]:
        raise ValueError("The edition contains unresolved sources or an incomplete card manifest.")
    removed = {r["news_id"] for r in baseline.jsonl(directory / "withdrawals.jsonl")}
    if removed.intersection(news) or len(news) + len(removed) != summary["total"]:
        raise ValueError("The release news and withdrawal ledger do not partition the edition.")
    by_source = defaultdict(list)
    for card in sorted(cards, key=lambda c: c["id"]):
        nid = card["news_source_id"]
        if nid not in news or card["importance"] not in RANKS:
            raise ValueError(f"Invalid source or rating on card {card['id']}")
        by_source[nid].append(card)
    # Maintain the old fact ID for an identical bilingual prompt. A new prompt
    # gets an ID based on its published card rather than its position in a list.
    with readonly(old_file) as old:
        without_cards = set(news) - set(by_source)
        if summary.get("review_through"):
            prior_unlinked = {n for n, in old.execute(
                "SELECT news_id FROM sources EXCEPT SELECT news_id FROM fact_catalog")}
            if without_cards - prior_unlinked:
                raise ValueError("The incremental edition introduces news without a playable card.")
        elif any(news[n]["published_date"] < baseline.OPENING for n in without_cards):
            raise ValueError("The active pre-Major news contains a source without a card.")
        old_ids = {(n, zh, en, day): fid for n, zh, en, day, fid in old.execute(
            "SELECT news_id,fact_zh,fact_en,sort_date,fact_id FROM fact_catalog ORDER BY fact_id DESC")}
        prior_grades = dict(old.execute("SELECT news_id,reviewed_importance FROM source_reviews"))
        corrections = dict((r[0], r) for r in old.execute("SELECT * FROM prompt_corrections"))
    with TemporaryDirectory(dir=directory) as tmp:
        staged = Path(tmp) / "facts.sqlite3"
        with closing(sqlite3.connect(staged)) as db:
            db.execute("PRAGMA foreign_keys=ON")
            db.executescript(baseline.DB_SQL + baseline.REVIEW_SQL)
            for n, row in news.items():
                group = by_source.get(n, ())
                disposition = baseline.EXISTING if group else ("历史留存" if summary.get("review_through") else "截止后保留")
                strongest = max(group, key=lambda c: RANKS.index(c["importance"]), default=None)
                topic = TOPICS.get(strongest["category"], "其他事实") if strongest else (
                    "历史留存" if summary.get("review_through") else "截止后报道")
                rating = strongest["importance"] if strongest else row.get("importance", "reference")
                why = ((strongest or {}).get("importance_reason") or row.get("importance_reason")
                       or "保留原库评级。")
                note = "已与本次题库的双语题面核对。" if group else (
                    "沿用上一版新闻库中尚未关联题卡的报道。" if summary.get("review_through") else "保留原活动库截止日后的新闻。")
                db.execute("INSERT INTO sources VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                           (n, row["published_date"], row["url"], row["original_title"], row.get("title_zh"),
                            topic, disposition, note, "活动新闻库", row.get("kind"), row.get("importance"),
                            row.get("event_key"), row.get("event_date"), row.get("body_review"),
                            row.get("body_evidence"), encoded(row.get("related_news_ids") or []),
                            row.get("occurrence_number"), row.get("occurrence_scope")))
                db.execute("INSERT INTO source_reviews VALUES (?,?,?,?,?,?)",
                           (n, prior_grades.get(n), rating, why, "活动新闻与发布题库", disposition))
                db.execute("INSERT INTO news_payloads VALUES (?,?)", (n, encoded(row)))
            used = set()
            for card in sorted(cards, key=lambda c: c["id"]):
                n, card_id = card["news_source_id"], card["id"]
                zh, en, day = card["text_cn"], card["text_en"], card["date"]
                fid = old_ids.get((n, zh, en, day))
                if not fid or fid in used:
                    fid = "card-" + card_id
                used.add(fid)
                method = card.get("fact_basis") or "活动题库"
                urls = card.get("corroborating_urls") or []
                evidence = method + ("，旁证 " + "、".join(urls) if urls else "")
                basis = card.get("date_kind") or "report"
                db.execute("INSERT INTO facts VALUES (?,?,?,?,?,?,?,?,?)",
                           (fid, TOPICS.get(card["category"], "其他事实"), baseline.EXISTING, zh, en,
                            day, basis, evidence, "已核对并纳入本次发布的题卡。"))
                db.execute("INSERT INTO reviews VALUES (?,?,?,?,?,?)",
                           (fid, prior_grades.get(n), card["importance"], card.get("importance_reason")
                            or "沿用已发布题卡的评级。", method, baseline.EXISTING))
                refs = {other: "背景报道" for other in (news[n].get("related_news_ids") or []) if other in news}
                for url in urls:
                    match = re.match(r"https?://(?:www\.)?hltv\.org/news/(\d+)(?:/|$)", url)
                    if match and int(match[1]) in news:
                        refs[int(match[1])] = "关联报道"
                refs[n] = "主来源"
                db.executemany("INSERT INTO fact_sources VALUES (?,?,?)", ((fid, k, v) for k, v in refs.items()))
                db.execute("INSERT INTO playtest_cards VALUES (?,?)", (card_id, encoded(card)))
                if fid in corrections:
                    db.execute("INSERT INTO prompt_corrections VALUES (?,?,?,?,?,?,?)", corrections[fid])
            coverage = ({"review_through": summary["review_through"]} if summary.get("review_through")
                        else {"exclusive_cutoff": baseline.OPENING})
            meta = {**hashes, **coverage, "playtest_version": hashes["cardFileHash"],
                    "summary": encoded(dict(sources=len(news), facts=len(cards), playtest_cards=len(cards),
                                            playtest_grades=Counter(c["importance"] for c in cards)))}
            db.executemany("INSERT INTO meta VALUES (?,?)", meta.items())
            db.commit()
            if (db.execute("PRAGMA integrity_check").fetchone()[0] != "ok" or
                    db.execute("PRAGMA foreign_key_check").fetchone() or
                    db.execute("SELECT count(*) FROM fact_catalog").fetchone()[0] != len(cards)):
                raise ValueError("Fact snapshot failed integrity or coverage verification.")
        staged.replace(target)
    print(f"Built {target} ({len(news)} news, {len(cards)} facts and playtest cards).")


def activate(directory, receipt_path, active, live_db):
    receipt = json.loads(receipt_path.read_text(encoding="utf-8-sig"))
    published = receipt.get("published")
    if not published:
        raise ValueError("Expected the completed publish-edition receipt.")
    source = directory / "facts.sqlite3"
    if source.resolve() == active.resolve():
        raise ValueError("The staging and active paths must differ.")
    active.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=active.parent) as tmp:
        staged = Path(tmp) / "facts.sqlite3"
        try:
            os.link(source, staged)
        except OSError:
            shutil.copyfile(source, staged)
        with readonly(staged) as db:
            for key in ("newsFileHash", "cardFileHash"):
                if db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone() != (receipt[key],):
                    raise ValueError("Snapshot and published manifest hashes differ.")
        with readonly(live_db) as live:
            live.execute("BEGIN")
            for table, key in (("timeline_news_pointer", "news"), ("timeline_catalog", "cards")):
                current = live.execute(f"SELECT version,revision FROM {table} WHERE id=1").fetchone()
                if current != (published[key]["version"], published[key]["revision"]):
                    raise ValueError(f"The current {key} revision does not match the publication receipt.")
            staged.replace(active)
    print(f"Activated {active}.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--edition", type=Path, default=BASE / "release")
    parser.add_argument("--baseline", type=Path, default=BASE / "facts.sqlite3")
    parser.add_argument("--activate", type=Path, metavar="PUBLISHED_RECEIPT")
    parser.add_argument("--active", type=Path, default=BASE / "active/facts.sqlite3")
    parser.add_argument("--db", type=Path, default=baseline.ROOT / "server/data/csgofriberg.sqlite3")
    args = parser.parse_args()
    if args.activate:
        if args.active.resolve() == args.baseline.resolve():
            raise ValueError("The active file cannot replace the editorial baseline.")
        activate(args.edition, args.activate, args.active, args.db)
    else:
        build(args.edition, args.baseline)
