import crypto from 'node:crypto';

import { env } from '../../config/env.js';
import { Address } from '../../models/address.model.js';
import { Cart } from '../../models/cart.model.js';
import { CatalogProduct } from '../../models/catalog-product.model.js';
import { Order } from '../../models/order.model.js';
import { User } from '../../models/user.model.js';
import {
  ChargeSettings,
  InvoiceSettings,
  OrderPolicySettings,
} from '../../models/settings.model.js';
import { AppError } from '../../errors/app-error.js';
import { logger } from '../../config/logger.js';
import { getMerchantBulkTier, getUnitPrice } from '../catalog/catalog-pricing.js';
import { notifyAdmins, notifyOrderOwner } from '../notifications/notifications.service.js';

function snapshotAddress(address) {
  const value = address.toObject ? address.toObject() : address;
  return {
    addressId: value._id,
    label: value.label,
    recipientName: value.recipientName,
    mobile: value.mobile,
    alternateMobile: value.alternateMobile,
    addressLine1: value.addressLine1,
    addressLine2: value.addressLine2,
    locality: value.locality,
    landmark: value.landmark,
    city: value.city,
    district: value.district,
    state: value.state,
    stateCode: value.stateCode,
    postalCode: value.postalCode,
    country: value.country,
    deliveryInstructions: value.deliveryInstructions,
  };
}

function toOrderResponse(order, payment) {
  const value = order.toObject();
  const paymentData =
    payment ||
    (value.paymentMethod === 'cofee' && value.cofeeOrderId && value.cofeePaymentLink
      ? {
          orderId: value.cofeeOrderId,
          paymentLink: value.cofeePaymentLink,
          amount: value.grandTotal,
          currency: value.currency,
        }
      : undefined);
  return {
    ...value,
    payment: paymentData,
  };
}

function sanitizeCofeeDiagnostic(value, depth = 0) {
  if (depth > 3) return undefined;
  if (typeof value === 'string') return value.slice(0, 500);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 10).map((item) => sanitizeCofeeDiagnostic(item, depth + 1));
  }
  if (!value || typeof value !== 'object') return undefined;

  const allowedFields = ['code', 'field', 'path', 'message', 'reason', 'type'];
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => allowedFields.includes(key))
      .map(([key, item]) => [key, sanitizeCofeeDiagnostic(item, depth + 1)]),
  );
}

function sanitizeCofeeResponse(value, key = '', depth = 0) {
  if (
    /authorization|api.?key|token|secret|password|email|mobile|phone|customer|payment.?link|redirect.?url|name|account|card|bank|upi|value|debug|internal/i.test(
      key,
    )
  ) {
    return '[REDACTED]';
  }
  if (depth > 6) return '[TRUNCATED]';
  if (typeof value === 'string') return value.slice(0, 1000);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeCofeeResponse(item, '', depth + 1));
  }
  if (!value || typeof value !== 'object') return undefined;
  return Object.fromEntries(
    Object.entries(value).map(([field, item]) => [
      field,
      sanitizeCofeeResponse(item, field, depth + 1),
    ]),
  );
}

