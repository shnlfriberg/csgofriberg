"""Tournament announcements, invitations, venues and purse notices in the local news archive."""
import html
import json
from pathlib import Path
import re

from timeline_fact_competitions import STAGE_WORDS, SERIES

from timeline_fact_announcements import PLACES
from timeline_fact_competitions import event_zh, teams

SCHEDULE = "赛程分组与对阵"
ORG = "赛事组织"
INVITE = "邀请与参赛"
PURSE = "赛事奖金"
FIELD = {
    "groups":"分组", "groups and schedule":"分组和赛程", "groups and opening matchups":"分组和首轮对阵",
    "format and schedule":"赛制和赛程", "schedule and format":"赛程和赛制", "format":"赛制",
    "bracket":"对阵表", "brackets":"对阵表", "bracket and schedule":"对阵表和赛程", "team list":"参赛名单",
    "team lists":"参赛名单", "invites":"邀请名单", "invitations":"邀请名单", "invitees":"受邀名单",
    "invited teams":"受邀队伍", "invites and format":"邀请名单和赛制", "teams":"参赛队伍",
    "participants":"参赛名单", "participant list":"参赛名单", "teams and groups":"参赛名单和分组",
    "seeding":"种子顺位", "seedings":"种子顺位", "seeds":"种子顺位", "seeding pots":"分档",
    "schedule":"赛程", "schedules":"赛程", "dates":"举办日期", "calendar":"赛历", "tournament calendar":"赛事日历",
    "opening matches":"首轮对阵", "opening matchups":"首轮对阵", "opening match-ups":"首轮对阵",
    "first matches":"首轮对阵", "first match-ups":"首轮对阵", "first matchups":"首轮对阵",
    "matchups":"对阵", "match-ups":"对阵", "fixtures":"对阵", "matchups and schedule":"对阵和赛程",
    "venue":"比赛场馆", "venues":"比赛场馆", "location":"比赛地点", "locations":"比赛地点",
    "prize distribution":"奖金分配", "prize breakdown":"奖金分配", "prize pool":"奖金池",
    "talent lineup":"转播团队", "broadcast talent":"转播团队", "on-air team":"转播团队",
    "map pool":"比赛图池", "group draw":"分组抽签结果",
}
ORDER = sorted(FIELD,key=len,reverse=True)
F = "(?:"+"|".join(map(re.escape,ORDER))+")"
V = r"announced|unveiled|released|confirmed|finali[sz]ed|revealed|published|updated|adjusted|drawn|set|decided|out|determined|complete|completed|locked in"
PUBLISH = r"announce[s]?|reveal[s]?|unveil[s]?|release[s]?|publish(?:es)?|confirm[s]?|finali[sz]e[s]?|set[s]?|adjust[s]?|update[s]?"
COUNT = {"a":"一","an":"一","the first":"首","first":"首","second":"第二","last":"最后一","final":"最后一",
         "one":"一","two":"两","three":"三","four":"四","five":"五","six":"六","seven":"七","eight":"八",
         "nine":"九","ten":"十","eleven":"十一","twelve":"十二","sixteen":"十六","all":"全部"}
