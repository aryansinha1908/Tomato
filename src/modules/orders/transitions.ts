import { ApiError } from '../../shared/errors.js';
import type { Role } from '../auth/auth.schema.js';
import type { AuthUser } from '../auth/token.js';
import type { OrderStatus } from './order.schema.js';

type Transition = { from: OrderStatus; to: OrderStatus; by: readonly Role[]; needsPayment?: boolean };

/**
 * Every allowed move. Anything not listed is rejected.
 * "Assigned to a rider" is not a status: the order stays READY and rider_id is filled in.
 * The payment webhook also moves PLACED to ACCEPTED (M6).
 */
export const transitions: readonly Transition[] = [
  { from: 'PLACED', to: 'ACCEPTED', by: ['restaurant'], needsPayment: true },
  { from: 'ACCEPTED', to: 'READY', by: ['restaurant'] },
  { from: 'READY', to: 'PICKED_UP', by: ['rider'] },
  { from: 'PICKED_UP', to: 'DELIVERED', by: ['rider'] },
  { from: 'PLACED', to: 'CANCELLED', by: ['customer', 'restaurant', 'admin'] },
  { from: 'ACCEPTED', to: 'CANCELLED', by: ['restaurant', 'admin'] },
  { from: 'READY', to: 'CANCELLED', by: ['admin'] },
];

export type OrderFacts = {
  status: OrderStatus;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  paid_at: Date | null;
};

/** Is this user one of the order's own people? For a rider, that means the assigned rider. */
export function isParty(order: OrderFacts, user: AuthUser): boolean {
  switch (user.role) {
    case 'admin': return true;
    case 'customer': return order.customer_id === user.id;
    case 'restaurant': return order.restaurant_id === user.id;
    case 'rider': return order.rider_id === user.id;
  }
}

export type Decision = { kind: 'move'; transition: Transition } | { kind: 'unchanged' };

/** Decides whether this user may move this order to `to`. Throws the reason if not. */
export function decide(order: OrderFacts, user: AuthUser, to: OrderStatus): Decision {
  if (!isParty(order, user)) {
    throw user.role === 'rider'
      ? new ApiError(403, 'NOT_ASSIGNED_RIDER', 'Only the rider assigned to this order can do this')
      : new ApiError(403, 'FORBIDDEN', 'This is not your order');
  }

  // A retry of a move that already happened (or that the payment webhook made) changes nothing.
  if (order.status === to && transitions.some((t) => t.to === to && t.by.includes(user.role))) {
    return { kind: 'unchanged' };
  }

  const transition = transitions.find((t) => t.from === order.status && t.to === to);
  if (!transition) {
    const next = transitions.filter((t) => t.from === order.status).map((t) => t.to);
    throw new ApiError(
      409,
      'ILLEGAL_TRANSITION',
      `An order can't go from ${order.status} to ${to}` +
        (next.length ? `. From ${order.status} it can go to: ${next.join(', ')}` : ''),
    );
  }
  if (!transition.by.includes(user.role)) {
    throw new ApiError(403, 'FORBIDDEN', `Only ${transition.by.join(' or ')} can move an order to ${to} from ${order.status}`);
  }
  if (transition.needsPayment && !order.paid_at) {
    throw new ApiError(409, 'PAYMENT_REQUIRED', 'The order has not been paid yet');
  }
  return { kind: 'move', transition };
}
