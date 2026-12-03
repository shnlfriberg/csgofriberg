"""Extract verifiable competition facts, including from legacy reference/lead rows.

classify returns (topic, category, Chinese, English, missing tournament context).
match_evidence exposes source URLs when the tournament came from dated match results.
"""
import html
import re
from datetime import date
from functools import lru_cache
from timeline_fact_announcements import ANNOUNCEMENT_PARTS, DECISIONS, INDUSTRY, PATCHES, PLACES, RULES, competition
from timeline_fact_competitions import STAGE_WORDS, event_zh
from timeline_match_context import index, short_name
from timeline_event_edits import EVENT_EDITS

WIN = r"(?:beat(?:s)?|defeat(?:s)?|best(?:s)?|outlast(?:s)?|overcome(?:s)?|outclass(?:es)?|overpower(?:s)?|outplay(?:s)?|overwhelm(?:s)?|obliterate(?:s)?|outmuscle(?:s)?|overrun(?:s)?|upset(?:s)?|stun(?:s)?|shock(?:s)?|dominate(?:s)?|dismantle(?:s)?|demolish(?:es)?|rout(?:s)?|thrash(?:es)?|trounce(?:s)?|crush(?:es)?|ravage(?:s)?|sweep(?:s)?(?: aside)?|reverse[ -]sweep(?:s)?|topple(?:s)?|dispatch(?:es)?|surpass(?:es)?|sink(?:s)?|tame(?:s)?|punish(?:es)?|batter(?:s)?|hammer(?:s)?|slam(?:s)?|wreck(?:s)?|destroy(?:s)?|halt(?:s)?|withstand(?:s)?|outwit(?:s)?|takedown|(?:roll|run|push|power|blow|breeze|blitz|cruise|ease|move|march|squeeze|sneak|sail|scrape|slip|storm|race|fight)(?:s)? past|(?:edge|edges)(?: past| out)?|(?:scrape|scrapes) by|see(?:s)? (?:off|through)|fend(?:s)? off|brush(?:es)? (?:aside|past)|take(?:s)? down|(?:get|gets) (?:the better of|past)|(?:prevail|prevails) (?:against|over)|surviv(?:e|es)|(?:eliminate|eliminates)|oust(?:s)?|knock(?:s)? out|send(?:s)? home)"
LOSS = r"(?:fall(?:s)? to|lose(?:s)? to|bested by|defeated by|beaten by|eliminated by|knocked out by)"
MORE_WIN = r"(?:win(?:s)? (?:over|against)|top(?:s)?|decimate(?:s)?|outgun(?:s)?|outshine(?:s)?|quell(?:s)?|smother(?:s)?|maul(?:s)?|squash(?:es)?|steamroll(?:s)?|flatten(?:s)?|bulldoze(?:s)?|down(?:s)?|bowl(?:s)? over|shut(?:s)? down|(?:roll|run)(?:s)? over|set(?:s)? aside|make(?:s)? light work of|come(?:s)? back (?:against|to beat)|deny|denies|triumph(?:s)? over|roar(?:s)? past|scrape(?:s)? (?:past|by)|reverse[ -]sweep(?:s)?|stampede(?:s)? past)"
WINNER = re.compile(r"^(.{1,55}?) ("+WIN+"|"+MORE_WIN+"|"+LOSS+r") (.+)$",re.I)
STAGES = {
    "upper bracket final":"胜者组决赛", "lower bracket final":"败者组决赛",
    "upper bracket semi-final":"胜者组半决赛", "lower bracket semi-final":"败者组半决赛",
    "grand final":"决赛", "quarter-finals":"四分之一决赛", "quarters":"四分之一决赛",
    "semi-finals":"半决赛", "semis":"半决赛", "playoffs":"淘汰赛", "final":"决赛",
    "group stage":"小组赛", "legends stage":"传奇组阶段", "challengers stage":"挑战者组阶段",
    "elimination stage":"淘汰阶段", "opening stage":"揭幕阶段", "stage 1":"第一阶段",
    "stage 2":"第二阶段", "stage 3":"第三阶段", "main event":"正赛", "main qualifier":"主预选赛",
    "closed qualifier":"封闭预选赛", "open qualifier":"公开预选赛", "group decider":"小组出线决定战",
    "third place":"第三名", "upper-bracket final":"胜者组决赛", "lower-bracket final":"败者组决赛",
    "upper-bracket semi-final":"胜者组半决赛", "lower-bracket semi-final":"败者组半决赛",
    "upper bracket":"胜者组", "lower bracket":"败者组", "elimination stage":"淘汰阶段",
    "upper final":"胜者组决赛", "lower final":"败者组决赛", "upper semis":"胜者组半决赛",
    "lower semis":"败者组半决赛", "upper bracket semis":"胜者组半决赛","lower bracket semis":"败者组半决赛",
}
for _plural, _singular in (("quarter-finals","quarter-final"),("semi-finals","semi-final"),
                           ("playoffs","playoff"),("playoffs","play-off"),("playoffs","play-offs")):
    STAGES[_singular] = STAGES[_plural]
EXTRA_PLACES = {"astana":"阿斯塔纳","chicago":"芝加哥","kyiv":"基辅","kiev":"基辅","porto":"波尔图",
                "charleroi":"沙勒罗瓦","sofia":"索菲亚","valencia":"瓦伦西亚","zürich":"苏黎世",
                "leipzig":"莱比锡","tours":"图尔","aarhus":"奥胡斯","wuhan":"武汉","boston":"波士顿",
                "minsk":"明斯克","vilnius":"维尔纽斯","chongqing":"重庆","cluj-napoca":"克卢日-纳波卡",
                "kraków":"克拉科夫","krakow":"克拉科夫","jonkoping":"延雪平","jönköping":"延雪平",
                "melbourne":"墨尔本","oakland":"奥克兰","helsinki":"赫尔辛基","bali":"巴厘岛",
                "hainan":"海南","haikou":"海口","lisbon":"里斯本","montreal":"蒙特利尔",
                "portugal":"葡萄牙","louisville":"路易斯维尔","las vegas":"拉斯维加斯","malmö":"马尔默",
                "leicester":"莱斯特","odense":"欧登塞","denver":"丹佛","mykonos":"米科诺斯","tokyo":"东京",
                "riyadh":"利雅得","romania":"罗马尼亚","serbia":"塞尔维亚","australia":"澳大利亚","brazil":"巴西",
                "belgium":"比利时","cancun":"坎昆","jeddah":"吉达","sweden":"瑞典",
                "columbus":"哥伦布","espoo":"埃斯波","birmingham":"伯明翰","kyiv":"基辅","lyon":"里昂",
                "portorož":"波尔托罗日","bydgoszcz":"比得哥什","slovenia":"斯洛文尼亚","vilnius":"维尔纽斯",
                "rotterdam":"鹿特丹","curitiba":"库里蒂巴","melbourne":"墨尔本","mumbai":"孟买","shenzhen":"深圳",
                "barcelona":"巴塞罗那","dubrovnik":"杜布罗夫尼克","windsor":"温莎","brno":"布尔诺"}
PLACES = {**PLACES, **EXTRA_PLACES}
EXTRA_TEAMS = {"n!","n!faculty","hr","nv","c9","dig","i bp","vg","cph wolves","esc","envyus","na'vi",
               "f3","ibp","lg","tsm","g2","misfits","ldlc.com","b.o.o.t-d[s]","e-frag.net","the mongolz",
               "mousesports","frenchfrogs","qb.fire","lgb","astana dragons","winterfox","parivision","bc.game","lfo",
               "clan-mystik","clan mystik","homeless","titan","e-frag","k1ck","universal soldiers","gamepub","ef","gl",
               "steelshock","legacy","kabu m","virtus","orbit","the imperial","mad lions","na vi","luminosity"}
