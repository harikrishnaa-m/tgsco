import {
  cancelOrder,
  createOrder,
  getCheckoutSummary,
  getOrder,
  handleCofeeWebhook,
  listOrders,
} from './checkout.service.js';
import { logger } from '../../config/logger.js';
import { env } from '../../config/env.js';
import { checkoutOrderSchema, orderIdSchema, cancellationSchema } from './checkout.validation.js';

export async function summary(req, res) {
  res.json({ success: true, data: await getCheckoutSummary(req.user) });
}

export async function create(req, res) {
  res.status(201).json({
    success: true,
    data: await createOrder(
      req.user,
      checkoutOrderSchema.parse(req.body),
      req.get('Idempotency-Key'),
    ),
  });
}

export async function webhook(req, res) {
  try {
    const data = await handleCofeeWebhook(req.body, req.get(env.COFEE_WEBHOOK_HEADER_NAME));
    res.json({ success: true, data });
  } catch (error) {
    logger.error(
      {
        err: error,
        webhook: 'cofee',
        stage: 'request_failed',
        requestId: req.id,
      },
      'CoFee webhook request failed',
    );
    throw error;
  }
}

export async function list(req, res) {
  res.json({ success: true, data: await listOrders(req.user) });
}

export async function detail(req, res) {
  res.json({ success: true, data: await getOrder(req.user, orderIdSchema.parse(req.params.id)) });
}

export async function cancel(req, res) {
  res.json({
    success: true,
    data: await cancelOrder(
      req.user,
      orderIdSchema.parse(req.params.id),
      cancellationSchema.parse(req.body).reason,
    ),
  });
}
