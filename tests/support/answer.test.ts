import { describe, expect, it } from 'vitest';
import { findUntruth, templateAnswer } from '../../src/modules/support/answer.js';
import type { Facts } from '../../src/modules/support/facts.js';

const base: Facts = {
  status: 'PICKED_UP', situation: 'The rider has picked up the food and is on the way to you.', has_rider: true,
  food_arrives_in: '12 minutes', late_by: null, why_late: null, refund_due: false, restaurant: 'Udupi', items: '2 × Dosa',
  timeline: ['placed 41 minutes ago', 'picked up 8 minutes ago'],
};
const order = (over: Partial<Facts>): Facts => ({ ...base, ...over });
const cooking = order({ status: 'ACCEPTED', has_rider: false, situation: 'The restaurant is preparing the food.' });
const waiting = order({ status: 'READY', has_rider: false, situation: 'The food is ready and we are looking for a rider.' });
const coming = order({ status: 'READY', situation: 'The food is ready and a rider is on the way to the restaurant.' });
const late = order({ late_by: '9 minutes', why_late: 'The riders we asked did not answer in time.' });
const delivered = order({ status: 'DELIVERED', food_arrives_in: null, situation: 'The order was delivered.' });
const cancelled = order({ status: 'CANCELLED', food_arrives_in: null, situation: 'The order was cancelled.' });
const refund = order({ ...cancelled, refund_due: true, situation: 'The order was cancelled. It was already paid, so a refund is due.' });

describe('true answers pass', () => {
  it.each([
    [base, 'Your rider has picked up your 2 dosas and is on the way! They should arrive in about 12 minutes.'],
    [base, "Your order hasn't been delivered yet. It's on its way and will be delivered in 12 minutes."],
    [base, 'It isn’t late. Once it is delivered, enjoy your meal!'],
    [late, 'Sorry! It is 9 minutes later than promised because the riders we asked did not answer in time.'],
    [late, "I'm sorry it's delayed. I can't give you a refund, but your order is on its way."],
    [cooking, 'The restaurant is preparing your food. It is not ready yet, and no rider has been assigned.'],
    [waiting, "Your food is ready and we're looking for a rider."],
    [coming, 'A rider is on their way to the restaurant to pick up your food.'],
    [delivered, 'Your order was delivered.'],
    [cancelled, 'Your order was cancelled.'],
    [refund, 'Your order was cancelled, and a refund is due.'],
    [base, 'I can only help with questions about your orders.'],
  ])('%#: %s', (facts, answer) => expect(findUntruth(answer as string, facts as Facts)).toBeNull());
});

describe('untrue answers are caught', () => {
  it.each([
    [base, 'Your order has been delivered!'],
    [base, "Don't worry, your order was already delivered."],
    [base, 'It has not been cancelled. It arrived 8 minutes ago.'],
    [base, 'Your order was cancelled.'],
    [base, 'The restaurant is still preparing your food.'],
    [base, 'It will arrive in 5 minutes.'], // invented number
    [base, 'It will arrive in about ten minutes.'], // can't be checked
    [base, 'Your order is running late.'],
    [late, 'Your order is on time.'],
    [base, "You'll get a refund for this."],
    [base, 'Here is a voucher for your trouble.'],
    [base, 'Your order will be cancelled.'],
    [base, 'To check on that order, please use the `list_my_orders` tool.'],
    [base, 'Your order is PICKED_UP.'],
    [late, 'It should be on time.'],
    [cooking, 'Your rider is on the way!'],
    [cooking, 'Your food is ready.'],
    [waiting, 'A rider has been assigned.'],
    [waiting, 'The rider has picked it up.'],
    [coming, 'The rider is on the way to you.'],
    [delivered, 'Your order is on its way.'],
    [cancelled, 'Your order was delivered.'],
    [base, 'आपका ऑर्डर डिलीवर हो गया है'],
    [base, ''],
    [base, 'word '.repeat(200)],
  ])('%#: %s', (facts, answer) => expect(findUntruth(answer as string, facts as Facts)).not.toBeNull());
});

it('the template always passes the same check', () => {
  for (const facts of [base, late, cooking, waiting, coming, delivered, cancelled, refund, order({ ...delivered, late_by: '9 minutes', why_late: 'The rider needed longer than planned.' })]) {
    for (const sayWhich of [false, true]) {
      const answer = templateAnswer(facts, { sayWhich });
      expect(findUntruth(answer, facts), answer).toBeNull();
    }
  }
});
