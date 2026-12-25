import Customer from '../models/Customer.js';
import Debt from '../models/Debt.js';
import Payment from '../models/Payment.js';
import PaymentReversal from '../models/PaymentReversal.js';
import Shop from '../models/Shop.js';
import {
  calculateEffectivePaymentContribution,
  fromPaise,
  toPaise,
} from './balanceService.js';
import {
  DEFAULT_SHOP_TIMEZONE,
  getCalendarDateInTimezone,
  getDueDateCalendarParts,
  isValidIanaTimezone,
  zonedStartOfDayUtcMs,
} from '../utils/temporalValidation.js';

const MS_PER_DAY = 86_400_000;
const OPEN_DISPUTES_PREVIEW_LIMIT = 2;
const RECENT_ACTIVITY_LIMIT = 8;

const toValidDate = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
};

const getShopMonthBoundsUtcMs = (asOf, shopTimezone) => {
  const calendarDate = getCalendarDateInTimezone(asOf, shopTimezone);
  const [year, month] = calendarDate.split('-').map(Number);
  return {
    monthStartUtcMs: zonedStartOfDayUtcMs(year, month, 1, shopTimezone),
    nextMonthStartUtcMs: zonedStartOfDayUtcMs(year, month + 1, 1, shopTimezone),
  };
};

const resolveShopTimezone = (shop) => {
  const tz = shop?.timezone;
  return tz && isValidIanaTimezone(tz) ? tz : DEFAULT_SHOP_TIMEZONE;
};

const computeDebtOverdueState = ({
  debt,
  outstandingPaise,
  shopTimezone,
  asOf,
  nowMs,
}) => {
  if (debt.status !== 'confirmed' || outstandingPaise <= 0 || !debt.dueDate) {
    return { isOverdue: false, daysOverdue: 0 };
  }
  const { year, month, day } = getDueDateCalendarParts(
    debt.dueDate,
    shopTimezone
  );
  const deadlineUtcMs = zonedStartOfDayUtcMs(
    year,
    month,
    day + 1,
    shopTimezone
  );
  if (nowMs < deadlineUtcMs) {
    return { isOverdue: false, daysOverdue: 0 };
  }

  const dueDayUtcMs = Date.UTC(year, month - 1, day);
  const [asOfYear, asOfMonth, asOfDay] = getCalendarDateInTimezone(
    asOf,
    shopTimezone
  )
    .split('-')
    .map(Number);
  const asOfDayUtcMs = Date.UTC(asOfYear, asOfMonth - 1, asOfDay);
  const daysOverdue = Math.max(
    1,
    Math.floor((asOfDayUtcMs - dueDayUtcMs) / MS_PER_DAY)
  );
  return { isOverdue: true, daysOverdue };
};

/**
 * Compute authoritative integer-paise, reversal-adjusted, shop-scoped
 * debt and payment ledgers for a single shop (or single customer within a shop).
 * Never trusts client-supplied shopId and never uses floating-point sums.
 */
