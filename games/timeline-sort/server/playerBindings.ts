import { playerIdentities } from '../../../server/src/services/playerIdentities';
import type { SourceCard } from './rules';
import type { Knex } from 'knex';

type Index = Awaited<ReturnType<typeof playerIdentities>>;
// Source article numbers pin historical homonyms even in older decks where
// title normalization discarded case. Unknown homonyms require editorial IDs.
const reviewed = new Map<number,number>();
for (const id of [26416,31355,37633]) reviewed.set(id,79148);
for (const id of [14379,23991,25207,30544,36833,40663,40664,41068]) reviewed.set(id,19689);
for (const id of [13181,13406,13976,27188,30054,31013]) reviewed.set(id,135);
reviewed.set(34086,19490);

export function bindingNames(names:string[], url:string|null|undefined) {
  const id=Number(/^https?:\/\/(?:www\.)?hltv\.org\/news\/(\d+)(?:\/|$)/i.exec(url ?? '')?.[1]);
  return names.map(name=>{
    if (id===43521 && name==='TYLOO') return 'Attacker';
    if (reviewed.get(id)===79148 && name==='NiKo') return 'niko';
    if (id===34086 && name==='AdreN') return 'adreN';
    return name;
  });
}
export function bindSubjects(index:Index, card:{sourceId:string;url?:string|null;subjects?:string[];players?:number[]}) {
  if (card.players?.length) return [...new Set(card.players.map(index.canonical).filter((n):n is number=>n!==undefined))];
  const news=Number(/^https?:\/\/(?:www\.)?hltv\.org\/news\/(\d+)(?:\/|$)/i.exec(card.url ?? '')?.[1]);
  return [...new Set(bindingNames(card.subjects ?? [],card.url).flatMap(name=>{
    let hint: number|undefined;
    if (/^(niko|adren)$/i.test(name)) {
      hint=reviewed.get(news);
      if (/^top20-20(?:1[6-9]|2[0-5])-\d+-niko$/.test(card.sourceId) && name==='NiKo') hint=19689;
      if (card.sourceId==='top20-2017-17-adren') hint=135;
    }
    const id=index.resolve(name,hint);
    return id===undefined ? [] : [id];
  }))];
}

/** Prepare a new release; old decks retain their original text and scoring. */
export async function bindRelease(k: Knex, cards: SourceCard[]) {
  const index = await playerIdentities(k, true);
  const output = cards.map(card => {
    let subjects = card.subject_names ??
      (card.category === 'top20' || card.category === 'retirement' ? card.entities.slice(0, 1) : []);
    const news = Number(/\/news\/(\d+)\//.exec(card.news_url ?? '')?.[1]);
    if (news === 43521) subjects = ['Attacker'];
    // A plain retirement headline can identify the person even without legacy entities.
    if (!subjects.length && card.category === 'retirement') {
      const name = /^([\w.-]+(?: b)?) (?:announces (?:his )?retirement|retires\b|ends his playing career)/i.exec(card.text_en)?.[1];
      if (name && index.resolve(name)) subjects = [name];
    }
    const names = bindingNames(subjects, card.news_url);
    let result = {...card};
    for (const [i, name] of names.entries()) {
      const old = subjects[i];
      if (old !== name && ['NiKo','AdreN'].includes(old)) {
        result.text_en = result.text_en.replaceAll(old, name);
        result.text_cn = result.text_cn.replaceAll(old, name);
        result.entities = result.entities.map(e => e === old ? name : e);
      }
    }
    if (names.length) result.subject_names = names;
    // Preserve unknown explicit IDs so the ordinary reference check can reject them.
    const ids = card.player_ids?.length
      ? [...new Set(card.player_ids.map(id => index.canonical(id) ?? id))]
      : bindSubjects(index, {sourceId: card.id, url: card.news_url, subjects: names});
    if (ids.length) result.player_ids = ids;
    return result;
  });
  const seasons = new Map<number, Map<number, SourceCard>>();
  for (const card of output) {
    const group = /^top20-(\d{4})-(\d+)$/.exec(String(card.duplicate_group ?? ''));
    if (!group || card.player_ids?.length !== 1) continue;
    const year = Number(group[1]), rank = Number(group[2]);
    if (!seasons.has(year)) seasons.set(year, new Map());
    seasons.get(year)!.set(rank, card);
  }
  const appearances = new Map<number, number>();
  for (let year = 2013; seasons.has(year); year++) {
    const season = seasons.get(year)!;
    if (season.size !== 20 || Array.from({length:20}, (_,i)=>i+1).some(rank=>!season.has(rank))) break;
    for (const card of season.values()) {
      const id = card.player_ids![0], nth = (appearances.get(id) ?? 0) + 1;
      appearances.set(id, nth);
      if (card.fact_basis !== 'annual_ranking') continue;
      const ordinal = nth + (nth >= 11 && nth <= 13 ? 'th' : ['th','st','nd','rd'][nth % 10] ?? 'th');
      card.text_en = card.text_en.replace(/their \d+(?:st|nd|rd|th) HLTV/, 'their ' + ordinal + ' HLTV');
      card.text_cn = card.text_cn.replace(/(?:首次|第\s*\d+\s*次)入选/, (nth === 1 ? '首次' : '第 ' + nth + ' 次') + '入选');
      card.occurrence_number = nth;
    }
  }
  return output;
}