BAD_TEAMS = {"we","i","they","the","a","an","he","it","them","as","you","nobody","anyone","group","official",
             "team","news","one","two","three","four","five","top","this","first","second","last","others",
             "europe","america","asia","victory","everybody","all","someone","teams","will","win","go","in"}
# Names from the historical event lists. The suffix is still checked so a full
# clause starting with a tournament name cannot be mistaken for that event.
HISTORICAL = re.compile(
    r"^(?:4Gamers|ACL Sydney|APM|Areena|Balkan Rising Stars|BGF|Campus Party|CCS|CGPL|Circuit X Curitiba|"
    r"CS:GO Titans|cs_summit ?\d*|CyberGamer OEM LAN|CyberPowerPC|DGC|DHS|eGaming Ch'ship|EL|EPIC LAN|EPIC TEN|"
    r"Epsilan|ESEC|ESPORTSM GF|Exort Proving Grounds|fb Masters|Fnac LAN Party|fnatic FragOut|Frag-o-Matic|"
    r"Fragicago|G3|GA|Game Evo|GameGune|GET Rio|GGCUP|Golden Chance|Heroes of Lofoten|HKLAN|i\d\d|iBP|"
    r"ICL|IeSF WC|IOS Pantamera|IronGaming|KGB CM Storm|LanCraft|Lisboa Games Week|LVP Gamergy|"
    r"Lyon-eSport|MCR|MFJV|MPKBK CIS LAN|MSI Beat it!?|Northern Arena|NPF|PxL|r1seCup|ReC|"
    r"RC EMS One|RGN|SGL|SLi|Snow Sweet Snow|SocialNat|SteelSeries Calling|Svecup|THOR|TNG|"
    r"WePlay!?|WinOut|World Ch'ships|European Ch'ship|xfunction Masters|XLPARTY|TECHLABS|TCM|"
    r"World Cyber Arena|ESM|AOC CGPL|Heroic Masters|CBE|GGW|HCC|FCDB Cup|WCA|DHW|GLG|"
    r"1win Private Club|Thunderpick|Master League Portugal|FiRe Last Chance|CPH Games|Getaway|Moche XL Esports)"
    r"(?=\s|$)",re.I)
UNSUITABLE = re.compile(r"""[?"“”]|^(?:What |Why |Will |Can |How |Should |If |Could |Report:|Sources?:|Rumou?r:)|\b(?:could|might|reportedly|if they|hope to|expect to|should|set their sights|would|looking to|aim to|power rankings|viewer'?s? guide|fantasy|pick'?ems?|predictions?)\b""",re.I)
TAIL = re.compile(r"^(?:$|[,;]|\d{1,2}[-:]\d{1,2}\b|(?:in|at|for|after|to|on|as|with|without|from|over|off|out|and|en route|despite|thanks to|by|following|during|out of|back to|ahead of|under|once again|again|away|twice|in spite of)\b)",re.I)
BERTH = r"(?:qualif(?:y|ies|ied) for|(?:secure|claim|earn|clinch|grab|book|seal|lock in|snag|take)(?:s)? (?:an? |the |their )?(?:(?:last|final|first|second|remaining|another) )?(?:spot|berth|place|ticket|slot) (?:at|in|for|to)|(?:advance|proceed|progress|go|move on|move)(?:s)? (?:to|into)|head(?:s)? to|march(?:es)? (?:on to|into)|reach(?:es)?|make(?:s)?|through to|into)"
PARTS = {**ANNOUNCEMENT_PARTS, "opening games":"首轮对阵", "qualifier teams":"预选赛参赛名单",
         "brackets and schedule":"对阵表及赛程","playoff teams":"淘汰赛参赛名单","participants":"参赛名单",
         "team list and schedule":"参赛队伍名单及赛程","teams and brackets":"参赛队伍名单及对阵表",
         "playoff draw":"淘汰赛抽签结果","lineup":"参赛阵容","participants' list":"参赛名单",
         "teams, format, schedule, prizes, talent":"参赛队伍、赛制、赛程、奖金及播出阵容",
         "teams, schedule, talent, prizes":"参赛队伍、赛程、播出阵容及奖金",
         "groups and opening matches":"分组及首轮对阵","groups and opening matchups":"分组及首轮对阵",
         "groups and opening match-ups":"分组及首轮对阵","opening matchups and schedule":"首轮对阵及赛程",
         "matchups and schedule":"对阵及赛程","group draw and schedule":"分组抽签及赛程",
         "broadcast team":"播出阵容","broadcast lineup":"播出阵容","prize pool":"奖金池","details":"赛事细节",
         "broadcast talent lineup":"播出阵容","groups and seedings":"分组及种子排位","first matchups":"首轮对阵",
         "qualifier dates":"预选赛日期","talent list":"播出阵容","schedule and format":"赛程及赛制",
         "format and schedule":"赛制及赛程","teams and format":"参赛名单及赛制","broadcast crews":"播出阵容"}
PART_RE = "|".join(map(re.escape,sorted(PARTS,key=len,reverse=True)))
PLAYER = re.compile(r"^[\w^.'-]{1,24}$")


def cleaned(text):
    return " ".join(html.unescape(text or "").replace("’","'").replace("`","'").replace("´","'").split()).strip(" *")


def is_team(name, known):
    name = name.casefold().strip()
    return name not in BAD_TEAMS and (name in known.get("team", ()) or name in EXTRA_TEAMS or name in index().names)


def team_list(value, known):
    if is_team(value,known):
        return value
    parts = re.split(r",\s*(?:and )?|\s+(?:and|&)\s+",value,flags=re.I)
    if 1 < len(parts) <= 6 and all(is_team(p,known) for p in parts):
        return "、".join(parts)
    return None


def read_opponent(value, known):
    for end in reversed([m.end() for m in re.finditer(r"[^\s,;]+",value)][:7]):
        name = value[:end]
        tail = value[end:].strip()
        if is_team(name,known) and TAIL.match(tail):
            return name,tail
    return None,None


