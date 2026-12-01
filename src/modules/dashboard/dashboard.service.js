import { Order } from '../../models/order.model.js';
import { CatalogProduct } from '../../models/catalog-product.model.js'; // ⚠ check this path
import { ORDER_STATUS, NOT_REVENUE, DEFAULT_LOW_STOCK } from './dashboard.config.js';

const DAY = 86400000;
const IST = 19800000; // +05:30

const startOfTodayIST = () => Math.floor((Date.now() + IST) / DAY) * DAY - IST;
const dayKey = (ts) => new Date(ts + IST).toISOString().slice(0, 10);
const round = (n, d = 2) => Math.round((n + Number.EPSILON) * 10 ** d) / 10 ** d;
const change = (cur, prev) =>
  prev === 0 ? (cur > 0 ? 100 : 0) : round(((cur - prev) / prev) * 100, 1);

// Orders without a channel field count as B2C.
const channelMatch = (channel) =>
  channel === 'b2b' ? { channel: 'b2b' } : channel === 'b2c' ? { channel: { $ne: 'b2b' } } : {};

const revenueMatch = { orderStatus: { $nin: NOT_REVENUE }, paymentStatus: { $ne: 'failed' } };
const isRevenue = {
  $and: [{ $not: [{ $in: ['$orderStatus', NOT_REVENUE] }] }, { $ne: ['$paymentStatus', 'failed'] }],
};
const cnt = (cond) => ({ $sum: { $cond: [cond, 1, 0] } });
const inList = (field, list) => ({ $in: [`$${field}`, list] });

export function resolvePeriod(period) {
  const today = startOfTodayIST();
  const days = { today: 1, '7d': 7, '30d': 30, '90d': 90 }[period];
  const year = new Date(Date.now() + IST).getUTCFullYear();
  const from = days ? today - (days - 1) * DAY : Date.UTC(year, 0, 1) - IST;
  const to = Date.now() + 1;
  const span = to - from;
  return {
    from: new Date(from),
    to: new Date(to),
    prevFrom: new Date(from - span),
    prevTo: new Date(from),
  };
}

async function stats(from, to, channel) {
  const [row] = await Order.aggregate([
    { $match: { createdAt: { $gte: from, $lt: to }, ...channelMatch(channel) } },
    {
      $group: {
        _id: null,
        orders: { $sum: 1 },
        validOrders: cnt(isRevenue),
        revenue: { $sum: { $cond: [isRevenue, '$grandTotal', 0] } },
        units: { $sum: { $cond: [isRevenue, { $sum: '$items.quantity' }, 0] } },
        customers: { $addToSet: '$user' },
        pending: cnt(inList('orderStatus', ['pending_payment', 'confirmed'])),
        refundCount: cnt({ $gt: ['$refundedAmount', 0] }),
        refundAmount: { $sum: '$refundedAmount' },
      },
    },
  ]);
  const r = row || {};
  return {
    orders: r.orders || 0,
    revenue: r.revenue || 0,
    units: r.units || 0,
    customers: (r.customers || []).filter(Boolean).length,
    avgOrderValue: r.validOrders ? r.revenue / r.validOrders : 0,
    pending: r.pending || 0,
    refundCount: r.refundCount || 0,
    refundAmount: r.refundAmount || 0,
  };
}

