import { pool } from '../src/infra/postgres.js';
import { DEMO_PASSWORD, demoLoginsOff, demoLoginsOn } from '../src/modules/eval/demo-logins.js';

// npm run demo-logins            creates the public test logins from the README
// npm run demo-logins -- --off   nobody can log in with them any more. Do this after judging
try {
  if (process.argv.includes('--off')) {
    await demoLoginsOff();
    console.log('The test logins are off. Whoever is logged in is logged out within 30 seconds');
  } else {
    for (const { role, email } of await demoLoginsOn()) console.log(`${role.padEnd(10)} ${email}  ${DEMO_PASSWORD}`);
  }
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