@lru_cache(maxsize=30000)
def event_name(text):
    text = re.sub(r"^(?:the |a )","",text.strip(),flags=re.I)
    if not 2<=len(text)<=100 or re.search(r'[,;"?]|\b(?:because|after|thanks|lose|following|face|win|over|as|in|at|out|upset|despite|from|during|against|undefeated)\b',text,re.I):
        return None
    short = short_name(text)
    if not short:
        return None
    if short.casefold() in index().events:
        return short
    if short.casefold() in PLACES:
        return short
    tag=HISTORICAL.match(short)
    if tag:
        suffix=short[tag.end():].strip().split()
        if all(re.fullmatch(r"(?:[\w.'!#&-]+)",word) and (
            any(c.isupper() or c.isdigit() for c in word) or
            word.lower() in STAGE_WORDS|{"female","vol.","lan","qual","qual.","tourney","the","and","of","forge","load","last","upper","lower","round","finals","list"})
               for word in suffix):
            return short
    if re.fullmatch(r"(?:IEM|EPL|ESEA|CEVO|Major|Minor|qualifiers?|grand finals?|playoffs?|BLAST|LAN|DH|Europe RMR|European RMR|RMR|Pro League|stage \d)",short,re.I):
        return None
    if competition(short):
        return short
    aliases = r"(?:DHW|DHS|V4 Future Sports Festival|Gaming\.dk League|G2A Cup|CPH Games|G3 qualifier|CS[: ]GO Asia Championships|FunSpark ULTI|PLG Grand Slam|Power-LAN|PCC|Gfinity|Stake Ranked|PARI Please|PARI Dunav Party|AOC CGPL|Roobet Cup|ROG Masters|Skyesports|MSI Beat [Ii]t!?|EuroCup|Mad Catz|GG:Origin|GGW|GESC|ESPC|ESEC|ESG Tour|HCC|ICE Challenge|EWC|WePlay!?|SuperNova|X-Bet\.co|ESLC|FireCore|Svenska|ESL Impact|European Development Championship|CBE|G3|TECHLABS|UCC|eXTREMESLAND|FORGE|IronHall|Malta Vibes|GameAgents|Copenhagen Games|Balkan ProLeague|YaLLa|Global Challenge|4Gamers|GSL|WESG|StarSeries|ESL|PGL|BLAST|DreamHack|FISSURE|Pinnacle|CS Asia Championships|Americas RMR|Asia RMR)"
    if (re.match(r"^"+aliases+r"\b",short,re.I) or re.search(r"\b(?:festival|qualifier|cup|league|tournament|masters|series|championship|challenge|invitational|showdown|premiership|finals|beat it|gaming|season)\b",short,re.I)) and not re.match(r"^(?:the|first|last|new|European|Asian|South American|North American|Regional|closed|open|unconfirmed|regular) (?:qualifiers?|tournaments?|teams?|season|invitational|finals?)$",short,re.I):
        if len(short.split())>1 and all(any(ch.isupper() or ch.isdigit() for ch in w) or w.lower() in STAGE_WORDS|{"fe","main","brackets","group","#","the","and","for","cs:go","versus","relegation","pre-qualifier","finals","southeast","australian","east","western","girls","lan","pacific","international","festival","qual.","qual","list","participants","lan","tournament","team","teams"} for w in short.split()):
            return short
    return None


def zh_event(name):
    return PLACES.get(name.casefold(),"") + "站" if name.casefold() in PLACES else event_zh(name)


def destination(text):
    text = re.sub(r"^(?:(?:a|the|their|last|first|remaining) )+","",text.strip(),flags=re.I)
    text = re.sub(r" (?:ticket|berth|slot|spot|place)$","",text,flags=re.I)
    for stage in sorted(STAGES,key=len,reverse=True):
        zh = STAGES[stage]
        variant = re.escape(stage).replace(r"\-",r"[ -]?").replace(r"\ ",r"[ -]")
        if re.fullmatch(variant,text,re.I):
            return None,stage,zh
        m = re.fullmatch(r"(.+?) (?:the )?"+variant,text,re.I)
        if not m:
            m = re.fullmatch(r"(?:the )?"+variant+r" (?:of|in|at|for) (.+)",text,re.I)
        if m:
            where=event_name(m[1])
            if where or re.fullmatch(r"EPL(?: S\d+)?|Major|BLAST|Bounty|ECS|WESG|StarSeries|EWC|TWC|CAC|ESL Pro League|Asia Minor|Europe RMR",m[1],re.I):
                return where or m[1],stage,zh
    event = event_name(text)
    return (event,None,None) if event else (None,None,None)


def locate(tail):
    for m in re.finditer(r"\b(?:at|in|from|during) (?:the )?",tail,re.I):
        candidate = tail[m.end():]
        candidate = re.split(r",|;|\b(?:after|to (?:reach|make|set|secure|face|earn|claim|advance)|following)\b",candidate,1,flags=re.I)[0].strip()
        where = event_name(candidate)
        if where:
            return where
    return None


OPPONENT = re.compile(r"\b(?:"+WIN+"|"+MORE_WIN+r"|better(?:s)?|ease(?:s)? by|too strong for|get(?:s)? revenge (?:on|over)|take(?:s)? revenge (?:on|over)|exact(?:s)? revenge (?:on|over)|power(?:s)? through|battle(?:s)? past|inch(?:es)? past|fire(?:s)? past|toil(?:s)? past|take(?:s)? out|eviscerate(?:s)?|(?:a |an )?(?:[\w-]+ ){0,2}(?:victory|win|comeback|revenge) (?:over|against|vs\.?)|beating|defeating|besting|outlasting|beaten|eliminating|sweeping|overcoming|edging|trouncing|crushing|ousting|taking down|moving past|seeing off|fending off)\s+(?:(?:new-look|valiant|spirited|heavy favorites?|home favorites?|a resurgent|a struggling|a spirited) )?",re.I)
HEAD_TO_HEAD = re.compile(r"\b(?:over|past|overcome|vs\.?|versus|against|outgun|outclass|outlast|"
                          r"revenge on|expense of|fall to|survive|outshine|down|edge|upset|triumph|"
                          r"eliminate|knock|send|defeat|beat|best|slay|stun|sweep|dispatch|thrash|"
                          r"flog|rout|topple|revenge|pound|rally|dismantle|dump|oust|outduel|"
                          r"crush|tame|derail|thump|punish|dethrone|demolish|destroy|deny|deny|repel|"
                          r"shut out|pick apart|move beyond|trounce|overwhelm|outplay|blast|stamp out|"
                          r"surprise|clobber|edge out|turn back|push through|pass|defuse|stomp|better|"
                          r"edge by|withstand|squeak by|with victory|scrape by|too strong for)"
                          r"(?:s|es|ing|ed)?\b",re.I)
NON_RESULT = re.compile(r"\b(?:sign|signing|signings|transfer|join|leave|trade|replace|"
                        r"prediction|could|ahead of|set to face|to face|about to|set to meet|to meet|"
                        r"next opponent|upcoming|potential|prospect|aims? to|looks? to|hopes? to|"
                        r"can|will|need to|needs to|expected|looking for|previously|revisit|preview)\b",re.I)


def team_mentions(clause,known):
    words=list(re.finditer(r"[^,;\s]+",clause))
    found=[]
    i=0
    while i<len(words):
        first=words[i].start()
        for j in range(min(i+6,len(words)),i,-1):
            end=words[j-1].end()
            possible=clause[first:end].strip("()").removesuffix("'s")
            if is_team(possible,known):
                found.append((possible,first,first+len(possible)))
                i=j
                break
        else:
            i+=1
    return found


def backed_card(winner,loser,evidence,clause):
    target=short_name(evidence[0])
    cn=f"{winner} 在 {zh_event(target)} 击败 {loser}"
    en=f"{winner} defeat {loser} at {target}"
    trophy=re.search(r"\bto (?:win|lift|claim|secure|capture|take home) (?:the |their )?(.+?)(?: (?:title|trophy|crown))?$",clause,re.I)
    if trophy and event_name(trophy[1]) and not STAGES.get(trophy[1].lower()):
        won=event_name(trophy[1])
        return (("夺冠与决赛","team_event",f"{winner} 击败 {loser}，赢下 {zh_event(won)}",
                 f"{winner} defeat {loser} to win {won}",False),evidence[1])
    series,stage,stage_zh=outcome(clause)
    if not stage and not series:
        reach=re.search(r"\b(?:advance to|progress to|reach|make|book(?:s)?|clinch(?:es)?|secure(?:s)?) (?:an? |the |their )?(.+?) (?:after|over|by beating|following|with (?:a |an )?(?:win|victory))\b",clause,re.I)
        if reach:
            series,stage,stage_zh=destination(reach[1])
    if stage and stage_zh:
        name=series if series and series.casefold()!=target.casefold() else None
        cn+="，晋级"+(f" {zh_event(name)} " if name else "")+stage_zh
        en+=" to reach "+((name+" ") if name else "")+stage
    elif series:
        cn+=f"，晋级 {zh_event(series)}"
        en+=f" to reach {series}"
    return (("晋级与出线" if stage or series else "比赛结果","team_event",cn,en,False),evidence[1])