async function calculateChargesUnsafe(subtotal, paymentMethod, destinationState, sellerState) {
  const charges = await ChargeSettings.find({ active: true }).lean();
  const appliedCharges = [];
  let shippingFee = 0;
  let packingFee = 0;
  let codFee = 0;
  let taxAmount = 0;
  const taxBreakdown = [];
  for (const charge of charges) {
    if (charge.freeAbove !== undefined && subtotal >= charge.freeAbove) continue;
    if (charge.code === 'cod' && paymentMethod !== 'cod') continue;
    const amount =
      charge.method === 'percentage'
        ? (subtotal * (charge.percentage || 0)) / 100
        : charge.amount || 0;
    if (charge.code === 'cod') codFee += amount;
    else if (charge.type === 'shipping') shippingFee += amount;
    if (charge.type === 'packing') packingFee += amount;
    const tax = charge.taxable ? (amount * (charge.taxRate || 0)) / 100 : 0;
    taxAmount += tax;
    const intraState =
      destinationState &&
      sellerState &&
      destinationState.trim().toLowerCase() === sellerState.trim().toLowerCase();
    const cgst = charge.taxable && intraState ? tax / 2 : 0;
    const sgst = charge.taxable && intraState ? tax / 2 : 0;
    const igst = charge.taxable && !intraState ? tax : 0;
    const component = {
      code: charge.code,
      name: charge.name,
      taxableAmount: amount,
      taxRate: charge.taxRate || 0,
      taxAmount: tax,
      cgst,
      sgst,
      igst,
    };
    appliedCharges.push({ ...component, taxable: charge.taxable });
    if (charge.taxable) taxBreakdown.push(component);
  }
  return { shippingFee, packingFee, codFee, taxAmount, taxBreakdown, appliedCharges };
}

async function calculateCharges(subtotal, paymentMethod, destinationState, sellerState) {
  try {
    const result = await calculateChargesUnsafe(
      subtotal,
      paymentMethod,
      destinationState,
      sellerState,
    );
    if (
      !Number.isFinite(result.taxAmount) ||
      !Number.isFinite(result.shippingFee) ||
      !Number.isFinite(result.packingFee) ||
      !Number.isFinite(result.codFee)
    ) {
      throw new Error('Charge calculation produced a non-finite amount.');
    }
    return result;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      'Configured checkout charges could not be calculated. Please contact an administrator.',
      {
        statusCode: 503,
        code: 'CHARGE_CALCULATION_FAILED',
      },
    );
  }
}

async function loadCheckoutData(user) {
  const cart = await Cart.findOne({ user: user.sub }).populate('items.product');
  if (!cart?.items.length) {
    throw new AppError('Your cart is empty.', { statusCode: 409, code: 'CART_EMPTY' });
  }

  const items = cart.items.map((item) => {
    if (!item.product) {
      throw new AppError('One or more products in the cart are unavailable.', {
        statusCode: 409,
        code: 'CART_PRODUCT_UNAVAILABLE',
      });
    }
    const product = item.product;
    const availableQuantity = product.stockQuantity - (product.reservedQuantity || 0);
    const unitPrice = getUnitPrice(product, user.role, item.quantity);
    return {
      product,
      quantity: item.quantity,
      availableQuantity,
      unitPrice,
      lineTotal: unitPrice === undefined ? null : unitPrice * item.quantity,
      bulkEligible:
        user.role !== 'merchant' || getMerchantBulkTier(product, item.quantity) !== undefined,
    };
  });
  const warnings = [];
  for (const item of items) {
    if (!item.product.active)
      warnings.push({ productId: item.product._id, type: 'PRODUCT_UNAVAILABLE' });
    if (item.quantity > item.availableQuantity) {
      warnings.push({
        productId: item.product._id,
        type: 'INSUFFICIENT_STOCK',
        availableQuantity: Math.max(item.availableQuantity, 0),
      });
    }
    if (!item.bulkEligible) {
      warnings.push({
        productId: item.product._id,
        type: 'BULK_QUANTITY_REQUIRED',
        message: 'Merchants can only purchase products in configured bulk quantities.',
      });
    }
  }
  const currency = items[0].product.currency || 'INR';
  if (items.some((item) => (item.product.currency || 'INR') !== currency)) {
    throw new AppError('All checkout products must use the same currency.', {
      statusCode: 409,
      code: 'MIXED_CURRENCY_CART',
    });
  }
  const subtotal = items.reduce((total, item) => total + item.lineTotal, 0);
  return { cart, items, warnings, currency, subtotal };
}

