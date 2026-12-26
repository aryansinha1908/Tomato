import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { expect } from 'vitest';
import { pool } from '../../src/infra/postgres.js';
import { redis } from '../../src/infra/redis.js';
import { savePing } from '../../src/modules/locations/location.store.js';
import { makeUser } from './fixtures.js';

export const SHOP = { lat: 12.97, lng: 77.59 }; // where makeUser puts every restaurant

/** A rider who just pinged from `km` north of the restaurants. */
export async function riderAt(km: number, { capacity = 2 } = {}) {
  const rider = await makeUser('rider', { capacity });
  await savePing(rider.id, SHOP.lat + km / 111.32, SHOP.lng, { check: false });
  return rider;
}

/** Moves a rider's last sign into the past. */
export async function silentFor(riderId: string, seconds: number) {
  const last = JSON.parse((await redis.hget('riders:last', riderId))!);
  await redis.hset('riders:last', riderId, JSON.stringify({ ...last, at: Date.now() - seconds * 1000 }));
}

/** Empties both databases, so no waiting order or online rider is left from the previous test. */
export async function reset() {
  await pool.query('TRUNCATE users CASCADE');
  await redis.flushdb();
}

/** The two things that must hold after anything dispatch does. */
export async function expectConsistent() {
  const twice = await pool.query(
    `SELECT order_id FROM order_events WHERE type = 'RIDER_ASSIGNED' GROUP BY order_id HAVING count(*) > 1`,
  );
  expect(twice.rows, 'orders assigned twice').toEqual([]);
  // A leaked slot never assigns anything twice. It quietly makes a rider unavailable forever.
  const leaked = await pool.query(
    `SELECT * FROM (
       SELECT r.id, r.slots_used,
              (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING')::int
            + (SELECT count(*) FROM orders o WHERE o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP'))::int AS held
         FROM riders r) s WHERE slots_used <> held`,
  );
  expect(leaked.rows, 'riders whose slots_used is wrong').toEqual([]);
}

/** Starts the real worker as its own process, so a test can kill it like a crash would. */
export async function startWorker(): Promise<ChildProcess> {
  const worker = spawn(process.execPath, ['--import', 'tsx', 'src/worker/main.ts'], {
    env: process.env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(worker, 'exit').then(() => Promise.reject(new Error('The worker exited while starting')));
  exited.catch(() => {});
  await Promise.race([once(worker.stdout!, 'data'), exited]); // it prints one line when it is ready
  return worker;
}

export async function stopWorker(worker: ChildProcess, signal: NodeJS.Signals): Promise<number | null> {
  if (worker.exitCode !== null || worker.signalCode !== null) return worker.exitCode;
  const exit = once(worker, 'exit');
  worker.kill(signal);
  return (await exit)[0] as number | null;
}
