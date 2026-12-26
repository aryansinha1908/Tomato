import { z } from 'zod';
import { ApiError } from './errors.js';

// Any UUID Postgres accepts. A malformed one must stop here: Postgres would throw, giving a 500.
export const id = z.guid();
export const idParams = z.object({ id });

// Redis GEO can't store latitudes beyond ±85.05, so we don't accept them anywhere.
export const latitude = z.number().min(-85.05).max(85.05);
export const longitude = z.number().min(-180).max(180);
export const point = z.object({ lat: latitude, lng: longitude });

/** A moment, in years that Postgres and people understand. */
export const moment = z.iso.datetime({ offset: true }).refine((t) => {
  const year = new Date(t).getUTCFullYear();
  return year >= 2000 && year < 2100;
}, 'Not between the years 2000 and 2100');

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Accepts the common spellings of a position. Anything else is left for the schema to reject. */
export const normalizePoint = (v: unknown): unknown =>
  isObject(v) ? { lat: v.lat ?? v.latitude, lng: v.lng ?? v.lon ?? v.longitude } : v;

/** Returns the checked, typed input, or throws a 400 listing every problem. */
export function validate<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const details = result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
  throw new ApiError(400, 'VALIDATION_ERROR', 'Some of the input is not valid', details);
}
