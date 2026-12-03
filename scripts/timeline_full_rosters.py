"""Dated personnel and organization facts drawn from explicit HLTV statements."""
import html
import json
import re
from pathlib import Path

from timeline_fact_rosters import BAD_NAMES, HISTORICAL_PEOPLE, VAGUE_EVENT, club_name, extract as legacy_rosters, split_people

DEAL = ("合同与自由身", "transfer")
MOVE = ("转会与阵容", "transfer")
STAFF = ("教练与管理人员", "transfer")
LOAN = ("租借与召回", "transfer")
TRIAL = ("试训与考察", "transfer")
HEALTH = ("退赛与缺席", "team_event")
VISA = ("参赛资格与签证", "team_event")
ORG = ("俱乐部与阵容", "team_event")
INDUSTRY = ("俱乐部与行业合作", "team_event")
INTERVIEW = ("具名采访与公开表态", "team_event")
DISCIPLINE = ("处罚与裁决", "controversy")
TENTATIVE = re.compile(r'\b(?:sources?|reports?|reportedly|media|rumou?r(?:ed|s)?|allegedly|allegations?|'
                       r'set to|in talks|negotiations|close to|expected to|unlikely|might|possibly|could|if)\b|\?', re.I)
WORDS = {
    "length": r"one|two|three|four|five|multi",
    "period": r"(?:until|through|until (?:the )?end of) (?:19|20)\d\d",
    "post": r"general manager|team manager|CEO|head coach|head analyst|assistant coach|analyst|performance coach|coach|IGL",
    "country": r"Canadian|Swedish|US|American|Chinese|German",
}
GROUPS = {k: f"(?P<{k}>.+?)" for k in ("who", "other", "team", "club", "actor", "event", "org", "partner")}
GROUPS.update({k: f"(?P<{k}>{v})" for k, v in WORDS.items()})
RULES = []


def rules(topic, *pairs):
    for pattern, zh in pairs:
        RULES.append((re.compile(pattern.format(**GROUPS), re.I), topic, zh))


rules(DEAL,
    (r"{who} (?:announce[s]?|enter[s]?|hits?|joins?) free agency", "{who} 成为自由选手"),
    (r"{who} becomes? (?:a )?free agent", "{who} 成为自由选手"),
    (r"{who} becomes? (?:a )?free agent after parting ways with {team}", "{who} 与 {team} 分道扬镳后成为自由选手"),
    (r"{who} enters? free agency as (?:he departs|they depart) {team}", "{who} 离开 {team} 并成为自由选手"),
    (r"{team} players enter free agency", "{team} 队员集体成为自由选手"),
    (r"{who} (?:signs?|pens?) (?:a )?{length}-year (?:contract )?extensions? with {team}", "{who} 与 {team} 续约{length}"),
    (r"{who} (?:signs?|pens?) (?:a )?{length}-year (?:deals?|contracts?) with {team}", "{who} 与 {team} 签订{length}合同"),
    (r"{who} (?:extends?|renews?) (?:his |their )?(?:contracts?|deals?) (?:with|at) {team} {period}", "{who} 与 {team} 续约{period}"),
    (r"{who} (?:extends?|renews?) {team} (?:contracts?|deals?) {period}", "{who} 与 {team} 续约{period}"),
    (r"{who} signs? (?:a )?contract extension with {team} {period}", "{who} 与 {team} 续约{period}"),
    (r"{who} (?:re-signs? with|extends? with) {team} {period}", "{who} 与 {team} 续约{period}"),
    (r"{who} (?:extends?|renews?) (?:contracts?|deals?) (?:with|at) {team}", "{who} 与 {team} 续约"),
    (r"{who} (?:extends?|renews?) {team} (?:contracts?|deals?)", "{who} 与 {team} 续约"),
    (r"{team} (?:extends?|renews?) (?:the )?contracts? (?:of|with) {who} {period}", "{team} 与 {who} 续约{period}"),
    (r"{team} (?:extends?|renews?) (?:the )?contracts? (?:of|with) {who}", "{team} 与 {who} 续约"),
    (r"{team} (?:extends?|renews?) {who}(?:'s|')? contract {period}", "{team} 与 {who} 续约{period}"),
    (r"{team} (?:extends?|renews?) {who}(?:'s|')? contract", "{team} 与 {who} 续约"),
    (r"{team} (?:extends?|renews?) contracts? (?:with|of) (?:the |its |their )?(?:roster|entire team)", "{team} 与整套阵容续约"),
    (r"{team} renews? (?:player )?contracts", "{team} 与队员续约"),
    (r"{who} signs? (?:a )?long-term contract with {team}", "{who} 与 {team} 签订长期合同"),
    (r"{who} joins? {team} on (?:a )?short-term contract", "{who} 以短期合同加盟 {team}"),
    (r"{team} signs? {who} on (?:a )?long-term contract", "{team} 与 {who} 签订长期合同"),
    (r"{team} signs? {who} on (?:a )?{length}-year deal", "{team} 与 {who} 签订{length}合同"),
    (r"{who} released from {team} contract", "{who} 与 {team} 的合同解除"),
    (r"{team} terminates? {who}(?:'s|') contract(?: citing mutual agreement)?", "{team} 与 {who} 解除合同"),
    (r"{team} terminates? contracts of {who}", "{team} 与 {who} 解除合同"),
    (r"{who} bought out of {team} contract", "{who} 与 {team} 的合同被买断"),
    (r"{team} (?:completes? the buyout of|buys? out) {who} from {club}", "{team} 从 {club} 买断 {who} 的合同"),
    (r"{team} completes? the buyout of {who}", "{team} 买断 {who} 的合同"))
rules(VISA,
    (r"{actor} to miss {event} due to (?:visa issues|visas)", "{actor} 将因签证问题缺席 {event}"),
    (r"{actor} miss(?:es)? {event} due to (?:visa issues|visas)", "{actor} 因签证问题缺席 {event}"),
    (r"{actor} ruled out of {event} due to visa issues", "{actor} 因签证问题无法参加 {event}"),
    (r"{actor} (?:withdraws? from|pulls? out of) {event} due to visa issues", "{actor} 因签证问题退出 {event}"),
    (r"{actor} secures? visas? for {event}", "{actor} 获得参加 {event} 所需的签证"),
    (r"{actor} (?:gets?|granted|secures?) {country} visas?", "{actor} 获得{country}签证"))
rules(HEALTH,
    (r"{who} to miss {event} (?:through|due to) illness", "{who} 将因病缺席 {event}"),
    (r"{who} to miss {event} following emergency surgery", "{who} 将因接受紧急手术缺席 {event}"),
    (r"{who} (?:sidelined by illness|sidelined due to surgery)", "{who} 因健康原因暂别赛场"),
    (r"{who} to undergo surgery", "{who} 将接受手术"),
    (r"{team} puts? {who} on medical leave", "{team} 宣布 {who} 开始病休"),
    (r"{who} returns? to {team} line-?up after illness", "{who} 病后回到 {team} 阵容"))
