import type pg from 'pg';
import { pool, tx } from '../../infra/postgres.js';
import { ApiError } from '../../shared/errors.js';
import { forgetAccess } from '../auth/access.js';
import { addAccountEvent } from '../auth/auth.service.js';
import type { AuthUser } from '../auth/token.js';
import { reportProblem } from '../ops/problems.js';
import { metresBetween } from '../orders/eta.js';
import { MAX_DELIVERY_KM } from '../orders/order.service.js';
import type { MenuItemChange, MenuItemInput, RestaurantChange, RestaurantQuery } from './restaurant.schema.js';

type Restaurant = { id: string; name: string; lat: number; lng: number; prep_minutes: number; accepting_orders: boolean };
const RESTAURANT = 'r.id, u.name, r.lat, r.lng, r.prep_minutes, r.accepting_orders';
const FROM = 'FROM restaurants r JOIN users u ON u.id = r.id';
const PAGE = 100;
const MAX_DISHES = 500;

const notFound = () => new ApiError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
const noDish = () => new ApiError(404, 'DISH_NOT_FOUND', 'This restaurant has no dish with this id');

/** Restaurants a customer can order from. Test ones are only listed in test mode. */
export async function listRestaurants({ q, lat, lng, page }: RestaurantQuery, testMode: boolean) {
  const here = lat === undefined || lng === undefined ? null : { lat, lng };
  // A rough box in SQL, which the index can answer. 111 km is one degree of latitude.
  const dLat = MAX_DELIVERY_KM / 111;
  const dLng = here && dLat / Math.max(0.01, Math.cos((here.lat * Math.PI) / 180));
  const { rows } = await pool.query<Restaurant>(
    `SELECT ${RESTAURANT} ${FROM}
      WHERE u.status = 'active' AND (NOT u.is_test OR $1)
        AND ($2::text IS NULL OR strpos(lower(u.name), lower($2)) > 0)
        AND ($3::float IS NULL OR (r.lat BETWEEN $3 - $5::float AND $3 + $5 AND r.lng BETWEEN $4::float - $6::float AND $4 + $6))
      ORDER BY (r.lat - $3) ^ 2 + ((r.lng - $4) * $5 / $6) ^ 2, u.name, r.id
      LIMIT ${PAGE + 1} OFFSET $7`,
    [testMode, q || null, here?.lat ?? null, here?.lng ?? null, dLat, dLng ?? dLat, (page - 1) * PAGE],
  );
  const restaurants = rows
    .slice(0, PAGE)
    .map((r) => ({ ...r, distance_m: here && Math.round(metresBetween(here, r)) }))
    .filter((r) => r.distance_m === null || r.distance_m <= MAX_DELIVERY_KM * 1000); // cuts the corners off the box
  return { restaurants, next_page: rows.length > PAGE ? page + 1 : null };
}

/** One that isn't approved, or was blocked, only sees itself. For customers it doesn't exist. */
const VISIBLE = "(u.status = 'active' OR r.id = $2 OR $3)";
const seenBy = (viewer: AuthUser) => [viewer.id, viewer.role === 'admin'];

export async function getRestaurant(id: string, viewer: AuthUser): Promise<Restaurant> {
  const { rows } = await pool.query<Restaurant>(`SELECT ${RESTAURANT} ${FROM} WHERE r.id = $1 AND ${VISIBLE}`, [id, ...seenBy(viewer)]);
  if (!rows[0]) throw notFound();
  return rows[0];
}

/**
 * A new name or address needs a new approval. Otherwise an approved restaurant could turn into a copy of the one
 * next door. Orders it already has go on. In test mode nobody approves anything.
 */
