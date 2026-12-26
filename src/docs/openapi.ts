import { z } from 'zod';
import { deleteBody, loginBody, logoutBody, passwordBody, registerBody, session, user } from '../modules/auth/auth.schema.js';
import { offerList } from '../modules/dispatch/dispatch.schema.js';
import { actors, actorsBody } from '../modules/eval/eval.schema.js';
import { locationBody, riderStatus } from '../modules/locations/location.schema.js';
import {
  accountHistory,
  history,
  historyQuery,
  problem,
  problemPage,
  problemQuery,
  refundBody,
  resolveBody,
  stats,
  userPage,
  userQuery,
  userStatusBody,
} from '../modules/ops/ops.schema.js';
import { createOrderBody, listQuery, orderPage, orderView, removeRiderBody, reportBody, reportList, statusBody } from '../modules/orders/order.schema.js';
import { paymentSucceeded, webhookReply } from '../modules/payments/payment.schema.js';
import {
  menuItem,
  menuItemBody,
  menuItemChange,
  restaurant,
  restaurantChange,
  restaurantPage,
  restaurantQuery,
} from '../modules/restaurants/restaurant.schema.js';
import { askBody, lateOrderList, supportAnswer } from '../modules/support/support.schema.js';
import { ticket, trackEvent } from '../modules/tracking/tracking.schema.js';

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
const tooMany = {
  ...error('RATE_LIMITED: too many requests. Wait as long as Retry-After says'),
  headers: { 'Retry-After': { description: 'Seconds to wait', schema: { type: 'integer' } } },
};
const health = z.object({
  status: z.string(),
  postgres: z.string(),
  redis: z.string(),
  dispatch: z.enum(['ok', 'stalled', 'unknown']).meta({
    description: 'stalled: an order needs attention, and nobody takes care of it. unknown: the database did not answer',
  }),
});
/** The fields of a query schema, as the separate parameters OpenAPI wants. */
const query = (schema: z.ZodType) => {
  const { properties = {} } = z.toJSONSchema(schema, { io: 'input' }) as { properties?: Record<string, { description?: string }> };
  return Object.entries(properties).map(([name, { description, ...rest }]) => ({ name, in: 'query', description, schema: rest }));
};
const loggedOut = error('UNAUTHENTICATED: no token, or it has expired or was logged out');
const notAdmin = error('Not an admin');
const auth = [{ bearer: [] }];
const pending = error('ACCOUNT_PENDING: an admin has to approve you first. FORBIDDEN: not your own account');
const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };

