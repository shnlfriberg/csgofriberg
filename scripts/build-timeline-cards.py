#!/usr/bin/env python3
"""Build a timeline card manifest from a read-only SQLite snapshot or two admin exports."""

import argparse
from collections import Counter, defaultdict
import csv
from dataclasses import dataclass
from datetime import date
import hashlib
import html
import json
from pathlib import Path
import re
import sqlite3
from urllib.parse import urlsplit
from timeline_full_quality import LABELLED_NUMBER

TIERS = ("historical", "important", "general", "routine", "reference")
YEAR = re.compile(r"(?<!\d)(?:19|20)\d{2}(?!\d)")
CALENDAR_DATE = re.compile(
    r"\d{1,2}\s*月\s*\d{1,2}\s*日|\b(?:January|February|March|April|May|June|July|August|"
    r"September|October|November|December) \d{1,2}\b", re.I)
TOP = re.compile(r"Top\s*20 players(?: of)? (20\d{2})\s*[:–-]\s*(.+?)\s*(?:\((\d{1,2})\)|#(\d{1,2}))", re.I)
RUMOR = re.compile(
    r"^(?:\[?(?:reports?|sources?|rumou?rs?|leaks?|media)\]?[ :：–—-])|"
    r"\b(?:rumou?red|reportedly|linked with|in talks|expected to join|targeting|possible signing)\b", re.I)
