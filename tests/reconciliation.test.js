'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Engine = require('../daif-engine.js');

function createTestStore(storage) {
  return Engine.createStore({
    storage: storage || Engine.createMemoryStorage(),
    storageKey: 'daif_test_v1'
  });
}

test('Scenario 1 (bundle): operator completed syncs partner without reprovisioning and requires partner display confirmation before done', () => {
  const store = createTestStore();
  const order = store.createOrder({ scenarioKey: 'bundle', service: 'bundle' });

  const p1 = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'partner',
    status: 'pending'
  });
  assert.equal(p1.accepted, true);
  assert.equal(p1.order.phase, 'pending');

  const op1 = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'operator',
    status: 'completed'
  });
  assert.equal(op1.accepted, true);
  assert.equal(op1.order.phase, 'awaiting_partner_ack');
  assert.equal(op1.order.decision, 'SYNC_PARTNER_NO_REPROVISION');
  assert.equal(op1.order.confirmations.operatorCompleted, true);
  assert.equal(op1.order.confirmations.partnerDisplayUpdated, false);
  assert.ok(op1.order.reprovisionBlockedCount >= 1);
  assert.equal(op1.order.notificationCount, 0);

  const p2 = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'partner',
    status: 'display_updated'
  });
  assert.equal(p2.accepted, true);
  assert.equal(p2.order.phase, 'done');
  assert.equal(p2.order.decision, 'CLOSED_CONFIRMED');
  assert.equal(p2.order.confirmations.operatorCompleted, true);
  assert.equal(p2.order.confirmations.partnerDisplayUpdated, true);
  assert.equal(p2.order.notificationCount, 1);

  for (const entry of p2.order.history) {
    assert.deepEqual(Object.keys(entry).sort(), ['order_ref', 'service', 'source', 'status']);
  }
});

test('Scenario 2 (port): accepted is NOT completed; assigns MNP team and closes only after operator + partner confirmations', () => {
  const store = createTestStore();
  const order = store.createOrder({ scenarioKey: 'port', service: 'port' });

  store.ingestEvent({
    order_ref: order.order_ref,
    service: 'port',
    source: 'partner',
    status: 'pending'
  });

  const acceptedRes = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'port',
    source: 'operator',
    status: 'accepted'
  });
  assert.equal(acceptedRes.accepted, true);
  assert.equal(acceptedRes.order.phase, 'assigned');
  assert.equal(acceptedRes.order.confirmations.operatorCompleted, false);
  assert.equal(acceptedRes.order.activeOwner, Engine.OWNER_TEAMS.port);

  // Premature partner display confirmation must be rejected before operator completes
  const prematureRes = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'port',
    source: 'partner',
    status: 'display_updated'
  });
  assert.equal(prematureRes.accepted, false);
  assert.equal(prematureRes.code, 'ERR_PREMATURE_DISPLAY_CONFIRM');

  // Operator completes, then partner updates display
  const opDone = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'port',
    source: 'operator',
    status: 'completed'
  });
  assert.equal(opDone.accepted, true);
  assert.equal(opDone.order.phase, 'awaiting_partner_ack');

  const ptDone = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'port',
    source: 'partner',
    status: 'display_updated'
  });
  assert.equal(ptDone.accepted, true);
  assert.equal(ptDone.order.phase, 'done');
});

test('Scenario 3 (sim): unknown status triggers manual verification without duplicate provisioning', () => {
  const store = createTestStore();
  const order = store.createOrder({ scenarioKey: 'sim', service: 'esim' });

  store.ingestEvent({
    order_ref: order.order_ref,
    service: 'esim',
    source: 'partner',
    status: 'pending'
  });

  const unkRes = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'esim',
    source: 'operator',
    status: 'unknown'
  });
  assert.equal(unkRes.accepted, true);
  assert.equal(unkRes.order.phase, 'assigned');
  assert.equal(unkRes.order.decision, 'MANUAL_VERIFICATION_NO_RETRY');
  assert.equal(unkRes.order.activeOwner, Engine.OWNER_TEAMS.esim);
  assert.equal(unkRes.order.reprovisionBlockedCount, 1);

  store.ingestEvent({
    order_ref: order.order_ref,
    service: 'esim',
    source: 'operator',
    status: 'completed'
  });
  const finalRes = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'esim',
    source: 'partner',
    status: 'display_updated'
  });
  assert.equal(finalRes.order.phase, 'done');
});

