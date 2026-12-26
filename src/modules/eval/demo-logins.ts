import { pool, tx } from '../../infra/postgres.js';
import type { RegisterInput, Role } from '../auth/auth.schema.js';
import { createAdmin, register, setPassword } from '../auth/auth.service.js';
import type { AuthUser } from '../auth/token.js';
import { lockOrder, type OrderRow } from '../orders/order.queries.js';
import { announceChange, applyTransition } from '../orders/order.service.js';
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

const MENU = [
  { name: 'Masala dosa', price: 120, available: true },
  { name: 'Filter coffee', price: 40, available: true },
];

/**
 * Cleans up what earlier visitors left behind, whenever someone logs in with a demo login: orders that their
 * rider took and never delivered, and dishes they added. Not the newest: someone may just be logging in again.
 */
const LEFT_BEHIND = "now() - interval '30 minutes'";
export async function tidyDemo({ id, role }: AuthUser): Promise<void> {
  if (role === 'restaurant') {
    await pool.query(`DELETE FROM menu_items WHERE restaurant_id = $1 AND NOT (name = ANY($2)) AND created_at < ${LEFT_BEHIND}`, [
      id,
      MENU.map((dish) => dish.name),
    ]);
  }
  if (role !== 'rider') return;
  const left = `rider_id = $1 AND status IN ('READY', 'PICKED_UP') AND assigned_at < ${LEFT_BEHIND}`;
  const { rows } = await pool.query<OrderRow>(`SELECT * FROM orders WHERE ${left}`, [id]);
  for (const { id: orderId, status } of rows) {
    const done = await tx(async (db) => {
      const order = await lockOrder(db, orderId);
      const { rowCount } = await db.query(`SELECT 1 FROM orders WHERE ${left} AND id = $2`, [id, orderId]);
      if (order && rowCount) await applyTransition(db, order, 'CANCELLED', null, { reason: 'The demo rider left it behind' });
      return rowCount;
    });
    if (done) announceChange(orderId, status, 'CANCELLED', null);
  }
}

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
      for (const dish of MENU) await addMenuItem(user.id, dish);
    }
  }
  return accounts.map(({ role, email }) => ({ role, email }));
}

/** The accounts stay, because orders may belong to them, but nobody can log in to them. */
export async function demoLoginsOff(): Promise<void> {
  for (const { email, role } of accounts) await setPassword(email, role, null);
}
