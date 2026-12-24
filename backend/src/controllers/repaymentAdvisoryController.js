import mongoose from 'mongoose';
import Customer from '../models/Customer.js';
import Debt from '../models/Debt.js';
import Payment from '../models/Payment.js';
import PaymentReversal from '../models/PaymentReversal.js';
import Shop from '../models/Shop.js';
import {
  DEFAULT_SHOP_TIMEZONE,
  isValidIanaTimezone,
} from '../utils/temporalValidation.js';
import {
  FEATURE_POLICIES,
  MlFeatureError,
  extractDebtFeatures,
} from '../services/mlFeatureService.js';
import {
  MlClientError,
  predictRepaymentRisk,
} from '../services/mlClient.js';

const OBJECT_ID_HEX_REGEX = /^[a-fA-F0-9]{24}$/;

const ADVISORY_DISCLAIMER =
  'Advisory synthetic demonstration only. Do not use this output for credit approval, debt creation, customer eligibility, or payment decisions.';

const DATA_LIMITATIONS = Object.freeze([
  'Prediction uses a synthetic-only demonstration model and does not represent real-world repayment probability.',
  'Strict temporal provenance is enforced: legacy payments without recorded_now paidAt provenance and debts without statusHistory are excluded rather than proxied.',
  'Due-date deadline calculations use the authenticated shop timezone (defaulting to Asia/Kolkata only for legacy shops without a persisted timezone).',
]);

const ensureDatabaseConnected = (res) => {
  if (mongoose.connection.readyState !== 1) {
    res.status(503).json({
      error: 'Database is not connected. Please ensure MongoDB is running.',
    });
    return false;
  }
  return true;
};

const sendUnavailable = (res, status, reason, errorMessage) =>
  res.status(status).json({
    error: errorMessage,
    advisoryAvailable: false,
    advisoryOnly: true,
    syntheticDemonstration: true,
    isSyntheticModel: true,
    status: 'unavailable',
    reason,
    disclaimer: ADVISORY_DISCLAIMER,
  });

const mapMlFeatureError = (res, error) => {
  if (error.code === 'EXCLUDED_DEBT_STATUS') {
    return sendUnavailable(
      res,
      409,
      'debt_status_not_eligible',
      'Repayment advisory is unavailable for debts in pending, disputed, or cancelled status.'
    );
  }

  if (error.code === 'LEGACY_REVERSED_PAYMENT') {
    return sendUnavailable(
      res,
      422,
      'legacy_reversed_payment_ambiguous',
      'Repayment advisory is unavailable because a legacy reversed payment lacks an append-only reversal audit event.'
    );
  }

  if (
    error.code === 'UNVERIFIED_PROVENANCE' ||
    error.code === 'MISSING_STATUS_HISTORY' ||
    error.code === 'UNKNOWN_SETTLEMENT_TIMING'
  ) {
    return sendUnavailable(
      res,
      422,
      'unverified_temporal_provenance',
      'Repayment advisory is unavailable because required temporal provenance or status history is missing or unverified.'
    );
  }

  return sendUnavailable(
    res,
    422,
    'data_inconsistent_or_incomplete',
    'Repayment advisory is unavailable because historical debt or payment data is inconsistent or incomplete.'
  );
};

const mapMlClientError = (res, error) => {
  if (error.code === 'ML_INVALID_FEATURES') {
    return sendUnavailable(
      res,
      422,
      'data_inconsistent_or_incomplete',
      'Repayment advisory is unavailable because extracted features did not satisfy the model contract.'
    );
  }

  if (error.code === 'ML_TIMEOUT') {
    return sendUnavailable(
      res,
      504,
      'ml_timeout',
      'Repayment advisory service timed out. Please try again later.'
    );
  }

  if (
    error.code === 'ML_CONFIG_MISSING' ||
    error.code === 'ML_CONFIG_INVALID' ||
    error.code === 'ML_SERVICE_UNREACHABLE' ||
    error.code === 'ML_SERVICE_UNAVAILABLE'
  ) {
    return sendUnavailable(
      res,
      503,
      'ml_service_unavailable',
      'Repayment advisory service is currently unavailable.'
    );
  }

  return sendUnavailable(
    res,
    502,
    'ml_upstream_error',
    'Repayment advisory service could not return a valid prediction.'
  );
};

