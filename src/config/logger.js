import pino from 'pino';

import { env } from './env.js';

export const logger = pino({
  level: env.LOG_LEVEL,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-api-key"]',
      `req.headers["${env.COFEE_WEBHOOK_HEADER_NAME.toLowerCase()}"]`,
      'res.headers["set-cookie"]',
    ],
    censor: '[Redacted]',
  },
});