def paired_archive_result(row,clause,known):
    """Only infer a named pair when its head-to-head outcome is confirmed by the match archive."""
    if NON_RESULT.search(clause) or not HEAD_TO_HEAD.search(clause):
        return None
    clubs=team_mentions(clause,known)
    matched={}
    for i,(one,start,end) in enumerate(clubs):
        for two,start_two,_ in clubs[i+1:]:
            middle=clause[end:start_two]
            if not HEAD_TO_HEAD.search(middle) or re.search(r"[,;]|\b(?:as|while|earlier|before|avoid|chance)\b",middle,re.I):
                continue
            for winner,loser in ((one,two),(two,one)):
                hit=index().lookup(row.get("published_date"),winner,loser)
                if hit:
                    matched[(winner,loser,hit[0])]=hit[1]
    if len(matched)==1:
        (winner,loser,event),refs=next(iter(matched.items()))
        return backed_card(winner,loser,(event,refs),clause)
    return None


def joint_result(row,clause,known):
    joint=re.fullmatch(r"(.+?) (?:both )?(win|claim|take|earn|register|secure|pick up|get|record|score|notch|top|dominate|with) "
                       r"(?:(?:their|the|first|opening|dominant|easy|emphatic|convincing|comfortable|early|initial) )*"
                       r"(wins|openers|opening matches|opening games|games|groups|group [A-H] openers)"
                       r"(?: (?:in|at|to (?:open|start|kick off)) (.+))?",clause,re.I)
    if not joint:
        return None
    group=team_list(joint[1],known)
    if not group or "、" not in group:
        return None
    event=event_name(joint[4] or "")
    hit=index().shared_event(row.get("published_date"),group.split("、")) if not event else None
    if not (hit or event):
        return None
    target=event or short_name(hit[0])
    noun=joint[3].lower()
    if noun=="groups" and joint[2].lower() in ("top","win","dominate"):
        text="各自取得小组头名";en="top their respective groups"
    elif noun=="groups":
        return None
    elif "opener" in clause.lower() or "opening" in clause.lower() or "first games" in clause.lower():
        text="各自赢下首场比赛";en="win their opening games"
    elif joint[2].lower() in ("top","dominate"):
        return None
    else:
        text="各自取得胜利";en="both record wins" if group.count("、")==1 else "all record wins"
    return (("比赛结果","team_event",f"{group} 在 {zh_event(target)} {text}",f"{joint[1]} {en} at {target}",False),hit[1] if hit else ())


def witnessed_result(row,clause,known):
    """Recover awkwardly worded results with a named winner, opponent and independently confirmed match."""
    if re.search(r'\b(?:potential|potentially|denies|deny|must|needs? to|would|should|could|promises? to|aim(?:s|ing)? to|hopes? to|hoping to|expect(?:s|ed)? to|seeks? to|looking to|look(?:s)? to|chance to|chances of|can|will|play for|rumou?r|statements?|dreamteam|fantasy|series preview)\b',clause,re.I):
        return None
    words=list(re.finditer(r"[^,;\s]+",clause))
    if not words:
        return None
    subject=None
    for last in reversed(words[:6]):
        name=clause[:last.end()]
        if is_team(name,known):
            subject=name
            break
    if not subject:
        return None
    for stop in OPPONENT.finditer(clause,len(subject)+1):
        if re.search(r"\b(?:to (?:face|meet|clash)|were|was|are set to|previously)\b",clause[len(subject):stop.start()],re.I):
            continue
        opponent,_=read_opponent(clause[stop.end():],known)
        if not opponent or subject.casefold()==opponent.casefold():
            continue
        evidence=index().lookup(row.get("published_date"),subject,opponent)
        if not evidence:
            continue
        return backed_card(subject,opponent,evidence,clause)
    return None


def outcome(tail):
    tail = re.sub(r"^(?:;|,)\s*", "",tail)
    target = re.search(r"(?:^|\bto |, )"+BERTH+r" (.+)$",tail,re.I)
    if not target:
        target = re.search(r"\b(?:earn|secure|book|claim|clinch|seal|grab)(?:s)? (?:an? |the |their )?(?:(?:final|last|first) )?(.+? (?:spot|berth|ticket|slot|place))$",tail,re.I)
    if not target:
        target = re.search(r"(?:^|[,;] )(?:(?:move )?on )?to (?!face |stay |set |avoid )(.+)$",tail,re.I)
    if not target:
        target = re.search(r"\b(?:to (?:secure|earn|book|reach|make) |to face .{1,50}? in )(.+)$",tail,re.I)
    if not target:
        return None,None,None
    target=target[1]
    # 'semifinal berth in Cologne' identifies a city and the semi-final, in that order.
    loc=re.fullmatch(r"(.+?) (?:berth|spot|place|ticket) (?:in|at) (.+)",target,re.I)
    if loc and event_name(loc[2]):
        return destination(f"{loc[2]} {loc[1]}")
    target=re.split(r"\s+(?:with|after|following)\s+",target,maxsplit=1,flags=re.I)[0]
    return destination(target)