rules(STAFF,
    (r"{team} (?:appoints?|names?|announces?|hires?|adds?|signs?) {who} as (?:new |an? )?{post}", "{team} 任命 {who} 担任{post}"),
    (r"{who} (?:steps?|stands?) down as {org} {post}", "{who} 卸任 {org} 的{post}"),
    (r"{who} replaces? {other} as {team}(?:'s|')? {post}", "{who} 接替 {other} 担任 {team} 的{post}"),
    (r"{who} steps? down from {team}(?:'s|')? {post} (?:position|role)", "{who} 卸任 {team} 的{post}"),
    (r"{who} (?:joins?|signs with) {team} as {post}", "{who} 加入 {team} 担任{post}"))
rules(MOVE,
    (r"{team} (?:confirms?|announces?) {who} acquisition", "{team} 确认引进 {who}"),
    (r"{who} debuts? for {team} at {event}", "{who} 在 {event} 首次代表 {team} 出战"),
    (r"{who} joins? {team} after {other} benching", "{other} 转入替补席后，{who} 加盟 {team}"),
    (r"{team} part(?:s)? company with {who}", "{team} 与 {who} 结束合作"),
    (r"{who} (?:brought back|reinstated) (?:to|in) {team}(?:'s|')? (?:roster|line-?up)", "{who} 重返 {team} 阵容"),
    (r"{team} (?:remove|removes|drops?) {who}", "{team} 将 {who} 移出阵容"),
    (r"{team} (?:signs?|picks? up|adds?) {who} (?:as|for) (?:its |their )?fifth", "{team} 引入 {who} 补齐五人阵容"),
    (r"{who} (?:completes?|rounds? out) {team}(?:'s|')? (?:roster|line-?up)", "{who} 加入 {team}，补齐阵容"))
rules(MOVE,
    (r"{team} bids? farewell to {who}", "{team} 宣布与 {who} 告别"),
    (r"{team} bids? {who} farewell", "{team} 宣布与 {who} 告别"),
    (r"{who} reunites? with {team}", "{who} 重返 {team}"),
    (r"{who} reunites? (?:in|on) {team}", "{who} 在 {team} 重聚"),
    (r"{who} reunites? with {other} (?:in|on) {team}", "{who} 与 {other} 在 {team} 再度搭档"),
    (r"{team} (?:adds?|signs?) {who} for {event}", "{team} 为 {event} 引入 {who}"),
    (r"{team} (?:adds?|signs?) {who} as sixth (?:man|player)", "{team} 引入 {who} 担任第六人"),
    (r"{team} (?:adds?|signs?) {who} (?:on (?:a )?permanent basis|permanently)", "{team} 正式签下 {who}"),
    (r"{team} (?:adds?|signs?) {who} in place of {other}", "{team} 引入 {who} 接替 {other}"),
    (r"{team} (?:adds?|signs?) {who} as {other}(?:'s|') replacement", "{team} 引入 {who} 接替 {other}"),
    (r"{team} promotes? {who} to (?:the |its |their )?(?:main|starting) (?:lineup|roster|squad|team)", "{team} 将 {who} 提入一线阵容"),
    (r"{who} completes? {team} move", "{who} 完成转会，加盟 {team}"),
    (r"{team} (?:adds?|signs?) (?:two|a duo)", "{team} 补入两名队员"),
    (r"{team} (?:adds?|signs?) (?:a )?trio(?: to complete team)?", "{team} 补入三名队员"),
    (r"{team} (?:formally )?adds? {who}", "{team} 补入 {who}"))
rules(HEALTH,
    (r"{who} (?:takes?|to take|announces?) (?:an? )?(?:short )?break from (?:competition|gaming|CS:GO|Counter-Strike)", "{who} 宣布暂别赛场"),
    (r"{who} quits? CS:GO", "{who} 退出 CS:GO 项目"),
    (r"{who} (?:announces? inactivity|goes? inactive)", "{who} 开始休赛"),
    (r"{who} returns? from inactivity", "{who} 结束休赛，重返赛场"))
rules(STAFF,
    (r"{team} promotes? {who} (?:as|to) (?:new )?{post}", "{team} 提拔 {who} 担任{post}"))
rules(INDUSTRY,
    (r"{org} (?:forms? a partnership|partners?(?: up)?) with {partner}", "{org} 与 {partner} 建立合作关系"),
    (r"{org} (?:and|&) {partner} announce (?:a )?(?:new )?partnership", "{org} 与 {partner} 宣布合作"),
    (r"{org} ends? partnership with {partner}", "{org} 与 {partner} 结束合作"),
    (r"{org} merges? with {partner}", "{org} 与 {partner} 合并"),
    (r"{org} (?:and|&) {partner} merge", "{org} 与 {partner} 合并"))

ROLES = {"ceo":"首席执行官", "general manager":"总经理", "team manager":"领队", "head coach":"主教练",
         "head analyst":"首席分析师", "assistant coach":"助理教练", "analyst":"分析师",
         "performance coach":"表现教练", "coach":"教练", "igl":"场上指挥"}
COUNTRIES = {"canadian":"加拿大", "swedish":"瑞典", "us":"美国", "american":"美国", "chinese":"中国", "german":"德国"}
LENGTHS = {"one":"一年", "two":"两年", "three":"三年", "four":"四年", "five":"五年", "multi":"多年"}
# Additional named participants in the original headlines or quoted interviews.
PEOPLE = frozenset(name.strip().casefold() for name in """
mistou|loWel|desi|Zero|reltuC|ryx|AcilioN|fitch|FNS|RUBINO|bit|jayzaR|waterfaLLZ|TENZKI|SPELLAN|disco doplan|hampus|Hiko|horvy|TOAO|steel|hutji|Kvik|seized|WARDELL|dimasick|SicK|oskar|mertz|ShahZaM|ANDROID|nukkye|JUGi|tudsoN|Radifaction|daps|NaToSaphiX|SHiPZ|ottoNd|EspiranTo|Thomas|xsepower|RUSH|Lack1|poizon|suNny|woxic|mantuu|niko|Bymas|xfl0ud|El1an|NEOFRAG|FASHR|VLDN|birdfromsky|STYKO|mir|anarkez|arrozdoce|JACKZ|bodyy|syrsoN|misutaaa|dexter|acoR|volt|NEKIZ|b4rtiN|Burmylov|degster|headtr1ck|nafany|Kvem|sdy|T.c|kRaSnaL|v1c7oR|Bubzkji|HEN1|kassad|Immi|ngiN|Soulfly|miNirox|prosuS|messioso|Mads Øland|NiaK|kNgV-|nilo|ash|sycrone|prosus|sycrone|h4rtn|kyojin|LETN1|innersh1ne|nEMANHA|sAw|vsm|saVage|jdm64|GeT_RiGhT|shox|exit|JUGi|ktN|zeRRoFIX|cptkurtka023|cairne|gMd|SileNt|desi|saVage|flamie|kRYSTAL
""".strip().split("|"))
ORGS = frozenset(s.casefold() for s in (
    "BLAST","NEOM","ESL","CSPPA","MLG","HLTV.org","BuyDLPlay","Egamingbets","GAMERZ","Guild","Thorin",
    "DreamHack","ESEA","Quantic","4Nothing","Frost Gaming","Homeless","GamePub","ENTiTY","KaBuM",
    "ProGaming.TD","Lunatik","Adaptation","nEophyte","Fraternitas","FiReSPORTS","StarLadder","Parimatch",
    "Viva Algeria","NOREG","Wild","Royal Bandits","ESforce","AGF","Spacestation","Swole Patrol"))
