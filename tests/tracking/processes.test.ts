import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, it, onTestFinished } from 'vitest';
import { SHOP } from '../helpers/dispatch.js';
import { freePort } from '../helpers/database.js';
import { makeOrder } from '../helpers/fixtures.js';
import { openStream } from '../helpers/stream.js';

/** The real API, in its own process. */
async function startApi() {
  const port = await freePort();
  const api = spawn(process.execPath, ['--import', 'tsx', 'src/api/main.ts'], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  onTestFinished(() => void api.kill('SIGKILL'));
  await once(api.stdout, 'data');
  return { api, url: `http://127.0.0.1:${port}` };
}

it('a ping and a status change at one API process reach a stream on another', async () => {
  const [a, b] = await Promise.all([startApi(), startApi()]);
  const order = await makeOrder('READY', { offer: 'ACCEPTED' });
  const post = (path: string, body: object) =>
    fetch(a.url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${order.rider.token}` },
      body: JSON.stringify(body),
    });

  const s = await openStream(`${b.url}/api/orders/${order.id}/track`, order.customer.token);
  await s.next((e) => e.type === 'snapshot');
  expect((await post(`/api/riders/${order.rider.id}/location`, SHOP)).status).toBe(204);
  await s.next((e) => e.type === 'location', 2_000); // well before the 15 s heartbeat
  expect((await post(`/api/orders/${order.id}/status`, { status: 'PICKED_UP' })).status).toBe(200);
  await s.next((e) => e.status === 'PICKED_UP', 2_000);

  // Stopping an API doesn't wait for its open streams.
  const exit = once(b.api, 'exit');
  b.api.kill('SIGTERM');
  expect((await exit)[0]).toBe(0);
}, 20_000);
