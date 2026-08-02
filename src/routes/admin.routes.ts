import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { requireAuth, requireRole } from '../middleware/auth';
import { serializeStation } from '../utils/serialize';

// ---------------------------------------------------------------------------
// Minimal station-moderation slice of the admin API. This is deliberately
// narrow -- just the station review queue described in
// PlugsPoint_Host_Station_Management_Prompt.md / the follow-up "publish
// requires approval" decision. The broader admin API (booking search,
// force-refund/force-complete, network summary) from
// PlugsPoint_Backend_Dev_Prompt.md item 3 is separate, larger, unstarted
// work -- this file is the first slice of /api/v1/admin/*, not the whole
// thing.
//
// There is no admin UI yet. These endpoints exist to be called directly
// (curl/Postman) or from a future admin dashboard. There is also no public
// way to create an ADMIN account -- POST /auth/register explicitly rejects
// role: "ADMIN" (see auth.routes.ts) -- see seed.ts for how a test admin
// account gets created, or promote a real user by hand in the database for
// production use until a proper admin-invite flow exists.
// ---------------------------------------------------------------------------

export const adminRouter = Router();

adminRouter.use(requireAuth, requireRole('ADMIN'));

// GET /api/v1/admin/stations/pending — first-time submissions awaiting an
// initial approve/reject decision (status == PENDING_REVIEW).
adminRouter.get('/stations/pending', async (_req, res) => {
  const stations = await prisma.station.findMany({
    where: { status: 'PENDING_REVIEW', deletedAt: null },
    orderBy: { updatedAt: 'asc' },
    include: { host: { include: { user: true } } },
  });

  res.json(
    stations.map((s) => ({
      ...serializeStation(s),
      hostName: s.host.user.name,
      hostEmail: s.host.user.email,
    })),
  );
});

// PATCH /api/v1/admin/stations/{id}/approve — first-time approval.
// PENDING_REVIEW -> PUBLISHED. Now visible to drivers.
adminRouter.patch('/stations/:id/approve', async (req, res) => {
  const station = await prisma.station.findFirst({ where: { id: req.params.id, deletedAt: null } });
  if (!station) return res.status(404).json({ error: 'Station not found' });
  if (station.status !== 'PENDING_REVIEW') {
    return res.status(409).json({ error: `Station is not pending review (status: ${station.status})` });
  }

  const updated = await prisma.station.update({
    where: { id: station.id },
    data: { status: 'PUBLISHED', rejectionReason: null },
  });

  res.json({ ...serializeStation(updated), message: 'Station approved and published.' });
});

// PATCH /api/v1/admin/stations/{id}/reject — first-time rejection.
// PENDING_REVIEW -> REJECTED, with an optional reason the host will see.
adminRouter.patch('/stations/:id/reject', async (req, res) => {
  const station = await prisma.station.findFirst({ where: { id: req.params.id, deletedAt: null } });
  if (!station) return res.status(404).json({ error: 'Station not found' });
  if (station.status !== 'PENDING_REVIEW') {
    return res.status(409).json({ error: `Station is not pending review (status: ${station.status})` });
  }

  const { reason } = req.body ?? {};

  const updated = await prisma.station.update({
    where: { id: station.id },
    data: { status: 'REJECTED', rejectionReason: reason ?? null },
  });

  res.json({ ...serializeStation(updated), message: 'Station rejected.' });
});

// GET /api/v1/admin/revisions/pending — proposed edits to already-PUBLISHED
// stations, awaiting approval. The station stays live with its old details
// the whole time one of these sits pending.
adminRouter.get('/revisions/pending', async (_req, res) => {
  const revisions = await prisma.stationRevision.findMany({
    where: { status: 'PENDING' },
    orderBy: { createdAt: 'asc' },
    include: { station: { include: { host: { include: { user: true } } } } },
  });

  res.json(
    revisions.map((r) => ({
      id: r.id,
      stationId: r.stationId,
      hostName: r.station.host.user.name,
      hostEmail: r.station.host.user.email,
      submittedAt: r.createdAt.toISOString(),
      // What's currently live, for side-by-side comparison in a review UI.
      current: serializeStation(r.station),
      // What's being proposed.
      proposed: {
        stationName: r.stationName,
        description: r.description,
        address: r.address,
        pricePerKwh: r.pricePerKwh,
        chargerType: r.chargerType,
        powerKw: r.powerKw,
        latitude: r.latitude,
        longitude: r.longitude,
        imageUrl: r.imageUrl,
        photos: r.photos,
        amenities: r.amenities,
        is24x7: r.is24x7,
        openTime: r.openTime,
        closeTime: r.closeTime,
      },
    })),
  );
});

// PATCH /api/v1/admin/revisions/{id}/approve — copies the proposed fields
// onto the live Station row. Station stays PUBLISHED throughout; only its
// content changes.
adminRouter.patch('/revisions/:id/approve', async (req, res) => {
  const revision = await prisma.stationRevision.findUnique({ where: { id: req.params.id } });
  if (!revision) return res.status(404).json({ error: 'Revision not found' });
  if (revision.status !== 'PENDING') {
    return res.status(409).json({ error: `Revision is not pending (status: ${revision.status})` });
  }

  const [updatedStation] = await prisma.$transaction([
    prisma.station.update({
      where: { id: revision.stationId },
      data: {
        stationName: revision.stationName,
        description: revision.description,
        address: revision.address,
        pricePerKwh: revision.pricePerKwh,
        chargerType: revision.chargerType,
        powerKw: revision.powerKw,
        latitude: revision.latitude,
        longitude: revision.longitude,
        imageUrl: revision.imageUrl,
        photos: revision.photos,
        amenities: revision.amenities,
        is24x7: revision.is24x7,
        openTime: revision.openTime,
        closeTime: revision.closeTime,
      },
    }),
    prisma.stationRevision.update({ where: { id: revision.id }, data: { status: 'APPROVED' } }),
  ]);

  res.json({ ...serializeStation(updatedStation), message: 'Revision approved and applied to the live station.' });
});

// PATCH /api/v1/admin/revisions/{id}/reject — leaves the live station
// completely unchanged; the host sees the rejection reason and can edit
// again to submit a new revision.
adminRouter.patch('/revisions/:id/reject', async (req, res) => {
  const revision = await prisma.stationRevision.findUnique({ where: { id: req.params.id } });
  if (!revision) return res.status(404).json({ error: 'Revision not found' });
  if (revision.status !== 'PENDING') {
    return res.status(409).json({ error: `Revision is not pending (status: ${revision.status})` });
  }

  const { reason } = req.body ?? {};

  const updated = await prisma.stationRevision.update({
    where: { id: revision.id },
    data: { status: 'REJECTED', reason: reason ?? null },
  });

  res.json({ id: updated.id, status: updated.status, reason: updated.reason, message: 'Revision rejected. The live station is unchanged.' });
});