MONEY = r"(?:~|approximately |about |over |at least |up to |more than )?(?:US)?[$€£](?:\s*[\d]+(?:[.,]\d+)*(?:\s?(?:[mk]|million|thousand))?\+?)"
MARKER = re.compile(r"\b(?:IEM|ESL|ESWC|DreamHack|DH\w*|Pro League|EPL|ESL One|Copenhagen Games|CPH Games|Katowice|Cologne|StarSeries|SLTV|StarLadder|Mad Catz|FACE\s?IT|ESEA|ECS|PGL|BLAST|Techlabs|Fragbite|WESG|WCG|ELEAGUE|EWC|MRQ|RMR|Major|Minor|cup|league|challenge[r]?|invitational|Championships?|masters?|finals?|open|qualifier[s]?|qualification|showdown|season|summit|qual\.?|LAN|event|tourney|circuit|Games|series|champions|DreamHack|ESEC|EPS|DHS|DHW|CCT|EPICENTER|Roobet|FBM|CEVO|CAC|CPL|CPH|ACON|WCS|Pro Tour|EPL|HLC|Bounty|DraculaN|GET|ZOTAC|Worten|ESV|GameGune|Gamers8|MLG|CPL|Gfinity|FireCore|EMS|FiReLEAGUE)\b",re.I)
BANNED = re.compile(r"\b(?:fantasy|giveaway|ticket giveaway|rumou?rs?|could|reportedly|supposed|assuming|if|says|said|interview|despite|victory|victories|predictions?|collapse|betting|thinks?|according|fail(?:s|ed)?|coach|AWPer|rifler|update adds|ranking update|recruit|signs?|shooting|buyouts?|skins?|donation)\b|[“”\"?]",re.I)
EXTRA_EVENT = {"fb masters","guangzhou","4gamers","prague","valencia","cph games","krakow","assembly winter","assembly summer","rgn","northcon","kiev","malta","beijing","sl i-league","cyberarena","china top","qpad","winout","epic.lan","copenhagen games","nordic masters","ccs","ga 2015","ie sf","iesf","ios pantamera","htc 2v2","malmö","clutch con","radeon offensive","cs_summit2","fpg 3","cbe 2018","cbe 2017","gg:origin","gg:bet origin","asl","enkele","rgn intercontinental ii"}
ORG_NAMES = {s.casefold() for s in
    ("ESL|BLAST|PGL|Valve|FACEIT|DreamHack|ESEA|StarLadder|Starladder|ImbaTV|SoStronk|Fragbite|MESA|ESL India|IEM|Adroits|OGamingTV|CSPPA|ESWC|Winstrike|Relog|Relog Media|GamingMalta|Elisa|ESL and DreamHack|ECS|ELEAGUE|MLG|HLTV.org|MPKBK|Thunderpick|FISSURE|FISSURE Playground|WePlay|BetBoom|YaLLa|Pinnacle|ESL UK|Millenium|King of Nordic|Techlabs|Good Game League|Dust2.us|DreamHack Masters|CCT|Perfect World|CS Asia Championships|EPL|Orbit|DreamHack Open|Gfinity|Asian Development League|V4 Future Sports Festival|Esports World Cup|BC Game|Esports Balkan League|Finnish Esports League|BLAST Premier|DreamHack, ESL|ESL, DreamHack|StarLadder & Imbatv|A1 Adria League").split("|")}
PLACES = {**PLACES, **{k.casefold():v for k,v in {
    "Malmö":"马尔默","Malmo":"马尔默","Krefeld":"克雷费尔德","Voronezh":"沃罗涅日","Arlington":"阿灵顿","São Paulo":"圣保罗",
    "Sao Paulo":"圣保罗","Hong Kong":"香港","Cyprus":"塞浦路斯","Odense":"欧登塞","Europe":"欧洲","North America":"北美",
    "Ulaanbaatar":"乌兰巴托","Mongolia":"蒙古","Lodz":"罗兹","Łódź":"罗兹","Belgrade":"贝尔格莱德","Texas":"得克萨斯州",
    "SuZhou":"苏州","USA":"美国","Brazil":"巴西","China":"中国","Asia":"亚洲","Royal Arena":"皇家体育馆","Espoo":"埃斯波",
    "Singapore":"新加坡","Rotterdam":"鹿特丹","New York":"纽约","Moscow":"莫斯科","Serbia":"塞尔维亚","Argentina":"阿根廷",
    "Melbourne":"墨尔本","Columbus":"哥伦布","the UK":"英国","UK":"英国","Romania":"罗马尼亚","the US":"美国",
    "Stockholm":"斯德哥尔摩","Finland":"芬兰","Sweden":"瑞典","Africa":"非洲","Dubai":"迪拜","Kyiv":"基辅","Kiev":"基辅",
    "Lisbon":"里斯本","Buenos Aires":"布宜诺斯艾利斯","Barcelona":"巴塞罗那","Prague":"布拉格","Pune":"浦那","Switzerland":"瑞士",
    "Gamers8":"Gamers8","Las Vegas":"拉斯维加斯","Bangkok":"曼谷","Yerevan":"埃里温","Dhaka":"达卡","Krakow":"克拉科夫",
    "Kraków":"克拉科夫","Minsk":"明斯克","Taipei":"台北","Abu Dhabi":"阿布扎比","Los Angeles":"洛杉矶"}.items()}}
