/** Great-circle distance between two lat/lon points, in kilometres. */
export function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/\s+/g, '');
}

function isUniversalSocketType(chargerType: string): boolean {
  const n = normalize(chargerType);
  return (
    n.includes('walloutlet') ||
    n.includes('universalsocket') ||
    n.includes('outlet') ||
    n.includes('socket') ||
    n.includes('type2')
  );
}

function isDcChargerType(chargerType: string): boolean {
  const n = normalize(chargerType);
  return n.includes('dc') || n.includes('ccs') || n.includes('chademo');
}

export interface EvSpec {
  connectors: string[];
  maxACPowerKw: number;
  maxDCPowerKw: number;
}

/**
 * Mirrors the "Compatibility Filtering Logic" from BACKEND_INTEGRATION_DOCS.md §4.4:
 * direct connector match OR BYOC universal-socket match, AND the station's power
 * doesn't exceed what the vehicle can accept on that current type (AC vs DC).
 */
export function isStationCompatible(
  stationChargerType: string,
  stationPowerKw: number,
  ev: EvSpec,
  carryingOwnCharger: boolean,
): boolean {
  const stationTypeNorm = normalize(stationChargerType);

  const directMatch = ev.connectors.some((c) => stationTypeNorm.includes(normalize(c)));
  const byocMatch = carryingOwnCharger && isUniversalSocketType(stationChargerType);

  if (!directMatch && !byocMatch) return false;

  const isDc = isDcChargerType(stationChargerType);
  if (isDc) {
    // BYOC portable chargers throttle safely on DC too, so bypass the power check.
    if (byocMatch) return true;
    return stationPowerKw <= ev.maxDCPowerKw;
  }
  return stationPowerKw <= ev.maxACPowerKw;
}
