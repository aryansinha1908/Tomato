import { z } from 'zod';
import { id, latitude, longitude } from '../../shared/validation.js';
import { publicName } from '../auth/auth.schema.js';
import { price } from '../orders/order.schema.js';

const dish = { name: publicName(200), price, available: z.boolean() };
export const menuItemBody = z.object({ ...dish, available: dish.available.default(true) });
export type MenuItemInput = z.output<typeof menuItemBody>;

const notEmpty = [(change: object) => Object.keys(change).length > 0, 'Send at least one field to change'] as const;
export const menuItemChange = z.object(dish).partial().refine(...notEmpty);
export type MenuItemChange = z.output<typeof menuItemChange>;

export const dishParams = z.object({ id, dishId: id });
export const menuItem = z.object({ id, name: z.string(), price: z.number().int(), available: z.boolean() });

const prepMinutes = z.number().int().min(1).max(180);
export const restaurantChange = z
  .object({
    name: publicName(100),
    lat: latitude,
    lng: longitude,
    prep_minutes: prepMinutes,
    accepting_orders: z.boolean().meta({ description: 'false closes the kitchen for new orders' }),
  })
  .partial()
  .refine(...notEmpty)
  .refine((c) => (c.lat === undefined) === (c.lng === undefined), 'Send lat and lng together');
export type RestaurantChange = z.output<typeof restaurantChange>;

export const restaurantQuery = z
  .object({
    q: z.string().trim().max(100).optional().meta({ description: 'Part of the name' }),
    lat: z.coerce.number().pipe(latitude).optional().meta({ description: 'With lng: only those that deliver here, nearest first' }),
    lng: z.coerce.number().pipe(longitude).optional(),
    page: z.coerce.number().int().min(1).max(1_000).default(1),
  })
  .refine((q) => (q.lat === undefined) === (q.lng === undefined), 'Send lat and lng together');
export type RestaurantQuery = z.output<typeof restaurantQuery>;

export const restaurant = z.object({
  id,
  name: z.string(),
  lat: latitude,
  lng: longitude,
  prep_minutes: z.number().int(),
  accepting_orders: z.boolean(),
});
export const restaurantPage = z.object({
  restaurants: z.array(restaurant.extend({ distance_m: z.number().int().nullable() })),
  next_page: z.number().int().nullable(),
});
