import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { requireAuth, requireRole } from '../middleware/auth';
import { serializeBooking } from '../utils/serialize';
import { canStartSession } from '../utils/queueHelpers';
import { finalizeSession } from '../services/sessionService';

export const bookingsRouter = Router();

bookingsRouter.use(requireAuth);

// ---------------------------------------------------------------------------
// POST /api/v1/bookings — start a charging session right now.
//
// There's no advance reservation. Access is petrol-pump style: the station
// must be free, and if a queue exists for it, you have to be #1 in that
// queue (see src/routes/queue.routes.ts). A driver picks how the session is
// capped — a time budget or a money budget — pays that estimate/cap up
// front, and the real bill is settled from actual kWh delivered when the
// session ends (see PATCH /:id/status below).
//
// Body: { stationId, chargingMode: "DURATION" | "AMOUNT", targetMinutes?, targetAmount? }
// Legacy shim: if chargingMode is omitted but selectedKwh is present (the
// shape the current Kotlin CreateBookingRequest still sends until the app
// is updated), it's treated as an AMOUNT-mode session priced off the
// station's own rate.
// ---------------------------------------------------------------------------
bookingsRouter.post('/', requireRole('DRIVER'), async (req, res) => {
  const driverId = req.user!.id;
  const body = req.body ?? {};
  const { stationId } = body;

  if (!stationId) return res.status(400).json({ error: 'stationId is required' });

  const station = await prisma.station.findFirst({
    where: { id: stationId, deletedAt: null, status: 'PUBLISHED' },
  });
  if (!station) return res.status(404).json({ error: 'Station not found' });

  if (!station.isAvailable) {
    return res.status(409).json({ error: 'Station is currently occupied. Join its queue instead.' });
  }
  const gate = await canStartSession(stationId, driverId);
  if (!gate.ok) return res.status(409).json({ error: gate.reason });

  let chargingMode: string | undefined = body.chargingMode;
  let targetMinutes: number | undefined = body.targetMinutes;
  let targetAmount: number | undefined = body.targetAmount;

  if (!chargingMode && body.selectedKwh) {
    // Legacy client shim — see doc comment above.
    chargingMode = 'AMOUNT';
    targetAmount = Math.round(body.selectedKwh * station.pricePerKwh * 100) / 100;
  }

  if (chargingMode !== 'DURATION' && chargingMode !== 'AMOUNT') {
    return res.status(400).json({ error: 'chargingMode must be DURATION or AMOUNT' });
  }
  if (chargingMode === 'DURATION' && (!targetMinutes || targetMinutes <= 0)) {
    return res.status(400).json({ error: 'targetMinutes is required and must be positive for DURATION mode' });
  }
  if (chargingMode === 'AMOUNT' && (!targetAmount || targetAmount <= 0)) {
    return res.status(400).json({ error: 'targetAmount is required and must be positive for AMOUNT mode' });
  }

  // AMOUNT mode has an exact cap. DURATION mode doesn't know the final cost
  // until the session actually runs, so we hold a full-power estimate and
  // true it up (refund the difference) when the session ends.
  const heldAmount =
    chargingMode === 'AMOUNT'
      ? Math.round(targetAmount! * 100) / 100
      : Math.round((targetMinutes! / 60) * station.powerKw * station.pricePerKwh * 100) / 100;

  const driverProfile = await prisma.driverProfile.findUnique({ where: { userId: driverId } });
  if (!driverProfile) return res.status(404).json({ error: 'Driver profile not found' });
  if (driverProfile.walletBalance < heldAmount) {
    return res.status(402).json({ error: `Insufficient wallet balance — this session needs a ₹${heldAmount.toFixed(2)} hold` });
  }

  // Claim the station and the wallet hold atomically. The isAvailable and
  // walletBalance checks above are read-then-decide and can race under real
  // concurrent load -- two drivers hitting this endpoint for the same free
  // station within milliseconds of each other could otherwise both pass the
  // checks and both get accepted onto one physical charging slot. The actual
  // claim re-checks both conditions as conditional updates inside a single
  // transaction, so only one request can win; the loser gets a clean 409/402
  // instead of a phantom double-booking.
  let booking;
  try {
    booking = await prisma.$transaction(async (tx) => {
      const claimedStation = await tx.station.updateMany({
        where: { id: stationId, isAvailable: true },
        data: { isAvailable: false },
      });
      if (claimedStation.count === 0) {
        throw new Error('STATION_TAKEN');
      }

      const claimedWallet = await tx.driverProfile.updateMany({
        where: { userId: driverId, walletBalance: { gte: heldAmount } },
        data: { walletBalance: { decrement: heldAmount } },
      });
      if (claimedWallet.count === 0) {
        throw new Error('INSUFFICIENT_BALANCE');
      }

      const created = await tx.booking.create({
        data: {
          driverId,
          stationId,
          pricePerKwh: station.pricePerKwh,
          chargingMode,
          targetMinutes: chargingMode === 'DURATION' ? targetMinutes : null,
          targetAmount: chargingMode === 'AMOUNT' ? targetAmount : null,
          heldAmount,
          totalAmount: heldAmount,
          bookingStatus: 'ACTIVE',
        },
      });

      await tx.queue.deleteMany({ where: { stationId, driverId } });

      await tx.walletTransaction.create({
        data: { userId: driverId, amount: -heldAmount, type: 'BOOKING_CHARGE', bookingId: created.id },
      });

      return created;
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'STATION_TAKEN') {
      return res.status(409).json({ error: 'Another driver just claimed this station a moment ago — join its queue instead.' });
    }
    if (err instanceof Error && err.message === 'INSUFFICIENT_BALANCE') {
      return res.status(402).json({ error: `Insufficient wallet balance — this session needs a ₹${heldAmount.toFixed(2)} hold` });
    }
    throw err;
  }

  // TODO(Phase 4, real hardware): send the actual OCPP RemoteStartTransaction
  // here once there's a real CMS layer talking to physical chargers. For now
  // the mock at src/ocpp-mock.ts auto-accepts StartTransaction and this
  // booking is what its MeterValues handler ticks kwhDelivered against.

  res.status(201).json(serializeBooking(booking, station.stationName));
});

// ---------------------------------------------------------------------------
// POST /api/v1/bookings/hold — retired. This was the old advance-reservation
// flow; the product uses a physical queue instead (see queue.routes.ts).
// Left in place (rather than 404ing) so an un-updated client gets a clear
// explanation instead of a confusing generic error.
// ---------------------------------------------------------------------------
bookingsRouter.post('/hold', requireRole('DRIVER'), async (_req, res) => {
  res.status(410).json({
    error: 'Advance booking holds are no longer supported. If the station is occupied, join its queue: POST /api/v1/queue/{stationId}/join',
  });
});

// ---------------------------------------------------------------------------
// GET /api/v1/bookings — combined driver & host history.
// Optional ?status=ACTIVE,COMPLETED filter.
// ---------------------------------------------------------------------------
bookingsRouter.get('/', async (req, res) => {
  const user = req.user!;
  const statusFilter = typeof req.query.status === 'string'
    ? req.query.status.split(',').map((s) => s.trim().toUpperCase())
    : undefined;

  let bookings;
  if (user.role === 'DRIVER') {
    bookings = await prisma.booking.findMany({
      where: { driverId: user.id, ...(statusFilter ? { bookingStatus: { in: statusFilter } } : {}) },
      include: { station: true },
      orderBy: { createdAt: 'desc' },
    });
  } else {
    const hostProfile = await prisma.hostProfile.findUnique({ where: { userId: user.id } });
    bookings = hostProfile
      ? await prisma.booking.findMany({
          where: {
            station: { hostId: hostProfile.id },
            ...(statusFilter ? { bookingStatus: { in: statusFilter } } : {}),
          },
          include: { station: true },
          orderBy: { createdAt: 'desc' },
        })
      : [];
  }

  res.json(bookings.map((b) => serializeBooking(b, b.station.stationName)));
});

// ---------------------------------------------------------------------------
// PATCH /api/v1/bookings/{id}/status — end a session (COMPLETED or
// CANCELLED). Only ACTIVE -> {COMPLETED, CANCELLED} is legal now; there's no
// APPROVED step anymore since sessions start already-active.
//
// Bill settlement: if real telemetry came in (kwhDelivered > 0, ticked by
// the OCPP layer's MeterValues handler), the final bill is kwhDelivered *
// pricePerKwh. If no telemetry arrived yet (no real charger wired up, or the
// client-side charging simulation ended it before any meter tick landed),
// fall back to an elapsed-time estimate at the station's rated power. Either
// way the driver is never charged more than what was held at session start
// — the difference is refunded.
// ---------------------------------------------------------------------------
bookingsRouter.patch('/:id/status', async (req, res) => {
  const { bookingStatus: nextStatus } = req.body ?? {};
  if (!['COMPLETED', 'CANCELLED'].includes(nextStatus)) {
    return res.status(400).json({ error: 'bookingStatus must be COMPLETED or CANCELLED' });
  }

  const booking = await prisma.booking.findUnique({ where: { id: req.params.id } });
  if (!booking) return res.status(404).json({ error: 'Booking not found' });
  if (booking.bookingStatus !== 'ACTIVE') {
    return res.status(409).json({ error: `This session already ended (${booking.bookingStatus})` });
  }

  const user = req.user!;
  const isOwnBooking = user.role === 'DRIVER' && booking.driverId === user.id;
  let ownsStation = false;
  if (user.role === 'HOST') {
    const hostProfile = await prisma.hostProfile.findUnique({ where: { userId: user.id } });
    const station = hostProfile
      ? await prisma.station.findFirst({ where: { id: booking.stationId, hostId: hostProfile.id } })
      : null;
    ownsStation = !!station;
  }
  if (!isOwnBooking && !ownsStation) {
    return res.status(403).json({ error: 'You are not authorized to end this session' });
  }

  // Settlement logic (real-meter vs elapsed-time-estimate, refund the
  // difference between what was held and the actual bill) lives in
  // sessionService.ts, shared with the OCPP layer's auto-stop path.
  const updated = await finalizeSession(booking.id, nextStatus as 'COMPLETED' | 'CANCELLED');

  // TODO(Phase 4, real hardware): send OCPP RemoteStopTransaction here.
  // Whoever is now #1 in this station's queue (if any) is next — there's no
  // push notification yet (see plan doc), so the FE currently has to poll
  // GET /api/v1/queue/{stationId} + GET /api/v1/stations/{id} to notice.

  res.json({
    bookingId: updated!.id,
    bookingStatus: updated!.bookingStatus,
    updatedAt: updated!.updatedAt.toISOString(),
  });
});
