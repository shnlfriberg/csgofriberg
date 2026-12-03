"""Resolve headline opponents to a tournament using dated, offline match evidence."""
import csv
import gzip
import json
import re
import sqlite3
from collections import defaultdict
from datetime import date, datetime, timezone
from functools import lru_cache
from pathlib import Path

EVIDENCE = Path(__file__).resolve().parents[1] / "output/hltv-news/pre-singapore-2026/evidence"
ALIASES = {
    "ninjasinpyjamas": "nip", "natusvincere": "navi", "virtuspro": "vp",
    "copenhagenwolves": "cphwolves", "verygames": "vg", "cloud9": "c9",
    "mousesports": "mouz", "teamenvyus": "envy", "envyus": "envy", "nv": "envy",
    "hellraisers": "hr", "ldlccom": "ldlc", "teamldlccom": "ldlc",
    "flipsid3tactics": "flipsid3", "f3": "flipsid3", "ibuypower": "ibp",
    "skgaming": "sk", "luminositygaming": "luminosity", "lg": "luminosity",
    "teamliquid": "liquid", "evilgeniuses": "eg", "g2esports": "g2",
    "fazeclan": "faze", "teamspirit": "spirit", "teamvitality": "vitality",
    "complexitygaming": "complexity", "col": "complexity",
    "themongolz": "mongolz", "gambitesports": "gambit",
    "spacesoldiers": "ss", "counterlogicgaming": "clg", "dignitas": "dig",
    "teamdignitas": "dig", "quantumbellatorfire": "qbf", "qbfire": "qbf",
    "alternateattax": "alternate", "opticgaming": "optic", "lgbesports":"lgb",
    "gamerlegion":"gl", "virtus":"vp", "datteam":"dat",
    "natusvincerejunior":"navijunior", "cphflames":"copenhagenflames",
    "eternalfire":"ef", "vegasquadron":"vega",
}


@lru_cache(maxsize=24000)
def team_key(name):
    key = re.sub(r"[^\w]+|_", "", name.casefold())
    return ALIASES.get(key, key)


def short_name(value):
    # Remove calendar years from display only. Keep season, stage and qualifier identifiers.
    return re.sub(r"\s+", " ", re.sub(r"\b(?:19|20)\d{2}\b", "", value)).strip(" -()")


def export_recent(database, target):
    """Pin the relevant fields of the local CSVRS match snapshot to the edition."""
    db = sqlite3.connect(Path(database).resolve().as_uri()+"?mode=ro", uri=True)
    try:
        db.execute("BEGIN")
        events = {eid: json.loads(payload)["name"] for eid, payload in
                  db.execute("SELECT id,payload FROM entities WHERE kind='event'")}
        rows = []
        for payload, in db.execute("SELECT payload FROM entities WHERE kind='match' ORDER BY id"):
            m = json.loads(payload)
            if not m.get("finished") or not m.get("start_time") or m.get("winner") not in (1,2):
                continue
            event = events.get(m["event_id"])
            evidence = next((v for v in m.get("evidence", []) if v.get("confidence") == "verified"), None)
            if not event or not evidence:
                continue
            url = evidence["url"]
            if re.fullmatch(r"hltv:\d+", m["id"]):
                url = "https://www.hltv.org/matches/"+m["id"].split(":")[1]+"/-"
            fields = (datetime.fromtimestamp(m["start_time"], timezone.utc).date().isoformat(),
                      m["team1_name"], m["team2_name"], event, str(m["winner"]), url)
            if all(fields):
                rows.append(fields)
        with gzip.open(target, "wt", encoding="utf-8", newline="") as file:
            writer = csv.writer(file)
            writer.writerow(("date","team1","team2","event","winner","url"))
            writer.writerows(rows)
    finally:
        db.close()