MOJIBAKE = re.compile(r"(?:Ã[\x80-\xff]|Â[\x80-\xff]|â[\x80-\x9f]|\ufffd)")
PERSONNEL = {"roster", "announcement", "other_report", "team_news"}
CLUBS = """
    00NATION|100 Thieves|3DMAX|9INE|9z|AGO|ALTERNATE aTTaX|Apeks|Astralis|Astralis Talent|
    Aurora|AVANGAR|Bad News Eagles|BESTIA|BNE|B8|BC.Game|BIG|BIG EQUIPA|BLEED|BOF|BTRG|BetBoom|
    Clan-Mystik|Clan Mystik|Cloud9|coL|compLexity|Copenhagen Flames|CyberZen|dAT Team|dignitas|
    Dignitas|Eclipse|EHOME|ENCE|EnVyUs|Envy|Epsilon|Eternal Fire|Evil Geniuses|ex-Denial|ex-SK|
    ex-Titan|Falcons|FaZe|FaZe Clan|Fiend|Flash Gaming|Flash|Fluxo|fnatic|FORZE|forZe|FURIA|FUT|
    G2|Gaimin Gladiators|GamerLegion|Gambit|Gambit Youngsters|Grayhound|GODSENT|HAVU|HellRaisers|
    Heroic|HSG fe|IHC|Ildal Lions|Immortals|Imperial|Imperial fe|INTZ|Invictus|K23|Keyd Stars|
    Kinguin|LANSK|LDLC|Liquid|Luminosity|Lynn Vision|Legacy|LGB|M80|paiN|Metizport|MIBR|MIBR fe|
    Monte|MOUZ|MOUZ NXT|mousesports|MVP PK|Natus Vincere|NAVI|Na'Vi|Ninjas in Pyjamas|NiP|
    Nigma Galaxy|NewHappy|Nemiga|North|NRG|OG|OpTic|OpTic India|Outsiders|PARIVISION|Passion UA|
    PENTA|Perfect World|Planetkey Dynamics|Playmaker|Preasy|QB Fire|QBF|Rare Atom|RED Canids|
    Renegades|Rhyno|Sampi|SAW|Sharks|SK|SK Gaming|Steel Helmet|Spirit|Spirit Academy|Sprout|
    Tainted Minds|TeamOne|The MongolZ|TheMongolz|TIGER|Titan|Torqued|TYLOO|Vega Squadron|VeryGames|
    VG.CyberZen|VG.Flash|ViCi|ViCi Gaming|Virtus.pro|Wildcard|Wings Up|Windigo|5POWER|5yclone|
    500|Falcons Force|Selfless|GODSENT Academy|Chinggis Warriors|AMKAL|Endpoint|ex-Inner Circle|
    FlyQuest|FURIA Academy|GamerLegion Academy|G2 Ares|HEROIC Academy|HOTU|Imperial Valkyries|
    Into the Breach|BLUEJAYS|BOCA Juniors|Boca Boston|Sangal|Sinners|SINNERS|Nemiga|NEKIZ|
    Johnny Speeds|DreamEaters|Swole Patrol|MIBR Academy|NAVI Junior|OG Academy|NIP Impact|
    Rooster|Mindfreak|VERTEX|ORDER|Grayhound|Vexed|Splyce|Ghost|Luminosity Gaming|
    Party Astronauts|Bad News Bears|M80|NRG|Mythic|paiN Academy|Isurus|Havan Liberty|
    Imperial Academy|O PLANO|9z Academy|Krü|W7M|RED Canids Academy|Solid|Team Solid|
    Nexus|Nexus Gaming|Synck|Illuminar|Wisła Kraków|Anonymo|PACT|ThunderFlash|
    Permitta|RUBY|Betera|CYBERSHOKE|ECSTATIC|ECLOT|Sampi|UNiTY|Tricked|
    Looking For Org|LookingForOrg|ATOX|Rare Atom Academy|Steel Helmet|MongolZ Academy|Talon|
    Space Soldiers|DarkPassage|Fire Flux|Eternal Fire Academy|FUT Academy|HEET|LDLC OL|DBL PONEY
"""
CLUB_ALIASES = {
    "c9": "Cloud9", "col": "Complexity", "complexity": "Complexity", "faze-clan": "FaZe", "mousesports": "MOUZ",
    "natus-vincere": "NAVI", "na-vi": "NAVI", "ninjas-in-pyjamas": "NiP",
    "sk-gaming": "SK", "flipsid3": "FlipSid3", "the-mongolz": "The MongolZ",
    "themongolz": "The MongolZ", "clan-mystik": "Clan-Mystik",
}
EVENT_LABEL = re.compile(
    r"(?:IEM (?:Katowice|Krakow|Cologne|Rio|Dallas|Sydney|Melbourne|Chengdu|Shanghai|Beijing(?:-Haidian)?|"
    r"Oakland|Chicago|New York|Winter|Atlanta|Malmö|Malmo)|ESL One (?:Cologne|New York|Rio|Belo Horizonte)|"
    r"ESL Pro League(?: Season | S)\d{1,2}(?: Finals?)?(?: (?:Europe|North America|Asia|Oceania))?|"
    r"(?:BLAST(?: Premier)? (?:Spring Final[s]?|Fall Final[s]?|World Final[s]?|Open (?:Lisbon|London|"
    r"Rotterdam|Porto)|Pro Series (?:Madrid|LA|Lisbon)|Rivals(?: Season \d+| S\d+)?))|"
    r"DreamHack (?:Masters (?:Dallas|Malmö|Malmo|Spring|Winter|Las Vegas|Stockholm)|"
    r"Open (?:Summer|Winter|January|March|December)|Winter)|DH (?:Masters (?:Spring|Winter)|Open (?:March|Winter)|Winter)|"
    r"PGL (?:Astana|Cluj-Napoca|Masters Bucharest|Masters)|Copenhagen Games|CS(?:\:GO)? Asia Championships|"
    r"Esports World Cup|Thunderpick World Championship|BetBoom Dacha(?: Belgrade)?|"
    r"ESL Challenger (?:Katowice|Atlanta|Melbourne|Valencia|Jönköping)|"
    r"FISSURE Playground (?:[1-9]|\d{2})|Funspark ULTI(?: Asia Regional Series \d+)?|"
    r"Perfect World League Season \d+|ECS Season \d+ Finals|ELEAGUE Invitational|"
    r"EPICENTER|eXTREMESLAND(?: Asia Finals)?|ESWC|"
    r"(?:StarSeries(?: i-League)? Season \d+)|ESL Impact(?: League(?: Season \d+)?)?|"
    r"(?:PGL|FACEIT|ELEAGUE|StarLadder|IEM|BLAST(?:\.tv)?|PW) Major"
    r"(?: (?:Antwerp|Boston|Budapest|Copenhagen|Katowice|Paris|Rio|Shanghai|Stockholm|Cologne))?|"
    r"Gamers8|ZOTAC Cup Masters|Birch Cup|Roman Imperium Cup (?:[IVX]+|\d+)|"
    r"Fragadelphia (?:[1-9]\d?|Las Vegas|Miami|Windsor)|"
    r"CCT (?:Europe|North Europe|South Europe|West Europe|East Europe|Central Europe|"
    r"North America|South America|Oceania|Asia|Online Finals) (?:Series )?\d{1,2}|"
    r"ESEA (?:Premier|Advanced)(?: Season | S)\d{1,2}(?: (?:Europe|North America|Australia))?|"
    r"Parken Challenger Championship Season \d+|Tipsport (?:Bratislava Cup|Conquest of Prague)|"
    r"Regional Clash(?: Arena)?(?: Europe| Asia)?(?: Season \d+)?)(?: (?:Oceania|Asia|Europe|NA|SA))?",
    re.I,
)
MVP_EVENT = re.compile(
    r"(?:IEM |ESL One |PGL (?:Astana|Cluj|Masters)|ESL Pro League|BLAST |Esports World Cup|"
    r"DreamHack Masters (?:Malmö|Dallas)|EPICENTER|CS Asia Championships|Major)", re.I
)
MAJOR_EDITIONS = {
    11814: ("DreamHack 冬季赛", "DreamHack Winter"),
    12212: ("EMS One 卡托维兹", "EMS One Katowice"),
    13070: ("ESL One 科隆", "ESL One Cologne"),
    13737: ("DreamHack 冬季赛", "DreamHack Winter"),
    14496: ("ESL One 卡托维兹", "ESL One Katowice"),
    15782: ("ESL One 科隆", "ESL One Cologne"),
    16287: ("DreamHack 克卢日-纳波卡", "DreamHack Cluj-Napoca"),
    17479: ("MLG 哥伦布", "MLG Columbus"),
    18250: ("ESL One 科隆", "ESL One Cologne"),
    19762: ("ELEAGUE 亚特兰大", "ELEAGUE Atlanta"),
    21128: ("PGL 克拉科夫", "PGL Kraków"),
    22637: ("ELEAGUE 波士顿", "ELEAGUE Boston"),
    24870: ("FACEIT 伦敦", "FACEIT London"),
    26213: ("IEM 卡托维兹", "IEM Katowice"),
    27803: ("StarLadder 柏林", "StarLadder Berlin"),
    32761: ("PGL 斯德哥尔摩", "PGL Stockholm"),
    33882: ("PGL 安特卫普", "PGL Antwerp"),
    35069: ("IEM 里约", "IEM Rio"),
    36340: ("BLAST 巴黎", "BLAST Paris"),
    38666: ("PGL 哥本哈根", "PGL Copenhagen"),
    40565: ("完美世界上海", "Perfect World Shanghai"),
    42036: ("BLAST 奥斯汀", "BLAST Austin"),
    43449: ("StarLadder 布达佩斯", "StarLadder Budapest"),
    44972: ("IEM 科隆", "IEM Cologne"),
}
EVENT_ZH = {
    "Katowice": "卡托维兹", "Krakow": "克拉科夫", "Kraków": "克拉科夫", "Cologne": "科隆",
    "Rio": "里约", "Dallas": "达拉斯", "Sydney": "悉尼", "Melbourne": "墨尔本",
    "Chengdu": "成都", "Shanghai": "上海", "Beijing-Haidian": "北京海淀", "Beijing": "北京",
    "Oakland": "奥克兰", "Chicago": "芝加哥", "New York": "纽约", "Atlanta": "亚特兰大",
    "Malmö": "马尔默", "London": "伦敦", "Lisbon": "里斯本", "Porto": "波尔图",
    "Rotterdam": "鹿特丹", "Cluj-Napoca": "克卢日-纳波卡", "Antwerp": "安特卫普",
    "Stockholm": "斯德哥尔摩", "Copenhagen": "哥本哈根", "Budapest": "布达佩斯", "Paris": "巴黎",
    "Esports World Cup": "电竞世界杯", "CS:GO Asia Championships": "CS:GO 亚洲锦标赛",
    "CS Asia Championships": "CS 亚洲锦标赛",
}


