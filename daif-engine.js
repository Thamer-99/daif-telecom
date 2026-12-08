(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.DaifEngine = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var SCHEMA_VERSION = 1;
  var DEFAULT_STORAGE_KEY = 'daif_state_v1';

  var ALLOWED_SERVICES = ['bundle', 'port', 'esim'];
  var ALLOWED_STATUSES = {
    operator: [
      'completed',
      'accepted',
      'in_progress',
      'unknown',
      'timeout',
      'conflict',
      'failed',
      'cancelled'
    ],
    partner: [
      'pending',
      'failed',
      'display_updated',
      'completed_display',
      'cancelled'
    ]
  };

  var REQUIRED_EVENT_KEYS = ['order_ref', 'service', 'source', 'status'];
  var ALLOWED_EVENT_KEYS = REQUIRED_EVENT_KEYS.slice();
  var OPERATOR_RANK = {
    unknown: 1,
    timeout: 1,
    accepted: 2,
    in_progress: 2,
    conflict: 2,
    completed: 3,
    failed: 3,
    cancelled: 3
  };

  var OWNER_TEAMS = {
    bundle: 'فريق الباقات',
    port: 'فريق النقل (MNP)',
    esim: 'فريق التفعيل (Provisioning)'
  };

  var SCENARIOS = {
    bundle: {
      key: 'bundle',
      service: 'bundle',
      partnerInit: 'pending',
      operatorStatus: 'completed',
      label: 'الباقة مفعّلة',
      done: 'تم تفعيل باقتك.'
    },
    port: {
      key: 'port',
      service: 'port',
      partnerInit: 'pending',
      operatorStatus: 'accepted',
      label: 'قُبل طلب النقل',
      done: 'اكتمل نقل رقمك.'
    },
    sim: {
      key: 'sim',
      service: 'esim',
      partnerInit: 'pending',
      operatorStatus: 'unknown',
      label: 'بانتظار تأكيد موظف المشغّل',
      done: 'اكتمل تفعيل شريحتك الإلكترونية.'
    },
    conflict_cancel: {
      key: 'conflict_cancel',
      service: 'bundle',
      partnerInit: 'cancelled',
      operatorStatus: 'completed',
      label: 'الباقة مفعّلة لدى المشغّل (ملغاة في المنصة)',
      done: 'تمت معالجة التعارض بعد المراجعة اليدوية.'
    },
    conflict_timeout: {
      key: 'conflict_timeout',
      service: 'esim',
      partnerInit: 'pending',
      operatorStatus: 'timeout',
      label: 'انتهت مهلة استجابة المشغّل',
      done: 'اكتمل تفعيل شريحتك الإلكترونية.'
    }
  };

  var DONE_MESSAGES_BY_SERVICE = {
    bundle: 'تم تفعيل باقتك.',
    port: 'اكتمل نقل رقمك.',
    esim: 'اكتمل تفعيل شريحتك الإلكترونية.'
  };

  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  var STRUCTURED_REF_RE = /^(SOB|TGO|DAIF)-\d{4}-\d{4,8}$/;

  function nowIso() {
    return new Date().toISOString();
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function generateOrderRef() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    var hex = function (len) {
      var out = '';
      for (var i = 0; i < len; i++) {
        out += Math.floor(Math.random() * 16).toString(16);
      }
      return out;
    };
    return (
      hex(8) +
      '-' +
      hex(4) +
      '-4' +
      hex(3) +
      '-' +
      (8 + Math.floor(Math.random() * 4)).toString(16) +
      hex(3) +
      '-' +
      hex(12)
    );
  }

  function validateOrderRef(ref) {
    if (typeof ref !== 'string') {
      return {
        ok: false,
        code: 'ERR_INVALID_ORDER_REF',
        reason: 'مرجع الطلب يجب أن يكون نصاً غير فارغ.'
      };
    }
    var trimmed = ref.trim();
    if (!trimmed || trimmed !== ref) {
      return {
        ok: false,
        code: 'ERR_INVALID_ORDER_REF',
        reason: 'صيغة مرجع الطلب غير صالحة أو تحتوي على مسافات زائدة.'
      };
    }
    if (!UUID_RE.test(trimmed) && !STRUCTURED_REF_RE.test(trimmed)) {
      return {
        ok: false,
        code: 'ERR_INVALID_ORDER_REF',
        reason: 'صيغة مرجع الطلب غير مطابقة (UUID أو SOB/TGO/DAIF-YYYY-NNNN).'
      };
    }
    return { ok: true, value: trimmed };
  }

  function isPlainObject(value) {
    return (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.prototype.toString.call(value) === '[object Object]'
    );
  }

  function validateEvent(event) {
    if (!isPlainObject(event)) {
      return {
        ok: false,
        code: 'ERR_INVALID_PAYLOAD',
        reason: 'حمولة الحدث يجب أن تكون كائناً JSON صالحاً.'
      };
    }

    var keys = Object.keys(event);
    var extraKeys = keys.filter(function (k) {
      return ALLOWED_EVENT_KEYS.indexOf(k) === -1;
    });
    if (extraKeys.length > 0) {
      return {
        ok: false,
        code: 'ERR_EXTRA_FIELD',
        extraKeys: extraKeys,
        reason: 'رُفض الحدث لوجود حقل خارج العقد. لم يتغير الطلب، ولم تُحفظ الحمولة المرفوضة في السجل.'
      };
    }

    var missingKeys = REQUIRED_EVENT_KEYS.filter(function (k) {
      return !Object.prototype.hasOwnProperty.call(event, k);
    });
    if (missingKeys.length > 0) {
      return {
        ok: false,
        code: 'ERR_MISSING_FIELD',
        missingKeys: missingKeys,
        reason: 'رُفض الحدث لنقص حقول مطلوبة: ' + missingKeys.join(', ')
      };
    }

    var refCheck = validateOrderRef(event.order_ref);
    if (!refCheck.ok) {
      return refCheck;
    }

    if (typeof event.service !== 'string' || ALLOWED_SERVICES.indexOf(event.service) === -1) {
      return {
        ok: false,
        code: 'ERR_INVALID_SERVICE',
        reason: 'نوع الخدمة غير مدعوم.'
      };
    }

    if (
      typeof event.source !== 'string' ||
      !Object.prototype.hasOwnProperty.call(ALLOWED_STATUSES, event.source)
    ) {
      return {
        ok: false,
        code: 'ERR_INVALID_SOURCE',
        reason: 'مصدر الحدث غير معروف.'
      };
    }

    if (
      typeof event.status !== 'string' ||
      ALLOWED_STATUSES[event.source].indexOf(event.status) === -1
    ) {
      return {
        ok: false,
        code: 'ERR_INVALID_STATUS',
        reason: 'حالة الحدث غير صالحة للمصدر المحدد.'
      };
    }

    var sanitized = {
      order_ref: event.order_ref,
      service: event.service,
      source: event.source,
      status: event.status
    };

    return { ok: true, event: sanitized };
  }

  function createEmptyOrder(opts) {
    var options = opts || {};
    var scenario = options.scenarioKey && SCENARIOS[options.scenarioKey]
      ? SCENARIOS[options.scenarioKey]
      : null;
    var service = options.service || (scenario ? scenario.service : 'bundle');
    if (ALLOWED_SERVICES.indexOf(service) === -1) {
      throw new Error('Unsupported service: ' + service);
    }

    var ref = options.order_ref || generateOrderRef();
    var refCheck = validateOrderRef(ref);
    if (!refCheck.ok) {
      throw new Error(refCheck.reason);
    }

    var ownerTeam = OWNER_TEAMS[service];
    var ts = nowIso();

    return {
      order_ref: ref,
      service: service,
      scenarioKey: scenario ? scenario.key : null,
      phase: 'pending',
      decision: 'INITIALIZED',
      operatorStatus: null,
      partnerStatus: null,
      history: [],
      trace: [],
      rejectedCount: 0,
      lastRejection: null,
      ownerTeam: ownerTeam,
      activeOwner: ownerTeam,
      escalation: {
        escalated: false,
        level: 0,
        escalatedTo: null,
        escalatedAt: null,
        reason: null,
        acknowledgedBySupervisor: false,
        acknowledgedAt: null
      },
      confirmations: {
        operatorCompleted: false,
        operatorConfirmedAt: null,
        partnerDisplayUpdated: false,
        partnerConfirmedAt: null
      },
      notificationCount: 0,
      reprovisionBlockedCount: 0,
      customerMessage: 'طلبك قيد التنفيذ.',
      createdAt: ts,
      updatedAt: ts
    };
  }

  function appendTrace(order, message) {
    order.trace.push(message);
  }

  function isPartnerDisplayConfirmedStatus(status) {
    return status === 'display_updated' || status === 'completed_display';
  }

  function isOperatorFailureStatus(status) {
    return status === 'failed' || status === 'cancelled';
  }

  function flagConflictEscalation(order, reason) {
    if (!order.escalation.escalated) {
      order.escalation.escalated = true;
      order.escalation.level = 1;
      order.escalation.escalatedTo = 'المشرف المناوب';
      order.escalation.escalatedAt = nowIso();
      order.escalation.reason = reason;
      order.escalation.acknowledgedBySupervisor = false;
      order.escalation.acknowledgedAt = null;
    }
  }

  function reconcileOrder(order, event) {
    var op = order.operatorStatus;
    var pt = order.partnerStatus;
    var ts = nowIso();

    // 1. Initial partner-only event
    if (op === null) {
      if (pt === 'pending') {
        order.phase = 'pending';
        order.decision = 'PARTNER_PENDING_AWAITING_OPERATOR';
        order.customerMessage = 'طلبك قيد التنفيذ.';
        appendTrace(order, 'انتهت مهلة التأكيد في المنصة. لم يُرسل طلب شراء جديد.');
      } else if (pt === 'cancelled') {
        order.phase = 'pending';
        order.decision = 'PARTNER_CANCELLED_AWAITING_OPERATOR';
        order.customerMessage = 'طلبك قيد المراجعة بين المنصة والمشغّل.';
        appendTrace(order, 'الطلب مسجّل كملغى في منصة البيع؛ جارٍ التحقق من حالة التنفيذ لدى المشغّل دون إعادة إنشاء الطلب.');
      } else if (pt === 'failed') {
        order.phase = 'pending';
        order.decision = 'PARTNER_FAILED_AWAITING_OPERATOR';
        order.customerMessage = 'طلبك قيد التنفيذ.';
        appendTrace(order, 'أبلغت المنصة عن تعثّر الطلب. جارٍ فحص حالة المشغّل دون إعادة التنفيذ.');
      }
      order.updatedAt = ts;
      return order;
    }

    // 2. Conflicting terminal states: Operator completed + Partner cancelled -> manual review ONLY
    if (op === 'completed' && pt === 'cancelled') {
      order.confirmations.operatorCompleted = true;
      if (!order.confirmations.operatorConfirmedAt) {
        order.confirmations.operatorConfirmedAt = ts;
      }
      order.phase = 'conflict_review';
      order.decision = 'CONFLICT_MANUAL_REVIEW';
      order.reprovisionBlockedCount += 1;
      order.customerMessage = 'تم رصد تعارض في حالة الطلب؛ تجري مراجعته من الفريق المختص قبل إشعارك.';
      flagConflictEscalation(order, 'تعارض: الطلب مكتمل لدى المشغّل وملغى في منصة البيع');
      appendTrace(
        order,
        'تعارض حرج: المشغّل أكّد الإتمام بينما المنصة سجّلت الإلغاء. أُحيل الطلب للمراجعة اليدوية ولن يُغلق أو يُزامن تلقائياً.'
      );
      order.updatedAt = ts;
      return order;
    }

    // 3. Reverse drift conflict: Operator failed/cancelled + Partner claims display_updated/completed_display
    if (isOperatorFailureStatus(op) && isPartnerDisplayConfirmedStatus(pt)) {
      order.phase = 'conflict_review';
      order.decision = 'REVERSE_DRIFT_MANUAL_REVIEW';
      order.reprovisionBlockedCount += 1;
      order.customerMessage = 'تم رصد تعارض في حالة الطلب؛ تجري مراجعته من الفريق المختص.';
      flagConflictEscalation(order, 'تعارض عكسي: المنصة تعرض الإكمال بينما المشغّل سجّل فشلاً أو إلغاءً');
      appendTrace(
        order,
        'تعارض عكسي: شاشة المنصة تشير للاكتمال بينما حالة المشغّل (' + op + '). أُحيل للمراجعة اليدوية الفورية.'
      );
      order.updatedAt = ts;
      return order;
    }

    // 4. Operator completed + Partner display confirmed -> Full 2-step completion
    if (op === 'completed' && isPartnerDisplayConfirmedStatus(pt)) {
      order.confirmations.operatorCompleted = true;
      if (!order.confirmations.operatorConfirmedAt) {
        order.confirmations.operatorConfirmedAt = ts;
      }
      order.confirmations.partnerDisplayUpdated = true;
      if (!order.confirmations.partnerConfirmedAt) {
        order.confirmations.partnerConfirmedAt = ts;
      }
      order.phase = 'done';
      order.decision = 'CLOSED_CONFIRMED';
      if (order.notificationCount === 0) {
        order.notificationCount = 1;
      }
      var scenarioDone = order.scenarioKey && SCENARIOS[order.scenarioKey]
        ? SCENARIOS[order.scenarioKey].done
        : null;
      order.customerMessage = scenarioDone || DONE_MESSAGES_BY_SERVICE[order.service] || 'اكتمل طلبك.';
      appendTrace(order, 'تم تأكيد تحديث شاشة المنصة واكتمل إغلاق الطلب للعميل دون إشعارات مكررة.');
      order.updatedAt = ts;
      return order;
    }

    // 5. Operator completed + Partner still pending/failed -> Await partner display confirmation
    if (op === 'completed' && (pt === 'pending' || pt === 'failed' || pt === null)) {
      order.confirmations.operatorCompleted = true;
      if (!order.confirmations.operatorConfirmedAt) {
        order.confirmations.operatorConfirmedAt = ts;
      }
      order.phase = 'awaiting_partner_ack';
      order.decision = 'SYNC_PARTNER_NO_REPROVISION';
      order.reprovisionBlockedCount += 1;
      order.customerMessage = 'تم تأكيد تنفيذ طلبك لدى المشغّل. جارٍ تحديث شاشة المنصة الآن.';
      appendTrace(
        order,
        'أكّد المشغّل الإتمام لنفس المرجع؛ لا حاجة لإعادة التفعيل. بانتظار تأكيد تحديث واجهة المنصة لإغلاق الطلب.'
      );
      order.updatedAt = ts;
      return order;
    }

    // 6. Operator accepted or in_progress -> NOT completed, assign to owner team
    if (op === 'accepted' || op === 'in_progress') {
      order.phase = 'assigned';
      order.decision = 'AWAIT_COMPLETION_ASSIGNED';
      order.activeOwner = order.escalation.acknowledgedBySupervisor ? 'المشرف المناوب' : order.ownerTeam;
      order.customerMessage = 'نتابع طلبك مع المشغّل. سنحدّثك هنا عند وصول التأكيد.';
      appendTrace(
        order,
        op === 'accepted'
          ? 'القبول يؤكد استلام الطلب فقط وليس إتمامه. أُسندت المتابعة إلى ' + order.ownerTeam + '.'
          : 'الطلب قيد التنفيذ لدى المشغّل. أُسندت المتابعة إلى ' + order.ownerTeam + '.'
      );
      order.updatedAt = ts;
      return order;
    }

    // 7. Operator unknown or timeout -> Manual verification, never duplicate purchase/provisioning
    if (op === 'unknown' || op === 'timeout') {
      order.phase = 'assigned';
      order.decision = 'MANUAL_VERIFICATION_NO_RETRY';
      order.reprovisionBlockedCount += 1;
      order.activeOwner = order.escalation.acknowledgedBySupervisor ? 'المشرف المناوب' : order.ownerTeam;
      order.customerMessage = 'نتابع طلبك مع المشغّل للتحقق من الحالة دون إعادة إنشاء الطلب.';
      appendTrace(
        order,
        op === 'timeout'
          ? 'انتهت مهلة استجابة المشغّل. مُنعت إعادة الشراء التلقائية وأُحيل المرجع إلى ' + order.ownerTeam + ' للتحقق اليدوي.'
          : 'الاستعلام الآلي غير متاح. مُنعت إعادة التنفيذ وأُرسل المرجع إلى ' + order.ownerTeam + ' للتأكيد اليدوي.'
      );
      order.updatedAt = ts;
      return order;
    }

    // 8. Operator conflict -> Direct provisioning escalation
    if (op === 'conflict') {
      order.ownerTeam = OWNER_TEAMS.esim;
      order.activeOwner = order.escalation.acknowledgedBySupervisor ? 'المشرف المناوب' : order.ownerTeam;
      order.phase = 'assigned';
      order.decision = 'ESCALATE_PROVISIONING_CONFLICT';
      order.reprovisionBlockedCount += 1;
      order.customerMessage = 'نتابع معالجة تعارض تقني في طلبك مع فريق التفعيل المختص.';
      appendTrace(order, 'رُصد تعارض تقني لدى المشغّل. مُنعت إعادة الإرسال وأُسند الطلب إلى ' + order.ownerTeam + '.');
      order.updatedAt = ts;
      return order;
    }

    // 9. Operator failed/cancelled + Partner failed/cancelled -> Aligned closed_failed
    if (isOperatorFailureStatus(op) && isOperatorFailureStatus(pt)) {
      order.phase = 'closed_failed';
      order.decision = 'CLOSED_ALIGNED_FAILURE';
      order.customerMessage = 'تعذّر إتمام الطلب في النظامين وتم إغلاق المرجع بشكل متطابق.';
      appendTrace(order, 'تطابقت حالة الفشل/الإلغاء بين المشغّل والمنصة (' + op + '). أُغلق المرجع بأمان.');
      order.updatedAt = ts;
      return order;
    }

    // 10. Operator failed/cancelled + Partner pending -> Safe failure propagation without duplicate purchase
    if (isOperatorFailureStatus(op)) {
      order.phase = 'assigned';
      order.decision = 'OPERATOR_FAILED_NOTIFY_PARTNER';
      order.reprovisionBlockedCount += 1;
      order.activeOwner = order.escalation.acknowledgedBySupervisor ? 'المشرف المناوب' : order.ownerTeam;
      order.customerMessage = 'تعذّر إتمام الطلب لدى المشغّل؛ يتابع الفريق المختص إشعار المنصة دون إعادة خصم.';
      appendTrace(
        order,
        'أفاد المشغّل بحالة (' + op + '). مُنعت إعادة الشراء التلقائية وأُسند الإجراء إلى ' + order.ownerTeam + '.'
      );
      order.updatedAt = ts;
      return order;
    }

    order.updatedAt = ts;
    return order;
  }

  function recordSafeRejection(state, order, code, reason) {
    var ts = nowIso();
    state.totalRejectedCount += 1;
    if (order) {
      order.rejectedCount += 1;
      order.lastRejection = { code: code, reason: reason, at: ts };
      order.updatedAt = ts;
    }
  }

  function createMemoryStorage() {
    var map = Object.create(null);
    return {
      getItem: function (key) {
        return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
      },
      setItem: function (key, value) {
        map[key] = String(value);
      },
      removeItem: function (key) {
        delete map[key];
      }
    };
  }

  function resolveStorage(provided) {
    if (provided !== undefined) {
      return provided;
    }
    try {
      if (typeof localStorage !== 'undefined' && localStorage) {
        return localStorage;
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  function makeInitialState() {
    return {
      schemaVersion: SCHEMA_VERSION,
      activeOrderRef: null,
      orders: {},
      orderOrder: [],
      totalRejectedCount: 0
    };
  }

  function isValidPersistedState(raw) {
    return (
      isPlainObject(raw) &&
      raw.schemaVersion === SCHEMA_VERSION &&
      isPlainObject(raw.orders) &&
      Array.isArray(raw.orderOrder)
    );
  }

  function createStore(options) {
    var opts = options || {};
    var storageKey = opts.storageKey || DEFAULT_STORAGE_KEY;
    var storage = resolveStorage(opts.storage);
    var storageStatus = storage ? 'ok' : 'fallback_memory';
    var state = makeInitialState();
    var listeners = [];

    function load() {
      if (!storage || typeof storage.getItem !== 'function') {
        storageStatus = 'fallback_memory';
        state = makeInitialState();
        return;
      }
      try {
        var rawText = storage.getItem(storageKey);
        if (!rawText) {
          state = makeInitialState();
          storageStatus = 'ok';
          return;
        }
        var parsed = JSON.parse(rawText);
        if (!isValidPersistedState(parsed)) {
          state = makeInitialState();
          storageStatus = 'recovered_from_corrupt';
          return;
        }
        state = parsed;
        if (typeof state.totalRejectedCount !== 'number') {
          state.totalRejectedCount = 0;
        }
        storageStatus = 'ok';
      } catch (_) {
        state = makeInitialState();
        storageStatus = 'recovered_from_corrupt';
      }
    }

    function save() {
      if (!storage || typeof storage.setItem !== 'function') {
        storageStatus = 'fallback_memory';
        return false;
      }
      try {
        storage.setItem(storageKey, JSON.stringify(state));
        if (storageStatus === 'fallback_memory') {
          storageStatus = 'ok';
        }
        return true;
      } catch (_) {
        storageStatus = 'fallback_memory';
        return false;
      }
    }

    function emit() {
      var snapshot = getState();
      listeners.forEach(function (fn) {
        try {
          fn(snapshot);
        } catch (_) {
          // Listener isolation
        }
      });
    }

    function getOrderRaw(ref) {
      if (typeof ref !== 'string') return null;
      return Object.prototype.hasOwnProperty.call(state.orders, ref) ? state.orders[ref] : null;
    }

    function getOrder(ref) {
      var raw = getOrderRaw(ref);
      return raw ? clone(raw) : null;
    }

    function listOrders() {
      return state.orderOrder
        .map(function (ref) {
          return getOrderRaw(ref);
        })
        .filter(Boolean)
        .map(clone);
    }

    function getActiveOrder() {
      if (!state.activeOrderRef) return null;
      return getOrder(state.activeOrderRef);
    }

    function setActiveOrder(ref) {
      var raw = getOrderRaw(ref);
      if (!raw) {
        return { ok: false, code: 'ERR_UNKNOWN_ORDER_REF', reason: 'لم يُعثر على مرجع الطلب في السجل.' };
      }
      state.activeOrderRef = ref;
      save();
      emit();
      return { ok: true, order: clone(raw) };
    }

    function createOrder(orderOpts) {
      var order = createEmptyOrder(orderOpts);
      state.orders[order.order_ref] = order;
      state.orderOrder.unshift(order.order_ref);
      state.activeOrderRef = order.order_ref;
      save();
      emit();
      return clone(order);
    }

    function ingestEvent(rawEvent) {
      var check = validateEvent(rawEvent);
      if (!check.ok) {
        var maybeRef = isPlainObject(rawEvent) && typeof rawEvent.order_ref === 'string'
          ? getOrderRaw(rawEvent.order_ref)
          : null;
        recordSafeRejection(state, maybeRef, check.code, check.reason);
        save();
        emit();
        return {
          accepted: false,
          duplicate: false,
          stale: false,
          code: check.code,
          reason: check.reason,
          extraKeys: check.extraKeys || undefined
        };
      }

      var event = check.event;
      var order = getOrderRaw(event.order_ref);
      if (!order) {
        recordSafeRejection(state, null, 'ERR_UNKNOWN_ORDER_REF', 'مرجع الطلب غير مسجّل في النظام.');
        save();
        emit();
        return {
          accepted: false,
          duplicate: false,
          stale: false,
          code: 'ERR_UNKNOWN_ORDER_REF',
          reason: 'مرجع الطلب غير مسجّل في النظام.'
        };
      }

      if (event.service !== order.service) {
        var mismatchReason = 'نوع الخدمة في الحدث لا يطابق الخدمة المسجلة للطلب.';
        recordSafeRejection(state, order, 'ERR_SERVICE_MISMATCH', mismatchReason);
        save();
        emit();
        return {
          accepted: false,
          duplicate: false,
          stale: false,
          code: 'ERR_SERVICE_MISMATCH',
          reason: mismatchReason
        };
      }

      var currentSourceStatus = event.source === 'operator' ? order.operatorStatus : order.partnerStatus;

      // 1. Semantic duplicate check (same source + same current status)
      if (currentSourceStatus === event.status) {
        var semDupReason = 'سبق تسجيل هذه الحالة لنفس المصدر والطلب. لم يتكرر التنفيذ أو الإشعار.';
        recordSafeRejection(state, order, 'DUPLICATE_EVENT', semDupReason);
        save();
        emit();
        return {
          accepted: false,
          duplicate: true,
          stale: false,
          code: 'DUPLICATE_EVENT',
          reason: semDupReason,
          order: clone(order)
        };
      }

      // 2. Lifecycle transition & stale regression guards
      if (order.phase === 'done' || order.phase === 'closed_failed') {
        var isNonTerminal =
          event.status === 'pending' ||
          event.status === 'accepted' ||
          event.status === 'in_progress' ||
          event.status === 'unknown' ||
          event.status === 'timeout';
        var lockCode = isNonTerminal ? 'STALE_EVENT' : 'ERR_TERMINAL_STATE_LOCKED';
        var lockReason = isNonTerminal
          ? 'رُفض حدث قديم غير نهائي بعد إغلاق الطلب.'
          : 'لا يمكن تغيير حالة طلب مغلق نهائياً.';
        recordSafeRejection(state, order, lockCode, lockReason);
        save();
        emit();
        return {
          accepted: false,
          duplicate: false,
          stale: true,
          code: lockCode,
          reason: lockReason,
          order: clone(order)
        };
      }

      if (event.source === 'operator' && order.confirmations.operatorCompleted) {
        var isOpRegression =
          event.status === 'accepted' ||
          event.status === 'in_progress' ||
          event.status === 'unknown' ||
          event.status === 'timeout';
        var opLockCode = isOpRegression ? 'STALE_EVENT' : 'ERR_TERMINAL_STATE_LOCKED';
        var opLockReason = isOpRegression
          ? 'رُفض حدث قديم من المشغّل بعد تأكيد الإتمام مسبقاً.'
          : 'تم تأكيد الإتمام لدى المشغّل مسبقاً ولا يمكن استبداله بحالة مناقضة دون مراجعة.';
        recordSafeRejection(state, order, opLockCode, opLockReason);
        save();
        emit();
        return {
          accepted: false,
          duplicate: false,
          stale: true,
          code: opLockCode,
          reason: opLockReason,
          order: clone(order)
        };
      }

      if (
        event.source === 'operator' &&
        order.operatorStatus &&
        OPERATOR_RANK[event.status] < OPERATOR_RANK[order.operatorStatus]
      ) {
        var opRankReason = 'رُفض حدث متأخر من المشغّل يحاول إرجاع الطلب إلى حالة أقدم.';
        recordSafeRejection(state, order, 'STALE_EVENT', opRankReason);
        save();
        emit();
        return {
          accepted: false,
          duplicate: false,
          stale: true,
          code: 'STALE_EVENT',
          reason: opRankReason,
          order: clone(order)
        };
      }

      if (
        event.source === 'partner' &&
        event.status === 'pending' &&
        (order.partnerStatus === 'display_updated' ||
          order.partnerStatus === 'completed_display' ||
          order.partnerStatus === 'cancelled' ||
          order.partnerStatus === 'failed')
      ) {
        var ptRegReason = 'رُفض حدث انتظار قديم من المنصة بعد انتقالها لحالة أحدث.';
        recordSafeRejection(state, order, 'STALE_EVENT', ptRegReason);
        save();
        emit();
        return {
          accepted: false,
          duplicate: false,
          stale: true,
          code: 'STALE_EVENT',
          reason: ptRegReason,
          order: clone(order)
        };
      }

      // 3. Conflict review lock: prevent bypassing manual review with automatic sync
      if (order.phase === 'conflict_review') {
        var conflictLockReason =
          'الطلب في حالة مراجعة تعارض يدوية؛ لا يمكن تمرير أحداث مزامنة تلقائية قبل حسم المراجعة.';
        recordSafeRejection(state, order, 'ERR_CONFLICT_REVIEW_REQUIRED', conflictLockReason);
        save();
        emit();
        return {
          accepted: false,
          duplicate: false,
          stale: false,
          code: 'ERR_CONFLICT_REVIEW_REQUIRED',
          reason: conflictLockReason,
          order: clone(order)
        };
      }

      // 4. Premature partner display confirmation guard
      if (
        event.source === 'partner' &&
        isPartnerDisplayConfirmedStatus(event.status) &&
        !order.confirmations.operatorCompleted &&
        !isOperatorFailureStatus(order.operatorStatus)
      ) {
        var prematureReason =
          'لا يمكن تأكيد اكتمال عرض المنصة قبل تأكيد المشغّل لإتمام التنفيذ.';
        recordSafeRejection(state, order, 'ERR_PREMATURE_DISPLAY_CONFIRM', prematureReason);
        save();
        emit();
        return {
          accepted: false,
          duplicate: false,
          stale: false,
          code: 'ERR_PREMATURE_DISPLAY_CONFIRM',
          reason: prematureReason,
          order: clone(order)
        };
      }

      // 5. Accept & Apply
      order.history.push(clone(event));

      if (event.source === 'operator') {
        order.operatorStatus = event.status;
      } else {
        order.partnerStatus = event.status;
      }

      reconcileOrder(order, event);
      save();
      emit();

      return {
        accepted: true,
        duplicate: false,
        stale: false,
        code: 'ACCEPTED',
        decision: order.decision,
        order: clone(order)
      };
    }

    function escalateOrder(orderRef, reason) {
      var order = getOrderRaw(orderRef);
      if (!order) {
        return { ok: false, code: 'ERR_UNKNOWN_ORDER_REF', reason: 'لم يُعثر على الطلب.' };
      }
      if (order.phase === 'done' || order.phase === 'closed_failed') {
        return { ok: false, code: 'ERR_TERMINAL_STATE_LOCKED', reason: 'لا يمكن تصعيد طلب مغلق.' };
      }

      order.escalation.escalated = true;
      order.escalation.level += 1;
      order.escalation.escalatedTo = 'المشرف المناوب';
      order.escalation.escalatedAt = nowIso();
      order.escalation.reason = reason || 'تجاوزت الحالة المهلة المحددة';
      order.escalation.acknowledgedBySupervisor = false;
      order.escalation.acknowledgedAt = null;
      // Preserve current team ownership until supervisor explicitly acknowledges
      order.activeOwner = order.ownerTeam;
      order.updatedAt = nowIso();
      appendTrace(
        order,
        'تجاوزت الحالة المهلة وصُعّدت للمشرف المناوب (المستوى ' +
          order.escalation.level +
          '). يظل ' +
          order.ownerTeam +
          ' مسؤولاً عنها حتى تأكيد الاستلام.'
      );
      save();
      emit();
      return { ok: true, order: clone(order) };
    }

    function acknowledgeEscalation(orderRef, supervisorName) {
      var order = getOrderRaw(orderRef);
      if (!order) {
        return { ok: false, code: 'ERR_UNKNOWN_ORDER_REF', reason: 'لم يُعثر على الطلب.' };
      }
      if (!order.escalation.escalated) {
        return { ok: false, code: 'ERR_NOT_ESCALATED', reason: 'الطلب غير مصعّد حالياً.' };
      }
      if (order.escalation.acknowledgedBySupervisor) {
        return { ok: false, code: 'ERR_ALREADY_ACKNOWLEDGED', reason: 'سبق تأكيد استلام المشرف.' };
      }

      var supervisor = supervisorName || order.escalation.escalatedTo || 'المشرف المناوب';
      order.escalation.acknowledgedBySupervisor = true;
      order.escalation.acknowledgedAt = nowIso();
      order.activeOwner = supervisor;
      order.updatedAt = nowIso();
      appendTrace(order, 'أكّد ' + supervisor + ' استلام التصعيد وانتقلت المسؤولية النشطة إليه.');
      save();
      emit();
      return { ok: true, order: clone(order) };
    }

    function resolveConflictManual(orderRef, action) {
      var order = getOrderRaw(orderRef);
      if (!order) {
        return { ok: false, code: 'ERR_UNKNOWN_ORDER_REF', reason: 'لم يُعثر على الطلب.' };
      }
      if (order.phase !== 'conflict_review') {
        return { ok: false, code: 'ERR_NOT_IN_CONFLICT', reason: 'الطلب ليس في حالة مراجعة تعارض.' };
      }

      if (action === 'confirm_cancellation') {
        order.phase = 'closed_failed';
        order.decision = 'MANUAL_CONFIRMED_CANCELLATION';
        order.customerMessage = 'تم تأكيد إلغاء الطلب بعد المراجعة اليدوية وإغلاق المرجع.';
        appendTrace(order, 'أكّد الفريق المختص اعتماد الإلغاء بعد المراجعة اليدوية وأُغلق المرجع بأمان.');
      } else if (action === 'override_sync_partner') {
        if (!order.confirmations.operatorCompleted) {
          return {
            ok: false,
            code: 'ERR_OPERATOR_NOT_COMPLETED',
            reason: 'لا يمكن طلب مزامنة الإكمال قبل تأكيد إتمام المشغّل.'
          };
        }
        order.phase = 'awaiting_partner_ack';
        order.decision = 'MANUAL_OVERRIDE_AWAIT_PARTNER_ACK';
        order.customerMessage = 'تمت المراجعة اليدوية وجارٍ تحديث شاشة المنصة بتأكيد التفعيل.';
        appendTrace(order, 'قرّر الفريق المختص مزامنة التنفيذ مع المنصة؛ بانتظار تأكيد تحديث واجهة المنصة.');
      } else {
        return { ok: false, code: 'ERR_INVALID_ACTION', reason: 'إجراء المراجعة اليدوية غير صالح.' };
      }

      order.updatedAt = nowIso();
      save();
      emit();
      return { ok: true, order: clone(order) };
    }

    function reset() {
      state = makeInitialState();
      if (storage && typeof storage.removeItem === 'function') {
        try {
          storage.removeItem(storageKey);
          storageStatus = 'ok';
        } catch (_) {
          storageStatus = 'fallback_memory';
        }
      }
      emit();
      return getState();
    }

    function getState() {
      return {
        schemaVersion: state.schemaVersion,
        storageKey: storageKey,
        storageStatus: storageStatus,
        activeOrderRef: state.activeOrderRef,
        orderOrder: state.orderOrder.slice(),
        orders: clone(state.orders),
        totalRejectedCount: state.totalRejectedCount
      };
    }

    function subscribe(fn) {
      if (typeof fn !== 'function') return function () {};
      listeners.push(fn);
      return function () {
        listeners = listeners.filter(function (item) {
          return item !== fn;
        });
      };
    }

    load();

    return {
      createOrder: createOrder,
      getOrder: getOrder,
      listOrders: listOrders,
      getActiveOrder: getActiveOrder,
      setActiveOrder: setActiveOrder,
      ingestEvent: ingestEvent,
      escalateOrder: escalateOrder,
      acknowledgeEscalation: acknowledgeEscalation,
      resolveConflictManual: resolveConflictManual,
      reset: reset,
      getState: getState,
      subscribe: subscribe
    };
  }

  return {
    SCHEMA_VERSION: SCHEMA_VERSION,
    DEFAULT_STORAGE_KEY: DEFAULT_STORAGE_KEY,
    ALLOWED_SERVICES: ALLOWED_SERVICES,
    ALLOWED_STATUSES: ALLOWED_STATUSES,
    REQUIRED_EVENT_KEYS: REQUIRED_EVENT_KEYS,
    OPERATOR_RANK: OPERATOR_RANK,
    OWNER_TEAMS: OWNER_TEAMS,
    SCENARIOS: SCENARIOS,
    validateOrderRef: validateOrderRef,
    validateEvent: validateEvent,
    createEmptyOrder: createEmptyOrder,
    reconcileOrder: reconcileOrder,
    createMemoryStorage: createMemoryStorage,
    createStore: createStore
  };
});
