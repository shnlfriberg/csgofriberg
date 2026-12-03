"""Reviewed disclosures, rankings, individual highlights and awards for the timeline.

The ledger is keyed by card ID and guarded by source ID, original headline and
the English prompt. This keeps independent facts in the same article intact.
"""
import json
from functools import lru_cache
from pathlib import Path


@lru_cache(maxsize=1)
def _reviews():
    path = Path(__file__).with_name('timeline_prompt_editorial_reviews.jsonl')
    records = {}
    with path.open(encoding='utf-8') as stream:
        for record in map(json.loads, stream):
            key = record['card_id']
            if key in records:
                raise ValueError(f'Duplicate editorial decision: {key}')
            records[key] = record
    return records


def audit(card, row):
    """Return a specific actionable decision, or None for an unaffected card."""
    item = _reviews().get(card.get('id'))
    if not item or (card.get('news_source_id'), row.get('original_title'), card.get('text_en')) != (
        item['news_id'], item['original_title'], item['original_en']
    ):
        return None
    result = dict(item['decision'])
    if (result['action'] == 'edit' and card.get('text_cn') == result['zh']
            and card.get('text_en') == result['en']):
        return None
    return result
