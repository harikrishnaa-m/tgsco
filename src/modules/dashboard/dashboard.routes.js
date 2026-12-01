import { Router } from 'express';
import { requireAdmin } from '../auth/auth.middleware.js';
import { summary, revenue, categories } from './dashboard.controller.js';

const router = Router();

router.get('/summary', requireAdmin, summary);
router.get('/revenue', requireAdmin, revenue);
router.get('/categories', requireAdmin, categories);

export default router;