// GET /api/debts/:debtId/repayment-advisory
// Protected, shop-scoped, read-only advisory endpoint backed by the synthetic ML service.
export const getDebtRepaymentAdvisory = async (req, res, next) => {
  if (!ensureDatabaseConnected(res)) return;

  const { debtId } = req.params;

  if (!OBJECT_ID_HEX_REGEX.test(String(debtId || ''))) {
    return res.status(400).json({
      error: 'Invalid debt ID format',
    });
  }

  // Never accept client-supplied shopId, customerId, features, or cutoff timestamps.
  const hasQueryParams = Object.keys(req.query || {}).length > 0;
  const hasBodyParams =
    req.body &&
    typeof req.body === 'object' &&
    !Array.isArray(req.body) &&
    Object.keys(req.body).length > 0;

  if (hasQueryParams || hasBodyParams) {
    return res.status(400).json({
      error:
        'Client-supplied query or body parameters are not accepted for repayment advisory.',
    });
  }

  try {
    // Strictly scope target debt lookup to authenticated req.shopId.
    // Project only required non-PII fields.
    const targetDebt = await Debt.findOne({
      _id: debtId,
      shopId: req.shopId,
    })
      .select(
        '_id transactionId shopId customerId amount status createdAt dueDate confirmedAt settledAt settledRecordedAt settledAtSource statusHistory'
      )
      .lean();

    if (!targetDebt) {
      return res.status(404).json({
        error: 'Debt not found',
      });
    }

    // Verify shop and customer ownership within the authenticated shop (no PII selected).
    const [shop, customer] = await Promise.all([
      Shop.findById(req.shopId).select('_id timezone').lean(),
      Customer.findOne({
        _id: targetDebt.customerId,
        shopId: req.shopId,
      })
        .select('_id shopId')
        .lean(),
    ]);

    if (!customer) {
      return sendUnavailable(
        res,
        409,
        'customer_relationship_unavailable',
        'Repayment advisory is unavailable because the associated customer record could not be verified for this shop.'
      );
    }

    let shopTimezone = DEFAULT_SHOP_TIMEZONE;
    if (shop && shop.timezone !== undefined && shop.timezone !== null && shop.timezone !== '') {
      if (!isValidIanaTimezone(shop.timezone)) {
        return sendUnavailable(
          res,
          422,
          'data_inconsistent_or_incomplete',
          'Repayment advisory is unavailable because the configured shop timezone is invalid.'
        );
      }
      shopTimezone = shop.timezone;
    }

    // Fetch shop-scoped target payments (intentionally NOT filtering by customerId
    // so mismatched customer relationships are caught by mlFeatureService) and
    // prior debts for the same shop & customer (excluding targetDebt).
    const [targetPayments, targetReversals, customerPriorDebts] = await Promise.all([
      Payment.find({
        shopId: req.shopId,
        debtId: targetDebt._id,
      })
        .select('_id debtId shopId customerId amount status createdAt paidAt paidAtSource')
        .lean(),
      PaymentReversal.find({
        shopId: req.shopId,
        debtId: targetDebt._id,
      })
        .select('_id reversalId paymentId debtId customerId shopId amount effectiveAt effectiveAtSource createdAt')
        .lean(),
      Debt.find({
        shopId: req.shopId,
        customerId: customer._id,
        _id: { $ne: targetDebt._id },
      })
        .select(
          '_id shopId customerId amount status createdAt dueDate confirmedAt settledAt settledRecordedAt settledAtSource statusHistory'
        )
        .lean(),
    ]);

    const priorDebtIds = customerPriorDebts.map((debt) => debt._id);
    const [customerPriorPayments, customerPriorReversals] =
      priorDebtIds.length > 0
        ? await Promise.all([
            Payment.find({
              shopId: req.shopId,
              debtId: { $in: priorDebtIds },
            })
              .select('_id debtId shopId customerId amount status createdAt paidAt paidAtSource')
              .lean(),
            PaymentReversal.find({
              shopId: req.shopId,
              debtId: { $in: priorDebtIds },
            })
              .select('_id reversalId paymentId debtId customerId shopId amount effectiveAt effectiveAtSource createdAt')
              .lean(),
          ])
        : [[], []];

    // Always use a server-generated prediction cutoff.
    const predictionCutoffAt = new Date();

    let features;
    try {
      features = extractDebtFeatures({
        targetDebt,
        targetPayments,
        targetReversals,
        customerPriorDebts,
        customerPriorPayments,
        customerPriorReversals,
        predictionCutoffAt,
        timezoneName: shopTimezone,
        featurePolicy: FEATURE_POLICIES.STRICT,
        requireStatusHistory: true,
      });
    } catch (error) {
      if (error instanceof MlFeatureError) {
        return mapMlFeatureError(res, error);
      }
      throw error;
    }

    let prediction;
    try {
      prediction = await predictRepaymentRisk(features);
    } catch (error) {
      if (error instanceof MlClientError) {
        return mapMlClientError(res, error);
      }
      throw error;
    }

    return res.status(200).json({
      advisoryAvailable: true,
      advisoryOnly: true,
      syntheticDemonstration: true,
      isSyntheticModel: true,
      status: 'synthetic_demonstration',
      debtId: targetDebt._id,
      transactionId: targetDebt.transactionId,
      predictionCutoffAt: predictionCutoffAt.toISOString(),
      predictionProbability: prediction.prediction_probability,
      predictionLabel: prediction.prediction_label,
      riskCategory: prediction.risk_category,
      modelName: prediction.model_name,
      modelVersion: prediction.model_version,
      selectedThreshold: prediction.selected_threshold,
      warning: prediction.warning,
      disclaimer: ADVISORY_DISCLAIMER,
      dataLimitations: DATA_LIMITATIONS,
    });
  } catch (error) {
    return next(error);
  }
};
