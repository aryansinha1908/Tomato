import { z } from 'zod';

// Neon's URL says sslmode=require. The pg library already treats that as verify-full
// (encrypt, and check we reached the real server) but warns that this will change.
// Saying verify-full ourselves keeps the strict check and stops the warning.
function verifyTls(url: string): string {
  return url.replace(/([?&]sslmode=)(prefer|require|verify-ca)(?=&|$)/, '$1verify-full');
}

/** The judges' test value. It is in this public repository, so anyone can sign payments with it. */
export const PUBLIC_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

// Each requirement adds the variables it needs here.
const variables = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }).transform(verifyTls),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  JWT_SECRET: z.string().min(32),
  WEBHOOK_SECRET: z.string().min(16),
  // How long a rider has to accept an offer. Tests make it shorter.
  OFFER_TTL_MS: z.coerce.number().int().min(100).default(30_000),
  // Without a key, customer questions are answered from templates.
  GEMINI_API_KEY: z.string().transform((s) => s.trim() || undefined).optional(),
  // Tried in this order: the free tier is often too busy. Its bigger model, gemini-3.8-flash, allows
  // only 20 requests a day.
  GEMINI_MODELS: z.string().default('gemini-3.5-flash-lite,gemini-3.1-flash-lite').transform((s) => s.split(',').map((m) => m.trim())),
  EVAL_HOOKS_ENABLED: z.stringbool().default(false),
  // Where to send a short message when something needs a person. A Slack or Discord webhook works.
  ALERT_WEBHOOK_URL: z.union([z.literal('').transform(() => undefined), z.url({ protocol: /^https?$/ })]).optional(),
});

const schema = variables.refine((v) => v.EVAL_HOOKS_ENABLED || v.WEBHOOK_SECRET !== PUBLIC_WEBHOOK_SECRET, {
  path: ['WEBHOOK_SECRET'],
  message: 'This is the public test value, which only works together with EVAL_HOOKS_ENABLED=true. Make your own: openssl rand -hex 32',
});

export type Config = z.infer<typeof schema>;

export function parseConfig(env: Record<string, string | undefined>): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    // Name the variables only. Never print values: they contain passwords.
    const problems = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment variables:\n${problems.join('\n')}`);
  }
  return result.data;
}
