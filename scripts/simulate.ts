import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { metresBetween } from '../src/modules/orders/eta.js';
import { sign } from '../src/modules/payments/signature.js';
import type { TrackEvent } from '../src/modules/tracking/tracking.schema.js';
import { readEvents } from './sse.js';

// A busy city in one script: customers, restaurants, riders and the payment provider, using only the
// public API. Needs EVAL_HOOKS_ENABLED=true on the server, and the server's WEBHOOK_SECRET here.
const { values } = parseArgs({
  options: {
    url: { type: 'string', default: `http://localhost:${process.env.PORT || 3000}` },
    riders: { type: 'string', default: '100' },
    orders: { type: 'string', default: '300' },
    minutes: { type: 'string', default: '2' }, // orders are placed evenly over this time
  },
});
const url = values.url.replace(/\/$/, '');
const [RIDERS, ORDERS, PLACING_MS] = [Number(values.riders), Number(values.orders), Number(values.minutes) * 60_000];
const secret = process.env.WEBHOOK_SECRET;
if (!secret) throw new Error('WEBHOOK_SECRET is not set. Add it to .env');

const CAPACITY = 2;
const PING_MS = 5_000;
const POLL_MS = 1_000;
const METRES_PER_S = 200; // 720 km/h, about 30 times faster than a real scooter, so a delivery takes seconds
const DISTRICTS = 5; // restaurants stand in this many places, up to 2 km from the centre
const DRAIN_MS = 180_000; // the longest wait for the last orders: an ignored offer costs 30 s, and some have three in a row
const TRACKED = Math.min(30, ORDERS); // orders whose customer watches the live stream

type Point = { lat: number; lng: number };
type Actor = { id: string; token: string };
type Restaurant = Actor & { place: Point };
const CENTRE = { lat: 12.9716, lng: 77.5946 };
const chance = (p: number) => Math.random() < p;
const around = (p: Point, km: number): Point => {
  const [angle, d] = [Math.random() * 2 * Math.PI, (Math.sqrt(Math.random()) * km) / 111.32];
  return { lat: p.lat + d * Math.cos(angle), lng: p.lng + (d * Math.sin(angle)) / Math.cos((p.lat * Math.PI) / 180) };
};

// ---------- talking to the API ----------

const latency = new Map<string, number[]>();
const unexpected = new Map<string, number>(); // answers that should never happen, by kind
const problem = (what: string) => unexpected.set(what, (unexpected.get(what) ?? 0) + 1);

type Reply = { status: number; body: any };
type Request = { token?: string; json?: unknown; raw?: Buffer<ArrayBuffer>; headers?: Record<string, string> };

/** `ok` lists the statuses we expect. Anything else is counted as a problem. */
async function call(kind: string, method: string, path: string, req: Request, ok: number[]): Promise<Reply> {
  const start = performance.now();
  try {
    const res = await fetch(url + path, {
      method,
      headers: {
        ...((req.json !== undefined || req.raw) && { 'content-type': 'application/json' }),
        ...(req.token && { authorization: `Bearer ${req.token}` }),
        ...req.headers,
      },
      body: req.raw ?? (req.json === undefined ? undefined : JSON.stringify(req.json)),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    latency.set(kind, [...(latency.get(kind) ?? []), performance.now() - start]);
    const body = res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
    if (!ok.includes(res.status)) problem(`${kind}: ${res.status} ${body?.error?.code ?? ''}`.trim());
    return { status: res.status, body };
  } catch (err) {
    problem(`${kind}: no answer (${(err as Error).name})`);
    return { status: 0, body: null };
  }
}

// ---------- what we keep track of ----------

type Order = {
  id: string;
  customer: Actor;
  shop: Point;
  drop: Point;
  readyAt?: number;
  offeredAt?: number;
  deliveredAt?: number;
  riders: Set<string>; // everyone whose accept succeeded. More than one is a double assignment
};
const orders = new Map<string, Order>();
let duplicatesMade = 0;
let overCapacity = 0;
let ignored = 0;
let lateRefused = 0;
let lateAccepted = 0;
const watched = { streams: 0, good: 0, delays: [] as number[] };
let done = false;

type Actors = Record<'riders' | 'restaurants' | 'customers', Actor[]>;
async function create(json: object): Promise<Actors> {
  const { status, body } = await call('create actors', 'POST', '/api/eval/actors', { json: { near: CENTRE, ...json } }, [201]);
  if (status === 201) return body as Actors;
  console.error(`Could not create test users at ${url}: ${status} ${JSON.stringify(body)}`);
  process.exit(1);
}
const { riders, customers } = await create({ riders: RIDERS, customers: 50, rider_capacity: CAPACITY });
// The test hook puts all restaurants of one call in one place, so ask once per place.
const places = [CENTRE, ...Array.from({ length: DISTRICTS - 1 }, () => around(CENTRE, 2))];
const restaurants: Restaurant[] = (
  await Promise.all(places.map(async (place) => (await create({ restaurants: 4, near: place })).restaurants.map((r) => ({ ...r, place }))))
).flat();
const pick = <T>(list: T[]): T => list[Math.floor(Math.random() * list.length)]!;

// ---------- customers, restaurants and the payment provider ----------

async function pay(order: Order, total: number) {
  const raw = Buffer.from(
    JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: total } }),
  );
  const send = () => call('payment', 'POST', '/api/payments/webhook', { raw, headers: { 'x-signature': sign(secret!, raw) } }, [200]);
  await Promise.all(chance(0.1) ? [send(), send(), send()] : [send()]); // providers do repeat themselves
}

