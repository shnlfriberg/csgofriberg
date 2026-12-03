"""Produce an offline English comparison for the existing Chinese draft of unresolved titles."""
import argparse
import json
from pathlib import Path
import sqlite3
import sys

BASE=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(BASE/"external-scraper"))
from timeline_news_editorial import LocalTranslator, CACHE


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--edition",type=Path,default=BASE/"output/hltv-news/pre-singapore-2026")
    args=ap.parse_args()
    dest=args.edition/"evidence/headline-backtranslations.jsonl"
    old={r["news_id"]:r for r in map(json.loads,dest.open(encoding="utf8"))} if dest.exists() else {}
    with sqlite3.connect((args.edition/"facts.sqlite3").as_uri()+"?mode=ro",uri=True) as db:
        titles={r[0]:r[1:] for r in db.execute("select news_id,source_zh,original_title from sources where origin_set='活动新闻库'")}
    queue=[]
    with (args.edition/"edition-work/articles.jsonl").open(encoding="utf8") as f:
        for item in map(json.loads,f):
            n=item["news_id"]
            if item["status"]!="review" or item["card_ids"] or n in old:
                continue
            zh,en=titles[n]
            if zh and any("\u3400"<=c<="\u9fff" for c in zh):
                queue.append((n,zh,en))
    if not queue:
        return
    tr=LocalTranslator(CACHE/"madlad400-3b","cuda",4)
    with dest.open("a",encoding="utf8",newline="\n") as out:
        for i in range(0,len(queue),48):
            batch=queue[i:i+48]
            tokens=tr.tokenizer.encode(["<2en> "+r[1] for r in batch],out_type=str)
            trans=tr.model.translate_batch([t+["</s>"] for t in tokens],max_batch_size=48,
                    beam_size=2,max_decoding_length=90,no_repeat_ngram_size=5,replace_unknowns=True)
            for (n,zh,en),t in zip(batch,trans):
                out.write(json.dumps(dict(news_id=n,zh=zh,source=en,back=tr.tokenizer.decode(t.hypotheses[0])),
                            ensure_ascii=False,separators=(",",":"))+"\n")
            out.flush()
            if i%960==0:
                print(i+len(batch),"/",len(queue),flush=True)


if __name__=="__main__":
    main()
