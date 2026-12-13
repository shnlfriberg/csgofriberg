import type { Knex } from 'knex';
import type { Owner } from './games';
import type { Deck } from './rules';
import { db } from '../../../server/src/db/knex';
import { playerIdentities } from '../../../server/src/services/playerIdentities';
import { bindSubjects } from './playerBindings';

// Award only the events this person has actually revealed. Explicit source IDs win;
// historic Top 20 cards have a structured player entity and can match an exact nickname.
export async function recordCareer(trx: Knex.Transaction, id: string, deck: Deck) {
  const subjects = (c: Deck['cards'][number]) => c.subjects ?? (c.rankedPlayer ? [c.rankedPlayer] : []);
  const clues = deck.cards.filter((c) => c.players?.length || subjects(c).length);
  if (!clues.length) return;
  const index = clues.some((c) => !c.players?.length) ? await playerIdentities(trx) : null;
  const rows = [];
  for (const c of clues) {
    const ids = c.players?.length
      ? [...new Set(c.players)]
      : bindSubjects(index!, { ...c, subjects: subjects(c) });
    for (const player of ids)
      rows.push({
        game_id: id,
        player_id: player,
        source_id: c.sourceId,
        date: c.date,
        cn: c.cn,
        en: c.en,
        url: c.url,
      });
  }
  if (rows.length)
    await trx('timeline_career_events')
      .insert(rows)
      .onConflict(['game_id', 'player_id', 'source_id'])
      .ignore();
}
export async function career(owner: Owner, player: number) {
  const q = db('timeline_career_events as e')
    .join('timeline_games as g', 'e.game_id', 'g.id')
    .whereIn('e.player_id',(await playerIdentities(db)).aliases(player))
    .where('g.status','finished');
  if (owner.userId) q.where('g.user_id', owner.userId);
  else q.where('g.owner', owner.key).whereNull('g.user_id');
  // A player can reveal the same event before and after an editorial correction.
  // Prefer its last personally revealed snapshot, keeping each individual replay intact.
  const revisions = q
    .select('e.source_id', 'e.date', 'e.cn', 'e.en', 'e.url')
    .select(
      db.raw(
        'row_number() over (partition by e.source_id order by g.finished_at desc, g.id desc) as position',
      ),
    );
  return db
    .from(revisions.as('seen'))
    .where('position', 1)
    .select('source_id', 'date', 'cn', 'en', 'url')
    .orderBy('date', 'desc')
    .orderBy('source_id')
    .limit(100);
}
