import type { Station, Booking } from '@prisma/client';

/** Shapes a DB Station row into the ApiStation JSON the Android app expects. */
export function serializeStation(
  s: Station,
  extra?: { distance?: number },
) {
  return {
    id: s.id,
    hostId: s.hostId,
    stationName: s.stationName,
    address: s.address,
    pricePerKwh: s.pricePerKwh,
    isAvailable: s.isAvailable,
    chargerType: s.chargerType,
    powerKw: s.powerKw,
    latitude: s.latitude,
    longitude: s.longitude,
    imageUrl: s.imageUrl,
    ...(extra?.distance !== undefined ? { distance: extra.distance } : {}),
  };
}

/**
 * Shapes a DB Booking (charging session) row into JSON. `selectedKwh` in the
 * existing ApiBooking DTO is repurposed to carry live/actual kWh delivered
 * (there's no upfront kWh selection anymore); the chargingMode, target
 * fields, and kWh fields below are additive — Moshi ignores unknown JSON
 * keys, so this is safe to send even before the Kotlin DTO picks them up.
 */
export function serializeBooking(b: Booking, stationName?: string) {
  return {
    id: b.id,
    driverId: b.driverId,
    stationId: b.stationId,
    stationName: stationName ?? null,
    selectedKwh: b.kwhDelivered,
    pricePerKwh: b.pricePerKwh,
    totalAmount: b.finalAmount ?? b.totalAmount,
    bookingStatus: b.bookingStatus,
    createdAt: b.createdAt.toISOString(),
    chargingMode: b.chargingMode,
    targetMinutes: b.targetMinutes,
    targetAmount: b.targetAmount,
    heldAmount: b.heldAmount,
    kwhDelivered: b.kwhDelivered,
    finalAmount: b.finalAmount,
    startedAt: b.startedAt.toISOString(),
    endedAt: b.endedAt ? b.endedAt.toISOString() : null,
  };
}
