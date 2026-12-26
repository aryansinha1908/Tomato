import { expect, it } from 'vitest';
import { classifyDelay, type Journey } from '../../src/modules/support/delay.js';

// Accepted at minute 0 with 15 minutes of cooking, promised for minute 25. The ride to the customer takes 6 minutes.
const T0 = Date.parse('2026-01-01T12:00:00Z');
const at = (minute: number | null) => (minute === null ? null : new Date(T0 + minute * 60_000));
type Times = { ready?: number; assigned?: number; picked?: number; delivered?: number };

function classify(
  { ready, assigned, picked, delivered }: Times,
  seen: { now?: number; expected?: number; ignoredMin?: number; declinedMin?: number; givenBackMin?: number; foodLost?: boolean; riderSilent?: boolean; startM?: number } = {},
) {
  const { now = 60, ignoredMin = 0, declinedMin = 0, givenBackMin = 0, foodLost = false, riderSilent = false, startM = 0 } = seen;
  const expected = seen.expected ?? delivered ?? now;
  const order: Journey = {
    status: delivered ? 'DELIVERED' : picked ? 'PICKED_UP' : ready ? 'READY' : 'ACCEPTED',
    prep_minutes: 15, pickup: { lat: 12.97, lng: 77.59 }, drop: { lat: 12.988, lng: 77.59 },
    accepted_at: at(0), promised_at: at(25), ready_at: at(ready ?? null), assigned_at: at(assigned ?? null),
    picked_up_at: at(picked ?? null), delivered_at: at(delivered ?? null),
  };
  const observed = {
    expectedAt: T0 + expected * 60_000, ignoredS: ignoredMin * 60, declinedS: declinedMin * 60, givenBackS: givenBackMin * 60,
    foodLost, riderSilent, riderStartM: startM,
  };
  const { lateS, reason } = classifyDelay(order, observed, T0 + now * 60_000);
  return `${reason} ${Math.round(lateS / 60)}`;
}

it.each([
  ['on time', { ready: 15, assigned: 16, picked: 18, delivered: 24 }, {}, 'NOT_LATE 0'],
  ['one minute over still counts as on time', { ready: 15, assigned: 16, picked: 18, delivered: 26 }, {}, 'NOT_LATE 1'],
  ['on time overall, although the kitchen was slow', { ready: 17, assigned: 17, picked: 18, delivered: 24 }, {}, 'NOT_LATE 0'],
  ['still cooking after 35 minutes', {}, { now: 35, expected: 45 }, 'RESTAURANT_SLOW 20'],
  ['slow kitchen, delivered since', { ready: 40, assigned: 41, picked: 43, delivered: 50 }, {}, 'RESTAURANT_SLOW 25'],
  ['nobody was free', { ready: 15, assigned: 40, picked: 42, delivered: 48 }, {}, 'NO_RIDER_AVAILABLE 23'],
  ['nobody is free, still waiting', { ready: 15 }, { now: 30, expected: 41 }, 'NO_RIDER_AVAILABLE 16'],
  ['riders ignored it for most of the wait', { ready: 15, assigned: 40, picked: 42, delivered: 48 }, { ignoredMin: 20 }, 'OFFERS_IGNORED 23'],
  ['one ignored offer in a long wait is not the reason', { ready: 15, assigned: 40, picked: 42, delivered: 48 }, { ignoredMin: 0.5 }, 'NO_RIDER_AVAILABLE 23'],
  ['riders were near, but all said no', { ready: 15, assigned: 25, picked: 27, delivered: 33 }, { declinedMin: 8 }, 'OFFERS_DECLINED 8'],
  ['a rider kept it for 40 minutes and gave it back', { ready: 15, assigned: 56, picked: 58, delivered: 64 }, { givenBackMin: 40 }, 'RIDER_GAVE_BACK 39'],
  ['a rider vanished with the food', { ready: 40, assigned: 41, picked: 43, delivered: 50 }, { foodLost: true }, 'FOOD_LOST 25'],
  ['slow to reach the restaurant', { ready: 15, assigned: 16, picked: 40, delivered: 46 }, {}, 'RIDER_SLOW 21'],
  ['slow to reach the customer', { ready: 15, assigned: 16, picked: 18, delivered: 50 }, {}, 'RIDER_SLOW 25'],
  ['the rider went silent', { ready: 15, assigned: 16, picked: 18 }, { now: 50, expected: 55, riderSilent: true }, 'RIDER_OFFLINE 30'],
  ['the worst of several slow stages wins', { ready: 25, assigned: 45, picked: 50, delivered: 60 }, {}, 'NO_RIDER_AVAILABLE 35'],
  ['the rider starts far away: late before any stage is over its plan', { ready: 15, assigned: 16 }, { now: 17, expected: 35 }, 'RIDER_SLOW 10'],
  ['a rider 9 km away was the nearest: not their fault', { ready: 15, assigned: 16, picked: 44, delivered: 50 }, { startM: 9_000 }, 'NO_RIDER_AVAILABLE 25'],
])('%s', (_, times, seen, expected) => {
  expect(classify(times, seen)).toBe(expected);
});

it('an order without a promise is never late', () => {
  const order = { status: 'PLACED', prep_minutes: 15, accepted_at: null, promised_at: null } as Journey;
  expect(classifyDelay(order, { expectedAt: T0, ignoredS: 0, declinedS: 0, givenBackS: 0, foodLost: false, riderSilent: false, riderStartM: 0 }).reason).toBe('NOT_LATE');
});
