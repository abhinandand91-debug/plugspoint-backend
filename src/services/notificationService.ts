import { prisma } from '../lib/prisma';
import { messaging } from '../lib/firebase';

/**
 * Sends a push notification to every device a user is registered on.
 * No-ops quietly if Firebase isn't configured (see lib/firebase.ts) — every
 * call site below is safe to leave in place whether or not push is set up.
 * Tokens FCM reports as no-longer-valid (uninstalled app, etc.) get pruned.
 */
export async function notifyUser(userId: string, title: string, body: string, data?: Record<string, string>) {
  if (!messaging) return;

  const tokens = await prisma.deviceToken.findMany({ where: { userId } });
  if (tokens.length === 0) return;

  const results = await Promise.allSettled(
    tokens.map((t) =>
      messaging!.send({
        token: t.token,
        notification: { title, body },
        data,
      }),
    ),
  );

  const deadTokenIds: string[] = [];
  results.forEach((result, i) => {
    if (result.status === 'rejected') {
      const code = (result.reason as any)?.errorInfo?.code;
      if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') {
        deadTokenIds.push(tokens[i].id);
      } else {
        console.error(`[notifications] Send failed for user ${userId}:`, result.reason);
      }
    }
  });

  if (deadTokenIds.length > 0) {
    await prisma.deviceToken.deleteMany({ where: { id: { in: deadTokenIds } } });
  }
}

/** Notifies whoever is now #1 in a station's queue that the charger is free. */
export async function notifyNextInQueue(stationId: string, stationName: string) {
  const next = await prisma.queue.findFirst({ where: { stationId }, orderBy: { createdAt: 'asc' } });
  if (!next) return;
  await notifyUser(
    next.driverId,
    "It's your turn!",
    `${stationName} is free. Scan the QR code now to start charging before someone else takes your spot.`,
    { type: 'QUEUE_TURN', stationId },
  );
}