async function breakdown(from, to, channel) {
  const [row] = await Order.aggregate([
    { $match: { createdAt: { $gte: from, $lt: to }, ...channelMatch(channel) } },
    {
      $group: {
        _id: null,
        new: cnt(inList('orderStatus', ORDER_STATUS.new)),
        confirmed: cnt(inList('orderStatus', ORDER_STATUS.confirmed)),
        processing: cnt(inList('orderStatus', ORDER_STATUS.processing)),
        packed: cnt({ $eq: ['$shipment.status', 'packed'] }), // ⚠ guess: depends on your shipment.status values
        shipped: cnt(inList('orderStatus', ORDER_STATUS.shipped)),
        delivered: cnt(inList('orderStatus', ORDER_STATUS.delivered)),
        cancelled: cnt(inList('orderStatus', ORDER_STATUS.cancelled)),
        returned: cnt(inList('orderStatus', ORDER_STATUS.returned)),
        paySuccessful: cnt({ $eq: ['$paymentStatus', 'captured'] }),
        payPending: cnt({
          $and: [
            inList('paymentStatus', ['pending', 'created', 'authorized']),
            { $ne: ['$orderStatus', 'cancelled'] },
          ],
        }),
        payFailed: cnt({ $eq: ['$paymentStatus', 'failed'] }),
        refundInitiated: cnt(inList('returnStatus', ['approved_for_refund', 'refund_pending'])),
        refundCompleted: cnt({ $eq: ['$paymentStatus', 'refunded'] }),
      },
    },
  ]);
  const r = row || {};
  const n = (k) => r[k] || 0;
  return {
    orderStatus: {
      new: n('new'),
      confirmed: n('confirmed'),
      processing: n('processing'),
      packed: n('packed'),
      shipped: n('shipped'),
      delivered: n('delivered'),
      cancelled: n('cancelled'),
      returned: n('returned'),
    },
    payments: {
      successful: n('paySuccessful'),
      pending: n('payPending'),
      failed: n('payFailed'),
      refundInitiated: n('refundInitiated'),
      refundCompleted: n('refundCompleted'),
    },
  };
}

export async function getSummary({ channel, period }) {
  const { from, to, prevFrom, prevTo } = resolvePeriod(period);
  const productColl = CatalogProduct.collection.name;
  const lowStock = {
    $expr: { $lte: ['$stockQuantity', { $ifNull: ['$lowStockThreshold', DEFAULT_LOW_STOCK] }] },
  };

  const [cur, prev, counts, channelRows, topRows, recent, lowItems, lowCount, outCount] =
    await Promise.all([
      stats(from, to, channel),
      stats(prevFrom, prevTo, channel),
      breakdown(from, to, channel),
      Order.aggregate([
        { $match: { createdAt: { $gte: from, $lt: to }, ...revenueMatch } },
        {
          $group: {
            _id: { $ifNull: ['$channel', 'b2c'] },
            orders: { $sum: 1 },
            revenue: { $sum: '$grandTotal' },
            units: { $sum: { $sum: '$items.quantity' } },
          },
        },
      ]),
      Order.aggregate([
        {
          $match: { createdAt: { $gte: from, $lt: to }, ...revenueMatch, ...channelMatch(channel) },
        },
        { $unwind: '$items' },
        {
          $group: {
            _id: '$items.productId',
            name: { $first: '$items.name' },
            sku: { $first: '$items.sku' },
            channel: { $first: { $ifNull: ['$channel', 'b2c'] } },
            units: { $sum: '$items.quantity' },
            revenue: { $sum: '$items.lineTotal' },
          },
        },
        { $sort: { revenue: -1 } },
        { $limit: 3 },
        { $lookup: { from: productColl, localField: '_id', foreignField: '_id', as: 'product' } },
        { $unwind: { path: '$product', preserveNullAndEmptyArrays: true } },
      ]),
      Order.find({ ...channelMatch(channel) })
        .sort({ createdAt: -1 })
        .limit(5)
        .lean(),
      CatalogProduct.find({ active: true, ...lowStock })
        .sort({ stockQuantity: 1 })
        .limit(4)
        .lean(),
      CatalogProduct.countDocuments({ active: true, stockQuantity: { $gt: 0 }, ...lowStock }),
      CatalogProduct.countDocuments({ active: true, stockQuantity: { $lte: 0 } }),
    ]);

  const ch = (name) => {
    const r = channelRows.find((x) => x._id === name) || {};
    return {
      orders: r.orders || 0,
      revenue: r.revenue || 0,
      units: r.units || 0,
      avgOrderValue: r.orders ? r.revenue / r.orders : 0,
    };
  };

  return {
    kpis: {
      revenue: { value: cur.revenue, change: change(cur.revenue, prev.revenue) },
      orders: { value: cur.orders, change: change(cur.orders, prev.orders) },
      avgOrderValue: {
        value: round(cur.avgOrderValue),
        change: change(cur.avgOrderValue, prev.avgOrderValue),
      },
      customers: { value: cur.customers, change: change(cur.customers, prev.customers) },
      productsSold: { value: cur.units, change: change(cur.units, prev.units) },
      pendingOrders: { value: cur.pending, change: change(cur.pending, prev.pending) },
      refundAmount: {
        value: cur.refundAmount,
        change: change(cur.refundAmount, prev.refundAmount),
      },
      refundCount: { value: cur.refundCount, change: change(cur.refundCount, prev.refundCount) },
    },
    orderStatus: counts.orderStatus,
    payments: counts.payments,
    channels: { b2c: ch('b2c'), b2b: ch('b2b') },
    topSellers: topRows.map((r) => ({
      id: String(r._id),
      name: r.name || r.product?.name || 'Product',
      sku: r.sku || r.product?.sku || '',
      image: r.product?.mainImage?.url || '',
      channel: String(r.channel || '').toUpperCase(),
      units: r.units,
      revenue: r.revenue,
      inStock: (r.product?.stockQuantity ?? 0) > 0,
    })),
    recentOrders: recent.map((o) => ({
      id: String(o._id),
      orderNumber: o.orderNumber,
      date: o.createdAt,
      items: (o.items || []).reduce((s, i) => s + (i.quantity || 0), 0),
      amount: o.grandTotal || 0,
      status: o.orderStatus,
    })),
    inventory: {
      lowStockCount: lowCount,
      outOfStockCount: outCount,
      items: lowItems.map((p) => ({
        id: String(p._id),
        name: p.name,
        sku: p.sku || '',
        image: p.mainImage?.url || '',
        stock: p.stockQuantity ?? 0,
        status: (p.stockQuantity ?? 0) <= 0 ? 'out' : 'low',
      })),
    },
  };
}

