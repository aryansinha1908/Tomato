import { describe, expect, it } from 'vitest';
import { metresBetween, secondsLeft, type Trip } from '../../src/modules/orders/eta.js';

const now = Date.parse('2026-01-01T12:00:00Z');
const minutesAgo = (m: number) => new Date(now - m * 60_000);
const north = (km: number) => ({ lat: 12.97 + km / 111.195, lng: 77.59 });
// The customer is 2 km from the restaurant: 2 km × 1.3 ÷ 25 km/h = 374 s.
const trip = (over: Partial<Trip> = {}): Trip => ({
  status: 'ACCEPTED', accepted_at: minutesAgo(0), ready_at: null, assigned_at: null, picked_up_at: null, prep_minutes: 15, pickup: north(0), drop: north(2), ...over,
});
const RIDE = 374;
const HANDOVER = 120;
const FIND = 120 + 562; // 2 minutes to find a rider, who may be 3 km away
const near = (seconds: number | null, expected: number) => expect(Math.abs(seconds! - expected)).toBeLessThan(2);

it('measures distance', () => {
  expect(Math.round(metresBetween(north(0), north(2)) / 10)).toBe(200);
  // Bangalore to Mumbai is about 845 km in a straight line.
  expect(metresBetween({ lat: 12.9716, lng: 77.5946 }, { lat: 19.076, lng: 72.8777 }) / 1000).toBeCloseTo(845, -1);
});

describe('time left', () => {
  it('counts the prep time down', () => {
    near(secondsLeft(trip(), null, now), 900 + FIND + RIDE + HANDOVER);
    near(secondsLeft(trip({ accepted_at: minutesAgo(10) }), null, now), 300 + FIND + RIDE + HANDOVER);
  });
  it('once a stage is over its plan, it is expected to take as long again as it is late', () => {
    const REST = FIND + RIDE + HANDOVER;
    near(secondsLeft(trip({ accepted_at: minutesAgo(15) }), null, now), 60 + REST);
    near(secondsLeft(trip({ accepted_at: minutesAgo(60) }), null, now), 45 * 60 + REST);
    // Without a rider for two days, it isn't "about 12 minutes".
    near(secondsLeft(trip({ status: 'READY', ready_at: minutesAgo(2880) }), null, now), (2880 - 2) * 60 + 562 + RIDE + HANDOVER);
  });
  it('a silent rider doesn\'t send the food back to the restaurant', () => {
    const riding = trip({ status: 'PICKED_UP', picked_up_at: minutesAgo(5) });
    near(secondsLeft(riding, null, now), RIDE + HANDOVER - 300);
    const coming = trip({ status: 'READY', ready_at: minutesAgo(8), assigned_at: minutesAgo(4) });
    near(secondsLeft(coming, null, now), 562 - 240 + RIDE + HANDOVER);
  });
  it('before payment, the whole prep time is ahead', () => {
    near(secondsLeft(trip({ status: 'PLACED', accepted_at: null }), null, now), 900 + FIND + RIDE + HANDOVER);
  });
  it('once ready, only riding is left, and it falls as the rider gets closer', () => {
    near(secondsLeft(trip({ status: 'READY' }), null, now), FIND + RIDE + HANDOVER);
    near(secondsLeft(trip({ status: 'READY' }), north(-2), now), RIDE + RIDE + HANDOVER);
    near(secondsLeft(trip({ status: 'READY' }), north(0), now), RIDE + HANDOVER);
  });
  it('after pickup, from the rider to the customer', () => {
    near(secondsLeft(trip({ status: 'PICKED_UP' }), north(0), now), RIDE + HANDOVER);
    near(secondsLeft(trip({ status: 'PICKED_UP' }), north(1), now), RIDE / 2 + HANDOVER);
    near(secondsLeft(trip({ status: 'PICKED_UP' }), null, now), RIDE + HANDOVER); // position unknown
  });
  it('there is none when it is over', () => {
    expect(secondsLeft(trip({ status: 'DELIVERED' }), north(2), now)).toBeNull();
    expect(secondsLeft(trip({ status: 'CANCELLED' }), null, now)).toBeNull();
  });
});
