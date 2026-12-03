"""Pair HLTV monthly ranking reports with the archived world table in effect at publication."""
from datetime import date, timedelta
from functools import lru_cache
from pathlib import Path
import gzip
import json
import re

STORE = Path(__file__).resolve().parents[1] / "output/hltv-news/pre-singapore-2026/evidence/rankings.jsonl.gz"
MONTH = re.compile(r"Team Ranking:\s*([A-Z][a-z]+) (20\d\d)\s*\*?", re.I)


@lru_cache(maxsize=1)
def tables():
    with gzip.open(STORE,"rt",encoding="utf8") as f:
        return {r["date"]:r for r in map(json.loads,f)}


def extract(row):
    if not MONTH.fullmatch(row["original_title"]):
        return []
    day=date.fromisoformat(row["published_date"])
    for match_day in (day,day-timedelta(days=1)):
        item=tables().get(match_day.isoformat())
        if not item:
            continue
        top=sorted(item["teams"],key=lambda t:t["rank"])[:3]
        if len(top)!=3 or [t["rank"] for t in top]!=[1,2,3]:
            continue
        first,second,third=top
        points=first["points"]
        a,b,c=(t["name"] for t in top)
        cn=f"{a} 以 {points} 分领跑 HLTV 世界排名，{b} 与 {c} 分列第二、第三"
        en=f"{a} lead the HLTV world ranking with {points} points, ahead of {b} in second and {c} in third"
        link=f"https://www.hltv.org/ranking/teams/{match_day.year}/{match_day.strftime('%B').lower()}/{match_day.day}"
        source="https://raw.githubusercontent.com/julienc91/hltv-ranking/rankings/"+item["file"]
        return [("排名与榜单","record",cn,en,"同期 HLTV 世界排名",[link,source])]
    return []