def key(value):
    return re.sub(r"[^a-z0-9]+", "-", value.casefold()).strip("-")


CLUB_NAMES = {key(club.strip()): club.strip() for club in CLUBS.split("|") if club.strip()}
CLUB_NAMES.update(CLUB_ALIASES)


@dataclass
class Fact:
    category: str
    zh: str
    en: str
    entities: tuple = ()
    subjects: tuple = ()
    signature: tuple = ()
    date_kind: str = "report"


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def read_jsonl(path):
    with path.open(encoding="utf-8-sig") as source:
        return [json.loads(line) for line in source if line.strip()]


def read_database(path):
    # The existing WAL remains visible. A single read transaction pins both active versions.
    with sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        news = dict(db.execute("SELECT version, revision FROM timeline_news_pointer WHERE id = 1").fetchone())
        game = dict(db.execute("SELECT version, revision FROM timeline_catalog WHERE id = 1").fetchone())
        cards = json.loads(db.execute("SELECT payload FROM timeline_releases WHERE version = ?",
                                      (game["version"],)).fetchone()["payload"])
        rows = [dict(row) for row in db.execute("SELECT * FROM timeline_news_rows WHERE version = ? ORDER BY news_id",
                                               (news["version"],))]
        for row in rows:
            del row["version"], row["digest"]
            if row["related_news_ids"] is not None:
                row["related_news_ids"] = json.loads(row["related_news_ids"])
        players = [row["nickname"] for row in db.execute("SELECT nickname FROM players ORDER BY id")]
    return rows, cards, players, {"news": news, "game": game}


def source_id(url):
    parts = urlsplit(url or "")
    match = re.match(r"^/news/(\d+)(?:/|$)", parts.path)
    if match and parts.hostname in {"hltv.org", "www.hltv.org"} and parts.scheme in {"http", "https"}:
        return int(match[1])
    return None


def original(row):
    title = html.unescape(row["original_title"]).replace("´", "'").replace("`", "'")
    title = re.sub(r"^(?:official(?:ly)?|confirmed)\s*[:：]\s*", "", title, flags=re.I)
    return " ".join(title.replace("’", "'").split()).rstrip(" *!")


