import type { Knex } from "knex";
import { db } from "../../../server/src/db/knex";
import { HttpError } from "../../../server/src/middleware/common";
import { fingerprint } from "../../../server/src/db/transaction";

export {
  fingerprint,
  lockRow,
  onCommit,
  onRollback,
  transaction,
} from "../../../server/src/db/transaction";
export async function receipt<T>(
  trx: Knex.Transaction,
  scope: string,
  id: string,
  input: unknown,
  work: () => Promise<T>,
): Promise<T> {
  if (!/^[\w-]{8,64}$/.test(id)) throw new HttpError(400, "VALIDATION_FAILED");
  const hash = fingerprint(input),
    old = await trx("card_requests").where({ scope, request_id: id }).first();
  if (old) {
    if (old.fingerprint !== hash)
      throw new HttpError(409, "CARD_REQUEST_CONFLICT");
    return JSON.parse(old.response);
  }
  const result = await work();
  await trx("card_requests").insert({
    scope,
    request_id: id,
    fingerprint: hash,
    response: JSON.stringify(result),
    created_at: Date.now(),
  });
  return result;
}

export async function pruneExpiredReceipts(
  maxAgeMs = 48 * 3600_000,
  limit = 1000,
): Promise<number> {
  const cutoff = Date.now() - maxAgeMs;
  const rows = await db("card_requests")
    .whereNotNull("created_at")
    .where("created_at", "<", cutoff)
    .orderBy("created_at")
    .limit(limit)
    .select("scope", "request_id");
  if (!rows.length) return 0;
  let deleted = 0;
  const chunkSize = 200;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const byScope = new Map<string, string[]>();
    for (const row of chunk) {
      const scope = String(row.scope);
      let ids = byScope.get(scope);
      if (!ids) {
        ids = [];
        byScope.set(scope, ids);
      }
      ids.push(String(row.request_id));
    }
    deleted += await db("card_requests")
      .where((builder) => {
        for (const [scope, ids] of byScope) {
          builder.orWhere((sub) =>
            sub.where("scope", scope).whereIn("request_id", ids),
          );
        }
      })
      .del();
  }
  return deleted;
}
