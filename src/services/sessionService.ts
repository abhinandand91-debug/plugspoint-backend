import { prisma } from '../lib/prisma';
import { broadcastBookingUpdate } from '../lib/liveSessionSocket';
import { notifyUser, notifyNextInQueue } from './notificationService';

/**
 * Ends an ACTIVE charging session and settles the bill. Shared by the
 * driver/host-facing PATCH /api/v1/bookings/:id/status route and the OCPP
 * layer's auto-stop-on-target-reached path, so both settle money the same
 * way. No-ops (returns null) if the booking isn't ACTIVE anymore.
 */
export async function finalizeSession(
  bookingId: string,
  status: 'COMPLETED' | 'CANCELLED',
  meteredKwh?: number,
) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking || booking.bookingStatus !== 'ACTIVE') return null;

  let finalAmount: number;
  let kwhDelivered = meteredKwh ?? booking.kwhDelivered;

  if (status === 'CANCELLED') {
    finalAmount = 0;
    kwhDelivered = 0;
  } else if (kwhDelivered > 0) {
    finalAmount = Math.min(Math.round(kwhDelivered * booking.pricePerKwh * 100) / 100, booking.heldAmount);
  } else {
    const elapsedMinutes = (Date.now() - booking.startedAt.getTime()) / 60000;
    const cappedMinutes = booking.targetMinutes ? Math.min(elapsedMinutes, booking.targetMinutes) : elapsedMinutes;
    const station = await prisma.station.findUnique({ where: { id: booking.stationId } });
    const powerKw = station?.powerKw ?? 7.0;
    kwhDelivered = Math.max(0, (cappedMinutes / 60) * powerKw);
    finalAmount = Math.min(Math.round(kwhDelivered * booking.pricePerKwh * 100) / 100, booking.heldAmount);
  }

  const refund = Math.round((booking.heldAmount - finalAmount) * 100) / 100;

  const updated = await prisma.booking.update({
    where: { id: booking.id },
    data: { bookingStatus: status, finalAmount, totalAmount: finalAmount, kwhDelivered, endedAt: new Date() },
  });

  const station = await prisma.station.update({
    where: { id: booking.stationId },
    data: { isAvailable: true },
  });

  if (refund > 0) {
    await prisma.driverProfile.update({
      where: { userId: booking.driverId },
      data: { walletBalance: { increment: refund } },
    });
    await prisma.walletTransaction.create({
      data: { userId: booking.driverId, amount: refund, type: 'REFUND', bookingId: booking.id },
    });
  }

  broadcastBookingUpdate(booking.id, {
    bookingStatus: updated.bookingStatus,
    kwhDelivered: updated.kwhDelivered,
    finalAmount: updated.finalAmount,
  });

  if (status === 'COMPLETED') {
    notifyUser(
      booking.driverId,
      'Charging complete',
      `${station.stationName}: ${kwhDelivered.toFixed(2)} kWh delivered, final bill ₹${finalAmount.toFixed(2)}.`,
      { type: 'SESSION_COMPLETE', bookingId: booking.id },
    ).catch((err) => console.error('[notifications] session-complete notify failed', err));
  }
  // Either way (completed or cancelled) the charger just freed up — page whoever's next in line.
  notifyNextInQueue(station.id, station.stationName).catch((err) =>
    console.error('[notifications] next-in-queue notify failed', err),
  );

  return updated;
}

/**
 * Called on every OCPP MeterValues tick for a station. Updates the running
 * total and auto-completes the session once the driver's chosen target
 * (time budget or money budget) is reached.
 */
export async function recordMeterReading(stationId: string, cumulativeKwh: number) {
  const booking = await prisma.booking.findFirst({
    where: { stationId, bookingStatus: 'ACTIVE' },
    orderBy: { startedAt: 'desc' },
  });
  if (!booking) return;

  await prisma.booking.update({ where: { id: booking.id }, data: { kwhDelivered: cumulativeKwh } });

  broadcastBookingUpdate(booking.id, {
    bookingStatus: 'ACTIVE',
    kwhDelivered: cumulativeKwh,
    runningCost: Math.round(cumulativeKwh * booking.pricePerKwh * 100) / 100,
  });

  const elapsedMinutes = (Date.now() - booking.startedAt.getTime()) / 60000;
  const targetReached =
    (booking.chargingMode === 'DURATION' && booking.targetMinutes !== null && elapsedMinutes >= booking.targetMinutes) ||
    (booking.chargingMode === 'AMOUNT' && cumulativeKwh * booking.pricePerKwh >= (booking.targetAmount ?? Infinity));

  if (targetReached) {
    await finalizeSession(booking.id, 'COMPLETED', cumulativeKwh);
    console.log(`[Session] Auto-completed booking ${booking.id} — target reached (${booking.chargingMode})`);
  }
}
