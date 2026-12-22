import { z } from 'zod';
import { id, latitude, longitude } from '../../shared/validation.js';

export const role = z.enum(['customer', 'restaurant', 'rider', 'admin']);
export type Role = z.infer<typeof role>;

const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .meta({ format: 'email' }) // for the docs; the next line does the checking
  .pipe(z.email());

const account = {
  name: z.string().trim().min(1).max(100),
  email,
  // bcrypt ignores everything after 72 bytes, so refuse longer ones instead of cutting them.
  password: z
    .string()
    .min(8)
    .refine((p) => Buffer.byteLength(p) <= 72, 'Must be at most 72 bytes'),
};

// There is no admin here: admins are only made with `npm run create-admin`.
export const registerBody = z.discriminatedUnion('role', [
  z.object({ role: z.literal('customer'), ...account }),
  z.object({ role: z.literal('rider'), ...account }),
  z.object({
    role: z.literal('restaurant'),
    ...account,
    lat: latitude,
    lng: longitude,
    prep_minutes: z.number().int().min(1).max(180).default(15),
  }),
]);
export type RegisterInput = z.output<typeof registerBody>;

export const loginBody = z.object({ email, password: z.string().min(1) });
export const newAdmin = z.object(account);

export const user = z.object({ id, role, name: z.string(), email: z.string().nullable() });
export type User = z.infer<typeof user>;

export const session = z.object({ user, token: z.string() });
