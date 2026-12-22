import type { Facts } from './facts.js';

/** The answer without AI. Also what we fall back to when the AI fails or says something untrue. */
export function templateAnswer(f: Facts, { sayWhich = false } = {}): string {
  const parts = [f.situation];
  // We chose the order, and the customer may have meant another one. So say which one this is about.
  if (sayWhich) parts.unshift(`About your order from ${f.restaurant} (${f.items}), ${f.timeline[0]}:`);
  if (f.food_arrives_in) parts.push(`It should arrive in about ${f.food_arrives_in}.`);
  if (f.late_by) {
    parts.push(f.status === 'DELIVERED' ? `It arrived ${f.late_by} later than promised.` : `That is ${f.late_by} later than promised.`);
    parts.push(f.why_late!);
  } else if (f.food_arrives_in || f.status === 'DELIVERED') {
    parts.push('That is within the time we promised.');
  }
  return parts.join(' ');
}

// ---------- checking what the AI wrote ----------

// `step`: something that happens to every order in the end, so "will be delivered" is fine at any time.
// For the rest the future counts too: "you'll get a refund" is a promise we can't make.
type Claim = { says: RegExp; step?: true; isTrue: (f: Facts) => boolean };
const is = (...statuses: Facts['status'][]) => (f: Facts) => statuses.includes(f.status);

// What an answer can claim, and when that is true. The past stays true: a delivered order was also ready.
const claims: Claim[] = [
  { says: /\b(delivered|arrived|dropped off)\b/, step: true, isTrue: is('DELIVERED') },
  { says: /\bcancell?ed\b/, isTrue: is('CANCELLED') },
  { says: /\b(picked (it |the food |the order |your (food |order )?)?up|collected)\b/, step: true, isTrue: is('PICKED_UP', 'DELIVERED') },
  { says: /\b(out for delivery|en route|on (its|the|his|her|their) way)\b(?! to (the restaurant|pick|collect|get))/, step: true, isTrue: is('PICKED_UP') },
  { says: /\bon (its|the|his|her|their) way to (the restaurant|pick|collect|get)/, step: true, isTrue: (f) => f.status === 'READY' && f.has_rider },
  { says: /\b(looking|searching) for (a|another) rider\b|\bfinding (you )?a rider\b/, isTrue: (f) => f.status === 'READY' && !f.has_rider },
  { says: /\b(rider|driver) (has been |have been |was |is )?(assigned|found)\b/, step: true, isTrue: (f) => f.has_rider },
  { says: /\bready\b/, step: true, isTrue: is('READY', 'PICKED_UP', 'DELIVERED') },
  { says: /\b(preparing|being prepared|cooking|being cooked|being made)\b/, step: true, isTrue: is('ACCEPTED') },
  { says: /\bwaiting for (the|your) payment\b/, isTrue: is('PLACED') },
  { says: /\b(late|later than|delay|delayed|behind schedule)\b/, isTrue: (f) => f.late_by !== null },
  { says: /\b(on time|on schedule|within the time)\b/, isTrue: (f) => f.late_by === null },
  { says: /\b(refund(ed)?|voucher|coupon|compensation|discount|free of charge)\b/, isTrue: (f) => f.refund_due },
];

// "not ready yet" claims nothing. Only the few words just before count, so "Don't worry, your order
// was delivered" is still a claim.
const DENIED = /(\b(not|never|no|nor|cannot|without|unable)|n't)$/;
const STILL_TO_COME = /(\b(will|be|to|should|once|until|when|before|after|if|getting)|'ll)$/;
function claimed(sentence: string, { says, step }: Claim): boolean {
  for (const match of sentence.matchAll(new RegExp(says, 'g'))) {
    const before = sentence.slice(0, match.index).trim().split(/\s+/).slice(-4);
    if (!before.some((word) => DENIED.test(word) || (step && STILL_TO_COME.test(word)))) return true;
  }
  return false;
}

const SPELLED_TIME = /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|half|quarter|few|couple|several)\b[\w\s-]{0,12}\b(minute|hour|day)/;

/** Why this answer can't be sent, or null if it says nothing the facts don't. Unsure means no: the template is always right. */
export function findUntruth(answer: string, facts: Facts): string | null {
  if (!answer || answer.length > 700) return 'empty or too long';
  if (/[^\P{L}\p{Script=Latin}]/u.test(answer)) return 'not in English, so it cannot be checked';

  if (/[_`{}]|\btools?\b/i.test(answer)) return 'mentions how we work inside';

  const text = answer.toLowerCase().replaceAll('’', "'");
  const known = new Set(JSON.stringify(facts).match(/\d+/g));
  const invented = (text.match(/\d+/g) ?? []).find((n) => !known.has(n));
  if (invented) return `the number ${invented} is not in the facts`;
  if (SPELLED_TIME.test(text)) return 'a time in words, which cannot be checked';

  for (const sentence of text.split(/[.!?;\n]+/)) {
    const lie = claims.find((c) => !c.isTrue(facts) && claimed(sentence, c));
    if (lie) return `claims ${lie.says.source}, but the order is ${facts.status}`;
  }
  return null;
}