test('Conflict rule: operator completed + partner cancelled MUST enter conflict_review and never auto-sync to done', () => {
  const store = createTestStore();
  const order = store.createOrder({ scenarioKey: 'conflict_cancel', service: 'bundle' });

  store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'partner',
    status: 'cancelled'
  });

  const conflictRes = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'operator',
    status: 'completed'
  });

  assert.equal(conflictRes.accepted, true);
  assert.equal(conflictRes.order.phase, 'conflict_review');
  assert.equal(conflictRes.order.decision, 'CONFLICT_MANUAL_REVIEW');
  assert.equal(conflictRes.order.confirmations.operatorCompleted, true);
  assert.equal(conflictRes.order.confirmations.partnerDisplayUpdated, false);
  assert.equal(conflictRes.order.escalation.escalated, true);
  assert.equal(conflictRes.order.notificationCount, 0);

  // Automatic display_updated cannot bypass manual conflict review
  const bypassAttempt = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'partner',
    status: 'display_updated'
  });
  assert.equal(bypassAttempt.accepted, false);
  assert.equal(bypassAttempt.code, 'ERR_CONFLICT_REVIEW_REQUIRED');

  // Manual override moves to awaiting_partner_ack, then partner display_updated closes
  const overrideRes = store.resolveConflictManual(order.order_ref, 'override_sync_partner');
  assert.equal(overrideRes.ok, true);
  assert.equal(overrideRes.order.phase, 'awaiting_partner_ack');

  const closed = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'partner',
    status: 'display_updated'
  });
  assert.equal(closed.accepted, true);
  assert.equal(closed.order.phase, 'done');
});

test('Conflict rule: reverse drift (operator failed + partner completed_display) enters conflict_review', () => {
  const store = createTestStore();
  const order = store.createOrder({ service: 'esim' });

  store.ingestEvent({
    order_ref: order.order_ref,
    service: 'esim',
    source: 'operator',
    status: 'failed'
  });

  const driftRes = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'esim',
    source: 'partner',
    status: 'completed_display'
  });

  assert.equal(driftRes.accepted, true);
  assert.equal(driftRes.order.phase, 'conflict_review');
  assert.equal(driftRes.order.decision, 'REVERSE_DRIFT_MANUAL_REVIEW');

  const resolved = store.resolveConflictManual(order.order_ref, 'confirm_cancellation');
  assert.equal(resolved.ok, true);
  assert.equal(resolved.order.phase, 'closed_failed');
});

test('Safety rule: timeout and failed states never trigger unsafe duplicate purchase/provisioning', () => {
  const store = createTestStore();
  const order = store.createOrder({ scenarioKey: 'conflict_timeout', service: 'esim' });

  store.ingestEvent({
    order_ref: order.order_ref,
    service: 'esim',
    source: 'partner',
    status: 'pending'
  });

  const timeoutRes = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'esim',
    source: 'operator',
    status: 'timeout'
  });

  assert.equal(timeoutRes.accepted, true);
  assert.equal(timeoutRes.order.phase, 'assigned');
  assert.equal(timeoutRes.order.decision, 'MANUAL_VERIFICATION_NO_RETRY');
  assert.equal(timeoutRes.order.reprovisionBlockedCount, 1);
});

