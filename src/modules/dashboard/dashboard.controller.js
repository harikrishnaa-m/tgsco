import { getSummary, getRevenueSeries, getCategoryPerformance } from './dashboard.service.js';

const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);
const CHANNELS = ['all', 'b2c', 'b2b'];
const PERIODS = ['today', '7d', '30d', '90d', 'year'];
const RANGES = ['7d', '30d', '90d'];

export async function summary(req, res) {
  const data = await getSummary({
    channel: pick(req.query.channel, CHANNELS, 'all'),
    period: pick(req.query.period, PERIODS, 'today'),
  });
  res.status(200).json({ success: true, data });
}

export async function revenue(req, res) {
  const data = await getRevenueSeries({
    channel: pick(req.query.channel, CHANNELS, 'all'),
    range: pick(req.query.range, RANGES, '30d'),
  });
  res.status(200).json({ success: true, data });
}

export async function categories(req, res) {
  const data = await getCategoryPerformance({
    channel: pick(req.query.channel, CHANNELS, 'all'),
    period: pick(req.query.period, PERIODS, '30d'),
  });
  res.status(200).json({ success: true, data });
}
