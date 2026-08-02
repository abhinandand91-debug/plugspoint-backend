import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { requireAuth, requireRole } from '../middleware/auth';

export const queueRouter = Router();

function serializeEntry(q: {
  driverId: string;
  createdAt: Date;
  estimatedArrival: Date;
  bumpCount: number;
  locked: boolean;
}) {
  return {
    driverId: q.driverId,
    requestedAt: q.createdAt.getTime(),
    estimatedArrival: q.estimatedArrival.getTime(),
    bumpCount: q.bumpCount,
    locked: q.locked,
  };
}

async function positionOf(stationId: string, driverId: string): Promise<number> {
  const entries = await prisma.queue.findMany({ where: { stationId }, orderBy: { createdAt: 'asc' } });
  return entries.findIndex((e) => e.driverId === driverId) + 1;
}

// POST /api/v1/queue/{stationId}/join
queueRouter.post('/:stationId/join', requireAuth, requireRole('DRIVER'), async (req, res) => {
  const { stationId } = req.params;
  const driverId = req.user!.id;
  const estimatedArrivalMs = req.body?.estimatedArrival ?? Date.now();

  const station = await prisma.station.findFirst({
    where: { id: stationId, deletedAt: null, status: 'PUBLISHED' },
  });
  if (!station) return res.json({ success: false, error: 'Station not found' });

  await prisma.queue.upsert({
    where: { stationId_driverId: { stationId, driverId } },
    update: { estimatedArrival: new Date(estimatedArrivalMs) },
    create: { stationId, driverId, estimatedArrival: new Date(estimatedArrivalMs) },
  });

  const position = await positionOf(stationId, driverId);
  res.json({ success: true, position });
});

// POST /api/v1/queue/{stationId}/leave
queueRouter.post('/:stationId/leave', requireAuth, requireRole('DRIVER'), async (req, res) => {
  const { stationId } = req.params;
  const driverId = req.user!.id;

  await prisma.queue.deleteMany({ where: { stationId, driverId } });
  res.json({ success: true });
});

// PUT /api/v1/queue/{stationId}/eta
queueRouter.put('/:stationId/eta', requireAuth, requireRole('DRIVER'), async (req, res) => {
  const { stationId } = req.params;
  const driverId = req.user!.id;
  const estimatedArrivalMs = req.body?.estimatedArrival;

  if (!estimatedArrivalMs) {
    return res.json({ success: false, error: 'estimatedArrival is required' });
  }

  const entry = await prisma.queue.findUnique({ where: { stationId_driverId: { stationId, driverId } } });
  if (!entry) return res.json({ success: false, error: 'Not currently queued at this station' });

  await prisma.queue.update({
    where: { id: entry.id },
    data: { estimatedArrival: new Date(estimatedArrivalMs) },
  });

  const position = await positionOf(stationId, driverId);
  res.json({ success: true, position });
});

// GET /api/v1/queue/{stationId} — no auth header in the FE contract
queueRouter.get('/:stationId', async (req, res) => {
  const entries = await prisma.queue.findMany({
    where: { stationId: req.params.stationId },
    orderBy: { createdAt: 'asc' },
  });
  res.json(entries.map(serializeEntry));
});
