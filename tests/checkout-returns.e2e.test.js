import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

import app from '../src/app.js';
import { env } from '../src/config/env.js';
import { disconnectDatabase } from '../src/database/connect.js';
import { ensureDefaultAdmin } from '../src/database/seed-admin.js';
import { logger } from '../src/config/logger.js';
import { createUserSession } from '../src/modules/auth/auth.service.js';
import { Address } from '../src/models/address.model.js';
import { Cart } from '../src/models/cart.model.js';
import { CatalogProduct } from '../src/models/catalog-product.model.js';
import { Order } from '../src/models/order.model.js';
import { Notification } from '../src/models/notification.model.js';
import { RefundMethod } from '../src/models/refund-method.model.js';
import { Return } from '../src/models/return.model.js';
import { User } from '../src/models/user.model.js';

let mongoServer;
let customer;
let customerToken;
let adminToken;
let product;
let address;

async function createUser(role, email) {
  return User.create({
    email,
    name: role === 'admin' ? 'Test Admin' : 'Test Customer',
    mobile: role === 'admin' ? undefined : `9${String(Date.now()).slice(-9)}`,
    role,
    isVerified: true,
  });
}

async function createCodOrder() {
  await Cart.create({
    user: customer._id,
    items: [{ product: product._id, quantity: 1 }],
  });

  const summary = await request(app)
    .get('/api/v1/checkout/summary')
    .set('Authorization', `Bearer ${customerToken}`);
  expect(summary.status).toBe(200);
  expect(summary.body.data.canCheckout).toBe(true);

  const response = await request(app)
    .post('/api/v1/checkout/orders')
    .set('Authorization', `Bearer ${customerToken}`)
    .set('Idempotency-Key', `checkout-${new mongoose.Types.ObjectId()}`)
    .send({
      shippingAddressId: address._id.toString(),
      paymentMethod: 'cod',
    });

  expect(response.status).toBe(201);
  return response.body.data;
}

