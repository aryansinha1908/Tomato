import { z } from 'zod';
import { ApiError } from './errors.js';

// Any UUID Postgres accepts. A malformed one must stop here: Postgres would throw, giving a 500.
export const id = z.guid();
export const idParams = z.object({ id });

// Redis GEO can't store latitudes beyond ±85.05, so we don't accept them anywhere.
export const latitude = z.number().min(-85.05).max(85.05);
export const longitude = z.number().min(-180).max(180);

/** Returns the checked, typed input, or throws a 400 listing every problem. */
export function validate<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const details = result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
  throw new ApiError(400, 'VALIDATION_ERROR', 'Some of the input is not valid', details);
}
