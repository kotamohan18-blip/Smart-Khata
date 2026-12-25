import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isCreateActionRequested,
  parseDebtStatusParam,
  updateActionSearchParams,
  updateDebtStatusSearchParams,
} from '../src/utils/routeParams.js';

describe('Phase 2: Frontend routing query-parameter helpers', () => {
  it('detects action=new strictly and ignores missing or unrecognized values', () => {
    assert.equal(isCreateActionRequested(new URLSearchParams('action=new')), true);
    assert.equal(
      isCreateActionRequested(new URLSearchParams('status=disputed&action=new')),
      true
    );
    assert.equal(isCreateActionRequested(new URLSearchParams('')), false);
    assert.equal(isCreateActionRequested(new URLSearchParams('action=')), false);
    assert.equal(isCreateActionRequested(new URLSearchParams('action=edit')), false);
    assert.equal(isCreateActionRequested(new URLSearchParams('action=NEW')), false);
    assert.equal(isCreateActionRequested(null), false);
    assert.equal(isCreateActionRequested(undefined), false);
  });

  it('parses supported debt statuses and flags unrecognized values explicitly', () => {
    assert.deepEqual(parseDebtStatusParam(new URLSearchParams('')), {
      status: 'all',
      invalidStatus: null,
    });
    assert.deepEqual(parseDebtStatusParam(new URLSearchParams('status=')), {
      status: 'all',
      invalidStatus: null,
    });
    assert.deepEqual(parseDebtStatusParam(new URLSearchParams('status=%20%20')), {
      status: 'all',
      invalidStatus: null,
    });

    for (const valid of [
      'all',
      'pending_confirmation',
      'confirmed',
      'disputed',
      'settled',
      'cancelled',
    ]) {
      assert.deepEqual(
        parseDebtStatusParam(new URLSearchParams(`status=${valid}`)),
        { status: valid, invalidStatus: null }
      );
    }

    assert.deepEqual(
      parseDebtStatusParam(new URLSearchParams('status=unknown_state')),
      { status: 'invalid', invalidStatus: 'unknown_state' }
    );
    assert.deepEqual(
      parseDebtStatusParam(new URLSearchParams('status=DISPUTED')),
      { status: 'invalid', invalidStatus: 'DISPUTED' }
    );
    assert.deepEqual(parseDebtStatusParam(null), {
      status: 'all',
      invalidStatus: null,
    });
  });

  it('updates action=new without mutating input or dropping sibling params', () => {
    const initial = new URLSearchParams('status=disputed');
    const opened = updateActionSearchParams(initial, true);

    assert.equal(initial.toString(), 'status=disputed');
    assert.equal(opened.get('status'), 'disputed');
    assert.equal(opened.get('action'), 'new');

    const closed = updateActionSearchParams(opened, false);
    assert.equal(closed.toString(), 'status=disputed');
    assert.equal(closed.get('action'), null);
  });

  it('updates debt status filter cleanly and preserves action=new', () => {
    const initial = new URLSearchParams('action=new');
    const disputed = updateDebtStatusSearchParams(initial, 'disputed');

    assert.equal(initial.toString(), 'action=new');
    assert.equal(disputed.get('action'), 'new');
    assert.equal(disputed.get('status'), 'disputed');

    const pending = updateDebtStatusSearchParams(disputed, 'pending_confirmation');
    assert.equal(pending.get('action'), 'new');
    assert.equal(pending.get('status'), 'pending_confirmation');

    // Invalid status is ignored and never written into the URL
    const ignored = updateDebtStatusSearchParams(disputed, 'made_up_status');
    assert.equal(ignored.get('status'), 'disputed');

    // Resetting to 'all' removes status param while keeping action
    const cleared = updateDebtStatusSearchParams(pending, 'all');
    assert.equal(cleared.toString(), 'action=new');

    // Closing action afterwards yields clean empty params
    const clean = updateActionSearchParams(cleared, false);
    assert.equal(clean.toString(), '');
  });
});
