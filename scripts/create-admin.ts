import { createInterface } from 'node:readline/promises';
import { pool } from '../src/infra/postgres.js';
import { newAdmin } from '../src/modules/auth/auth.schema.js';
import { createAdmin } from '../src/modules/auth/auth.service.js';
import { ApiError } from '../src/shared/errors.js';
import { validate } from '../src/shared/validation.js';

// Asks for the details, so the password doesn't end up in your shell history.
const ask = createInterface({ input: process.stdin, output: process.stdout });
try {
  const name = await ask.question('Name: ');
  const email = await ask.question('Email: ');
  const password = await ask.question('Password (12+ characters, shown as you type): ');
  const admin = await createAdmin(validate(newAdmin, { name, email, password }));
  console.log(`Created admin ${admin.email}`);
} catch (err) {
  console.error((err as Error).message);
  if (err instanceof ApiError) err.details.forEach((d) => console.error(`  ${d.path}: ${d.message}`));
  process.exitCode = 1;
} finally {
  ask.close();
  await pool.end();
}