export async function getCheckoutSummary(user) {
  const { items, warnings, currency, subtotal } = await loadCheckoutData(user);
  const charges = await calculateCharges(subtotal, 'cofee');
  return {
    items: items.map((item) => ({
      productId: item.product._id,
      sku: item.product.sku,
      name: item.product.name,
      slug: item.product.slug,
      mainImage: item.product.mainImage,
      quantity: item.quantity,
      availableQuantity: Math.max(item.availableQuantity, 0),
      unitPrice: item.unitPrice,
      lineTotal: item.lineTotal,
      currency: item.product.currency,
    })),
    subtotal,
    shippingFee: charges.shippingFee,
    packingFee: charges.packingFee,
    codFee: charges.codFee,
    taxAmount: charges.taxAmount,
    taxBreakdown: charges.taxBreakdown,
    discountAmount: 0,
    grandTotal:
      subtotal + charges.shippingFee + charges.packingFee + charges.codFee + charges.taxAmount,
    currency,
    canCheckout: warnings.length === 0,
    warnings,
  };
}

async function reserveItems(items) {
  const reservations = [];
  try {
    for (const item of items) {
      const result = await CatalogProduct.updateOne(
        {
          _id: item.product._id,
          active: true,
          $expr: {
            $gte: [
              {
                $subtract: [
                  { $ifNull: ['$stockQuantity', 0] },
                  { $ifNull: ['$reservedQuantity', 0] },
                ],
              },
              item.quantity,
            ],
          },
        },
        { $inc: { reservedQuantity: item.quantity } },
      );
      if (result.modifiedCount !== 1)
        throw new AppError(`Insufficient stock for ${item.product.name}.`, {
          statusCode: 409,
          code: 'INSUFFICIENT_STOCK',
        });
      reservations.push({ productId: item.product._id, quantity: item.quantity, status: 'active' });
    }
    return reservations;
  } catch (error) {
    await releaseReservations(reservations);
    throw error;
  }
}

export async function releaseReservations(reservations) {
  for (const reservation of reservations.filter((item) => item.status === 'active')) {
    await CatalogProduct.updateOne(
      { _id: reservation.productId },
      { $inc: { reservedQuantity: -reservation.quantity } },
    );
  }
}

async function consumeReservations(order) {
  for (const reservation of order.reservations.filter((item) => item.status === 'active')) {
    await CatalogProduct.updateOne(
      { _id: reservation.productId },
      { $inc: { reservedQuantity: -reservation.quantity, stockQuantity: -reservation.quantity } },
    );
    reservation.status = 'consumed';
  }
}