def ordinal(number):
    suffix = "th" if 11 <= number % 100 <= 13 else {1: "st", 2: "nd", 3: "rd"}.get(number % 10, "th")
    return f"{number}{suffix}"


def rankings(rows):
    seasons = defaultdict(dict)
    for row in rows:
        match = TOP.fullmatch(original(row))
        if match and row["importance"] != "reference":
            season, who, place, hash_place = match.groups()
            rank = int(place or hash_place)
            if rank not in range(1, 21):
                continue
            if rank in seasons[int(season)]:
                raise ValueError(f"Duplicate annual ranking for {season}: #{rank}")
            seasons[int(season)][rank] = (row["news_id"], who)
    appearances = Counter()
    facts = {}
    for season, ranks in sorted(seasons.items()):
        if season != 2013 + len(facts) // 20 or set(ranks) != set(range(1, 21)):
            break
        for rank, (article, who) in sorted(ranks.items()):
            spelling = re.sub(r"[\s_-]+", "", who.casefold())
            person = {"pasha": "pashabiceps", "olofm": "olofmeister",
                      "magiskb0y": "magisk"}.get(spelling, spelling)
            appearances[person] += 1
            nth = appearances[person]
            when = "首次" if nth == 1 else f"第 {nth} 次"
            zh = f"{who} {when}入选 HLTV 的 CS:GO／CS2 年度 Top 20，排名第 {rank}"
            en = f"{who} makes their {ordinal(nth)} HLTV CS:GO/CS2 Top 20 appearance, ranking No. {rank}"
            facts[article] = Fact("top20", zh, en, (who,), (who,), ("top20", season, rank), "ranking")
    return facts


def read_editorial(path):
    result = {}
    with path.open(encoding="utf-8-sig", newline="") as source:
        for row in csv.DictReader(source, delimiter="\t"):
            news_id = int(row["news_id"])
            if news_id in result:
                raise ValueError(f"Duplicate editorial record for #{news_id}")
            result[news_id] = Fact(row["category"], row["text_cn"], row["text_en"])
    return result


def person_label(name, players):
    choices = players.get(name.casefold(), set())
    if name in choices:
        return name
    if len(choices) == 1:
        return next(iter(choices))
    return None


def club_label(name):
    return CLUB_NAMES.get(key(name))


def split_players(raw, players):
    names = re.split(r",\s*|\s+(?:&|and)\s+", raw, flags=re.I)
    known = tuple(person_label(name, players) for name in names)
    if 1 <= len(known) <= 3 and all(known):
        return known
    return ()


def roster_fact(row, title, players):
    # Limit templates to assertions with a known club and named, unambiguous participants.
    match = re.fullmatch(
        r"(.+?)\s+(join(?:s|ed)?|return(?:s|ed)? to|rejoin(?:s|ed)?|leave[s]?|left|departs?(?: from)?|"
        r"steps? down from|signs? (?:for|with))\s+(.+?)(?:\s+(on loan|as (?:head )?coach))?", title, re.I)
    if match:
        names, verb, club, role = match.groups()
        verb = verb.casefold()
        move = {"left": "leave", "leaves": "leave"}.get(verb, verb)
        move = ("stepdown" if move.startswith("step") else
                "out" if move == "leave" or move.startswith("depart") else
                "return" if move.startswith(("return", "rejoin")) else "in")
    else:
        match = re.fullmatch(
            r"(.+?)\s+(?:signs?|adds?|pick(?:s)? up|recruits?|benches|bench|parts? ways with|"
            r"(?:confirm|confirm[s]|announce|announces|complete|completes|unveil|unveils))\s+"
            r"(.+?)(?: (on loan|as (?:head )?coach))?", title, re.I)
        if not match:
            return None
        club, names, role = match.groups()
        verb = title[len(club):len(title) - len(names) - (len(role) + 1 if role else 0)].strip().casefold()
        if verb.startswith(("confirm", "announce", "complete", "unveil")):
            direct = re.fullmatch(r"(?:the signing of )?(.+?)(?: signing)?", names, re.I)
            if "signing" not in names.casefold() or not direct:
                return None
            names = direct[1]
        move = "bench" if verb.startswith("bench") else "out" if "part" in verb else "in"
    club = club_label(club)
    who = split_players(names, players)
    if not who or not club:
        return None
    names_zh = "、".join(who)
    names_en = " and ".join(who)
    plural = len(who) > 1
    loan = role and role.casefold() == "on loan"
    coaching = role and "coach" in role.casefold()
    if move == "return" and coaching:
        zh, en = f"{names_zh} 回归 {club} 担任教练", f"{names_en} {'return' if plural else 'returns'} to {club} as coach"
    elif move == "return" and loan:
        zh, en = f"{names_zh} 租借回归 {club}", f"{names_en} {'return' if plural else 'returns'} to {club} on loan"
    elif move == "return":
        zh, en = f"{names_zh} 回归 {club}", f"{names_en} {'return' if plural else 'returns'} to {club}"
    elif move == "out":
        zh, en = f"{names_zh} 离开 {club}", f"{names_en} {'leave' if plural else 'leaves'} {club}"
    elif move == "stepdown":
        zh = f"{names_zh} 卸下在 {club} 的职务"
        en = f"{names_en} {'step' if plural else 'steps'} down from their role at {club}"
    elif move == "bench":
        zh, en = f"{club} 将 {names_zh} 转入替补席", f"{club} bench {names_en}"
    elif loan:
        zh, en = f"{names_zh} 租借加盟 {club}", f"{names_en} {'join' if plural else 'joins'} {club} on loan"
    elif coaching:
        zh, en = f"{names_zh} 加盟 {club} 担任教练", f"{names_en} {'join' if plural else 'joins'} {club} as coach"
    else:
        zh, en = f"{names_zh} 加盟 {club}", f"{names_en} {'join' if plural else 'joins'} {club}"
    if coaching and "head" in role.casefold():
        zh, en = zh.replace("担任教练", "担任主教练"), en.replace("as coach", "as head coach")
    signature = ("transfer", key(club), move, key(role or ""), *sorted(map(key, who)))
    return Fact("transfer", zh, en, (*who, club), who, signature)


