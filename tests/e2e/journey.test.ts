import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { createAdmin } from '../../src/modules/auth/auth.service.js';
import { dispatchWhenReady } from '../../src/modules/dispatch/dispatch.queue.js';
import { sign } from '../../src/modules/payments/signature.js';
import { announceOrderChanges } from '../../src/modules/tracking/tracking.channel.js';
import { expectConsistent, startWorker, stopWorker } from '../helpers/dispatch.js';
import { serve } from '../helpers/server.js';
import { openStream } from '../helpers/stream.js';

// One order from the first sign-up to the refund, the way a real deployment runs: test mode off, a real
// worker process, and nothing but the public API. The other tests set up their state in the database, so
// only this one shows that the parts fit together.

const call = serve(createApp({ evalHooks: false, support: { askModel: null } }));
let worker: Awaited<ReturnType<typeof startWorker>>;
beforeAll(async () => {
  dispatchWhenReady();
  announceOrderChanges();
  vi.spyOn(console, 'error').mockImplementation(() => {}); // the alerts
  worker = await startWorker();
}, 20_000);
afterAll(async () => void (await stopWorker(worker, 'SIGTERM')));

const SHOP = { lat: 12.9716, lng: 77.5946 };
const HOME = { lat: 12.9812, lng: 77.6034 };

type Login = { token: string; user: { id: string } };
const signUp = async (role: string, extra = {}): Promise<Login> => {
  const body = { role, name: `Real ${role}`, email: `${role}.${randomUUID()}@mail.example`, password: 'correct horse', ...extra };
  return (await call('POST', '/api/auth/register', { body })).body;
};
const post = (who: Login, path: string, body?: object, headers = {}) => call('POST', path, { token: who.token, body, headers });
const move = async (who: Login, orderId: string, status: string) => (await post(who, `/api/orders/${orderId}/status`, { status })).body;
const pay = (orderId: string, amount: number) => {
  const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  return call('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': sign(process.env.WEBHOOK_SECRET!, Buffer.from(raw)) } });
};

it('from signing up to the delivery, a second order that is cancelled, and its refund', async () => {
  await createAdmin({ name: 'Ops', email: 'ops@mail.example', password: 'correct horse battery' });
  const admin: Login = (await call('POST', '/api/auth/login', { body: { email: 'ops@mail.example', password: 'correct horse battery' } })).body;
  const [customer, shop, rider] = [await signUp('customer'), await signUp('restaurant', SHOP), await signUp('rider')];

  // An admin lets the restaurant and the rider in.
  expect((await call('GET', '/api/restaurants', { token: customer.token })).body.restaurants).toEqual([]);
  const { users } = (await call('GET', '/api/ops/users?status=pending', { token: admin.token })).body;
  expect(users).toHaveLength(2);
  for (const { id } of users) await post(admin, `/api/ops/users/${id}/status`, { status: 'active' });

  // The restaurant opens, and the customer finds it and orders.
  await post(shop, `/api/restaurants/${shop.user.id}/menu`, { name: 'Masala dosa', price: 120 });
  const [found] = (await call('GET', `/api/restaurants?lat=${HOME.lat}&lng=${HOME.lng}`, { token: customer.token })).body.restaurants;
  const [dish] = (await call('GET', `/api/restaurants/${found.id}/menu`, { token: customer.token })).body.items;
  const order = async () =>
    (await post(customer, '/api/orders', { restaurant_id: found.id, items: [{ menu_item_id: dish.id, qty: 2 }], drop: HOME, notes: 'No onions' }, { 'idempotency-key': randomUUID() })).body;
  const first = await order();
  expect(first).toMatchObject({ status: 'PLACED', total: 240, notes: 'No onions' });
  const { ticket } = (await post(customer, `/api/orders/${first.id}/track/ticket`)).body;
  const live = await openStream(call.url(`/api/orders/${first.id}/track?ticket=${ticket}`), 'none needed');

  // Paid, cooked, and offered to the rider by the worker.
  expect((await pay(first.id, 240)).body.result).toBe('accepted');
  await post(rider, `/api/riders/${rider.user.id}/location`, SHOP);
  await move(shop, first.id, 'READY');
  const offers = async () => (await call('GET', `/api/riders/${rider.user.id}/offers`, { token: rider.token })).body.offers;
  await expect.poll(offers, { timeout: 10_000 }).toHaveLength(1);
  const [offer] = await offers();
  expect(offer).toMatchObject({ order_id: first.id, pickup: { name: 'Real restaurant', ...SHOP }, items: 2 });
  expect(offer.drop_area).not.toEqual(HOME);
  expect((await post(rider, `/api/riders/${rider.user.id}/offers/${offer.offer_id}/accept`)).body).toMatchObject({ drop: HOME, notes: 'No onions' });

  // Picked up and delivered, with the customer watching and asking.
  await move(rider, first.id, 'PICKED_UP');
  const asked = await post(customer, '/api/support/ask', { question: 'Where is my order?' });
  expect(asked.body.answer).toContain('The rider has picked up the food and is on the way to you.');
  expect((await move(rider, first.id, 'DELIVERED')).delivered_at).not.toBeNull();
  await live.ended();
  expect(live.types().filter((t) => t !== 'location' && t !== 'eta')).toEqual(['snapshot', 'ACCEPTED', 'READY', 'assigned', 'PICKED_UP', 'DELIVERED']);

  // The rider pressed "delivered" at the restaurant, 1.4 km away. Someone can see that, and the customer complains.
  await post(customer, `/api/orders/${first.id}/report`, { message: 'Nothing arrived' });
  const { problems } = (await call('GET', '/api/ops/problems', { token: admin.token })).body;
  expect(problems.map((p: { kind: string }) => p.kind)).toEqual(['CUSTOMER_REPORT', 'RIDER_NOT_THERE']);

  // A second order is paid and then cancelled by the kitchen: the money goes back.
  const second = await order();
  await pay(second.id, 240);
  await post(shop, `/api/orders/${second.id}/status`, { status: 'CANCELLED', reason: 'Out of batter' });
  const seen = (await call('GET', `/api/orders/${second.id}`, { token: customer.token })).body;
  expect(seen).toMatchObject({ status: 'CANCELLED', cancel_reason: 'Out of batter', refund_due: true, refund_owed: 240 });
  const refunded = await post(admin, `/api/ops/orders/${second.id}/refund`, { refund_id: 're_1', amount: 240 });
  expect(refunded.body).toMatchObject({ refund_due: false, refunded: 240 });

  await expectConsistent();
}, 30_000);
