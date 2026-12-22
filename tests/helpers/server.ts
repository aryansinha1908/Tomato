import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { afterAll, beforeAll } from 'vitest';

type Options = { body?: unknown; raw?: string; token?: string | undefined; headers?: Record<string, string> };

/** Starts the app for one test file and returns a function that calls it over real HTTP. */
export function serve(app: Express) {
  let base = '';
  let close = () => {};
  beforeAll(async () => {
    const server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => void server.close();
  });
  afterAll(() => close());

  const call = async (method: string, path: string, { body, raw, token, headers }: Options = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...((body !== undefined || raw !== undefined) && { 'content-type': 'application/json' }),
        ...(token && { authorization: `Bearer ${token}` }),
        ...headers,
      },
      body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    const text = await res.text();
    const isJson = res.headers.get('content-type')?.includes('json');
    return { status: res.status, headers: res.headers, body: isJson ? JSON.parse(text) : text };
  };
  return Object.assign(call, { url: (path: string) => base + path });
}