def event_label(title):
    # A tournament edition can be identified by an explicit city, season or opponent, without the answer year.
    title = YEAR.sub("", title)
    title = " ".join(title.split()).strip(" ,.!–-")
    for before, after in (("DH Masters", "DreamHack Masters"), ("DH Open", "DreamHack Open"),
                          ("DH Winter", "DreamHack Winter"), ("EPL ", "ESL Pro League "),
                          ("IEM Malmo", "IEM Malmö")):
        if title.casefold().startswith(before.casefold()):
            title = after + title[len(before):]
    return title if EVENT_LABEL.fullmatch(title) else None


def event_zh(event):
    for name, translation in EVENT_ZH.items():
        event = re.sub(rf"\b{re.escape(name)}\b", translation, event, flags=re.I)
    return event


def championship_fact(row, title):
    match = re.fullmatch(
        r"(.+?) (?:beat|defeat|sweep|hammer|outlast|best|overcome|topple|take down|"
        r"triumph over|trounce) (.+?)(?: (\d)\s*[–-]\s*(\d))? (?:to |and )"
        r"(?:win|claim|lift|secure|take) (?:the )?(.+?)", title, re.I)
    if match:
        winner, loser, won, lost, event = match.groups()
    else:
        match = re.fullmatch(r"(.+?) (?:win[s]?|claim[s]?|lift[s]?|secure[s]?|take[s]?) (?:the )?"
                             r"(.+?)(?: (?:over|against) (.+))?", title, re.I)
        if not match:
            return None
        winner, event, loser = match.groups()
        won, lost = None, None
    winner, opponent = club_label(winner), club_label(loser) if loser else None
    event = re.sub(r"\s+(?:title|trophy|crown)$", "", event, flags=re.I)
    event = event_label(event)
    if not winner or not event or (loser and not opponent) or "major" in event.casefold():
        return None
    if row["importance"] == "routine" and not opponent:
        # Small circuits can reuse the same name across phases or local calendars.
        # A numbered season or identifiable opponent gives the player a concrete edition.
        if not re.search(r"\b(?:Season |Series |S)\d+\b|\b(?:[IVX]+|\d+)\s*$", event, re.I):
            return None
    if opponent:
        score_zh = f"以 {won} 比 {lost} " if won else ""
        score_en = f" {won}–{lost}" if won else ""
        zh = f"{winner} {score_zh}击败 {opponent}，夺得 {event_zh(event)} 冠军"
        en = f"{winner} beat {opponent}{score_en} to win {event}"
    else:
        zh, en = f"{winner} 夺得 {event_zh(event)} 冠军", f"{winner} win {event}"
    return Fact("team_event", zh, en, tuple(filter(None, (winner, opponent, event))), (),
                ("champion", key(event), key(winner)))


def mvp_fact(title, players):
    match = re.fullmatch(
        r"(.+?) (?:wins?|earns?|gets?|claims?|takes?|receives?|is awarded|awarded|named|secures?|scoops?) "
        r"(?:the )?(.+?) MVP(?: (?:medal|award))?", title, re.I)
    if match:
        raw_name, raw_event = match.groups()
    else:
        match = re.fullmatch(
            r"(.+?) (?:wins?|earns?|gets?|claims?|takes?|receives?|is awarded|awarded|named|secures?|scoops?) "
            r"(?:the )?MVP(?: (?:medal|award))? (?:at|of) (?:the )?(.+)", title, re.I)
        if not match:
            return None
        raw_name, raw_event = match.groups()
    who, event = person_label(raw_name, players), event_label(raw_event)
    if not who or not event or not MVP_EVENT.search(event):
        return None
    # A bare recurring Major name cannot tell the player which tournament is meant.
    if event.casefold().endswith("major"):
        return None
    return Fact("record", f"{who} 获得 {event_zh(event)} 的 HLTV MVP", f"{who} wins the HLTV MVP at {event}",
                (who, event), (who,), ("mvp", key(event), key(who)))


