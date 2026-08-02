import { prisma } from '../lib/prisma';

/** 1-based queue position, or null if the driver isn't queued at this station. */
export async function queuePositionOf(stationId: string, driverId: string): Promise<number | null> {
  const entries = await prisma.queue.findMany({ where: { stationId }, orderBy: { createdAt: 'asc' } });
  const idx = entries.findIndex((e) => e.driverId === driverId);
  return idx === -1 ? null : idx + 1;
}

/**
 * Petrol-pump access rule: you can start charging if the station is free
 * AND you're not skipping anyone already in line for it.
 */
export async function canStartSession(stationId: string, driverId: string): Promise<{ ok: boolean; reason?: string }> {
  const queueCount = await prisma.queue.count({ where: { stationId } });
  if (queueCount === 0) return { ok: true };

  const position = await queuePositionOf(stationId, driverId);
  if (position === 1) return { ok: true };
  if (position === null) {
    return { ok: false, reason: `There's already a queue at this station. Join it first (POST /api/v1/queue/${stationId}/join).` };
  }
  return { ok: false, reason: `You're #${position} in the queue — wait for your turn.` };
}
