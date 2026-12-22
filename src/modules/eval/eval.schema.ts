import { z } from 'zod';
import { id, latitude, longitude } from '../../shared/validation.js';

const count = z.number().int().min(0).max(1_000).default(0);

export const actorsBody = z.object({
  riders: count,
  restaurants: count,
  customers: count,
  near: z.object({ lat: latitude, lng: longitude }),
  rider_capacity: z.number().int().min(1).max(100).default(2),
});
export type ActorsInput = z.output<typeof actorsBody>;

const actor = z.object({ id, token: z.string() });
export const actors = z.object({
  riders: z.array(actor.extend({ capacity: z.number().int() })),
  restaurants: z.array(actor),
  customers: z.array(actor),
});
