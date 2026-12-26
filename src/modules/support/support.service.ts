import { pool } from '../../infra/postgres.js';
import { ApiError } from '../../shared/errors.js';
import { quoted, withoutPrivate } from '../../shared/text.js';
import { id as uuid } from '../../shared/validation.js';
import { addEvent } from '../orders/order.queries.js';
import { compose, numbered, ONLY_ORDERS, readChoice, SYSTEM, templateAnswer } from './answer.js';
import { currentOrder, customerOrder, duration, type KnownOrder } from './facts.js';
import type { AskModel, Tool } from './gemini.js';
import type { AskInput, SupportAnswer } from './support.schema.js';

const FIND_ORDER_TOOLS: Tool[] = [
  {
    name: 'list_my_orders',
    description: "The customer's 10 newest orders. Use it only if they clearly mean a different order from the one you were given.",
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_order',
    description: 'The true sentences about one order from list_my_orders.',
    parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
  },
];

async function listOrders(customerId: string, givenId: string) {
  const { rows } = await pool.query<{ id: string; restaurant: string; dishes: string[]; placed_at: Date }>(
    `SELECT o.id, u.name AS restaurant, o.placed_at,
            ARRAY(SELECT name FROM order_items WHERE order_id = o.id ORDER BY line_no LIMIT 5) AS dishes
       FROM orders o JOIN users u ON u.id = o.restaurant_id
      WHERE o.customer_id = $1 ORDER BY o.placed_at DESC LIMIT 10`,
    [customerId],
  );
  // No status here, so the model has to call get_order to know it, and we know which order it talks about.
  return rows.map((o) => ({
    order_id: o.id,
    restaurant: quoted(o.restaurant),
    dishes: o.dishes.map(quoted),
    placed: `${duration((Date.now() - o.placed_at.getTime()) / 1000)} ago`,
    ...(o.id === givenId && { note: 'You already have the sentences about this one' }),
  }));
}

type Answered = { answer: string; about: KnownOrder; source: SupportAnswer['source'] };

/** Null if the AI failed or replied with something else than ids. */
async function askAi(askModel: AskModel, customerId: string, input: AskInput, given: KnownOrder, timeoutMs: number): Promise<Answered | null> {
  // Every order the AI gets to see has its own letter, so its reply also says which order it is about.
  const orders = new Map([['A', given]]);
  // The customer id comes from the login, never from the model. So no prompt can reach someone else's order.
  const runTool = async (name: string, args: Record<string, unknown>) => {
    if (name === 'list_my_orders') return listOrders(customerId, given.id);
    if (name !== 'get_order') return { error: 'No such tool' };
    const id = uuid.safeParse(args.order_id);
    const found = id.success ? await customerOrder(customerId, id.data) : undefined;
    if (!found) return { error: 'The customer has no order with this id' };
    const letter = String.fromCharCode(65 + orders.size);
    orders.set(letter, found);
    return { sentences: numbered(letter, found.facts) };
  };
  try {
    const reply = await askModel({
      system: SYSTEM,
      // Emails and phone numbers don't help to answer, so they don't leave our server. The rest of the question
      // does, word for word: names and illnesses too, if the customer wrote them. The API docs say so.
      prompt: `Sentences about the customer's ${input.order_id ? '' : 'current '}order: ${JSON.stringify(numbered('A', given.facts))}\n\nThe customer asks: ${JSON.stringify(withoutPrivate(input.question))}`,
      tools: input.order_id ? [] : FIND_ORDER_TOOLS,
      runTool,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const choice = readChoice(reply, new Map([...orders].map(([letter, o]) => [letter, o.facts])));
    if (!choice) console.warn('Support AI replied with something else than ids, so it was not used');
    else if (!choice.letter) return { answer: ONLY_ORDERS, about: given, source: 'ai' };
    else {
      const about = orders.get(choice.letter)!;
      return { answer: compose(about.facts, choice.topics, !input.order_id), about, source: 'ai' };
    }
  } catch (err) {
    console.error('Support AI:', (err as Error).message);
  }
  return null;
}

/** Answers a customer's question. The AI may choose what to say, but every sentence comes from us. */
export async function answerQuestion(
  customerId: string,
  input: AskInput,
  askModel: AskModel | null,
  timeoutMs: number,
): Promise<SupportAnswer> {
  const given = input.order_id ? await customerOrder(customerId, input.order_id) : await currentOrder(customerId);
  if (!given && input.order_id) throw new ApiError(404, 'ORDER_NOT_FOUND', 'You have no order with this id');
  if (!given) {
    const nothing = { order_id: null, status: null, eta_seconds: null, delay_reason: null };
    return { answer: "You haven't placed any orders yet.", ...nothing, source: 'template' };
  }
  const { answer, about, source } = (askModel && (await askAi(askModel, customerId, input, given, timeoutMs))) || {
    answer: templateAnswer(given.facts, input.question, !input.order_id),
    about: given,
    source: 'template' as const,
  };
  // So that a person can look up what we said, if the customer complains.
  const said = { question: withoutPrivate(input.question), answer, source };
  await addEvent(pool, about.id, 'SUPPORT_ANSWERED', said, customerId).catch((err: Error) =>
    console.error('Support answer not saved:', err.message),
  );
  return {
    answer,
    order_id: about.id,
    status: about.facts.status,
    eta_seconds: about.etaSeconds,
    delay_reason: about.reason,
    source,
  };
}
