/**
 * Telegram keeps a point on a grid of its own: test points came back 0.5 and 1.6 meters from where they
 * were sent. A delivered point within this many meters of the approved one is the approved point.
 */
export const GEO_TOLERANCE_METERS = 5;

/** Meters between two points that lie close to each other. */
export function metersBetween(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const radians = Math.PI / 180;
  // The shorter way round, so that two points on either side of the 180th meridian are neighbours.
  const turn = ((b.lon - a.lon + 540) % 360) - 180;
  return Math.hypot(turn * radians * Math.cos(((a.lat + b.lat) / 2) * radians), (b.lat - a.lat) * radians) * 6_371_000;
}