def match_facts(row, clause, known):
    # A player can shine as their team wins. The team after 'as' is the winner.
    clause = re.sub(r"^[\w.'^-]+ (?:stars?|shines?|leads? the way) as ","",clause,flags=re.I)
    clause = re.sub(r"^[\w.'^-]+ (?:carries|powers|helps|leads) (.+?) to (beat|defeat|eliminate) ",r"\1 \2 ",clause,flags=re.I)
    m = WINNER.fullmatch(clause)
    if m:
        a,verb,opponents = m.groups()
        opponents = re.sub(r"^(?:valiant|new-look|home favorites?|crowd favorites?|home favourites?|crowd favourites?|resilient|struggling|spirited|stubborn|dogged|plucky|stumbling) ","",opponents,flags=re.I)
        b,tail = read_opponent(opponents,known)
    else:
        a = b = verb = tail = None
    if not a:
        altitude = re.fullmatch(r"(.+?) (?:clinches?|clinch|earns?|take(?:s)?|notch(?:es)?|snatch(?:es)?|pick(?:s)? up|secure(?:s)?|record(?:s)?|pull(?:s)? off) (?:an? )?(?:(?:opening|narrow|hard-fought|comfortable|convincing|dominant|overtime|close|2-0|2-1) )?(?:win|victory|upset) (?:over|against) (.+)",clause,re.I)
        if altitude:
            a,verb = altitude[1],"defeat"
            b,tail = read_opponent(altitude[2],known)
    if not a:
        progress = re.fullmatch(r"(.+?) (?:go |move |are )?(?:on )?(?:to|through to|into|advance to|proceed to|reach|make|make it to|qualify for|secure|book|earn|clinch) (.+?) (?:(?:after|by) (?:beating|besting|defeating|eliminating|outlasting|taking down)|(?:after |with )(?:an? |their )?(?:close |hard-fought |narrow |\d-\d )?(?:victory|win) (?:over|against)|over|at the expense of) (.+)",clause,re.I)
        if progress:
            a,verb = progress[1],"defeat"
            b,post = read_opponent(progress[3],known)
            tail = "to reach "+re.sub(r"^(?:(?:an?|the|their|last|first|final) )?(?:spot|place|berth|ticket) (?:in|at|for) ","",progress[2],flags=re.I)
            # Keep the original competitor suffix only when it identifies a location.
            if post and locate(post):
                tail = post+" "+tail
    if not a:
        direct = re.fullmatch(r"(.+?) over (.+?) to (.+)",clause,re.I)
        if direct and is_team(direct[2],known):
            a,b,verb,tail = direct[1],direct[2],"defeat","to reach "+direct[3]
    if not a:
        m = re.fullmatch(r"(.+?) (?:crash|kick|throw|knock|send|drop|condemn|consign|relegate)(?:s|es)? (.+?) (?:to|into|down to) (?:the )?(lower bracket|last chance bracket|losers'? bracket)(.*)",clause,re.I)
        if m and is_team(m[2],known):
            a,b,verb,tail=m[1],m[2],"defeat",m[4].strip()
            where=locate(tail)
            cached=index().lookup(row.get("published_date"),a,b)
            if is_team(a,known) and (cached or where):
                where=short_name(cached[0]) if cached else where
                desc="最后机会组" if "last chance" in m[3].lower() else "败者组"
                return (("比赛结果","team_event",f"{a} 在 {zh_event(where)} 将 {b} 打入{desc}",f"{a} send {b} to the {m[3]} at {where}",False),cached[1] if cached else ())
    if not a:
        knocked = re.fullmatch(r"(.+?) (?:send(?:s)? (.+?) (?:home|packing)|knock(?:s)? (.+?) out)(.*)",clause,re.I)
        if not knocked:
            return None
        a, b, third, tail = knocked.groups()
        b, verb = b or third, "eliminate"
        if not is_team(b,known):
            return None
    if not b or not is_team(a,known) or not TAIL.match(tail.strip()):
        return None
    # "deny Astralis a playoff spot" alone can describe someone else's match.
    if verb.lower() in ("halt","deny","denies") or re.match(r"^\s*(?:'s|’s|academy\b|talent\b)",tail,re.I):
        return None
    if re.fullmatch(LOSS,verb,re.I):
        a,b = b,a
    knocked = re.search(r"eliminat|oust|knock|send home",verb,re.I)
    action_zh,action_en = ("淘汰","eliminate") if knocked else ("击败","defeat")
    target, stage, stage_zh = outcome(tail)
    # A qualifier in one competition can advance the winner to a different one.
    # Restrict the match venue to text before the result's consequence.
    result_tail = re.split(r"\bto\b|[,;]",tail,maxsplit=1,flags=re.I)[0]
    explicit = locate(result_tail)
    context = index().lookup(row.get("published_date"),a,b,explicit_winner=True)
    if explicit and context:
        label=short_name(context[0]).casefold()
        key=explicit.casefold()
        if key not in label and label not in key:
            # Acronyms and city shorthands need corroboration as well. Keep the
            # publication's own wording when an index record uses a different label.
            if not index().series(row["published_date"],a,explicit):
                context=None
    where = short_name(context[0]) if context else explicit
    trophy = re.search(r"\bto (?:win|lift|take|claim|capture|clinch|defend) (?:the |their )?(.+?)(?: (?:title|trophy|crown))?$",tail,re.I)
    championship = event_name(trophy[1]) if trophy else None
    if not championship:
        trophy = re.search(r"\bto (?:win|lift|claim|secure) (?:the )?(?:title|trophy) (?:in|at) (.+)$",tail,re.I)
        championship = event_name(trophy[1]) if trophy else None
    if championship:
        return (("夺冠与决赛","team_event",f"{a} 击败 {b}，赢下 {zh_event(championship)}",f"{a} defeat {b} to win {championship}",False),
                context[1] if context else ())
    if not where and not target:
        where = locate(tail)
    overtime=re.fullmatch(r"in (double|triple|quadruple) overtime",tail,re.I)
    if overtime:
        n={"double":"双","triple":"三","quadruple":"四"}[overtime[1].lower()]
        prefix=f"在 {zh_event(where)} " if where else ""
        return (("比赛结果","team_event",f"{a} {prefix}经过{n}重加时击败 {b}",f"{a} defeat {b} in {overtime[1]} overtime"+(f" at {where}" if where else ""),False),context[1] if context else ())
    if not where and not stage and not target:
        return (("比赛结果","team_event",f"{a} {action_zh} {b}",f"{a} {action_en} {b}",True),())
    prefix_zh = f"在 {zh_event(where)} " if where else ""
    score = re.match(r"^(\d{1,2})[-:](\d{1,2})\b",tail)
    score = f"{score[1]}-{score[2]}" if score and int(score[1])>int(score[2]) else ""
    cn = f"{a} {prefix_zh}" + (f"以 {score} " if score else "") + f"{action_zh} {b}"
    en = f"{a} {action_en} {b}" + (f" {score}" if score else "") + (f" at {where}" if where else "")
    if target or stage:
        extra = target if target and (not stage or not where or target.casefold()!=where.casefold()) else None
        cn += ("，晋级" + (f" {zh_event(extra)}" if extra else "") + ((" " if extra else "")+stage_zh if stage_zh else "")) if extra or stage_zh else ""
        en += (" to reach "+(" ".join(v for v in (extra,stage) if v))) if extra or stage else ""
    return (("晋级与出线" if stage or target else "比赛结果","team_event",cn,en,not (where or target)),
            context[1] if context else ())