export async function getRevenueSeries({ channel, range }) {
  const days = { '7d': 7, '30d': 30, '90d': 90 }[range];
  const today = startOfTodayIST();
  const curFrom = today - (days - 1) * DAY;
  const prevFrom = curFrom - days * DAY;

  const rows = await Order.aggregate([
    {
      $match: {
        createdAt: { $gte: new Date(prevFrom), $lt: new Date(today + DAY) },
        ...revenueMatch,
        ...channelMatch(channel),
      },
    },
    {
      $group: {
        _id: {
          $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' },
        },
        revenue: { $sum: '$grandTotal' },
      },
    },
  ]);
  const byDay = Object.fromEntries(rows.map((r) => [r._id, r.revenue]));

  const labels = [];
  const current = [];
  const previous = [];
  for (let i = 0; i < days; i++) {
    labels.push(dayKey(curFrom + i * DAY));
    current.push(byDay[dayKey(curFrom + i * DAY)] || 0);
    previous.push(byDay[dayKey(prevFrom + i * DAY)] || 0);
  }
  return { labels, current, previous };
}

export async function getCategoryPerformance({ channel, period }) {
  const { from, to } = resolvePeriod(period);

  const rows = await Order.aggregate([
    { $match: { createdAt: { $gte: from, $lt: to }, ...revenueMatch, ...channelMatch(channel) } },
    { $unwind: '$items' },
    {
      $lookup: {
        from: CatalogProduct.collection.name,
        localField: 'items.productId',
        foreignField: '_id',
        as: 'p',
      },
    },
    { $unwind: '$p' },
    { $group: { _id: '$p.categorySlug', revenue: { $sum: '$items.lineTotal' } } },
    { $match: { _id: { $ne: null } } },
    { $sort: { revenue: -1 } },
    { $limit: 6 },
  ]);

  return rows.map((r) => ({ name: r._id, revenue: r.revenue }));
}