EVENT = re.compile(r"\b(?:ESWC|WESG|ECS|ESL|EPL|Pro League|DH|DreamHack|BLAST|StarSeries|Major|Minor|IEM|FISSURE|Flashpoint|ESEA|eXTREMESLAND|PGL|Bounty|RMR|NRG clash|Stake|FPG)\b", re.I)
QUOTE = re.compile(r'^(.+?)\s*:\s*["“]')


def values(groups, known, row, topic):
    rendered = {}
    # Old squads and handles may be absent from the modern player database. In an exact
    # roster statement, a literal move such as "A signs B" is clear for a player or core.
    # For coaching, loans and trials the grammar itself establishes the participant role.
    personnel = row.get("kind") in {"roster", "team_news", "retirement", "other_report", "announcement"} and (
        any(club_name(groups[k], known) for k in ("team", "club") if groups.get(k)) or
        row.get("kind") in {"roster", "team_news", "retirement"}
    )
    for key, value in groups.items():
        folded = value.casefold()
        if key in {"who", "other", "actor"}:
            names = split_people(re.sub(r",\s*(?:and|&)\s+", ", ", value, flags=re.I))
            if not 1 <= len(names) <= 5:
                return
            if key == "actor" and (club_name(value, known) or folded in ORGS):
                rendered[key] = value
                continue
            if any(not n or n.casefold() in BAD_NAMES or (
                    n.casefold() not in known["player"] and n.casefold() not in HISTORICAL_PEOPLE and
                    n.casefold() not in PEOPLE and not (personnel and NICK.fullmatch(n) and
                    not NON_LABEL.search(n) and (topic == MOVE or not club_name(n, known))))
                   for n in names):
                return
            rendered[key] = "、".join(names)
        elif key in {"org", "partner", "team", "club"}:
            if not (club_name(value, known) or folded in ORGS or
                    (key in {"team","club"} and folded in HISTORICAL_TEAMS)):
                return
            rendered[key] = value
        elif key == "event":
            if len(value) > 78 or VAGUE_EVENT.fullmatch(value) or not EVENT.search(value) or re.search(r'["“:;?!]|\b(?:as|after|due|despite|but|report)\b',value,re.I):
                return
            rendered[key] = value
        elif key == "tenure":
            rendered[key] = COUNTS.get(folded, value)
        elif key == "unit":
            rendered[key] = {"day":"天","month":"个月","year":"年"}[folded.rstrip("s")]
        elif key == "period":
            rendered[key] = "至 " + value[-4:] + (" 年底" if "end of" in folded else " 年")
        else:
            rendered[key] = {"length": LENGTHS, "post": ROLES, "country": COUNTRIES, "region": REGIONS,
                             "count":COUNTS, "size":{"duo":"两","trio":"三","quartet":"四"}}[key][folded]
    return rendered


def extract(row, known):
    title = html.unescape(row.get("original_title") or "").strip()
    item = EDITORIAL.get(row.get("news_id"))
    if item and item[0] == title:
        _, grouping, zh, en = item
        return [(*grouping, zh, en)]
    if not title:
        return []
    cleaned = title.translate(str.maketrans({"’":"'", "`":"'", "´":"'", "\u2060":None})).strip(" *")
    cleaned = re.sub(r"\s+-\s+Official$", "", cleaned, flags=re.I)
    cleaned = re.sub(r"^(?:Official|Confirmed):\s+", "", cleaned, flags=re.I)
    # A clause before a quotation is a separate reported action. The quotation may be commentary.
    prefix = QUOTE.match(cleaned)
    if prefix:
        cleaned = prefix[1]
    if TENTATIVE.search(cleaned) or row.get("kind") in {"reported_claim","proposal","preview_analysis","live_report"}:
        return []
    facts = []
    for clause in re.split(r"\s*;\s*", cleaned):
        for pattern, grouping, zh in RULES:
            match = pattern.fullmatch(clause)
            if match:
                fields = values(match.groupdict(), known, row, grouping)
                if fields is not None:
                    if "period" in match.groupdict():
                        # The source retains the expiry year. A playable card describes
                        # the renewal without putting a calendar year on its face.
                        fields["period"] = ""
                        display = clause[:match.start("period")].rstrip()
                    else:
                        display = clause
                    facts.append((*grouping, zh.format(**fields), display))
                    break
    if facts:
        return facts
    return legacy_rosters(row, known)


def load_editorial():
    # Every entry is bound to the archived English headline so a corrected source is re-reviewed.
    items = {}
    with Path(__file__).with_suffix(".jsonl").open(encoding="utf-8") as source:
        for line in source:
            row = json.loads(line)
            if row["id"] in items:
                raise ValueError(f"Duplicate personnel headline {row['id']}")
            title = row["title"]
            items[row["id"]] = (title, (row["topic"], row["category"]), row["zh"], row.get("en", title))
    return items


EDITORIAL = load_editorial()

