import { db } from '../../../server/src/db/knex';
import { HttpError } from '../../../server/src/middleware/common';
import { careerSchema, type Career } from './careers';
import { effectiveTenures } from './tenures';

/** Admin-only review preview; no graph publication or gameplay queries. */
export async function reviewPreview(id: string) {
  const review = await db('card_career_reviews').where({ id }).first();
  if (!review) throw new HttpError(404, 'CARD_REVIEW_NOT_FOUND');
  const rows = await db('card_careers as c')
    .join('players as p', 'p.id', 'c.player_id')
    .select('c.player_id', 'c.payload', 'p.nickname');
  const targetPlayerId = Number(review.player_id);
  const current = rows.find((r) => Number(r.player_id) === targetPlayerId);
  const before: Career | null = current
    ? careerSchema.parse(JSON.parse(current.payload))
    : null;
  const after = careerSchema.parse(JSON.parse(review.payload));
  const others = rows
    .filter((row) => Number(row.player_id) !== targetPlayerId)
    .map((row) => {
      const parsed = careerSchema.parse(JSON.parse(row.payload));
      return {
        id: Number(row.player_id),
        nickname: row.nickname,
        personKey: parsed.personKey,
        intervals: effectiveTenures(parsed.tenures),
      };
    });
  const neighbors = (career: Career | null) => {
    const intervals = career ? effectiveTenures(career.tenures) : [];
    return others
      .filter((other) => {
        if (other.personKey === career?.personKey) return false;
        return other.intervals.some((b) =>
          intervals.some(
            (a) => a.teamId === b.teamId && a.start < b.end && b.start < a.end,
          ),
        );
      })
      .map(({ id: playerId, nickname }) => ({ id: playerId, nickname }));
  };
  const previous = neighbors(before),
    next = neighbors(after);
  return {
    before,
    after,
    added: next.filter((p) => !previous.some((old) => old.id === p.id)),
    removed: previous.filter((p) => !next.some((fresh) => fresh.id === p.id)),
    conflict: review.status === 'conflict',
  };
}
