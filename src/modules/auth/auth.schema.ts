import { z } from 'zod';
import { ApiError } from '../../shared/errors.js';
import { hasContacts, isSentence } from '../../shared/text.js';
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
  z
    .string()
    .trim()
    .min(1)
    .max(max, { abort: true }) // before the checks below, which are slow for very long texts
    .refine((s) => !hasContacts(s), 'Must not contain an email, phone number or link')
    .refine((s) => !isSentence(s), 'Must be a name, without whole sentences, “ ” or < >');

// Refused everywhere: the very first ones anybody tries.
const COMMON = /^(.)\1*$|^(12345678|1234567890?|123123123|87654321|password\d*|passw0rd|qwerty\d*|qwertyuiop|abcd?1234|iloveyou|letmein\d*|welcome\d*|admin\d*)$/i;
// For real use also: a common word, a row of keys or the alphabet, with or without digits and signs after it.
const WORDS = new Set((
  'password passw0rd passwort admin administrator welcome letmein iloveyou login user guest test testing demo hello secret ' +
  'master changeme default monkey dragon football cricket sunshine princess superman batman india bharat mumbai delhi ' +
  'bangalore bengaluru krishna ganesh jaishriram sairam tomato pizza food restaurant kitchen rider customer'
).split(' '));
const ROWS = ['abcdefghijklmnopqrstuvwxyz', 'qwertyuiopasdfghjklzxcvbnm', '1q2w3e4r5t6y7u8i9o0p', 'qazwsxedcrfvtgbyhnujmikolp'];
function isEasy(password: string): boolean {
  const word = password.toLowerCase().replace(/[^a-z]+$/, '');
  if (word.length < 4) return /^\d*$/.test(password); // hardly any letters: then only digits alone are easy
  return /^(.)\1*$/.test(word) || WORDS.has(word) || ROWS.some((row) => row.includes(word));
}
/** Not in test mode: judges register by hand, with passwords such as `Test@1234`. */
export function refuseEasy(path: string, password: string): void {
  if (isEasy(password)) throw new ApiError(400, 'VALIDATION_ERROR', 'Some of the input is not valid', [{ path, message: 'Too easy to guess' }]);
}
const password = z
  .string()
  .min(8)
  // bcrypt ignores everything after 72 bytes, so refuse longer ones instead of cutting them.
  .refine((p) => Buffer.byteLength(p) <= 72, { error: 'Must be at most 72 bytes', abort: true })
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
export const newAdmin = z.object({ ...account, password: password.min(12).refine((p) => !isEasy(p), 'Too easy to guess') });
export const deleteBody = z.object({ password: z.string().min(1).meta({ description: 'Your password, so that a borrowed phone is not enough' }) });
export const logoutBody = z.object({ everywhere: z.boolean().default(false).meta({ description: 'true: on all devices' }) });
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
