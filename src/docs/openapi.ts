import { z } from 'zod';
import { loginBody, registerBody, session, user } from '../modules/auth/auth.schema.js';
import { actors, actorsBody } from '../modules/eval/eval.schema.js';
import { createOrderBody, orderStatus, orderView, statusBody } from '../modules/orders/order.schema.js';
import { menuItem, menuItemBody, restaurant } from '../modules/restaurants/restaurant.schema.js';

// Built from the same Zod schemas that check requests, so the docs can't drift from the code.
const json = (schema: z.ZodType, io: 'input' | 'output') => {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, { io });
  return { 'application/json': { schema: rest } };
};
const body = (schema: z.ZodType, example?: object) => {
  const content = json(schema, 'input');
  return { required: true, content: { 'application/json': { ...content['application/json'], example } } };
};
const reply = (description: string, schema: z.ZodType) => ({
  description,
  content: json(schema, 'output'),
});

const errorBody = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.array(z.object({ path: z.string(), message: z.string() })),
  }),
});
const error = (description: string) => reply(description, errorBody);
const health = z.object({ status: z.string(), postgres: z.string(), redis: z.string() });
const auth = [{ bearer: [] }];
const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };

const orderExample = {
  restaurant_id: '7d3c9a52-1f4e-4b8a-9c61-2e5f8d0b4a17',
  items: [{ menu_item_id: '0b8e2f6d-5a3c-4e71-8d94-6c1f7a2b3e58', qty: 2 }],
  drop: { lat: 12.9716, lng: 77.5946 },
};
const testOrderExample = {
  restaurant_id: '7d3c9a52-1f4e-4b8a-9c61-2e5f8d0b4a17',
  items: [{ name: 'Dosa', price: 120, qty: 1 }],
  drop: { lat: 12.9716, lng: 77.5946 },
};

export function buildOpenApi({ evalHooks }: { evalHooks: boolean }) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Tomato Live',
      version: '0.1.0',
      description: 'Order dispatch and live rider tracking. Every error uses the same format.',
    },
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    },
    paths: {
      '/health': {
        get: {
          tags: ['System'],
          summary: 'Is the service up?',
          responses: { 200: reply('Up', health), 503: reply('Postgres or Redis is down', health) },
        },
      },
      '/api/auth/register': {
        post: {
          tags: ['Auth'],
          summary: 'Create a customer, restaurant or rider account',
          requestBody: body(registerBody),
          responses: {
            201: reply('Account created', session),
            400: error('Input not valid'),
            409: error('Email already used'),
          },
        },
      },
      '/api/auth/login': {
        post: {
          tags: ['Auth'],
          summary: 'Get a token, valid for 24 hours',
          requestBody: body(loginBody),
          responses: {
            200: reply('Logged in', session),
            400: error('Input not valid'),
            401: error('Wrong email or password'),
          },
        },
      },
      '/api/auth/me': {
        get: {
          tags: ['Auth'],
          summary: 'The logged-in user',
          security: auth,
          responses: { 200: reply('The user', z.object({ user })), 401: error('Not logged in') },
        },
      },
      '/api/orders': {
        post: {
          tags: ['Orders'],
          summary: 'Place an order (customers)',
          description:
            'Send the same Idempotency-Key when retrying: you get the same order back, never a second one. ' +
            'The total is worked out from menu prices. Also accepted: restaurantId, quantity, unit_price, ' +
            'and delivery_location, dropoff or location for drop.' +
            (evalHooks
              ? ' Test mode: items may give name and price instead of menu_item_id; with no items one test ' +
                'item is used, and with no drop the restaurant position is used.'
              : ''),
          security: auth,
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: true,
              description: 'A new random value per order, such as a UUID. Reuse it only to retry.',
              schema: { type: 'string', maxLength: 255 },
            },
          ],
          requestBody: body(createOrderBody({ evalHooks }), evalHooks ? testOrderExample : orderExample),
          responses: {
            201: reply('Placed, or the same order again for a retry (then Idempotent-Replayed: true)', orderView),
            400: error('Input not valid, or no Idempotency-Key'),
            401: error('Not logged in'),
            403: error('Not a customer'),
            409: error('IDEMPOTENCY_KEY_REUSED: this key was used for a different order'),
            422: error('Unknown restaurant, or an item not on its menu'),
          },
        },
        get: {
          tags: ['Orders'],
          summary: 'Your 50 most recent orders',
          description: "Customers and restaurants see their own, riders the ones assigned to them, admins all.",
          security: auth,
          parameters: [{ name: 'status', in: 'query', schema: { type: 'string', enum: orderStatus.options } }],
          responses: { 200: reply('Orders, newest first', z.object({ orders: z.array(orderView) })), 401: error('Not logged in') },
        },
      },
      '/api/orders/{id}': {
        get: {
          tags: ['Orders'],
          summary: 'One order',
          description: 'For its customer, its restaurant, its rider (or a rider it is offered to) and admins.',
          security: auth,
          parameters: [idParam],
          responses: {
            200: reply('The order', orderView),
            401: error('Not logged in'),
            403: error('Not your order'),
            404: error('No such order'),
          },
        },
      },
      '/api/orders/{id}/status': {
        post: {
          tags: ['Orders'],
          summary: 'Move an order to its next status',
          description: [
            'Allowed moves:',
            '- PLACED → ACCEPTED: restaurant, once paid (the payment webhook also does this)',
            '- ACCEPTED → READY: restaurant',
            '- READY → PICKED_UP → DELIVERED: the assigned rider',
            '- → CANCELLED: customer while PLACED, restaurant while PLACED or ACCEPTED, admin until PICKED_UP',
            '',
            'Repeating a move that already happened returns 200 and changes nothing.',
          ].join('\n'),
          security: auth,
          parameters: [idParam],
          requestBody: body(statusBody, { status: 'READY' }),
          responses: {
            200: reply('The order after the change', orderView),
            400: error('Input not valid'),
            401: error('Not logged in'),
            403: error('Not your order, not the assigned rider, or not your role'),
            404: error('No such order'),
            409: error('ILLEGAL_TRANSITION or PAYMENT_REQUIRED'),
          },
        },
      },
      '/api/restaurants': {
        get: {
          tags: ['Restaurants'],
          summary: 'Restaurants',
          security: auth,
          responses: { 200: reply('Up to 100 restaurants', z.object({ restaurants: z.array(restaurant) })) },
        },
      },
      '/api/restaurants/{id}/menu': {
        get: {
          tags: ['Restaurants'],
          summary: 'What can be ordered now',
          security: auth,
          parameters: [idParam],
          responses: {
            200: reply('Available items', z.object({ items: z.array(menuItem) })),
            404: error('No such restaurant'),
          },
        },
        post: {
          tags: ['Restaurants'],
          summary: 'Add an item to your own menu (restaurants)',
          security: auth,
          parameters: [idParam],
          requestBody: body(menuItemBody, { name: 'Masala dosa', price: 120 }),
          responses: {
            201: reply('Added', menuItem),
            400: error('Input not valid'),
            403: error('Not your restaurant'),
          },
        },
      },
      ...(evalHooks && {
        '/api/eval/actors': {
          post: {
            tags: ['Test hooks'],
            summary: 'Create test users with tokens',
            description: 'Riders are offline until they send their first location.',
            requestBody: body(actorsBody),
            responses: { 201: reply('Users created', actors), 400: error('Input not valid') },
          },
        },
      }),
    },
  };
}