# Reuse the spellings in local reports, including players who predate the current database.
# These only identify a name. A separate explicit action is required to create a card.
CLIP = re.compile(r"Video:\s*([\w.^'’*-]{1,25}) vs\.? ([\w.^'’ \[\]()-]{1,50})", re.I)
SPEAKER = re.compile(r"""^([\w.^'’-]{1,24}):\s*["“]""")
NICK = re.compile(r"[\w.^'’*+-]{1,32}")
HISTORICAL_TEAMS = frozenset(s.casefold() for s in (
    "3sUP|4Kings|ARES|AVANT|Adelaide Crows|AlienTech.Black|Area51|Aspiration|B.O.O.T.|BBL|Besiktas|Born of Fire|"
    "CLG Red|CSGO2x|CSGOLounge|Coastless|Cursive|DETONA|DN-Gaming|Dead Pixels|Dignitas fe|Dynasty|ENCE Academy|"
    "EZSkins.com|Elements|Enervate|Enterprise|Entourage|Epiphany|Espionage|F.C. Copenhagen|FAB|FPX|FYB|Flaming Rainbows|"
    "GGWP.pro|GR|Gale Force|Guardians|HSBG|Hybrid|INDIGO|ITB|JANO|JYP|KPI|Keyd|Kings|LDLC Espoir|LGB fe|LGD|"
    "Linum Tigers|Lucid Dream|M1|ML|Miami Flamingos|Mobility|Mortal Kombat|NASR|NAVI Academy|Nakama|Operation Kino|"
    "Originem|Outbreak|PERA|PRIDE|Paquetá|Phantoms|Pigeons|Pirates|Pompa|PyRoGEN|RES|RES Gaming|RRQ|Renewal|"
    "Rift Gaming|Risky|Rock|Rogue Academy|Runtime|SCARZ Absolute|SEAL|SMASH|SemperFi|ServerForge|SkinRave|SoaR|"
    "Spartak|SteelShock|TENSTAR|Team DEJAVUE|Team SoloMid|Team Spirit|Team5|UNPAID|UYA|VOYVODA|Vexed.UK|Wolves|"
    "XSET|YeaH!|ZAGA Talent|beGenius|ePz|eXtensive!|fm!Ladies|iGamerz|nxl|vTi|webSPELL"
).split("|"))
NON_LABEL = re.compile(r"\b(?:at|to|in|from|for|the|via|as|other|new|next|first|their|several|last|more|additional|spot|place|berth|finals?|semifinals?|playoffs?|match|round|matchup|deficit|players?|women|after|men|instead|following|with|over|off|squad|roster|lineup|coach|manager|major|clash|group|cup|open|season|stands?|members?|alongside|another|against|pros|temporary|announce|reportedly|win|victory|wins|group|list|qualifier|tournament|lan|stream|relegation|online|community|reveals?|unveils?|bench(?:es)?|trial|loan|teamwork|effort)\b", re.I)


def augment_known(rows, known):
    teams = set(known["team"]) | HISTORICAL_TEAMS
    players = set(known["player"]) | PEOPLE | HISTORICAL_PEOPLE
    for row in rows:
        title = html.unescape(row["original_title"]).strip()
        clip = CLIP.fullmatch(title)
        if clip:
            player, team = clip.groups()
            if player.casefold() not in BAD_NAMES and not NON_LABEL.search(player) and player.casefold() not in teams:
                players.add(player.casefold())
            if team.casefold() not in BAD_NAMES and not NON_LABEL.search(team) and team.casefold() not in players:
                teams.add(team.casefold())
        elif row.get("kind") == "interview":
            speaker = SPEAKER.match(title)
            if speaker and speaker[1].casefold() not in BAD_NAMES and speaker[1].casefold() not in teams:
                players.add(speaker[1].casefold())
    return {**known, "team":teams, "player":players}


rules(DEAL,
    (r"{who} (?:goes?|moves?) into free agency", "{who} 成为自由选手"),
    (r"{who} enters? free agency following (?:his |their )?{team} (?:exit|departure)", "{who} 离开 {team} 后成为自由选手"),
    (r"{who} becomes? (?:a )?free agents?", "{who} 成为自由选手"),
    (r"{team} (?:announces?|confirms?) {who} signing", "{team} 宣布签下 {who}"),
    (r"{who} signs? (?:full-time|permanent) contract with {team}", "{who} 与 {team} 签下正式合同"),
    (r"{team} signs? {who} (?:on (?:a )?full-time basis|in (?:a )?permanent deal)", "{team} 正式签下 {who}"),
    (r"{team} (?:signs?|pens?) (?:new |full-time )?contracts? with {who}", "{team} 与 {who} 签约"),
    (r"{who} (?:pens?|signs?) new contract with {team}", "{who} 与 {team} 签订新合同"))
rules(TRIAL,
    (r"{who} finishes? trial, signs? for {team}", "{who} 结束试训并与 {team} 签约"),
    (r"{who} on trial with {team}", "{who} 在 {team} 试训"),
    (r"{team} to (?:trial|try out) {who}", "{team} 将安排 {who} 试训"),
    (r"{team} hands? trial to {who}", "{team} 安排 {who} 试训"),
    (r"{who} handed {team} trial", "{who} 获得 {team} 的试训机会"),
    (r"{who} to join {team} on trial", "{who} 将加入 {team} 试训"),
    (r"{team} trials? {who} as {post}", "{team} 安排 {who} 试任{post}"),
    (r"{who} to trial as {post} for {team}", "{who} 将在 {team} 试任{post}"),
    (r'''{team} adds? {who} on ["']?short-term trial["']?''', "{team} 安排 {who} 短期试训"))
rules(LOAN,
    (r"{team} signs? {who} from {club} on loan", "{team} 从 {club} 租借 {who}"),
    (r"{who} joins? {team} as {post} on loan", "{who} 以租借形式加入 {team} 担任{post}"),
    (r"{team} announces? {who} loan signing", "{team} 宣布租借 {who}"),
    (r"{team} (?:secures?|completes?) permanent {who} signing", "{team} 正式签下 {who}"),
    (r"{who} returns? to {team} bench as {club} loan expires", "{who} 在 {club} 的租期结束，回到 {team} 替补席"))
rules(STAFF,
    (r"{team} (?:brings? in|introduces?|unveils?|installs?|names?|appoints?|hires?) {who} as (?:the |a |an |new )?{post}", "{team} 任命 {who} 担任{post}"),
    (r"{who} takes? over as {team}(?:'s|')? {post}", "{who} 接任 {team} 的{post}"),
    (r"{who} to (?:take over|step in) as {team}(?:'s|')? {post}", "{who} 将接任 {team} 的{post}"),
    (r"{who} stays? on as {team} {post}", "{who} 留任 {team} 的{post}"),
    (r"{who} to stay on as {team} {post}", "{who} 将留任 {team} 的{post}"),
    (r"{who} (?:named|becomes?) (?:new )?{team} {post}", "{who} 成为 {team} 的{post}"),
    (r"{who} steps? down as {post} of {team}", "{who} 卸任 {team} 的{post}"),
    (r"{who} joins? {team}(?:'s|') coaching staff", "{who} 加入 {team} 教练组"),
    (r"{who} to coach {team} at {event}", "{who} 将在 {event} 期间执教 {team}"))