def retirement_fact(row, title, players):
    if row["importance"] not in {"historical", "important"}:
        return None
    match = re.match(
        r"^(.+?) (?:announces? (?:his |her )?retirement|retires?(?: from (?:competitive )?(?:play|competition|"
        r"Counter-Strike|CS:GO|CS2))?)(?=$|[,:;])", title, re.I)
    if not match or (who := person_label(match[1], players)) is None:
        return None
    return Fact("retirement", f"{who} 宣布结束职业选手生涯", f"{who} announces retirement from professional play",
                (who,), (who,), ("retire", key(who)))


def generated_fact(row, players):
    title = original(row)
    if row["kind"] in PERSONNEL:
        if fact := roster_fact(row, title, players):
            return fact
    if row["kind"] in {"championship", "match_report", "other_report", "result"}:
        if fact := championship_fact(row, title):
            return fact
    if row["kind"] == "award":
        return mvp_fact(title, players)
    if row["kind"] == "retirement":
        return retirement_fact(row, title, players)
    return None


# One card for a single result. The active archive may store these companion stories under distinct keys.
PREFERRED_REPORT = {
    13638: 13636, 23406: 23564, 26216: 26213, 26989: 26998,
    27804: 27803, 30221: 30351, 35863: 35865, 38185: 38184, 41556: 41557,
}
# Old cards centered on participation previews, stat highlights or unsupported broad outcomes.
EXCLUDE_OLD = {12256, 13915, 20890, 20914, 22027, 22558, 23656, 23952, 28126, 28576, 32997, 36554, 39753, 39826}
EXCLUDE_REPORTS = {37800}  # Companion to Spirit's sh1ro signing, already covered by #37801.


def is_suitable(row, editorial=False):
    if row["importance"] == "reference" or row["kind"] == "reported_claim":
        return False
    if row["news_id"] in PREFERRED_REPORT or row["news_id"] in EXCLUDE_REPORTS:
        return False
    if editorial:
        return True
    title = original(row)
    return not (RUMOR.search(title) or "?" in title or MOJIBAKE.search(title)
                or row["kind"] in {"interview", "video", "preview_analysis", "highlights", "gallery"})


def find_subjects(fact, names):
    found = []
    if fact.category in {"transfer", "retirement", "record", "iconic_moment", "controversy"}:
        for needle, candidates in names.items():
            if len(needle) <= 2 or len(candidates) != 1:
                continue
            raw = next(iter(candidates))
            # Proper nouns with a common English spelling need exact casing.
            if re.search(rf"(?<![\w-]){re.escape(raw)}(?![\w-])", fact.en, re.ASCII):
                found.append(raw)
    return tuple(found[:20])


def view_card(row, fact, old, basis, players):
    card = dict(old or {})
    if fact:
        subjects = fact.subjects or tuple(card.get("subject_names", ())) or find_subjects(fact, players)
        entities = fact.entities or tuple(dict.fromkeys([
            *card.get("entities", ()), *subjects,
            *(club for club in dict.fromkeys(CLUB_NAMES.values())
              if len(club) >= 3 and re.search(rf"(?<![\w-]){re.escape(club)}(?![\w-])", fact.en, re.ASCII)),
        ]))
        card.update(category=fact.category, text_cn=fact.zh, text_en=fact.en, entities=list(entities[:40]))
        if subjects:
            card["subject_names"] = list(subjects)
    replacement = {26416: ("NiKo", "niko"), 31355: ("NiKo", "niko"),
                   37633: ("NiKo", "niko"), 34086: ("AdreN", "adreN")}.get(row["news_id"])
    if replacement:
        wrong, correct = replacement
        for field in ("entities", "subject_names"):
            if field in card:
                card[field] = [correct if name == wrong else name for name in card[field]]
        for field in ("text_cn", "text_en"):
            card[field] = card[field].replace(wrong, correct)
    if row["news_id"] == 43521:
        card["subject_names"] = ["Attacker"]
    if old and card.get("subject_names") != old.get("subject_names"):
        card.pop("player_ids", None)
    if old and old["category"] == "major_winner":
        day, kind = old["date"], "final"
    elif fact and fact.date_kind == "ranking":
        day, kind = row["published_date"], "ranking"
    elif old and old.get("date_kind") not in (None, "report"):
        day, kind = old["date"], old["date_kind"]
    else:
        day, kind = row["published_date"], "report"
    if not old:
        card.update(id=f"hltv-{row['news_id']}", news_url=row["url"],
                    band="normal" if row["importance"] == "historical" or
                    (row["importance"] == "important" and basis == "editorial") else "hard")
    elif old["date"] != day:
        card["year"] = int(day[:4])
    card.update(date=day, date_kind=kind, news_url=row["url"], event_key=row["event_key"], importance=row["importance"],
                importance_reason=row["importance_reason"][:600], news_source_id=row["news_id"],
                fact_basis=basis)
    # Use the current news revision for evidence and links, including editorial withdrawals.
    if row.get("body_review") == "verified":
        card.update(body_evidence=row["body_evidence"], body_verified_at=row["body_verified_at"])
    else:
        card.pop("body_evidence", None)
        card.pop("body_verified_at", None)
    if basis == "annual_ranking":
        card.update(occurrence_number=int(re.search(r"their (\d+)", fact.en)[1]),
                    occurrence_scope=f"{fact.subjects[0]} 自 2013 赛季起入选 HLTV 年度 Top 20")
    elif row.get("occurrence_number") and row.get("occurrence_scope"):
        card.update(occurrence_number=row["occurrence_number"], occurrence_scope=row["occurrence_scope"])
    else:
        card.pop("occurrence_number", None)
        card.pop("occurrence_scope", None)
    if row.get("related_news_ids"):
        card["related_news_ids"] = row["related_news_ids"]
    else:
        card.pop("related_news_ids", None)
    return card


