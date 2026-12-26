import { z } from 'zod';
import { id, normalizePoint, point } from '../../shared/validation.js';
import { userStatus } from '../auth/auth.schema.js';

export const locationBody = z.preprocess(normalizePoint, point);

export const riderStatus = z.object({
  id,
  name: z.string(),
  status: userStatus,
  capacity: z.number().int(),
  slots_used: z.number().int().meta({ description: 'Undelivered orders plus offers waiting for an answer' }),
  online: z.boolean(),
  last_seen: z.iso.datetime(),
  location: point.nullable().meta({ description: 'null while they are offline' }),
});
export type RiderStatus = z.infer<typeof riderStatus>;