rules(MOVE,
    (r"{who} (?:steps?|stands?) down (?:in|from) {team}", "{who} 退出 {team} 的参赛阵容"),
    (r"{who} (?:leaves?|departs?) {team}(?:'s|') (?:active |starting )?(?:line-?up|roster)", "{who} 退出 {team} 的参赛阵容"),
    (r"{who} (?:signs? for|signs? with|joins?|joins? up with) {team}", "{who} 加盟 {team}"),
    (r"{who} (?:departs?|leaves?) {team}", "{who} 离开 {team}"),
    (r"{who} (?:returns? to|re-?joins?) {team}", "{who} 回归 {team}"),
    (r"{team} (?:signs?|recruits?) {who}", "{team} 签下 {who}"),
    (r"{team} (?:adds?|brings? in|picks? up|acquires?) {who}", "{team} 引进 {who}"),
    (r"{team} (?:releases?|parts? ways with) {who}", "{team} 与 {who} 结束合作"),
    (r"{team} bench(?:es)? {who}", "{team} 将 {who} 调至替补席"),
    (r"{who} (?:benched|moved to (?:the )?bench) (?:by|at|in) {team}", "{who} 在 {team} 转入替补席"),
    (r"{who} moved to {team}(?:'s|') bench", "{team} 将 {who} 调至替补席"),
    (r"{team} (?:completes?|rounds? out|finali[sz]es?) (?:the |new |their |its )?(?:line-?up|roster) with {who}", "{team} 引入 {who} 补齐阵容"),
    (r"{who} (?:completes?|finali[sz]es?|rounds? out) {team} (?:line-?up|roster)", "{who} 为 {team} 补齐阵容"),
    (r"{team} (?:transfer|transfers|sells?) {who} to {club}", "{team} 将 {who} 转会至 {club}"),
    (r"{who} (?:brought|moved) (?:back )?to {team}(?:'s|')? (?:active|starting) (?:line-?up|roster|five)", "{who} 回到 {team} 的参赛阵容"),
    (r"{team} signs? {who} as sixth (?:man|player)", "{team} 签下 {who} 担任阵容第六人"),
    (r"{team} signs? {who} ahead of {event}", "{team} 在 {event} 之前签下 {who}"),
    (r"{who} (?:returns?|comes back) to (?:action|competition) with {team}", "{who} 重返赛场并加入 {team}"),
    (r"{who} moved to transfer list by {team}", "{team} 将 {who} 挂牌转会"))
rules(ORG,
    (r"{team} (?:announce[s]?|confirms?|reveal[s]?|unveil[s]?|present[s]?) (?:a |its |their )?(?:new |full )?(?:CS:GO |CS2 |Counter-Strike )?(?:line-?up|roster|squad|team)", "{team} 公布参赛阵容"),
    (r"{team} (?:announces?|confirms?|reveals?|unveils?|presents?) (?:its |their |a )?(?:new )?(?:female|women's) (?:line-?up|roster|team)", "{team} 公布女子阵容"),
    (r"{team} (?:release[s]?|drop[s]?|lose[s]?|parts? ways with) (?:the |their |its )?(?:CS:GO |CS2 |Counter-Strike )?(?:roster|line-?up|team|squad)", "{team} 与原有阵容结束合作"),
    (r"{team} to release (?:the |its |their )?(?:roster|team|squad)", "{team} 将与原有阵容结束合作"),
    (r"{team} (?:ceases? operations|shuts? down)", "{team} 停止运营"),
    (r"{team} to cease operations", "{team} 将停止运营"),
    (r"{team} (?:disbands?|roster disbands?)", "{team} 阵容解散"),
    (r"{team}(?:'s|')? (?:players|roster) (?:leave|leaves) (?:the |their )?(?:organisation|organization|org)", "{team} 队员离开原俱乐部"),
    (r"{team} (?:acquires?|signs?|picks? up) (?:the |full |former )?{club} (?:roster|lineup|line-up)", "{team} 引入 {club} 阵容"),
    (r"{team} (?:transfers?|sells?) (?:its |their |the )?roster to {club}", "{team} 将阵容转至 {club}"),
    (r"{team} places? (?:its |their |the )?roster on (?:the )?transfer list", "{team} 将整套阵容挂牌转会"),
    (r"{team} (?:unveils?|announces?|reveals?) (?:new )?(?:line-?up|roster|team) (?:built around|including|featuring|around|with) {who}", "{team} 公布阵容，成员包括 {who}"),
    (r"{team} (?:unveils?|announces?|reveals?) (?:new )?(?:line-?up|roster|team) (?:led|spearheaded) by {who}", "{team} 公布由 {who} 领衔的阵容"),
    (r"{team} (?:unveils?|announces?|reveals?) (?:new )?academy (?:team|line-?up|roster) (?:led by|featuring) {who}", "{team} 公布青训阵容，成员包括 {who}"),
    (r"{team} (?:announce[s]?|confirms?|reveal[s]?|unveil[s]?|present[s]?) (?:a |its |their )?(?:new )?international (?:line-?up|roster|team)", "{team} 公布国际阵容"))

RETIRE = ("退役与复出", "retirement")
SUB = ("临时参赛与替补", "transfer")


# Read a grammatical relation only from a complete clause. Each historical actor below
# was checked in the archive to avoid treating an event slot, a company or a map as a player.
HISTORICAL_TEAMS |= frozenset(s.casefold() for s in (
    "pnda|Vox Eminor|Adelaide Crows|TFE|TEAM4NOT|Team xXx|zuom|Divine|TeG|Eq|WinFakt|place2play.ru|Western Wolves|hiGhrollers|"
    "Team X|PGS|Ildal Lions|NextGaming|Team DEJAVUE|aLegends|Kepardit|Netcode|Rasta Gaming|Gamer University|redzone|"
    "MOV3MBER|overrated individuals|Crystal-Serv|Afterall|USSR|Five Crowns|Blank|London Lynx|Rampage|Queens of Norway|Netcode Illuminati|"
    "Infected|Dobry Gaming|Ultimate Gaming|Games Academy|The Lone Rangers|Publiclir|madjicK|Expert Gaming|Team Caseking|"
    "No Problem!|XENEX|The Flying V|Recursive|UBINITED|E-frag|Evolution|k1ck.hu|GMX|Animal Squad|wSystem|Skyred|24/7 Esports|"
    "Platinium|WRTP|Prep.|g3x|Team Kaliber|Dobry&Gaming|CAZ|INTZ|RoomOnFire|GT|ML|B.O.O.T|dream[S]cape|"
    "Bee's Money Crew|En av de lette|Gatekeepers|Pnda|MeMyself&I|GX|Team Russia|ICON|FONTAN|RONIN|"
    "The Onliners|Tengri|Websterz|BOCA Boston|HYENAS|Akimbo|Moneyball|GamingMalta|Gentlefolk|TNL|M8s|KOLESIE|Nordic Partners Gaming|"
    "oFF Balance|Eternity Gaming|K27|AlienTech|LeiSuRe|Espada|Gfinity|M1|Bpro|Hazard|OOF|Grayhound|ITY|ROG|MAD Lions|"
    "NewStyle|Espionage|DkH|Moscow Five|Not Noobs|n!faculty|DHW|CPH Wolves|absolute Legends|ATTAX|NextGaming|"
    "Looking4Org|Gale Force|JANO|Legends|iBP|Tempest|Forcebuy|Akimbo|Giants|ex-3DMAX|UnWanted|Holy Warriors|HSG fe"
).split("|"))

