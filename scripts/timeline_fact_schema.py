"""Shared schema and date convention for timeline editorial snapshots."""
import json
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


OPENING = "2026-11-24"


CARD_TOPICS = {"transfer": "转会与阵容", "top20": "排名与榜单", "major_winner": "夺冠与决赛",
               "map_pool": "地图与图池", "retirement": "退役与复出", "iconic_moment": "名场面",
               "system_change": "规则与赛制", "record": "纪录与里程碑", "controversy": "争议与裁决"}


def jsonl(path):
    with path.open(encoding="utf-8-sig") as source:
        for line in source:
            if line.strip():
                yield json.loads(line)


EXISTING = "已入题"


DB_SQL = """
CREATE TABLE sources (
 news_id INTEGER PRIMARY KEY, published_date TEXT NOT NULL, url TEXT NOT NULL UNIQUE,
 original_title TEXT NOT NULL, source_zh TEXT, topic TEXT NOT NULL, disposition TEXT NOT NULL, reason TEXT NOT NULL,
 origin_set TEXT NOT NULL, kind TEXT, importance TEXT, event_key TEXT, known_event_date TEXT,
 body_review TEXT, body_evidence TEXT, related_news_ids TEXT, occurrence_number INTEGER, occurrence_scope TEXT
);
CREATE TABLE facts (
 fact_id TEXT PRIMARY KEY, topic TEXT NOT NULL, disposition TEXT NOT NULL,
 fact_zh TEXT, fact_en TEXT NOT NULL, sort_date TEXT NOT NULL, date_basis TEXT NOT NULL,
 evidence TEXT NOT NULL, editorial_note TEXT NOT NULL
);
CREATE TABLE fact_sources (
 fact_id TEXT NOT NULL REFERENCES facts, news_id INTEGER NOT NULL REFERENCES sources, role TEXT NOT NULL,
 PRIMARY KEY(fact_id, news_id)
);
CREATE INDEX by_source ON fact_sources(news_id);
CREATE INDEX by_disposition ON sources(disposition,topic,published_date);
CREATE INDEX by_fact_topic ON facts(topic,disposition,sort_date);
CREATE VIEW fact_catalog AS SELECT f.*, s.news_id,s.url FROM facts f JOIN fact_sources x USING(fact_id)
 JOIN sources s USING(news_id) WHERE x.role='主来源';
"""


REVIEW_SQL = """
CREATE INDEX by_date ON sources(published_date DESC,news_id DESC);
CREATE TABLE source_reviews(news_id INTEGER PRIMARY KEY REFERENCES sources,prior_importance TEXT,
    reviewed_importance TEXT NOT NULL,reason TEXT NOT NULL,evidence_level TEXT NOT NULL,fact_verdict TEXT NOT NULL);
CREATE TABLE reviews(fact_id TEXT PRIMARY KEY REFERENCES facts,prior_importance TEXT,
    reviewed_importance TEXT NOT NULL,reason TEXT NOT NULL,evidence_level TEXT NOT NULL,fact_verdict TEXT NOT NULL);
CREATE INDEX by_reviewed_importance ON reviews(reviewed_importance);
CREATE TABLE prompt_corrections(fact_id TEXT PRIMARY KEY REFERENCES facts,news_id INTEGER REFERENCES sources,
    original_cn TEXT,original_en TEXT,corrected_cn TEXT,corrected_en TEXT,reason TEXT);
CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE playtest_cards(id TEXT PRIMARY KEY,payload TEXT NOT NULL);
CREATE TABLE news_payloads(news_id INTEGER PRIMARY KEY REFERENCES sources,payload TEXT NOT NULL);
"""