async function placeOrder(n: number) {
  const [customer, restaurant] = [pick(customers), pick(restaurants)];
  const drop = around(restaurant.place, 3);
  const request = {
    token: customer.token,
    headers: { 'idempotency-key': randomUUID() },
    json: { restaurant_id: restaurant.id, items: [{ name: 'Dosa', price: 120, qty: 1 + (n % 3) }], drop },
  };
  const place = () => call('place order', 'POST', '/api/orders', request, [201]);
  const replies = await Promise.all(chance(0.1) ? [place(), place()] : [place()]); // an impatient double tap
  const made = replies.filter((r) => r.status === 201).map((r) => r.body);
  if (new Set(made.map((o) => o.id)).size > 1) duplicatesMade++;
  if (!made[0]) return;

  const order: Order = { id: made[0].id, customer, shop: restaurant.place, drop, riders: new Set() };
  orders.set(order.id, order);
  const watching = n < TRACKED ? watch(order) : undefined;
  await pay(order, made[0].total);
  await sleep(1_000 + Math.random() * 6_000); // cooking
  await call('status', 'POST', `/api/orders/${order.id}/status`, { token: restaurant.token, json: { status: 'READY' } }, [200]);
  order.readyAt = performance.now();
  await watching;
}

/** Follows the live stream, reconnecting like a real app, and checks that the story makes sense. */
async function watch(order: Order) {
  const STEPS = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
  watched.streams++;
  let step = -1;
  let backwards = false;
  let sawRider = false;
  while (step < STEPS.length - 1 && !done) {
    try {
      const res = await fetch(`${url}/api/orders/${order.id}/track`, {
        headers: { authorization: `Bearer ${order.customer.token}` },
        signal: AbortSignal.timeout(280_000),
      });
      if (res.status !== 200) return problem(`track: ${res.status}`);
      for await (const { data } of readEvents(res)) {
        const event = JSON.parse(data) as TrackEvent;
        const now = STEPS.indexOf(event.status);
        if (now < step) backwards = true;
        step = now;
        if (event.type === 'location') sawRider = true;
      }
      if (step === STEPS.length - 1 && order.deliveredAt) watched.delays.push(performance.now() - order.deliveredAt);
    } catch (err) {
      problem(`track: ${(err as Error).name}`);
      await sleep(1_000);
    }
  }
  if (step === STEPS.length - 1 && !backwards && sawRider) watched.good++;
}

// ---------- riders ----------

async function ride(rider: Actor) {
  let at = around(CENTRE, 2.5);
  const jobs: { order: Order; pickedUp: boolean }[] = [];
  const answered = new Set<string>();
  const late: Promise<void>[] = [];
  const path = `/api/riders/${rider.id}`;
  const move = (order: Order, status: string) =>
    call('status', 'POST', `/api/orders/${order.id}/status`, { token: rider.token, json: { status } }, [200]);

  const driving = async () => {
    await sleep(Math.random() * PING_MS); // so they don't all ping at once
    while (!done) {
      const next = performance.now() + PING_MS;
      const job = jobs[0];
      let arrived = false;
      if (job) {
        const target = job.pickedUp ? job.order.drop : job.order.shop;
        const left = metresBetween(at, target);
        const share = Math.min(1, ((PING_MS / 1000) * METRES_PER_S) / Math.max(left, 1));
        at = { lat: at.lat + (target.lat - at.lat) * share, lng: at.lng + (target.lng - at.lng) * share };
        arrived = share === 1;
      }
      await call('ping', 'POST', `${path}/location`, { token: rider.token, json: at }, [204]);
      if (job && arrived && !job.pickedUp) {
        if ((await move(job.order, 'PICKED_UP')).status === 200) job.pickedUp = true;
      } else if (job && arrived) {
        job.order.deliveredAt = performance.now();
        jobs.shift(); // before asking: the server frees the slot before we hear back
        if ((await move(job.order, 'DELIVERED')).status !== 200) {
          delete job.order.deliveredAt;
          jobs.unshift(job);
        }
      }
      await sleep(Math.max(0, next - performance.now()));
    }
  };

  const answering = async () => {
    await sleep(Math.random() * POLL_MS);
    while (!done) {
      const { body } = await call('offers', 'GET', `${path}/offers`, { token: rider.token }, [200]);
      for (const { offer_id, order_id } of (body?.offers ?? []) as { offer_id: string; order_id: string }[]) {
        const order = orders.get(order_id);
        if (!order || answered.has(offer_id)) continue;
        answered.add(offer_id);
        order.offeredAt ??= performance.now();
        const accept = (ok: number[]) =>
          call('accept', 'POST', `${path}/offers/${offer_id}/accept`, { token: rider.token }, ok);

        if (chance(0.1)) {
          ignored++;
          // Some of them wake up too late. The order may be someone else's by now.
          if (chance(0.5)) late.push(sleep(31_000).then(async () => {
            if ((await accept([409])).status === 409) lateRefused++;
            else lateAccepted++;
          }));
          continue;
        }
        const replies = await Promise.all(chance(0.1) ? [accept([200]), accept([200])] : [accept([200])]);
        if (!replies.some((r) => r.status === 200)) continue;
        order.riders.add(rider.id);
        jobs.push({ order, pickedUp: false });
        if (jobs.length > CAPACITY) overCapacity++;
      }
      await sleep(POLL_MS);
    }
  };
  await Promise.all([driving(), answering()]);
  await Promise.all(late);
}