for label, role in (("rifling IGL","步枪手兼指挥"), ("rifler","步枪手"), ("primary AWPer","主狙"), ("AWPer","狙击手"),
                    ("backup","替补"), ("a streamer","主播"), ("brand ambassador","品牌大使"), ("esports director","电竞总监"),
                    ("assistant coach","助理教练"), ("academy coach","青训教练"), ("head of talent development","人才发展负责人")):
    rules(STAFF, (r"{who} (?:joins?|signs? for|returns? to) {team} as " + label, "{who} 加入 {team} 担任" + role))
rules(MOVE,
    (r"{who} (?:returns? in|makes? (?:his |a )?return in|returns? to (?:activity|action) (?:in|on|for)) {team}", "{who} 复出，效力于 {team}"),
    (r"{who} returns? in (?:new )?{team} (?:line-?up|roster|team|squad)", "{who} 复出，加入 {team} 的新阵容"),
    (r"{who} (?:signs? to|links? up with) {team}", "{who} 加入 {team}"),
    (r"{who} (?:joins?|moves? to) (?:new )?{team} (?:line-?up|roster|squad|team)", "{who} 加入 {team} 阵容"),
    (r"{who} joins? {team}(?:'s|') ESEA roster", "{who} 加入 {team} 的 ESEA 参赛阵容"),
    (r"{who} signed by {team}", "{team} 签下 {who}"),
    (r"{team} (?:officially )?(?:signs?|adds?|acquires?) {who} (?:in place of|to replace|for) {other}", "{team} 引入 {who} 接替 {other}"),
    (r"{team} (?:swap[s]?|changes?) {other} for {who}", "{team} 以 {who} 接替 {other}"),
    (r"{team} swaps? {other} with {who}", "{team} 交换 {other} 和 {who} 的位置"),
    (r"{team} (?:announce[s]?|confirm[s]?) (?:the )?departure of {who}", "{team} 确认 {who} 离队"),
    (r"{team} (?:announce[s]?|confirm[s]?) {who} (?:departure|exit)", "{team} 确认 {who} 离队"),
    (r"{who} officially out of {team}", "{who} 正式离开 {team}"),
    (r"{who} leaves? {team} (?:active|starting) (?:roster|line-?up)", "{who} 退出 {team} 的参赛阵容"),
    (r"{who} (?:steps?|stands?) down from {team} (?:active|starting) (?:roster|line-?up)", "{who} 退出 {team} 的参赛阵容"),
    (r"{who} (?:leaves?|exits?) {team} after (?P<count>two|three|four|five|six|seven|eight|nine|ten|10) years", "{who} 效力{count}年后离开 {team}"),
    (r"{team} parts? ways with {who} after (?P<count>two|three|four|five|six|seven|eight|nine|ten|10) years", "{team} 与效力{count}年的 {who} 分道扬镳"),
    (r"{who} (?:mutually )?parts? ways with {team}", "{who} 与 {team} 分道扬镳"),
    (r"{who} (?:departs?|leaves?) {team} (?:amid|despite) .*?rumours?", "{who} 离开 {team}"),
    (r"{who} to replace {other} (?:in|on) {team}(?:'s|')? (?:active )?(?:line-?up|roster|squad)", "{who} 将在 {team} 阵中接替 {other}"),
    (r"{who} (?:bench(?:es)? himself|steps back) from {team}", "{who} 主动退出 {team} 的参赛阵容"),
    (r"{who} moves? to {team}(?:'s|') bench", "{who} 调至 {team} 替补席"),
    (r"{team} bench(?:es)? and transfer[ -]list(?:s)? {who}", "{team} 将 {who} 移至替补席并挂牌转会"),
    (r"{team} bench(?:es)? {who} for {other}", "{team} 将 {who} 移至替补席，由 {other} 接替"),
    (r"{team} (?:bring[s]? in|pick[s]? up|recruit[s]?|sign[s]?) (?P<count>two|three|four|five)", "{team} 引进{count}名成员"),
    (r"{team} bench(?:es)? (?P<count>two|three|four|five) players", "{team} 将{count}名队员调至替补席"),
    (r"{team} bench(?:es)? (?P<size>duo|trio|quartet)", "{team} 将{size}名队员调至替补席"),
    (r"{team} (?:to )?(?:part|parts) ways with {who}", "{team} 宣布与 {who} 分道扬镳"))
rules(ORG,
    (r"{team} (?:still committed|commits?) to CS 1\.6", "{team} 确认继续参加 CS 1.6 比赛"),
    (r"{team} (?:make[s]? (?:the )?(?:switch to CS:GO|CS:GO switch)|switch(?:es|ing)? to CS:GO|move[s]? to CS:GO)", "{team} 转战 CS:GO"),
    (r"{team} (?:switch to|make switch to|move to) CS:GO", "{team} 转战 CS:GO"),
    (r"{team} to (?:try out|switch to) CS:GO", "{team} 表示将尝试 CS:GO"),
    (r"{team} (?:loses?|releases?|lets? go of|drops?) (?:its |their |the )?(?:CS|CS:GO|CS2) (?:team|teams|rosters?|squad)", "{team} 与原 CS 阵容结束合作"),
    (r"{team} and (?:the |its )?(?:team|squad|roster) part ways", "{team} 与原阵容结束合作"),
    (r"{team} (?:lineup|squad|roster) part(?:s)? ways with (?:the |its |their )?(?:organization|organisation)", "{team} 阵容离开原俱乐部"),
    (r"{team} and {who} to part ways", "{team} 将与 {who} 分道扬镳"),
    (r"{team} (?:signs?|acquires?|picks? up|recruits?) (?:a |the |new )?(?:new )?(?:CS:GO |CS2 |CS )?(?:team|squad|roster)", "{team} 签下一套 CS 阵容"),
    (r"{team} (?:to (?:sign|acquire|pick up)) (?:a |new )?(?:CS:GO |CS2 )?(?:team|squad|roster)", "{team} 公布将签下 CS 阵容的计划"),
    (r"{team} (?:reveals?|announces?|unveils?|presents?) (?:a |new )?(?P<region>international|Indian|Danish|Swedish|Portuguese|Brazilian|Bulgarian|German|Finnish|American|Norwegian|Polish|Chinese|European|Balkan|UK|Hungarian) (?:CS:GO |CS2 )?(?:roster|line-?up|team)", "{team} 公布{region}阵容"),
    (r"{team} (?:signs?|acquires?|recruits?|picks? up) (?:a |new )?(?P<region>international|Spanish|Danish|Swedish|Portuguese|Brazilian|Bulgarian|German|Finnish|American|Norwegian|Polish|Chinese|European|Balkan|UK|Hungarian) (?:CS:GO |CS2 )?(?:line-?up|team|roster|squad)", "{team} 签下{region}阵容"),
    (r"{team} (?:signs?|acquires?|recruits?|picks? up) (?:the |former )?{club} (?:roster|line-?up|squad|team)", "{team} 引进 {club} 阵容"),
    (r"{team} (?:signs?|acquires?|recruits?|picks? up) (?:the |former )?{club} (?P<size>duo|trio|quartet)", "{team} 引进 {club} 的{size}人组"),
    (r"{team} (?:signs?|acquires?) (?:new )?(?:line-?up|roster|squad|team) (?:led by|with|featuring) {who}", "{team} 签下包括 {who} 在内的阵容"),
    (r"{team} (?:signs?|recruits?|acquires?) (?P<region>American|Swedish|Portuguese|Brazilian|German|Danish|Bulgarian|Balkan|Polish|Chinese|European) (?P<size>duo|trio|quartet)", "{team} 引进{region}{size}人组"),
    (r"{team} (?:signs?|recruits?|acquires?) (?P<size>duo|trio|quartet)", "{team} 引进{size}名成员"),
    (r"{team} (?:announces?|unveils?|reveals?) (?:new )?(?:academy|secondary) (?:roster|team|line-?up)", "{team} 公布梯队阵容"),
    (r"{team} (?:return|returns) to (?:CS|CS:GO|CS2|Counter-Strike) with {club} (?:line-?up|squad|roster)", "{team} 携 {club} 阵容重返 CS 赛场"),
    (r"{team} return[s]? to (?:CS|CS:GO|CS2|Counter-Strike) with (?P<region>European|Danish|Brazilian|Bulgarian|French|Swedish|international) (?:line-?up|team|roster)", "{team} 携{region}阵容重返 CS 赛场"),
    (r"{team} (?:unveils?|announces?|reveals?|signs?) (?:new )?(?P<region>Russian|Danish|Swedish|Portuguese|Brazilian|Bulgarian|German|Finnish|American|Norwegian|Polish|Chinese|European|Balkan|UK|Hungarian|international) (?:lineup|team|roster) (?:led by|with|featuring|under) {who}", "{team} 公布包括 {who} 在内的{region}阵容"),
    (r"{team} (?:completes?|finali[sz]es?) (?:roster|line-?up) with (?:new )?(?P<size>duo|trio|quartet)", "{team} 引入{size}人补齐阵容"))