async function moveOrderToDelivered(orderId) {
  for (const status of ['processing', 'shipped', 'delivered']) {
    const response = await request(app)
      .patch(`/api/v1/admin/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status });
    expect(response.status).toBe(200);
  }
}

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  await ensureDefaultAdmin();
  const admin = await User.findOne({ email: 'admin@example.com' });
  adminToken = (await createUserSession(admin, true)).accessToken;
});

beforeEach(async () => {
  await Promise.all([
    Address.deleteMany({}),
    Cart.deleteMany({}),
    CatalogProduct.deleteMany({}),
    Order.deleteMany({}),
    RefundMethod.deleteMany({}),
    Return.deleteMany({}),
    User.deleteMany({ email: { $ne: 'admin@example.com' } }),
  ]);

  customer = await createUser('customer', `customer-${new mongoose.Types.ObjectId()}@example.com`);
  customerToken = (await createUserSession(customer, true)).accessToken;
  product = await CatalogProduct.create({
    name: 'Test Handloom Saree',
    slug: `test-handloom-saree-${new mongoose.Types.ObjectId()}`,
    sku: `TEST-${Date.now()}`,
    category: new mongoose.Types.ObjectId(),
    categorySlug: 'sarees',
    price: 1000,
    stockQuantity: 5,
    reservedQuantity: 0,
  });
  address = await Address.create({
    user: customer._id,
    label: 'home',
    recipientName: 'Test Customer',
    mobile: '9876543210',
    addressLine1: '10 Test Street',
    locality: 'Test Nagar',
    city: 'Kochi',
    district: 'Ernakulam',
    state: 'Kerala',
    stateCode: 'KL',
    postalCode: '682001',
    country: 'India',
  });
});

afterAll(async () => {
  await disconnectDatabase();
  await mongoServer.stop();
});

describe('checkout, COD refunds, and returns', () => {
  it('creates a COD order, completes a return, and records the admin refund reference', async () => {
    const order = await createCodOrder();
    expect(order.paymentMethod).toBe('cod');
    expect(order.orderStatus).toBe('confirmed');
    expect((await CatalogProduct.findById(product._id)).reservedQuantity).toBe(1);
    expect(
      await Notification.exists({
        recipient: customer._id,
        eventKey: `order-created:${order._id}`,
      }),
    ).toBeTruthy();
    expect(
      await Notification.exists({
        recipientRole: 'admin',
        eventKey: `order-created:${order._id}`,
      }),
    ).toBeTruthy();

    await moveOrderToDelivered(order._id);
    const deliveredCodOrder = await Order.findById(order._id);
    expect(deliveredCodOrder.orderStatus).toBe('delivered');
    expect(deliveredCodOrder.paymentStatus).toBe('captured');
    expect(
      await Notification.exists({
        recipient: customer._id,
        eventKey: `order-status:${order._id}:delivered`,
      }),
    ).toBeTruthy();

    const methodResponse = await request(app)
      .post('/api/v1/refund-methods')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        method: 'upi',
        upiId: 'testcustomer@upi',
        confirmUpiId: 'testcustomer@upi',
        isDefault: true,
      });
    expect(methodResponse.status).toBe(201);
    expect(methodResponse.body.data.upiId).toBe('testcustomer@upi');
    const refundMethodId = methodResponse.body.data._id;

    const returnResponse = await request(app)
      .post(`/api/v1/orders/${order._id}/returns`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        items: [{ productId: product._id.toString(), quantity: 1 }],
        reason: 'Product damaged',
        pickupAddressId: address._id.toString(),
        refundMethodId,
      });
    expect(returnResponse.status).toBe(201);
    expect(returnResponse.body.data.refundMethod.method).toBe('upi');

    const returnId = returnResponse.body.data._id;
    expect(
      await Notification.exists({
        recipient: customer._id,
        eventKey: `return-requested:${returnId}`,
      }),
    ).toBeTruthy();
    expect(
      await Notification.exists({
        recipientRole: 'admin',
        eventKey: `return-requested:${returnId}`,
      }),
    ).toBeTruthy();
    for (const status of [
      'approved',
      'pickup_pending',
      'received',
      'inspection_pending',
      'approved_for_refund',
      'refund_pending',
    ]) {
      const response = await request(app)
        .patch(`/api/v1/admin/returns/${returnId}/status`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status });
      expect(response.status).toBe(200);
    }

    const missingDetails = await request(app)
      .patch(`/api/v1/admin/returns/${returnId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'refunded' });
    expect(missingDetails.status).toBe(400);
    expect(missingDetails.body.error.code).toBe('MANUAL_REFUND_DETAILS_REQUIRED');

    const refundResponse = await request(app)
      .patch(`/api/v1/admin/returns/${returnId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        status: 'refunded',
        refundMethod: 'upi',
        refundReference: 'UPI-TEST-123',
        refundNotes: 'COD refund completed',
      });
    expect(refundResponse.status).toBe(200);
    expect(refundResponse.body.data.status).toBe('refunded');
    expect(refundResponse.body.data.refund).toMatchObject({
      status: 'processed',
      method: 'upi',
      reference: 'UPI-TEST-123',
    });
  });

  it('creates a CoFee payment order and completes captured online returns manually', async () => {
    const previousConfig = {
      apiBaseUrl: env.COFEE_API_BASE_URL,
      apiKey: env.COFEE_API_KEY,
      branchId: env.COFEE_BRANCH_ID,
      groupId: env.COFEE_GROUP_ID,
      redirectUrl: env.COFEE_REDIRECT_URL,
      webhookSecret: env.COFEE_WEBHOOK_SECRET,
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        status: 'SUCCESS',
        data: {
          amount: 1000,
          currency: 'INR',
          order_id: 'po_test_order',
          payment_link: 'https://test.cofee.life/po_test_order',
        },
      }),
    });
    env.COFEE_API_BASE_URL = 'https://partner-api.sandbox.cofee.life';
    env.COFEE_API_KEY = 'test-api-key';
    env.COFEE_BRANCH_ID = 'branch_test';
    env.COFEE_GROUP_ID = 'group_test';
    env.COFEE_REDIRECT_URL = undefined;
    env.COFEE_WEBHOOK_SECRET = 'test-cofee-webhook-secret';
    vi.stubGlobal('fetch', fetchMock);

    try {
      await Cart.create({
        user: customer._id,
        items: [{ product: product._id, quantity: 1 }],
      });
      const createResponse = await request(app)
        .post('/api/v1/checkout/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .set('Idempotency-Key', `cofee-checkout-${new mongoose.Types.ObjectId()}`)
        .send({
          shippingAddressId: address._id.toString(),
          paymentMethod: 'cofee',
        });

      expect(createResponse.status).toBe(201);
      expect(createResponse.body.data.payment).toMatchObject({
        orderId: 'po_test_order',
        paymentLink: 'https://test.cofee.life/po_test_order',
        amount: 1000,
        currency: 'INR',
      });
      expect(fetchMock).toHaveBeenCalledOnce();
      const providerRequest = fetchMock.mock.calls[0];
      expect(providerRequest[0]).toBe('https://partner-api.sandbox.cofee.life/v2/payment-order');
      const requestOptions = providerRequest[1];
      expect(requestOptions.headers['x-api-key']).toBe('test-api-key');
      const cofeeRequestBody = JSON.parse(requestOptions.body);
      expect(cofeeRequestBody).toMatchObject({
        amount: 1000,
        branch_id: 'branch_test',
        group_id: 'group_test',
        merchant_order_id: createResponse.body.data.orderNumber,
        currency: 'INR',
        preferred_payment_method: 'upi',
        customer_details: {
          mobile: '+919876543210',
        },
      });
      expect(cofeeRequestBody.order_purpose.length).toBeGreaterThanOrEqual(3);
      expect(cofeeRequestBody.order_purpose.length).toBeLessThanOrEqual(30);

      const order = await Order.findById(createResponse.body.data._id);
      const webhookPayload = {
        event_name: 'payment-order.paid',
        data: {
          amount: '1000',
          total_amount: '1000',
          currency: 'INR',
          merchant_order_id: order.orderNumber,
          order_id: 'po_test_order',
          order_status: 'success',
          payment_status: 'success',
        },
      };
      const invalidWebhook = await request(app)
        .post('/api/v1/checkout/payments/cofee/webhook')
        .set('x-cofee-webhook-secret', 'wrong-secret')
        .send(webhookPayload);
      expect(invalidWebhook.status).toBe(400);

      const webhookResponse = await request(app)
        .post('/api/v1/checkout/payments/cofee/webhook')
        .set('x-cofee-webhook-secret', env.COFEE_WEBHOOK_SECRET)
        .send(webhookPayload);
      expect(webhookResponse.status).toBe(200);
      expect((await Order.findById(order._id)).paymentStatus).toBe('captured');
      expect((await Order.findById(order._id)).orderStatus).toBe('confirmed');
      expect((await CatalogProduct.findById(product._id)).stockQuantity).toBe(4);
      await request(app)
        .post('/api/v1/checkout/payments/cofee/webhook')
        .set('x-cofee-webhook-secret', env.COFEE_WEBHOOK_SECRET)
        .send(webhookPayload);
      expect((await CatalogProduct.findById(product._id)).stockQuantity).toBe(4);
      expect(fetchMock).toHaveBeenCalledOnce();

      const methodResponse = await request(app)
        .post('/api/v1/refund-methods')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          method: 'upi',
          upiId: 'testcustomer@upi',
          confirmUpiId: 'testcustomer@upi',
        });
      await moveOrderToDelivered(order._id);
      const returnResponse = await request(app)
        .post(`/api/v1/orders/${order._id}/returns`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({
          items: [{ productId: product._id.toString(), quantity: 1 }],
          reason: 'Product damaged',
          pickupAddressId: address._id.toString(),
          refundMethodId: methodResponse.body.data._id,
        });
      expect(returnResponse.status).toBe(201);

      const returnId = returnResponse.body.data._id;
      for (const status of [
        'approved',
        'pickup_pending',
        'received',
        'inspection_pending',
        'approved_for_refund',
        'refund_pending',
      ]) {
        const statusResponse = await request(app)
          .patch(`/api/v1/admin/returns/${returnId}/status`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ status });
        expect(statusResponse.status).toBe(200);
      }

      const missingRefundDetails = await request(app)
        .patch(`/api/v1/admin/returns/${returnId}/status`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status: 'refunded' });
      expect(missingRefundDetails.status).toBe(400);
      expect(missingRefundDetails.body.error.code).toBe('MANUAL_REFUND_DETAILS_REQUIRED');

      const completedRefund = await request(app)
        .patch(`/api/v1/admin/returns/${returnId}/status`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          status: 'refunded',
          refundMethod: 'upi',
          refundReference: 'COFEE-MANUAL-123',
          refundNotes: 'Refund sent manually',
        });
      expect(completedRefund.status).toBe(200);
      expect(completedRefund.body.data.refund).toMatchObject({
        status: 'processed',
        method: 'upi',
        reference: 'COFEE-MANUAL-123',
      });

      await Cart.deleteOne({ user: customer._id });
      const cancellationOrder = await createCodOrder();
      await Order.updateOne(
        { _id: cancellationOrder._id },
        { $set: { paymentMethod: 'cofee', paymentStatus: 'captured' } },
      );
      const cancellationResponse = await request(app)
        .post(`/api/v1/checkout/orders/${cancellationOrder._id}/cancel`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ reason: 'Customer cancelled after payment' });
      expect(cancellationResponse.status).toBe(200);
      expect(cancellationResponse.body.data.refund).toMatchObject({
        status: 'manual_pending',
        amount: cancellationOrder.grandTotal,
      });

      const missingCancellationRefundDetails = await request(app)
        .patch(`/api/v1/admin/orders/${cancellationOrder._id}/status`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ status: 'refunded' });
      expect(missingCancellationRefundDetails.status).toBe(400);
      expect(missingCancellationRefundDetails.body.error.code).toBe(
        'MANUAL_REFUND_DETAILS_REQUIRED',
      );

      const completedCancellationRefund = await request(app)
        .patch(`/api/v1/admin/orders/${cancellationOrder._id}/status`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          status: 'refunded',
          refundMethod: 'upi',
          refundReference: 'COFEE-CANCEL-123',
          refundNotes: 'Manual cancellation refund sent',
        });
      expect(completedCancellationRefund.status).toBe(200);
      expect(completedCancellationRefund.body.data).toMatchObject({
        paymentStatus: 'refunded',
        refund: {
          status: 'processed',
          method: 'upi',
          reference: 'COFEE-CANCEL-123',
        },
      });
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      env.COFEE_API_BASE_URL = previousConfig.apiBaseUrl;
      env.COFEE_API_KEY = previousConfig.apiKey;
      env.COFEE_BRANCH_ID = previousConfig.branchId;
      env.COFEE_GROUP_ID = previousConfig.groupId;
      env.COFEE_REDIRECT_URL = previousConfig.redirectUrl;
      env.COFEE_WEBHOOK_SECRET = previousConfig.webhookSecret;
    }
  });

  it('preserves CoFee response diagnostics when payment-order creation is rejected', async () => {
    const previousConfig = {
      apiBaseUrl: env.COFEE_API_BASE_URL,
      apiKey: env.COFEE_API_KEY,
      branchId: env.COFEE_BRANCH_ID,
      redirectUrl: env.COFEE_REDIRECT_URL,
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        status: 'ERROR',
        data: [
          {
            field: 'settlement_details',
            message: 'amount must be greater than or equal to 2.00 for settlement detail 0',
          },
          {
            field: 'settlement_details',
            message: 'total amount of settlement details must be equal to the amount',
          },
        ],
        error: {
          code: 'ERR_VALIDATION',
          message: 'unable to process request',
          debug: 'do-not-log',
        },
        meta: null,
      }),
    });
    env.COFEE_API_BASE_URL = 'https://partner-api.sandbox.cofee.life';
    env.COFEE_API_KEY = 'test-api-key';
    env.COFEE_BRANCH_ID = 'branch_test';
    env.COFEE_REDIRECT_URL = undefined;
    vi.stubGlobal('fetch', fetchMock);
    const loggerSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

    try {
      await Cart.create({
        user: customer._id,
        items: [{ product: product._id, quantity: 1 }],
      });
      const response = await request(app)
        .post('/api/v1/checkout/orders')
        .set('Authorization', `Bearer ${customerToken}`)
        .set('Idempotency-Key', `cofee-error-${new mongoose.Types.ObjectId()}`)
        .send({
          shippingAddressId: address._id.toString(),
          paymentMethod: 'cofee',
        });

      expect(response.status).toBe(502);
      expect(response.body.error).toMatchObject({
        code: 'PAYMENT_PROVIDER_ERROR',
        details: {
          providerStatus: 400,
          providerCode: 'ERR_VALIDATION',
          providerMessage: 'unable to process request',
          providerValidationDetails: [
            {
              field: 'settlement_details',
              message: 'amount must be greater than or equal to 2.00 for settlement detail 0',
            },
            {
              field: 'settlement_details',
              message: 'total amount of settlement details must be equal to the amount',
            },
          ],
        },
      });
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          cofeeStage: 'payment_order_create',
          providerCode: 'ERR_VALIDATION',
          providerValidationDetails: [
            {
              field: 'settlement_details',
              message: 'amount must be greater than or equal to 2.00 for settlement detail 0',
            },
            {
              field: 'settlement_details',
              message: 'total amount of settlement details must be equal to the amount',
            },
          ],
          providerResponse: {
            status: 'ERROR',
            data: [
              {
                field: 'settlement_details',
                message: 'amount must be greater than or equal to 2.00 for settlement detail 0',
              },
              {
                field: 'settlement_details',
                message: 'total amount of settlement details must be equal to the amount',
              },
            ],
            error: {
              code: 'ERR_VALIDATION',
              message: 'unable to process request',
              debug: '[REDACTED]',
            },
            meta: null,
          },
        }),
        'CoFee rejected payment-order request',
      );
      expect(JSON.stringify(loggerSpy.mock.calls[0][0].providerResponse)).not.toContain(
        'do-not-log',
      );
      expect(JSON.stringify(response.body.error.details)).not.toContain('do-not-log');
    } finally {
      loggerSpy.mockRestore();
      vi.unstubAllGlobals();
      env.COFEE_API_BASE_URL = previousConfig.apiBaseUrl;
      env.COFEE_API_KEY = previousConfig.apiKey;
      env.COFEE_BRANCH_ID = previousConfig.branchId;
      env.COFEE_REDIRECT_URL = previousConfig.redirectUrl;
    }
  });

  it('rejects mismatched refund confirmations and releases stock on cancellation', async () => {
    const invalidMethod = await request(app)
      .post('/api/v1/refund-methods')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        method: 'bank_transfer',
        accountHolderName: 'Test Customer',
        accountNumber: '123456789012',
        confirmAccountNumber: '123456789013',
        ifscCode: 'HDFC0001234',
        confirmIfscCode: 'HDFC0001234',
        bankName: 'HDFC Bank',
        branchName: 'Kochi',
        accountType: 'savings',
      });
    expect(invalidMethod.status).toBe(400);
    expect(invalidMethod.body.error.code).toBe('INVALID_RETURN_REQUEST');

    const order = await createCodOrder();
    const cancelResponse = await request(app)
      .post(`/api/v1/checkout/orders/${order._id}/cancel`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ reason: 'Customer changed their mind' });
    expect(cancelResponse.status).toBe(200);
    expect(cancelResponse.body.data.orderStatus).toBe('cancelled');
    expect((await CatalogProduct.findById(product._id)).reservedQuantity).toBe(0);
  });

  it('persists cancelled status when a customer cancels a return request', async () => {
    const order = await createCodOrder();
    await moveOrderToDelivered(order._id);

    const methodResponse = await request(app)
      .post('/api/v1/refund-methods')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        method: 'upi',
        upiId: 'testcustomer@upi',
        confirmUpiId: 'testcustomer@upi',
      });
    expect(methodResponse.status).toBe(201);

    const returnResponse = await request(app)
      .post(`/api/v1/orders/${order._id}/returns`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        items: [{ productId: product._id.toString(), quantity: 1 }],
        reason: 'damaged',
        pickupAddressId: address._id.toString(),
        refundMethodId: methodResponse.body.data._id,
      });
    expect(returnResponse.status).toBe(201);

    const cancellationResponse = await request(app)
      .post(`/api/v1/returns/${returnResponse.body.data._id}/cancel`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ reason: 'Customer cancellation request' });
    const storedReturn = await Return.findById(returnResponse.body.data._id);

    expect(cancellationResponse.status).toBe(200);
    expect(cancellationResponse.body.data.status).toBe('cancelled');
    expect(storedReturn.status).toBe('cancelled');
    expect(storedReturn.cancelledAt).toBeTruthy();
  });
});