// ---------- run it ----------

console.log(`${RIDERS} riders, ${ORDERS} orders in ${values.minutes} min at ${url}`);
const start = performance.now();
const delivered = () => [...orders.values()].filter((o) => o.deliveredAt).length;
const progress = setInterval(() => console.log(`  ${Math.round((performance.now() - start) / 1000)} s: ${orders.size} placed, ${delivered()} delivered`), 15_000);

const city = riders.map(ride);
await sleep(PING_MS); // every rider has pinged once
const placing = Promise.all(
  Array.from({ length: ORDERS }, async (_, n) => {
    await sleep((n / ORDERS) * PLACING_MS);
    await placeOrder(n);
  }),
);
while (performance.now() - start < PLACING_MS + DRAIN_MS && delivered() < ORDERS) await sleep(250);
const seconds = (performance.now() - start) / 1000;
await sleep(2_000); // the last streams get their last event
done = true;
clearInterval(progress);
await Promise.all([placing, ...city]);

// Don't trust our own notes: ask the API how every order ended.
const all = [...orders.values()];
let wrongEnd = 0;
for (let i = 0; i < all.length; i += 20) {
  await Promise.all(all.slice(i, i + 20).map(async (o) => {
    const { body } = await call('read order', 'GET', `/api/orders/${o.id}`, { token: o.customer.token }, [200]);
    if (body?.status !== 'DELIVERED' || !o.riders.has(body.rider_id)) wrongEnd++;
  }));
}

const percentile = (list: number[], p: number) => [...list].sort((a, b) => a - b)[Math.floor(list.length * p)] ?? NaN;
const ms = (list: number[]) => `median ${Math.round(percentile(list, 0.5))} ms, p95 ${Math.round(percentile(list, 0.95))} ms`;
const double = all.filter((o) => o.riders.size > 1).length;
const firstOffer = all.flatMap((o) => (o.readyAt && o.offeredAt ? [Math.max(0, o.offeredAt - o.readyAt)] : []));

// Not a claim about real traffic: riders are 30 times too fast, and the food is ready in seconds. What it
// does show is that nothing is assigned twice, lost or doubled while many things happen at the same moment.
console.log(`
Delivered               ${delivered()} of ${ORDERS} in ${seconds.toFixed(0)} s
Double assignments      ${double}
Riders over capacity    ${overCapacity}
Duplicate orders        ${duplicatesMade}
Ended wrongly           ${wrongEnd}
Offers ignored          ${ignored}
Late accepts refused    ${lateRefused} of ${lateRefused + lateAccepted}
READY to first offer    ${ms(firstOffer)} (riders ask once a second)
Tracking streams        ${watched.good} of ${watched.streams} complete and in order, delivery shown after ${ms(watched.delays)}
Unexpected answers      ${unexpected.size ? '' : 'none'}`);
for (const [what, n] of unexpected) console.log(`  ${n} × ${what}`);
console.log('Response times');
for (const [kind, list] of latency) console.log(`  ${kind.padEnd(14)} ${String(list.length).padStart(6)} calls, ${ms(list)}`);

const failed =
  delivered() < ORDERS || double || overCapacity || duplicatesMade || wrongEnd || lateAccepted ||
  watched.good < watched.streams || unexpected.size;
console.log(failed ? '\nFAILED' : '\nPASSED');
process.exit(failed ? 1 : 0);
