import { z } from 'zod';
import { ApiError } from '../../shared/errors.js';
import { id, isObject, moment, normalizePoint, point } from '../../shared/validation.js';

export const orderStatus = z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']);
export type OrderStatus = z.infer<typeof orderStatus>;

// Caps keep the largest possible total (50 × 50 × 100,000) inside Postgres's int.
export const price = z.number().int().min(0).max(100_000);
const qty = z.number().int().min(1).max(50);

const item = z
  .object({
    menu_item_id: id.optional(),
    name: z.string().trim().min(1).max(200).optional(),
    price: price.optional(),
    qty: qty.default(1),
  })
  .meta({ description: 'Either menu_item_id, or name and price (test mode only)' });

/** The order body, after normalizeOrderBody. Test mode accepts items that aren't on a menu. */
export function createOrderBody({ evalHooks }: { evalHooks: boolean }) {
  const line = item.superRefine((line, ctx) => {
    if (line.menu_item_id) return;
    if (!evalHooks) {
      ctx.addIssue({ code: 'custom', path: ['menu_item_id'], message: 'Required' });
    } else if (line.name === undefined || line.price === undefined) {
      ctx.addIssue({ code: 'custom', message: 'Give menu_item_id, or name and price' });
    }
  });
  const items = z.array(line).min(1).max(50);
  return z.object({
    restaurant_id: id,
    // Test mode fills these in, because test restaurants have no menu and no addresses.
    items: evalHooks ? items.optional() : items,
    drop: evalHooks ? point.optional() : point,
    notes: z.string().trim().max(500).optional().meta({ description: 'For the kitchen and the rider, such as an allergy' }),
    address: z.string().trim().max(300).optional().meta({
      description: 'Flat, floor, gate code, phone: what the rider needs at the door. The restaurant never sees it',
    }),
  });
}
export type CreateOrderInput = z.output<ReturnType<typeof createOrderBody>>;

// The brief doesn't define the body and we can't ask, so we accept the common spellings.
const ORDER_FIELDS = {
  restaurant_id: ['restaurant_id', 'restaurantId'],
  items: ['items'],
  drop: ['drop', 'delivery_location', 'deliveryLocation', 'dropoff', 'location'],
  notes: ['notes', 'note', 'instructions', 'special_instructions', 'specialInstructions'],
  address: ['address', 'delivery_address', 'deliveryAddress', 'address_details', 'delivery_instructions', 'deliveryInstructions'],
};
const ITEM_FIELDS = {
  menu_item_id: ['menu_item_id', 'menuItemId'],
  name: ['name'],
  price: ['price', 'unit_price', 'unitPrice'],
  qty: ['qty', 'quantity', 'count'],
};
const FREE_TEXT = new Set(['notes', 'address']);

/**
 * Turns every accepted spelling into our one shape, before validating. `unknown` lists the fields we don't
 * know. Nothing may get lost behind a success, least of all an allergy: texts under two names are both kept,
 * and two different values for anything else are an error.
 */
export function normalizeOrderBody(body: unknown): { body: unknown; unknown: string[] } {
  const unknown: string[] = [];
  const conflicts: { path: string; message: string }[] = [];

  const rename = (from: unknown, fields: Record<string, string[]>, path: string): unknown => {
    if (!isObject(from)) return from;
    const spellings = new Set(Object.values(fields).flat());
    unknown.push(...Object.keys(from).filter((name) => !spellings.has(name)).map((name) => path + name));
    const pick = (field: string, names: string[]) => {
      const given = names.filter((name) => from[name] !== undefined && from[name] !== null);
      const different = [...new Map(given.map((name) => [JSON.stringify(from[name]), from[name]])).values()];
      if (different.length < 2) return different[0];
      if (FREE_TEXT.has(field) && different.every((v) => typeof v === 'string')) return different.filter(Boolean).join('\n');
      conflicts.push({ path: path + field, message: `${given.join(' and ')} say different things. Send one of them` });
      return undefined;
    };
    return Object.fromEntries(Object.entries(fields).map(([field, names]) => [field, pick(field, names)]));
  };

  const order = rename(body, ORDER_FIELDS, '');
  if (isObject(order)) {
    order.drop = normalizePoint(order.drop);
    if (Array.isArray(order.items)) order.items = order.items.map((item, n) => rename(item, ITEM_FIELDS, `items.${n}.`));
  }
  if (conflicts.length) throw new ApiError(400, 'VALIDATION_ERROR', 'Some of the input is not valid', conflicts);
  return { body: order, unknown };
}

