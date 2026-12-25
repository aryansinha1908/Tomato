import { z } from 'zod';
import { id, point } from '../../shared/validation.js';

export const offerParams = z.object({ id, offerId: id });
export const offerList = z.object({
  offers: z.array(
    z.object({
      offer_id: id,
      order_id: id,
      expires_at: z.iso.datetime(),
      pickup: point.extend({ restaurant_id: id, name: z.string() }),
      distance_m: z.number().int().nullable().meta({ description: 'From you to the restaurant, in a straight line' }),
      drop_area: point.meta({ description: 'Within about 1 km. You see the exact address once you accept' }),
      trip_m: z.number().int().meta({ description: 'From the restaurant to the customer, roughly' }),
      items: z.number().int(),
    }),
  ),
});