rules(STAFF,
    (r"{who} takes? over as new {team} {post}", "{who} 接任 {team} 的{post}"),
    (r"{who} becomes? {team}(?:'s|') new {post}", "{who} 成为 {team} 的新{post}"),
    (r"{who} removed as {team} {post}", "{who} 被免去 {team} 的{post}职务"),
    (r"{who} to step down as {team} {post}", "{who} 将卸任 {team} 的{post}"),
    (r"{who} (?:leaves?|steps? down from) {team} to focus on studies", "{who} 为专注于学业离开 {team}"),
    (r"{team} (?:seeks?|look for) (?:a |new )?{post}", "{team} 公开招募{post}"),
    (r"{who} joins? {team} coaching staff", "{who} 加入 {team} 教练组"))
rules(SUB,
    (r"{who} (?:to stand[ -]in|stands? in|to fill in|steps? in|to step in) for {team} (?:at|in|during) {event}", "{who} 在 {event} 的临时替补安排中为 {team} 出战"),
    (r"{who} to (?:play for|attend) {team} at {event}", "{who} 将在 {event} 代表 {team} 出战"),
    (r"{who} (?:to stand[ -]in|stands? in|to fill in|steps? in|to step in) for {other} (?:at|during|in) {event}", "{who} 在 {event} 的临时替补安排中接替 {other}"),
    (r"{team} (?:add|adds|names?|confirm[s]?) {who} as (?:a )?stand[ -]in", "{team} 公布临时替补 {who}"),
    (r"{who} joins? {team} for {event}", "{who} 加入 {team} 出战 {event}"))
rules(DEAL,
    (r"{who} becomes? (?:a )?free agent after split with {team}", "{who} 与 {team} 分道扬镳后成为自由选手"),
    (r"{team} (?:reach(?:es)? (?:an )?agreement|agree[s]? (?:a )?deal) to sign {who}", "{team} 就签下 {who} 达成协议"),
    (r"{who} signs? (?:a )?new deal with {team}", "{who} 与 {team} 签下新合同"),
    (r"{team} sign[s]? {who} on (?:a )?short-term deal", "{team} 与 {who} 签订短期合同"),
    (r"{who} returns? to {team} on (?:a )?short-term deal", "{who} 与 {team} 签订短期合同并回归"),
    (r"{team} signs? {who} on (?:a )?permanent basis", "{team} 正式签下 {who}"),
    (r"{who} goes? into free agency", "{who} 成为自由选手"))
REGIONS = {"indian":"印度","chinese":"中国","brazilian":"巴西","portuguese":"葡萄牙","danish":"丹麦","swedish":"瑞典","german":"德国","american":"美国","bulgarian":"保加利亚",
           "european":"欧洲","balkan":"巴尔干","polish":"波兰","uk":"英国","hungarian":"匈牙利","spanish":"西班牙","finnish":"芬兰","norwegian":"挪威","russian":"俄罗斯","international":"国际","french":"法国"}
COUNTS = dict(zip("one two three four five six seven eight nine ten 10".split(),"一 二 三 四 五 六 七 八 九 十 十".split()))

rules(MOVE,
    (r"{who} (?:released|dropped) (?:from|by) {team}", "{team} 与 {who} 结束合作"),
    (r"{who} (?:announce[s]?|confirm[s]?) {team} departure", "{who} 确认离开 {team}"),
    (r"{who} (?:departs?|exits?) {team}(?:'s|')? (?:active |starting )?(?:line-?up|roster)", "{who} 退出 {team} 的参赛阵容"),
    (r"{who} departs? {team} by mutual agreement", "{who} 与 {team} 协商一致后离队"),
    (r"{who} moves? off {team}(?:'s|')? active roster", "{who} 退出 {team} 的参赛阵容"),
    (r"{who} (?:steps back|moves back) from {team}(?:'s|') active (?:line-?up|roster) temporarily", "{who} 暂时退出 {team} 的参赛阵容"),
    (r"{team} (?:finali[sz]e[s]?|complete[s]?|overhaul[s]?|revamp[s]?) (?:new )?(?:roster|line-?up) with {who}", "{team} 引入 {who}，调整阵容"),
    (r"{who} completes? move to {team}", "{who} 完成转会，加盟 {team}"),
    (r"{who} departs? {team} after (?P<tenure>\d+|two|three|four|five|six|seven|eight|nine|ten) (?P<unit>years?|months?|days?)", "{who} 在 {team} 效力{tenure}{unit}后离队"),
    (r"{team} adds? {who} to (?:the |its |their )?(?:active |starting )?(?:lineup|roster)", "{team} 将 {who} 纳入参赛阵容"),
    (r"{team} adds? {who} to (?:its |the )?academy roster", "{team} 将 {who} 纳入青训阵容"),
    (r"{team} moves? {who} to (?:the |its |their )?(?:active|starting) lineup", "{team} 将 {who} 调入参赛阵容"),
    (r"{team} moves? {who} to (?:the |its |their )?inactive roster", "{team} 将 {who} 调入非活跃阵容"),
    (r"{team} releases? (?:remaining|former) roster", "{team} 与原阵容成员结束合作"),
    (r"{team} releases? (?:its |the )?academy (?:team|roster)", "{team} 与青训阵容结束合作"),
    (r"{team} (?:releases?|parts? ways with) (?P<size>duo|trio|quartet)", "{team} 与{size}名成员结束合作"),
    (r"{team} confirms? {who} as (?:new )?fifth player", "{team} 确认 {who} 担任阵容第五人"))
