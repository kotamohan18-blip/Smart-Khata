import mongoose from 'mongoose';
import Customer from '../models/Customer.js';
import {
  getCustomerLedger as buildCustomerLedger,
  getCustomerSummariesForShop,
} from '../services/ledgerService.js';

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

// POST /api/customers
export const createCustomer = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({
      error: 'Request body must be a valid JSON object',
    });
  }

  // Only allow explicit fields from the request body.
  // shopId is NEVER taken from req.body; it always comes from req.shopId.
  const { name, phone, email } = req.body;
  const validationErrors = [];

  if (typeof name !== 'string' || !name.trim()) {
    validationErrors.push('Customer name is required and must be a string');
  }
  if (typeof phone !== 'string' || !phone.trim()) {
    validationErrors.push('Customer phone is required and must be a string');
  }
  if (email !== undefined && email !== null && typeof email !== 'string') {
    validationErrors.push('Customer email must be a string');
  }
  if (validationErrors.length > 0) {
    return res.status(400).json({
      error: 'Validation failed',
      details: validationErrors,
    });
  }

  const normalizedEmail =
    typeof email === 'string' && email.trim() === '' ? undefined : email;

  try {
    const customer = await Customer.create({
      name,
      phone,
      email: normalizedEmail,
      shopId: req.shopId,
    });

    return res.status(201).json(customer);
  } catch (error) {
    return next(error);
  }
};

// GET /api/customers
export const getCustomers = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  try {
    const customers = await Customer.find({ shopId: req.shopId }).sort({
      createdAt: -1,
    });

    return res.status(200).json({
      count: customers.length,
      customers,
    });
  } catch (error) {
    return next(error);
  }
};

// GET /api/customers/:id
export const getCustomerById = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  const { id } = req.params;

  if (!OBJECT_ID_HEX_REGEX.test(id)) {
    return res.status(400).json({
      error: 'Invalid customer ID format',
    });
  }

  try {
    // Filter by both _id and shopId to keep data isolated per shop
    const customer = await Customer.findOne({ _id: id, shopId: req.shopId });

    if (!customer) {
      return res.status(404).json({
        error: 'Customer not found',
      });
    }

    return res.status(200).json(customer);
  } catch (error) {
    return next(error);
  }
};

// GET /api/customers/summaries
export const getCustomerSummaries = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  try {
    const customers = await getCustomerSummariesForShop({
      shopId: req.shopId,
    });
    return res.status(200).json({
      count: customers.length,
      customers,
    });
  } catch (error) {
    return next(error);
  }
};

// GET /api/customers/:id/ledger
export const getCustomerLedger = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  const { id } = req.params;
  if (!OBJECT_ID_HEX_REGEX.test(id)) {
    return res.status(400).json({
      error: 'Invalid customer ID format',
    });
  }

  try {
    const customer = await Customer.findOne({ _id: id, shopId: req.shopId }).lean();
    if (!customer) {
      return res.status(404).json({
        error: 'Customer not found',
      });
    }

    const ledger = await buildCustomerLedger({
      shopId: req.shopId,
      customer,
    });
    return res.status(200).json(ledger);
  } catch (error) {
    return next(error);
  }
};