/** Real customers get an error for a field we don't know. Test mode goes on, and names it in the answer. */
export function refuseUnknown(unknown: string[]): void {
  if (!unknown.length) return;
  const details = unknown.map((path) => ({ path, message: 'Unknown field' }));
  throw new ApiError(400, 'VALIDATION_ERROR', 'Some of the input is not valid', details);
}

export const idempotencyKey = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[\x21-\x7e]+$/, 'Printable characters only, no spaces');

export const statusBody = z.object({
  status: z.preprocess((s) => (typeof s === 'string' ? s.toUpperCase() : s), orderStatus),
  reason: z.string().trim().max(500).optional(),
});

export const removeRiderBody = z.object({
  reason: z.string().trim().max(500).optional(),
  food_is_back: z.boolean().default(false).meta({
    description: 'For an order that was already picked up. true: the restaurant has the food again. false: it is lost, so the restaurant cooks it again',
  }),
});
export const reportBody = z.object({ message: z.string().trim().min(1).max(500) });
export const reportList = z.object({
  reports: z.array(z.object({
    message: z.string(),
    sent_at: z.iso.datetime(),
    closed_at: z.iso.datetime().nullable().meta({ description: 'When our team was done with it. null: still open' }),
    reply: z.string().nullable(),
  })),
});

export const listQuery = z.object({
  status: z.preprocess((s) => (typeof s === 'string' ? s.toUpperCase() : s), orderStatus.optional()),
  refund_due: z.stringbool().optional().meta({ description: 'true: only orders with money to pay back' }),
  customer_id: id.optional(),
  restaurant_id: id.optional(),
  rider_id: id.optional(),
  from: moment.optional().meta({ description: 'Placed at this time or later' }),
  to: moment.optional().meta({ description: 'Placed before this time' }),
  after: id.optional().meta({ description: 'The `next` of the page before' }),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ListQuery = z.output<typeof listQuery>;

// What the API returns, for the docs.
const time = z.iso.datetime().nullable();
export const orderView = z.object({
  id,
  status: orderStatus,
  total: z.number().int(),
  customer_id: id,
  restaurant_id: id,
  rider_id: id.nullable(),
  pickup: z.object({ name: z.string(), lat: z.number(), lng: z.number() }).meta({ description: 'The restaurant' }),
  drop: point.meta({
    description: 'Exact for the customer, for admins and for the assigned rider until the order is over. Others see the area, within about 1 km, and so does the public demo admin',
  }),
  items: z.array(
    z.object({ menu_item_id: id.nullable(), name: z.string(), unit_price: z.number().int(), qty: z.number().int() }),
  ),
  notes: z.string().nullable(),
  address: z.string().nullable().meta({ description: 'For the customer, for admins, and for the assigned rider until the order is over' }),
  remakes: z.number().int().meta({ description: 'How often the food got lost on the way and is cooked again' }),
  cancel_reason: z.string().nullable(),
  refund_due: z.boolean().meta({ description: 'There is money to pay back: refund_owed is more than 0' }),
  refund_owed: z.number().int(),
  refunded: z.number().int().meta({ description: 'Paid back so far' }),
  promised_at: time.meta({
    description: 'The first ETA, set when the order is accepted, rounded up to 5 minutes. null for the restaurant and for riders it is offered to: it depends on the distance to the door',
  }),
  placed_at: z.iso.datetime(),
  paid_at: time,
  accepted_at: time,
  ready_at: time,
  assigned_at: time,
  picked_up_at: time,
  delivered_at: time,
  cancelled_at: time,
  ignored_fields: z.array(z.string()).optional().meta({
    description: 'Only when placing an order in test mode: fields we did not understand. Otherwise they are an error',
  }),
});
export const orderPage = z.object({
  orders: z.array(orderView),
  next: id.nullable().meta({ description: 'Send it as `after` to get the next page. null: this was the last one' }),
});
