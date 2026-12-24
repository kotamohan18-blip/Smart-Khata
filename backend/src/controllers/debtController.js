import crypto from 'node:crypto';
import mongoose from 'mongoose';
import Customer from '../models/Customer.js';
import Debt, { buildStatusTransition } from '../models/Debt.js';
import Shop from '../models/Shop.js';
import {
  DEFAULT_SHOP_TIMEZONE,
  hasAtMostTwoDecimals,
  isValidIanaTimezone,
  parseAndValidateDueDate,
  parseStrictDateOnly,
} from '../utils/temporalValidation.js';

const OBJECT_ID_HEX_REGEX = /^[a-fA-F0-9]{24}$/;
const MAX_TX_ID_RETRIES = 3;
const MAX_MONETARY_AMOUNT_INR = 1_000_000_000;

const ensureDatabaseConnected = (res) => {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({
      error: 'Database is not connected. Please ensure MongoDB is running.',
    });
    return false;
  }
  return true;
};

const isPlainObject = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const generateTransactionId = () => {
  const datePart = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const randomPart = crypto.randomBytes(5).toString('hex').toUpperCase();
  return `SK-${datePart}-${randomPart}`;
};

// POST /api/debts
export const createDebt = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  // Explicitly allow only these fields from the request body.
  // shopId, createdBy, status, timezone, and transactionId are NEVER trusted from the client.
  const { customerId, amount, description, dueDate } = req.body;
  const validationErrors = [];

  if (typeof customerId !== 'string' || !customerId.trim()) {
    validationErrors.push('customerId is required');
  } else if (!OBJECT_ID_HEX_REGEX.test(customerId.trim())) {
    validationErrors.push('Invalid customer ID format');
  }

  if (amount === undefined || amount === null) {
    validationErrors.push('Amount is required');
  } else if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    validationErrors.push('Amount must be a valid number');
  } else if (amount <= 0) {
    validationErrors.push('Amount must be a positive number greater than 0');
  } else if (
    amount > MAX_MONETARY_AMOUNT_INR ||
    !Number.isSafeInteger(Math.round(amount * 100))
  ) {
    validationErrors.push(
      `Amount cannot exceed ${MAX_MONETARY_AMOUNT_INR} INR`
    );
  } else if (!hasAtMostTwoDecimals(amount)) {
    validationErrors.push('Amount can have at most 2 decimal places');
  }

  const trimmedDescription =
    typeof description === 'string' ? description.trim() : '';
  if (!trimmedDescription) {
    validationErrors.push('Description is required');
  } else if (trimmedDescription.length < 2) {
    validationErrors.push('Description must be at least 2 characters long');
  } else if (trimmedDescription.length > 500) {
    validationErrors.push('Description cannot exceed 500 characters');
  }

  if (dueDate === undefined || dueDate === null || dueDate === '') {
    validationErrors.push('Due date is required');
  } else {
    const formatCheck = parseStrictDateOnly(dueDate);
    if (formatCheck.error) {
      validationErrors.push(formatCheck.error);
    }
  }

  if (validationErrors.length > 0) {
    return res.status(400).json({
      error: 'Validation failed',
      details: validationErrors,
    });
  }

  const cleanCustomerId = customerId.trim();

  try {
    // Load authenticated shop timezone via req.shopId (defaulting to Asia/Kolkata
    // only for legacy shops with no persisted timezone field).
    const [shop, customer] = await Promise.all([
      Shop.findById(req.shopId).select('_id timezone').lean(),
      Customer.findOne({
        _id: cleanCustomerId,
        shopId: req.shopId,
      }),
    ]);

    if (!shop) {
      return res.status(404).json({
        error: 'Shop not found',
      });
    }

    let shopTimezone = DEFAULT_SHOP_TIMEZONE;
    if (shop.timezone !== undefined && shop.timezone !== null && shop.timezone !== '') {
      if (!isValidIanaTimezone(shop.timezone)) {
        return res.status(500).json({
          error: 'Configured shop timezone is invalid',
        });
      }
      shopTimezone = shop.timezone;
    }

    const dueDateResult = parseAndValidateDueDate(dueDate, {
      timezone: shopTimezone,
    });
    if (dueDateResult.error) {
      return res.status(400).json({
        error: 'Validation failed',
        details: [dueDateResult.error],
      });
    }

    if (!customer) {
      return res.status(404).json({
        error: 'Customer not found',
      });
    }

    // Create debt with safe retry if a server-generated transactionId ever collides
    for (let attempt = 1; attempt <= MAX_TX_ID_RETRIES; attempt += 1) {
      try {
        const createdAt = new Date();
        const initialTransition = buildStatusTransition({
          fromStatus: null,
          toStatus: 'pending_confirmation',
          changedAt: createdAt,
          changedBy: req.userId,
          method: 'api_create',
        });

        const debt = await Debt.create({
          transactionId: generateTransactionId(),
          shopId: req.shopId,
          customerId: customer._id,
          amount,
          description: trimmedDescription,
          dueDate: dueDateResult.date,
          status: 'pending_confirmation',
          createdBy: req.userId,
          statusHistory: [initialTransition],
        });

        return res.status(201).json(debt);
      } catch (createError) {
        const isTxIdCollision =
          createError.code === 11000 &&
          createError.keyPattern &&
          createError.keyPattern.transactionId;

        if (isTxIdCollision && attempt < MAX_TX_ID_RETRIES) {
          continue;
        }

        if (isTxIdCollision) {
          return res.status(409).json({
            error:
              'Could not generate a unique transaction ID. Please try again.',
          });
        }

        throw createError;
      }
    }
  } catch (error) {
    return next(error);
  }
};

// GET /api/debts
export const getDebts = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  try {
    const debts = await Debt.find({ shopId: req.shopId }).sort({
      createdAt: -1,
    });

    return res.status(200).json({
      count: debts.length,
      debts,
    });
  } catch (error) {
    return next(error);
  }
};

// GET /api/debts/:id
export const getDebtById = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  const { id } = req.params;

  if (!OBJECT_ID_HEX_REGEX.test(id)) {
    return res.status(400).json({
      error: 'Invalid debt ID format',
    });
  }

  try {
    // Filter by both _id and shopId so shops cannot access each other's debts
    const debt = await Debt.findOne({ _id: id, shopId: req.shopId });

    if (!debt) {
      return res.status(404).json({
        error: 'Debt not found',
      });
    }

    return res.status(200).json(debt);
  } catch (error) {
    return next(error);
  }
};