rules(ORG,
    (r"{team} (?:announces?|unveils?|reveals?|formalizes?|formali[sz]es?|officiali[sz]es?|finali[sz]es?|confirms?|completes?|rounds? out|revamps?) (?:a |the |its |new |final |revamped |CS:GO |full-time |full )*(?:line-?up|roster)", "{team} 公布参赛阵容"),
    (r"{team} (?:revamps?|overhauls?|completes?|finali[sz]es?) (?:line-?up|roster) with (?:four new players|four additions)", "{team} 引入四名队员，重组阵容"),
    (r"{team} (?:reveals?|unveils?|announces?|confirms?) (?:new |revamped )?(?:roster|line-?up) featuring {who}", "{team} 公布包括 {who} 在内的阵容"),
    (r"{team} (?:announces?|confirms?) new roster featuring {club} (?:quartet|core)", "{team} 公布以 {club} 班底为成员的新阵容"),
    (r"{team} (?:confirms?|announces?|formalizes?|finali[sz]es?) (?:new |the )?(?:roster|line-?up) with {who}", "{team} 公布包括 {who} 在内的阵容"),
    (r"{team} expands? roster with {who}", "{team} 引入 {who} 扩充阵容"),
    (r"{team} enters? (?:CS|Counter-Strike) with {club} (?:line-?up|roster)", "{team} 携 {club} 阵容进入 CS 赛场"),
    (r"{team} (?:roster|line-?up) (?:unveiled|confirmed)", "{team} 公布参赛阵容"))
rules(STAFF,
    (r"{who} (?:to transition|transitions?|announces? (?:switch|transition)) to coaching", "{who} 宣布转任教练"),
    (r"{who} (?:open to|eyes?) coaching (?:return|offers|opportunities)", "{who} 表示愿意考虑执教机会"),
    (r"{who} (?:to remain|remains?) {team} {post}", "{who} 将留任 {team} 的{post}"),
    (r"{who} returns? as {post} of {team}", "{who} 回归担任 {team} 的{post}"),
    (r"{who} (?:named|appointed) {team}(?:'s|') {post}", "{who} 获任 {team} 的{post}"),
    (r"{team} (?:begin[s]? search|on the lookout) for (?:a |new )?{post}", "{team} 开始招募{post}"),
    (r"{team} (?:to reinstate|reinstates?) {who} as {post}", "{team} 宣布恢复 {who} 的{post}职务"),
    (r"{who} returns? to {team} coaching staff", "{who} 回到 {team} 教练组"),
    (r"{who} takes? over as {post} of {team}", "{who} 接任 {team} 的{post}"),
    (r"{team} releases? {post} {who}", "{team} 与{post} {who} 结束合作"),
    (r"{team} brings? {who} into coaching staff", "{team} 将 {who} 纳入教练组"))


rules(ORG,
    (r"{team} (?:change[s]?|swap[s]?) (?P<count>one|two|three|four|five)", "{team} 更换{count}名成员"),
    (r"{team} to change (?P<count>one|two|three|four|five)", "{team} 将更换{count}名成员"),
    (r"{team} call[s]? it quits", "{team} 宣布解散"),
    (r"{team} (?:seek[s]?|search(?:es)? for|look[s]? for) (?:a |new )?organi[sz]ation", "{team} 公开寻找俱乐部"),
    (r"{team} (?:present[s]?|announce[s]?|with) (?:a |its )?new team", "{team} 公布新队伍"),
    (r"{team} rebrands? as {club}", "{team} 更名为 {club}"),
    (r"{who} (?:form[s]?|assemble[s]?|create[s]?) (?:a )?new team", "{who} 组建新队伍"),
    (r"{who} (?:form[s]?|assemble[s]?) {team}", "{who} 组建 {team}"),
    (r"{team} roster seeks? (?:a )?new organi[sz]ation", "{team} 阵容公开寻找新俱乐部"))
rules(MOVE,
    (r"{team} (?:cut[s]? ties|part[s]?) with {who}", "{team} 与 {who} 结束合作"),
    (r"{who} (?:cut from|quits?) {team}", "{who} 离开 {team}"),
    (r"{who} (?:placed|put) (?:on|onto) {team} transfer list", "{team} 将 {who} 挂牌转会"),
    (r"{who} (?:put up for|made available for) transfer (?:in|by) {team}", "{team} 将 {who} 挂牌转会"),
    (r"{who} (?:seeks?|looks? for|on the lookout for) (?:a )?new team", "{who} 公开寻找新队伍"),
    (r"{who} (?:sidelined|benched) (?:in|by|at) {team}", "{team} 将 {who} 移出参赛阵容"))
rules(STAFF,
    (r"{who} (?:becomes?|takes? over as) {team} captain", "{who} 接任 {team} 队长"),
    (r"{who} to captain {team}", "{who} 将担任 {team} 队长"))
rules(SUB,
    (r"{who} (?:steps? in|stands? in) for {other} (?:in|at) {event}", "{who} 在 {event} 临时替补 {other}"),
    (r"{who} (?:steps? in|stands? in) for {team}", "{who} 为 {team} 临时出战"),
    (r"{who} to step in for {team}", "{who} 将为 {team} 临时出战"))


rules(DEAL,
    (r"{who} open to (?:new )?offers", "{who} 公开表示愿意听取邀约"),
    (r"{team} open to offers for {who}", "{team} 公开表示愿意听取对 {who} 的报价"),
    (r"{team} open to offers for (?:its |their )?players", "{team} 公开征集队员的转会报价"),
    (r"{team} open to offers for (?:its |their )?team", "{team} 公开征集对整队的报价"),
    (r"{who} allowed to explore options outside of {team}", "{who} 获准考察 {team} 之外的机会"),
    (r"{team} allows? {who} to explore options", "{team} 允许 {who} 考察其他机会"),
    (r"{who} allowed to explore options", "{who} 获准考察其他机会"))
