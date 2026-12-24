import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { attachCookiesMiddleware } from './config/cookies.js';
import {
  getAllowedCorsOrigins,
  getJsonBodyLimit,
  resolveTrustProxy,
} from './config/security.js';
import { csrfProtection } from './middleware/csrfMiddleware.js';
import { rejectUnsafePayloads } from './middleware/inputSanitizer.js';
import healthRoutes from './routes/healthRoutes.js';
import { getReadinessStatus } from './controllers/healthController.js';
import authRoutes from './routes/authRoutes.js';
import customerRoutes from './routes/customerRoutes.js';
import debtRoutes from './routes/debtRoutes.js';
import paymentRoutes from './routes/paymentRoutes.js';
import shopRoutes from './routes/shopRoutes.js';
import reminderRoutes from './routes/reminderRoutes.js';
import { errorHandler } from './middleware/errorHandler.js';

const app = express();

// Deliberate proxy trust (default false so arbitrary X-Forwarded-For headers are ignored)
app.set('trust proxy', resolveTrustProxy());

// Security headers (COOP set to same-origin-allow-popups for Google Sign-In compatibility)
app.use(
  helmet({
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
  })
);

// Explicit CORS origin allowlist (dynamically reads env so tests & deployments can configure origins)
app.use(
  cors({
    origin(origin, callback) {
      if (!origin) {
        return callback(null, true);
      }
      const normalized = origin.trim().replace(/\/+$/, '');
      const allowedOrigins = getAllowedCorsOrigins();
      if (allowedOrigins.includes(normalized)) {
        return callback(null, true);
      }
      const err = new Error('Origin not allowed by CORS policy');
      err.name = 'CorsError';
      err.status = 403;
      return callback(err);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Idempotency-Key',
      'X-CSRF-Token',
    ],
  })
);

// Explicit JSON body size limit, payload sanitization, cookie parsing, and CSRF protection
app.use(express.json({ limit: getJsonBodyLimit() }));
app.use(rejectUnsafePayloads);
app.use(attachCookiesMiddleware);
app.use(csrfProtection);

// Routes
app.use('/api/health', healthRoutes);
app.get('/api/ready', getReadinessStatus);
app.use('/api/auth', authRoutes);
app.use('/api/customers', customerRoutes);
app.use('/api/debts', debtRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/shops', shopRoutes);
app.use('/api/reminders', reminderRoutes);

// 404 handler for unknown routes
app.use((req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

// Centralized error handler
app.use(errorHandler);

export default app;
