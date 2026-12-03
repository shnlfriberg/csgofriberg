"""Stand-alone historical and game facts explicitly stated by HLTV headlines."""
import re
from html import unescape
from timeline_match_context import short_name

NAME=r"[\w!@&.+'’^/-]+(?: [\w!@&.+'’^/-]+){0,3}"
NAMESET=r"[^:;!?]{1,95}"
UPDATE=r"(?:(?:latest|new|another) )?(?:CS:GO |CS2 )?(?:patch|update)"
RULES=[
    ("处罚与裁决","controversy",rf"({NAME}) (?:receives?|handed|gets?) (?:a |an )?(VAC|ESL|ESEA|ESIC|StarSeries|GDK) ban",r"\1 遭到 \2 封禁"),
    ("处罚与裁决","controversy",rf"({NAME}) (?:handed|given) (?:a |an )?(\d+)[ -](day|week|month|year) ban by ({NAME})",None),
    ("处罚与裁决","controversy",rf"({NAME})(?:'s|’s) (VAC|ESL|ESEA|ESIC) ban (?:lifted|overturned|rescinded)",r"\1 的 \2 封禁获撤销"),
    ("处罚与裁决","controversy",rf"({NAME}) (?:admits?|confess(?:es)?) to cheating",r"\1 公开承认作弊"),
    ("处罚与裁决","controversy",rf"({NAME}) (?:accused of|denies) cheating",None),
    ("处罚与裁决","controversy",rf"({NAME}) (?:disqualified|expelled) from ({NAMESET})",r"\1 被取消 \2 参赛资格"),
    ("俱乐部与行业","team_event",rf"({NAME}) (?:passes? away|dies)(?: aged (\d+))?",None),
    ("俱乐部与行业","team_event",rf"({NAME}) (?:confirms? shutdown|shuts? down|closes? down)",r"\1 停止运营"),
    ("俱乐部与行业","team_event",rf"({NAME})(?:'s|’s)? (?:new website (?:launched|released)|launch(?:es)? new website)",r"\1 推出新网站"),
    ("俱乐部与行业","team_event",rf"({NAME}) (?:appoints?|names?) ({NAME}) as Tournament Director",r"\1 任命 \2 为赛事总监"),
    ("个人荣誉","record",rf"({NAMESET}) (?:to be inducted into|to enter|enter) (?:the )?(?:Esports )?Hall of Fame",r"\1 获选进入名人堂"),
    ("游戏更新","system_change",rf"({NAME}) (?:confirmed|released|arrives) (?:on|in) (?:the )?Steam Workshop",r"\1 在 Steam 创意工坊上线"),
    ("地图与图池","map_pool",rf"(de_[\w]+) (?:finalized and released|released|officially released)",r"地图 \1 发布"),
    ("游戏更新","system_change",rf"({NAMESET}) (?:to (?:run|be played|play out) on|to use) (?:the )?(?:old|pre-update|previous) patch",r"\1 决定沿用更新前的游戏版本"),
    ("游戏更新","system_change",rf"({NAMESET}) (?:to (?:run|be played|play out) on|to use) (?:the )?(?:latest|new) patch",r"\1 决定采用更新后的游戏版本"),
    ("商业与行业","team_event",rf"({NAME}) (?:and|&) ({NAME}) (?:sign|announce|reveal) (?:a |new )?partnership",r"\1 与 \2 公布合作关系"),
    ("俱乐部与阵容","team_event",rf"({NAME}) (?:confirms?|announces?) (?:its |their )?(?:return|entry) to (CS:GO|CS2|Counter-Strike)",r"\1 宣布参加 \2 项目"),
    ("俱乐部与阵容","team_event",rf"({NAME}) (?:bid|bids) farewell to ({NAME})",r"\1 与 \2 告别"),
    ("表演赛","team_event",rf"({NAME}) (?:and|&) ({NAME}) (?:will|to) (?:face off|meet) in (?:a )?({NAME}) showmatch",r"\1 将与 \2 在 \3 表演赛交手"),
]
RULES=[(topic,cat,re.compile(p,re.I),zh) for topic,cat,p,zh in RULES]
NOT_LABEL=re.compile(r"\b(?:their|over|because|due|despite|and then|amid|over|ahead|following|after|where|with|as|to join|allegations?)\b",re.I)


def extract(row,known):
    title=unescape(row["original_title"]).strip(" *!").replace("’","'")
    for topic,cat,pattern,zh in RULES:
        m=pattern.fullmatch(title)
        if not m:
            continue
        if any(NOT_LABEL.search(v) for v in m.groups() if v):
            continue
        if zh:
            text=m.expand(zh)
        elif "disqualified" in title.lower():
            continue
        elif len(m.groups())==4:
            unit={"day":"天","week":"周","month":"个月","year":"年"}[m[3].lower()]
            text=f"{m[4]} 对 {m[1]} 禁赛 {m[2]} {unit}"
        elif "cheating" in title.lower():
            text=f"{m[1]} 否认作弊" if " denies " in title.lower() else f"{m[1]} 遭到作弊指控"
        else:
            text=f"{m[1]} 离世"+(f"，享年 {m[2]} 岁" if m[2] else "")
        return [(topic,cat,text,title)]
    return []
