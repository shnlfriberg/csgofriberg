"""Build a bilingual prompt review from the live-format catalog and its matching news snapshot."""
import argparse
from collections import Counter, defaultdict
import importlib
import json
from pathlib import Path
import re
import unicodedata

import timeline_full_quality as quality
import timeline_prompt_editorial_audit as editorial
import timeline_prompt_match_audit as matches
import timeline_prompt_notice_audit as notices
from timeline_full_events import PLACES


def jsonl(path):
    with path.open(encoding="utf-8") as stream:
        return [json.loads(line) for line in stream if line.strip()]


def write_lines(path, rows):
    with path.open("w", encoding="utf-8", newline="\n") as out:
        for row in rows:
            print(json.dumps(row, ensure_ascii=False, separators=(",", ":")), file=out)


def phrase(text):
    return "".join(c for c in unicodedata.normalize("NFKC", text).casefold() if c.isalnum())


PLACE = "|".join(re.escape(t) for t in sorted(PLACES, key=len, reverse=True))
EVENT_PLACE = re.compile(r"\b(IEM|PGL|ESL One|ESL Challenger|BLAST Pro Series|DreamHack Masters|DreamHack Open|DreamHack|DH Open|DH|BLAST\.tv|StarLadder|ELEAGUE|PGL Major) ("+PLACE+r")(?![A-Za-z-])", re.I)
MAJOR_PLACE = re.compile(r"\b("+PLACE+r") (?=Major\b)", re.I)


def tidy(zh):
    for name, spelling in (("DreamHack Winter", "DreamHack 冬季赛"), ("DreamHack Summer", "DreamHack 夏季赛"),
                           ("BLAST Premier Fall Groups", "BLAST Premier 秋季小组赛")):
        zh = zh.replace(name, spelling)
    zh = EVENT_PLACE.sub(lambda m: m[1]+" "+PLACES[m[2].casefold()], zh)
    zh = MAJOR_PLACE.sub(lambda m: PLACES[m[1].casefold()]+" ", zh)
    zh = re.sub(r"\b(?:Main|Closed) Qualifier\b", lambda m:"主预选赛" if m[0].lower().startswith("main") else "封闭预选赛",zh,flags=re.I)
    zh = quality._translate_stages(zh)
    zh = re.sub(r"\b(North America|South America|Europe|European|Asia|Asian|China|Oceania|CIS) (?=Minor\b|RMR\b|(?:公开|封闭|主)预选赛)",
                lambda m:{"North America":"北美","South America":"南美","Europe":"欧洲","European":"欧洲",
                          "Asia":"亚洲","Asian":"亚洲","China":"中国","Oceania":"大洋洲","CIS":"独联体"}[m[1]]+" ", zh)
    zh = re.sub(r"(?<![A-Za-z0-9])Season\s+(\d{1,2})(?!\d)", r"第 \1 赛季", zh)
    zh = re.sub(r"第 (\d+) 赛季 Global Finals\b", r"第 \1 赛季全球总决赛", zh)
    zh = re.sub(r"第 (\d+) 赛季 Finals\b", r"第 \1 赛季总决赛", zh)
    zh = re.sub(r"(?<=[\u3400-\u9fff]) +(?=[\u3400-\u9fff])", "", zh)
    zh = re.sub(r"(?<=届）) +(?=[\u3400-\u9fff])", "", zh)
    # Some archived headlines already introduce the event, before a colon, a second time.
    if lead := re.match(r"^在 (.+?)(（\d{4} 届）)?，(.+)$", zh):
        name, edition, rest = lead.groups()
        edition = edition or ""
        if rest.startswith(name+"："):
            rest = rest[len(name)+1:].lstrip()
        if name.startswith("ESL Pro League 第"):
            rest = re.sub(r"(?<=晋级) (?:EPL|ESL Pro League) (?=半决赛|总决赛|决赛|淘汰赛|季后赛|第)", "", rest)
        if name in ("DreamHack 冬季赛","DreamHack 夏季赛"):
            rest = rest.replace("晋级 "+name+"淘汰赛", "晋级淘汰赛")
        zh = f"在 {name}{edition}，{rest}"
    return zh


def load_reviews():
    reviewed = {}
    for file in ("timeline_prompt_update_reviews.jsonl", "timeline_prompt_residual_reviews.jsonl"):
        for r in jsonl(Path(__file__).with_name(file)):
            old = reviewed.get(r["card_id"])
            if old and old["decision"]!=r["decision"] and not (
                    old["decision"]["action"]==r["decision"]["action"]=="remove"):
                raise ValueError("Conflicting manual reviews: "+r["card_id"])
            reviewed[r["card_id"]] = r
    return reviewed


def choose(decisions, explicit):
    if explicit:
        return explicit, "依据定向复核记录裁定。" if len(decisions) > 1 else ""
    if not decisions:
        return None, ""
    choices = list(decisions.values())
    if all(d["action"] == "remove" for d in choices):
        return {"action": "remove", "reason": " ".join(dict.fromkeys(d["reason"] for d in choices))}, ""
    if len(choices) == 1 or all(x == choices[0] for x in choices):
        return choices[0], ""
    return None, "待裁定"


