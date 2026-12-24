import mongoose from 'mongoose';
import Customer from '../models/Customer.js';
import Debt from '../models/Debt.js';
import ReminderJob from '../models/ReminderJob.js';
import Shop from '../models/Shop.js';
import {
  computeReminderSchedule,
  evaluateDebtReminderEligibility,
  runReminderWorkerBatch,
  scheduleDueReminders,
} from '../services/reminderService.js';

const OBJECT_ID_HEX_REGEX = /^[a-fA-F0-9]{24}$/;

const ensureDatabaseConnected = (res) => {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({
      error: 'Database is not connected. Please ensure MongoDB is running.',
    });
    return false;
  }
  return true;
};

// GET /api/reminders (shopkeeper protected)
export const getShopReminders = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  try {
    const reminders = await ReminderJob.find({ shopId: req.shopId })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    const summary = {
      pending: 0,
      processing: 0,
      sent: 0,
      failed: 0,
      skipped: 0,
    };
    for (const r of reminders) {
      if (Object.hasOwn(summary, r.status)) {
        summary[r.status] += 1;
      }
    }

    return res.status(200).json({
      count: reminders.length,
      summary,
      reminders,
    });
  } catch (error) {
    return next(error);
  }
};

// GET /api/debts/:id/reminders (shopkeeper protected)
export const getDebtReminders = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  const { id } = req.params;
  if (!OBJECT_ID_HEX_REGEX.test(id)) {
    return res.status(400).json({ error: 'Invalid debt ID format' });
  }

  try {
    const [debt, shop] = await Promise.all([
      Debt.findOne({ _id: id, shopId: req.shopId }).lean(),
      Shop.findById(req.shopId).lean(),
    ]);

    if (!debt || !shop) {
      return res.status(404).json({ error: 'Debt not found' });
    }

    const [customer, reminders] = await Promise.all([
      Customer.findOne({ _id: debt.customerId, shopId: req.shopId }).lean(),
      ReminderJob.find({ shopId: req.shopId, debtId: debt._id })
        .sort({ createdAt: -1 })
        .lean(),
    ]);

    const eligibility = await evaluateDebtReminderEligibility({
      shop,
      debt,
      customer,
    });

    const lastSentJob = reminders.find((r) => r.status === 'sent') || null;
    const schedule =
      debt.status === 'confirmed' && eligibility.eligible
        ? computeReminderSchedule({
            shop,
            debt,
            lastSentAt: lastSentJob?.sentAt || null,
          })
        : null;

    return res.status(200).json({
      debtId: debt._id,
      transactionId: debt.transactionId,
      remindersEnabled: shop.remindersEnabled !== false,
      eligible: eligibility.eligible,
      ineligibleReason: eligibility.eligible ? null : eligibility.reason,
      channel: eligibility.eligible ? eligibility.channel : null,
      lastReminderAt: lastSentJob?.sentAt || null,
      nextReminderDate: schedule?.nextReminderDate || null,
      nextScheduledFor: schedule?.nextScheduledFor || null,
      intervalDays: shop.reminderIntervalDays,
      count: reminders.length,
      reminders,
    });
  } catch (error) {
    return next(error);
  }
};

// POST /api/reminders/run (shopkeeper protected; runs schedule + outbox for req.shopId only)
export const runShopReminders = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  try {
    const scheduled = await scheduleDueReminders({ shopId: req.shopId });
    const processed = await runReminderWorkerBatch({ shopId: req.shopId });

    return res.status(200).json({
      scheduledCount: scheduled.scheduledCount,
      skippedIneligibleCount: scheduled.skippedIneligibleCount,
      processedCount: processed.length,
      processed,
    });
  } catch (error) {
    return next(error);
  }
};
