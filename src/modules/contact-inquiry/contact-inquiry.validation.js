import { z } from 'zod';

const phoneSchema = z
  .string()
  .trim()
  .max(30)
  .transform((value) => value.replace(/[\s-]/g, ''))
  .refine((value) => /^(?:\+91|91|0)?[6-9]\d{9}$/.test(value), {
    message: 'Please provide a valid 10-digit Indian mobile number.',
  })
  // store every number in the same format
  .transform((value) => `+91${value.slice(-10)}`);

export const contactInquirySchema = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().email().max(254),
  phone: phoneSchema,
  message: z.string().trim().min(1).max(5000),
});
