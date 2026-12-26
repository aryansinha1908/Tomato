import type { OrderStatus } from './order.schema.js';

type Point = { lat: number; lng: number };
export type Trip = {
  status: OrderStatus;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  prep_minutes: number;
  pickup: Point;
  drop: Point;
};
type Rider = Point & { stop?: { since: number } }; // since when they have been standing still

// Rough on purpose: a straight line, made 30% longer for real roads, at a steady 25 km/h.
const ROAD_FACTOR = 1.3;
const METRES_PER_S = 25_000 / 3600;
export const secondsFor = (metres: number) => (metres * ROAD_FACTOR) / METRES_PER_S;

/** Riders this close to the restaurant are asked first. Later the search gets wider, see dispatch. */
export const FIRST_SEARCH_KM = 3;

// The plan for each stage. The rider's way assumes the edge of the first search: with a rider who happens
// to be next door, the food comes early. With one from the edge it is still on time.
export const FIND_RIDER_S = 2 * 60;
export const REACH_RESTAURANT_S = secondsFor(FIRST_SEARCH_KM * 1000);
export const HANDOVER_S = 2 * 60; // parking, stairs, finding the door
const AT_LEAST_S = 60;

export function metresBetween(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

export const rideS = (from: Point, to: Point) => secondsFor(metresBetween(from, to));

/**
 * What is left of a stage we get no news about. First the rest of its plan. Once it is over that, we expect
 * it to take as long again as it is late already: after an hour without a rider, "2 more minutes" is a lie.
 */
function stillS(planS: number, since: Date | null, now: number): number {
  const passedS = since ? (now - since.getTime()) / 1000 : 0;
  return Math.max(AT_LEAST_S, Math.abs(planS - passedS));
}

/** A rider who has been standing for longer than a handover takes is stuck or waiting. We expect that long again. */
function standingS(trip: Trip, rider: Rider, now: number): number {
  const since = Math.max(rider.stop?.since ?? now, trip.assigned_at?.getTime() ?? 0, trip.picked_up_at?.getTime() ?? 0);
  return Math.max(0, (now - since) / 1000 - HANDOVER_S);
}

/**
 * Seconds until the food arrives, or null once it has arrived or was cancelled.
 * `rider` is the assigned rider's position, or null if there is no rider or we don't know where they are.
 */
export function secondsLeft(trip: Trip, rider: Rider | null, now = Date.now()): number | null {
  if (trip.status === 'DELIVERED' || trip.status === 'CANCELLED') return null;
  const lastLeg = rideS(trip.pickup, trip.drop) + HANDOVER_S;
  if (trip.status === 'PICKED_UP') {
    return rider ? rideS(rider, trip.drop) + HANDOVER_S + standingS(trip, rider, now) : stillS(lastLeg, trip.picked_up_at, now);
  }
  if (rider) return rideS(rider, trip.pickup) + standingS(trip, rider, now) + lastLeg;
  if (trip.assigned_at) return stillS(REACH_RESTAURANT_S, trip.assigned_at, now) + lastLeg;
  if (trip.status === 'READY') return stillS(FIND_RIDER_S, trip.ready_at, now) + REACH_RESTAURANT_S + lastLeg;
  return stillS(trip.prep_minutes * 60, trip.accepted_at, now) + FIND_RIDER_S + REACH_RESTAURANT_S + lastLeg;
}