N = re.compile(r"[A-Z0-9][A-Za-z0-9.'’\s()#\-ëåöéóã]+",re.I)
DATES = re.compile(r"(?:\b(?:19|20)\d{2}\b|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d+(?:st|nd|rd|th)?)",re.I)


ALLOWED_WORDS=set(STAGE_WORDS) | set("lan regional regionals week weekend weekdays cup cups event events season seasons league league's tour tourney circuit championship championships invitationals masters master pro world games gaming fb hltv cs_summit summit road to online offline on at fall autumn winter spring summer open main minor major finals final grand semi semifinals semi-finals playoff playoffs play-in play-ins first second third fourth fifth groups group stage swiss match match-ups matchup matches showdown qualifiers qualifier qual quals cl closed european europe americas american asia asian oceania north south southeast southeast-asia middle east western eastern berlin challengers challenger regional global regular international invitational counter-strike lower upper bracket playoffs play-offs intel extreme i-league partners last chance legend legends premier series talent female women's mens men's mixed college collegiate invite invitee opening decider lcq balkan epl swedish spanish nordic tournament tournaments qualifier's division women's rmr bootcamp by the of in and regional's".split())


def tournament(name):
    text=name.strip(" *.")
    if (not 2<=len(text)<=95 or BANNED.search(text) or re.search(r'(?i)\b(?:to play|to face|claim|with a|to beat|keep|after|through|progress|beating|to host|to run|to hold|beat|set to|to attend|announc\w*|reveal\w*|win|no longer|qualif(?:y|ied)|upset|joined|secure[sd]?|video|closed doors|advances? to|survive|[0-3]-[0-3]|and|except|only|this|finalized)\b|[,;!?"]',text)):
        return None
    # Only proper names and tournament-stage vocabulary can appear in the event slot.
    # For example a match headline ending in "at BLAST Fall Groups" is not a group draw.
    tokens=re.findall(r"[\w.'’-]+",text)
    if any(t.casefold() in {"guess","review","reaction","predict","how","who","all","sees","outclass","roll",
                            "unveil","unveils","launch","launches","announce","announces","official",
                            "reveals","invited","returns","set","dreamteam","allocation","format","roster","casters",
                            "details","field","hire","finance","warning","after","follows","stream","pledges"}
           or (t.islower() and not any(c.isdigit() for c in t) and t.casefold().strip(".") not in ALLOWED_WORDS)
           for t in tokens):
        return None
    if text.casefold() in EXTRA_EVENT or MARKER.search(text) or SERIES.search(text):
        if re.fullmatch(r"(?i)(?:(?:the|a|next|first|another|last|regional|european|asian|summer|winter|fall|spring|autumn|open|closed|new|international|second|third|of|grand|qualifying|main|LAN)\s+)*(?:event|LAN|tourney|tournament|Major|Minor|Cup|Masters|qualifier|calendar|finals?|opener|season|stage|league)",text):
            return None
        return event_zh(text)
    return None


def money(raw):
    raw = raw.strip()
    for en,zh in [("at least ","至少 "),("more than ","超过 "),("over ","超过 "),("up to ","最高 "),("approximately ","约 "),("about ","约 "),("~","约 ")]:
        if raw.lower().startswith(en):
            return zh + raw[len(en):].strip()
    return raw