const orderExample = {
  restaurant_id: '7d3c9a52-1f4e-4b8a-9c61-2e5f8d0b4a17',
  items: [{ menu_item_id: '0b8e2f6d-5a3c-4e71-8d94-6c1f7a2b3e58', qty: 2 }],
  drop: { lat: 12.9716, lng: 77.5946 },
  notes: 'No onions, please',
  address: 'Flat 4B, third floor',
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
      description:
        'Order dispatch and live rider tracking. Money is always in whole rupees: 240 is ₹240, ' +
        'without paise.\n\nEvery error uses the same format, and `code` is made for programs. Any request can also get ' +
        'BODY_TOO_LARGE, INVALID_JSON, INVALID_TEXT, BAD_REQUEST or NOT_FOUND, and with a login FORBIDDEN (403: not ' +
        'your role, or not yours), RATE_LIMITED (429, far above ' +
        'normal use) or ACCOUNT_BLOCKED (403). INTERNAL_ERROR (500) is our mistake. UNAVAILABLE (503) means ' +
        'that the database did not answer: try again after Retry-After.' +
        (evalHooks ? '\n\n[Try it in the browser](/playground), without writing any requests.' : ''),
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
          description:
            'New restaurants and riders are `pending`: they can log in, but get no orders until an admin approves them.' +
            (evalHooks ? ' In test mode they are active at once.' : ''),
          requestBody: body(registerBody),
          responses: {
            201: reply('Account created', session),
            400: error('Input not valid'),
            409: error('EMAIL_TAKEN'),
            429: tooMany,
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
            401: error('INVALID_CREDENTIALS: wrong email or password'),
            429: tooMany,
          },
        },
      },
      '/api/auth/me': {
        get: {
          tags: ['Auth'],
          summary: 'The logged-in user',
          security: auth,
          responses: { 200: reply('The user', z.object({ user })), 401: loggedOut },
        },
        delete: {
          tags: ['Auth'],
          summary: 'Delete your account',
          description: 'Your name, email, notes and exact addresses are removed. The orders stay, without them.',
          security: auth,
          requestBody: body(deleteBody),
          responses: {
            204: { description: 'Deleted' },
            400: error('Input not valid'),
            401: error('INVALID_CREDENTIALS: the password is wrong'),
            403: error('SHARED_ACCOUNT: a public demo login'),
            409: error('ACCOUNT_BUSY: you still have an unfinished order or an open refund. LAST_ADMIN: nobody else could run this'),
            429: tooMany,
          },
        },
      },
      '/api/auth/logout': {
        post: {
          tags: ['Auth'],
          summary: 'Log out on this device, or everywhere',
          security: auth,
          requestBody: { ...body(logoutBody, { everywhere: false }), required: false },
          responses: {
            204: { description: 'Logged out. It takes up to 30 seconds until every process knows' },
            401: loggedOut,
            403: error('SHARED_ACCOUNT: with a public demo login, only this device'),
          },
        },
      },
      '/api/auth/password': {
        post: {
          tags: ['Auth'],
          summary: 'Change your password. Ends all other logins',
          security: auth,
          requestBody: body(passwordBody),
          responses: {
            200: reply('Changed, with a new token', session),
            400: error('Input not valid, or too easy to guess'),
            401: error('INVALID_CREDENTIALS: the current password is wrong'),
            403: error('SHARED_ACCOUNT'),
            429: tooMany,
          },
        },
      },
      '/api/orders': {
        post: {
          tags: ['Orders'],
          summary: 'Place an order (customers)',
          description:
            'Send the same Idempotency-Key when retrying: you get the same order back, never a second one. ' +
            'The total is worked out from menu prices. Also accepted: restaurantId, quantity, unit_price, ' +
            'delivery_location, dropoff or location for drop, note or instructions for notes, and delivery_address or ' +
            'delivery_instructions for address. ' +
            (evalHooks
              ? 'Test mode: at a restaurant without a menu, items may give name and price instead of menu_item_id, ' +
                'and with no items one test item is used. With no drop the restaurant position is used. Fields we ' +
                "don't know are listed in ignored_fields. Without test mode they are an error."
              : 'Any other field is an error, so that nothing you write gets lost.'),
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
            400: error('VALIDATION_ERROR, also when two spellings of one field say different things, or IDEMPOTENCY_KEY_REQUIRED'),
            401: loggedOut,
            403: error('Not a customer'),
            409: error('IDEMPOTENCY_KEY_REUSED: this key was used for a different order'),
            422: error(
              'UNKNOWN_RESTAURANT, RESTAURANT_CLOSED, MENU_ITEM_UNAVAILABLE, NOTHING_TO_PAY, or TOO_FAR: more than ' +
                (evalHooks
                  ? '200 km from the restaurant (25 without test mode), or MENU_ITEM_REQUIRED: this restaurant has a menu'
                  : '25 km from the restaurant'),
            ),
            429: tooMany,
          },
        },
        get: {
          tags: ['Orders'],
          summary: 'Your orders, newest first, in pages',
          description: "Customers and restaurants see their own, riders the ones assigned to them, admins all.",
          security: auth,
          parameters: query(listQuery),
          responses: { 200: reply('One page', orderPage), 400: error('Input not valid'), 401: loggedOut },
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
            401: loggedOut,
            403: error('Not your order'),
            404: error('ORDER_NOT_FOUND'),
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
            '',
            'Orders that go nowhere are cancelled by the system: unpaid after an hour, not cooked after 3 hours (or an',
            'hour after its promise, if that is later), or without a rider for 2 hours. When a paid order is',
            'cancelled, refund_owed says how much goes back.',
          ].join('\n'),
          security: auth,
          parameters: [idParam],
          requestBody: body(statusBody, { status: 'READY' }),
          responses: {
            200: reply('The order after the change', orderView),
            400: error('Input not valid'),
            401: loggedOut,
            403: error('FORBIDDEN: not your order or not your role. NOT_ASSIGNED_RIDER: another rider has it'),
            404: error('No such order'),
            409: error('ILLEGAL_TRANSITION or PAYMENT_REQUIRED'),
          },
        },
      },
      '/api/orders/{id}/unassign': {
        post: {
          tags: ['Orders'],
          summary: 'Take the order away from its rider',
          description: [
            'The rider can give an order back until the pickup, for example with a flat tyre. The order stays READY,',
            'and we look for another rider at once. Whoever does that 5 times in 24 hours gets no offers for a day.',
            '',
            'An admin can also do it after the pickup, when a rider has disappeared with the food. Then the order is',
            'ACCEPTED again and the restaurant cooks it once more, or READY with `food_is_back: true`. From there,',
            'an admin can also cancel it.',
          ].join('\n'),
          security: auth,
          parameters: [idParam],
          requestBody: { ...body(removeRiderBody, { reason: 'Flat tyre' }), required: false },
          responses: {
            200: reply('The order, without a rider', orderView),
            401: loggedOut,
            403: error('Not the assigned rider or an admin'),
            404: error('No such order'),
            409: error('NO_RIDER_TO_REMOVE: no rider, or too late'),
          },
        },
      },
      '/api/orders/{id}/report': {
        post: {
          tags: ['Orders'],
          summary: 'Say that something is wrong with your order (customers)',
          description: 'Also after the delivery, and as often as needed. An admin gets it on the list of problems.',
          security: auth,
          parameters: [idParam],
          requestBody: body(reportBody, { message: 'It says delivered, but nothing arrived' }),
          responses: {
            202: reply('A person will look at it', z.object({ received: z.boolean() })),
            400: error('Input not valid'),
            401: loggedOut,
            403: error('Not your order'),
            404: error('No such order'),
            429: tooMany,
          },
        },
      },
      '/api/orders/{id}/reports': {
        get: {
          tags: ['Orders'],
          summary: 'What you reported about your order, and the replies (customers)',
          security: auth,
          parameters: [idParam],
          responses: { 200: reply('The newest first', reportList), 401: loggedOut, 403: error('Not your order'), 404: error('No such order') },
        },
      },
      '/api/orders/{id}/track': {
        get: {
          tags: ['Orders'],
          summary: 'Follow an order live (server-sent events)',
          description: [
            'A stream that stays open: `curl -N -H "Authorization: Bearer <token>" <url>`. In a browser, get a ticket',
            "first (below) and use `new EventSource(url)`, because EventSource can't send a header.",
            '',
            'The first event is a snapshot. After it, one event per change: status, assigned, location (every',
            'rider ping), eta, rider_offline. Each has the whole current state in the format below. A comment',
            'line every 15 seconds keeps the connection open.',
            '',
            'It ends when the order is delivered or cancelled, and otherwise after 4.5 minutes. Connect again',
            'to continue: you get a fresh snapshot. With more than 10 open for one order, or 30 in all' + (evalHooks ? ' (1,000 in test mode)' : '') + ',',
            'your oldest one ends.',
          ].join('\n'),
          security: [...auth, {}],
          parameters: [idParam, { name: 'ticket', in: 'query', description: 'Instead of a token', schema: { type: 'string' } }],
          responses: {
            200: {
              description: 'The events. This is the JSON in each `data:` line',
              content: { 'text/event-stream': json(trackEvent, 'output')['application/json'] },
            },
            204: { description: 'Reconnected after the last event: there is nothing more to follow' },
            401: error('No valid token or ticket'),
            403: error('Not your order'),
            404: error('No such order'),
            429: tooMany,
          },
        },
      },
      '/api/orders/{id}/track/ticket': {
        post: {
          tags: ['Orders'],
          summary: 'A ticket to follow this order from a browser',
          description: 'It opens the stream of this one order for an hour, and nothing else. A login would end up in logs.',
          security: auth,
          parameters: [idParam],
          responses: { 201: reply('The ticket', ticket), 401: loggedOut, 403: error('Not your order'), 404: error('No such order') },
        },
      },
      '/api/payments/webhook': {
        post: {
          tags: ['Payments'],
          summary: 'Payment events, sent by the payment provider',
          description: [
            'Signed with a shared secret instead of a login. The signature covers the timestamp, a dot and',
            'the exact bytes of the body: HMAC-SHA256(secret, "<t>.<raw body>"), at most 5 minutes old.',
            '',
            'payment.succeeded marks the order as paid and moves it from PLACED to ACCEPTED. Sending the',
            'same event again returns 200 and changes nothing (`duplicate`). A payment with a wrong amount is refused,',
            'but we write down that we owe it back. payment.failed goes into the history of the order.',
            '',
            'Signed payments we refuse, and events about money that we can not handle, such as a dispute (`reported`),',
            'go on the list of problems for admins. Everything else is `ignored`.',
          ].join('\n'),
          parameters: [
            {
              name: 'X-Signature',
              in: 'header',
              required: true,
              description: 't=<unix seconds>,v1=<hex HMAC-SHA256>. With several v1, one valid one is enough',
              schema: { type: 'string' },
            },
          ],
          requestBody: body(paymentSucceeded, {
            id: 'evt_5f0c2a9e',
            type: 'payment.succeeded',
            data: { order_id: '0b8e2f6d-5a3c-4e71-8d94-6c1f7a2b3e58', amount: 240 },
          }),
          responses: {
            200: reply('Received. `result` says what it did', webhookReply),
            400: error('Signed, but the input is not valid'),
            401: error('INVALID_SIGNATURE or SIGNATURE_EXPIRED'),
            404: error('No such order'),
            409: error('EVENT_ID_USED: for a payment of another order'),
            422: error('AMOUNT_MISMATCH: the amount is not the order total'),
            429: tooMany,
          },
        },
      },
      '/api/restaurants': {
        get: {
          tags: ['Restaurants'],
          summary: 'Find a restaurant',
          security: auth,
          parameters: query(restaurantQuery),
          responses: { 200: reply('100 restaurants a page', restaurantPage), 400: error('Input not valid'), 401: loggedOut },
        },
      },
      '/api/restaurants/{id}': {
        get: {
          tags: ['Restaurants'],
          summary: 'One restaurant',
          security: auth,
          parameters: [idParam],
          responses: { 200: reply('The restaurant', restaurant), 401: loggedOut, 404: error('RESTAURANT_NOT_FOUND: also if it is not approved, or blocked') },
        },
        patch: {
          tags: ['Restaurants'],
          summary: 'Change your own restaurant, or close it for a while',
          description:
            'With a new name or position, an admin has to approve you again before new orders come in.' +
            (evalHooks ? ' Not in test mode.' : ''),
          security: auth,
          parameters: [idParam],
          requestBody: body(restaurantChange, { accepting_orders: false }),
          responses: {
            200: reply('Changed', restaurant),
            400: error('Input not valid'),
            401: loggedOut,
            403: error('Not your restaurant, or SHARED_ACCOUNT: a public demo login'),
          },
        },
      },
      '/api/restaurants/{id}/menu': {
        get: {
          tags: ['Restaurants'],
          summary: 'What can be ordered now',
          description: 'The restaurant itself also sees the dishes it switched off.',
          security: auth,
          parameters: [idParam],
          responses: {
            200: reply('The dishes', z.object({ items: z.array(menuItem) })),
            401: loggedOut,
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
            401: loggedOut,
            403: error('Not your restaurant'),
            409: error('DISH_EXISTS: you already have one with this name. MENU_FULL: 500 are enough'),
          },
        },
      },
      '/api/restaurants/{id}/menu/{dishId}': {
        patch: {
          tags: ['Restaurants'],
          summary: 'Change a dish, or switch it off',
          description: 'Orders that were already placed keep the name and price they had.',
          security: auth,
          parameters: [idParam, { ...idParam, name: 'dishId' }],
          requestBody: body(menuItemChange, { available: false }),
          responses: {
            200: reply('Changed', menuItem),
            400: error('Input not valid'),
            401: loggedOut,
            403: error('Not your restaurant, or SHARED_ACCOUNT: the demo restaurant can only add dishes'),
            404: error('DISH_NOT_FOUND'),
            409: error('DISH_EXISTS: another dish has this name'),
          },
        },
        delete: {
          tags: ['Restaurants'],
          summary: 'Remove a dish',
          security: auth,
          parameters: [idParam, { ...idParam, name: 'dishId' }],
          responses: {
            204: { description: 'Removed' },
            401: loggedOut,
            403: error('Not your restaurant, or SHARED_ACCOUNT'),
            404: error('DISH_NOT_FOUND'),
          },
        },
      },
      '/api/riders/{id}/location': {
        post: {
          tags: ['Riders'],
          summary: 'Send your position (riders, every 5 seconds)',
          description: 'A rider who sends nothing for 60 seconds is offline and gets no offers.',
          security: auth,
          parameters: [idParam],
          requestBody: body(locationBody, { lat: 12.9716, lng: 77.5946 }),
          responses: {
            204: { description: 'Saved' },
            400: error('Input not valid. Latitude must be within ±85.05'),
            401: loggedOut,
            403: pending,
            422: error('IMPOSSIBLE_JUMP: over 150 km/h since your last positions' + (evalHooks ? ' (not checked in test mode)' : '')),
            429: tooMany,
            503: error('LOCATION_NOT_SAVED: Redis is down. Keep sending'),
          },
        },
      },
      '/api/riders/{id}/offline': {
        post: {
          tags: ['Riders'],
          summary: 'Stop work',
          description: 'No new offers, and open ones go to others. Orders you accepted stay yours. Your next position starts work again.',
          security: auth,
          parameters: [idParam],
          responses: { 204: { description: 'Offline' }, 401: loggedOut, 403: error('Not your own account') },
        },
      },
      '/api/riders': {
        get: {
          tags: ['Riders'],
          summary: 'The 100 riders heard from most recently (admins)',
          security: auth,
          responses: { 200: reply('Riders, latest first', z.object({ riders: z.array(riderStatus) })), 403: notAdmin },
        },
      },
      '/api/riders/{id}/offers': {
        get: {
          tags: ['Riders'],
          summary: 'Orders offered to you now',
          description: 'Each offer can be accepted for 30 seconds. After that, or when you decline, the next rider is asked.',
          security: auth,
          parameters: [idParam],
          responses: { 200: reply('Open offers', offerList), 401: loggedOut, 403: error('Not your own account') },
        },
      },
      '/api/riders/{id}/offers/{offerId}/accept': {
        post: {
          tags: ['Riders'],
          summary: 'Accept an offer',
          description: 'Accepting the same offer again returns 200 and changes nothing.',
          security: auth,
          parameters: [idParam, { ...idParam, name: 'offerId' }],
          responses: {
            200: reply('The order, now assigned to you', orderView),
            400: error('Not a valid id'),
            401: loggedOut,
            403: error('Not your own account'),
            404: error('You have no offer with this id'),
            409: error('OFFER_EXPIRED: too late. OFFER_CANCELLED or ORDER_UNAVAILABLE: the order is gone'),
          },
        },
      },
      '/api/riders/{id}/offers/{offerId}/decline': {
        post: {
          tags: ['Riders'],
          summary: 'Say no to an offer, so that the next rider is asked now',
          security: auth,
          parameters: [idParam, { ...idParam, name: 'offerId' }],
          responses: {
            204: { description: 'Declined, or already gone' },
            401: loggedOut,
            403: error('Not your own account'),
            404: error('OFFER_NOT_FOUND'),
            409: error('OFFER_ACCEPTED: give the order back with POST /api/orders/{id}/unassign'),
          },
        },
      },
      '/api/support/ask': {
        post: {
          tags: ['Support'],
          summary: 'Ask about your order (customers)',
          description: [
            'For questions such as "Where is my order?" and "Why is it late?", in any language. The answer is in',
            'English. Code writes every sentence from the database. AI only chooses which of them answer the',
            "question, so it can't invent a status, a time or a refund. Without AI you get a standard answer.",
            '',
            'Your question is sent to Google Gemini as you wrote it, without emails and phone numbers. So names or',
            'illnesses in it go there too, and on the free tier Google may use them for training. Send `ai: false` if',
            "you don't want that. Questions and answers are kept with the order for 30 days.",
          ].join('\n'),
          security: auth,
          requestBody: body(askBody, { question: 'Why is my order late?' }),
          responses: {
            200: reply('The answer', supportAnswer),
            400: error('Input not valid'),
            401: loggedOut,
            403: error('Not a customer'),
            404: error('You have no order with this id'),
            429: tooMany,
          },
        },
      },
      '/api/ops/late-orders': {
        get: {
          tags: ['Operations'],
          summary: 'Late orders and why (admins)',
          description: 'Orders that are or will be late, and those of the last 24 hours that arrived late or were cancelled late.',
          security: auth,
          responses: { 200: reply('The latest first', lateOrderList), 401: loggedOut, 403: notAdmin },
        },
      },
      '/api/ops/problems': {
        get: {
          tags: ['Operations'],
          summary: 'What a person has to look at (admins)',
          description: [
            '- PAYMENT_REFUSED (signed, but we could not use it), PAYMENT_UNHANDLED (such as a dispute), EXTRA_PAYMENT',
            '- REFUND_DUE: closes by itself once the refund is written down',
            '- NO_RIDER_AVAILABLE (15 minutes), ORDER_STUCK (30 minutes over its promise, and again an hour after you close it)',
            '- LEFT_BEHIND: its rider was blocked while carrying the food',
            '- RIDER_NOT_THERE: "picked up" or "delivered", but over 500 m away or without a signal',
            '- RIDER_GIVES_BACK (5 in a day), RESTAURANT_CHANGED (approve it again)',
            '- CUSTOMER_REPORT, and SLOTS_REPAIRED (a mistake of ours, already repaired)',
          ].join('\n'),
          security: auth,
          parameters: query(problemQuery),
          responses: { 200: reply('Newest first', problemPage), 400: error('Input not valid'), 401: loggedOut, 403: notAdmin },
        },
      },
      '/api/ops/problems/{id}/resolve': {
        post: {
          tags: ['Operations'],
          summary: 'Mark a problem as solved (admins)',
          security: auth,
          parameters: [{ ...idParam, schema: { type: 'string' } }],
          requestBody: { ...body(resolveBody, { note: 'Called the rider', reply: 'Sorry! We are sending your money back.' }), required: false },
          responses: { 200: reply('Solved', problem), 401: loggedOut, 403: notAdmin, 404: error('PROBLEM_NOT_FOUND') },
        },
      },
      '/api/ops/users': {
        get: {
          tags: ['Operations'],
          summary: 'Find accounts, such as those waiting for approval (admins)',
          security: auth,
          parameters: query(userQuery),
          responses: { 200: reply('Newest first', userPage), 400: error('Input not valid'), 401: loggedOut, 403: notAdmin },
        },
      },
      '/api/ops/users/{id}/status': {
        post: {
          tags: ['Operations'],
          summary: 'Approve or block an account (admins)',
          description:
            'Blocking a rider gives their open orders to others. Food they already carry becomes the problem LEFT_BEHIND. ' +
            'Blocking a restaurant or a customer cancels what is not cooked or paid yet.',
          security: auth,
          parameters: [idParam],
          requestBody: body(userStatusBody, { status: 'active' }),
          responses: {
            200: reply('Changed. Blocking reaches every process within 30 seconds', userPage.shape.users.element),
            400: error('Input not valid'),
            401: loggedOut,
            403: error('Not an admin, or SHARED_ACCOUNT: a public demo login'),
            404: error('USER_NOT_FOUND'),
            409: error('OWN_ACCOUNT: not your own'),
          },
        },
      },
      '/api/ops/users/{id}/history': {
        get: {
          tags: ['Operations'],
          summary: 'Who approved or blocked an account, and what a restaurant changed (admins)',
          security: auth,
          parameters: [idParam],
          responses: { 200: reply('The newest first', accountHistory), 401: loggedOut, 403: notAdmin },
        },
      },
      '/api/ops/stats': {
        get: {
          tags: ['Operations'],
          summary: 'How the last 24 hours went (admins)',
          security: auth,
          responses: { 200: reply('The numbers', stats), 401: loggedOut, 403: notAdmin },
        },
      },
      '/api/ops/orders/{id}/history': {
        get: {
          tags: ['Operations'],
          summary: 'What happened to an order, and who did it (admins)',
          description: 'The newest 500 entries, in the order they happened. `next` leads to older ones.',
          security: auth,
          parameters: [idParam, ...query(historyQuery)],
          responses: { 200: reply('The oldest of these first', history), 401: loggedOut, 403: notAdmin, 404: error('No such order') },
        },
      },
      '/api/ops/orders/{id}/refund': {
        post: {
          tags: ['Operations'],
          summary: 'Write down a refund (admins)',
          description:
            "Make the refund at the payment provider first: this API can't move money. It makes sure that a refund " +
            'counts once, and that nobody gets back more than they paid. GET /api/orders?refund_due=true finds what is ' +
            'open. More than we owe, such as for cold food, needs `goodwill: true`.',
          security: auth,
          parameters: [idParam],
          requestBody: body(refundBody, { refund_id: 're_1', amount: 240 }),
          responses: {
            200: reply('The order after it', orderView),
            400: error('Input not valid'),
            401: loggedOut,
            403: notAdmin,
            404: error('No such order'),
            409: error('REFUND_ID_USED: for another order or amount'),
            422: error('REFUND_TOO_HIGH: more than is left of what was paid. REFUND_NOT_OWED: more than we owe, without goodwill'),
          },
        },
      },
      '/api/ops/orders/{id}/refund/{refundId}': {
        delete: {
          tags: ['Operations'],
          summary: 'Take back a refund that was written down for the wrong order (admins)',
          security: auth,
          parameters: [idParam, { name: 'refundId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: {
            200: reply('The order after it', orderView),
            401: loggedOut,
            403: notAdmin,
            404: error('REFUND_NOT_FOUND, or no such order'),
          },
        },
      },
      ...(evalHooks && {
        '/api/eval/actors': {
          post: {
            tags: ['Test hooks'],
            summary: 'Create test users with tokens',
            description: 'Riders are offline until they send their first location. Users who do nothing for a day are deleted.',
            requestBody: body(actorsBody),
            responses: { 201: reply('Users created', actors), 400: error('Input not valid'), 429: tooMany },
          },
        },
      }),
    },
  };
}