const buildScopedLedgerData = async ({
  shopId,
  customerId = null,
  asOf = new Date(),
}) => {
  const nowMs = asOf.getTime();
  const debtFilter = { shopId };
  const payFilter = { shopId, status: 'completed' };
  const revFilter = { shopId };

  if (customerId) {
    debtFilter.customerId = customerId;
    payFilter.customerId = customerId;
    revFilter.customerId = customerId;
  }

  const [shop, debts, payments, reversals] = await Promise.all([
    Shop.findById(shopId).select('_id shopName timezone remindersEnabled').lean(),
    Debt.find(debtFilter).sort({ createdAt: -1 }).lean(),
    Payment.find(payFilter).sort({ createdAt: -1 }).lean(),
    PaymentReversal.find(revFilter).sort({ createdAt: 1, _id: 1 }).lean(),
  ]);

  const shopTimezone = resolveShopTimezone(shop);
  const shopIdStr = String(shopId);

  const reversalsByPaymentId = new Map();
  for (const r of reversals) {
    if (String(r.shopId) !== shopIdStr) continue;
    const pid = String(r.paymentId);
    const list = reversalsByPaymentId.get(pid) || [];
    list.push(r);
    reversalsByPaymentId.set(pid, list);
  }

  const debtById = new Map();
  for (const d of debts) {
    if (String(d.shopId) !== shopIdStr) continue;
    debtById.set(String(d._id), d);
  }

  const paidPaiseByDebtId = new Map();
  const reversedPaiseByDebtId = new Map();
  const paymentContribs = new Map();
  let totalEffectivePaymentsPaise = 0;
  let totalReversedPaise = 0;

  for (const p of payments) {
    if (String(p.shopId) !== shopIdStr) continue;
    const parentDebt = debtById.get(String(p.debtId));
    if (!parentDebt || String(parentDebt.customerId) !== String(p.customerId)) {
      continue;
    }

    const pid = String(p._id);
    const pRevs = (reversalsByPaymentId.get(pid) || []).filter(
      (r) =>
        String(r.debtId) === String(p.debtId) &&
        String(r.customerId) === String(p.customerId)
    );

    const contrib = calculateEffectivePaymentContribution({
      payment: p,
      reversals: pRevs,
      asOf,
    });

    paymentContribs.set(pid, { contrib, reversals: pRevs });
    totalEffectivePaymentsPaise += contrib.effectivePaise;
    totalReversedPaise += contrib.activeReversedPaise;

    const did = String(p.debtId);
    paidPaiseByDebtId.set(
      did,
      (paidPaiseByDebtId.get(did) || 0) + contrib.effectivePaise
    );
    reversedPaiseByDebtId.set(
      did,
      (reversedPaiseByDebtId.get(did) || 0) + contrib.activeReversedPaise
    );
  }

  const debtSnapshots = debts.map((d) => {
    const did = String(d._id);
    const originalPaise = toPaise(d.amount);
    const totalPaidPaise = paidPaiseByDebtId.get(did) || 0;
    const outstandingPaise = Math.max(0, originalPaise - totalPaidPaise);
    const { isOverdue, daysOverdue } = computeDebtOverdueState({
      debt: d,
      outstandingPaise,
      shopTimezone,
      asOf,
      nowMs,
    });

    return {
      debt: d,
      originalPaise,
      totalPaidPaise,
      outstandingPaise,
      isOverdue,
      daysOverdue,
    };
  });

  return {
    shopTimezone,
    remindersEnabled: shop?.remindersEnabled !== false,
    asOf,
    debtSnapshots,
    debtById,
    payments,
    paymentContribs,
    totalEffectivePaymentsPaise,
    totalReversedPaise,
  };
};

