import { z } from 'zod';
import { id, latitude, longitude } from '../../shared/validation.js';
import { price } from '../orders/order.schema.js';

export const menuItemBody = z.object({
  name: z.string().trim().min(1).max(200),
  price,
  available: z.boolean().default(true),
});
export type MenuItemInput = z.output<typeof menuItemBody>;

export const menuItem = z.object({ id, name: z.string(), price: z.number().int(), available: z.boolean() });

export const restaurant = z.object({
  id,
  name: z.string(),
  lat: latitude,
  lng: longitude,
  prep_minutes: z.number().int(),
});