export async function changeRestaurant(owner: AuthUser, change: RestaurantChange, testMode: boolean): Promise<Restaurant> {
  const { id } = owner;
  await tx(async (db) => {
    const { rows } = await db.query<Restaurant & { status: string }>(`SELECT ${RESTAURANT}, u.status ${FROM} WHERE r.id = $1 FOR UPDATE`, [id]);
    const before = rows[0]!;
    const isOther = (['name', 'lat', 'lng'] as const).some((field) => change[field] !== undefined && change[field] !== before[field]);
    if (change.name) await db.query('UPDATE users SET name = $2 WHERE id = $1', [id, change.name]);
    await db.query(
      `UPDATE restaurants SET lat = coalesce($2, lat), lng = coalesce($3, lng),
              prep_minutes = coalesce($4, prep_minutes), accepting_orders = coalesce($5, accepting_orders)
        WHERE id = $1`,
      [id, change.lat, change.lng, change.prep_minutes, change.accepting_orders],
    );
    if (!isOther || testMode || before.status !== 'active') return;
    await db.query("UPDATE users SET status = 'pending' WHERE id = $1", [id]);
    const { name, lat, lng } = before;
    const data = { from: { name, lat, lng }, to: { name, lat, lng, ...change } };
    await addAccountEvent(db, id, 'RESTAURANT_CHANGED', data, id);
    await reportProblem('RESTAURANT_CHANGED', { subject: id, data, again: true }, db);
  });
  forgetAccess(id);
  return getRestaurant(id, owner);
}

/** What customers can order now. The owner also sees the dishes that are switched off. */
export async function listMenu(restaurantId: string, viewer: AuthUser) {
  const { rows } = await pool.query(
    `SELECT m.id, m.name, m.price, m.available
       ${FROM} LEFT JOIN menu_items m ON m.restaurant_id = r.id AND (m.available OR r.id = $2)
      WHERE r.id = $1 AND ${VISIBLE} ORDER BY m.name, m.id`,
    [restaurantId, ...seenBy(viewer)],
  );
  if (!rows.length) throw notFound();
  return rows.filter((r) => r.id !== null); // the LEFT JOIN gives one empty row for an empty menu
}

/** Locks the menu, so that two clicks on "add" take turns. Throws if another dish already has this name. */
async function checkMenu(db: pg.ClientBase, restaurantId: string, name: string | undefined, dishId: string | null): Promise<number> {
  await db.query('SELECT 1 FROM restaurants WHERE id = $1 FOR UPDATE', [restaurantId]);
  const { rows } = await db.query<{ total: number; same: number }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE lower(name) = lower($2) AND id IS DISTINCT FROM $3::uuid)::int AS same
       FROM menu_items WHERE restaurant_id = $1`,
    [restaurantId, name ?? null, dishId],
  );
  if (rows[0]!.same) throw new ApiError(409, 'DISH_EXISTS', 'You already have a dish with this name');
  return rows[0]!.total;
}

export async function addMenuItem(restaurantId: string, input: MenuItemInput) {
  return tx(async (db) => {
    const total = await checkMenu(db, restaurantId, input.name, null);
    if (total >= MAX_DISHES) throw new ApiError(409, 'MENU_FULL', `A menu holds at most ${MAX_DISHES} dishes`);
    const { rows } = await db.query(
      `INSERT INTO menu_items (restaurant_id, name, price, available)
       VALUES ($1, $2, $3, $4) RETURNING id, name, price, available`,
      [restaurantId, input.name, input.price, input.available],
    );
    return rows[0];
  });
}

/** Orders that were already placed keep the name and price they had. */
export async function changeMenuItem(restaurantId: string, dishId: string, change: MenuItemChange) {
  return tx(async (db) => {
    await checkMenu(db, restaurantId, change.name, dishId);
    const { rows } = await db.query(
      `UPDATE menu_items SET name = coalesce($3, name), price = coalesce($4, price), available = coalesce($5, available)
        WHERE id = $1 AND restaurant_id = $2 RETURNING id, name, price, available`,
      [dishId, restaurantId, change.name, change.price, change.available],
    );
    if (!rows[0]) throw noDish();
    return rows[0];
  });
}

export async function removeMenuItem(restaurantId: string, dishId: string): Promise<void> {
  const { rowCount } = await pool.query('DELETE FROM menu_items WHERE id = $1 AND restaurant_id = $2', [dishId, restaurantId]);
  if (!rowCount) throw noDish();
}