export const getShopDashboardSummary = async ({ shopId, asOf = new Date() }) => {
  const [customers, ledger] = await Promise.all([
    Customer.find({ shopId }).select('_id name phone isActive').lean(),
    buildScopedLedgerData({ shopId, asOf }),
  ]);

  const customerById = new Map(customers.map((c) => [String(c._id), c]));

  let activeCustomersCount = 0;
  for (const c of customers) {
    if (c.isActive) activeCustomersCount += 1;
  }

  let totalOutstandingPaise = 0;
  let pendingConfirmationsCount = 0;
  let pendingConfirmationsPaise = 0;
  let overdueDebtsCount = 0;
  let overduePaise = 0;
  let disputedDebtsCount = 0;
  let confirmedDebtsCount = 0;
  let settledDebtsCount = 0;

  const confirmedOutstandingCustomerIds = new Set();
  const overdueCustomerIds = new Set();
  const openDisputesPreview = [];

  for (const snap of ledger.debtSnapshots) {
    const { status } = snap.debt;
    const customerIdStr = String(snap.debt.customerId);

    if (status === 'pending_confirmation') {
      pendingConfirmationsCount += 1;
      pendingConfirmationsPaise += snap.originalPaise;
    } else if (status === 'confirmed') {
      confirmedDebtsCount += 1;
      totalOutstandingPaise += snap.outstandingPaise;
      if (snap.outstandingPaise > 0) {
        confirmedOutstandingCustomerIds.add(customerIdStr);
      }
      if (snap.isOverdue) {
        overdueDebtsCount += 1;
        overduePaise += snap.outstandingPaise;
        overdueCustomerIds.add(customerIdStr);
      }
    } else if (status === 'disputed') {
      disputedDebtsCount += 1;
      if (openDisputesPreview.length < OPEN_DISPUTES_PREVIEW_LIMIT) {
        const customer = customerById.get(customerIdStr);
        openDisputesPreview.push({
          _id: snap.debt._id,
          transactionId: snap.debt.transactionId,
          customerId: snap.debt.customerId,
          customerName: customer?.name || null,
          originalAmount: fromPaise(snap.originalPaise),
          createdAt: snap.debt.createdAt,
        });
      }
    } else if (status === 'settled') {
      settledDebtsCount += 1;
    }
  }

  const { monthStartUtcMs, nextMonthStartUtcMs } = getShopMonthBoundsUtcMs(
    ledger.asOf,
    ledger.shopTimezone
  );
  const validPayments = ledger.payments.filter((p) =>
    ledger.paymentContribs.has(String(p._id))
  );

  let currentMonthCollectedPaise = 0;
  let currentMonthPaymentsCount = 0;
  for (const p of validPayments) {
    const info = ledger.paymentContribs.get(String(p._id));
    const contrib = info.contrib;
    const effectiveDate = toValidDate(p.paidAt) || toValidDate(p.createdAt);
    if (
      effectiveDate &&
      effectiveDate.getTime() >= monthStartUtcMs &&
      effectiveDate.getTime() < nextMonthStartUtcMs &&
      contrib.effectivePaise > 0
    ) {
      currentMonthCollectedPaise += contrib.effectivePaise;
      currentMonthPaymentsCount += 1;
    }
  }

  const mapPaymentSummary = (p) => {
    const info = ledger.paymentContribs.get(String(p._id));
    const contrib = info.contrib;
    const customer = customerById.get(String(p.customerId));
    const debt = ledger.debtById.get(String(p.debtId));

    return {
      _id: p._id,
      paymentId: p.paymentId,
      debtId: p.debtId,
      debtTransactionId: debt?.transactionId || null,
      customerId: p.customerId,
      customerName: customer?.name || null,
      paymentMethod: p.paymentMethod,
      status: p.status,
      originalAmount: fromPaise(contrib.originalPaise),
      totalReversed: fromPaise(contrib.activeReversedPaise),
      effectiveAmount: fromPaise(contrib.effectivePaise),
      isFullyReversed: contrib.totalReversedPaise >= contrib.originalPaise,
      reversalCount: contrib.totalReversalCount,
      paidAt: p.paidAt || null,
      createdAt: p.createdAt,
    };
  };

  const mapDebtSummary = (snap) => {
    const customer = customerById.get(String(snap.debt.customerId));
    return {
      _id: snap.debt._id,
      transactionId: snap.debt.transactionId,
      customerId: snap.debt.customerId,
      customerName: customer?.name || null,
      description: snap.debt.description,
      status: snap.debt.status,
      dueDate: snap.debt.dueDate,
      isOverdue: snap.isOverdue,
      daysOverdue: snap.daysOverdue,
      originalAmount: fromPaise(snap.originalPaise),
      totalPaid: fromPaise(snap.totalPaidPaise),
      outstandingBalance: fromPaise(snap.outstandingPaise),
      createdAt: snap.debt.createdAt,
    };
  };

  const recentPayments = validPayments.slice(0, 5).map(mapPaymentSummary);
  const recentDebts = ledger.debtSnapshots.slice(0, 5).map(mapDebtSummary);

  const recentActivity = [
    ...ledger.debtSnapshots.map((snap) => {
      const summary = mapDebtSummary(snap);
      return {
        type: 'debt',
        id: summary._id,
        transactionId: summary.transactionId,
        customerId: summary.customerId,
        customerName: summary.customerName,
        description: summary.description,
        status: summary.status,
        dueDate: summary.dueDate,
        isOverdue: summary.isOverdue,
        daysOverdue: summary.daysOverdue,
        amount: summary.originalAmount,
        originalAmount: summary.originalAmount,
        totalPaid: summary.totalPaid,
        outstandingBalance: summary.outstandingBalance,
        timestamp: summary.createdAt,
      };
    }),
    ...validPayments.map((p) => {
      const summary = mapPaymentSummary(p);
      return {
        type: 'payment',
        id: summary._id,
        paymentId: summary.paymentId,
        debtId: summary.debtId,
        debtTransactionId: summary.debtTransactionId,
        customerId: summary.customerId,
        customerName: summary.customerName,
        paymentMethod: summary.paymentMethod,
        status: summary.status,
        isFullyReversed: summary.isFullyReversed,
        amount: summary.effectiveAmount,
        originalAmount: summary.originalAmount,
        totalReversed: summary.totalReversed,
        reversalCount: summary.reversalCount,
        paidAt: summary.paidAt,
        createdAt: summary.createdAt,
        timestamp: summary.paidAt || summary.createdAt,
      };
    }),
  ]
    .sort((a, b) => {
      const aMs = toValidDate(a.timestamp)?.getTime() || 0;
      const bMs = toValidDate(b.timestamp)?.getTime() || 0;
      if (bMs !== aMs) return bMs - aMs;
      return String(b.id).localeCompare(String(a.id));
    })
    .slice(0, RECENT_ACTIVITY_LIMIT);

  return {
    shopTimezone: ledger.shopTimezone,
    remindersEnabled: ledger.remindersEnabled,
    asOf: ledger.asOf,
    metrics: {
      totalOutstandingBalance: fromPaise(totalOutstandingPaise),
      totalCollectedPayments: fromPaise(ledger.totalEffectivePaymentsPaise),
      totalReversedPayments: fromPaise(ledger.totalReversedPaise),
      activeCustomersCount,
      totalCustomersCount: customers.length,
      pendingConfirmationsCount,
      pendingConfirmationsAmount: fromPaise(pendingConfirmationsPaise),
      overdueDebtsCount,
      overdueAmount: fromPaise(overduePaise),
      overdueCustomersCount: overdueCustomerIds.size,
      confirmedOutstandingCustomersCount: confirmedOutstandingCustomerIds.size,
      disputedDebtsCount,
      currentMonthCollectedAmount: fromPaise(currentMonthCollectedPaise),
      currentMonthPaymentsCount,
      confirmedDebtsCount,
      settledDebtsCount,
    },
    recentPayments,
    recentDebts,
    openDisputesPreview,
    recentActivity,
  };
};