def tournament_facts(clause,known):
    order = re.fullmatch(r"(.+?) (?:crowned|named) (.+?) champions?(?: (?:over|after beating) (.+))?",clause,re.I)
    if order and is_team(order[1],known) and event_name(order[2]) and (not order[3] or is_team(order[3],known)):
        target=event_name(order[2]);op=f"击败 {order[3]}，" if order[3] else ""
        return "夺冠与决赛","team_event",f"{order[1]} {op}夺得 {zh_event(target)} 冠军",short_name(clause),False
    champs=re.fullmatch(r"(.+?) (?:win(?:s)?|secure(?:s)?|claim(?:s)?|clinch(?:es)?|lift(?:s)?|defend(?:s)?|take(?:s)? home) (?:the |their )?(.+?) (?:title|trophy|crown)(?: (?:in (?:a )?thriller against|over|with (?:an? )?(?:upset|win|victory) over) (.+?))?",clause,re.I)
    if champs and is_team(champs[1],known) and event_name(champs[2]) and (not champs[3] or is_team(champs[3],known)):
        target=event_name(champs[2]);op=f"击败 {champs[3]}，" if champs[3] else ""
        verb="卫冕" if re.search(r"\bdefends?\b",clause,re.I) else "夺得"
        return "夺冠与决赛","team_event",f"{champs[1]} {op}{verb} {zh_event(target)} 冠军",short_name(clause),False
    undefeated = re.fullmatch(r"(.+?) (?:go(?:es)? undefeated|stay(?:s)? unbeaten) to (?:win|qualify for) (.+)",clause,re.I)
    if undefeated and team_list(undefeated[1],known) and event_name(undefeated[2]):
        target=event_name(undefeated[2]);won=" to win " in clause.lower()
        return ("夺冠与决赛" if won else "晋级与出线"),"team_event",f"{team_list(undefeated[1],known)} 以不败战绩"+("赢下 " if won else "晋级 ")+zh_event(target),f"{undefeated[1]} {'win' if won else 'qualify for'} {target} undefeated",False
    opening = re.fullmatch(r"(.+?) (?:win(?:s)?|earn(?:s)?|secure(?:s)?|claim(?:s)?|score(?:s)?|get(?:s)?) (?:their |the |a )?(?:(?:first|opening) (?:wins?|games?|matches?)|openers?) (?:at|in) (.+)",clause,re.I)
    if opening and team_list(opening[1],known) and event_name(opening[2]):
        target=event_name(opening[2]);teams=team_list(opening[1],known)
        verb="迎来首胜" if re.search(r"\bfirst wins?\b",clause,re.I) else "赢下首场比赛"
        return "比赛结果","team_event",f"{teams} 在 {zh_event(target)} {verb}",short_name(clause),False
    multiple = re.fullmatch(r"(.+?) (?:secure|clinch|claim|earn|grab|book|lock in)(?:s)? (?:the |their )?(?:(?:last|final|first|remaining) )?(?:(.+?) )?(?:spots?|places?|berths?|tickets?) (?:in|at|for|to) (.+)",clause,re.I)
    if multiple and team_list(multiple[1],known) and event_name(multiple[3]):
        target=event_name(multiple[3]);stage=(multiple[2] or "").lower()
        label=STAGES.get(stage) if stage else ""
        if label is not None:
            return "晋级与出线","team_event",f"{team_list(multiple[1],known)} 锁定 {zh_event(target)} {label}席位",short_name(clause),False
    trophy_over = re.fullmatch(r"(.+?) (?:win(?:s)?|lift(?:s)?|claim(?:s)?) (.+?) (?:over|by beating) (.+)",clause,re.I)
    if trophy_over and is_team(trophy_over[1],known) and is_team(trophy_over[3],known) and event_name(trophy_over[2]):
        a,b,target=trophy_over[1],trophy_over[3],event_name(trophy_over[2])
        return "夺冠与决赛","team_event",f"{a} 击败 {b}，赢下 {zh_event(target)}",f"{a} beat {b} to win {target}",False
    # Titles about sign-up windows and bracket draws are dated announcements.
    registration = re.fullmatch(r"(?:Registration|Sign-?ups?) for (.+?)(?: (?:now )?(?:open|opened|underway))?",clause,re.I)
    if not registration:
        registration = re.fullmatch(r"(.+?) (?:registration|sign-?ups?) (?:now )?(?:open|opened|underway|started)",clause,re.I)
    if not registration:
        registration = re.fullmatch(r"(?:Sign up|Register) for (.+)",clause,re.I)
    if registration and event_name(registration[1]):
        where=event_name(registration[1])
        return "赛事组织","team_event",f"{zh_event(where)} 开放报名",f"Registration opens for {where}",False
    groups = re.fullmatch(r"(.+?) (?:finish(?:es)? (?:first|on top)(?: of)?|win(?:s)?|top(?:s)?) (.+?) groups?",clause,re.I)
    if groups and team_list(groups[1],known) and event_name(groups[2]):
        where = event_name(groups[2])
        return "比赛结果","team_event",f"{team_list(groups[1],known)} 在 {zh_event(where)} 取得小组头名",f"{groups[1]} top their group at {where}",False
    group = re.fullmatch(r"(.+?) (?:top(?:s)?|win(?:s)?|finish(?:es)? first in) (?:the )?(?:(.+?) )?group (\w)(?: (?:at|in|of) (.+))?",clause,re.I)
    if group and team_list(group[1],known):
        where = event_name(group[2] or group[4] or "")
        if where:
            return "比赛结果","team_event",f"{team_list(group[1],known)} 在 {zh_event(where)} 拿到 {group[3]} 组头名",f"{group[1]} top Group {group[3]} at {where}",False
    run = re.fullmatch(r"(.+?) (?:go(?:es)?|move(?:s)? to|finish(?:es)?|end(?:s)? (?:the )?(?:day|stage)) (\d)-(\d) (?:in|at|after day one (?:at|of)) (.+)",clause,re.I)
    if run and team_list(run[1],known) and event_name(run[4]):
        where = event_name(run[4])
        return "比赛结果","team_event",f"{team_list(run[1],known)} 在 {zh_event(where)} 的战绩来到 {run[2]} 胜 {run[3]} 负",f"{run[1]} go {run[2]}-{run[3]} at {where}",False
    replacement = re.fullmatch(r"(.+?) (?:replace(?:s)?|to replace) (.+?) (?:at|in|for) (.+)",clause,re.I)
    if replacement and is_team(replacement[1],known) and is_team(replacement[2],known) and event_name(replacement[3]):
        a,b,target = replacement[1],replacement[2],event_name(replacement[3])
        return "邀请与参赛","team_event",f"{a} 将顶替 {b} 参加 {zh_event(target)}",f"{a} take {b}'s place at {target}",False
    participants = re.fullmatch(r"(.+?) (?:round(?:s)? (?:out|off)|complete(?:s)?|finali[sz]e(?:s)?|join(?:s)?) (?:the )?(?:team list (?:of|for) (.+)|(.+?) (?:team list|list of teams|list of participants|participant list|participants list|lineup|line-up))",clause,re.I)
    if participants and team_list(participants[1],known) and event_name(participants[2] or participants[3]):
        where = event_name(participants[2] or participants[3])
        return "邀请与参赛","team_event",f"{team_list(participants[1],known)} 进入 {zh_event(where)} 参赛名单",f"{participants[1]} join the team list for {where}",False
    invited_stage = re.fullmatch(r"(.+?) (?:among (?:the )?(?:(?:last|final|first|latest|four|three|two) )?teams (?:confirmed for|attending|to (?:attend|play at)|invited to)) (.+)",clause,re.I)
    if invited_stage and team_list(invited_stage[1],known) and event_name(invited_stage[2]):
        target=event_name(invited_stage[2])
        action="获邀参加" if "invited" in clause.lower() else "确认将参加"
        return "邀请与参赛","team_event",f"{team_list(invited_stage[1],known)} {action} {zh_event(target)}",f"{invited_stage[1]} {'receive invitations to' if action=='获邀参加' else 'are announced for'} {target}",False
    exit_match = re.fullmatch(r"(.+?) (?:bomb(?:s)?|bow(?:s)?|crash(?:es)?|knocked|dumped|sent|bumped|kicked) out of (.+?)(?: (?:on day (?:one|two|three)|(?:after|with) [\d]-[\d] (?:loss|record)|by (.+)))?",clause,re.I)
    if not exit_match:
        exit_match = re.fullmatch(r"(.+?) (?:eliminated from|sent packing from|out of) (.+?)(?: by (.+))?",clause,re.I)
    if exit_match and team_list(exit_match[1],known) and event_name(exit_match[2]):
        teams=team_list(exit_match[1],known);target=event_name(exit_match[2]);opponent=exit_match[3]
        if opponent and is_team(opponent,known):
            return "比赛结果","team_event",f"{opponent} 在 {zh_event(target)} 淘汰 {teams}",f"{opponent} eliminate {exit_match[1]} from {target}",False
        return "比赛结果","team_event",f"{teams} 止步 {zh_event(target)}",f"{exit_match[1]} exit {target}",False
    invited = re.fullmatch(r"(.+?) (?:(?:become|are|becomes|is) )?(?:the )?(?:(?:first|second|third|fourth|fifth|sixth|seventh|eighth|last|final|next|latest|second-to-last) (?:team )?invited (?:to|for)|among (?:the )?(?:(?:first|final|last|latest) )?(?:teams|invites) (?:for|invited to)) (.+)",clause,re.I)
    if invited and team_list(invited[1],known) and event_name(invited[2]):
        where = event_name(invited[2])
        return "邀请与参赛","team_event",f"{team_list(invited[1],known)} 获邀参加 {zh_event(where)}",f"{invited[1]} receive an invitation to {where}",False
    fixture = re.fullmatch(r"(.+?) (?:and|&) (.+?) (?:set to |to |will )(?:clash|meet|face off|face each other|square off) (?:in (?:the )?(.+?) (final|semi-final)|for (?:the )?(.+?) title)",clause,re.I)
    if fixture and is_team(fixture[1],known) and is_team(fixture[2],known) and event_name(fixture[3] or fixture[5]):
        a,b = fixture[1],fixture[2]
        where=event_name(fixture[3] or fixture[5]);stage=fixture[4] or "final"
        return "赛程分组与对阵","team_event",f"{a} 和 {b} 将在 {zh_event(where)} 的"+("半决赛" if stage.lower()=="semi-final" else "决赛")+"交手",f"{a} and {b} are set to meet in the {where} {stage}",False
    fixture = re.fullmatch(r"(.+?) (?:to face|to meet|set to meet|will face|will meet|to play against) (.+?) (?:at|in) (.+)",clause,re.I)
    if fixture and is_team(fixture[1],known) and is_team(fixture[2],known) and event_name(fixture[3]):
        a,b,where=fixture[1],fixture[2],event_name(fixture[3])
        return "赛程分组与对阵","team_event",f"{a} 和 {b} 将在 {zh_event(where)} 交手",f"{a} are set to face {b} at {where}",False
    prize = re.fullmatch(r"(.+?) (?:announced[, ]+(?:with |featuring )?|(?:returns?|returning|set to return) with |with |to feature )(?:(?:an?|~) )?(~?[$€£][\d.,]+[kKmM]?)(?: (?:in prizes|in prize money|prize pool|prize money|prize purse|purse|event))?",clause,re.I)
    if prize and event_name(prize[1]):
        name,value = event_name(prize[1]),prize[2].replace("~","约 ")
        return "赛事组织","team_event",f"{zh_event(name)} 公布 {value} 的赛事奖金",f"{name} announces a {prize[2]} prize pool",False
    video = re.fullmatch(r"(?:Video|Movie): (\S+) [–-] (?:the )?MVP (?:of|at) (.+)",clause,re.I)
    medal = video or re.fullmatch(r"(\S+) (?:eases to|dominates to claim|claims?|earns?|takes? home|wins?|scoops?) (.+?) MVP(?: (?:medal|award))?",clause,re.I)
    if medal and PLAYER.fullmatch(medal[1]) and medal[1].lower() != "team" and event_name(medal[2]):
        name,where = medal[1],event_name(medal[2])
        return "个人荣誉","record",f"{name} 获得 {zh_event(where)} 的 MVP",f"{name} earns the MVP award at {where}",False
    evps = re.fullmatch(r"(?:The )?(EVPs?(?: and (?:All[ -]Stars|Best Five))?) of (.+)",clause,re.I)
    if evps:
        name,award = evps[2],evps[1]
    else:
        evps = re.fullmatch(r"(?:The )?(.+?)(?:: the | )(EVPs)",clause,re.I)
        name,award = evps.groups() if evps else (None,None)
    if name:
        events=[event_name(ev) for ev in re.split(r" (?:and|&) ",name,flags=re.I)]
        if all(events):
            subject = "EVP 和全明星阵容" if "all" in award.lower() else "EVP 和最佳五人" if "five" in award.lower() else "EVP"
            return "个人荣誉","record",f"HLTV 公布 {'、'.join(zh_event(ev) for ev in events)} 的 {subject} 名单",f"HLTV names the {award} of {' and '.join(events)}",False
    announced = re.fullmatch(r"(.+?) ("+PART_RE+r")(?: (out|drawn|ready|announced|released|revealed|unveiled|confirmed|finali[sz]ed|set|determined|decided|complet(?:ed|e)))?",clause,re.I)
    if announced and event_name(announced[1]):
        where,part = event_name(announced[1]),announced[2].lower()
        if not announced[3]:
            return "赛程分组与对阵","team_event",f"HLTV 列出 {zh_event(where)} 的{PARTS[part]}",f"HLTV lists the {part} for {where}",False
        return "赛程分组与对阵","team_event",f"{zh_event(where)} 公布{PARTS[part]}",f"The {part} for {where} {'are' if part.endswith('s') else 'is'} announced",False
    inverse = re.fullmatch(r"("+PART_RE+r") (?:out |set |announced |revealed |released |determined |drawn )?(?:for|at|of) (.+?)(?: out| set| announced| determined| drawn| released| revealed)?",clause,re.I)
    if inverse and event_name(inverse[2]):
        where = event_name(inverse[2]);p=inverse[1].lower()
        return "赛程分组与对阵","team_event",f"{zh_event(where)} 的{PARTS[p]}公布",f"The {p} for {where} {'are' if p.endswith('s') else 'is'} announced",False
    daydraw = re.fullmatch(r"(?:Match-?ups? (?:set|drawn|released|revealed|determined|announced) for ((?:day|round) [\w-]+) (?:of|at)|((?:day|round) [\w-]+|[\d]-[\d]) match-?ups? (?:set|drawn|released|revealed|determined|announced) (?:for|at)) (.+)",clause,re.I)
    if daydraw and event_name(daydraw[3]):
        where=event_name(daydraw[3]);stage=(daydraw[1] or daydraw[2]).lower()
        numbers={"one":"1","two":"2","three":"3","four":"4","five":"5","six":"6"}
        if " " in stage:
            unit,n=stage.split(" ",1);stage_cn="第 "+numbers.get(n,n)+(" 个比赛日" if unit=="day" else " 轮")
        else:
            stage_cn="战绩为 "+stage+" 的队伍"
        return "赛程分组与对阵","team_event",f"{zh_event(where)} 公布{stage_cn}的对阵",f"{where} announces its {stage} matchups",False
    bracket = re.fullmatch(r"(.+?) (?:reaches?|moves? (?:on )?to|advances? to|enters?) (?:the )?(playoffs|play-offs|group stage)",clause,re.I)
    if bracket and event_name(bracket[1]):
        where = event_name(bracket[1])
        return "赛程分组与对阵","team_event",f"{zh_event(where)} 进入"+("小组赛" if "group" in bracket[2].lower() else "淘汰赛"),f"{where} reaches the {bracket[2]}",False
    attend = re.fullmatch(r"(.+?) (to (?:attend|compete (?:in|at)|participate (?:in|at)|play (?:at|in))|invited (?:for|to)|(?:receive|accept)(?:s)? (?:an? )?invit(?:e|ation) to|confirmed for|pull(?:s)? out of|withdraw(?:s)? from|to miss) (.+)",clause,re.I)
    if attend and team_list(attend[1],known) and event_name(attend[3]):
        teams,target = team_list(attend[1],known),event_name(attend[3])
        action = attend[2].lower()
        zh = "获邀参加" if "invit" in action and "accept" not in action else "接受邀请参加" if "accept" in action else "退出" if action.startswith(("pull","withdraw")) else "将缺席" if action=="to miss" else "确认将参加"
        return ("退赛与缺席" if zh in ("退出","将缺席") else "邀请与参赛"),"team_event",f"{teams} {zh} {zh_event(target)}",f"{attend[1]} {attend[2]} {target}",False
    qualified = re.fullmatch(r"(.+?) (?:(?:among (?:the )?(?:(?:last|first|final|latest|four|two|three) )?teams to|(?:last|first|final|next) team to) )?("+BERTH+r"|make(?:s)? it to|round(?:s)? out) (.+)",clause,re.I)
    if not qualified:
        qualified = re.fullmatch(r"(.+?) ((?:grab|earn|book|claim|clinch|secure|seal)(?:s)?) (?:the |a |their )?(?:last |final |first )?(.+? (?:spot|berth|slot|ticket|place))",clause,re.I)
    if qualified and team_list(qualified[1],known):
        team = team_list(qualified[1],known)
        desc=qualified[3]
        # A second clause naming another team does not change the earlier qualification.
        desc=re.split(r", | (?:after|as|thanks to|following|with (?:a |an |the )?\d-\d (?:win|victory)) ",desc,1,flags=re.I)[0]
        ev,stage,zh = destination(desc)
        if ev and is_team(ev,known):
            return None
        if qualified[2].lower().startswith(("move to","moves to","head to","heads to","round out","rounds out")) and not stage:
            return None
        if ev or stage:
            dest = " ".join(v for v in (ev,stage) if v)
            target = " ".join(v for v in (zh_event(ev) if ev else None,zh) if v)
            return "晋级与出线","team_event",f"{team} 晋级 {target}",f"{qualified[1]} advance to {dest}",not bool(ev)
    trophy = re.fullmatch(r"(.+?) (?:wins?|lifts?|claims?|capture(?:s)?|take(?:s)? home|crowned champions? of) (.+?)(?: (?:title|trophy))?",clause,re.I)
    if trophy and is_team(trophy[1],known) and event_name(trophy[2]):
        target = event_name(trophy[2])
        return "比赛结果","team_event",f"{trophy[1]} 赢下 {zh_event(target)}",f"{trophy[1]} win {target}",False
    return None