def clean_label(value):
    return "".join(c.casefold() for c in value if c.isalnum())


def assert_card(card):
    date.fromisoformat(card["date"])
    if not card["event_key"] or len(card["event_key"]) > 200 or not card["importance_reason"]:
        raise ValueError(f"Missing classification for {card['id']}")
    for field in ("text_cn", "text_en"):
        text = card[field]
        if not 0 < len(text) <= 600 or YEAR.search(LABELLED_NUMBER.sub(" ",text)) or CALENDAR_DATE.search(text) or MOJIBAKE.search(text):
            raise ValueError(f"Invalid prompt for {card['id']} ({field}): {text}")


def legacy_fact(old, row):
    # Retain hand-edited prompts, except where their English does not identify the ranked appearance.
    if old["category"] == "top20":
        return None
    zh, en = old["text_cn"], old["text_en"]
    if old["category"] == "major_winner" and row["news_id"] in MAJOR_EDITIONS:
        event_cn, event_en = MAJOR_EDITIONS[row["news_id"]]
        team = old["entities"][0]
        nth = row.get("occurrence_number")
        if nth is None:
            return Fact("major_winner", f"{team} 赢下 {event_cn} Major",
                        f"{team} win the {event_en} Major", tuple(old["entities"]))
        count = "首个" if nth == 1 else f"第 {nth} 个"
        return Fact("major_winner", f"{team} 赢下 {event_cn} Major，拿到队史{count} Major 冠军",
                    f"{team} win the {event_en} Major for their {ordinal(nth)} Major title",
                    tuple(old["entities"]))
    if MOJIBAKE.search(en):
        if row["news_id"] == 11921:
            en = "cajunb joins Berlin G33KZ as Nico departs"
        else:
            return None
    if any(YEAR.search(LABELLED_NUMBER.sub(" ",v)) or CALENDAR_DATE.search(v) for v in (zh,en)):
        return None
    return Fact(old["category"], zh, en, tuple(old["entities"]), tuple(old.get("subject_names", ())))


