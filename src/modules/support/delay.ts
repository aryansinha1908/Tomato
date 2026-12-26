import { FIND_RIDER_S, HANDOVER_S, REACH_RESTAURANT_S, rideS, secondsFor, type Trip } from '../orders/eta.js';

export const DELAY_REASONS = [
  'NOT_LATE',
  'RESTAURANT_SLOW',
  'FOOD_LOST',
  'NO_RIDER_AVAILABLE',
  'OFFERS_IGNORED',
  'OFFERS_DECLINED',
  'RIDER_GAVE_BACK',
  'RIDER_SLOW',
  'RIDER_OFFLINE',
] as const;
export type DelayReason = (typeof DELAY_REASONS)[number];

export type Journey = Trip & { promised_at: Date | null; delivered_at: Date | null };
type Observed = {
  expectedAt: number | null; // when it arrived, or our current estimate, in ms
  // How long the food waited for riders who didn't answer, who said no, and who took it and gave it back.
  ignoredS: number;
  declinedS: number;
  givenBackS: number;
  foodLost: boolean; // a rider vanished with it, so it is cooked again
  riderSilent: boolean;
  riderStartM: number; // how far from the restaurant the rider was when we asked them
};

const longest = (stages: [DelayReason, number][]) => stages.reduce((worst, stage) => (stage[1] > worst[1] ? stage : worst));

const GRACE_S = 2 * 60; // this close to the promise still counts as on time

/**
 * How late the order is or will be, and why: the stage that took the longest beyond its plan.
 * Plain code, not AI, so the same facts always give the same reason. New facts can change it: a silent rider
 * who delivers after all was slow.
 */
export function classifyDelay(order: Journey, seen: Observed, now = Date.now()): { lateS: number; reason: DelayReason } {
  const lateS = order.promised_at && seen.expectedAt ? (seen.expectedAt - order.promised_at.getTime()) / 1000 : 0;
  if (lateS < GRACE_S) return { lateS: Math.max(0, lateS), reason: 'NOT_LATE' };

  // How far a stage went over its plan. One that is still going on is measured until now.
  // `now` is when it ended, if it was cancelled.
  const over = (from: Date | null, to: Date | null, planS: number) =>
    from ? Math.max(0, ((to?.getTime() ?? now) - from.getTime()) / 1000 - planS) : 0;

  const waitedS = over(order.ready_at, order.assigned_at, 0);
  // If none of the three explains half of the wait, there simply was nobody to ask.
  const waits: [DelayReason, number][] = [
    ['NO_RIDER_AVAILABLE', waitedS / 2],
    ['RIDER_GAVE_BACK', seen.givenBackS],
    ['OFFERS_IGNORED', seen.ignoredS],
    ['OFFERS_DECLINED', seen.declinedS],
  ];
  const waiting = longest(waits)[0];
  const riding: DelayReason = seen.riderSilent ? 'RIDER_OFFLINE' : 'RIDER_SLOW';
  // A rider who starts far away needs longer. That isn't their fault: nobody closer was free.
  const reachS = Math.max(REACH_RESTAURANT_S, secondsFor(seen.riderStartM));
  const farS = reachS - REACH_RESTAURANT_S;
  const stages: [DelayReason, number][] = [
    ['RESTAURANT_SLOW', over(order.accepted_at, order.ready_at, order.prep_minutes * 60)],
    [waiting, over(order.ready_at, order.assigned_at, FIND_RIDER_S) + farS],
    [riding, over(order.assigned_at, order.picked_up_at, reachS) +
      over(order.picked_up_at, order.delivered_at, rideS(order.pickup, order.drop) + HANDOVER_S)],
  ];
  if (seen.foodLost) return { lateS, reason: 'FOOD_LOST' }; // whatever else went wrong, this took longer
  const [reason, lost] = longest(stages);
  if (lost > 0) return { lateS, reason };
  // No stage is over its plan yet, but we already expect to be late, as with a rider who starts far away.
  return { lateS, reason: order.assigned_at ? riding : order.ready_at ? waiting : 'RESTAURANT_SLOW' };
}