def records(row,known):
    title = cleaned(row["original_title"])
    edit = EVENT_EDITS.get(row.get("news_id"))
    if edit and row["original_title"]==edit[0]:
        _,topic,zh,en=edit
        cat={"个人荣誉":"record","纪录与里程碑":"record","处罚与裁决":"controversy",
             "规则与赛制":"system_change","游戏更新":"system_change","排名与榜单":"top20"}.get(topic,"team_event")
        return [((topic,cat,zh,en,False),())]
    if UNSUITABLE.search(title):
        return []
    for topic,cat,dictionary in (("游戏更新","system_change",PATCHES),("规则与赛制","system_change",RULES),
                                ("处罚与裁决","controversy",DECISIONS),("赛事与行业公告","team_event",INDUSTRY)):
        if title in dictionary:
            return [((topic,cat,dictionary[title],title,False),())]
    clauses = [cl.strip() for cl in title.split(";") if cl.strip()]
    # Recover independently asserted results in comma-joined headlines without
    # breaking team lists ("A, B and C qualify") or inheriting the losing team's result.
    split=[]
    for clause in clauses:
        start=0
        for comma in re.finditer(r", ",clause):
            left,right=clause[start:comma.start()],clause[comma.end():]
            if WINNER.match(left) and WINNER.match(right):
                split.append(left);start=comma.end()
        split.append(clause[start:])
    clauses=split
    result = []
    for i,cl in enumerate(clauses):
        if i+1<len(clauses) and re.match(r"(?:"+BERTH+r"|to|on to)\b",clauses[i+1],re.I):
            cl += ", "+clauses[i+1]
        found = match_facts(row,cl,known)
        if found:
            result.append(found)
            continue
        found = tournament_facts(cl,known)
        if found:
            result.append((found,()))
        else:
            # Preserve explicit results in subordinate clauses. Do not inherit a subject
            # after "as"/"while", because its team and tournament may be different.
            for sub in re.split(r"\s+(?:as|while)\s+",cl,flags=re.I)[1:]:
                side = match_facts(row,sub,known)
                if side:
                    result.append(side)
                else:
                    fact = tournament_facts(sub,known)
                    if fact:
                        result.append((fact,()))
            if not re.search(r"\b(?:as|while)\b",cl,re.I):
                witnessed=joint_result(row,cl,known) or witnessed_result(row,cl,known) or paired_archive_result(row,cl,known)
                if witnessed:
                    result.append(witnessed)
    expanded=[]
    for fact,urls in result:
        topic,category,cn,en,needs=fact
        # Expand a named circuit when its abbreviation is all the headline gives.
        # Requiring a dated appearance under the same name avoids guessing from adjacent news.
        hint=re.search(r"\b(EPL|ECS|Bounty|Major|BLAST|EWC|TWC|CAC) (?=(?:upper |lower |grand )?(?:playoff|quarter|semi|final))",en,re.I)
        if not urls and not needs and hint and re.search(r"\b(?:reach|advance to|at|in the) $",en[:hint.start()],re.I):
            names=re.split(r"、| (?:晋级|在|将|击败|淘汰|锁定|赢下)",cn,1)
            team=names[0].strip()
            if is_team(team,known):
                where=index().series(row.get("published_date"),team,hint[1])
                if where and not re.search(r"\b(?:qualifier|rmr|play-in|relegation)\b",where[0],re.I):
                    full=short_name(where[0])
                    if re.search(r"(?<!\w)"+re.escape(hint[1])+r"(?!\w)",cn,re.I):
                        cn=re.sub(r"(?<!\w)"+re.escape(hint[1])+r"(?!\w)",zh_event(full),cn,count=1,flags=re.I)
                        en=en[:hint.start()]+full+en[hint.end(1):]
                        urls=(where[1],)
        expanded.append(((topic,category,cn,en,needs),urls))
    return list(dict.fromkeys(expanded))


