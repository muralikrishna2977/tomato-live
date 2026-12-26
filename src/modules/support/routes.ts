import { Type } from '@sinclair/typebox';
import { config } from '../../config.js';
import { requireAuth, type Actor } from '../../lib/auth.js';
import { ApiError, notFound } from '../../lib/errors.js';
import { bearer, responses, Uuid, type App } from '../../lib/http.js';
import { assertCanView, findOrder, listOrders } from '../orders/repo.js';
import { isTerminal } from '../orders/state.js';
import { inspectOrder } from '../ops/service.js';
import { isGrounded, templateAnswer } from './grounding.js';
import { askModel } from './llm.js';
import { runTool } from './tools.js';

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;

async function resolveOrder(orderId: string | undefined, question: string, actor: Actor): Promise<string> {
  const id = orderId ?? question.match(UUID)?.[0];
  if (id) {
    await assertCanView(await findOrder(id), actor);
    return id;
  }
  const recent = await listOrders(actor, undefined, 20);
  const pick = recent.find((o) => !isTerminal(o.status)) ?? recent[0];
  if (!pick) throw notFound('Order');
  return pick.id;
}

export function supportRoutes(app: App) {
  app.post('/api/support/ask', {
    onRequest: requireAuth(),
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: {
      tags: ['Support'], security: bearer, summary: 'Ask about an order',
      description: 'Answers "where is my order?" and "why is it late?" from live order data. `status`, `eta_seconds` and `delay` always come from the database. `source` says whether the wording came from the model or the built-in template. Without `order_id`, your latest active order is used.',
      body: Type.Object({
        question: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
        message: Type.Optional(Type.String({ minLength: 1, maxLength: 1000, description: 'Alias of question' })),
        order_id: Type.Optional(Uuid),
      }),
      response: responses(200, [400, 401, 403, 404, 429]),
    },
  }, async (req) => {
    const question = (req.body.question ?? req.body.message)?.trim();
    if (!question) throw new ApiError(400, 'VALIDATION_ERROR', 'question is required');
    const orderId = await resolveOrder(req.body.order_id, question, req.user);

    let answer: string | null = null;
    let tools: string[] = [];
    if (config.openrouterKey) {
      try {
        const { text, facts, used } = await askModel(question, orderId, req.user);
        // Compare with a fresh read, in case the order moved while the model was writing.
        const { status } = await findOrder(orderId);
        if (text && isGrounded(text, status, facts)) {
          answer = text;
          tools = [...new Set(used)];
        } else req.log.warn({ orderId, status }, 'model answer failed the grounding check');
      } catch (e) {
        req.log.warn({ orderId, reason: (e as Error).message }, 'support model unavailable');
      }
    }
    const source = answer ? 'model' : 'template';
    let snapshot = await inspectOrder(orderId);
    while (!answer) {
      const [progress, analysis] = await Promise.all([
        runTool('get_delivery_progress', orderId, req.user), runTool('get_delay_analysis', orderId, req.user)]);
      tools = ['get_delivery_progress', 'get_delay_analysis'];
      snapshot = await inspectOrder(orderId);
      // Write it again if the order moved between the reads. Statuses only move forward, so this ends.
      if (progress.status === snapshot.order.status && analysis.status === snapshot.order.status) {
        answer = templateAnswer(snapshot.order.status, progress, analysis);
      }
    }
    const { order, eta, delay } = snapshot;
    return {
      answer, order_id: orderId, status: order.status, eta_seconds: eta,
      delay, delay_reason: delay.reason, source, tools_used: tools,
    };
  });
}
