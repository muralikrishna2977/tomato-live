export interface Point { lat: number; lng: number }

const rad = (d: number) => (d * Math.PI) / 180;

export function haversineM(a: Point, b: Point): number {
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Streets are longer than straight lines; 1.3 is a common urban detour factor. */
const ROAD_FACTOR = 1.3;
const SPEED_MPS = 22 / 3.6;

export const travelSeconds = (a: Point, b: Point) => (haversineM(a, b) * ROAD_FACTOR) / SPEED_MPS;

/** A point `m` metres from `p` on the given bearing (short distances). */
export function offset(p: Point, m: number, bearing: number): Point {
  const dLat = (m * Math.cos(bearing)) / 111_320;
  const dLng = (m * Math.sin(bearing)) / (111_320 * Math.cos(rad(p.lat)));
  return { lat: p.lat + dLat, lng: p.lng + dLng };
}