def build(rows, previous, nicknames, editorial):
    index = {row["news_id"]: row for row in rows}
    if not rows or len(index) != len(rows):
        raise ValueError("The active news export is empty or contains duplicate news IDs")
    ranks = rankings(rows)
    players = defaultdict(set)
    for name in sorted(set(nicknames) | {fact.subjects[0] for fact in ranks.values()}):
        spelling = re.split(r"\s*[（(]", name)[0]
        players[spelling.casefold()].add(spelling)
    players["niko"].update(("NiKo", "niko"))
    players["adren"].update(("AdreN", "adreN"))
    old_cards = {source_id(card.get("news_url")): card for card in previous["cards"]}
    if len(old_cards) != len(previous["cards"]):
        raise ValueError("More than one old card refers to the same article or lacks an identifiable source")
    candidates = []
    removed = []
    for row in sorted(rows, key=lambda article: (article["published_date"], article["news_id"])):
        news_id = row["news_id"]
        old = old_cards.get(news_id)
        if not is_suitable(row, news_id in editorial) or news_id in EXCLUDE_OLD:
            if old:
                removed.append({"id": old["id"], "news_id": news_id, "reason": "excluded_source_or_duplicate"})
            continue
        if news_id in ranks:
            basis, fact = "annual_ranking", ranks[news_id]
        elif news_id in editorial:
            basis, fact = "editorial", editorial[news_id]
        elif old and old.get("fact_basis") != "structured_title" and (fact := legacy_fact(old, row)):
            basis = old.get("fact_basis", "legacy")
        else:
            basis, fact = "structured_title", generated_fact(row, players)
        if not fact:
            if old:
                removed.append({"id": old["id"], "news_id": news_id, "reason": "no_qualified_prompt"})
            continue
        if source_id(row["url"]) != news_id:
            raise ValueError(f"Source URL does not match the article number for #{news_id}")
        card = view_card(row, fact, old, basis, players)
        assert_card(card)
        alternative = fact.signature
        if not alternative and news_id not in editorial:
            alternate = generated_fact(row, players)
            alternative = alternate.signature if alternate else ()
        candidates.append((card, old is not None, alternative, basis))
    cards = []
    seen = {}
    candidates.sort(key=lambda c: (not c[1], c[0].get("enabled") is False, c[3] != "editorial",
                                   TIERS.index(c[0]["importance"]), c[0]["date"], c[0]["news_source_id"]))
    for card, old, signature, _ in candidates:
        identifiers = [("news", card["event_key"]), ("zh", clean_label(card["text_cn"])),
                       ("en", clean_label(card["text_en"]))]
        if signature:
            identifiers.append(signature)
        duplicate = next((seen[v] for v in identifiers if v in seen), None)
        if duplicate is not None:
            removed.append({"id": card["id"], "news_id": card["news_source_id"], "reason": "duplicate_prompt_or_event",
                            "kept_id": duplicate, "previously_published": old})
            continue
        cards.append(card)
        seen.update(dict.fromkeys(identifiers, card["id"]))
    for news_id, old in old_cards.items():
        if news_id not in index:
            removed.append({"id": old["id"], "news_id": news_id, "reason": "source_absent_from_active_news"})
    cards.sort(key=lambda card: card["id"])
    return cards, {"excluded": removed, "editorial_missing_sources": sorted(set(editorial) - index.keys())}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source_group = parser.add_mutually_exclusive_group(required=True)
    source_group.add_argument("--db", type=Path, help="SQLite file. Opened read-only")
    source_group.add_argument("--news", type=Path, help="Admin export of the active news version (JSONL)")
    parser.add_argument("--cards", type=Path, help="Current active game manifest (required with --news)")
    parser.add_argument("--players", type=Path, help="Optional player export with nickname fields (JSON array)")
    parser.add_argument("--editorial", type=Path, default=Path(__file__).with_name("timeline-card-editorial.tsv"))
    parser.add_argument("--out", required=True, type=Path, help="New edition directory")
    args = parser.parse_args()
    if args.out.exists():
        parser.error("--out must be a new directory to preserve existing editions")
    if args.db:
        if args.cards or args.players:
            parser.error("--cards and --players are for export input; SQLite already contains both")
        rows, base, names, snapshots = read_database(args.db)
    else:
        if not args.cards:
            parser.error("--news requires --cards")
        rows, base = read_jsonl(args.news), read_json(args.cards)
        names = [p["nickname"] for p in read_json(args.players)] if args.players else []
        snapshots = {
            "news_export_sha256": hashlib.sha256(args.news.read_bytes()).hexdigest(),
            "game_export_sha256": hashlib.sha256(args.cards.read_bytes()).hexdigest(),
        }
    cards, audit = build(rows, base, names, read_editorial(args.editorial))
    if not 7 <= len(cards) <= 5000:
        raise ValueError(f"Generated {len(cards)} cards; the application accepts 7 to 5,000 cards")
    args.out.mkdir(parents=True)
    payload = (json.dumps({"format": 1, "cards": cards}, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    (args.out / "cards.json").write_bytes(payload)
    retained = {c["id"] for c in base["cards"]} & {c["id"] for c in cards}
    counts = Counter(c["importance"] for c in cards)
    summary = {
        "inputs": snapshots, "news_rows": len(rows), "cards": len(cards),
        "retained_ids": len(retained), "new_ids": len(cards) - len(retained),
        "removed_ids": len(base["cards"]) - len(retained),
        "importance": {tier: counts[tier] for tier in TIERS}, "categories": Counter(c["category"] for c in cards),
        "bands": Counter(c["band"] for c in cards if c.get("enabled") is not False),
        "date_kinds": Counter(c["date_kind"] for c in cards),
        "fact_bases": Counter(c["fact_basis"] for c in cards),
        "with_subjects": sum(bool(c.get("subject_names")) for c in cards),
        "with_legacy_image_paths": sum(bool(c.get("image_file")) for c in cards),
        "with_approved_images": sum(bool(c.get("approved_image")) for c in cards),
        "with_player_ids": sum(bool(c.get("player_ids")) for c in cards),
        "first_date": min(c["date"] for c in cards), "last_date": max(c["date"] for c in cards),
        "bytes": len(payload), "sha256": hashlib.sha256(payload).hexdigest(),
    }
    for name, data in (("summary.json", summary), ("audit.json", audit)):
        (args.out / name).write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
