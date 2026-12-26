import { parseArgs } from 'node:util';

// Sends rider positions at a fixed rate and reports how long the API takes to answer.
// Needs EVAL_HOOKS_ENABLED=true. Each ping is 4 Redis commands, so use a local Redis, not the free Upstash one.
const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:3000' },
    rate: { type: 'string', default: '500' }, // pings per second. 2,500 riders make 500
    seconds: { type: 'string', default: '20' },
  },
});
const rate = Number(values.rate);
const total = rate * Number(values.seconds);

async function post(path: string, body: unknown, token?: string) {
  const res = await fetch(values.url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

const near = { lat: 12.9716, lng: 77.5946 };
const created = await post('/api/eval/actors', { riders: 500, restaurants: 0, customers: 0, near });
if (created.status !== 201) throw new Error(`Could not create riders: ${created.status} ${created.text}`);
const { riders } = JSON.parse(created.text) as { riders: { id: string; token: string }[] };

const times: number[] = [];
let failed = 0;
const inFlight = new Set<Promise<void>>();
async function ping(n: number) {
  const rider = riders[n % riders.length]!;
  const at = { lat: near.lat + (Math.random() - 0.5) / 20, lng: near.lng + (Math.random() - 0.5) / 20 };
  const start = performance.now();
  const { status } = await post(`/api/riders/${rider.id}/location`, at, rider.token).catch(() => ({ status: 0 }));
  if (status === 204) times.push(performance.now() - start);
  else failed++;
}

// Keeps to the schedule even when answers are slow. Waiting for each one would hide the slowness.
const start = performance.now();
for (let sent = 0; sent < total; ) {
  const due = Math.min(total, Math.ceil(((performance.now() - start) / 1000) * rate));
  for (; sent < due; sent++) {
    const one: Promise<void> = ping(sent).finally(() => inFlight.delete(one));
    inFlight.add(one);
  }
  await new Promise((r) => setTimeout(r, 5));
}
await Promise.all(inFlight);

times.sort((a, b) => a - b);
const p = (share: number) => `${(times[Math.floor(times.length * share)] ?? NaN).toFixed(1)} ms`;
const seconds = (performance.now() - start) / 1000;
console.log(`${total} pings in ${seconds.toFixed(1)} s: ${failed} failed, median ${p(0.5)}, p95 ${p(0.95)}, p99 ${p(0.99)}`);
if (failed) process.exitCode = 1;
