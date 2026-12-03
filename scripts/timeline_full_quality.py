"""Audit a bilingual timeline card against its primary news row.

fix() only changes recognized wording. assess() returns a concrete issue or None.
Read a report's publication date separately from the date of an underlying event.
"""
from functools import lru_cache
import json
from pathlib import Path
import re


# Guard individual edits by both the archived English headline and the Chinese
# wording of the card. A source can support other cards with different facts.
@lru_cache(maxsize=1)
def _reviewed_edits():
    path = Path(__file__).with_name("timeline_quality_edits.json")
    with path.open(encoding="utf-8") as source:
        return {int(news_id): edit for news_id, edit in json.load(source).items()}

# Only round/stage labels embedded in the Chinese card are normalized. Keep
# tournament brands (DreamHack Open, BLAST Open, World Final, etc.) intact.
STAGE_REPLACEMENTS = [
    (r"\bquarter\s+决赛", "四分之一决赛"),
    (r"\bsemi\s+决赛", "半决赛"),
    (r"\bquarter[- ]?finals?\b", "四分之一决赛"),
    (r"\bsemi[- ]?finals?\b", "半决赛"),
    (r"\b(open|closed) qualifier(s)?\b", lambda m: "公开预选赛" if m[1].lower() == "open" else "封闭预选赛"),
    (r"\bqualifiers?\b", "预选赛"),
    (r"\bopening day\b", "首个比赛日"),
    (r"\bopening matches?\b|\bopening match\b", "首战"),
    (r"\b(?:first|opening) round\b", "首轮"),
    (r"\bsecond round\b", "第二轮"),
    (r"\bthird round\b", "第三轮"),
    (r"\bfourth round\b", "第四轮"),
    (r"\bround (\d+)\b", r"第\1轮"),
    (r"\bfirst 的对阵", "的首批对阵"),
    (r"\bGroup ([A-H])\b", r"\1 组"),
    (r"\bgroup (?=揭幕战)", "小组赛"),
    (r"\blower bracket\b", "败者组"),
    (r"\bupper bracket\b", "胜者组"),
    (r"\bnew challengers stage\b", "新挑战者组"),
    (r"\bchallengers stage\b", "挑战者组"),
    (r"\bnew legends stage\b", "新传奇组"),
    (r"\blegends stage\b", "传奇组"),
    (r"\belimination stage\b", "淘汰阶段"),
    (r"\bplay[- ]in\b", "入围赛"),
    (r"\bstage ([1-3])\b", r"第\1阶段"),
]
STAGES = [(re.compile(pattern, re.I), replacement) for pattern, replacement in STAGE_REPLACEMENTS]
PLANNED = re.compile(r"^[^:;,]{1,60}? (?:is |are )?(?:reportedly|in talks to|expected to|"
                     r"set to|looking to|considering|plans? to|could|might) ", re.I)
TENTATIVE_ZH = re.compile(r"据|拟|传|预|有望|欲|将|考虑|有意|可能|洽谈|磋商|计划|意向|协商|寻求")
ROSTER_ACTION = re.compile(r"加盟|签下|离开|退役|复出|解散|接替|出任|替换|回归")
SCORE = re.compile(r"(?<![\w-])(\d{1,2})\s*[-–:]\s*(\d{1,2})(?![\w-])")
CN_SCORE = re.compile(r"(?<!\d)(\d{1,2})\s*(?:比|[-–:])\s*(\d{1,2})(?!\d)")
DATE_ANSWER = re.compile(r"(?<!\d)(?:19|20)\d{2}(?!\d)")
LABELLED_NUMBER = re.compile(r"(?:选手\s*|\bplayer\s+)1962\b|(?<=[^\W_])\s*(?:（(?:19|20)\d{2} 届）|\((?:19|20)\d{2} edition\))",re.I)


def _edit(card, row):
    edit = _reviewed_edits().get(row.get("news_id"))
    return edit if edit and row["original_title"] == edit[0] and card["text_cn"] == edit[1] else None


def _translate_stages(zh):
    for pattern, replacement in STAGES:
        zh = pattern.sub(replacement, zh)
    return zh.replace("Shanghai Major's 淘汰阶段", "上海 Major 淘汰阶段")


def fix(card, row):
    """Return the card, applying evidence-backed prompt edits without mutating the input."""
    edit = _edit(card, row)
    zh = _translate_stages(edit[2] if edit else card["text_cn"])
    en = edit[3] if edit and edit[3] else card["text_en"]
    zh = re.sub(r"\bFinals Finals\b","Finals",zh)
    en = re.sub(r"\bFinals Finals\b","Finals",en)
    if (zh, en) == (card["text_cn"], card["text_en"]):
        return card
    return {**card, "text_cn": zh, "text_en": en}


def assess(card, row):
    """Explain an uncorrected defect. Report plans and statements in their original tense."""
    match = re.match(r"https?://(?:www\.)?hltv\.org/news/([1-9]\d*)(?:/|$)", card.get("news_url") or "", re.I)
    if (not match or int(match[1]) != row["news_id"]
            or card.get("news_source_id", row["news_id"]) != row["news_id"]):
        return "卡片来源编号或原文链接与报道不符。"
    if card.get("date_kind") == "report" and card["date"] != row["published_date"]:
        return "标为报道日的排序日期与原文发布日期不一致。"
    zh, en = card["text_cn"], card["text_en"]
    if not re.search(r"[\u3400-\u9fff]", zh) or not re.search(r"[A-Za-z]", en):
        return "题面缺少中文事实或英文事实。"
    if any(DATE_ANSWER.search(LABELLED_NUMBER.sub(" ", v)) for v in (zh,en)):
        return "题面包含可直接用于排序的年份。"
    edit = _edit(card, row)
    if edit:
        return edit[4]
    if zh != _translate_stages(zh):
        return "中文卡面的赛事轮次或比赛阶段尚需规范。"
    original = row["original_title"]
    if PLANNED.search(en) and ROSTER_ACTION.search(zh) and not TENTATIVE_ZH.search(zh):
        return "英文仍是计划或意向，中文将转会或职务变化写成了既成事实。"
    # A published article may contain additional scoreboard evidence and an English
    # card may use different typography. Flag only contradictory explicit scores.
    en_scores, cn_scores = set(SCORE.findall(en)), set(CN_SCORE.findall(zh))
    if en_scores and cn_scores and cn_scores - en_scores:
        return "中英文卡面记载的比分不一致。"
    if not row.get("body_evidence") and not card.get("body_evidence"):
        headline_scores = set(SCORE.findall(original))
        if headline_scores and en_scores and en_scores - headline_scores:
            return "英文卡面有与原标题不一致的比分，须核实计分口径。"
    return None
