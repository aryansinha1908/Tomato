import type { OrderStatus } from './order.schema.js';

type Point = { lat: number; lng: number };
export type Trip = {
  status: OrderStatus;
  accepted_at: Date | null;
  prep_minutes: number;
  pickup: Point;
  drop: Point;
};

// Rough on purpose: a straight line, made 30% longer for real roads, at a steady 25 km/h.
const ROAD_FACTOR = 1.3;
const METRES_PER_S = 25_000 / 3600;
export const FIND_RIDER_S = 2 * 60;
export const REACH_RESTAURANT_S = 3 * 60; // a guess, until we know who the rider is and where
export const HANDOVER_S = 2 * 60; // parking, stairs, finding the door
const ALMOST_READY_S = 60; // the kitchen is late: assume one more minute, for as long as it takes

export function metresBetween(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

export const rideS = (from: Point, to: Point) => (metresBetween(from, to) * ROAD_FACTOR) / METRES_PER_S;

function cookingS(trip: Trip, now: number): number {
  if (trip.status === 'READY') return 0;
  const prep = trip.prep_minutes * 60;
  if (!trip.accepted_at) return prep;
  return Math.max(ALMOST_READY_S, prep - (now - trip.accepted_at.getTime()) / 1000);
}

/**
 * Seconds until the food arrives, or null once it has arrived or was cancelled.
 * `rider` is the assigned rider's position, or null if there is no rider or we don't know where they are.
 */
export function secondsLeft(trip: Trip, rider: Point | null, now = Date.now()): number | null {
  if (trip.status === 'DELIVERED' || trip.status === 'CANCELLED') return null;
  if (trip.status === 'PICKED_UP') return rideS(rider ?? trip.pickup, trip.drop) + HANDOVER_S;
  const toPickup = rider ? rideS(rider, trip.pickup) : FIND_RIDER_S + REACH_RESTAURANT_S;
  return cookingS(trip, now) + toPickup + rideS(trip.pickup, trip.drop) + HANDOVER_S;
}
