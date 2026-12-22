import { pool } from '../../infra/postgres.js';
import { ApiError } from '../../shared/errors.js';
import type { MenuItemInput } from './restaurant.schema.js';

export async function listRestaurants() {
  const { rows } = await pool.query(
    `SELECT r.id, u.name, r.lat, r.lng, r.prep_minutes
       FROM restaurants r JOIN users u ON u.id = r.id
      ORDER BY u.name, r.id LIMIT 100`,
  );
  return rows;
}

/** What customers can order now. */
export async function listMenu(restaurantId: string) {
  const { rows } = await pool.query(
    `SELECT m.id, m.name, m.price, m.available
       FROM restaurants r LEFT JOIN menu_items m ON m.restaurant_id = r.id AND m.available
      WHERE r.id = $1 ORDER BY m.name`,
    [restaurantId],
  );
  if (!rows.length) throw new ApiError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
  return rows.filter((r) => r.id !== null); // the LEFT JOIN gives one empty row for an empty menu
}

export async function addMenuItem(restaurantId: string, input: MenuItemInput) {
  const { rows } = await pool.query(
    `INSERT INTO menu_items (restaurant_id, name, price, available)
     VALUES ($1, $2, $3, $4) RETURNING id, name, price, available`,
    [restaurantId, input.name, input.price, input.available],
  );
  return rows[0];
}
