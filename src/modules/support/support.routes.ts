import { Router } from 'express';
import { currentUser, requireAuth, requireRole } from '../../api/middleware/auth.js';
import { mayAskAi, limitQuestions } from '../../api/middleware/rate-limit.js';
import { config } from '../../config/index.js';
import { validate } from '../../shared/validation.js';
import { lateOrders } from './facts.js';
import { type AskModel, gemini } from './gemini.js';
import { askBody, normalizeAskBody } from './support.schema.js';
import { answerQuestion } from './support.service.js';

export type SupportOptions = { askModel?: AskModel | null; timeoutMs?: number };

const configured = config.GEMINI_API_KEY
  ? gemini({ apiKey: config.GEMINI_API_KEY, models: config.GEMINI_MODELS })
  : null;

export function supportRoutes({ askModel = configured, timeoutMs = 8_000 }: SupportOptions = {}) {
  const router = Router();

  router.post('/api/support/ask', requireAuth, requireRole('customer'), limitQuestions, async (req, res) => {
    const input = validate(askBody, normalizeAskBody(req.body));
    // Everyone shares one daily quota at Google. An address that has used up its part gets the standard answers.
    const model = askModel && input.ai && (await mayAskAi(req)) ? askModel : null;
    res.json(await answerQuestion(currentUser(req).id, input, model, timeoutMs));
  });

  router.get('/api/ops/late-orders', requireAuth, requireRole('admin'), async (_req, res) => {
    const { orders, truncated } = await lateOrders();
    res.json({
      truncated,
      orders: orders.map((o) => ({
        order_id: o.id,
        status: o.facts.status,
        late_seconds: o.lateSeconds,
        delay_reason: o.reason,
        explanation: o.facts.why_late,
        promised_at: o.promised_at,
      })),
    });
  });

  return router;
}
