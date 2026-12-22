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
  location: z.object({ lat: z.number(), lng: z.number(), at: z.iso.datetime() }).nullable(),
  eta_seconds: z.number().int().nullable().meta({ description: 'null once delivered or cancelled' }),
  eta_at: z.iso.datetime().nullable(),
});
export type TrackEvent = z.infer<typeof trackEvent>;
