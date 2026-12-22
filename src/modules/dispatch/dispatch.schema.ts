import { z } from 'zod';
import { id } from '../../shared/validation.js';

export const offerParams = z.object({ id, offerId: id });
export const offerList = z.object({ offers: z.array(z.object({ offer_id: id, order_id: id })) });