def participant(value, known):
    named=teams(value,known)
    if named:
        return named
    if value.casefold() in known["player"]:
        return value
    return None


def schedule_field(raw):
    return "、".join(FIELD[s.casefold()] for s in re.split(r"\s*(?:, and |, | and | & )\s*",raw,flags=re.I)) if raw.lower() not in FIELD else FIELD[raw.lower()]


FSEQ = F + r"(?:(?:, and |, | and | & )" + F + r"){0,2}"
SCHEDULE_PATTERNS = [
    (rf"(?P<evt>.+?) (?P<field>{FSEQ}) (?P<verb>{V})",False),
    (rf"(?P<field>{FSEQ}) (?:for|of|at) (?P<evt>.+?) (?P<verb>{V})",False),
    (rf"(?P<field>{FSEQ}) (?P<verb>{V}) for (?P<evt>.+)",False),
    (rf"(?P<org>.+?) (?P<verb>{PUBLISH}) (?:the )?(?P<evt>.+?) (?P<field>{FSEQ})",True),
    (rf"(?P<org>.+?) (?P<verb>{PUBLISH}) (?:the )?(?P<field>{FSEQ}) (?:for|of) (?P<evt>.+)",True),
]
SCHEDULE_PATTERNS = [(re.compile(p,re.I),has_org) for p,has_org in SCHEDULE_PATTERNS]
FIELDS = re.compile(rf"(?P<evt>.+?) (?P<field>{FSEQ})",re.I)
FORECAST = re.compile(r"\b(?:fantasy|preview|interview|promocode|porn|discount|rumou?r|giveaway|predict(?:ion)?|dreamteam|liveblog|livestream|gallery)\b|[?]",re.I)
LABEL = r"(?:grand |open |closed )?(?:qualifiers?|quals?\.?|matches|rounds?|playoffs?|league|tourney|tournament|circuit|event|LAN|championship|season|invitational|cup)"
START = re.compile(r"(.+?) (set to (?:start|begin|kick off)|(?:to )?start[s]?|kicks? off|begins?|to commence|about to (?:start|begin)|to begin)(?: (today|tonight|tomorrow|next week|this weekend))?",re.I)
REG = [
    re.compile(r"(?:sign[ -]?ups?|registration|applications?) (?:for|to) (.+?) (?:open|opens|opened|begins?)",re.I),
    re.compile(r"(.+?) (?:sign[ -]?ups?|registration|applications?) (?:open|opens|opened|begins?)",re.I),
    re.compile(r"(?:sign up|register) (?:now )?for (.+)",re.I),
]
INVITED = [
    (r"(.+?) (?:among (?:the |first set of )?|on (?:the )?)(.+?) (?:playoff |Swiss stage |EPT )?(?:invites|invite list)","获邀参加"),
    (r"(.+?) among (?:(?:\d+|eight|first|final) )?(?:(?:teams )?invited to|invited teams to|invites to) (.+)", "获邀参加"),
    (r"(.+?) headline[s]? (?:the )?(?:invites|invite list) for (.+)", "获邀参加"),
    (r"(.+?) headline[s]? (.+?) (?:invites|invite list)", "获邀参加"),
    (r"(.+?) headline[s]? (?:the )?team list for (.+)", "进入参赛名单"),
    (r"(.+?) headline[s]? (.+?) team list", "进入参赛名单"),
    (r"(.+?) (?:receive[s]?|secure[s]?|claim[s]?|handed|take[s]?) (?:the )?(?:last |final )?(.+?) invite[s]?", "获邀参加"),
    (r"(.+?) (?:round[s]? (?:up|out|off)|conclude[s]?|close[s]?|finali[sz]e[s]?|complete[s]?) (?:the )?(.+?) (?:invites|invite list)", "获邀参加"),
    (r"(.+?) (?:round[s]? (?:up|out|off)|conclude[s]?|close[s]?|finali[sz]e[s]?|complete[s]?) (?:the )?(.+?) (?:team |Invite )?list", "进入参赛名单"),
    (r"(.+?) (?:round[s]? (?:up|out|off)|conclude[s]?|finali[sz]e[s]?|complete[s]?) (?:the )?team list for (.+)", "进入参赛名单"),
    (r"(.+?) (?:first |last )?invited (?:team (?:to|for)|for|to compete at) (.+)", "获邀参加"),
    (r"(.+?) (?:invited to|receive[s]? (?:direct |an? |the final |the last )?invite[s]? to|secure[s]? (?:direct |an? )?invite[s]? to|earn[s]? invite[s]? to) (.+)", "获邀参加"),
    (r"(.+?) (?:confirmed (?:at|for)|(?:will|to) attend|to (?:take part|participate) in|joins? (?:the )?team list for) (.+)", "确认参加"),
    (r"(.+?) join[s]? (?:the )?(.+?) (?:team |participants'? )?list", "进入参赛名单"),
    (r"(.+?) (?:accept[s]?|takes?) (?:a |the |direct )?invite to (.+)", "接受参赛邀请"),
]
INVITED=[(re.compile(p,re.I), action) for p,action in INVITED]
AMT = re.compile(MONEY,re.I)
ANNOUNCE_MONEY = re.compile(rf"(?P<evt>.+?) (?:announced )?with (?:a |an )?(?P<amount>{MONEY})(?: (?:in |total )?(?:prizes?|prize ?money|prize pool|prize purse))?(?: announced| revealed)?",re.I)
NEW_TOURN = re.compile(rf"(?P<org>.+?) (?P<action>(?:to )?(?:host|run|organize|hold|launch|unveil|announce)[s]?) (?:a |an )?(?:(?P<amount>{MONEY}) )?(?P<evt>.+?)",re.I)
HOST_VENUE = re.compile(r"(?P<evt>.+?) (?:to (?:take place|be held)|will (?:take place|be held)|(?:is |are )?set) in (?P<place>.+)",re.I)
MOVED_VENUE = re.compile(r"(?P<evt>.+?) (?P<action>(?:to |will )?(?:move|return)[s]? to|relocated to) (?P<place>.+)",re.I)
YEAR_SUFFIX = re.compile(r"\s+(?:in (?:19|20)\d\d|(?:this |next )?(?:January|February|March|April|May|June|July|August|September|October|November|December)|with [Ss]eason \d+ [Ff]inals)$",re.I)