async function createCofeePaymentOrder(order) {
  if (!env.COFEE_API_KEY || !env.COFEE_BRANCH_ID) {
    throw new AppError('CoFee online payment is not configured.', {
      statusCode: 503,
      code: 'PAYMENT_PROVIDER_NOT_CONFIGURED',
    });
  }
  const customer = await User.findById(order.user).select('email').lean();
  const mobile = order.shippingAddress.mobile.replace(/[\s-]/g, '');
  const cofeeMobile = /^\d{10}$/.test(mobile) ? `+91${mobile}` : mobile;
  let response;
  try {
    response = await fetch(`${env.COFEE_API_BASE_URL.replace(/\/+$/, '')}/v2/payment-order`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'x-api-key': env.COFEE_API_KEY,
      },
      body: JSON.stringify({
        amount: Math.round(order.grandTotal * 100) / 100,
        branch_id: env.COFEE_BRANCH_ID,
        ...(env.COFEE_GROUP_ID ? { group_id: env.COFEE_GROUP_ID } : {}),
        currency: order.currency,
        customer_details: {
          customer_reference_id: String(order.user),
          ...(customer?.email ? { email: customer.email } : {}),
          mobile: cofeeMobile,
          name: order.shippingAddress.recipientName,
        },
        hide_review_page: false,
        merchant_order_id: order.orderNumber,
        notify_customer: false,
        order_purpose: `TGSCO e-commerce order ${order.orderNumber}`.slice(0, 30),
        order_tags: { internalOrderId: String(order._id) },
        preferred_payment_method: 'upi',
        send_receipt_to_customer: false,
        ...(env.COFEE_REDIRECT_URL ? { redirect_url: env.COFEE_REDIRECT_URL } : {}),
      }),
    });
  } catch {
    throw new AppError('CoFee could not be reached to create the payment order.', {
      statusCode: 502,
      code: 'PAYMENT_PROVIDER_UNAVAILABLE',
    });
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new AppError('CoFee returned an unreadable payment-order response.', {
      statusCode: 502,
      code: 'PAYMENT_PROVIDER_ERROR',
    });
  }
  if (
    !payload ||
    typeof payload !== 'object' ||
    !response.ok ||
    payload.status !== 'SUCCESS' ||
    !payload.data
  ) {
    const providerError = payload?.error && typeof payload.error === 'object' ? payload.error : {};
    const providerMeta = payload?.meta && typeof payload.meta === 'object' ? payload.meta : {};
    const validationDetails =
      providerError.details ||
      providerError.errors ||
      providerError.validation_errors ||
      providerError.validationErrors ||
      (Array.isArray(payload.data) ? payload.data : undefined) ||
      providerMeta.validation_errors ||
      providerMeta.validationErrors ||
      providerMeta.errors;
    const providerRequestId =
      response.headers?.get?.('x-request-id') ||
      response.headers?.get?.('request-id') ||
      providerMeta.request_id ||
      providerMeta.requestId ||
      providerMeta.trace_id ||
      providerMeta.traceId;
    const details = {
      providerStatus: response.status,
      providerCode: providerError.code,
      providerMessage: providerError.message,
      providerRequestId,
      providerErrorFields: Object.keys(providerError),
      providerMetaFields: Object.keys(providerMeta),
      providerValidationDetails: sanitizeCofeeDiagnostic(validationDetails),
    };
    logger.error(
      {
        cofeeStage: 'payment_order_create',
        ...details,
        providerResponse: sanitizeCofeeResponse(payload),
      },
      'CoFee rejected payment-order request',
    );
    throw new AppError('CoFee could not create the payment order.', {
      statusCode: 502,
      code: 'PAYMENT_PROVIDER_ERROR',
      details,
    });
  }
  if (!payload.data.order_id || !payload.data.payment_link) {
    throw new AppError('CoFee returned an incomplete payment-order response.', {
      statusCode: 502,
      code: 'PAYMENT_PROVIDER_ERROR',
    });
  }
  return payload.data;
}

