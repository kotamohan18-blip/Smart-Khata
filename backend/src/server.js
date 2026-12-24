import 'dotenv/config';
import mongoose from 'mongoose';
import app from './app.js';
import connectDB from './config/db.js';
import { validateProductionSecurityConfig } from './config/security.js';
import {
  runReminderWorkerBatch,
  scheduleDueReminders,
} from './services/reminderService.js';
import {
  createReminderPollRunner,
  shouldStartReminderWorker,
} from './utils/reminderWorkerPolicy.js';

const PORT = Number(process.env.PORT) || 5000;
const HOST = process.env.HOST || '0.0.0.0';
const REMINDER_POLL_MS = 15 * 60 * 1000;

const startServer = async () => {
  validateProductionSecurityConfig();
  await connectDB();

  const server = app.listen(PORT, HOST, () => {
    console.log(`Smart Khata backend running on http://${HOST}:${PORT}`);
  });

  let timer = null;
  if (shouldStartReminderWorker()) {
    const runCycle = createReminderPollRunner({
      scheduleFn: scheduleDueReminders,
      processFn: runReminderWorkerBatch,
    });
    timer = setInterval(runCycle, REMINDER_POLL_MS);
    timer.unref();
  }

  const shutdown = (signal) => {
    console.log(`Received ${signal}; shutting down Smart Khata API.`);
    if (timer) clearInterval(timer);
    server.close(async () => {
      try {
        await mongoose.disconnect();
      } catch {
        // Ignore disconnect errors during shutdown
      }
      process.exit(0);
    });
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
};

startServer();
