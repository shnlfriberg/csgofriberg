"""Build an additive, reviewable release from a pinned SQLite snapshot and editorial decisions."""
import argparse
from collections import Counter
from datetime import date
import importlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unicodedata


def rows(path):
    with path.open(encoding="utf-8-sig") as file:
        return [json.loads(line) for line in file if line.strip()]


def unique(items, key):
    index={}
    for item in items:
        identifier=item[key]
        if identifier in index:
            raise ValueError(f"Duplicate {key}: {identifier}")
        index[identifier]=item
    return index


def phrase(value):
    return "".join(c for c in unicodedata.normalize("NFKC",value).casefold() if c.isalnum())


def dump_lines(path, items):
    with path.open("w",encoding="utf-8",newline="\n") as out:
        for item in items:
            print(json.dumps(item,ensure_ascii=False,separators=(",",":")),file=out)


def build(args):
    if args.out.exists():
        raise FileExistsError(args.out)
    sys.path.insert(0,str(args.project.resolve()/"scripts"))
    builder=importlib.import_module("build-timeline-cards")
    quality=importlib.import_module("timeline_full_quality")
    raw, deck, _, base=builder.read_database(args.db)
    news={r["news_id"]:{k:v for k,v in r.items() if v is not None or k=="event_date"} for r in raw}
    cards=unique(deck["cards"],"id")
    faces={k:{phrase(c[k]) for c in cards.values()} for k in ("text_cn","text_en")}
    candidates=unique(rows(args.candidates),"id")
    decisions=unique(rows(args.decisions),"news_id")
    if candidates.keys()!=decisions.keys():
        raise ValueError("The decisions must account for every candidate exactly once.")
    accepted=added=0
    skips=[]
    for n, candidate in candidates.items():
        if date.fromisoformat(candidate["published_date"]) > args.through:
            raise ValueError(f"{n}: candidate is outside the requested review period")
        decision=decisions[n]
        action=decision["action"]
        if action!="accept":
            if action not in ("discard","duplicate") or not decision.get("reason","").strip():
                raise ValueError(f"{n}: unresolved candidate or missing exclusion reason")
            skips.append(decision)
            continue
        old=news.get(n,{})
        row={**old,**decision.get("news",{})}
        for field, wanted in (("news_id",n),("original_title",candidate["title"]),("published_date",candidate["published_date"])):
            if row.get(field)!=wanted or (old and old.get(field)!=wanted):
                raise ValueError(f"{n}: reconcile source {field} before building")
        if builder.source_id(row.get("url"))!=n or row.get("review_status")!="reviewed" or not row.get("event_zh"):
            raise ValueError(f"{n}: incomplete news review")
        new_cards=decision.get("cards")
        if not isinstance(new_cards,list) or not new_cards:
            raise ValueError(f"{n}: accepted without a card")
        for c in new_cards:
            if (c["id"] in cards or c.get("news_source_id")!=n or c.get("importance") not in ("historical","important","general","routine")
                or not c.get("importance_reason","").strip() or not c.get("event_key","").strip() or c.get("enabled") is False):
                raise ValueError(f"{n}: check stable ID, event key, source, enabled state and rating")
            if c.get("date_kind") not in ("final","ranking","announcement","effective","report"):
                raise ValueError(f"{n}: specify the date basis")
            if issue:=quality.assess(c,row):
                raise ValueError(f"{n}: {issue}")
            for field,seen in faces.items():
                key=phrase(c[field])
                if not key or key in seen:
                    raise ValueError(f"{n}: duplicate {field} or empty prompt")
                seen.add(key)
            cards[c["id"]]=c
            added+=1
        news[n]=row
        accepted+=1
    if not added:
        if skips:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            with TemporaryDirectory(dir=args.out.parent) as tmp:
                review = Path(tmp) / "review"
                review.mkdir()
                dump_lines(review / "skipped-candidates.jsonl", skips)
                review.rename(args.out)
        print("No new playable cards. No edition created.")
        return
    for row in news.values():
        if any(n not in news for n in row.get("related_news_ids",[])):
            raise ValueError(f"{row['news_id']}: missing related news")
    summary=dict(total=len(news),cards=len(cards),blocked_sources=0,base=base,review_through=str(args.through),
                 added_news=len(news)-len(raw),added_cards=added,accepted_sources=accepted,
                 skipped_candidates=len(skips),graded=Counter(c.get("importance","ungraded") for c in cards.values() if c.get("enabled") is not False))
    args.out.parent.mkdir(parents=True,exist_ok=True)
    with TemporaryDirectory(dir=args.out.parent) as tmp:
        target=Path(tmp)/"edition"
        target.mkdir()
        dump_lines(target/"news.jsonl",(news[n] for n in sorted(news)))
        dump_lines(target/"cards.json",[{**deck,"cards":list(cards.values())}])
        # A rejected new headline was never in the active library. It is not a withdrawal.
        dump_lines(target/"withdrawals.jsonl",[])
        dump_lines(target/"candidate-decisions.jsonl",decisions.values())
        dump_lines(target/"skipped-candidates.jsonl",skips)
        (target/"summary.json").write_text(json.dumps(summary,ensure_ascii=False,indent=2)+"\n",encoding="utf-8")
        target.rename(args.out)
    print(json.dumps(summary,ensure_ascii=False))


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project",type=Path,default=Path.cwd())
    parser.add_argument("--db",type=Path,required=True)
    parser.add_argument("--through",type=date.fromisoformat,required=True)
    parser.add_argument("--candidates",type=Path,required=True)
    parser.add_argument("--decisions",type=Path,required=True)
    parser.add_argument("--out",type=Path,required=True)
    build(parser.parse_args())