export async function createOrder(user, input, idempotencyKey) {
  if (idempotencyKey) {
    const existing = await Order.findOne({ user: user.sub, idempotencyKey });
    if (existing) return toOrderResponse(existing);
  }
  if (input.paymentMethod === 'cod' && !env.COD_ENABLED) {
    throw new AppError('Cash on Delivery is not available.', {
      statusCode: 409,
      code: 'COD_NOT_AVAILABLE',
    });
  }
  const { items, warnings, currency, subtotal } = await loadCheckoutData(user);
  if (warnings.length) {
    throw new AppError('Your cart changed. Please review it before checkout.', {
      statusCode: 409,
      code: 'CHECKOUT_REVALIDATION_FAILED',
      details: warnings,
    });
  }
  if (input.paymentMethod === 'cofee' && currency !== 'INR') {
    throw new AppError('CoFee checkout currently supports INR orders only.', {
      statusCode: 409,
      code: 'UNSUPPORTED_PAYMENT_CURRENCY',
    });
  }
  const shippingAddress = await Address.findOne({ _id: input.shippingAddressId, user: user.sub });
  if (!shippingAddress)
    throw new AppError('The shipping address was not found.', {
      statusCode: 404,
      code: 'ADDRESS_NOT_FOUND',
    });
  const billingAddress = input.billingAddressId
    ? await Address.findOne({ _id: input.billingAddressId, user: user.sub })
    : shippingAddress;
  if (!billingAddress)
    throw new AppError('The billing address was not found.', {
      statusCode: 404,
      code: 'ADDRESS_NOT_FOUND',
    });
  if (input.paymentMethod === 'cod' && subtotal > env.COD_MAX_ORDER_VALUE) {
    throw new AppError('Cash on Delivery is not available for this order value.', {
      statusCode: 409,
      code: 'COD_LIMIT_EXCEEDED',
    });
  }
  const reservations = await reserveItems(items);
  const seller = await InvoiceSettings.findOne({ active: true }).lean();
  const charges = await calculateCharges(
    subtotal,
    input.paymentMethod,
    shippingAddress.state,
    seller?.sellerAddress?.state,
  );
  const order = new Order({
    orderNumber: `TGS-${Date.now()}-${crypto.randomInt(1000, 10000)}`,
    user: user.sub,
    idempotencyKey,
    items: items.map((item) => ({
      productId: item.product._id,
      sku: item.product.sku,
      name: item.product.name,
      slug: item.product.slug,
      mainImage: item.product.mainImage,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      lineTotal: item.lineTotal,
      currency: item.product.currency || 'INR',
    })),
    shippingAddress: snapshotAddress(shippingAddress),
    billingAddress: snapshotAddress(billingAddress),
    subtotal,
    shippingFee: charges.shippingFee,
    packingFee: charges.packingFee,
    codFee: charges.codFee,
    taxAmount: charges.taxAmount,
    taxBreakdown: charges.taxBreakdown,
    appliedCharges: charges.appliedCharges,
    sellerSnapshot: seller,
    invoiceSnapshot: seller,
    grandTotal:
      subtotal + charges.shippingFee + charges.packingFee + charges.codFee + charges.taxAmount,
    currency,
    paymentMethod: input.paymentMethod,
    orderStatus: input.paymentMethod === 'cod' ? 'confirmed' : 'pending_payment',
    paymentStatus: input.paymentMethod === 'cod' ? 'pending' : 'created',
    reservationExpiresAt:
      input.paymentMethod === 'cofee'
        ? new Date(Date.now() + env.PAYMENT_RESERVATION_MINUTES * 60 * 1000)
        : undefined,
    reservations,
  });
  let payment;
  try {
    await order.save();
    if (input.paymentMethod === 'cod') {
      await Cart.updateOne({ user: user.sub }, { $set: { items: [] } });
    } else {
      const cofeeOrder = await createCofeePaymentOrder(order);
      order.cofeeOrderId = cofeeOrder.order_id;
      order.cofeePaymentLink = cofeeOrder.payment_link;
      await order.save();
      await Cart.updateOne({ user: user.sub }, { $set: { items: [] } });
      payment = {
        orderId: cofeeOrder.order_id,
        paymentLink: cofeeOrder.payment_link,
        amount: order.grandTotal,
        currency: order.currency,
      };
    }
  } catch (error) {
    await releaseReservations(reservations);
    await Order.deleteOne({ _id: order._id });
    throw error;
  }

  const notification = {
    type: 'order.created',
    title: 'Order placed',
    message: `Order ${order.orderNumber} has been placed successfully.`,
    data: {
      orderId: order._id.toString(),
      orderNumber: order.orderNumber,
      orderStatus: order.orderStatus,
      paymentStatus: order.paymentStatus,
      grandTotal: order.grandTotal,
      currency: order.currency,
    },
    eventKey: `order-created:${order._id}`,
  };
  await Promise.all([
    notifyOrderOwner(order, notification),
    notifyAdmins({
      ...notification,
      title: 'New order received',
      message: `New order ${order.orderNumber} was placed.`,
    }),
  ]);
  return toOrderResponse(order, payment);
}

