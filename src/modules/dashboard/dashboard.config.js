export const ORDER_STATUS = {
  new: ['pending_payment'],
  confirmed: ['confirmed'],
  processing: ['processing'],
  shipped: ['shipped'],
  delivered: ['delivered'],
  cancelled: ['cancelled'],
  returned: ['returned', 'refunded'],
};

// Orders with these statuses do not count as revenue.
export const NOT_REVENUE = ['pending_payment', 'cancelled', 'returned', 'refunded'];

export const DEFAULT_LOW_STOCK = 5;
