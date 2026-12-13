import type { Knex } from 'knex';
import { db } from '../db/knex';

/**
 * Periodically remove expired verification and password-reset challenges.
 * Runs inside a leased low-frequency worker so stale tokens never accumulate unboundedly.
 */
export async function pruneExpiredAuthTokens(k: Knex = db): Promise<{
  emailVerifications: number;
  passwordResets: number;
}> {
  const now = new Date();
  const [emailVerifications, passwordResets] = await Promise.all([
    k('email_verifications').where('expires_at', '<=', now).del(),
    k('password_resets').where('expires_at', '<=', now).del(),
  ]);
  return { emailVerifications, passwordResets };
}
