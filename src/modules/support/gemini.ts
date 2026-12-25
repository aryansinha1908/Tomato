// The only file that knows Gemini. It uses plain requests: the official package is 14 MB, for one call.
// https://ai.google.dev/gemini-api/docs/function-calling

export type Tool = { name: string; description: string; parameters: object };
export type Conversation = {
  system: string;
  prompt: string;
  tools: Tool[];
  runTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  signal: AbortSignal;
};
/** Returns the model's answer, or throws. Tests use a fake one. */
export type AskModel = (conversation: Conversation) => Promise<string>;

type Step =
  | { type: 'function_call'; id: string; name: string; arguments?: Record<string, unknown> }
  | { type: 'model_output'; content?: { type: string; text?: string }[] }
  | { type: 'thought' };

const MAX_TURNS = 4;
const TURN_MS = 3_500; // good answers take 1 to 3 seconds. After that, the next model is the better bet

export function gemini({ apiKey, models, url = 'https://generativelanguage.googleapis.com' }: {
  apiKey: string;
  models: string[];
  url?: string;
}): AskModel {
  async function nextSteps(body: object, signal: AbortSignal): Promise<Step[]> {
    const res = await fetch(`${url}/v1beta/interactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(TURN_MS)]),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return ((await res.json()) as { steps?: Step[] }).steps ?? [];
  }

  /** The model either answers, or asks us to run tools and gets their results. Then it's its turn again. */
  async function converse(model: string, { system, prompt, tools, runTool, signal }: Conversation): Promise<string> {
    const input: object[] = [{ type: 'user_input', content: [{ type: 'text', text: prompt }] }];
    for (let turn = 1; turn <= MAX_TURNS; turn++) {
      const steps = await nextSteps(
        {
          model,
          store: false, // we send the whole conversation every time. On the free plan, Google may still use it for training
          system_instruction: system,
          ...(tools.length && { tools: tools.map((t) => ({ type: 'function', ...t })) }),
          generation_config: { thinking_level: 'low' },
          input,
        },
        signal,
      );
      const calls = steps.filter((s) => s.type === 'function_call');
      if (!calls.length) {
        return steps.flatMap((s) => (s.type === 'model_output' ? (s.content ?? []) : [])).map((c) => c.text ?? '').join('').trim();
      }
      if (calls.length > MAX_TURNS) throw new Error('Asked for too many tools at once');
      const results = await Promise.all(
        calls.map(async ({ id, name, arguments: args }) => ({
          type: 'function_result',
          call_id: id,
          name,
          result: [{ type: 'text', text: JSON.stringify(await runTool(name, args ?? {})) }],
        })),
      );
      input.push(...steps, ...results);
    }
    throw new Error('Kept asking for tools');
  }

  return async (conversation) => {
    for (const model of models) {
      try {
        return await converse(model, conversation);
      } catch (err) {
        console.error(`Support AI, ${model}:`, (err as Error).message);
        if (conversation.signal.aborted) break;
      }
    }
    throw new Error('No model answered');
  };
}
