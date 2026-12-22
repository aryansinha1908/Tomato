import { z } from 'zod';
import { id, latitude, longitude } from '../../shared/validation.js';

export const orderStatus = z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']);
export type OrderStatus = z.infer<typeof orderStatus>;

// Caps keep the largest possible total (50 × 50 × 100,000) inside Postgres's int.
export const price = z.number().int().min(0).max(100_000);
const qty = z.number().int().min(1).max(50);
const point = z.object({ lat: latitude, lng: longitude });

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
  });
}
export type CreateOrderInput = z.output<ReturnType<typeof createOrderBody>>;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The brief doesn't define the body and we can't ask, so accept the common spellings
 * and turn them into our one shape before validating. Anything unrecognised is dropped.
 */
export function normalizeOrderBody(body: unknown): unknown {
  if (!isObject(body)) return body;
  const drop = body.drop ?? body.delivery_location ?? body.deliveryLocation ?? body.dropoff ?? body.location;
  const items = body.items;
  return {
    restaurant_id: body.restaurant_id ?? body.restaurantId,
    items: Array.isArray(items) ? items.map(normalizeItem) : items,
    drop: isObject(drop)
      ? { lat: drop.lat ?? drop.latitude, lng: drop.lng ?? drop.lon ?? drop.longitude }
      : drop,
  };
}

function normalizeItem(item: unknown): unknown {
  if (!isObject(item)) return item;
  return {
    menu_item_id: item.menu_item_id ?? item.menuItemId,
    name: item.name,
    price: item.price ?? item.unit_price ?? item.unitPrice,
    qty: item.qty ?? item.quantity,
  };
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

export const listQuery = z.object({
  status: z.preprocess((s) => (typeof s === 'string' ? s.toUpperCase() : s), orderStatus).optional(),
});

// What the API returns, for the docs.
const time = z.iso.datetime().nullable();
export const orderView = z.object({
  id,
  status: orderStatus,
  total: z.number().int(),
  customer_id: id,
  restaurant_id: id,
  rider_id: id.nullable(),
  drop: point,
  items: z.array(
    z.object({ menu_item_id: id.nullable(), name: z.string(), unit_price: z.number().int(), qty: z.number().int() }),
  ),
  refund_due: z.boolean().meta({ description: 'Cancelled after it was paid' }),
  placed_at: z.iso.datetime(),
  paid_at: time,
  accepted_at: time,
  ready_at: time,
  assigned_at: time,
  picked_up_at: time,
  delivered_at: time,
  cancelled_at: time,
});
export type OrderView = z.infer<typeof orderView>;
