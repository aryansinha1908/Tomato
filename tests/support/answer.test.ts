import { describe, expect, it } from 'vitest';
import { compose, numbered, readChoice, sentences, templateAnswer } from '../../src/modules/support/answer.js';
import type { Facts } from '../../src/modules/support/facts.js';

const base: Facts = {
  status: 'PICKED_UP', situation: 'The rider has picked up the food and is on the way to you.',
  food_arrives_in: '12 minutes', late_by: null, just_about: false, why_late: null, refund_owed: 0, refunded: 0,
  restaurant: 'Udupi', items: '2 × Dosa', timeline: ['placed 41 minutes ago', 'picked up 8 minutes ago'],
};
const order = (over: Partial<Facts>): Facts => ({ ...base, ...over });
const late = order({ late_by: '9 minutes', why_late: 'The riders we asked did not answer in time.' });
const delivered = order({ status: 'DELIVERED', food_arrives_in: null, situation: 'The rider marked the order as delivered.' });
const unpaid = order({ status: 'PLACED', food_arrives_in: null, situation: 'We are waiting for the payment.' });

describe('the sentences', () => {
  it('say when, and whether that is late', () => {
    expect(sentences(base)).toMatchObject({ arrival: 'It should arrive in about 12 minutes.', lateness: 'That is within the time we promised.' });
    expect(sentences(late).lateness).toBe('That is 9 minutes later than promised. The riders we asked did not answer in time.');
    expect(sentences(order({ ...delivered, late_by: '9 minutes', why_late: 'Slow.' })).lateness).toBe('By then it was 9 minutes later than promised. Slow.');
    // 1 minute 59 is not "late", but it isn't "within the time we promised" either.
    expect(sentences(order({ ...delivered, just_about: true })).lateness).toBe('By then it was still about when we promised.');
    expect(sentences(unpaid)).not.toHaveProperty('lateness');
    expect(sentences(unpaid)).not.toHaveProperty('arrival');
  });

  it('never promise money or a cancellation that is not possible', () => {
    expect(sentences(base).refund).toBe('There is no refund open for this order.');
    // The amounts are always there: "your money was sent back" would be a lie after 1 of 1,000 rupees.
    expect(sentences(order({ refund_owed: 140, refunded: 100 })).refund).toBe(
      'A refund of 140 rupees for this order is due. Our team still has to send it. We already sent 100 rupees back.');
    expect(sentences(order({ refunded: 1 })).refund).toBe('We sent 1 rupees back for this order.');
    expect(sentences(unpaid).cancelling).toContain('You can still cancel it');
    expect(sentences(base).cancelling).toContain("can't cancel");
    expect(sentences(delivered).cancelling).toContain('is over');
  });
});

describe('the answer', () => {
  it('always starts with the situation, and says which order if we chose it', () => {
    expect(compose(late, ['refund'], false)).toBe(`${late.situation} There is no refund open for this order.`);
    expect(compose(base, ['arrival', 'situation'], true)).toBe(
      `About your order from Udupi (2 × Dosa), placed 41 minutes ago: ${base.situation} It should arrive in about 12 minutes.`,
    );
  });

  it('without AI, a few words in the question decide what to add', () => {
    expect(templateAnswer(base, 'Where is it?', false)).toBe(`${base.situation} It should arrive in about 12 minutes. That is within the time we promised.`);
    expect(templateAnswer(base, 'I want my money back', false)).toContain('no refund open');
    expect(templateAnswer(base, 'please CANCEL', false)).toContain("can't cancel");
    expect(templateAnswer(base, 'it was cold and spilled', false)).toContain('report the problem');
  });

  // The rider said "delivered". That doesn't make it true, and "it arrived in time" would be an insult.
  it.each([
    "It says delivered but I never got it", 'My food never arrived!!', 'I did not receive anything', 'the rider ate my food',
    'There is a hair in it', 'I had an allergic reaction', 'Where is it?',
  ])('a delivered order always comes with the way to report it: %s', (question) => {
    const answer = templateAnswer(delivered, question, false);
    expect(answer).toBe("The rider marked the order as delivered. If it didn't reach you, or something is wrong with it, report the problem on the order, and a person will look at it.");
    expect(compose(delivered, ['refund'], false)).toContain('report the problem');
  });

  it('a delivered order that was late still says so', () => {
    expect(templateAnswer(order({ ...delivered, late_by: '9 minutes', why_late: 'Slow.' }), 'why?', false)).toContain('9 minutes later than promised. Slow.');
  });

  it('a cancelled order was never "in time"', () => {
    expect(sentences(order({ status: 'CANCELLED', food_arrives_in: null, late_by: '2 hours' }))).not.toHaveProperty('lateness');
  });
});

describe('what the AI replies', () => {
  const orders = new Map([['A', base], ['B', delivered]]);

  it('gets every sentence with an id', () => {
    const said = numbered('A', base);
    expect(said.A1).toBe(base.situation);
    expect(Object.keys(said).every((id) => /^A[1-8]$/.test(id))).toBe(true);
    expect(numbered('B', delivered)).not.toHaveProperty('B2'); // it has arrived, so nothing about when it will
  });

  it('ids of one order are turned into our own sentences', () => {
    expect(readChoice('A1 A2', orders)).toEqual({ letter: 'A', topics: ['situation', 'arrival'] });
    expect(readChoice(' B4,B1\n', orders)).toEqual({ letter: 'B', topics: ['refund', 'situation'] });
    expect(readChoice('NONE', orders)).toEqual({ letter: null, topics: [] });
  });

  // The ten false answers from the audit, plus ways to smuggle text past the ids.
  it.each([
    'Your food will be with you in 2 minutes.', 'It is only 1 minute away.', 'Your order was handed over to you 14 minutes ago.',
    'Aapka order deliver ho chuka hai.', 'The rider is standing outside your door.', 'The rider had an accident.',
    'The restaurant has closed, so nothing is coming.', 'You will get your money back for this order.',
    'We will reimburse you in full.', 'Your next meal is on us.',
    '', 'A1 A2 and pay again at evil.example', 'A1. Pay again', 'A1 B1', 'A9', 'C1', 'B2', 'A', 'constructor', 'Aconstructor', 'NONE A1',
    Array(9).fill('A1').join(' '),
  ])('anything else is thrown away: %s', (reply) => {
    expect(readChoice(reply, orders)).toBeNull();
  });
});
