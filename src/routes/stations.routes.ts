import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { requireAuth, requireRole } from '../middleware/auth';
import { serializeStation } from '../utils/serialize';
import { distanceKm, isStationCompatible } from '../utils/stationMatch';
import { finalizeSession } from '../services/sessionService';
import { notifyUser } from '../services/notificationService';

export const stationsRouter = Router();

stationsRouter.use(requireAuth);

// ---------------------------------------------------------------------------
// GET /api/v1/driver/stations — map/discovery feed, with optional bounding
// box + EV-compatibility filtering (BACKEND_INTEGRATION_DOCS.md §4.4)
// ---------------------------------------------------------------------------
stationsRouter.get('/driver/stations', async (req, res) => {
  const lat = req.query.lat ? Number(req.query.lat) : undefined;
  const lon = req.query.lon ? Number(req.query.lon) : undefined;
  const radiusKm = req.query.radiusKm ? Number(req.query.radiusKm) : 10.0;
  const compatibleWithProfile = req.query.compatibleWithProfile as string | undefined;
  const carryingOwnCharger = req.query.carryingOwnCharger === 'true';

  let stations = await prisma.station.findMany({ where: { deletedAt: null, status: 'PUBLISHED' } });

  if (lat !== undefined && lon !== undefined) {
    stations = stations.filter((s) => distanceKm(lat, lon, s.latitude, s.longitude) <= radiusKm);
  }

  if (compatibleWithProfile) {
    const profile = await prisma.eVProfile.findUnique({ where: { id: compatibleWithProfile } });
    if (profile) {
      const ev = {
        connectors: JSON.parse(profile.connectors) as string[],
        maxACPowerKw: profile.maxACPowerKw,
        maxDCPowerKw: profile.maxDCPowerKw,
      };
      stations = stations.filter((s) =>
        isStationCompatible(s.chargerType, s.powerKw, ev, carryingOwnCharger),
      );
    }
  }

  const result = stations.map((s) =>
    serializeStation(
      s,
      lat !== undefined && lon !== undefined
        ? { distance: Math.round(distanceKm(lat, lon, s.latitude, s.longitude) * 100) / 100 }
        : undefined,
    ),
  );

  res.json(result);
});

// ---------------------------------------------------------------------------
// GET /api/v1/chargers/nearby — simpler nearby query, no compatibility filter
// ---------------------------------------------------------------------------
stationsRouter.get('/chargers/nearby', async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  const radius = req.query.radius ? Number(req.query.radius) : 10.0;

  if (Number.isNaN(lat) || Number.isNaN(lng)) {
    return res.status(400).json({ error: 'lat and lng are required' });
  }

  const stations = await prisma.station.findMany({ where: { deletedAt: null, status: 'PUBLISHED' } });
  const nearby = stations
    .map((s) => ({ s, d: distanceKm(lat, lng, s.latitude, s.longitude) }))
    .filter(({ d }) => d <= radius)
    .sort((a, b) => a.d - b.d)
    .map(({ s, d }) => serializeStation(s, { distance: Math.round(d * 100) / 100 }));

  res.json(nearby);
});

// ---------------------------------------------------------------------------
// GET /api/v1/host/stations — the authenticated host's own listings
// ---------------------------------------------------------------------------
stationsRouter.get('/host/stations', requireRole('HOST'), async (req, res) => {
  const hostProfile = await prisma.hostProfile.findUnique({ where: { userId: req.user!.id } });
  if (!hostProfile) return res.status(404).json({ error: 'Host profile not found' });

  const stations = await prisma.station.findMany({ where: { hostId: hostProfile.id, deletedAt: null } });

  // A PUBLISHED station's edits queue up as a StationRevision instead of
  // changing the live row (see PUT below) -- surface that pending edit here
  // so the host's own list can show "edit under review" rather than the
  // edit silently vanishing from their view once submitted.
  const pendingRevisions = await prisma.stationRevision.findMany({
    where: { stationId: { in: stations.map((s) => s.id) }, status: 'PENDING' },
    orderBy: { createdAt: 'desc' },
  });
  const pendingByStation = new Map(pendingRevisions.map((r) => [r.stationId, r]));

  res.json(
    stations.map((s) => {
      const pending = pendingByStation.get(s.id);
      return {
        ...serializeStation(s),
        ...(pending
          ? {
              pendingRevision: {
                id: pending.id,
                stationName: pending.stationName,
                description: pending.description,
                address: pending.address,
                pricePerKwh: pending.pricePerKwh,
                chargerType: pending.chargerType,
                powerKw: pending.powerKw,
                latitude: pending.latitude,
                longitude: pending.longitude,
                imageUrl: pending.imageUrl,
                photos: pending.photos,
                amenities: pending.amenities,
                is24x7: pending.is24x7,
                openTime: pending.openTime,
                closeTime: pending.closeTime,
                submittedAt: pending.createdAt.toISOString(),
              },
            }
          : {}),
      };
    }),
  );
});

