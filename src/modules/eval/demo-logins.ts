import type { RegisterInput, Role } from '../auth/auth.schema.js';
import { createAdmin, register, setPassword } from '../auth/auth.service.js';
import { addMenuItem } from '../restaurants/restaurant.service.js';

// One login per role, for whoever tests the live site. They are public: the README lists them.
export const DEMO_PASSWORD = 'tomato-demo-login';
const demo = { password: DEMO_PASSWORD };
const kitchen = { lat: 12.2958, lng: 76.6394, prep_minutes: 10 }; // Mysuru, far from test runs in Bengaluru

const accounts: (RegisterInput | (typeof demo & { role: 'admin'; name: string; email: string }))[] = [
  { role: 'customer', name: 'Demo Customer', email: 'demo.customer@example.com', ...demo },
  { role: 'restaurant', name: 'Demo Kitchen', email: 'demo.restaurant@example.com', ...demo, ...kitchen },
  { role: 'rider', name: 'Demo Rider', email: 'demo.rider@example.com', ...demo },
  { role: 'admin', name: 'Demo Admin', email: 'demo.admin@example.com', ...demo },
];

/** Creates the logins, or switches them back on. Returns one line per login. */
export async function demoLoginsOn(): Promise<{ role: Role; email: string }[]> {
  for (const account of accounts) {
    if (await setPassword(account.email, account.role, DEMO_PASSWORD)) continue;
    if (account.role === 'admin') {
      await createAdmin(account, { test: true });
      continue;
    }
    const { user } = await register(account, { test: true });
    if (account.role === 'restaurant') {
      await addMenuItem(user.id, { name: 'Masala dosa', price: 120, available: true });
      await addMenuItem(user.id, { name: 'Filter coffee', price: 40, available: true });
    }
  }
  return accounts.map(({ role, email }) => ({ role, email }));
}

/** The accounts stay, because orders may belong to them, but nobody can log in to them. */
export async function demoLoginsOff(): Promise<void> {
  for (const { email, role } of accounts) await setPassword(email, role, null);
}
