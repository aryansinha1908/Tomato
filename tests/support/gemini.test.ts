import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { gemini } from '../../src/modules/support/gemini.js';

// A stand-in for Google's server. Each test lists what it answers, one entry per request.
type Reply = { status: number; body: unknown } | 'hang';
let replies: Reply[] = [];
let requests: { path: string; headers: IncomingHttpHeaders; body: any }[] = [];
const server = createServer(async (req, res) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  requests.push({ path: req.url!, headers: req.headers, body: JSON.parse(text) });
  const reply = replies.shift() ?? { status: 500, body: 'no reply prepared' };
  if (reply !== 'hang') res.writeHead(reply.status, { 'content-type': 'application/json', connection: 'close' }).end(JSON.stringify(reply.body));
});

beforeEach(async () => {
  replies = [];
  requests = [];
  if (!server.listening) await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => void server.closeAllConnections());

const steps = (...list: object[]) => ({ status: 200, body: { steps: list } });
const says = (text: string) => ({ type: 'model_output', content: [{ type: 'text', text }] });
const calls = (name: string, args: object, id = 'c1') => ({ type: 'function_call', id, name, arguments: args });
const busy = { status: 503, body: { error: { message: 'high demand' } } };
const lookUp = { name: 'get_order', description: 'One order', parameters: { type: 'object' } };

const ask = (runTool = async () => ({}) as unknown, signal = AbortSignal.timeout(2_000)) =>
  gemini({ apiKey: 'secret-key', models: ['big', 'small'], url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })({
    system: 'Be nice', prompt: 'Where?', tools: [lookUp], runTool, signal,
  });

it('runs the tools the model asks for and sends the results back', async () => {
  const thought = { type: 'thought', signature: 'abc' };
  replies = [steps(thought, calls('get_order', { order_id: 'x' })), steps(says('On its '), says('way.'))];
  const runTool = vi.fn(async () => ({ status: 'PICKED_UP' }));
  expect(await ask(runTool)).toBe('On its way.');
  expect(runTool).toHaveBeenCalledExactlyOnceWith('get_order', { order_id: 'x' });

  const [first, second] = requests;
  expect(first).toMatchObject({ path: '/v1beta/interactions', headers: { 'x-goog-api-key': 'secret-key' } });
  expect(first!.body).toMatchObject({ model: 'big', store: false, system_instruction: 'Be nice', tools: [{ type: 'function', ...lookUp }] });
  // Google keeps nothing, so the second request repeats everything, unchanged.
  expect(second!.body.input).toEqual([
    { type: 'user_input', content: [{ type: 'text', text: 'Where?' }] },
    thought,
    calls('get_order', { order_id: 'x' }),
    { type: 'function_result', call_id: 'c1', name: 'get_order', result: [{ type: 'text', text: '{"status":"PICKED_UP"}' }] },
  ]);
});

it('tries the next model when one is busy', async () => {
  replies = [busy, steps(says('Hello'))];
  expect(await ask()).toBe('Hello');
  expect(requests.map((r) => r.body.model)).toEqual(['big', 'small']);
});

it('gives up when all are busy, and never logs the key', async () => {
  replies = [busy, busy];
  await expect(ask()).rejects.toThrow('No model answered');
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('secret-key');
});

it('stops when the time is up, without trying another model', async () => {
  replies = ['hang', steps(says('too late'))];
  await expect(ask(undefined, AbortSignal.timeout(100))).rejects.toThrow();
  expect(requests).toHaveLength(1);
});

it('stops a model that only ever asks for tools', async () => {
  replies = Array.from({ length: 20 }, () => steps(calls('get_order', {})));
  await expect(ask()).rejects.toThrow('No model answered');
  expect(requests).toHaveLength(8); // 4 turns for each model
});