export async function handleCofeeWebhook(payload, verificationValue) {
  const expectedValue = env.COFEE_WEBHOOK_SECRET;
  if (!expectedValue || !verificationValue) {
    throw new AppError('The CoFee webhook could not be verified.', {
      statusCode: 400,
      code: 'INVALID_WEBHOOK',
    });
  }
  const expected = Buffer.from(expectedValue);
  const received = Buffer.from(verificationValue);
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
    throw new AppError('The CoFee webhook verification value is invalid.', {
      statusCode: 400,
      code: 'INVALID_WEBHOOK_SIGNATURE',
    });
  }
  if (!payload || typeof payload !== 'object' || !payload.data) {
    throw new AppError('The CoFee webhook payload is invalid.', {
      statusCode: 400,
      code: 'INVALID_WEBHOOK_PAYLOAD',
    });
  }

  const { event_name: eventName, data } = payload;
  const isFullPayment =
    eventName === 'payment-order.paid' ||
    (eventName === 'payment-order.partially-paid' && data.order_status === 'success');
  if (!isFullPayment) return { received: true };
  if (
    !data.merchant_order_id ||
    data.payment_status !== 'success' ||
    data.order_status !== 'success'
  ) {
    throw new AppError('The CoFee payment event is incomplete or unsuccessful.', {
      statusCode: 400,
      code: 'INVALID_PAYMENT_EVENT',
    });
  }

  const order = await Order.findOne({ orderNumber: data.merchant_order_id });
  if (!order) return { received: true };
  if (order.paymentMethod !== 'cofee') return { received: true };
  if (order.cofeeOrderId && data.order_id && order.cofeeOrderId !== data.order_id) {
    throw new AppError('The CoFee payment order does not match the merchant order.', {
      statusCode: 400,
      code: 'PAYMENT_ORDER_MISMATCH',
    });
  }
  const paidAmount = Number(data.total_amount ?? data.amount);
  if (
    !Number.isFinite(paidAmount) ||
    Math.round(paidAmount * 100) !== Math.round(order.grandTotal * 100) ||
    String(data.currency || '').toUpperCase() !== order.currency.toUpperCase()
  ) {
    throw new AppError('The CoFee payment amount or currency does not match the order.', {
      statusCode: 400,
      code: 'PAYMENT_AMOUNT_MISMATCH',
    });
  }

  const eventKey = `cofee-payment-complete:${data.order_id || data.merchant_order_id}`;
  if (order.processedWebhookEvents.includes(eventKey)) return { received: true };
  const previousPaymentStatus = order.paymentStatus;
  order.cofeeOrderId = order.cofeeOrderId || data.order_id;
  order.paymentStatus = 'captured';

  const canFulfill =
    order.orderStatus === 'pending_payment' &&
    order.reservations.some((reservation) => reservation.status === 'active') &&
    (!order.reservationExpiresAt || order.reservationExpiresAt >= new Date());
  if (canFulfill) {
    await consumeReservations(order);
    order.orderStatus = 'confirmed';
    await Cart.updateOne({ user: order.user }, { $set: { items: [] } });
  } else {
    await releaseReservations(order.reservations);
    order.reservations.forEach((reservation) => {
      if (reservation.status === 'active') reservation.status = 'released';
    });
    if (!['cancelled', 'refunded'].includes(order.orderStatus)) order.orderStatus = 'cancelled';
    order.refund = {
      status: 'manual_pending',
      amount: order.grandTotal,
      reason: 'payment_received_after_order_cancellation_or_expiry',
    };
  }
  order.processedWebhookEvents.push(eventKey);
  await order.save();

  const notification = {
    type: 'payment.captured',
    title: 'Payment successful',
    message: `Payment for order ${order.orderNumber} was successful.`,
    data: {
      orderId: order._id.toString(),
      orderNumber: order.orderNumber,
      paymentStatus: order.paymentStatus,
      orderStatus: order.orderStatus,
      refundStatus: order.refund?.status,
    },
    eventKey: `payment-captured:${order._id}`,
  };
  await notifyOrderOwner(order, notification);
  if (order.refund?.status === 'manual_pending') {
    await notifyAdmins({
      ...notification,
      title: 'Manual refund required',
      message: `Payment for cancelled or expired order ${order.orderNumber} was received and needs a manual refund.`,
    });
  } else if (previousPaymentStatus !== 'captured') {
    await notifyAdmins(notification);
  }
  return { received: true };
}

