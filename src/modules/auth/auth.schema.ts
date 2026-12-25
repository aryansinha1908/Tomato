import { z } from 'zod';
import { hasContacts } from '../../shared/text.js';
import { id, latitude, longitude } from '../../shared/validation.js';

export const role = z.enum(['customer', 'restaurant', 'rider', 'admin']);
export type Role = z.infer<typeof role>;
export const userStatus = z.enum(['pending', 'active', 'blocked']);
export type UserStatus = z.infer<typeof userStatus>;

const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .meta({ format: 'email' }) // for the docs; the next line does the checking
  .pipe(z.email());

/** A name others will read. See shared/text.ts for why it can't hold a phone number or a link. */
export const publicName = (max: number) =>
  z.string().trim().min(1).max(max).refine((s) => !hasContacts(s), 'Must not contain an email, phone number or link');

// The first ones anybody tries, and one character repeated.
const COMMON = /^(.)\1*$|^(12345678|1234567890?|123123123|87654321|password\d*|passw0rd|qwerty\d*|qwertyuiop|abcd?1234|iloveyou|letmein\d*|welcome\d*|admin\d*)$/i;
const password = z
  .string()
  .min(8)
  // bcrypt ignores everything after 72 bytes, so refuse longer ones instead of cutting them.
  .refine((p) => Buffer.byteLength(p) <= 72, 'Must be at most 72 bytes')
  .refine((p) => !COMMON.test(p), 'Too easy to guess');

const account = { name: publicName(100), email, password };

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
export const newAdmin = z.object({ ...account, password: password.min(12) });
export const passwordBody = z.object({ current: z.string().min(1), new: password });

export const user = z.object({
  id,
  role,
  name: z.string(),
  email: z.string().nullable(),
  status: userStatus.meta({ description: 'New riders and restaurants are pending until an admin approves them' }),
});
export type User = z.infer<typeof user>;

export const session = z.object({ user, token: z.string() });