def statement(clause, row, known):
    for pattern, has_org in SCHEDULE_PATTERNS:
        m=pattern.fullmatch(clause)
        if not m:continue
        d=m.groupdict()
        name=tournament(d["evt"])
        if not name:continue
        organizer=d.get("org")
        if has_org and organizer.casefold() not in ORG_NAMES:continue
        part=schedule_field(d["field"])
        verb=d["verb"].lower()
        action="调整" if verb.startswith(("updat","adjust")) else "公布"
        if organizer:
            return SCHEDULE, f"{organizer} {action} {name} 的{part}"
        return SCHEDULE, f"{name} {action}{part}"

    # Headline noun phrases can explicitly publish the event's fixtures or field.
    m=FIELDS.fullmatch(clause)
    if m and row.get("kind") in {"schedule","tournament","announcement","other_report","invitation"} and (name:=tournament(m["evt"])):
        return SCHEDULE, f"{name} 公布{schedule_field(m['field'])}"

    m=START.fullmatch(clause)
    if m and (name:=tournament(m[1])):
        future="to" in m[2].lower() or m[3] and m[3].lower() not in ("today","tonight")
        return ORG, f"{name} {'即将开赛' if future else '开赛'}"
    for pattern in REG:
        if (m:=pattern.fullmatch(clause)) and (name:=tournament(m[1])):
            return SCHEDULE, f"{name} 开放报名"

    m=re.fullmatch(r"(Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten|\d+) (?:more )?(?:teams )?invited (?:to|for) (.+)",clause,re.I)
    if m and (name:=tournament(m[2])):
        count=COUNT.get(m[1].lower(),m[1])
        return INVITE,f"{name} 向{count}支队伍发出邀请"
    m=re.fullmatch(r"(?:(?:Full|Final|Updated) )?(?:team list|invite list|invites|invitations) (?:to|for) (.+?)(?: (?:announced|revealed|finali[sz]ed|completed|out|unveiled))?",clause,re.I)
    if m and (name:=tournament(m[1])):
        part="邀请名单" if re.search(r"invite|invitations",clause,re.I) else "参赛名单"
        return SCHEDULE,f"{name} 公布{part}"
    for pat,action in INVITED:
        if (m:=pat.fullmatch(clause)) and (actor:=participant(m[1].rstrip(", "),known)) and (name:=tournament(m[2])):
            return INVITE,(f"{actor} 进入 {name} 参赛名单" if action=="进入参赛名单" else f"{actor} {action} {name}")
    m=ANNOUNCE_MONEY.fullmatch(clause)
    if m and (name:=tournament(m["evt"])):
        return PURSE, f"{name} 公布赛事奖金，金额为{money(m['amount'])}"
    m=HOST_VENUE.fullmatch(clause) or MOVED_VENUE.fullmatch(clause)
    if m and (name:=tournament(m["evt"])):
        dest=YEAR_SUFFIX.sub("",m["place"]).lower()
        if dest in PLACES:
            action=m.groupdict().get("action","")
            verb="回到" if "return" in action.lower() else "移至" if "mov" in action.lower() or "relocat" in action.lower() else "选定"
            return ORG,f"{name} {verb}{PLACES[dest]}举办"
    m=NEW_TOURN.fullmatch(clause)
    if m:
        org=m["org"]
        if org.casefold() not in ORG_NAMES and org.casefold() not in PLACES:return None
        name=tournament(m["evt"])
        if not name and m["amount"] and re.fullmatch(r"(?:new |women's |female |online |CS2 |CS:GO )?(?:event|LAN|tournament|tourney|cup|league|invitational)",m["evt"],re.I):
            name={"lan":"线下赛事","league":"联赛","invitational":"邀请赛"}.get(m["evt"].lower(),m["evt"])
        if name and not any(v in m["evt"].lower().split() for v in ("awards","award","rules","rule","updates","patch","support","slot","points","awards","dates","team","calendar","locations","return","details","participants","groups","system","seeding","restrictions","partnership","changes","schedule","invites","format","rulebook","venues","schedules","matchups","prizes","funding","location","streaming","distribution","talent","revenue","fine","qualifying","break","spots","eligibility","controversy","prizepool","config","minority","removal","fee","implications")):
            extra="，奖金为"+money(m["amount"]) if m["amount"] else ""
            return ORG,f"{PLACES.get(org.lower(),org)} 宣布举办 {name}{extra}"
    return None


def extract(row,known):
    raw=html.unescape(row["original_title"]).strip()
    if corrected:=EDITORIAL.get(row["news_id"]):
        if corrected["title"]==raw:return [(corrected["topic"],"team_event",corrected["zh"],corrected.get("en",raw))]
    if not raw or FORECAST.search(raw) or row.get("kind") in {"interview","highlights","preview_analysis","reported_claim","video"}:return []
    result=[]
    for clause in raw.replace("’","'").replace(chr(96),"'").split(";"):
        clause=clause.strip(" *")
        if found:=statement(clause,row,known):
            topic,zh=found
            en=clause
            if START.fullmatch(en):
                en=re.sub(r" (?:today|tomorrow|tonight|this weekend|next week)$","",en,flags=re.I)
            result.append((topic,"team_event",zh,en))
    return result


def load_editorial():
    path=Path(__file__).with_suffix(".jsonl")
    with path.open(encoding="utf-8") as src:
        return {r["id"]:r for line in src if (r:=json.loads(line))}


EDITORIAL = load_editorial()