// POST /api/v1/host/stations — register a new station
stationsRouter.post('/host/stations', requireRole('HOST'), async (req, res) => {
  const hostProfile = await prisma.hostProfile.findUnique({ where: { userId: req.user!.id } });
  if (!hostProfile) return res.status(404).json({ error: 'Host profile not found' });

  const {
    stationName,
    description,
    address,
    pricePerKwh,
    isAvailable,
    chargerType,
    powerKw,
    latitude,
    longitude,
    imageUrl,
    photos,
    amenities,
    is24x7,
    openTime,
    closeTime,
    status,
  } = req.body ?? {};

  if (!stationName || pricePerKwh === undefined || latitude === undefined || longitude === undefined) {
    return res
      .status(400)
      .json({ error: 'stationName, pricePerKwh, latitude and longitude are required' });
  }

  if (status !== undefined && status !== 'DRAFT' && status !== 'PUBLISHED') {
    return res.status(400).json({ error: 'status must be "DRAFT" or "PUBLISHED"' });
  }

  const station = await prisma.station.create({
    data: {
      hostId: hostProfile.id,
      stationName,
      description: description ?? '',
      address: address ?? '',
      pricePerKwh,
      isAvailable: isAvailable ?? true,
      chargerType: chargerType ?? 'Type 2',
      powerKw: powerKw ?? 11.0,
      latitude,
      longitude,
      imageUrl: imageUrl ?? null,
      photos: Array.isArray(photos) ? photos : [],
      amenities: Array.isArray(amenities) ? amenities : [],
      is24x7: is24x7 ?? true,
      openTime: openTime ?? null,
      closeTime: closeTime ?? null,
      // Defaults to PUBLISHED so hosts on older FE builds (which never send
      // `status`) keep working exactly as before -- draft/publish is opt-in
      // for FE builds that know about it.
      status: status ?? 'PUBLISHED',
    },
  });

  res.status(201).json(serializeStation(station));
});

