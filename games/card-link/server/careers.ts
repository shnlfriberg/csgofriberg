import type { Knex } from 'knex';
import { z } from 'zod';
import { HttpError } from '../../../server/src/middleware/common';
import { lockRow, onCommit, transaction } from './transaction';
import { normalizeTeamHistory, recordDepartures } from '../../../server/src/services/teamHistory';
import { invalidatePlayerCache } from '../../../server/src/services/playerCache';
import { tenureProjection } from './careerProjection';
import {
  careerSchema,
  careerSubmissionSchema,
  exportCareers,
  hasReversedExactDates,
  sourceTenureSchema,
  submitCareer,
  tenureSchema,
  type Career,
} from '../../../server/src/services/playerCareers';

export {
  careerSchema,
  careerSubmissionSchema,
  exportCareers,
  hasReversedExactDates,
  sourceTenureSchema,
  submitCareer,
  tenureSchema,
  type Career,
};

export async function reviewCareer(
  id: string,
  approve: boolean,
  userId: number,
) {
  return transaction(async (trx) => {
    await lockRow(trx, 'card_catalog', { id: 1 });
    return applyCareerReview(trx, id, approve, userId);
  });
}

export async function approveCareerBatch(ids: string[], userId: number) {
  return transaction(async (trx) => {
    await lockRow(trx, 'card_catalog', { id: 1 });
    const result = { approved: 0, conflict: 0, skipped: 0 };
    for (const id of new Set(ids)) {
      const { status } = await applyCareerReview(trx, id, true, userId, true);
      if (status === 'approved') result.approved++;
      else if (status === 'conflict') result.conflict++;
      else result.skipped++;
    }
    return result;
  });
}

async function applyCareerReview(trx: Knex.Transaction, id: string, approve: boolean, userId: number, pendingOnly = false) {
  const row = await lockRow(trx, 'card_career_reviews', { id });
  if (pendingOnly && row?.status !== 'pending') return { status: 'skipped' };
  if (!row) throw new HttpError(404, 'CARD_REVIEW_NOT_FOUND');
  if (!['pending', 'conflict'].includes(row.status))
    return { status: row.status };
  if (!approve) {
    await trx('card_career_reviews')
      .where({ id })
      .update({ status: 'rejected', handled_by: userId });
    return { status: 'rejected' };
  }
  const current = await trx('card_careers')
    .where({ player_id: row.player_id })
    .first();
  const previous: Career | null = current ? JSON.parse(current.payload) : null;
  const fromSnapshot = !String(row.source).startsWith('admin:') || String(row.source).endsWith(':json-import');
  const markConflict = async () => {
    await trx('card_career_reviews')
      .where({ id })
      .update({ status: 'conflict' });
    return { status: 'conflict' };
  };
  const player = await trx('players').where({ id: row.player_id }).first('team_history');
  const history = normalizeTeamHistory(player.team_history);
  let career: Career;
  let next: string[];
  try {
    career = careerSchema.parse(JSON.parse(row.payload));
    if (Number(current?.revision ?? 0) !== Number(row.expected_revision) ||
      (previous && fromSnapshot && (career.personKey !== previous.personKey || career.observedAt <
        (current.observation ? JSON.parse(current.observation).observedAt : previous.observedAt))) ||
      (previous?.locked && !String(row.source).startsWith('admin:'))) return markConflict();
    if (hasReversedExactDates(career)) throw new HttpError(409, 'CARD_CAREER_DATES');
    next = recordDepartures(history, previous ?? career, career);
  } catch (error) {
    // A legacy proposal may fail today's validation. Classify it before any
    // career/index writes so valid selections in the same batch can proceed.
    if (pendingOnly && (error instanceof z.ZodError || error instanceof SyntaxError ||
      (error instanceof HttpError && ['CARD_CAREER_DATES', 'VALIDATION_FAILED'].includes(error.code)))) return markConflict();
    if (error instanceof z.ZodError || error instanceof SyntaxError) throw new HttpError(400, 'VALIDATION_FAILED');
    throw error;
  }
  await trx('card_careers')
    .insert({
      player_id: row.player_id,
      revision: Number(row.expected_revision) + 1,
      observation: null,
      payload: JSON.stringify(career),
    })
    .onConflict('player_id')
    .merge();
  const indexed = await trx('card_career_tenures').where({ player_id: row.player_id });
  const oldByOrdinal = new Map(indexed.map((t) => [Number(t.ordinal), t]));
  for (const ordinal of career.tenures.keys()) {
    const value = tenureProjection(Number(row.player_id), career, ordinal);
    const old = oldByOrdinal.get(ordinal);
    if (!old) await trx('card_career_tenures').insert(value);
    else if (old.payload !== value.payload || old.person_key !== value.person_key)
      await trx('card_career_tenures').where({ player_id: row.player_id, ordinal }).update(value);
  }
  await trx('card_career_tenures').where({ player_id: row.player_id }).where('ordinal', '>=', career.tenures.length).delete();
  if (next.length !== history.length) {
    await trx('players').where({ id: row.player_id }).update({ team_history: JSON.stringify(next) });
    onCommit(trx, invalidatePlayerCache);
  }
  await trx('card_career_reviews')
    .where({ id })
    .update({ status: 'approved', handled_by: userId });
  await trx('card_catalog').where({ id: 1 }).increment('revision', 1);
  return { status: 'approved' };
}
