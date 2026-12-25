import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatMonthLabel,
  getActivityPresentation,
  getUserInitials,
  summarizeReminderRunResult,
} from '../src/utils/dashboardView.js';

describe('Phase 3: Dashboard view presentation helpers', () => {
  it('derives clean user initials with safe fallbacks', () => {
    assert.equal(getUserInitials('Raghavendra Rao', 'rr@example.com'), 'RR');
    assert.equal(getUserInitials('Anitha', 'a@example.com'), 'AN');
    assert.equal(getUserInitials('', 'shop@example.com'), 'SH');
    assert.equal(getUserInitials('', ''), 'SK');
  });

  it('formats current month label in the shop timezone', () => {
    // 2026-11-30T18:30:00Z is Dec 1 00:00 in Asia/Kolkata, Nov 30 in UTC
    const boundary = '2026-11-30T18:30:00.000Z';
    assert.match(formatMonthLabel(boundary, 'Asia/Kolkata'), /Dec\s+2026/i);
    assert.match(formatMonthLabel(boundary, 'UTC'), /Nov\s+2026/i);
  });

  it('renders fully reversed payments as Reversed, never Paid', () => {
    const view = getActivityPresentation({
      type: 'payment',
      id: 'p-rev-full',
      paymentId: 'PAY-100',
      customerName: 'Kiran Kumar',
      paymentMethod: 'cash',
      status: 'completed',
      isFullyReversed: true,
      originalAmount: 500,
      totalReversed: 500,
      effectiveAmount: 0,
      timestamp: '2026-12-20T10:00:00.000Z',
    });

    assert.equal(view.statusLabel, 'Reversed');
    assert.notEqual(view.statusLabel, 'Paid');
    assert.equal(view.statusClass, 'pill-red');
    assert.equal(view.amountTone, 'reversed');
    assert.equal(view.linkTo, '/payments/p-rev-full');
    assert.match(view.amountText, /500\.00/);
    assert.match(view.amountSubtext, /Reversed.*500\.00/);
  });

  it('renders partially reversed payments accurately with effective and reversed amounts', () => {
    const view = getActivityPresentation({
      type: 'payment',
      id: 'p-rev-part',
      paymentId: 'PAY-101',
      customerName: 'Meena Traders',
      paymentMethod: 'upi',
      status: 'completed',
      isFullyReversed: false,
      originalAmount: 400.25,
      totalReversed: 100.1,
      effectiveAmount: 300.15,
      timestamp: '2026-12-20T11:00:00.000Z',
    });

    assert.equal(view.statusLabel, 'Partial reversal');
    assert.equal(view.statusClass, 'pill-amber');
    assert.equal(view.amountTone, 'warning');
    assert.match(view.amountText, /\+.*300\.15/);
    assert.match(view.amountSubtext, /100\.10/);
    assert.match(view.amountSubtext, /400\.25/);
  });

  it('renders completed payments and all debt statuses accurately with correct links', () => {
    const paid = getActivityPresentation({
      type: 'payment',
      id: 'p-ok',
      paymentId: 'PAY-200',
      customerName: 'Lakshmi',
      paymentMethod: 'upi',
      status: 'completed',
      isFullyReversed: false,
      originalAmount: 250.5,
      totalReversed: 0,
      effectiveAmount: 250.5,
      debtTransactionId: 'SK-200',
    });
    assert.equal(paid.statusLabel, 'Paid');
    assert.equal(paid.statusClass, 'pill-green');
    assert.equal(paid.amountTone, 'success');
    assert.equal(paid.linkTo, '/payments/p-ok');
    assert.match(paid.amountText, /\+.*250\.50/);

    const overdue = getActivityPresentation({
      type: 'debt',
      id: 'd-ovr',
      transactionId: 'SK-OVR',
      customerName: 'Suresh',
      description: 'Monthly groceries',
      status: 'confirmed',
      isOverdue: true,
      daysOverdue: 5,
      dueDate: '2026-12-15T00:00:00.000Z',
      originalAmount: 1000,
      outstandingBalance: 650.25,
    });
    assert.equal(overdue.statusLabel, 'Overdue');
    assert.equal(overdue.statusClass, 'pill-red');
    assert.equal(overdue.actionLabel, 'Record payment');
    assert.equal(overdue.linkTo, '/debts/d-ovr');
    assert.match(overdue.amountText, /650\.25/);
    assert.match(overdue.amountSubtext, /5 days overdue/);

    const pending = getActivityPresentation({
      type: 'debt',
      id: 'd-pnd',
      transactionId: 'SK-PND',
      customerName: 'Anitha',
      description: 'Rice & oil',
      status: 'pending_confirmation',
      isOverdue: false,
      originalAmount: 400,
      outstandingBalance: 400,
    });
    assert.equal(pending.statusLabel, 'Pending OTP');
    assert.equal(pending.statusClass, 'pill-amber');
    assert.equal(pending.actionLabel, 'View details');

    const disputed = getActivityPresentation({
      type: 'debt',
      id: 'd-dsp',
      transactionId: 'SK-DSP',
      customerName: 'Kiran',
      description: 'Sugar sacks',
      status: 'disputed',
      isOverdue: false,
      originalAmount: 800,
      outstandingBalance: 800,
    });
    assert.equal(disputed.statusLabel, 'Disputed');
    assert.equal(disputed.statusClass, 'pill-red');
    assert.equal(disputed.actionLabel, 'Resolve dispute');

    const settled = getActivityPresentation({
      type: 'debt',
      id: 'd-set',
      transactionId: 'SK-SET',
      customerName: 'Mohan',
      description: 'Tea powder',
      status: 'settled',
      isOverdue: false,
      originalAmount: 300,
      outstandingBalance: 0,
    });
    assert.equal(settled.statusLabel, 'Settled');
    assert.equal(settled.statusClass, 'pill-navy');

    const cancelled = getActivityPresentation({
      type: 'debt',
      id: 'd-can',
      transactionId: 'SK-CAN',
      customerName: 'Raju',
      description: 'Duplicate entry',
      status: 'cancelled',
      isOverdue: false,
      originalAmount: 150,
      outstandingBalance: 150,
    });
    assert.equal(cancelled.statusLabel, 'Cancelled');
    assert.equal(cancelled.statusClass, 'pill-neutral');
  });

  it('summarizes reminder run outcomes honestly including simulated delivery and deferrals', () => {
    const empty = summarizeReminderRunResult({
      scheduledCount: 0,
      skippedIneligibleCount: 0,
      processed: [],
    });
    assert.equal(empty.tone, 'neutral');
    assert.match(empty.message, /No due reminders/i);

    const sim = summarizeReminderRunResult({
      scheduledCount: 2,
      skippedIneligibleCount: 1,
      processed: [
        { status: 'sent', isSimulated: true },
        { status: 'pending' },
      ],
    });
    assert.equal(sim.hasSimulated, true);
    assert.equal(sim.tone, 'success');
    assert.match(sim.message, /simulated/i);
    assert.match(sim.message, /Deferred/i);
    assert.match(sim.message, /Skipped ineligible: 1/i);

    const failed = summarizeReminderRunResult({
      scheduledCount: 1,
      skippedIneligibleCount: 0,
      processed: [{ status: 'failed' }],
    });
    assert.equal(failed.tone, 'warning');
    assert.equal(failed.failedCount, 1);
    assert.match(failed.message, /Failed: 1/i);
  });
});
