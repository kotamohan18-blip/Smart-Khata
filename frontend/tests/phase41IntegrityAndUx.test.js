import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatDate, getPaymentDisplayMeta } from '../src/utils/formatters.js';
import { resolveSafeRedirectPath } from '../src/utils/routeParams.js';
import {
  formatRecoveryOtpMessage,
  resolveDashboardRemindersEnabled,
} from '../src/utils/dashboardView.js';

describe('Phase 4.1: Financial display integrity & targeted UX helpers', () => {
  it('maps unreversed, partially reversed, and fully reversed payments consistently', () => {
    const clean = getPaymentDisplayMeta({
      amount: 250,
      totalReversed: 0,
      effectiveAmount: 250,
      isFullyReversed: false,
      status: 'completed',
    });
    assert.equal(clean.state, 'completed');
    assert.equal(clean.label, 'Completed');
    assert.equal(clean.className, 'pill-green');
    assert.equal(clean.primaryAmount, 250);
    assert.equal(clean.showReversedNote, false);

    const partial = getPaymentDisplayMeta({
      amount: 400.25,
      totalReversed: 100.1,
      effectiveAmount: 300.15,
      isFullyReversed: false,
      status: 'completed',
    });
    assert.equal(partial.state, 'partial_reversal');
    assert.equal(partial.label, 'Partial reversal');
    assert.equal(partial.className, 'pill-amber');
    assert.equal(partial.primaryAmount, 300.15);
    assert.equal(partial.reversedAmount, 100.1);
    assert.equal(partial.showReversedNote, true);

    const full = getPaymentDisplayMeta({
      amount: 500,
      totalReversed: 500,
      effectiveAmount: 0,
      isFullyReversed: true,
      status: 'completed',
    });
    assert.equal(full.state, 'reversed');
    assert.equal(full.label, 'Reversed');
    assert.equal(full.className, 'pill-red');
    assert.notEqual(full.className, 'pill-green');
    assert.equal(full.primaryAmount, 0);
    assert.equal(full.reversedAmount, 500);
    assert.equal(full.showReversedNote, true);

    const legacyRev = getPaymentDisplayMeta({
      amount: 120,
      status: 'reversed',
    });
    assert.equal(legacyRev.state, 'reversed');
    assert.equal(legacyRev.label, 'Reversed');
    assert.equal(legacyRev.primaryAmount, 0);
  });

  it('preserves safe internal post-login redirects with query strings and rejects unsafe targets', () => {
    assert.equal(
      resolveSafeRedirectPath({ pathname: '/debts', search: '?status=disputed' }),
      '/debts?status=disputed'
    );
    assert.equal(
      resolveSafeRedirectPath({ pathname: '/customers', search: '?action=new' }),
      '/customers?action=new'
    );
    assert.equal(resolveSafeRedirectPath('/payments?action=new'), '/payments?action=new');
    assert.equal(resolveSafeRedirectPath(null), '/dashboard');
    assert.equal(resolveSafeRedirectPath({ pathname: '', search: '' }), '/dashboard');

    for (const unsafe of [
      '//evil.example/phish',
      '/\\evil.example',
      'https://evil.example/dashboard',
      'http://localhost:9999/dashboard',
      'javascript:alert(1)',
      'debts?status=disputed',
      '/debts\r\nSet-Cookie: evil=1',
    ]) {
      assert.equal(
        resolveSafeRedirectPath(unsafe, '/dashboard'),
        '/dashboard',
        `Expected unsafe redirect to fall back: ${unsafe}`
      );
    }
  });

  it('shows recovery OTP terminal hint only when isDev is true and backend explicitly reports dev_console', () => {
    const base = {
      message: 'Verification OTP sent to your recovery email address.',
    };
    assert.equal(
      formatRecoveryOtpMessage(base, { isDev: false }),
      base.message
    );
    assert.equal(
      formatRecoveryOtpMessage(base, { isDev: true }),
      base.message
    );
    assert.equal(
      formatRecoveryOtpMessage(
        { ...base, deliveryProvider: 'gmail_smtp' },
        { isDev: true }
      ),
      base.message
    );
    assert.equal(
      formatRecoveryOtpMessage(
        { ...base, deliveryProvider: 'dev_console' },
        { isDev: false }
      ),
      base.message
    );
    assert.match(
      formatRecoveryOtpMessage(
        { ...base, deliveryProvider: 'dev_console' },
        { isDev: true }
      ),
      /backend terminal/i
    );
  });

  it('prefers authoritative dashboard remindersEnabled over stale AuthContext shop value', () => {
    assert.equal(
      resolveDashboardRemindersEnabled({
        dashboard: { remindersEnabled: false },
        shop: { remindersEnabled: true },
      }),
      false
    );
    assert.equal(
      resolveDashboardRemindersEnabled({
        dashboard: { remindersEnabled: true },
        shop: { remindersEnabled: false },
      }),
      true
    );
    assert.equal(
      resolveDashboardRemindersEnabled({
        dashboard: null,
        shop: { remindersEnabled: false },
      }),
      false
    );
    assert.equal(
      resolveDashboardRemindersEnabled({
        dashboard: null,
        shop: {},
      }),
      true
    );
  });

  it('formats customer createdAt timestamps in the configured shop timezone safely', () => {
    // 2026-11-30T18:30:00Z is 01 Dec 2026 in Asia/Kolkata and 30 Nov 2026 in UTC
    const createdAt = '2026-11-30T18:30:00.000Z';
    assert.match(formatDate(createdAt, 'Asia/Kolkata'), /01\s+Dec\s+2026/i);
    assert.match(formatDate(createdAt, 'UTC'), /30\s+Nov\s+2026/i);
    // Invalid or missing timezone falls back safely to Asia/Kolkata
    assert.match(formatDate(createdAt, 'Invalid/Zone'), /01\s+Dec\s+2026/i);
    assert.match(formatDate(createdAt, undefined), /01\s+Dec\s+2026/i);
  });
});