test('Strict 4-field validation: unexpected/PII or non-contract fields, invalid refs, unknown refs, and service mismatches are rejected without persisting payload', () => {
  const mem = Engine.createMemoryStorage();
  const store = createTestStore(mem);
  const order = store.createOrder({ service: 'bundle' });

  // Unexpected field (PII)
  const piiRes = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'partner',
    status: 'pending',
    phone: '0501234567'
  });
  assert.equal(piiRes.accepted, false);
  assert.equal(piiRes.code, 'ERR_EXTRA_FIELD');
  assert.deepEqual(piiRes.extraKeys, ['phone']);

  // Any extra non-contract fields (even seq or event_id) must be rejected strictly
  const extraSeq = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'partner',
    status: 'pending',
    seq: 1
  });
  assert.equal(extraSeq.accepted, false);
  assert.equal(extraSeq.code, 'ERR_EXTRA_FIELD');

  const extraEvtId = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'partner',
    status: 'pending',
    event_id: 'evt-1'
  });
  assert.equal(extraEvtId.accepted, false);
  assert.equal(extraEvtId.code, 'ERR_EXTRA_FIELD');

  const savedRaw = mem.getItem('daif_test_v1');
  assert.equal(savedRaw.includes('0501234567'), false);
  assert.equal(savedRaw.includes('phone'), false);
  assert.equal(store.getOrder(order.order_ref).history.length, 0);

  // Missing required field
  const missingRes = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'partner'
  });
  assert.equal(missingRes.accepted, false);
  assert.equal(missingRes.code, 'ERR_MISSING_FIELD');

  // Invalid order_ref format
  const badRef = store.ingestEvent({
    order_ref: 'not-a-valid-ref!',
    service: 'bundle',
    source: 'partner',
    status: 'pending'
  });
  assert.equal(badRef.accepted, false);
  assert.equal(badRef.code, 'ERR_INVALID_ORDER_REF');

  // Valid format but unknown order_ref
  const unknownRef = store.ingestEvent({
    order_ref: '00000000-0000-4000-8000-000000000000',
    service: 'bundle',
    source: 'partner',
    status: 'pending'
  });
  assert.equal(unknownRef.accepted, false);
  assert.equal(unknownRef.code, 'ERR_UNKNOWN_ORDER_REF');

  // Service mismatch
  const svcMismatch = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'port',
    source: 'partner',
    status: 'pending'
  });
  assert.equal(svcMismatch.accepted, false);
  assert.equal(svcMismatch.code, 'ERR_SERVICE_MISMATCH');
});

test('Idempotency: duplicate events are ignored without duplicate notifications, execution, or wire entries', () => {
  const store = createTestStore();
  const order = store.createOrder({ service: 'bundle' });

  store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'partner',
    status: 'pending'
  });

  const op1 = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'operator',
    status: 'completed'
  });
  assert.equal(op1.accepted, true);

  // Duplicate operator completed event
  const dupOp = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'operator',
    status: 'completed'
  });
  assert.equal(dupOp.accepted, false);
  assert.equal(dupOp.duplicate, true);
  assert.equal(dupOp.code, 'DUPLICATE_EVENT');

  // Complete cleanly and ensure duplicate display_updated does not increment notifications
  store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'partner',
    status: 'display_updated'
  });
  const dupDisplay = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'bundle',
    source: 'partner',
    status: 'display_updated'
  });
  assert.equal(dupDisplay.accepted, false);
  assert.equal(dupDisplay.duplicate, true);

  const finalOrder = store.getOrder(order.order_ref);
  assert.equal(finalOrder.notificationCount, 1);
  assert.equal(finalOrder.history.length, 3);
});

