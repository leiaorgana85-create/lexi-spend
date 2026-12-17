(() => {
  'use strict';

  const BACKEND_URL = 'https://script.google.com/macros/s/AKfycbz2ro39nGN5hw3jqSSvXtJb_eCmDiiGzB8SPZBMPvwU5Ve4gUdnCbTURsEls3YGtOvC/exec';
  const BRIDGE_URL = `${BACKEND_URL}?lexiSpendV2=2`;
  const AUTH_KEY = 'lexiSpendPrivateApiCodeV1';
  const AUTH_DB = 'lexi-spend-auth-v1';
  const AUTH_STORE = 'kv';
  const AUTH_DB_KEY = 'apiCode';
  const REQUEST_TIMEOUT_MS = 120000;
  const READY_TIMEOUT_MS = 20000;
  const AUTH_STORAGE_TIMEOUT_MS = 5000;
  let frame = null;
  let target = null;
  let targetOrigin = '';
  let readyPromise = null;
  let readyResolve = null;
  let readyCancel = null;
  let nextId = 1;
  const pending = new Map();
  const calendarRefreshes = new Map();
  const rateRequests = new Map();
  const FX_KEY = 'lexiSpendV2FxRatesV1';
  const FX_REFRESH_KEY = 'lexiSpendV2FxRefreshV1';
  const FX_REFRESH_MS = 6 * 60 * 60 * 1000;
  let rates = {};
  let rateRefreshAttempts = {};
  try { rates = JSON.parse(localStorage.getItem(FX_KEY) || '{}') || {}; } catch (_) {}
  try { rateRefreshAttempts = JSON.parse(localStorage.getItem(FX_REFRESH_KEY) || '{}') || {}; } catch (_) {}

  function allowedOrigin(origin) {
    try {
      const url = new URL(origin);
      return url.protocol === 'https:' && (
        url.hostname === 'script.google.com' ||
        url.hostname === 'script.googleusercontent.com' ||
        url.hostname.endsWith('.googleusercontent.com')
      );
    } catch (_) {
      return false;
    }
  }

  function openAuthDb() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('IndexedDB unavailable.'));
        return;
      }
      const request = indexedDB.open(AUTH_DB, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(AUTH_STORE)) {
          db.createObjectStore(AUTH_STORE);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Could not open authorization storage.'));
    });
  }

  async function readIndexedAuthUnbounded() {
    try {
      const db = await openAuthDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(AUTH_STORE, 'readonly');
        const request = tx.objectStore(AUTH_STORE).get(AUTH_DB_KEY);
        request.onsuccess = () => resolve(String(request.result || '').trim());
        request.onerror = () => reject(request.error || new Error('Could not read authorization storage.'));
        tx.oncomplete = () => db.close();
        tx.onerror = () => db.close();
        tx.onabort = () => db.close();
      });
    } catch (_) {
      return '';
    }
  }

  async function writeIndexedAuthUnbounded(code) {
    try {
      const db = await openAuthDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(AUTH_STORE, 'readwrite');
        tx.objectStore(AUTH_STORE).put(code, AUTH_DB_KEY);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('Could not save authorization storage.'));
        tx.onabort = () => reject(tx.error || new Error('Could not save authorization storage.'));
      });
      db.close();
      return true;
    } catch (_) {
      return false;
    }
  }

  async function deleteIndexedAuthUnbounded() {
    try {
      const db = await openAuthDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(AUTH_STORE, 'readwrite');
        tx.objectStore(AUTH_STORE).delete(AUTH_DB_KEY);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('Could not clear authorization storage.'));
        tx.onabort = () => reject(tx.error || new Error('Could not clear authorization storage.'));
      });
      db.close();
    } catch (_) {}
  }

  function authStorageDeadline(value) {
    return new Promise(resolve => {
      setTimeout(() => resolve(value), AUTH_STORAGE_TIMEOUT_MS);
    });
  }

  function readIndexedAuth() {
    return Promise.race([
      readIndexedAuthUnbounded(),
      authStorageDeadline('')
    ]);
  }

  function writeIndexedAuth(code) {
    return Promise.race([
      writeIndexedAuthUnbounded(code),
      authStorageDeadline(false)
    ]);
  }

  function deleteIndexedAuth() {
    return Promise.race([
      deleteIndexedAuthUnbounded(),
      authStorageDeadline(undefined)
    ]);
  }

  async function readCode() {
    try {
      const local = String(localStorage.getItem(AUTH_KEY) || '').trim();
      if (local) return local;
    } catch (_) {}

    const indexed = await readIndexedAuth();
    if (indexed) {
      try { localStorage.setItem(AUTH_KEY, indexed); } catch (_) {}
    }
    return indexed;
  }

  async function saveCode(value) {
    const code = String(value || '').trim();
    if (!code) throw new Error('API code is required.');

    let localSaved = false;
    try {
      localStorage.setItem(AUTH_KEY, code);
      localSaved = String(localStorage.getItem(AUTH_KEY) || '').trim() === code;
    } catch (_) {}

    const indexedSaved = await writeIndexedAuth(code);
    if (!localSaved && !indexedSaved) {
      throw new Error('Safari did not allow Lexi Spend to save authorization on this device.');
    }
    return code;
  }

  async function clearCode() {
    try { localStorage.removeItem(AUTH_KEY); } catch (_) {}
    await deleteIndexedAuth();
  }

  function ensureFrame(forceFresh = false) {
    if (frame?.isConnected) return frame;
    const iframe = document.createElement('iframe');
    iframe.id = 'lexiSpendV2ApiBridge';
    iframe.title = 'Lexi Spend private API bridge';
    iframe.src = forceFresh ? `${BRIDGE_URL}&retry=${Date.now()}` : BRIDGE_URL;
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.cssText = 'position:fixed;width:1px;height:1px;left:-10000px;top:-10000px;border:0;opacity:0;pointer-events:none';
    document.body.appendChild(iframe);
    frame = iframe;
    return iframe;
  }

  function resetBridge() {
    // Removing a frame with outstanding calls strands their acknowledgements.
    if (pending.size) return false;
    // Readiness waiters have not entered pending yet; settle them before
    // replacing their frame so callers can retry instead of waiting forever.
    readyCancel?.();
    try { frame?.remove(); } catch (_) {}
    frame = null;
    target = null;
    targetOrigin = '';
    readyPromise = null;
    readyResolve = null;
    ensureFrame(true);
    return true;
  }

  let backendRecoveryActive = false;

  function setBackendRecoveryPrompt(show) {
    backendRecoveryActive = Boolean(show);
    const apply = () => {
      const badge = document.getElementById?.('connectionBadge');
      const settings = document.getElementById?.('settingsConnection');
      const dialog = document.getElementById?.('settingsDialog');
      let button = document.getElementById?.('backendAuthorizationButton');
      if (!button && dialog) {
        button = document.createElement('button');
        button.id = 'backendAuthorizationButton';
        button.type = 'button';
        button.className = 'ghost-button';
        button.textContent = 'Authorize backend';
        button.addEventListener('click', () => {
          window.open?.(BACKEND_URL, '_blank', 'noopener,noreferrer');
        });
        const actions = dialog.querySelector?.('.dialog-actions');
        if (actions?.prepend) actions.prepend(button);
        else dialog.querySelector?.('.dialog-body')?.appendChild?.(button);
      }
      if (button) button.hidden = !show;
      if (!show) return;
      if (badge) {
        badge.textContent = 'Authorization needed';
        badge.className = 'status-badge error';
      }
      if (settings) settings.textContent = 'Backend access may need authorization';
    };
    if (document.readyState === 'loading' && document.addEventListener) {
      document.addEventListener('DOMContentLoaded', apply, { once:true });
    } else apply();
  }

  function waitReady() {
    if (target && targetOrigin) return Promise.resolve();
    if (readyPromise) return readyPromise;

    ensureFrame();
    readyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (target && targetOrigin) return;
        readyPromise = null;
        readyResolve = null;
        readyCancel = null;
        const error = new Error('Backend access may need authorization.');
        error.code = 'BACKEND_AUTHORIZATION_REQUIRED';
        reject(error);
        setTimeout(() => setBackendRecoveryPrompt(true), 0);
      }, READY_TIMEOUT_MS);

      readyCancel = () => {
        clearTimeout(timer);
        readyCancel = null;
        reject(new Error('Lexi Spend backend connection reset.'));
      };
      readyResolve = () => {
        clearTimeout(timer);
        readyCancel = null;
        resolve();
      };
    });

    return readyPromise;
  }

  function settle(data) {
    const id = String(data?.id || '');
    if (!id) return;
    const request = pending.get(id);
    if (!request) return;
    clearTimeout(request.timer);
    pending.delete(id);
    if (data.ok) request.resolve(data.result);
    else request.reject(new Error(data.error || 'Lexi Spend backend request failed.'));
  }

  window.addEventListener('message', event => {
    const data = event.data || {};

    if (data.type === 'lexi-spend-bridge-ready') {
      if (!frame?.isConnected || !event.source || !allowedOrigin(event.origin)) return;
      if (target && event.source !== target) return;
      target = event.source;
      targetOrigin = event.origin;
      readyResolve?.();
      setBackendRecoveryPrompt(false);
      readyPromise = Promise.resolve();
      readyResolve = null;
      return;
    }

    if (!target || event.source !== target || event.origin !== targetOrigin) return;
    if (data.type === 'lexi-spend-result') settle(data);
  });

  function validCalendarMonth(value) {
    return /^\d{4}-(0[1-9]|1[0-2])$/.test(String(value || '').trim());
  }

  function budgetCategoryKey(value) {
    const key = String(value || '')
      .trim()
      .toLowerCase()
      .replace(/&/g, 'and')
      .replace(/[^a-z0-9]+/g, '');
    return key === 'shoppingandothers' ? 'shopping' : key;
  }

  function roundBudgetMoney(value) {
    return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
  }

  function budgetReconciliationActive() {
    return document.body?.dataset?.activeView === 'budget';
  }

  // Anchor to the authoritative stay start, with UTC arithmetic on local date keys.
  // A week may cross a stay-month boundary, but not the stay end.
  function budgetWeekForDate(summary, today) {
    const parse = value => {
      const key = String(value || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return NaN;
      const ms = Date.parse(key + 'T00:00:00Z');
      return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === key ? ms : NaN;
    };
    const start = parse(summary?.stayStart);
    const end = summary?.stayEnd ? parse(summary.stayEnd) : Infinity;
    const day = parse(today);
    if (![start, day].every(Number.isFinite) || Number.isNaN(end) || end < start) return null;
    const current = Math.min(end, Math.max(start, day));
    const block = Math.floor((current - start) / (7 * 86400000));
    const first = start + block * 7 * 86400000;
    const last = Math.min(end, first + 6 * 86400000);
    return {
      weekStart: new Date(first).toISOString().slice(0, 10),
      weekEnd: new Date(last).toISOString().slice(0, 10)
    };
  }

  function budgetRequestDate(name, parameters) {
    if (name === 'logExpense') return parameters?.[0]?.today;
    if (name === 'deleteExpense') return parameters?.[1];
    return parameters?.[0];
  }

  async function reconcileWeeklyBudgetSummary(summary, options = {}, today) {
    if (!summary?.weekStart || !summary?.weekEnd) return summary;

    const budgetedCategories = new Set(
      (Array.isArray(summary.categories) ? summary.categories : [])
        .filter(category => category && category.limit != null)
        .map(category => budgetCategoryKey(category.name))
        .filter(Boolean)
    );
    if (!budgetedCategories.size) throw new Error('No budget categories available for weekly reconciliation.');

    const months = [...new Set([
      String(summary.weekStart).slice(0, 7),
      String(summary.weekEnd).slice(0, 7)
    ].filter(validCalendarMonth))];

    // A budget week may span two calendar months. Read them concurrently
    // rather than holding the header Syncing for two serial Sheets round trips.
    const calendars = await Promise.all(months.map(month => refreshCalendarMonth(month, options)));
    let weeklyTotal = 0;
    for (const calendar of calendars) {
      if (!calendar?.days || typeof calendar.days !== 'object') throw new Error('Calendar data unavailable.');
      for (const [date, day] of Object.entries(calendar.days)) {
        if (date < summary.weekStart || date > summary.weekEnd || (today && date > today)) continue;
        for (const transaction of (Array.isArray(day?.transactions) ? day.transactions : [])) {
          if (!budgetedCategories.has(budgetCategoryKey(transaction?.category))) continue;
          weeklyTotal += Number(transaction?.usdAmount || 0);
        }
      }
    }

    return {
      ...summary,
      weeklyTotal: roundBudgetMoney(weeklyTotal)
    };
  }

  async function reconcileBudgetResult(functionName, result, options = {}, parameters = [], budgetActive = budgetReconciliationActive()) {
    if (!budgetActive || !result?.summary || !['getAppState', 'logExpense', 'deleteExpense'].includes(functionName)) {
      return result;
    }
    const original = result.summary;
    const today = budgetRequestDate(functionName, parameters);
    const expected = budgetWeekForDate(original, today);
    const mismatch = Boolean(expected && (original.weekStart !== expected.weekStart || original.weekEnd !== expected.weekEnd));
    const summary = mismatch ? { ...original, ...expected, weeklyTotal:null } : original;
    try {
      return {
        ...result,
        summary: await reconcileWeeklyBudgetSummary(summary, options, today)
      };
    } catch (_) {
      // Preserve successful ledger reads/writes. A total for the wrong date
      // range is never presented as the spending for the corrected week.
      return mismatch ? { ...result, summary } : result;
    }
  }

  async function callBackend(functionName, parameters = [], options = {}) {
    return performBackendCall(functionName, parameters, options);
  }

  async function performBackendCall(functionName, parameters = [], options = {}) {
    const code = await readCode();
    if (!code) throw new Error('NOT_CONNECTED');

    await waitReady();

    return await new Promise((resolve, reject) => {
      const id = `lexi-v2-${Date.now()}-${nextId++}`;
      const requestedTimeout = Number(options?.timeoutMs || 0);
      const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
        ? requestedTimeout
        : REQUEST_TIMEOUT_MS;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Lexi Spend backend request timed out.'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      target.postMessage({
        type: 'lexi-spend-v2-call',
        id,
        apiCode: code,
        functionName: String(functionName || ''),
        parameters: Array.isArray(parameters) ? parameters : []
      }, targetOrigin);
    }).catch(async error => {
      const message = String(error?.message || error || '');
      if (/invalid lexi spend api code|missing lexi spend api code/i.test(message)) {
        await clearCode();
        throw new Error('NOT_CONNECTED');
      }
      throw error;
    });
  }

  function refreshCalendarMonth(month, options = {}) {
    const normalized = String(month || '').trim();
    if (!validCalendarMonth(normalized)) {
      return Promise.reject(new Error('Invalid calendar month.'));
    }
    if (calendarRefreshes.has(normalized)) return calendarRefreshes.get(normalized);

    // The app owns display caches and mutation guards; only canonical reads
    // may resolve this API promise. Cached data must not masquerade as a refresh.
    const request = callBackend('getCalendarMonth', [normalized], options)
      .finally(() => {
        if (calendarRefreshes.get(normalized) === request) calendarRefreshes.delete(normalized);
      });

    calendarRefreshes.set(normalized, request);
    return request;
  }

  async function call(functionName, parameters = [], options = {}) {
    const name = String(functionName || '').trim();
    if (name === 'previewUsd') return previewUsd(parameters, options);
    if (name === 'getCalendarMonth') {
      const month = String(Array.isArray(parameters) ? parameters[0] || '' : '').trim();
      if (!validCalendarMonth(month)) return callBackend(name, parameters, options);
      return refreshCalendarMonth(month, options);
    }

    // Capture request ownership before awaiting the backend. A later tab tap
    // must not turn a Track read into a Budget reconciliation request.
    const budgetActive = budgetReconciliationActive();
    const result = await callBackend(name, parameters, options);
    return reconcileBudgetResult(name, result, options, parameters, budgetActive);
  }

  function validSavedRate(value) {
    return Number(value?.rate) > 0 && Number.isFinite(Number(value.rate));
  }

  function latestSavedRate(currency, date) {
    const prefix = `${currency}:`;
    let latestDay = '';
    let latest = null;
    for (const [savedKey, savedRate] of Object.entries(rates)) {
      if (!savedKey.startsWith(prefix) || !validSavedRate(savedRate)) continue;
      const savedDay = savedKey.slice(prefix.length);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(savedDay) || savedDay > date || savedDay <= latestDay) continue;
      latestDay = savedDay;
      latest = savedRate;
    }
    return latest;
  }

  function getConverterRate(currency, date) {
    const curr = String(currency || '').trim().toUpperCase();
    const day = String(date || '').trim();
    if (!curr || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
    if (curr === 'USD') return { rate:1, effectiveDate:day };
    const exact = rates[`${curr}:${day}`];
    const fx = validSavedRate(exact) ? exact : latestSavedRate(curr, day);
    return validSavedRate(fx) ? { ...fx } : null;
  }

  function fetchSavedRate(curr, day, options = {}) {
    const key = `${curr}:${day}`;
    if (rateRequests.has(key)) return rateRequests.get(key);
    const request = callBackend('previewUsd', [1, curr, day], { timeoutMs:20000, ...options })
      .then(result => {
        if (!(Number(result?.rate) > 0) || !Number.isFinite(Number(result.rate))) throw new Error('Invalid exchange rate.');
        rates[key] = { rate:Number(result.rate), effectiveDate:result.effectiveDate || day, source:result.source || '', fetchedAt:Date.now() };
        // Preserve dated reference rates for historical and offline previews.
        const keys = Object.keys(rates).sort((a,b) => b.slice(-10).localeCompare(a.slice(-10)));
        // Reserve the newest valid dated rate per currency before retaining
        // the remaining recent history. Returning to a currency must not
        // lose its only offline converter rate just because time passed.
        const retained = new Set();
        const currencies = new Set();
        for (const savedKey of keys) {
          const currency = savedKey.slice(0, -11);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(savedKey.slice(-10)) ||
              !validSavedRate(rates[savedKey]) || currencies.has(currency)) continue;
          currencies.add(currency);
          retained.add(savedKey);
        }
        for (const savedKey of keys) {
          if (retained.size >= 90) break;
          retained.add(savedKey);
        }
        keys.forEach(savedKey => { if (!retained.has(savedKey)) delete rates[savedKey]; });
        try { localStorage.setItem(FX_KEY, JSON.stringify(rates)); } catch (_) {}
        return rates[key];
      }).finally(() => rateRequests.delete(key));
    rateRequests.set(key, request);
    return request;
  }

  async function previewUsd(parameters, options = {}) {
    const [amount, currency, date] = parameters;
    const n = Number(amount);
    const curr = String(currency || '').trim().toUpperCase();
    const day = String(date || '').trim();
    if (!Number.isFinite(n) || n < 0 || !curr || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      throw new Error('Invalid conversion.');
    }
    if (curr === 'USD') return { rate:1, usdAmount:Math.round(n * 100) / 100, effectiveDate:day };
    let fx = rates[`${curr}:${day}`];
    if (!validSavedRate(fx)) {
      const savedFx = latestSavedRate(curr, day);
      if (navigator.onLine === false) {
        if (!savedFx) throw new Error('No saved exchange rate available.');
        fx = savedFx;
      } else {
        try { fx = await fetchSavedRate(curr, day, options); }
        catch (error) { if (!savedFx) throw error; fx = savedFx; }
      }
    }
    return { ...fx, usdAmount:Math.round((n * Number(fx.rate) + Number.EPSILON) * 100) / 100 };
  }

  // Invoked on startup/data refresh or currency change, never by converter typing.
  // A failed background attempt is also throttled across reloads.
  function warmRate(currency, date) {
    const curr = String(currency || '').trim().toUpperCase();
    const day = String(date || '').trim();
    if (navigator.onLine === false || !curr || curr === 'USD' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    const key = `${curr}:${day}`;
    if (rateRequests.has(key)) return rateRequests.get(key).catch(() => null);
    const cached = getConverterRate(curr, day);
    const now = Date.now();
    const last = Math.max(Number(cached?.fetchedAt || 0), Number(rateRefreshAttempts[curr] || 0));
    if (last > 0 && now >= last && now - last < FX_REFRESH_MS) return;
    rateRefreshAttempts[curr] = now;
    try { localStorage.setItem(FX_REFRESH_KEY, JSON.stringify(rateRefreshAttempts)); } catch (_) {}
    return fetchSavedRate(curr, day).catch(() => null);
  }

  async function connect(code, today) {
    const budgetActive = budgetReconciliationActive();
    await saveCode(code);
    resetBridge();
    try {
      const result = await callBackend('getAppState', [today, '']);
      return await reconcileBudgetResult('getAppState', result, {}, [today, ''], budgetActive);
    } catch (error) {
      await clearCode();
      throw error;
    }
  }

  async function hasCode() {
    return Boolean(await readCode());
  }

  document.addEventListener?.('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !backendRecoveryActive || pending.size) return;
    resetBridge();
    setTimeout(() => window.dispatchEvent?.(new Event('online')), 250);
  });

  ensureFrame();

  window.SpendApi = Object.freeze({
    call,
    connect,
    clearCode,
    hasCode,
    warmRate,
    getConverterRate,
    budgetWeekForDate,
    resetBridge
  });
})();