export async function releaseExpiredReservations() {
  const expiredOrders = await Order.find({
    paymentMethod: { $in: ['cofee', 'razorpay'] },
    paymentStatus: { $in: ['created', 'authorized'] },
    reservationExpiresAt: { $lt: new Date() },
    'reservations.status': 'active',
  });
  for (const order of expiredOrders) {
    await releaseReservations(order.reservations);
    order.reservations.forEach((reservation) => {
      reservation.status = 'released';
    });
    order.paymentStatus = 'failed';
    order.orderStatus = 'cancelled';
    await order.save();
    const notification = {
      type: 'payment.failed',
      title: 'Payment attempt expired',
      message: `Payment for order ${order.orderNumber} was not completed in time.`,
      data: { orderId: order._id.toString(), orderNumber: order.orderNumber },
      eventKey: `payment-failed:${order._id}`,
    };
    await Promise.all([notifyOrderOwner(order, notification), notifyAdmins(notification)]);
  }
  return expiredOrders.length;
}

export async function listOrders(user) {
  return Order.find({ user: user.sub }).sort({ createdAt: -1 }).lean();
}

export async function getOrder(user, orderId) {
  const order = await Order.findOne({ _id: orderId, user: user.sub }).lean();
  if (!order)
    throw new AppError('The order was not found.', { statusCode: 404, code: 'ORDER_NOT_FOUND' });
  return order;
}

export async function cancelOrder(user, orderId, reason) {
  const order = await Order.findOne({ _id: orderId, user: user.sub });
  if (!order)
    throw new AppError('The order was not found.', { statusCode: 404, code: 'ORDER_NOT_FOUND' });
  const settings = (await OrderPolicySettings.findOne({ key: 'default' }).lean()) || {
    cancellationAllowedUntil: 'shipped',
  };
  const allowed = ['pending_payment', 'confirmed', 'processing', 'shipped'];
  if (allowed.indexOf(order.orderStatus) > allowed.indexOf(settings.cancellationAllowedUntil)) {
    throw new AppError(
      `This order can only be cancelled until it is "${settings.cancellationAllowedUntil}".`,
      {
        statusCode: 409,
        code: 'ORDER_CANNOT_BE_CANCELLED',
        details: { cancellationAllowedUntil: settings.cancellationAllowedUntil },
      },
    );
  }
  await releaseReservations(order.reservations);
  order.reservations.forEach((reservation) => {
    reservation.status = 'released';
  });
  order.orderStatus = 'cancelled';
  if (order.paymentMethod !== 'cod' && order.paymentStatus === 'captured') {
    order.refund = {
      status: 'manual_pending',
      amount: order.grandTotal,
      reason: 'order_cancellation',
    };
  } else if (order.paymentStatus !== 'captured') order.paymentStatus = 'failed';
  order.cancellation = { reason, customerReason: reason, by: user.sub, at: new Date() };
  order.timeline.push({
    type: 'cancellation',
    message: `Order cancelled by customer: ${reason}`,
    by: user.sub,
  });
  await order.save();
  const notification = {
    type: 'order.cancelled',
    title: 'Order cancelled',
    message: `Order ${order.orderNumber} was cancelled.`,
    data: {
      orderId: order._id.toString(),
      orderNumber: order.orderNumber,
      orderStatus: order.orderStatus,
      paymentStatus: order.paymentStatus,
      refundStatus: order.refund?.status,
    },
    eventKey: `order-cancelled:${order._id}`,
  };
  await Promise.all([notifyOrderOwner(order, notification), notifyAdmins(notification)]);
  return order;
}
