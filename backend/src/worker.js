import 'dotenv/config';
import mongoose from 'mongoose';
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

const REMINDER_POLL_MS = 15 * 60 * 1000;

const startWorker = async () => {
  if (!shouldStartReminderWorker()) {
    console.log(
      'Reminder worker is disabled (set REMINDER_WORKER_ENABLED=true in production to enable).'
    );
    return;
  }

  validateProductionSecurityConfig();
  await connectDB();

  const runCycle = createReminderPollRunner({
    scheduleFn: scheduleDueReminders,
    processFn: runReminderWorkerBatch,
  });

  console.log('Smart Khata reminder worker started.');
  await runCycle();
  const timer = setInterval(runCycle, REMINDER_POLL_MS);

  const shutdown = async (signal) => {
    console.log(`Received ${signal}; shutting down reminder worker.`);
    clearInterval(timer);
    try {
      await mongoose.disconnect();
    } catch {
      // Ignore disconnect errors during shutdown
    }
    process.exit(0);
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
};

startWorker();
