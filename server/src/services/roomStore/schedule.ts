import { redisKey } from '../../redis';
import { ScheduleSource } from '../../rooms/kernel/schedules';
import { stateRedis } from './types';

const classicSchedules = new ScheduleSource('classic', 'room:schedules');

export async function schedule(
  kind: string,
  roomId: string,
  discriminator: string,
  at: number
): Promise<boolean> {
  const client = stateRedis();
  if (!client) return false;
  return classicSchedules.add(`${kind}|${roomId}|${discriminator}`, at);
}

export async function claimDueSchedules(limit = 100): Promise<string[]> {
  const client = stateRedis();
  if (!client) return [];
  return classicSchedules.claimDue(limit);
}

export async function acknowledgeSchedule(item: string): Promise<void> {
  if (!stateRedis()) return;
  await classicSchedules.remove(item);
}

/** The classic `room:schedules` deadline source, driven by the shared kernel scheduler. */
export function classicScheduleSource(): ScheduleSource {
  return classicSchedules;
}

export async function beginMaintenanceWindow(durationMs = 90_000): Promise<number> {
  const until = Date.now() + durationMs;
  const client = stateRedis();
  if (client) {
    await client.set(redisKey('maintenance:until'), String(until), {
      PX: durationMs,
    });
  }
  return until;
}

export async function getMaintenanceUntil(): Promise<number> {
  const client = stateRedis();
  if (!client) return 0;
  return Number(await client.get(redisKey('maintenance:until'))) || 0;
}

export async function setRecoveryWindow(durationMs: number): Promise<void> {
  const client = stateRedis();
  if (!client) return;
  if (durationMs <= 0) {
    await client.del(redisKey('maintenance:until'));
    return;
  }
  const until = Date.now() + durationMs;
  await client.set(redisKey('maintenance:until'), String(until), { PX: durationMs });
}