class MatchIndex:
    def __init__(self):
        self.matches = defaultdict(list)
        self.team_events = defaultdict(dict)
        self.names = set()
        self.events = set()
        historic = EVIDENCE / "historic-games.csv.gz"
        if historic.exists():
            with gzip.open(historic, "rt", encoding="utf-8-sig", newline="") as file:
                for m in csv.DictReader(file):
                    scores = [re.search(r"\d+",m[k]) for k in ("team1_rounds","team2_rounds")]
                    if not all(scores):
                        continue
                    a, b = (int(s[0]) for s in scores)
                    self.add(m["date_ymd"],m["team1"],m["team2"],m["event_name"],
                             (1 if a>b else 2) if a!=b else 0, "https://www.hltv.org"+m["game_link"])
        for filename in ("csvrs-matches.csv.gz", "community-matches.csv.gz"):
            recent = EVIDENCE / filename
            if not recent.exists():
                continue
            with gzip.open(recent, "rt", encoding="utf-8", newline="") as file:
                for m in csv.DictReader(file):
                    self.add(m["date"],m["team1"],m["team2"],m["event"],int(m["winner"]),m["url"])

    def add(self, day, first, second, event, winner, url):
        first, second = first.strip(), second.strip()
        day = date.fromisoformat(day).toordinal()
        a, b = team_key(first), team_key(second)
        if not (a and b and a!=b and event):
            return
        self.names.update((first.casefold(), second.casefold()))
        self.events.add(short_name(event).casefold())
        self.matches[(day, min(a,b), max(a,b))].append((event, a if winner==1 else b if winner==2 else None, url))
        self.team_events[(day,a)].setdefault(event,url)
        self.team_events[(day,b)].setdefault(event,url)

    def lookup(self, day, winner, loser, explicit_winner=False):
        if not day:
            return None
        day = date.fromisoformat(day).toordinal()
        a, b = team_key(winner), team_key(loser)
        pair = (min(a,b), max(a,b))
        rows = [v for d in (day, day-1) for v in self.matches.get((d,*pair),())]
        if len({v[0] for v in rows}) != 1:
            return None
        a_wins, b_wins = (sum(v[1]==team for v in rows) for team in (a,b))
        # When an explicit headline states the result, split map wins can still
        # establish the tournament. They cannot independently establish a series win.
        if not a_wins or a_wins < b_wins or (a_wins==b_wins and not explicit_winner):
            return None
        return rows[0][0], tuple(v[2] for v in rows)

    def series(self, day, team, hint):
        """Expand a series *already named in the headline*, using the team's dated appearance."""
        if not day or not hint:
            return None
        aliases={"epl":"ESL Pro League","ecs":"ECS","major":"Major","iem":"IEM","blast":"BLAST",
                 "esl":"ESL","bounty":"BLAST Bounty","ewc":"Esports World Cup","twc":"Thunderpick World Championship",
                 "cac":"CS Asia Championships","dh":"DreamHack","dhs":"DreamHack Summer","dhw":"DreamHack Winter",
                 "katowice":"Katowice","cologne":"Cologne","cluj":"Cluj","krakow":"Krak","kraków":"Krak",
                 "starseries":"StarSeries","rmr":"RMR"}
        needle=aliases.get(hint.casefold(),hint)
        d=date.fromisoformat(day).toordinal()
        records={}
        for offset in (0,1):
            for event,url in self.team_events.get((d-offset,team_key(team)),{}).items():
                if re.search(r"(?<!\w)"+re.escape(needle),event,re.I):
                    if hint.lower()=="major" and re.search(r"\b(?:minor|rmr|mrq|qualifier|qualifying)\b",event,re.I):
                        continue
                    records[event]=url
        if len(records)==1:
            return next(iter(records.items()))
        return None

    def shared_event(self, day, teams):
        """Find one dated event for all named participants of a joint result."""
        if not day or len(teams)<2:
            return None
        d=date.fromisoformat(day).toordinal()
        selections=[]
        for team in teams:
            events={**self.team_events.get((d-1,team_key(team)),{}),
                    **self.team_events.get((d,team_key(team)),{})}
            if len(events)!=1:
                return None
            selections.append(next(iter(events.items())))
        if len({event for event,url in selections})!=1:
            return None
        return selections[0][0],tuple(dict.fromkeys(url for event,url in selections))


@lru_cache(maxsize=1)
def index():
    return MatchIndex()