export const getCustomerSummariesForShop = async ({
  shopId,
  asOf = new Date(),
}) => {
  const [customers, ledger] = await Promise.all([
    Customer.find({ shopId }).sort({ createdAt: -1 }).lean(),
    buildScopedLedgerData({ shopId, asOf }),
  ]);

  const outstandingByCustomerId = new Map();
  const confirmedCreditByCustomerId = new Map();
  const pendingCountByCustomerId = new Map();
  const overdueCountByCustomerId = new Map();

  for (const snap of ledger.debtSnapshots) {
    const cid = String(snap.debt.customerId);
    if (snap.debt.status === 'confirmed') {
      outstandingByCustomerId.set(
        cid,
        (outstandingByCustomerId.get(cid) || 0) + snap.outstandingPaise
      );
      confirmedCreditByCustomerId.set(
        cid,
        (confirmedCreditByCustomerId.get(cid) || 0) + snap.originalPaise
      );
      if (snap.isOverdue) {
        overdueCountByCustomerId.set(
          cid,
          (overdueCountByCustomerId.get(cid) || 0) + 1
        );
      }
    } else if (snap.debt.status === 'settled') {
      confirmedCreditByCustomerId.set(
        cid,
        (confirmedCreditByCustomerId.get(cid) || 0) + snap.originalPaise
      );
    } else if (snap.debt.status === 'pending_confirmation') {
      pendingCountByCustomerId.set(
        cid,
        (pendingCountByCustomerId.get(cid) || 0) + 1
      );
    }
  }

  return customers.map((c) => {
    const cid = String(c._id);
    return {
      ...c,
      outstandingBalance: fromPaise(outstandingByCustomerId.get(cid) || 0),
      totalConfirmedCredit: fromPaise(
        confirmedCreditByCustomerId.get(cid) || 0
      ),
      pendingConfirmationCount: pendingCountByCustomerId.get(cid) || 0,
      overdueDebtCount: overdueCountByCustomerId.get(cid) || 0,
    };
  });
};