test('Lifecycle & stale event rejection: regressions (accepted -> unknown, completed -> accepted, display_updated -> pending, post-done) are rejected', () => {
  const store = createTestStore();
  const order = store.createOrder({ service: 'port' });

  store.ingestEvent({
    order_ref: order.order_ref,
    service: 'port',
    source: 'partner',
    status: 'pending'
  });
  store.ingestEvent({
    order_ref: order.order_ref,
    service: 'port',
    source: 'operator',
    status: 'accepted'
  });

  // Operator rank regression: accepted (2) -> unknown (1)
  const regressedToUnknown = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'port',
    source: 'operator',
    status: 'unknown'
  });
  assert.equal(regressedToUnknown.accepted, false);
  assert.equal(regressedToUnknown.stale, true);
  assert.equal(regressedToUnknown.code, 'STALE_EVENT');

  // Advance operator to completed, then reject regression to accepted
  store.ingestEvent({
    order_ref: order.order_ref,
    service: 'port',
    source: 'operator',
    status: 'completed'
  });
  const regressedToAccepted = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'port',
    source: 'operator',
    status: 'accepted'
  });
  assert.equal(regressedToAccepted.accepted, false);
  assert.equal(regressedToAccepted.stale, true);
  assert.equal(regressedToAccepted.code, 'STALE_EVENT');

  // Complete partner display, then reject pending regression
  store.ingestEvent({
    order_ref: order.order_ref,
    service: 'port',
    source: 'partner',
    status: 'display_updated'
  });
  const afterDonePending = store.ingestEvent({
    order_ref: order.order_ref,
    service: 'port',
    source: 'partner',
    status: 'pending'
  });
  assert.equal(afterDonePending.accepted, false);
  assert.equal(afterDonePending.stale, true);
});

test('Escalation & ownership: team remains activeOwner until supervisor explicitly acknowledges escalation', () => {
  const store = createTestStore();
  const order = store.createOrder({ scenarioKey: 'port', service: 'port' });

  store.ingestEvent({
    order_ref: order.order_ref,
    service: 'port',
    source: 'partner',
    status: 'pending'
  });
  store.ingestEvent({
    order_ref: order.order_ref,
    service: 'port',
    source: 'operator',
    status: 'accepted'
  });

  const esc = store.escalateOrder(order.order_ref, 'تجاوز المهلة');
  assert.equal(esc.ok, true);
  assert.equal(esc.order.escalation.escalated, true);
  assert.equal(esc.order.escalation.acknowledgedBySupervisor, false);
  assert.equal(esc.order.activeOwner, Engine.OWNER_TEAMS.port);

  const ack = store.acknowledgeEscalation(order.order_ref, 'المشرف المناوب');
  assert.equal(ack.ok, true);
  assert.equal(ack.order.escalation.acknowledgedBySupervisor, true);
  assert.equal(ack.order.activeOwner, 'المشرف المناوب');
});

test('Persistence: reload restores full order state, corrupt JSON recovers cleanly, storage failure degrades gracefully, and reset clears', () => {
  const mem = Engine.createMemoryStorage();
  const store1 = createTestStore(mem);
  const order = store1.createOrder({ scenarioKey: 'sim', service: 'esim' });

  store1.ingestEvent({
    order_ref: order.order_ref,
    service: 'esim',
    source: 'partner',
    status: 'pending'
  });
  store1.ingestEvent({
    order_ref: order.order_ref,
    service: 'esim',
    source: 'operator',
    status: 'unknown'
  });
  store1.escalateOrder(order.order_ref, 'مهلة المتابعة');

  // Simulate page reload with a new store pointing at same storage
  const store2 = createTestStore(mem);
  const restored = store2.getActiveOrder();
  assert.ok(restored);
  assert.equal(restored.order_ref, order.order_ref);
  assert.equal(restored.phase, 'assigned');
  assert.equal(restored.escalation.escalated, true);
  assert.equal(restored.history.length, 2);

  // Reset clears persisted data
  store2.reset();
  assert.equal(mem.getItem('daif_test_v1'), null);
  assert.equal(store2.listOrders().length, 0);

  // Corrupt JSON recovery
  mem.setItem('daif_test_v1', '{broken-json');
  const store3 = createTestStore(mem);
  assert.equal(store3.getState().storageStatus, 'recovered_from_corrupt');
  assert.equal(store3.listOrders().length, 0);

  // Storage write failure (QuotaExceededError) degrades to memory without crashing
  const throwingStorage = {
    getItem: () => null,
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
    removeItem: () => {}
  };
  const store4 = createTestStore(throwingStorage);
  const o4 = store4.createOrder({ service: 'bundle' });
  assert.ok(o4.order_ref);
  assert.equal(store4.getState().storageStatus, 'fallback_memory');
});
