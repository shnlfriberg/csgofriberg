import type { Server } from 'socket.io';
import { z } from 'zod';
import { db } from '../../db/knex';
import { GAME_MODULES } from '../../games/registry';
import { asyncHandler, HttpError } from '../../middleware/common';
import { cached, invalidateCached } from '../../services/queryCache';
import { publishResourceVersion } from '../../services/resourceVersion';
import { createApiToken, listApiTokens, revokeApiToken } from '../../services/apiTokens';
import { idParamsSchema } from '../../routes/adminSchemas';

async function countRows(query: PromiseLike<{ count?: unknown } | undefined>): Promise<number> {
  const row = await query;
  return Number(row?.count ?? 0);
}

export const getAdminCounts = asyncHandler(async (_req, res) => {
  const counts = await cached(
    'admin:counts:v1',
    15,
    async () => {
      const [reports, changes, users, players, ...moduleCountParts] = await Promise.all([
        countRows(db('match_reports').where('status', 'pending').count({ count: '*' }).first()),
        countRows(db('player_change_items').where('status', 'pending').count({ count: '*' }).first()),
        countRows(db('users').count({ count: '*' }).first()),
        countRows(db('players').count({ count: '*' }).first()),
        ...GAME_MODULES.flatMap((mod) => (mod.adminPendingCount ? [mod.adminPendingCount(db)] : [])),
      ]);
      const moduleCounts: Record<string, number> = Object.assign({}, ...moduleCountParts);
      return {
        reports,
        changes,
        submissions: moduleCounts.submissions ?? 0,
        careers: moduleCounts.careers ?? 0,
        ...moduleCounts,
        users,
        players,
      };
    },
    { localTtlMs: 3_000 }
  );
  res.set('Cache-Control', 'no-store').json(counts);
});

export const getApiTokens = asyncHandler(async (req, res) => {
    res.json({ tokens: await listApiTokens(req.user!.id) });
  });

export const addApiToken = asyncHandler(async (req, res) => {
    const token = await createApiToken(
      req.user!.id,
      req.body.name,
      req.body.expiresInDays,
      req.body.scopes
    );
    res.status(201).json(token);
  });

export const revokeApiTokenForAdmin = asyncHandler(async (req, res) => {
    const { id } = req.params as unknown as z.infer<typeof idParamsSchema>;
    await revokeApiToken(req.user!.id, id);
    res.json({ ok: true });
  });

export const addAnnouncement = asyncHandler(async (req, res) => {
    const [id] = await db('announcements')
      .insert(req.body)
      .returning('id')
      .then((rows) => rows.map((r: any) => (typeof r === 'object' ? r.id : r)));
    await invalidateCached('announcements');
    res.json({ id });
  });

export const updateAnnouncement = asyncHandler(async (req, res) => {
    const { id } = req.params as unknown as z.infer<typeof idParamsSchema>;
    const { title, content, is_popup } = req.body;
    // Keeps the id: players who already acknowledged a popup are not prompted again for an edit.
    const count = await db('announcements').where({ id }).update({ title, content, is_popup });
    if (!count) throw new HttpError(404, 'NOT_FOUND');
    await invalidateCached('announcements');
    res.json({ ok: true });
  });

export const deleteAnnouncement = asyncHandler(async (req, res) => {
    const { id } = req.params as unknown as z.infer<typeof idParamsSchema>;
    const count = await db('announcements').where({ id }).del();
    if (!count) throw new HttpError(404, 'NOT_FOUND');
    await invalidateCached('announcements');
    res.json({ ok: true });
  });

export const broadcastResourceVersion = asyncHandler(async (req, res) => {
    const io = req.app.get('io') as Server | undefined;
    if (!io) throw new HttpError(503, 'SERVICE_UNAVAILABLE');
    const notice = await publishResourceVersion(req.body.version);
    io.emit('resource:version', notice);
    res.json(notice);
  });