export const getCustomerLedger = async ({
  shopId,
  customer,
  asOf = new Date(),
}) => {
  const ledger = await buildScopedLedgerData({
    shopId,
    customerId: customer._id,
    asOf,
  });

  let totalConfirmedCreditPaise = 0;
  let totalOutstandingPaise = 0;
  let pendingConfirmationAmountPaise = 0;
  let pendingConfirmationCount = 0;
  let confirmedDebtCount = 0;
  let settledDebtCount = 0;
  let overdueDebtCount = 0;

  for (const snap of ledger.debtSnapshots) {
    const { status } = snap.debt;
    if (status === 'confirmed') {
      confirmedDebtCount += 1;
      totalConfirmedCreditPaise += snap.originalPaise;
      totalOutstandingPaise += snap.outstandingPaise;
      if (snap.isOverdue) {
        overdueDebtCount += 1;
      }
    } else if (status === 'settled') {
      settledDebtCount += 1;
      totalConfirmedCreditPaise += snap.originalPaise;
    } else if (status === 'pending_confirmation') {
      pendingConfirmationCount += 1;
      pendingConfirmationAmountPaise += snap.originalPaise;
    }
  }

  const debts = ledger.debtSnapshots.map((snap) => ({
    _id: snap.debt._id,
    transactionId: snap.debt.transactionId,
    description: snap.debt.description,
    status: snap.debt.status,
    dueDate: snap.debt.dueDate,
    isOverdue: snap.isOverdue,
    originalAmount: fromPaise(snap.originalPaise),
    totalPaid: fromPaise(snap.totalPaidPaise),
    outstandingBalance: fromPaise(snap.outstandingPaise),
    createdAt: snap.debt.createdAt,
    confirmedAt: snap.debt.confirmedAt || null,
    settledAt: snap.debt.settledAt || null,
  }));

  const payments = ledger.payments.map((p) => {
    const info = ledger.paymentContribs.get(String(p._id));
    const contrib = info?.contrib || {
      originalPaise: toPaise(p.amount),
      activeReversedPaise: 0,
      effectivePaise: toPaise(p.amount),
      totalReversalCount: 0,
      totalReversedPaise: 0,
    };
    const pRevs = info?.reversals || [];
    const debt = ledger.debtById.get(String(p.debtId));

    return {
      _id: p._id,
      paymentId: p.paymentId,
      debtId: p.debtId,
      debtTransactionId: debt?.transactionId || null,
      paymentMethod: p.paymentMethod,
      note: p.note || null,
      status: p.status,
      originalAmount: fromPaise(contrib.originalPaise),
      totalReversed: fromPaise(contrib.activeReversedPaise),
      effectiveAmount: fromPaise(contrib.effectivePaise),
      isFullyReversed: contrib.totalReversedPaise >= contrib.originalPaise,
      reversalCount: contrib.totalReversalCount,
      reversals: pRevs.map((r) => ({
        _id: r._id,
        reversalId: r.reversalId,
        amount: r.amount,
        reason: r.reason,
        effectiveAt: r.effectiveAt,
        createdAt: r.createdAt,
      })),
      paidAt: p.paidAt || null,
      createdAt: p.createdAt,
    };
  });

  return {
    customer,
    shopTimezone: ledger.shopTimezone,
    asOf: ledger.asOf,
    summary: {
      totalConfirmedCredit: fromPaise(totalConfirmedCreditPaise),
      totalEffectivePayments: fromPaise(ledger.totalEffectivePaymentsPaise),
      totalReversedPayments: fromPaise(ledger.totalReversedPaise),
      totalOutstandingBalance: fromPaise(totalOutstandingPaise),
      pendingConfirmationCount,
      pendingConfirmationAmount: fromPaise(pendingConfirmationAmountPaise),
      confirmedDebtCount,
      settledDebtCount,
      overdueDebtCount,
    },
    debts,
    payments,
  };
};