def run(db, output):
    if (output / "publication.json").exists():
        raise ValueError("Refusing to overwrite a published edition.")
    output.mkdir(parents=True, exist_ok=True)
    news, deck, _, base = importlib.import_module("build-timeline-cards").read_database(db)
    by_id = {r["news_id"]: r for r in news}
    local_reviews = load_reviews()
    cards = deck["cards"]
    previous = defaultdict(list)
    retained = defaultdict(list)
    reviews, problems, kept = [], [], []
    for c in cards:
        n = c["news_source_id"]
        row = by_id[n]
        previous[n].append(c)
        decisions = {}
        for name, module in (("比赛", matches), ("公告与人事", notices), ("采访与表现", editorial)):
            if decision := module.audit(c, row):
                decisions[name] = decision
        adjudicated = None
        if r := local_reviews.get(c["id"]):
            if (r["news_id"], r["original_title"], r["original_en"], r["original_zh"]) == (
                    n, row["original_title"], c["text_en"], c["text_cn"]):
                adjudicated = r["decision"]
                decisions["定向复核"] = adjudicated
        decision, why = choose(decisions, adjudicated)
        if why == "待裁定":
            problems.append(dict(id=c["id"], news=n, zh=c["text_cn"], en=c["text_en"],
                                 title=row["original_title"], decisions=decisions))
        action = (decision or {}).get("action", "keep")
        reason = (decision or {}).get("reason", "")
        result = None
        if action != "remove":
            result = dict(c)
            if action == "edit":
                result.update(text_cn=decision["zh"], text_en=decision["en"])
                if decision.get("urls"):
                    prior_urls = [] if decision.get("replace_urls") else c.get("corroborating_urls") or []
                    result["corroborating_urls"] = list(dict.fromkeys([
                        *prior_urls, *decision["urls"]]))
            result["text_cn"] = tidy(result["text_cn"])
            if result != c:
                action = "edit"
                reason = reason or "统一中文赛事届次或题面间距。"
                if c.get("text_en_status") == "h1" and result["text_en"] != c["text_en"]:
                    result["text_en_status"] = "derived"
            if issue := quality.assess(result, row):
                problems.append(dict(id=c["id"], news=n, issue=issue, zh=result["text_cn"], en=result["text_en"]))
            retained[n].append(result)
            kept.append(result)
        reviews.append(dict(card_id=c["id"], news_id=n, original_title=row["original_title"], action=action,
                            reason=reason, original_zh=c["text_cn"], original_en=c["text_en"],
                            **(dict(zh=result["text_cn"], en=result["text_en"]) if action=="edit" else {}),
                            **(dict(decisions=decisions, resolution=why) if len(decisions)>1 else {})))
    for key in ("text_cn", "text_en"):
        seen = {}
        for c in kept:
            token = phrase(c[key])
            if token in seen:
                problems.append(dict(duplicate=key, ids=[seen[token], c["id"]], text=c[key]))
            seen[token] = c["id"]
    write_lines(output/"review-issues.jsonl", problems)
    write_lines(output/"card-review.jsonl", reviews)
    if problems:
        raise ValueError(f"{len(problems)} decisions require review. See review-issues.jsonl.")
    removed = set(previous) - set(retained)
    withdrawn, sources, news_review = [], [], []
    for row in news:
        n = row["news_id"]
        if n in removed:
            withdrawn.append(dict(news_id=n, title=row["original_title"], url=row["url"],
                                  reason="该新闻的最后一张题卡已撤下。", card_ids=[c["id"] for c in previous[n]]))
            news_review.append(dict(news_id=n, status="withdrawn"))
            continue
        edited = {k:v for k,v in row.items() if v is not None or k=="event_date"}
        group = retained.get(n, [])
        if group:
            old_text = row["event_zh"]
            before = {c["id"]:c["text_cn"] for c in previous[n]}
            changed = len(group)!=len(before) or any(c["text_cn"]!=before[c["id"]] for c in group)
            if len(before)>1 and changed:
                # News entries can summarize several independent facts. Retain them in editorial order.
                ordered = sorted(group,key=lambda c:(before[c["id"]].rstrip("。") not in old_text,
                    old_text.find(before[c["id"]].rstrip("。")),c["id"]))
                edited["event_zh"] = "。".join(c["text_cn"].rstrip("。") for c in ordered)
            elif len(before)==1 and (changed or
                    (re.search(r"晋级|击败|战胜|战绩|淘汰|决赛",old_text) and
                     not quality.DATE_ANSWER.search(old_text) and len(old_text)<len(group[0]["text_cn"]))):
                edited["event_zh"] = group[0]["text_cn"]
        if related := edited.get("related_news_ids"):
            filtered = [i for i in related if i not in removed]
            if filtered:
                edited["related_news_ids"] = filtered
            else:
                del edited["related_news_ids"]
        sources.append(edited)
        news_review.append(dict(news_id=n, status="reviewed" if group else "outside_cutoff", cards=len(group),
                                edited=edited["event_zh"] != row["event_zh"]))
    for c in kept:
        if related := c.get("related_news_ids"):
            c["related_news_ids"] = [n for n in related if n not in removed]
            if not c["related_news_ids"]:
                del c["related_news_ids"]
    write_lines(output/"news-review.jsonl",news_review)
    write_lines(output/"withdrawals.jsonl",withdrawn)
    write_lines(output/"news.jsonl",sources)
    write_lines(output/"cards.json",[{**deck,"cards":kept}])
    summary = dict(total=len(news), cards_before=len(cards), cards=len(kept), news=len(sources),
                   removed_news=len(removed), card_actions=Counter(r["action"] for r in reviews),
                   graded=Counter(c.get("importance","ungraded") for c in kept if c.get("enabled") is not False),
                   before_graded=Counter(c.get("importance","ungraded") for c in cards if c.get("enabled") is not False),
                   blocked_sources=0, base=base)
    (output/"summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2)+"\n", encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False))


if __name__=="__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("db", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    run(args.db, args.output)