def classify(row,known):
    return [fact for fact,_ in records(row,known)]


def extract(row,known):
    return [fact[:4] for fact in classify(row,known) if not fact[4]]


def leads(row,known):
    return [fact[:4] for fact in classify(row,known) if fact[4]]


def match_evidence(row,known):
    return {f[3]:list(urls) for f,urls in records(row,known) if urls}


def duplicate_award_videos(rows):
    """Pair an MVP montage with the preceding award report only for a unique event and player."""
    recordings, awards = [], {}
    for row in rows:
        title=cleaned(row["original_title"])
        day=date.fromisoformat(row["published_date"]).toordinal()
        video=re.fullmatch(r"(?:Video|Movie): ([\w.^-]+) - MVP of (.+)",title,re.I)
        if video:
            recordings.append((row["news_id"],day,video[1].casefold(),video[2]))
        announcement=re.match(r"^([\w.^-]+) (?:wins?|claims?|earns?|takes?|clinches?|secures?|crowned|named|awarded|gets?|picks?|becomes?|scoops?)\b",title,re.I)
        if announcement and re.search(r"\bMVP\b",title,re.I) and not UNSUITABLE.search(title):
            awards.setdefault(announcement[1].casefold(),[]).append((row["news_id"],day,title))
    paired={}
    for nid,day,player,event in recordings:
        named=short_name(event).strip()
        if len(named)<=2:
            continue
        found=[(primary,title) for primary,award_day,title in awards.get(player,())
               if 0<=day-award_day<=21 and re.search(r"(?<!\w)"+re.escape(named)+r"(?!\w)",title,re.I)]
        if len(found)==1:
            primary,title=found[0]
            paired[nid]=(primary,f"影集标题仅重述同一选手在 {named} 获得 MVP；保留颁奖报道「{title}」。")
    return paired