// ---------------------------------------------------------------------------
// PUT /api/v1/host/stations/{id} — update station details.
//
// Branches on the station's current status:
//   - DRAFT / PENDING_REVIEW / REJECTED (never successfully published, or
//     rejected and not yet re-submitted): nothing live to protect yet, so
//     the edit applies directly to the Station row, same as before.
//   - PUBLISHED: the station has an approved, live version drivers can see
//     right now. Editing it does NOT touch that live row -- it creates (or
//     updates, if one's already pending) a StationRevision holding the
//     proposed values. Drivers keep seeing the old, already-approved
//     details until an admin approves the revision, at which point it's
//     copied onto the live row. This is the "edit + republish to review"
//     flow requested for already-published stations.
// ---------------------------------------------------------------------------
stationsRouter.put('/host/stations/:id', requireRole('HOST'), async (req, res) => {
  const hostProfile = await prisma.hostProfile.findUnique({ where: { userId: req.user!.id } });
  if (!hostProfile) return res.status(404).json({ error: 'Host profile not found' });

  const station = await prisma.station.findFirst({ where: { id: req.params.id, deletedAt: null } });
  if (!station || station.hostId !== hostProfile.id) {
    return res.status(404).json({ error: 'Station not found' });
  }

  const {
    stationName,
    description,
    address,
    pricePerKwh,
    isAvailable,
    chargerType,
    powerKw,
    latitude,
    longitude,
    imageUrl,
    photos,
    amenities,
    is24x7,
    openTime,
    closeTime,
  } = req.body ?? {};

  if (station.status === 'PUBLISHED') {
    // isAvailable (host pause/resume) is the one field that's fine to apply
    // immediately even on a published station -- it's not "content" a
    // reviewer needs to check, just whether the station is open for
    // business right now. Everything else queues as a revision.
    if (isAvailable !== undefined) {
      await prisma.station.update({ where: { id: station.id }, data: { isAvailable } });
    }

    const existingRevision = await prisma.stationRevision.findFirst({
      where: { stationId: station.id, status: 'PENDING' },
    });

    const revisionData = {
      stationName: stationName ?? existingRevision?.stationName ?? station.stationName,
      description: description ?? existingRevision?.description ?? station.description,
      address: address ?? existingRevision?.address ?? station.address,
      pricePerKwh: pricePerKwh ?? existingRevision?.pricePerKwh ?? station.pricePerKwh,
      chargerType: chargerType ?? existingRevision?.chargerType ?? station.chargerType,
      powerKw: powerKw ?? existingRevision?.powerKw ?? station.powerKw,
      latitude: latitude ?? existingRevision?.latitude ?? station.latitude,
      longitude: longitude ?? existingRevision?.longitude ?? station.longitude,
      imageUrl: imageUrl !== undefined ? imageUrl : (existingRevision?.imageUrl ?? station.imageUrl),
      photos: Array.isArray(photos) ? photos : (existingRevision?.photos ?? station.photos),
      amenities: Array.isArray(amenities) ? amenities : (existingRevision?.amenities ?? station.amenities),
      is24x7: is24x7 ?? existingRevision?.is24x7 ?? station.is24x7,
      openTime: openTime !== undefined ? openTime : (existingRevision?.openTime ?? station.openTime),
      closeTime: closeTime !== undefined ? closeTime : (existingRevision?.closeTime ?? station.closeTime),
    };

    const revision = existingRevision
      ? await prisma.stationRevision.update({ where: { id: existingRevision.id }, data: revisionData })
      : await prisma.stationRevision.create({ data: { stationId: station.id, ...revisionData } });

    return res.json({
      ...serializeStation(station), // unchanged, still what drivers see
      pendingRevision: { id: revision.id, submittedAt: revision.createdAt.toISOString() },
      message:
        'This station is already live, so your changes have been submitted for review rather than applied immediately. Drivers will keep seeing the current approved details until the PlugsPoint team approves this edit.',
    });
  }

  const updated = await prisma.station.update({
    where: { id: station.id },
    data: {
      ...(stationName !== undefined ? { stationName } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(address !== undefined ? { address } : {}),
      ...(pricePerKwh !== undefined ? { pricePerKwh } : {}),
      ...(isAvailable !== undefined ? { isAvailable } : {}),
      ...(chargerType !== undefined ? { chargerType } : {}),
      ...(powerKw !== undefined ? { powerKw } : {}),
      ...(latitude !== undefined ? { latitude } : {}),
      ...(longitude !== undefined ? { longitude } : {}),
      ...(imageUrl !== undefined ? { imageUrl } : {}),
      ...(Array.isArray(photos) ? { photos } : {}),
      ...(Array.isArray(amenities) ? { amenities } : {}),
      ...(is24x7 !== undefined ? { is24x7 } : {}),
      ...(openTime !== undefined ? { openTime } : {}),
      ...(closeTime !== undefined ? { closeTime } : {}),
    },
  });

  res.json({
    ...serializeStation(updated),
    message: 'Station details updated successfully.',
  });
});

// ---------------------------------------------------------------------------
// PATCH /api/v1/host/stations/{id}/publish — submit a station for the
// PlugsPoint team's review. Moves DRAFT or REJECTED -> PENDING_REVIEW; an
// admin then approves (-> PUBLISHED, now visible to drivers) or rejects
// (-> REJECTED, with a reason) via the admin routes below. Gated on the same
// required fields the Add Station form collects (name, location, charger
// type, power, price) so a host can't submit a half-finished listing;
// everything else (photos, amenities, hours) stays optional.
//
// Calling this on an already-PUBLISHED station is a no-op error -- editing a
// live station goes through PUT above instead, which queues a
// StationRevision rather than re-submitting the whole station.
// ---------------------------------------------------------------------------
stationsRouter.patch('/host/stations/:id/publish', requireRole('HOST'), async (req, res) => {
  const hostProfile = await prisma.hostProfile.findUnique({ where: { userId: req.user!.id } });
  if (!hostProfile) return res.status(404).json({ error: 'Host profile not found' });

  const station = await prisma.station.findFirst({ where: { id: req.params.id, deletedAt: null } });
  if (!station || station.hostId !== hostProfile.id) {
    return res.status(404).json({ error: 'Station not found' });
  }

  if (station.status === 'PUBLISHED') {
    return res.status(409).json({ error: 'Station is already published. Edit it instead to submit changes for review.' });
  }
  if (station.status === 'PENDING_REVIEW') {
    return res.status(409).json({ error: 'Station is already awaiting review.' });
  }

  const missing: string[] = [];
  if (!station.stationName) missing.push('stationName');
  if (!station.address) missing.push('address');
  if (!station.chargerType) missing.push('chargerType');
  if (!station.powerKw) missing.push('powerKw');
  if (!station.pricePerKwh) missing.push('pricePerKwh');
  if (station.latitude === undefined || station.longitude === undefined) missing.push('location');

  if (missing.length > 0) {
    return res.status(400).json({
      error: 'Station is missing required fields to submit for review',
      missing,
    });
  }

  const updated = await prisma.station.update({
    where: { id: station.id },
    data: { status: 'PENDING_REVIEW', rejectionReason: null },
  });

  res.json({
    ...serializeStation(updated),
    message: 'Station submitted for review. The PlugsPoint team will verify the details before it goes live to drivers.',
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/v1/host/stations/{id} — a host removing their own station.
//
// This is a SOFT delete (deletedAt timestamp), not a row deletion. Postgres
// FK constraints on Booking/Queue/StationIntent -> Station are not cascading
// (see schema.prisma), so a hard delete would throw a foreign-key violation
// (500) for any station that has ever had a single booking, queue entry, or
// intent -- i.e. almost every real station. Every station read path
// (driver/host listings, single-station lookup, qr-validate, nearby search,
// starting a new session, joining a queue) filters on deletedAt: null, so a
// soft-deleted station simply stops appearing anywhere and behaves like a
// 404 to every other endpoint from here on.
//
// Before soft-deleting: any driver currently queued gets notified and their
// queue entry is removed; if a session is actively ACTIVE at this station
// right now, it's cancelled and the driver's held wallet amount is fully
// refunded via the same finalizeSession() path used everywhere else money
// is settled -- nobody gets silently left mid-session or out of pocket.
// ---------------------------------------------------------------------------
stationsRouter.delete('/host/stations/:id', requireRole('HOST'), async (req, res) => {
  const hostProfile = await prisma.hostProfile.findUnique({ where: { userId: req.user!.id } });
  if (!hostProfile) return res.status(404).json({ error: 'Host profile not found' });

  const station = await prisma.station.findFirst({ where: { id: req.params.id, deletedAt: null } });
  if (!station) {
    return res.status(404).json({ error: 'Station not found' });
  }
  if (station.hostId !== hostProfile.id) {
    return res.status(403).json({ error: 'You are not the owner of this station' });
  }

  // Notify anyone queued that the station is going away, then clear the
  // queue -- done before finalizeSession() below so its own "you're up
  // next!" notification (which fires whenever a session ends) can't race
  // with a queue that's about to be wiped out from under it.
  const queuedDrivers = await prisma.queue.findMany({ where: { stationId: station.id } });
  for (const q of queuedDrivers) {
    notifyUser(
      q.driverId,
      'Station removed',
      `${station.stationName} has been removed by its host and is no longer available. Please find another station.`,
      { type: 'STATION_REMOVED', stationId: station.id },
    ).catch((err) => console.error('[notifications] station-removed notify failed', err));
  }
  await prisma.queue.deleteMany({ where: { stationId: station.id } });
  await prisma.stationIntent.deleteMany({ where: { stationId: station.id } });

  // If a driver is mid-session right now, cancel it and refund their full
  // held amount rather than leaving the booking stuck ACTIVE forever with no
  // station left to end it against.
  const activeBooking = await prisma.booking.findFirst({
    where: { stationId: station.id, bookingStatus: 'ACTIVE' },
  });
  if (activeBooking) {
    await finalizeSession(activeBooking.id, 'CANCELLED');
  }

  await prisma.station.update({
    where: { id: station.id },
    data: { deletedAt: new Date(), isAvailable: false },
  });

  res.status(204).send();
});

// ---------------------------------------------------------------------------
// GET /api/v1/stations/intents — stationId -> [driverIds] interested
// (must be registered before the /:id route below, otherwise "intents"
// would be parsed as a station id)
// ---------------------------------------------------------------------------
stationsRouter.get('/stations/intents', async (_req, res) => {
  const intents = await prisma.stationIntent.findMany();
  const grouped: Record<string, string[]> = {};
  for (const i of intents) {
    grouped[i.stationId] = grouped[i.stationId] ?? [];
    grouped[i.stationId].push(i.driverId);
  }
  res.json(grouped);
});

// POST /api/v1/stations/{id}/intent — toggle the current driver's intent
stationsRouter.post('/stations/:id/intent', requireRole('DRIVER'), async (req, res) => {
  const stationId = req.params.id;
  const driverId = req.user!.id;

  const existing = await prisma.stationIntent.findUnique({
    where: { stationId_driverId: { stationId, driverId } },
  });

  if (existing) {
    await prisma.stationIntent.delete({ where: { id: existing.id } });
  } else {
    // A driver can only signal intent on one station at a time.
    await prisma.stationIntent.deleteMany({ where: { driverId } });
    await prisma.stationIntent.create({ data: { stationId, driverId } });
  }

  const intentCount = await prisma.stationIntent.count({ where: { stationId } });

  res.json({
    stationId,
    driverId,
    hasIntent: !existing,
    intentCount,
  });
});

// GET /api/v1/stations/{id} — single station detail. DRAFT stations 404 here
// too -- a station isn't real to a driver until its host publishes it.
stationsRouter.get('/stations/:id', async (req, res) => {
  const station = await prisma.station.findFirst({
    where: { id: req.params.id, deletedAt: null, status: 'PUBLISHED' },
  });
  if (!station) return res.status(404).json({ error: 'Station not found' });
  res.json(serializeStation(station));
});

// GET /api/v1/stations/{id}/qr-validate — lock-state check before payment.
// Same DRAFT-is-invisible-to-drivers rule as above: a QR code printed for a
// draft station (shouldn't happen, but just in case) can't be scanned into a
// working flow until it's published.
stationsRouter.get('/stations/:id/qr-validate', async (req, res) => {
  const station = await prisma.station.findFirst({
    where: { id: req.params.id, deletedAt: null, status: 'PUBLISHED' },
  });
  if (!station) return res.status(404).json({ error: 'Station not found' });

  if (station.isAvailable) {
    return res.json({
      stationId: station.id,
      stationName: station.stationName,
      isAvailable: true,
      currentLockStatus: 'UNLOCKED_READY',
      message: 'Physical charger is ready to be coupled.',
    });
  }

  const activeBooking = await prisma.booking.findFirst({
    where: { stationId: station.id, bookingStatus: 'ACTIVE' },
    orderBy: { createdAt: 'desc' },
  });
  const queueLength = await prisma.queue.count({ where: { stationId: station.id } });

  res.status(423).json({
    stationId: station.id,
    stationName: station.stationName,
    isAvailable: false,
    currentLockStatus: 'LOCKED_IN_USE',
    activeBookingId: activeBooking?.id ?? null,
    queueLength,
    message:
      queueLength > 0
        ? `Cannot proceed: charger in use. ${queueLength} driver(s) already waiting — join the queue.`
        : 'Cannot proceed: The IoT power relay at this station is active and delivering energy to another vehicle. Join the queue to wait for your turn.',
  });
});
