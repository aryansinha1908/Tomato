import { z } from 'zod';
import { id } from '../../shared/validation.js';
import { orderStatus } from '../orders/order.schema.js';

/** Every event has the whole current state, so an app only ever needs to show the latest one. */
export const trackEvent = z.object({
  type: z.enum(['snapshot', 'status', 'assigned', 'location', 'eta', 'rider_offline']).meta({
    description: 'What changed. The same as the SSE event name',
  }),
  order_id: id,
  status: orderStatus,
  rider_id: id.nullable(),
  rider_online: z.boolean().meta({ description: 'False if there is no rider, or no ping for 60 seconds' }),
  location: z.object({ lat: z.number(), lng: z.number(), at: z.iso.datetime() }).nullable().meta({
    description:
      "null if we may not show it: near the home of another customer of this rider, and for the restaurant once the food is picked up. The ETA then doesn't follow the rider either",
  }),
  eta_seconds: z.number().int().nullable().meta({ description: 'null once delivered or cancelled. For the restaurant: until the rider reaches it, or null if we may not show the rider' }),
  eta_at: z.iso.datetime().nullable(),
});
export type TrackEvent = z.infer<typeof trackEvent>;

export const ticket = z.object({
  ticket: z.string(),
  url: z.string().meta({ description: 'Give this to `new EventSource(url)`' }),
  expires_in: z.number().int().meta({ description: 'Seconds' }),
});
