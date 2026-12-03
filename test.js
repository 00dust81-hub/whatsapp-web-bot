// اختبارات بوت واتساب (Baileys) — متجر د. صلاح زعرب
// التشغيل: npm test
// - اختبارات العقل منقولة من بوت Cloud API (نفس الحالات).
// - اختبارات الأكواد بتستخدم Supabase وهمية (stub) + مرسل واتساب وهمي —
//   ما في أي إرسال حقيقي ولا أي كود حقيقي بينبعت.
// - فيها مكالمة حقيقية واحدة مجانية لـ Pollinations (بتتخطى إذا حد الـ 100 رد
//   اليومي واصل على IP هاد الجهاز المشترك — 402).
process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
// قفل اللوحة (C1): رمز وهمي للاختبارات بس — أبداً مش قيمة حقيقية.
// كل طلبات البوت بالاختبارات لازم تبعت هاد الرمز (botFetch تحت).
process.env.PANEL_TOKEN = 'test-token-xyz';
// لوحة التحكم: مجلد جلسة مؤقت للاختبارات — عشان /stop ما يمسح auth_info الحقيقي
process.env.WA_AUTH_DIR = 'auth_info_test_tmp';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  app, sbHeaders, supabaseKeyMode, buildReply, buildNonTextReply, askAI, aiGuard, normalize, applyReplies, getDerived, syncFacts, REPLIES, todayAr,
  normalizePhone, normalizePhoneToJid, sha256Hex,
  setWhatsAppSender, getConnectionState, sendWhatsAppCode, handleIncoming,
  CODE_TEXT, requestPairingCode, setPairingCodeRequester, generatePairingCode,
  APPROVAL_TEXT, approveByMask, findJidByMask,
  parseSiteCode,
  generateOrderCode,
  normalizeOrderCode,
  // v1.5.0
  analyzeReceiptImage, setMediaDownloader, setTakeoverDelayMs, fireTakeover,
  // v1.5.7 — الرد البشري + شفرة العميل
  setHumanDelayMs, getHumanDelayMs, humanDelayMs,
  setPresenceSender, setReadSender, sendPresence, markRead, startHumanReply,
  getTakeoverDelayMs, deriveCustomerCode, prettyCustomerCode,
  ensureCustomerCode, withCustomerCode,
  discoverLine, extractBookRequestTitle, takeExtraReply,
  saveBookRequest, fetchBookRequests, countBookRequestsNew,
  // قفل اللوحة (C1 — تدقيق 2026-12-01) + دخول بحساب المدير
  normalizePanelLoginId, setPanelTokenTtlMs, isValidIssuedPanelToken,
  loadPanelTokens, clearIssuedPanelTokens, clearPanelLoginFailures,
  clearAllPanelLoginAttempts, clearVerifyOrderCodeAttempts,
  // v1.5.1 — حل نسخة واتساب ويب (405)
  resolveWaVersion, LAST_GOOD_WA_VERSION,
  // v1.5.8 — الدفع عبر جوال بي
  normalizeJawwalMobile, validJawwalMobile, validJawwalRefCode, jawwalErrorText,
  maalSignIn, maalSendOtp, maalConfirmPayment,
  fetchStoreBookPrice, recordJawwalPayment, fetchJawwalPaymentByInvoice, fetchJawwalPayments,
  clearMaalToken, clearJawwalPending, clearJawwalRateLimits,
} = require('./server.js');

const CATALOG_PRICES = [3, 4, 5, 6, 7, 8, 10, 12]; // (v1.5.7) أسعار الأقسام الحقيقية: إيمان 3، قصص 4، تنمية/تطوير 5، روايات/أدب 6

function assertNoInventedPrice(text, label) {
  const re = /(\d+(?:[.,]\d+)?)\s*(شيكل|شيقل|₪)/g;
  let m;
  while ((m = re.exec(text))) {
    const n = parseFloat(m[1].replace(',', '.'));
    assert.ok(
      CATALOG_PRICES.includes(n) || [2.4, 5.6, 6.4, 9.6].includes(n),
      `${label}: سعر مخترع في الرد: ${m[0]} — الرد: ${text.slice(0, 120)}`
    );
  }
}

// ── Supabase وهمية (stub على fetch) ──────────────────────────────────────
const realFetch = globalThis.fetch;
// (قفل C1) كل طلبات البوت بالاختبارات بتبعت رمز اللوحة الوهمي —
// الاختبارات اللي بتفحص غياب/غلط الرمز بتستخدم realFetch مباشرة.
const TEST_PANEL_TOKEN = 'test-token-xyz';
const botFetch = (url, opts = {}) => realFetch(url, {
  ...opts,
  headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + TEST_PANEL_TOKEN },
});
const fakeDb = new Map(); // phone → { hash, createdAt, attempts, used }
// ── MaalCards وهمية (v1.5.8) ──────────────────────────────────────────
// سيناريو قابل للبرمجة من الاختبارات + سجل مكالمات لإثبات إعادة استخدام التوكن.
let fakeMaalScenario = 'ok'; // ok | bad-credentials | token-still-valid | blocked | otp-fail | bad-otp | expired | already
let fakeMaalRevokeOnce = false; // أول مكالمة موثقة ترجع 401 ثم تنجح (اختبار إعادة الدخول)
let fakeMaalCalls = []; // {path, body}
const fakeMaalToken = 'fake-maal-token';
function fakeMaal(url, opts) {
  const u = new URL(url);
  const body = (() => { try { return JSON.parse(opts.body || '{}'); } catch { return {}; } })();
  fakeMaalCalls.push({ path: u.pathname, body });
  const noHeaders = { get: () => null };
  const json = (status, payload) => Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => payload, headers: noHeaders });
  if (u.pathname.endsWith('/corporate_sign_in')) {
    if (fakeMaalScenario === 'bad-credentials') return json(401, { success: false, code: 'invalid_credentials', message: 'bad credentials' });
    if (fakeMaalScenario === 'token-still-valid') return json(429, { success: false, code: 'token_still_valid', retry_after: 120, attempts_left: 2 });
    if (fakeMaalScenario === 'blocked') return json(429, { success: false, code: 'corporate_blocked', message: 'blocked' });
    return json(200, { success: true, data: { access_token: fakeMaalToken, expires_in: 3600, expires_at: new Date(Date.now() + 3600000).toISOString() } });
  }
  const auth = (opts.headers && (opts.headers.Authorization || opts.headers.authorization)) || '';
  if (fakeMaalRevokeOnce) {
    fakeMaalRevokeOnce = false;
    return json(401, { success: false, code: 'token_revoked', message: 'revoked' });
  }
  if (auth !== 'Bearer ' + fakeMaalToken) {
    return json(401, { success: false, code: 'token_revoked', message: 'revoked' });
  }
  if (u.pathname.endsWith('/send_otp')) {
    if (fakeMaalScenario === 'otp-fail') return json(422, { success: false, code: 'jawwal_send_otp_failed', message: 'cannot send' });
    return json(200, { success: true, message: 'otp sent', data: { cor_invoice_id: 'SADCOR-TEST-001', expires_at: new Date(Date.now() + 600000).toISOString(), amount: Number(body.amount) || 0, mobile_number: body.mobile_number } });
  }
  if (u.pathname.endsWith('/confirm_payment')) {
    if (fakeMaalScenario === 'bad-otp') return json(402, { success: false, code: 'jawwal_confirm_failed', message: 'wrong otp', data: { failure_code: 'wrong_otp', can_retry: true } });
    if (fakeMaalScenario === 'expired') return json(409, { success: false, code: 'invoice_expired', message: 'expired' });
    if (fakeMaalScenario === 'already') return json(409, { success: false, code: 'invoice_confirmed', message: 'already paid' });
    return json(200, { success: true, message: 'payment confirmed', data: { amount: 3.0, confirmed: true, confirmed_at: new Date().toISOString(), cor_invoice_id: body.cor_invoice_id, jawwal_ref: '2923227000001', mobile_number: '0595094659', paid_via: 'sadad_gate', status: 'confirmed' } });
  }
  return json(404, { success: false, code: 'not_found' });
}
// (v1.5.8) دفعات جوال بي الوهمية + كتابان وهميان للكتالوج
const fakeJawwalPayments = []; // {cor_invoice_id, jawwal_ref, mobile, book_slug, book_title, amount, currency, status, confirmed_at, created_at}
function fakeSupabase(url, opts) {
  if (typeof url === 'string' && url.includes('api.maalcards.com')) {
    return fakeMaal(url, opts || {});
  }
  if (typeof url === 'string' && url.includes('/rest/v1/rpc/')) {
    const fn = url.split('/rpc/')[1];
    const body = JSON.parse(opts.body);
    const json = async () => fakeRpc(fn, body);
    return Promise.resolve({ ok: true, status: 200, json });
  }
  if (typeof url === 'string' && (url.includes('/rest/v1/bot_') || url.includes('/rest/v1/affiliate_') || url.includes('/rest/v1/store_books') || url.includes('/rest/v1/jawwal_payments'))) {
    const r = fakeRest(url, opts || {});
    if (r) return r;
  }
  return realFetch(url, opts);
}

// ── جداول لوحة التحكم الوهمية (bot_messages + bot_settings) ─────────────
const fakeMessages = []; // {id, sender_mask, direction, type, text, created_at}
const fakeSettingsRows = {}; // id → {paused, replies} — صف 1 إعدادات البوت، صف 2 رموز جلسات اللوحة
let fakeMsgId = 0;
let fakeMsgClock = Date.now();
// (v1.3.0) طلبات المواعيد الوهمية
const fakeAppointments = []; // {id, sender_mask, name, day, status, created_at}
let fakeApptId = 0;
let fakeApptClock = Date.now();
// (v1.4.0) طلبات الشراء الوهمية + تذاكر الصيانة الوهمية
const fakePurchases = []; // {id, sender_mask, book_n, book_title, method, status, site_code, bank_needed, created_at}
let fakePurchId = 0;
let fakePurchClock = Date.now();
const fakeMaintenance = []; // {id, sender_mask, code, problem, status, created_at}
let fakeMaintId = 0;
let fakeMaintClock = Date.now();
// (v1.5.0) طلبات الكتب الوهمية
const fakeBookRequests = []; // {id, sender_mask, name, site_code, book_title, status, created_at}
const fakeCustomerCodes = []; // (v1.5.7) {phone_hash, code, created_at}
let fakeBookReqId = 0;
let fakeBookReqClock = Date.now();
// (affiliates) نقرات روابط المسوّقين الوهمية
const fakeClicks = []; // {id, ref_code, book_id, created_at}
let fakeClickId = 0;
let fakeClickClock = Date.now();
function fakeRest(url, opts) {
  const u = new URL(url);
  const method = (opts && opts.method) || 'GET';
  const table = u.pathname.split('/').pop();
  const noHeaders = { get: () => null };
  // (v1.5.8) كتالوج وهمي لسعر جوال بي: كتاب مدفوع + كتاب مجاني
  if (table === 'store_books') {
    if (method === 'GET') {
      const slugEq = u.searchParams.get('slug');
      const slug = slugEq && slugEq.startsWith('eq.') ? decodeURIComponent(slugEq.slice(3)) : '';
      const book = slug === 'test-book'
        ? { slug: 'test-book', title: 'كتاب تجريبي', price: 3, currency: 'ILS' }
        : slug === 'free-book'
          ? { slug: 'free-book', title: 'كتاب مجاني', price: 0, currency: 'ILS' }
          : null;
      return Promise.resolve({ ok: true, status: 200, json: async () => (book ? [book] : []), headers: noHeaders });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => [], headers: noHeaders });
  }
  // (v1.5.8) جدول دفعات جوال بي الوهمي
  if (table === 'jawwal_payments') {
    if (method === 'POST') {
      const row = JSON.parse(opts.body);
      const saved = { ...row, id: fakeJawwalPayments.length + 1, created_at: new Date().toISOString() };
      fakeJawwalPayments.push(saved);
      return Promise.resolve({ ok: true, status: 201, json: async () => [saved], headers: noHeaders });
    }
    let rows = [...fakeJawwalPayments];
    const invEq = u.searchParams.get('cor_invoice_id');
    if (invEq && invEq.startsWith('eq.')) rows = rows.filter((r) => r.cor_invoice_id === decodeURIComponent(invEq.slice(3)));
    rows.sort((a, b) => String(b.confirmed_at || '').localeCompare(String(a.confirmed_at || '')));
    const lim = Number(u.searchParams.get('limit') || 50);
    rows = rows.slice(0, lim);
    return Promise.resolve({ ok: true, status: 200, json: async () => rows, headers: noHeaders });
  }
  if (table === 'bot_appointments') {
    if (method === 'POST') {
      const rows = JSON.parse(opts.body);
      for (const r of rows) {
        fakeApptClock += 1000;
        fakeAppointments.push({
          id: ++fakeApptId,
          sender_mask: r.sender_mask,
          name: r.name,
          day: r.day,
          status: r.status || 'new',
          created_at: new Date(fakeApptClock).toISOString(),
        });
      }
      return Promise.resolve({ ok: true, status: 201, json: async () => [], headers: noHeaders });
    }
    if (method === 'PATCH') {
      const idEq = u.searchParams.get('id');
      const id = idEq && idEq.startsWith('eq.') ? Number(idEq.slice(3)) : null;
      const patch = JSON.parse(opts.body);
      const row = fakeAppointments.find((a) => a.id === id);
      if (!row) return Promise.resolve({ ok: true, status: 200, json: async () => [], headers: noHeaders });
      Object.assign(row, patch);
      return Promise.resolve({ ok: true, status: 200, json: async () => [row], headers: noHeaders });
    }
    // GET — مع دعم status=eq.new + count=exact + limit
    let rows = [...fakeAppointments];
    const statusEq = u.searchParams.get('status');
    if (statusEq && statusEq.startsWith('eq.')) rows = rows.filter((r) => r.status === statusEq.slice(3));
    const total = rows.length;
    rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    const limit = Number(u.searchParams.get('limit') || 100);
    rows = rows.slice(0, limit);
    const wantCount = ((opts && opts.headers && opts.headers.Prefer) || '').includes('count=exact');
    const range = wantCount ? (total > 0 ? `0-${Math.min(rows.length, total) - 1}/${total}` : '*/0') : null;
    return Promise.resolve({
      ok: true, status: 200, json: async () => rows,
      headers: { get: (n) => (String(n).toLowerCase() === 'content-range' ? range : null) },
    });
  }
  if (table === 'bot_purchases') {
    if (method === 'POST') {
      const rows = JSON.parse(opts.body);
      const out = [];
      for (const r of rows) {
        fakePurchClock += 1000;
        const row = {
          id: ++fakePurchId,
          sender_mask: r.sender_mask,
          book_n: r.book_n,
          book_title: r.book_title,
          method: r.method,
          status: r.status || 'awaiting_transfer',
          site_code: r.site_code ?? null,
          bank_needed: !!r.bank_needed,
          created_at: new Date(fakePurchClock).toISOString(),
        };
        fakePurchases.push(row);
        out.push(row);
      }
      return Promise.resolve({ ok: true, status: 201, json: async () => out, headers: noHeaders });
    }
    if (method === 'PATCH') {
      const idEq = u.searchParams.get('id');
      const id = idEq && idEq.startsWith('eq.') ? Number(idEq.slice(3)) : null;
      const patch = JSON.parse(opts.body);
      const row = fakePurchases.find((a) => a.id === id);
      if (!row) return Promise.resolve({ ok: true, status: 200, json: async () => [], headers: noHeaders });
      Object.assign(row, patch);
      return Promise.resolve({ ok: true, status: 200, json: async () => [row], headers: noHeaders });
    }
    // GET — مع دعم id=eq. + site_code=eq. + status=eq. + count=exact + limit
    let rows = [...fakePurchases];
    const idEq = u.searchParams.get('id');
    if (idEq && idEq.startsWith('eq.')) rows = rows.filter((r) => r.id === Number(idEq.slice(3)));
    const codeEq = u.searchParams.get('site_code');
    if (codeEq && codeEq.startsWith('eq.')) rows = rows.filter((r) => r.site_code === decodeURIComponent(codeEq.slice(3)));
    const statusEq = u.searchParams.get('status');
    if (statusEq && statusEq.startsWith('eq.')) rows = rows.filter((r) => r.status === statusEq.slice(3));
    const total = rows.length;
    rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    const limit = Number(u.searchParams.get('limit') || 100);
    rows = rows.slice(0, limit);
    const wantCount = ((opts && opts.headers && opts.headers.Prefer) || '').includes('count=exact');
    const range = wantCount ? (total > 0 ? `0-${Math.min(rows.length, total) - 1}/${total}` : '*/0') : null;
    return Promise.resolve({
      ok: true, status: 200, json: async () => rows,
      headers: { get: (n) => (String(n).toLowerCase() === 'content-range' ? range : null) },
    });
  }
  if (table === 'bot_maintenance') {
    if (method === 'POST') {
      const rows = JSON.parse(opts.body);
      const out = [];
      for (const r of rows) {
        fakeMaintClock += 1000;
        const row = {
          id: ++fakeMaintId,
          sender_mask: r.sender_mask,
          code: r.code,
          problem: r.problem,
          status: r.status || 'new',
          created_at: new Date(fakeMaintClock).toISOString(),
        };
        fakeMaintenance.push(row);
        out.push(row);
      }
      return Promise.resolve({ ok: true, status: 201, json: async () => out, headers: noHeaders });
    }
    if (method === 'PATCH') {
      const idEq = u.searchParams.get('id');
      const id = idEq && idEq.startsWith('eq.') ? Number(idEq.slice(3)) : null;
      const patch = JSON.parse(opts.body);
      const row = fakeMaintenance.find((a) => a.id === id);
      if (!row) return Promise.resolve({ ok: true, status: 200, json: async () => [], headers: noHeaders });
      Object.assign(row, patch);
      return Promise.resolve({ ok: true, status: 200, json: async () => [row], headers: noHeaders });
    }
    // GET — مع دعم id=eq. + status=eq. + count=exact + limit
    let rows = [...fakeMaintenance];
    const idEq = u.searchParams.get('id');
    if (idEq && idEq.startsWith('eq.')) rows = rows.filter((r) => r.id === Number(idEq.slice(3)));
    const statusEq = u.searchParams.get('status');
    if (statusEq && statusEq.startsWith('eq.')) rows = rows.filter((r) => r.status === statusEq.slice(3));
    const total = rows.length;
    rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    const limit = Number(u.searchParams.get('limit') || 100);
    rows = rows.slice(0, limit);
    const wantCount = ((opts && opts.headers && opts.headers.Prefer) || '').includes('count=exact');
    const range = wantCount ? (total > 0 ? `0-${Math.min(rows.length, total) - 1}/${total}` : '*/0') : null;
    return Promise.resolve({
      ok: true, status: 200, json: async () => rows,
      headers: { get: (n) => (String(n).toLowerCase() === 'content-range' ? range : null) },
    });
  }
  if (table === 'bot_book_requests') {
    if (method === 'POST') {
      const rows = JSON.parse(opts.body);
      const out = [];
      for (const r of rows) {
        fakeBookReqClock += 1000;
        const row = {
          id: ++fakeBookReqId,
          sender_mask: r.sender_mask,
          name: r.name,
          site_code: r.site_code,
          book_title: r.book_title,
          status: r.status || 'pending',
          created_at: new Date(fakeBookReqClock).toISOString(),
        };
        fakeBookRequests.push(row);
        out.push(row);
      }
      return Promise.resolve({ ok: true, status: 201, json: async () => out, headers: noHeaders });
    }
    if (method === 'PATCH') {
      const idEq = u.searchParams.get('id');
      const id = idEq && idEq.startsWith('eq.') ? Number(idEq.slice(3)) : null;
      const patch = JSON.parse(opts.body);
      const row = fakeBookRequests.find((a) => a.id === id);
      if (!row) return Promise.resolve({ ok: true, status: 200, json: async () => [], headers: noHeaders });
      Object.assign(row, patch);
      return Promise.resolve({ ok: true, status: 200, json: async () => [row], headers: noHeaders });
    }
    // GET — مع دعم id=eq. + site_code=eq. + status=eq. + count=exact + limit
    let rows = [...fakeBookRequests];
    const idEq = u.searchParams.get('id');
    if (idEq && idEq.startsWith('eq.')) rows = rows.filter((r) => r.id === Number(idEq.slice(3)));
    const codeEq = u.searchParams.get('site_code');
    if (codeEq && codeEq.startsWith('eq.')) rows = rows.filter((r) => r.site_code === decodeURIComponent(codeEq.slice(3)));
    const statusEq = u.searchParams.get('status');
    if (statusEq && statusEq.startsWith('eq.')) rows = rows.filter((r) => r.status === statusEq.slice(3));
    const total = rows.length;
    rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    const limit = Number(u.searchParams.get('limit') || 100);
    rows = rows.slice(0, limit);
    const wantCount = ((opts && opts.headers && opts.headers.Prefer) || '').includes('count=exact');
    const range = wantCount ? (total > 0 ? `0-${Math.min(rows.length, total) - 1}/${total}` : '*/0') : null;
    return Promise.resolve({
      ok: true, status: 200, json: async () => rows,
      headers: { get: (n) => (String(n).toLowerCase() === 'content-range' ? range : null) },
    });
  }
  if (table === 'bot_messages') {
    if (method === 'POST') {
      const rows = JSON.parse(opts.body);
      for (const r of rows) {
        fakeMsgClock += 1000;
        fakeMessages.push({
          id: ++fakeMsgId,
          sender_mask: r.sender_mask,
          direction: r.direction,
          type: r.type,
          text: r.text,
          created_at: new Date(fakeMsgClock).toISOString(),
        });
      }
      return Promise.resolve({ ok: true, status: 201, json: async () => [], headers: noHeaders });
    }
    // GET — مع دعم count=exact + created_at=gte + limit
    let rows = [...fakeMessages];
    const gte = u.searchParams.get('created_at');
    if (gte && gte.startsWith('gte.')) {
      const from = gte.slice(4);
      rows = rows.filter((r) => r.created_at >= from);
    }
    const total = rows.length;
    rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    const limit = Number(u.searchParams.get('limit') || 200);
    rows = rows.slice(0, limit);
    const wantCount = ((opts && opts.headers && opts.headers.Prefer) || '').includes('count=exact');
    const range = wantCount ? (total > 0 ? `0-${Math.min(rows.length, total) - 1}/${total}` : '*/0') : null;
    return Promise.resolve({
      ok: true, status: 200, json: async () => rows,
      headers: { get: (n) => (String(n).toLowerCase() === 'content-range' ? range : null) },
    });
  }
  if (table === 'bot_settings') {
    if (method === 'POST') {
      const rows = JSON.parse(opts.body);
      for (const r of rows) {
        const id = r.id == null ? 1 : r.id;
        const cur = fakeSettingsRows[id] || {};
        if (r.paused !== undefined) cur.paused = r.paused;
        if (r.replies !== undefined) cur.replies = r.replies;
        fakeSettingsRows[id] = cur;
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => [], headers: noHeaders });
    }
    const idEq = u.searchParams.get('id');
    const wantId = idEq && idEq.startsWith('eq.') ? Number(idEq.slice(3)) : null;
    const ids = wantId != null ? [wantId] : Object.keys(fakeSettingsRows).map(Number);
    const rows = ids.filter((id) => fakeSettingsRows[id]).map((id) => ({
      id, paused: !!fakeSettingsRows[id].paused, replies: fakeSettingsRows[id].replies ?? null,
    }));
    return Promise.resolve({ ok: true, status: 200, json: async () => rows, headers: noHeaders });
  }
  if (table === 'bot_customer_codes') {
    // (v1.5.7) شفرة العميل — GET بـ phone_hash=eq. + POST (409 عند التصادم)
    if (method === 'POST') {
      const rows = JSON.parse(opts.body);
      const out = [];
      for (const r of rows) {
        if (fakeCustomerCodes.some((c) => c.phone_hash === r.phone_hash || c.code === r.code)) {
          return Promise.resolve({ ok: false, status: 409, json: async () => ({ message: 'duplicate' }), headers: noHeaders });
        }
        const row = { phone_hash: r.phone_hash, code: r.code, created_at: new Date().toISOString() };
        fakeCustomerCodes.push(row);
        out.push(row);
      }
      return Promise.resolve({ ok: true, status: 201, json: async () => out, headers: noHeaders });
    }
    let rows = [...fakeCustomerCodes];
    const hashEq = u.searchParams.get('phone_hash');
    if (hashEq && hashEq.startsWith('eq.')) rows = rows.filter((r) => r.phone_hash === decodeURIComponent(hashEq.slice(3)));
    return Promise.resolve({ ok: true, status: 200, json: async () => rows, headers: noHeaders });
  }
  if (table === 'affiliate_clicks') {
    // GET — مع دعم ref_code=eq. + limit، الأحدث أولاً
    let rows = [...fakeClicks];
    const refEq = u.searchParams.get('ref_code');
    if (refEq && refEq.startsWith('eq.')) rows = rows.filter((r) => r.ref_code === decodeURIComponent(refEq.slice(3)));
    rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    const limit = Number(u.searchParams.get('limit') || 100);
    rows = rows.slice(0, limit);
    return Promise.resolve({ ok: true, status: 200, json: async () => rows, headers: noHeaders });
  }
  return null;
}
// (C1 — دخول اللوحة) حساب مدير وهمي للاختبارات بس — أبداً مش قيمة حقيقية.
const TEST_ADMIN_LOGIN_ID = 'testadmin';
const TEST_ADMIN_PASSWORD = 'test-admin-pass';
function fakeRpc(fn, body) {
  if (fn === 'admin_login') {
    // نفس عقد RPC الحقيقي: بيرجع نص 'ok' أو 'wrong_password'
    return body.p_login_id === TEST_ADMIN_LOGIN_ID && body.p_password_hash === sha256Hex(TEST_ADMIN_PASSWORD)
      ? 'ok' : 'wrong_password';
  }
  if (fn === 'request_phone_code') {
    const rows = [...fakeDb.values()].filter((r) => r.phone === body.p_phone && Date.now() - r.createdAt < 3600_000);
    if (rows.length >= 3) return 'rate_limited';
    fakeDb.set(body.p_phone + ':' + Date.now(), {
      phone: body.p_phone, hash: body.p_code_hash,
      createdAt: Date.now(), expiresAt: Date.now() + 600_000, attempts: 0, used: false,
    });
    return 'ok';
  }
  if (fn === 'verify_phone_code') {
    const rows = [...fakeDb.values()].filter((r) => r.phone === body.p_phone && !r.used)
      .sort((a, b) => b.createdAt - a.createdAt);
    const row = rows[0];
    if (!row) return 'not_found';
    if (Date.now() > row.expiresAt) return 'expired';
    if (row.attempts >= 5) return 'too_many_attempts';
    if (row.hash === body.p_code_hash) {
      for (const r of fakeDb.values()) if (r.phone === body.p_phone) r.used = true;
      return 'ok';
    }
    row.attempts += 1;
    return row.attempts >= 5 ? 'too_many_attempts' : 'wrong_code';
  }
  return 'invalid';
}

// ── مرسل واتساب وهمي (بيلتقط الرسايل بدل الإرسال الحقيقي) ────────────────
const sent = [];
const eventLog = []; // (v1.5.7) ترتيب الأحداث: composing → read → sent
async function mockSender(jid, body) {
  sent.push({ jid, body });
  eventLog.push({ kind: 'sent', jid });
  return { mock: true };
}
setWhatsAppSender(mockSender);

// ── (v1.5.7) presence + قراءة وهمية + تأخير بشري سريع بالاختبارات ────────
const presenceEvents = []; // {jid, presence}
const readEvents = []; // {jid, key}
setPresenceSender(async (jid, presence) => {
  presenceEvents.push({ jid, presence });
  eventLog.push({ kind: 'presence', presence, jid });
});
setReadSender(async (jid, key) => {
  readEvents.push({ jid, key });
  eventLog.push({ kind: 'read', jid });
});
setHumanDelayMs(5, 15); // سريع عشان باقي الاختبارات ما تبطّأ — السلوك الحقيقي باختبار مخصص

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✅ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ❌ ${name}: ${e.message}`);
  }
}

(async () => {
  console.log('— بوت واتساب (Baileys): الاختبارات —\n');
  globalThis.fetch = fakeSupabase;

  // ── العقل (منقول من بوت Cloud API) ──
  await check('التحية (v1.5.7): ترحيب احترافي قصير «تفضل، ماذا تريد؟» — بدون قائمة كتب أو أسعار', async () => {
    const r = await buildReply('مرحبا', 't-greet');
    assert.ok(r.includes('د. صلاح زعرب'), 'لا يوجد اسم المتجر');
    assert.ok(r.includes('ماذا تريد'), `الترحيب لازم يسأل «ماذا تريد»: ${r}`);
    assert.ok(!r.includes('شيكل'), 'الترحيب لازم ما يذكر أي سعر');
    assert.ok(!r.includes('فإنك بأعيننا'), 'الترحيب لازم ما يسرد الكتب');
    assert.ok(!r.includes('1. ') || !r.includes('7. '), 'الترحيب لازم ما يعرض قائمة مرقمة');
  });

  await check('التحية (السلام عليكم) → نفس الترحيب الاحترافي', async () => {
    const r = await buildReply('السلام عليكم', 't-salam');
    assert.ok(r.includes('د. صلاح زعرب'));
  });

  await check('«كم سعر كتاب فإنك بأعيننا» → 7 شيكل بالظبط', async () => {
    const r = await buildReply('كم سعر كتاب فإنك بأعيننا', 't-price');
    assert.ok(r.includes('7 شيكل'), `الرد: ${r}`);
  });

  await check('سعر كل كتاب من الكتالوج (7 كتب)', async () => {
    for (const b of REPLIES.books) {
      const r = await buildReply(`كم سعر ${b.title}`, `t-p-${b.n}`);
      assert.ok(r.includes(`${b.price} شيكل`), `${b.title}: الرد ${r.slice(0, 80)}`);
    }
  });

  await check('اختيار كتاب برقم (3) → ملامح غزة 10 شيكل', async () => {
    const r = await buildReply('3', 't-num');
    assert.ok(r.includes('ملامح غزة') && r.includes('10 شيكل'));
  });

  await check('«كيف أطلب» → خطوات الشراء + رقم الدفع 0599624258', async () => {
    const r = await buildReply('كيف أطلب', 't-buy');
    assert.ok(r.includes('0599624258'), 'لا يوجد رقم الدفع');
    assert.ok(r.includes('جوال باي'), 'لا يوجد جوال باي');
  });

  await check('«كوبون» → SALAH + 20%', async () => {
    const r = await buildReply('عندكم كوبون؟', 't-coupon');
    assert.ok(r.includes('SALAH'), 'لا يوجد SALAH');
    assert.ok(r.includes('20%'), 'لا يوجد 20%');
  });

  await check('قائمة الكتب → 7 كتب بأسعارها', async () => {
    const r = await buildReply('الكتب', 't-list');
    assert.ok(r.includes('فإنك بأعيننا') && r.includes('مقبرة القرارات الصغيرة'));
    assert.ok(r.includes('7 شيكل') && r.includes('3 شيكل'));
  });

  await check('سؤال عن كتاب وهمي → رد صادق بدون سعر مخترع', async () => {
    const r = await buildReply('كم سعر كتاب السحر الأسود', 't-fake');
    assert.ok(r.length > 10, 'رد فارغ');
    assertNoInventedPrice(r, 'كتاب وهمي');
    assert.ok(!r.includes('السحر الأسود'), 'البوت اخترع الكتاب الوهمي كأنه موجود');
  });

  await check('كلام مش مفهوم → رد مهذب بدون سعر مخترع', async () => {
    const r = await buildReply('اسدفغ خبص بلا معنى', 't-gib');
    assert.ok(r.length > 10, 'رد فارغ');
    assertNoInventedPrice(r, 'كلام مش مفهوم');
  });

  await check('رسالة غير نصية (صورة) → تأكيد وصول الصورة', async () => {
    const r = buildNonTextReply('image');
    assert.ok(r.includes('الصورة'), 'لا يوجد تأكيد للصورة');
  });

  await check('رسالة غير نصية (صوتية) → رد مهذب يطلب الكتابة', async () => {
    const r = buildNonTextReply('audio');
    assert.ok(r.includes('الكتب'), 'لا يوجد توجيه للكتابة');
  });

  await check('اتساق الكتالوج: كل كتاب وسعره موجودين في حقائق الذكاء الاصطناعي', async () => {
    for (const b of REPLIES.books) {
      assert.ok(REPLIES.ai.facts.includes(b.title), `الكتاب ${b.title} مش في الحقائق`);
      assert.ok(REPLIES.ai.facts.includes(`${b.price} شيكل`), `سعر ${b.title} مش في الحقائق`);
    }
    assert.ok(REPLIES.ai.facts.includes('SALAH') && REPLIES.ai.facts.includes('0599624258'));
  });

  await check('رابط المتجر الجديد في الردود والحقائق (salahzarab.com)', async () => {
    const r = await buildReply('رابط المتجر', 't-url');
    assert.ok(r.includes('https://salahzarab.com/'), `الرد: ${r}`);
    assert.ok(REPLIES.ai.facts.includes('https://salahzarab.com/'));
    assert.ok(!r.includes('salahzarabstore.com'), 'لسا في رابط قديم بالرد');
  });

  await check('الذكاء الاصطناعي: المسار كامل مع رد محاكى (mock) — يرجع الرد السليم', async () => {
    const saved = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, text: async () => 'أهلاً فيك! عندنا كتاب «وجدت نفسي» بسعر 8 شيكل، وكتاب «فإنك بأعيننا» بسعر 7 شيكل. شو بتحب تشوف؟' });
    try {
      const r = await askAI('شو عندكم كتب؟');
      assert.ok(r && r.includes('8 شيكل'), `الرد: ${r}`);
    } finally {
      globalThis.fetch = saved;
    }
  });

  await check('الحارس: رد فيه سعر مخترع (25 شيكل) → مرفوض ويرجع null', async () => {
    const saved = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, text: async () => 'عندنا كتاب جديد بسعر 25 شيكل!' });
    try {
      const r = await askAI('شو عندكم جديد؟');
      assert.strictEqual(r, null, `الحارس ما رفض السعر المخترع: ${r}`);
    } finally {
      globalThis.fetch = saved;
    }
  });

  await check('الذكاء الاصطناعي حي (مكالمة حقيقية — Pollinations)', async () => {
    let probe;
    try {
      probe = await realFetch('https://text.pollinations.ai/' + encodeURIComponent('قل مرحبا بالعربي فقط.'));
    } catch (e) {
      // الشبكة من هاد الجهاز ما وصلت لـ Pollinations هالمرة — مش خطأ بالكود
      console.log(`     (متخطاة — ما قدرت أوصل لـ Pollinations: ${e.message})`);
      return;
    }
    if (!probe.ok) {
      const body = await probe.text();
      console.log(`     (متخطاة — Pollinations رجع ${probe.status}: ${body.slice(0, 80)} — حد يومي على IP الجهاز، بيرجع 00:00 UTC)`);
      return;
    }
    const r = await askAI('شو عندكم كتب عن تطوير الذات؟');
    assert.ok(r && r.length > 10, 'لا يوجد رد من الذكاء الاصطناعي');
    assert.ok(r.length <= REPLIES.ai.max_reply_chars + 5, `الرد طويل جداً: ${r.length}`);
    assertNoInventedPrice(r, 'الذكاء الاصطناعي');
    console.log(`     (رد الذكاء: ${r.slice(0, 100)}...)`);
  });

  // ── الأرقام ──
  await check('normalizePhone: كل الصيغ الفلسطينية → +9705…', async () => {
    assert.strictEqual(normalizePhone('0595094659'), '+970595094659');
    assert.strictEqual(normalizePhone('+970595094659'), '+970595094659');
    assert.strictEqual(normalizePhone('970595094659'), '+970595094659');
    assert.strictEqual(normalizePhone('00970595094659'), '+970595094659');
    assert.strictEqual(normalizePhone('05 950 94659'), '+970595094659');
    assert.strictEqual(normalizePhone('12345'), null);
    assert.strictEqual(normalizePhone('+972599999999'), null);
  });

  await check('normalizePhoneToJid: رقم → JID واتساب', async () => {
    assert.strictEqual(normalizePhoneToJid('0595094659'), '970595094659@s.whatsapp.net');
    assert.strictEqual(normalizePhoneToJid('12345'), null);
  });

  // ── توجيه الرسايل الواردة (Baileys) ──
  await check('واردة نصية «مرحبا» → الترحيب بيتبعت للمرسل', async () => {
    sent.length = 0;
    await handleIncoming({ key: { remoteJid: '970599000001@s.whatsapp.net', fromMe: false }, message: { conversation: 'مرحبا' } });
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].jid, '970599000001@s.whatsapp.net');
    assert.ok(sent[0].body.includes('د. صلاح زعرب'));
  });

  await check('صورة مع تعليق سعر → رد السعر الصحيح', async () => {
    sent.length = 0;
    await handleIncoming({ key: { remoteJid: '970599000002@s.whatsapp.net', fromMe: false }, message: { imageMessage: { caption: 'كم سعر كتاب فإنك بأعيننا' } } });
    assert.strictEqual(sent.length, 1);
    assert.ok(sent[0].body.includes('7 شيكل'), `الرد: ${sent[0].body}`);
  });

  await check('صورة بدون تعليق → تأكيد وصول الصورة', async () => {
    sent.length = 0;
    await handleIncoming({ key: { remoteJid: '970599000003@s.whatsapp.net', fromMe: false }, message: { imageMessage: {} } });
    assert.strictEqual(sent.length, 1);
    assert.ok(sent[0].body.includes('الصورة'));
  });

  await check('رسالة صوتية → رد مهذب يطلب الكتابة', async () => {
    sent.length = 0;
    await handleIncoming({ key: { remoteJid: '970599000004@s.whatsapp.net', fromMe: false }, message: { audioMessage: {} } });
    assert.strictEqual(sent.length, 1);
    assert.ok(sent[0].body.includes('الكتب'));
  });

  await check('رسالة مجموعة + رسالة من نفسي + ستوري → ما في رد', async () => {
    sent.length = 0;
    await handleIncoming({ key: { remoteJid: '12345@g.us', fromMe: false }, message: { conversation: 'مرحبا' } });
    await handleIncoming({ key: { remoteJid: '970599000005@s.whatsapp.net', fromMe: true }, message: { conversation: 'مرحبا' } });
    await handleIncoming({ key: { remoteJid: 'status@broadcast', fromMe: false }, message: { conversation: 'مرحبا' } });
    assert.strictEqual(sent.length, 0, `لازم صفر ردود، وصل ${sent.length}`);
  });

  // ── إرسال كود الدخول ──
  await check('sendWhatsAppCode: بيبعت نص الكود للـ JID الصحيح', async () => {
    sent.length = 0;
    await sendWhatsAppCode('0595094659', '123456');
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].jid, '970595094659@s.whatsapp.net');
    assert.ok(sent[0].body.includes('123456'), `النص: ${sent[0].body}`);
    assert.ok(sent[0].body.includes('متجر د. صلاح زعرب'));
    assert.strictEqual(sent[0].body, CODE_TEXT('123456'));
  });

  await check('sendWhatsAppCode: رقم مش فلسطيني → خطأ not_on_whatsapp', async () => {
    await assert.rejects(sendWhatsAppCode('12345', '123456'), (e) => e.code === 'not_on_whatsapp');
  });

  // ── HTTP: تدفق الأكواد كامل (mock) ──
  await check('HTTP: /send-code + /verify-code — تدفق كامل بالكود الصحيح والغلط', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const badPhone = await botFetch(`${base}/send-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '12345' }) });
      assert.strictEqual(badPhone.status, 400);
      assert.strictEqual((await badPhone.json()).reason, 'invalid_phone');

      sent.length = 0;
      const sendRes = await botFetch(`${base}/send-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '0591234567' }) });
      const sendBody = await sendRes.json();
      assert.strictEqual(sendRes.status, 200, `send-code: ${JSON.stringify(sendBody)}`);
      assert.strictEqual(sendBody.ok, true);
      assert.strictEqual(sendBody.expiresInSeconds, 600);
      assert.strictEqual(sent.length, 1, 'لازم رسالة واتساب واحدة تنبعت');
      assert.strictEqual(sent[0].jid, '970591234567@s.whatsapp.net');
      const code = sent[0].body.match(/(\d{6})/)[1];
      assert.ok(/^\d{6}$/.test(code), `الكود: ${code}`);

      const wrongRes = await botFetch(`${base}/verify-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '0591234567', code: '000000' }) });
      assert.strictEqual(wrongRes.status, 400);
      assert.strictEqual((await wrongRes.json()).reason, 'wrong_code');

      const okRes = await botFetch(`${base}/verify-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '0591234567', code }) });
      assert.strictEqual(okRes.status, 200, `verify: ${JSON.stringify(await okRes.clone().json())}`);
      assert.strictEqual((await okRes.json()).ok, true);

      const shortRes = await botFetch(`${base}/verify-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '0591234567', code: '123' }) });
      assert.strictEqual(shortRes.status, 400);
      assert.strictEqual((await shortRes.json()).reason, 'invalid_code');
    } finally {
      srv.close();
    }
  });

  // ── HTTP: الصحة وصفحة QR ──
  await check('HTTP: / و /health و /status بيردوا 200', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const root = await botFetch(`${base}/`);
      assert.ok(root.ok);
      const health = await botFetch(`${base}/health`);
      const h = await health.json();
      assert.strictEqual(health.status, 200);
      assert.strictEqual(h.service, 'whatsapp-web-bot');
      assert.ok('state' in h, 'health لازم فيه حالة الواتساب');
      const status = await botFetch(`${base}/status`);
      assert.strictEqual(status.status, 200);
      const st = await status.json();
      assert.strictEqual(st.mode, 'live');
      assert.strictEqual(typeof st.connected, 'boolean');
    } finally {
      srv.close();
    }
  });

  await check('HTTP: /qr بتعرض صفحة عربية + /qr.png بيرجع 404 بدون QR و 200 مع QR', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const qrFile = path.join(__dirname, 'qr.png');
    try {
      // بدون ملف QR
      if (fs.existsSync(qrFile)) fs.rmSync(qrFile);
      const page1 = await botFetch(`${base}/qr`);
      const html1 = await page1.text();
      assert.strictEqual(page1.status, 200);
      assert.ok(html1.includes('QR') || html1.includes('كود'), 'صفحة QR لازم تذكر الكود');
      const png404 = await botFetch(`${base}/qr.png`);
      assert.strictEqual(png404.status, 404);

      // مع ملف QR وهمي (PNG 1×1)
      const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
      fs.writeFileSync(qrFile, tinyPng);
      const page2 = await botFetch(`${base}/qr`);
      const html2 = await page2.text();
      assert.ok(html2.includes('/qr.png'), 'الصفحة لازم تعرض صورة QR');
      assert.ok(html2.includes('امسح'), 'الصفحة لازم تقول امسح الكود');
      const png200 = await botFetch(`${base}/qr.png`);
      assert.strictEqual(png200.status, 200);
      assert.ok(String(png200.headers.get('content-type') || '').includes('image/png'));
      const buf = Buffer.from(await png200.arrayBuffer());
      assert.ok(buf.equals(tinyPng), 'محتوى PNG لازم يطابق الملف');
    } finally {
      if (fs.existsSync(qrFile)) fs.rmSync(qrFile);
      srv.close();
    }
  });

  // ── HTTP: كود الربط برقم الهاتف (/pair) ──
  await check('HTTP: /pair — كود ربط 8 أحرف + /status بيشمل الكود + /qr لسا شغال', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const qrFile = path.join(__dirname, 'qr.png');
    try {
      // بدون بديل وبدون سوكيت (الاختبارات ما بتشغّل واتساب) → 503 واضح
      const noSock = await botFetch(`${base}/pair?format=json`);
      assert.strictEqual(noSock.status, 503);
      assert.strictEqual((await noSock.json()).reason, 'whatsapp_starting');

      // بديل وهمي ثابت للاختبار
      setPairingCodeRequester(async () => 'ABCDEFGH');
      const pairRes = await botFetch(`${base}/pair?format=json`);
      assert.strictEqual(pairRes.status, 200);
      const pairBody = await pairRes.json();
      assert.strictEqual(pairBody.ok, true);
      assert.strictEqual(pairBody.pairingCode, 'ABCDEFGH');
      assert.ok(pairBody.pairingCodeAt, 'لازم pairingCodeAt');

      // (قفل C1) /status مفتوح بدون رمز، فما لازم يسرّب كود الربط أبداً —
      // الكود بيتاخد بس من /pair المقفول (فوق). قبل القفل كان /status
      // يشمل الكود، وهاد كان يخلي قفل /pair بلا معنى.
      const statusRes = await botFetch(`${base}/status`);
      const st = await statusRes.json();
      assert.strictEqual(st.pairingCode, undefined, '/status ما لازم يشمل كود الربط');
      assert.strictEqual(st.pairingCodeAt, undefined, '/status ما لازم يشمل وقت الكود');

      // صفحة HTML بتعرض الكود وخطوات الربط
      const page = await botFetch(`${base}/pair`);
      const html = await page.text();
      assert.strictEqual(page.status, 200);
      assert.ok(html.includes('ABCD EFGH'), 'الصفحة لازم تعرض الكود مجموعتين');
      assert.ok(html.includes('الأجهزة المرتبطة'), 'الصفحة لازم فيها خطوات الربط');
      assert.ok(html.includes('الربط برقم الهاتف بدلاً من ذلك'), 'الصفحة لازم فيها اسم زر واتساب');

      // /qr لسا شغالة وبتشاور على /pair وبتعرض الكود الحالي
      const qrPage = await botFetch(`${base}/qr`);
      const qrHtml = await qrPage.text();
      assert.strictEqual(qrPage.status, 200);
      assert.ok(qrHtml.includes('/pair'), 'صفحة QR لازم تشاور على كود الربط');
      assert.ok(qrHtml.includes('ABCD EFGH'), 'صفحة QR لازم تعرض الكود الحالي');

      // توليد كود وهمي: 8 أحرف من مجموعة كروكفورد (بدون حروف ملتبسة)
      for (let i = 0; i < 5; i++) {
        const c = generatePairingCode();
        assert.ok(/^[A-HJ-KM-NP-TV-Z2-9]{8}$/.test(c), `كود وهمي غلط: ${c}`);
      }
      // requestPairingCode المباشرة مع البديل الوهمي
      const direct = await requestPairingCode();
      assert.strictEqual(direct.pairingCode, 'ABCDEFGH');
    } finally {
      setPairingCodeRequester(null);
      if (fs.existsSync(qrFile)) fs.rmSync(qrFile);
      srv.close();
    }
  });

  // ── قفل اللوحة (C1 — تدقيق 2026-12-01) ──
  await check('قفل اللوحة: بدون رمز → 401 على كل المسارات المقفولة، وبرمز غلط → 401، وبرمز صح → 200', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const qrFile = path.join(__dirname, 'qr.png');
    try {
      const gated = [
        '/conversations', '/config', '/pause', '/qr', '/pair?format=json',
        '/bot-state', '/referrals', '/book-requests', '/appointments',
        '/maintenance', '/purchases',
      ];
      for (const p of gated) {
        const noToken = await realFetch(`${base}${p}`);
        assert.strictEqual(noToken.status, 401, `${p} بدون رمز لازم 401 (وصل ${noToken.status})`);
        const noBody = await noToken.json();
        assert.strictEqual(noBody.reason, 'unauthorized');
        const wrong = await realFetch(`${base}${p}`, { headers: { Authorization: 'Bearer wrong-token' } });
        assert.strictEqual(wrong.status, 401, `${p} برمز غلط لازم 401`);
      }
      // POST مقفولة كمان — بدون رمز ما بتوصل للمعالج أبداً
      for (const p of ['/pause', '/test-chat']) {
        const r = await realFetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'مرحبا' }) });
        assert.strictEqual(r.status, 401, `POST ${p} بدون رمز لازم 401`);
      }
      // /send-code مفتوح عمداً (دخول الهاتف من المتجر بيناديه بدون رمز) —
      // رقم غلط بيرجع 400 من المعالج مش 401 من القفل
      const sendBad = await realFetch(`${base}/send-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '12345' }) });
      assert.strictEqual(sendBad.status, 400, '/send-code بدون رمز لازم يوصل للمعالج (400 مش 401)');
      // /qr.png بدون رمز → 401 مش 404 (القفل قبل المعالج)
      const png = await realFetch(`${base}/qr.png`);
      assert.strictEqual(png.status, 401, '/qr.png بدون رمز لازم 401');
      // برمز صح → 200 على مسار قراءة
      const ok = await botFetch(`${base}/bot-state`);
      assert.strictEqual(ok.status, 200);
      assert.strictEqual((await ok.json()).ok, true);
      // /health و /status مفتوحان بدون رمز
      assert.strictEqual((await realFetch(`${base}/health`)).status, 200);
      assert.strictEqual((await realFetch(`${base}/status`)).status, 200);
      // /verify-code مفتوح بدون رمز (دخول الزبون من المتجر) — رقم غلط
      // بيرجع 400 من المعالج مش 401 من القفل
      const badPhone = await realFetch(`${base}/verify-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '12345', code: '123456' }) });
      assert.strictEqual(badPhone.status, 400, '/verify-code بدون رمز لازم يوصل للمعالج (400 مش 401)');
    } finally {
      if (fs.existsSync(qrFile)) fs.rmSync(qrFile);
      srv.close();
    }
  });

  await check('قفل اللوحة: بدون PANEL_TOKEN مضبوط → 503 (مقفول مش مفتوح)', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const saved = process.env.PANEL_TOKEN;
    try {
      delete process.env.PANEL_TOKEN;
      const r = await realFetch(`${base}/bot-state`);
      assert.strictEqual(r.status, 503, 'بدون رمز مضبوط لازم 503 مش 200');
      assert.strictEqual((await r.json()).reason, 'panel_auth_not_configured');
      // والمسارات المفتوحة بتضل شغالة
      assert.strictEqual((await realFetch(`${base}/health`)).status, 200);
    } finally {
      process.env.PANEL_TOKEN = saved;
      srv.close();
    }
  });

  await check('دخول اللوحة بحساب المدير: رمز جلسة صالح 24 ساعة، وغلط/منتهي → 401', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      clearAllPanelLoginAttempts();
      // دخول صحيح → رمز جلسة
      const login = await realFetch(`${base}/panel-login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ loginId: TEST_ADMIN_LOGIN_ID, password: TEST_ADMIN_PASSWORD }) });
      assert.strictEqual(login.status, 200, `دخول صحيح لازم 200 (وصل ${login.status})`);
      const loginBody = await login.json();
      assert.strictEqual(loginBody.ok, true);
      assert.ok(typeof loginBody.token === 'string' && loginBody.token.length >= 32, 'ما رجع رمز جلسة');
      assert.strictEqual(loginBody.expiresInSeconds, 24 * 3600, 'صلاحية الجلسة لازم 24 ساعة');
      const tok = loginBody.token;
      // رمز الجلسة بيفتح المسارات المقفولة
      for (const p of ['/conversations', '/bot-state']) {
        const r = await realFetch(`${base}${p}`, { headers: { Authorization: 'Bearer ' + tok } });
        assert.strictEqual(r.status, 200, `${p} برمز جلسة لازم 200`);
      }
      const qr = await realFetch(`${base}/qr`, { headers: { Authorization: 'Bearer ' + tok } });
      assert.ok([200, 404].includes(qr.status), `/qr برمز جلسة لازم يوصل للمعالج (وصل ${qr.status})`);
      // كلمة مرور غلط → 401 بنفس رسالة اسم الدخول المش موجود (بلا تسريب)
      const wrong = await realFetch(`${base}/panel-login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ loginId: TEST_ADMIN_LOGIN_ID, password: 'غلط' }) });
      assert.strictEqual(wrong.status, 401);
      const wrongBody = await wrong.json();
      const unknown = await realFetch(`${base}/panel-login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ loginId: 'nobodyhere', password: 'غلط' }) });
      assert.strictEqual(unknown.status, 401);
      assert.strictEqual((await unknown.json()).error, wrongBody.error, 'رسالة الغلط لازم وحدة لاسم مش موجود وكلمة غلط');
      // بيانات ناقصة → 400
      const empty = await realFetch(`${base}/panel-login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ loginId: TEST_ADMIN_LOGIN_ID }) });
      assert.strictEqual(empty.status, 400);
      // الرمز المنتهي → 401 (TTL قصير للاختبار)
      setPanelTokenTtlMs(100);
      const short = await realFetch(`${base}/panel-login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ loginId: TEST_ADMIN_LOGIN_ID, password: TEST_ADMIN_PASSWORD }) });
      assert.strictEqual(short.status, 200);
      const shortTok = (await short.json()).token;
      assert.strictEqual((await realFetch(`${base}/bot-state`, { headers: { Authorization: 'Bearer ' + shortTok } })).status, 200);
      await new Promise((r) => setTimeout(r, 200));
      assert.strictEqual((await realFetch(`${base}/bot-state`, { headers: { Authorization: 'Bearer ' + shortTok } })).status, 401, 'رمز جلسة منتهي لازم 401');
      setPanelTokenTtlMs(24 * 3600 * 1000);
      // والرمز الثابت (PANEL_TOKEN) لسا شغال
      assert.strictEqual((await botFetch(`${base}/bot-state`)).status, 200);
    } finally {
      setPanelTokenTtlMs(24 * 3600 * 1000);
      clearAllPanelLoginAttempts();
      srv.close();
    }
  });

  await check('دخول اللوحة: حد المحاولات (5/15 دقيقة) + حفظ رمز الجلسة وإعادة تحميله', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      clearAllPanelLoginAttempts();
      // 5 محاولات غلط → 401، السادسة → 429
      for (let i = 0; i < 5; i++) {
        const r = await realFetch(`${base}/panel-login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ loginId: TEST_ADMIN_LOGIN_ID, password: 'غلط' }) });
        assert.strictEqual(r.status, 401, `المحاولة الغلط ${i + 1} لازم 401`);
      }
      const sixth = await realFetch(`${base}/panel-login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ loginId: TEST_ADMIN_LOGIN_ID, password: 'غلط' }) });
      assert.strictEqual(sixth.status, 429, 'المحاولة السادسة لازم 429');
      assert.strictEqual((await sixth.json()).reason, 'rate_limited');
      // حتى كلمة صح ما بتدخل وهي مقفولة
      const correctBlocked = await realFetch(`${base}/panel-login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ loginId: TEST_ADMIN_LOGIN_ID, password: TEST_ADMIN_PASSWORD }) });
      assert.strictEqual(correctBlocked.status, 429, 'كلمة صح وهي مقفولة لازم 429');
      clearPanelLoginFailures(TEST_ADMIN_LOGIN_ID);
      // دخول صحيح بعد التصفير → رمز جلسة
      const login = await realFetch(`${base}/panel-login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ loginId: TEST_ADMIN_LOGIN_ID, password: TEST_ADMIN_PASSWORD }) });
      assert.strictEqual(login.status, 200);
      const tok = (await login.json()).token;
      assert.strictEqual((await realFetch(`${base}/bot-state`, { headers: { Authorization: 'Bearer ' + tok } })).status, 200);
      // الحفظ: صف bot_settings id=2 فيه هاش الرمز بس — مش الرمز نفسه
      const savedRow = fakeSettingsRows[2];
      assert.ok(savedRow && savedRow.replies && Array.isArray(savedRow.replies.panel_tokens), 'رمز الجلسة ما انحفظ بصف id=2');
      const entry = savedRow.replies.panel_tokens.find((t) => t.hash === sha256Hex(tok));
      assert.ok(entry, 'هاش الرمز مش موجود بالحفظ');
      assert.ok(!JSON.stringify(savedRow.replies).includes(tok), 'الرمز نفسه انحفظ بقاعدة البيانات!');
      // إعادة التحميل من قاعدة البيانات بعد مسح الذاكرة
      clearIssuedPanelTokens();
      assert.strictEqual((await realFetch(`${base}/bot-state`, { headers: { Authorization: 'Bearer ' + tok } })).status, 401, 'بعد مسح الذاكرة لازم 401 قبل إعادة التحميل');
      const reloaded = await loadPanelTokens();
      assert.strictEqual(reloaded.ok, true);
      assert.ok(reloaded.count >= 1, 'إعادة التحميل ما رجعت رموز');
      assert.strictEqual((await realFetch(`${base}/bot-state`, { headers: { Authorization: 'Bearer ' + tok } })).status, 200, 'بعد إعادة التحميل لازم 200');
    } finally {
      clearAllPanelLoginAttempts();
      srv.close();
    }
  });

  await check('قفل اللوحة + CORS: أصل غريب ما بياخد سماح، وأصل المتجر و localhost بياخدوا', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      // preflight من أصل غريب → 204 بدون Access-Control-Allow-Origin
      const evil = await realFetch(`${base}/bot-state`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example.com', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' } });
      assert.strictEqual(evil.headers.get('access-control-allow-origin'), null, 'أصل غريب ما لازم ياخد سماح CORS');
      // GET عادي من أصل غريب → بلا ترويسة سماح (المتصفح بيحجب الرد)
      const evilGet = await realFetch(`${base}/status`, { headers: { Origin: 'https://evil.example.com' } });
      assert.strictEqual(evilGet.headers.get('access-control-allow-origin'), null);
      // أصل المتجر → مسموح
      const store = await realFetch(`${base}/status`, { headers: { Origin: 'https://00dust81-hub.github.io' } });
      assert.strictEqual(store.headers.get('access-control-allow-origin'), 'https://00dust81-hub.github.io');
      // localhost → مسموح (للاختبارات)
      const local = await realFetch(`${base}/status`, { headers: { Origin: 'http://localhost:3000' } });
      assert.strictEqual(local.headers.get('access-control-allow-origin'), 'http://localhost:3000');
      // preflight من أصل المتجر → 204 مع السماح
      const storePre = await realFetch(`${base}/bot-state`, { method: 'OPTIONS', headers: { Origin: 'https://00dust81-hub.github.io', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' } });
      assert.strictEqual(storePre.status, 204);
      assert.strictEqual(storePre.headers.get('access-control-allow-origin'), 'https://00dust81-hub.github.io');
    } finally {
      srv.close();
    }
  });

  // ── لوحة التحكم (v1.2.0) ──
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  await check('لوحة التحكم: /test-chat — أول «مرحبا» وتاني مرة → الترحيب الاحترافي، وما بتتسجّل', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const saved = globalThis.fetch;
      // (v1.5.7) التحية بترجع الترحيب الاحترافي «ماذا تريد؟» — الذكاء الوهمي هون
      // احتياطي بس، عشان ما تعتمد على الشبكة لو وصلت رسالة للذكاء
      globalThis.fetch = async (url, opts) => {
        if (typeof url === 'string' && url.includes('text.pollinations.ai')) {
          return { ok: true, text: async () => 'أهلاً فيك مرة تانية! شو بتحب تشوف؟' };
        }
        return fakeSupabase(url, opts);
      };
      try {
        const first = await botFetch(`${base}/test-chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'مرحبا', sessionId: 'panel-t1' }) });
        assert.strictEqual(first.status, 200);
        const f = await first.json();
        assert.ok(f.reply.includes('د. صلاح زعرب'), `الرد الأول: ${f.reply}`);

        // (v1.5.7) تاني «مرحبا» → نفس الترحيب الاحترافي، بلا قائمة كتب أو أسعار
        const second = await botFetch(`${base}/test-chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'مرحبا', sessionId: 'panel-t1' }) });
        const s = await second.json();
        assert.ok(s.reply.includes('ماذا تريد'), `الرد التاني لازم يكون الترحيب الاحترافي: ${s.reply}`);
        assert.ok(!s.reply.includes('شيكل'), 'الترحيب ما لازم يذكر أسعار');

        // جلسة جديدة → الترحيب من جديد
        const fresh = await botFetch(`${base}/test-chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'مرحبا', sessionId: 'panel-t2' }) });
        assert.ok((await fresh.json()).reply.includes('د. صلاح زعرب'));

        // رسالة فاضية → 400
        const empty = await botFetch(`${base}/test-chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '   ', sessionId: 'panel-t1' }) });
        assert.strictEqual(empty.status, 400);

        // /test-chat ما بيسجّل بجدول المحادثات
        const before = fakeMessages.length;
        await botFetch(`${base}/test-chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'الكتب', sessionId: 'panel-t1' }) });
        assert.strictEqual(fakeMessages.length, before, 'محادثة الاختبار لازم ما تتسجّل');
      } finally {
        globalThis.fetch = saved;
      }
    } finally {
      srv.close();
    }
  });

  await check('لوحة التحكم: الرسايل الواردة والردود بتتسجّل بآخر 4 أرقام بس + /conversations مجمّعة', async () => {
    sent.length = 0;
    fakeMessages.length = 0;
    await handleIncoming({ key: { remoteJid: '970599123456@s.whatsapp.net', fromMe: false }, message: { conversation: 'مرحبا' } });
    await handleIncoming({ key: { remoteJid: '970599123456@s.whatsapp.net', fromMe: false }, message: { imageMessage: {} } });
    await sleep(100);
    assert.strictEqual(sent.length, 2, 'لازم ردين (ترحيب + تأكيد صورة)');
    assert.strictEqual(fakeMessages.length, 4, `لازم 4 صفوف مسجلة (وارد+رد ×2)، وصل ${fakeMessages.length}`);
    for (const row of fakeMessages) {
      assert.strictEqual(row.sender_mask, '3456', `القناع لازم يكون 3456، وصل ${row.sender_mask}`);
    }
    const imgRow = fakeMessages.find((r) => r.type === 'image');
    assert.ok(imgRow && imgRow.text.includes('📷 صورة'), 'صورة الوصل لازم تتسجل كنص');

    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const res = await botFetch(`${base}/conversations`);
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.strictEqual(body.conversations.length, 1);
      const c = body.conversations[0];
      assert.strictEqual(c.senderMask, '3456');
      assert.strictEqual(c.messageCount, 4);
      assert.strictEqual(c.messages.length, 4);
      assert.strictEqual(c.messages[0].direction, 'in');
      assert.strictEqual(c.messages[c.messages.length - 1].direction, 'out');
      // الرقم الكامل ما بيظهر بأي مكان بالرد
      assert.ok(!JSON.stringify(body).includes('970599123456'), 'الرقم الكامل ظهر بالرد!');
      assert.ok(!JSON.stringify(body).includes('599123456'), 'جزء من الرقم ظهر بالرد!');
    } finally {
      srv.close();
    }
  });

  await check('لوحة التحكم: الإيقاف المؤقت — الرسالة بتتسجّل بس وما بينرد عليها، والاستئناف بيرجع الرد', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      sent.length = 0;
      fakeMessages.length = 0;
      const p = await botFetch(`${base}/pause`, { method: 'POST' });
      assert.strictEqual(p.status, 200);
      const pb = await p.json();
      assert.strictEqual(pb.paused, true);
      assert.strictEqual(pb.persisted, true, 'الإيقاف لازم ينحفظ بالستب الوهمي');

      await handleIncoming({ key: { remoteJid: '970599777777@s.whatsapp.net', fromMe: false }, message: { conversation: 'الكتب' } });
      await sleep(100);
      assert.strictEqual(sent.length, 0, 'والبوت موقوف ما لازم يرد');
      assert.strictEqual(fakeMessages.length, 1, 'الرسالة لازم تتسجل حتى والبوت موقوف');
      assert.strictEqual(fakeMessages[0].direction, 'in');

      const r = await botFetch(`${base}/resume`, { method: 'POST' });
      assert.strictEqual((await r.json()).paused, false);

      await handleIncoming({ key: { remoteJid: '970599777777@s.whatsapp.net', fromMe: false }, message: { conversation: 'الكتب' } });
      await sleep(100);
      assert.strictEqual(sent.length, 1, 'بعد الاستئناف لازم يرد');
      assert.ok(sent[0].body.includes('فإنك بأعيننا'));
    } finally {
      // لو فشل الاختبار بنص الطريق، رجّع البوت شغال عشان ما يأثر على باقي الاختبارات
      try { await botFetch(`${base}/resume`, { method: 'POST' }); } catch { /* ignore */ }
      srv.close();
    }
  });

  await check('لوحة التحكم: /config — بيرفض الردود الغلط، وبيطبّق الصحيحة فوراً + /reload بيرجعها', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const post = async (body) => botFetch(`${base}/config`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      // جسم مش كائن
      assert.strictEqual((await post({})).status, 400);
      assert.strictEqual((await post({ replies: 'hello' })).status, 400);
      // ترحيب فاضي
      assert.strictEqual((await post({ replies: { greeting: '  ' } })).status, 400);
      // كتب فاضية
      assert.strictEqual((await post({ replies: { greeting: 'هلا', books: [] } })).status, 400);
      // سعر مش رقم
      assert.strictEqual((await post({ replies: { greeting: 'هلا', books: [{ n: 1, title: 'كتاب', price: 'سبعة' }] } })).status, 400);
      // fallback فاضي (بعد الدمج مع الحالي)
      assert.strictEqual((await post({ replies: { greeting: 'هلا', books: [{ n: 1, title: 'كتاب', price: 5 }], replies: { fallback: '   ' } } })).status, 400);

      // صحيح: ترحيب جديد + سعر جديد لكتاب 1
      const good = {
        greeting: 'أهلاً فيك بمتجرنا الجديد 🌿',
        books: REPLIES.books.map((b) => (b.n === 1 ? { ...b, price: 9 } : b)),
        replies: { fallback: 'ما فهمت — اكتب «الكتب».' },
      };
      const okRes = await post({ replies: good });
      assert.strictEqual(okRes.status, 200);
      const okBody = await okRes.json();
      assert.strictEqual(okBody.ok, true);
      assert.strictEqual(okBody.persisted, true);

      // الترحيب الجديد شغال فوراً بمحادثة الاختبار
      const t = await botFetch(`${base}/test-chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'مرحبا', sessionId: 'panel-cfg' }) });
      assert.ok((await t.json()).reply.includes('متجرنا الجديد'));

      // السعر الجديد شغال + حقائق الذكاء اتزامنت
      const pr = await botFetch(`${base}/test-chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'كم سعر كتاب فإنك بأعيننا', sessionId: 'panel-cfg2' }) });
      assert.ok((await pr.json()).reply.includes('9 شيكل'));

      // /config بيرجع الردود الفعّالة
      const cfg = await botFetch(`${base}/config`);
      const cfgBody = await cfg.json();
      assert.strictEqual(cfgBody.replies.greeting, 'أهلاً فيك بمتجرنا الجديد 🌿');
      assert.ok(cfgBody.replies.ai.facts.includes('9 شيكل'), 'حقائق الذكاء لازم تتزامن مع السعر الجديد');

      // /reload بيقرا من الستب الوهمي وبيضل الترحيب الجديد
      const rel = await botFetch(`${base}/reload`, { method: 'POST' });
      assert.strictEqual((await rel.json()).reloaded, true);
      const cfg2 = await botFetch(`${base}/config`);
      assert.strictEqual((await cfg2.json()).replies.greeting, 'أهلاً فيك بمتجرنا الجديد 🌿');

      // رجّع الردود الأصلية عشان ما تأثر على باقي الاختبارات
      const back = await post({ replies: JSON.parse(JSON.stringify(REPLIES)) });
      assert.strictEqual(back.status, 200);
    } finally {
      srv.close();
    }
  });

  await check('لوحة التحكم: /bot-state — الحالة + رسايل اليوم', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const res = await botFetch(`${base}/bot-state`);
      assert.strictEqual(res.status, 200);
      const b = await res.json();
      assert.strictEqual(b.ok, true);
      assert.strictEqual(typeof b.connected, 'boolean');
      assert.strictEqual(typeof b.paused, 'boolean');
      assert.strictEqual(typeof b.uptimeSec, 'number');
      assert.ok(Number.isInteger(b.messagesToday), `messagesToday لازم يكون رقم: ${b.messagesToday}`);
      assert.strictEqual(b.mode, 'live');
    } finally {
      srv.close();
    }
  });

  await check('لوحة التحكم: /stop — بدون تأكيد بيرفض، ومع التأكيد بيفصل الجلسة', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const authDir = path.join(__dirname, 'auth_info_test_tmp');
    try {
      // بدون confirm → 400
      const noConfirm = await botFetch(`${base}/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      assert.strictEqual(noConfirm.status, 400);
      assert.strictEqual((await noConfirm.json()).reason, 'confirm_required');

      // جهّز جلسة وهمية بالمجلد المؤقت
      fs.mkdirSync(authDir, { recursive: true });
      fs.writeFileSync(path.join(authDir, 'creds.json'), '{}');

      const stopRes = await botFetch(`${base}/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) });
      assert.strictEqual(stopRes.status, 200);
      const stopBody = await stopRes.json();
      assert.strictEqual(stopBody.ok, true);
      assert.strictEqual(stopBody.stopped, true);
      assert.ok(stopBody.message.includes('ربط جديد'), `رسالة الإيقاف لازم تذكر الربط الجديد: ${stopBody.message}`);
      assert.ok(!fs.existsSync(authDir), 'مجلد الجلسة لازم ينمسح بعد الإيقاف');

      const st = await botFetch(`${base}/status`);
      assert.strictEqual((await st.json()).state, 'logged-out');
    } finally {
      if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
      srv.close();
    }
  });

  // ── العقل v1.3.0 — مواضيع، ذاكرة، مواعيد، لغة، ما بعرف ─────────────────

  await check('v1.3.0: «هل يوجد كتاب ايمان» (نفس رسالة الزبون الحقيقي) → كتب الإيمان الثلاثة', async () => {
    const r = await buildReply('كنت اعرف هل يوجد كتاب ايمان', 'v13-faith');
    assert.ok(r.includes('فإنك بأعيننا') && r.includes('7 شيكل'), `الرد: ${r}`);
    assert.ok(r.includes('الكون كله يسبح لله') && r.includes('8 شيكل'), `الرد: ${r}`);
    assert.ok(r.includes('ماذا لو آخر صلاتك تصلي به') && r.includes('12 شيكل'), `الرد: ${r}`);
    assert.ok(!r.includes('مش موجود'), 'البوت لسا بيقول مش موجود!');
    assert.ok(r.includes('https://salahzarab.com/'), 'لا يوجد رابط المتجر');
  });

  await check('v1.3.0: مواضيع — صلاة وقصص وغزة وتطوير ذات', async () => {
    const prayer = await buildReply('بدي كتاب عن الصلاة', 'v13-prayer');
    assert.ok(prayer.includes('ماذا لو آخر صلاتك تصلي به') && prayer.includes('12 شيكل'), `الرد: ${prayer}`);
    const stories = await buildReply('عندكم قصص؟', 'v13-stories');
    assert.ok(stories.includes('قصص سيدنا يوسف') && stories.includes('10 شيكل'), `الرد: ${stories}`);
    const gaza = await buildReply('بدي كتاب عن غزة', 'v13-gaza');
    assert.ok(gaza.includes('ملامح غزة') && gaza.includes('10 شيكل'), `الرد: ${gaza}`);
    const decisions = await buildReply('بدي كتاب عن تطوير الذات', 'v13-dec');
    assert.ok(decisions.includes('مقبرة القرارات الصغيرة') && decisions.includes('3 شيكل'), `الرد: ${decisions}`);
    assert.ok(decisions.includes('وجدت نفسي') && decisions.includes('8 شيكل'), `الرد: ${decisions}`);
  });

  await check('v1.3.0: عنوان مش موجود → حقيقة صادقة + أقرب الكتب + رابط، بدون تكرار الاسم الوهمي', async () => {
    const r = await buildReply('كم سعر كتاب السحر الأسود', 'v13-fake2');
    assert.ok(r.includes('ما لقيت كتاب'), `الرد: ${r}`);
    assert.ok(r.includes('فإنك بأعيننا') && r.includes('مقبرة القرارات الصغيرة'), `الرد: ${r}`);
    assert.ok(r.includes('https://salahzarab.com/'), `الرد: ${r}`);
    assert.ok(!r.includes('السحر الأسود'), 'البوت كرر الاسم الوهمي');
    assertNoInventedPrice(r, 'عنوان مش موجود');
  });

  await check('v1.3.0: ذاكرة — «وكم سعر الأول؟» و «بدي إياه» بعد قائمة مواضيع', async () => {
    await buildReply('هل يوجد كتاب ايمان', 'v13-mem');
    const first = await buildReply('وكم سعر الأول؟', 'v13-mem');
    assert.ok(first.includes('فإنك بأعيننا') && first.includes('7 شيكل'), `الرد: ${first}`);
    const want = await buildReply('بدي إياه', 'v13-mem');
    assert.ok(want.includes('فإنك بأعيننا') && want.includes('7 شيكل'), `الرد: ${want}`);
    // بعد كتاب واحد: «وكم سعره؟» بيرجع سعره
    await buildReply('كم سعر كتاب وجدت نفسي', 'v13-mem2');
    const price = await buildReply('وكم سعره؟', 'v13-mem2');
    assert.ok(price.includes('وجدت نفسي') && price.includes('8 شيكل'), `الرد: ${price}`);
  });

  await check('v1.3.0: موعد — التدفق كامل (طلب → اسم → يوم → حفظ صادق) + /appointments + تم التواصل', async () => {
    fakeAppointments.length = 0;
    const jid = '970599123456@s.whatsapp.net';
    const ask = await buildReply('بدي احجز موعد مع الدكتور', jid);
    assert.ok(ask.includes('اسمك'), `الرد: ${ask}`);
    const askDay = await buildReply('أحمد', jid);
    assert.ok(askDay.includes('أي يوم'), `الرد: ${askDay}`);
    assert.ok(askDay.includes('أحمد'), `الرد: ${askDay}`);
    const saved = await buildReply('السبت', jid);
    assert.ok(saved.includes('سجّلت طلبك'), `الرد: ${saved}`);
    assert.ok(saved.includes('السبت'), `الرد: ${saved}`);
    assert.ok(!saved.includes('تم الحجز') && !saved.includes('مؤكد'), `البوت أكّد الحجز كذباً: ${saved}`);
    assert.strictEqual(fakeAppointments.length, 1, 'لازم صف موعد واحد');
    assert.strictEqual(fakeAppointments[0].sender_mask, '3456', 'القناع لازم آخر 4 أرقام بس');
    assert.strictEqual(fakeAppointments[0].name, 'أحمد');
    assert.strictEqual(fakeAppointments[0].day, 'السبت');
    assert.strictEqual(fakeAppointments[0].status, 'new');

    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const listRes = await botFetch(`${base}/appointments`);
      assert.strictEqual(listRes.status, 200);
      const listBody = await listRes.json();
      assert.strictEqual(listBody.appointments.length, 1);
      assert.strictEqual(listBody.appointments[0].name, 'أحمد');
      assert.ok(!JSON.stringify(listBody).includes('970599123456'), 'الرقم الكامل ظهر في الرد!');

      const badId = await botFetch(`${base}/appointments/abc/contacted`, { method: 'POST' });
      assert.strictEqual(badId.status, 400);
      const missing = await botFetch(`${base}/appointments/999/contacted`, { method: 'POST' });
      assert.strictEqual(missing.status, 404);

      const id = listBody.appointments[0].id;
      const okRes = await botFetch(`${base}/appointments/${id}/contacted`, { method: 'POST' });
      assert.strictEqual(okRes.status, 200);
      assert.strictEqual((await okRes.json()).contacted, true);
      assert.strictEqual(fakeAppointments[0].status, 'contacted');

      const st = await botFetch(`${base}/bot-state`);
      const sb = await st.json();
      assert.strictEqual(sb.appointmentsNew, 0, 'بعد التواصل ما لازم يضل طلبات جديدة');
    } finally {
      srv.close();
    }
  });

  await check('v1.3.0: «كم سعر الموعد؟» → بدون تأكيد ولا رسوم، وبيوجّه لطلب الحجز', async () => {
    const r = await buildReply('كم سعر الموعد؟', 'v13-appt-info');
    assert.ok(!r.includes('تم الحجز') && !r.includes('مؤكد'), `الرد: ${r}`);
    assert.ok(r.includes('احجز موعد') || r.includes('بيأكّدها أحمد'), `الرد: ${r}`);
    assertNoInventedPrice(r, 'سعر الموعد');
  });

  await check('v1.3.0: الحارس بيرفض رد ذكاء فيه «تم الحجز» أو «ما بعرف» أو رسوم موعد', async () => {
    const saved = globalThis.fetch;
    try {
      globalThis.fetch = async () => ({ ok: true, text: async () => 'تم الحجز! موعدك يوم السبت الساعة 10.' });
      assert.strictEqual(await askAI('بدي موعد'), null, 'الحارس ما رفض تأكيد موعد مخترع');
      globalThis.fetch = async () => ({ ok: true, text: async () => 'ما بعرف، اسأل صاحب المتجر.' });
      assert.strictEqual(await askAI('شو عندكم؟'), null, 'الحارس ما رفض «ما بعرف»');
      globalThis.fetch = async () => ({ ok: true, text: async () => 'رسوم الموعد 50 شيكل.' });
      assert.strictEqual(await askAI('كم سعر الموعد؟'), null, 'الحارس ما رفض رسوم موعد مخترعة');
    } finally {
      globalThis.fetch = saved;
    }
  });

  await check('v1.3.0: «هاد؟» → سؤال توضيحي + خيارات، بدون «ما بعرف»', async () => {
    const saved = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (typeof url === 'string' && url.includes('text.pollinations.ai')) return { ok: false, status: 402, text: async () => '' };
      return fakeSupabase(url, opts);
    };
    try {
      const r = await buildReply('هاد؟', 'v13-dunno');
      assert.ok(r.includes('؟'), `الرد: ${r}`);
      assert.ok(r.includes('الكتب') && r.includes('كيف أشتري'), `الرد: ${r}`);
      assert.ok(r.includes('https://salahzarab.com/'), `الرد: ${r}`);
      const bad = ['ما بعرف', 'لا اعرف', 'مش عارف', 'ما عندي فكره', 'لا ادري'];
      for (const p of bad) assert.ok(!normalize(r).includes(p), `الرد فيه «${p}»: ${r}`);
    } finally {
      globalThis.fetch = saved;
    }
  });

  await check('v1.3.0: اللغة — إنجليزي بيرد إنجليزي، وشامي بيرد شامي', async () => {
    const enList = await buildReply('Do you have books?', 'v13-en1');
    assert.ok(enList.includes('Store books') && enList.includes('shekels'), `الرد: ${enList}`);
    assert.ok(!enList.includes('كتب المتجر'), 'الرد الإنجليزي فيه عربي!');
    const enFaith = await buildReply('Do you have books about faith?', 'v13-en2');
    assert.ok(enFaith.includes('Books about faith'), `الرد: ${enFaith}`);
    assert.ok(enFaith.includes('فإنك بأعيننا'), 'لازم عنوان الكتاب يضل بالعربي');
    const arFaith = await buildReply('بدي كتاب عن الإيمان', 'v13-ar1');
    assert.ok(arFaith.includes('كتب عن إيمان'), `الرد: ${arFaith}`);
    assert.ok(!arFaith.includes('shekels'), 'الرد العربي فيه إنجليزي!');
  });

  await check('v1.3.0: الرد الطويل من الذكاء بيتقصّر (450 حرف كحد أقصى)', async () => {
    const saved = globalThis.fetch;
    const longText = 'كلام طويل. '.repeat(80); // ~800 حرف
    globalThis.fetch = async () => ({ ok: true, text: async () => longText });
    try {
      const r = await askAI('حكيلي عن الكتب');
      assert.ok(r && r.length <= REPLIES.ai.max_reply_chars + 5, `طول الرد: ${r && r.length}`);
      assert.ok(r.endsWith('…'), 'الرد المقصوص لازم ينتهي بـ …');
    } finally {
      globalThis.fetch = saved;
    }
  });

  await check('v1.3.0: التوصيل → رقمي PDF وما في توصيل فيزيائي', async () => {
    const r = await buildReply('في توصيل؟', 'v13-delivery');
    assert.ok(r.includes('رقمية') && r.includes('PDF'), `الرد: ${r}`);
    assert.ok(r.includes('ما في توصيل فيزيائي'), `الرد: ${r}`);
  });

  await check('v1.3.0: التأريض — الـ prompt فيه الكتالوج الكامل + تاريخ اليوم + قواعد المواعيد', async () => {
    const saved = globalThis.fetch;
    let captured = '';
    globalThis.fetch = async (url, opts) => {
      if (typeof url === 'string' && url.includes('text.pollinations.ai')) {
        captured = decodeURIComponent(url.split('text.pollinations.ai/')[1] || '');
        return { ok: true, text: async () => 'أهلاً فيك! عندنا 7 كتب، شو بتحب تشوف؟' };
      }
      return fakeSupabase(url, opts);
    };
    try {
      const r = await askAI('شو عندكم؟', { history: [] });
      assert.ok(r, 'لا يوجد رد');
      for (const b of REPLIES.books) {
        assert.ok(captured.includes(b.title), `الكتالوج ناقص: ${b.title}`);
        assert.ok(captured.includes(`${b.price} شيكل`), `السعر ناقص: ${b.title}`);
      }
      assert.ok(captured.includes('تاريخ اليوم'), 'الـ prompt ما فيه تاريخ اليوم');
      assert.ok(captured.includes(todayAr()), `الـ prompt ما فيه تاريخ اليوم الصحيح: ${todayAr()}`);
      assert.ok(!captured.includes('اربح 100 دولار'), 'المسابقة المنتهية لازم تنشال من الـ prompt');
      assert.ok(captured.includes('لا تؤكد أي موعد'), 'الـ prompt ما فيه قاعدة المواعيد');
      assert.ok(captured.includes('ما بعرف'), 'الـ prompt لازم يذكر منع «ما بعرف» صراحة');
      assert.ok(captured.includes('مكتبتي'), 'الـ prompt لازم يذكر آلية التسليم («مكتبتي»)');
      assert.ok(captured.includes('صاحب المتجر'), 'الـ prompt لازم يذكر التحويل لصاحب المتجر');
    } finally {
      globalThis.fetch = saved;
    }
  });

  await check('v1.3.0: المسابقة — بعد انتهائها النص بيتبدّل لـ «انتهت»', async () => {
    const past = JSON.parse(JSON.stringify(REPLIES));
    past.contest_end_iso = '2026-11-01';
    applyReplies(past);
    try {
      const r = await buildReply('المسابقة', 'v13-contest');
      assert.ok(r.includes('انتهت'), `الرد: ${r}`);
      assert.ok(!r.includes('بتنتهي بتاريخ'), `الرد لسا بيعلن عنها كمفتوحة: ${r}`);
    } finally {
      applyReplies(JSON.parse(JSON.stringify(REPLIES)));
    }
  });


  // ── العقل v1.3.1 — تسليم، خيارات مرقّمة، صاحب المتجر، موافقة، ذكاء ────

  await check('v1.3.1: التنزيل معلّق → بيسأل أي كتاب + أحمد بيبعت PDF، مش قائمة «مش موجود»', async () => {
    const r = await buildReply('التنزيل معلق', 'v131-stuck1');
    assert.ok(r.includes('أي كتاب؟') || r.includes('اختار رقمه'), `الرد: ${r}`);
    assert.ok(r.includes('أحمد بيبعتلك'), `الرد لازم يقول أحمد بيبعت الـPDF: ${r}`);
    assert.ok(r.includes('PDF'), `الرد: ${r}`);
    assert.ok(r.includes('1. فإنك بأعيننا') && r.includes('7. مقبرة القرارات الصغيرة'), `الرد لازم فيه خيارات مرقّمة: ${r}`);
    assert.ok(!r.includes('ما لقيت كتاب'), 'البوت رجّع قائمة «مش موجود» للتنزيل المعلق!');
    const live = await buildReply('أنا والله بدي كتاب بس معلق الكتاب في تنزيله', 'v131-stuck2');
    assert.ok(live.includes('أحمد بيبعتلك'), `رسالة الزبون الحقيقي: ${live}`);
    assert.ok(!live.includes('ما لقيت كتاب'), 'رسالة الزبون الحقيقي رجعت «مش موجود»!');
    const notWorking = await buildReply('مش شغال', 'v131-stuck3');
    assert.ok(notWorking.includes('التنزيل علّق'), `«مش شغال»: ${notWorking}`);
    const enStuck = await buildReply('download stuck', 'v131-stuck4');
    assert.ok(enStuck.includes('Download stuck') && enStuck.includes('PDF'), `الرد الإنجليزي: ${enStuck}`);
  });

  await check('v1.3.1: آلية التسليم — 5 خطوات + «مكتبتي» + رقم الدفع', async () => {
    const r = await buildReply('كيف بستلم الكتاب', 'v131-del1');
    assert.ok(r.includes('1.') && r.includes('5.'), `الرد: ${r}`);
    assert.ok(r.includes('مكتبتي'), `الرد لازم يذكر «مكتبتي»: ${r}`);
    assert.ok(r.includes('0599624258'), `الرد: ${r}`);
    assert.ok(r.includes('أحمد بيأكّد الدفع'), `الرد: ${r}`);
    assert.ok(r.includes('جوال باي'), `الرد: ${r}`);
    const where = await buildReply('وين الكتاب', 'v131-del2');
    assert.ok(where.includes('مكتبتي'), `«وين الكتاب»: ${where}`);
    const receipt = await buildReply('دفعت', 'v131-del3');
    assert.ok(receipt.includes('مكتبتي'), `تأكيد الوصل لازم يذكر التسليم: ${receipt}`);
    const buy = await buildReply('كيف أشتري', 'v131-del4');
    assert.ok(buy.includes('5.') && buy.includes('مكتبتي'), `خطوات الشراء لازم فيها خطوة التسليم: ${buy}`);
  });

  await check('v1.3.1: خيارات مرقّمة — «3» بعد الترحيب → الكتاب 3، و«2» بعد قائمة مواضيع → التاني بالقائمة', async () => {
    const g = await buildReply('السلام عليكم', 'v131-opt1');
    assert.ok(g.includes('ماذا تريد'), `الترحيب: ${g}`);
    assert.ok(!g.includes('شيكل'), 'الترحيب لازم ما يذكر أسعار');
    const third = await buildReply('3', 'v131-opt1');
    assert.ok(third.includes('ملامح غزة') && third.includes('10 شيكل'), `«3» بعد الترحيب: ${third}`);
    await buildReply('هل يوجد كتاب ايمان', 'v131-opt2');
    const second = await buildReply('2', 'v131-opt2');
    assert.ok(second.includes('الكون كله يسبح لله') && second.includes('8 شيكل'), `«2» بعد قائمة إيمان لازم يكون التاني بالقائمة: ${second}`);
    assert.ok(!second.includes('وجدت نفسي'), '«2» رجع الكتاب العام رقم 2 بدل التاني بالقائمة!');
  });

  await check('v1.3.1: صاحب المتجر — «جاري» + أحمد بيرد بنفسه، و«أنا أحمد» مش تحويل', async () => {
    const r = await buildReply('بدي احكي مع صاحب المتجر', 'v131-own1');
    assert.ok(r.startsWith('جاري'), `الرد لازم يبدأ بـ «جاري»: ${r}`);
    assert.ok(r.includes('أحمد بيرد عليك بنفسه'), `الرد: ${r}`);
    const r2 = await buildReply('بدي صاحب المتجر', 'v131-own2');
    assert.ok(r2.startsWith('جاري'), `الرد: ${r2}`);
    const en = await buildReply('talk to the owner', 'v131-own3');
    assert.ok(en.includes('Ahmad himself'), `الرد الإنجليزي: ${en}`);
    // «أنا أحمد» اسم الزبون — مش طلب تحويل
    const saved = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (typeof url === 'string' && url.includes('text.pollinations.ai')) return { ok: false, status: 402, text: async () => '' };
      return fakeSupabase(url, opts);
    };
    try {
      const name = await buildReply('أنا أحمد', 'v131-own4');
      assert.ok(!name.startsWith('جاري'), `«أنا أحمد» انحسبت طلب تحويل: ${name}`);
    } finally {
      globalThis.fetch = saved;
    }
    // الحارس بيرفض تظاهر الذكاء إنه أحمد
    const saved2 = globalThis.fetch;
    try {
      globalThis.fetch = async () => ({ ok: true, text: async () => 'أنا أحمد، أهلاً فيك! شو بدك؟' });
      assert.strictEqual(await askAI('مين إنت؟'), null, 'الحارس ما رفض «أنا أحمد»');
    } finally {
      globalThis.fetch = saved2;
    }
  });

  await check('v1.3.1: موافقة المدير — /approve بيبعت النص بالظبط، ومجهول → 404، وبدون اتصال → 503', async () => {
    const jid = '970599888777@s.whatsapp.net';
    await buildReply('مرحبا', jid); // بتفتح جلسة (القناع 8777)
    assert.strictEqual(findJidByMask('8777'), jid, 'القناع لازم يلاقي الجلسة');
    assert.strictEqual(findJidByMask('0000'), null, 'قناع مجهول لازم يرجع null');
    assert.strictEqual(findJidByMask('????'), null, 'قناع مش أرقام لازم يرجع null');
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const post = (mask) => botFetch(`${base}/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mask }) });
    try {
      sent.length = 0;
      const okRes = await post('8777');
      assert.strictEqual(okRes.status, 200, `approve: ${okRes.status}`);
      const okBody = await okRes.json();
      assert.strictEqual(okBody.ok, true);
      assert.strictEqual(okBody.approved, true);
      assert.strictEqual(okBody.mask, '8777');
      assert.strictEqual(sent.length, 1, 'لازم رسالة واتساب واحدة تنبعت');
      assert.strictEqual(sent[0].jid, jid);
      assert.strictEqual(sent[0].body, APPROVAL_TEXT, `النص لازم يكون بالظبط: ${sent[0].body}`);
      assert.strictEqual(sent[0].body, 'تم، المدير موافق على طلبك، يرجى الانتظار');

      const unknown = await post('0000');
      assert.strictEqual(unknown.status, 404);
      assert.strictEqual((await unknown.json()).reason, 'unknown_mask');

      // بدون مرسل وهمي وبدون سوكيت متصل → 503
      setWhatsAppSender(null);
      try {
        const noSock = await post('8777');
        assert.strictEqual(noSock.status, 503);
        assert.strictEqual((await noSock.json()).reason, 'whatsapp_not_connected');
      } finally {
        setWhatsAppSender(mockSender);
      }
    } finally {
      srv.close();
    }
  });

  await check('v1.3.1: ذكاء بدون استجواب — «السلام عليكم» ترحيب + خيارات، و«هاد؟» سؤال واحد بس', async () => {
    const g = await buildReply('السلام عليكم', 'v131-smart1');
    assert.ok(g.includes('ماذا تريد'), `الترحيب: ${g}`);
    assert.ok(!g.includes('شيكل'), 'الترحيب لازم ما يذكر أسعار');
    const saved = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (typeof url === 'string' && url.includes('text.pollinations.ai')) return { ok: false, status: 402, text: async () => '' };
      return fakeSupabase(url, opts);
    };
    try {
      const r = await buildReply('هاد؟', 'v131-smart2');
      const q = (r.match(/؟/g) || []).length;
      assert.ok(q <= 1, `سؤال توضيحي واحد بس، وصل ${q}: ${r}`);
      assert.ok(r.includes('اختار رقم الكتاب') || r.includes('الكتب'), `لازم خيارات مع السؤال: ${r}`);
    } finally {
      globalThis.fetch = saved;
    }
  });

  await check('v1.3.1: صيغ كتيرة — 11 تحية و 6 صيغ «بدي كتاب» كلها بتوصل صح', async () => {
    const greetingsAr = ['السلام عليكم', 'مرحبا', 'هلا', 'أهلا', 'صباح الخير', 'مساء الخير', 'كيفك', 'كيف حالك', 'هاي'];
    for (let i = 0; i < greetingsAr.length; i++) {
      const r = await buildReply(greetingsAr[i], `v131-greet-${i}`);
      assert.ok(r.includes('د. صلاح زعرب') && r.includes('ماذا تريد'), `تحية «${greetingsAr[i]}»: ${r.slice(0, 80)}`);
    }
    const greetingsEn = ['hello', 'hi'];
    for (let i = 0; i < greetingsEn.length; i++) {
      const r = await buildReply(greetingsEn[i], `v131-greet-en-${i}`);
      assert.ok(r.includes('Dr. Salah Zarab') && r.includes('what would you like'), `تحية «${greetingsEn[i]}»: ${r.slice(0, 100)}`);
    }
    const wantBook = ['بدي كتاب', 'عايز كتاب', 'أريد كتاباً', 'في كتب؟', 'شو عندكم كتب'];
    for (let i = 0; i < wantBook.length; i++) {
      const r = await buildReply(wantBook[i], `v131-want-${i}`);
      assert.ok(r.includes('كتب المتجر') && r.includes('1. فإنك بأعيننا'), `«${wantBook[i]}»: ${r.slice(0, 100)}`);
      assert.ok(!r.includes('ما لقيت كتاب'), `«${wantBook[i]}» رجعت «مش موجود»!`);
    }
    const enWant = await buildReply('I want a book', 'v131-want-en');
    assert.ok(enWant.includes('Store books') && enWant.includes('shekels'), `«I want a book»: ${enWant.slice(0, 100)}`);
    const price = await buildReply('كم السعر؟', 'v131-price-var');
    assert.ok(price.includes('كتب المتجر'), `«كم السعر؟»: ${price.slice(0, 100)}`);
  });

  // ══════════════════════════════════════════════════════════════════
  // v1.4.0 «النسخة الجبارة» — الشراء الموجَّه + الصيانة
  // ══════════════════════════════════════════════════════════════════
  await check('v1.4.0: parseSiteCode — 10 أرقام بالظبط، والفراغات بتنقبل', async () => {
    assert.strictEqual(parseSiteCode('1234567890'), '1234567890');
    assert.strictEqual(parseSiteCode('12 34 56 78 90'), '1234567890');
    assert.strictEqual(parseSiteCode('شفرتي: 1234567890'), '1234567890');
    assert.strictEqual(parseSiteCode('123456789'), null, '9 أرقام لازم تنرفض');
    assert.strictEqual(parseSiteCode('12345678901'), null, '11 رقم لازم تنرفض');
    assert.strictEqual(parseSiteCode('ما عندي شفرة'), null);
    assert.strictEqual(parseSiteCode(''), null);
  });

  await check('v1.5.4: شراء موجَّه — التدفق كامل بلا شفرة (كتاب → طريقة → تم التحويل → وصل → تأكيد بالكود)', async () => {
    fakePurchases.length = 0;
    const jid = '970599123456@s.whatsapp.net';
    sent.length = 0;
    const ask = await buildReply('بدي اشتري', jid);
    assert.ok(ask.includes('هل تريد حجز كتابك وشرائه'), `الرد: ${ask}`);
    assert.ok(ask.includes('1. فإنك بأعيننا') && ask.includes('7. مقبرة القرارات الصغيرة'), `الرد: ${ask}`);
    const method = await buildReply('3', jid);
    assert.ok(method.includes('ملامح غزة') && method.includes('10 شيكل'), `«3»: ${method}`);
    assert.ok(method.includes('جوال باي') && method.includes('بنك فلسطين'), `الرد: ${method}`);
    const transfer = await buildReply('1', jid);
    assert.ok(transfer.includes('0599624258'), `الرد: ${transfer}`);
    assert.ok(transfer.includes('10 شيكل'), `الرد: ${transfer}`);
    assert.strictEqual(fakePurchases.length, 1, 'لازم صف شراء واحد');
    assert.strictEqual(fakePurchases[0].sender_mask, '3456', 'القناع لازم آخر 4 أرقام بس');
    assert.strictEqual(fakePurchases[0].book_n, 3);
    assert.strictEqual(fakePurchases[0].book_title, 'ملامح غزة ونهاية إسرائيل');
    assert.strictEqual(fakePurchases[0].method, 'jawwal');
    assert.strictEqual(fakePurchases[0].status, 'awaiting_transfer');
    assert.strictEqual(fakePurchases[0].bank_needed, false);
    const askReceipt = await buildReply('تم التحويل', jid);
    assert.ok(askReceipt.includes('صورة الوصل'), `الرد: ${askReceipt}`);
    assert.strictEqual(fakePurchases[0].status, 'awaiting_receipt');
    // صورة الوصل بدون تعليق — البوت بيأكّد وصولها بس، ما بيدّعي تحقق
    sent.length = 0;
    await handleIncoming({ key: { remoteJid: jid, fromMe: false }, message: { imageMessage: {} } });
    assert.strictEqual(sent.length, 1);
    assert.ok(sent[0].body.includes('وصل الإيصال'), `الرد: ${sent[0].body}`);
    assert.ok(sent[0].body.includes('أحمد بيأكده'), `الرد: ${sent[0].body}`);
    assert.ok(!sent[0].body.includes('تم تأكيد الدفع'), 'البوت أكّد الدفع قبل أحمد!');
    assert.strictEqual(fakePurchases[0].status, 'awaiting_confirm');
    // شفرة الكتاب اتولدت لما وصل الوصل وانحفظت مع الطلب
    assert.match(fakePurchases[0].site_code, /^ZR-[A-HJ-KM-NP-TV-Z2-9]{6}$/, `كود الطلب: ${fakePurchases[0].site_code}`);
    const orderCode = fakePurchases[0].site_code;
    // الزبون بيبعت أي شي وهو بانتظار التأكيد — ما في سؤال شفرة أبداً
    const waiting = await buildReply('1234567890', jid);
    assert.ok(waiting.includes('أحمد عم بيأكّد الدفع'), `الرد: ${waiting}`);
    assert.ok(!waiting.includes('شفرة'), `الرد لسا فيه سؤال شفرة: ${waiting}`);
    assert.strictEqual(fakePurchases[0].status, 'awaiting_confirm');

    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const listRes = await botFetch(`${base}/purchases`);
      assert.strictEqual(listRes.status, 200);
      const listBody = await listRes.json();
      assert.strictEqual(listBody.purchases.length, 1);
      assert.strictEqual(listBody.purchases[0].book_title, 'ملامح غزة ونهاية إسرائيل');
      assert.strictEqual(listBody.purchases[0].site_code, orderCode, 'اللوحة لازم تعرض كود الطلب المولّد');
      assert.ok(!JSON.stringify(listBody).includes('970599123456'), 'الرقم الكامل ظهر في الرد!');

      const badId = await botFetch(`${base}/purchases/abc/confirm`, { method: 'POST' });
      assert.strictEqual(badId.status, 400);
      const missing = await botFetch(`${base}/purchases/999/confirm`, { method: 'POST' });
      assert.strictEqual(missing.status, 404);

      const id = listBody.purchases[0].id;
      // تأكيد بكود معدل من اللوحة — رسالة الإتمام فيها الكتاب + الكود + الرابط
      sent.length = 0;
      const okRes = await botFetch(`${base}/purchases/${id}/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'ZR-ABC234' }) });
      assert.strictEqual(okRes.status, 200);
      const okBody = await okRes.json();
      assert.strictEqual(okBody.confirmed, true);
      assert.strictEqual(okBody.code, 'ZR-ABC234');
      assert.strictEqual(fakePurchases[0].status, 'done');
      assert.strictEqual(fakePurchases[0].site_code, 'ZR-ABC234');
      assert.strictEqual(sent.length, 1, 'لازم رسالة واتساب واحدة للزبون');
      assert.strictEqual(sent[0].jid, jid);
      assert.ok(sent[0].body.includes('تم تأكيد الدفع'), `الرسالة: ${sent[0].body}`);
      assert.ok(sent[0].body.includes('ملامح غزة'), `الرسالة لازم فيها الكتاب: ${sent[0].body}`);
      assert.ok(sent[0].body.includes('ZR-ABC234'), `الرسالة لازم فيها الكود: ${sent[0].body}`);
      assert.ok(sent[0].body.includes('https://salahzarab.com/'), `الرسالة لازم فيها رابط المتجر: ${sent[0].body}`);
      assert.ok(!sent[0].body.includes('شفرتك'), `الرسالة لسا فيها سؤال شفرة: ${sent[0].body}`);

      // تأكيد تاني → already_done وبدون رسالة تانية
      sent.length = 0;
      const again = await botFetch(`${base}/purchases/${id}/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      assert.strictEqual(again.status, 400);
      assert.strictEqual((await again.json()).reason, 'already_done');
      assert.strictEqual(sent.length, 0, 'لازم ما تنبعت رسالة تانية');

      // بعد التأكيد الزبون بيرجع يحكي عادي — ما في حالة شفرة معلقة
      const hi = await buildReply('مرحبا', jid);
      assert.ok(hi.includes('د. صلاح زعرب'), `الرد: ${hi}`);
      assert.ok(!hi.includes('شفرة'), `الرد لسا فيه شفرة: ${hi}`);

      const st = await botFetch(`${base}/bot-state`);
      const sb = await st.json();
      assert.strictEqual(sb.purchasesAwaiting, 0, 'بعد التأكيد ما لازم يضل طلبات بانتظار');
    } finally {
      srv.close();
    }
  });

  await check('v1.4.0: بنك فلسطين — ما في رقم حساب مخترع أبداً + علَم bank_needed', async () => {
    fakePurchases.length = 0;
    const jid = '970599555111@s.whatsapp.net';
    await buildReply('بدي اشتري', jid);
    await buildReply('1', jid);
    const bank = await buildReply('3', jid);
    assert.ok(bank.includes('بنك فلسطين'), `الرد: ${bank}`);
    assert.ok(bank.includes('أحمد بيبعتلك رقم حساب بنك فلسطين'), `الرد: ${bank}`);
    assert.ok(!bank.includes('0599624258'), `الرد فيه رقم موبايل كحساب بنك!: ${bank}`);
    assert.ok(!/\d{9,}/.test(bank), `الرد فيه رقم طويل كحساب بنك: ${bank}`);
    assert.strictEqual(fakePurchases.length, 1);
    assert.strictEqual(fakePurchases[0].method, 'bank');
    assert.strictEqual(fakePurchases[0].bank_needed, true, 'لازم علَم بنك فلسطين');
    assert.strictEqual(fakePurchases[0].status, 'awaiting_transfer');
  });

  await check('v1.4.0: طلب شراء جديد وسط التدفق بيعيد من الأول', async () => {
    const jid = '970599111222@s.whatsapp.net';
    await buildReply('بدي اشتري', jid);
    await buildReply('2', jid); // اختار كتاب — وصل لاختيار طريقة الدفع
    const again = await buildReply('بدي اشتري', jid);
    assert.ok(again.includes('هل تريد حجز كتابك وشرائه'), `الرد: ${again}`);
    assert.ok(again.includes('1. فإنك بأعيننا'), `الرد: ${again}`);
    const m2 = await buildReply('5', jid);
    assert.ok(m2.includes('ماذا لو آخر صلاتك'), `«5» بعد إعادة البدء: ${m2}`);
  });

  await check('v1.5.4: صيانة — التدفق كامل بلا شفرة (مشكلة → تذكرة مباشرة → تم الإصلاح) + /maintenance', async () => {
    fakeMaintenance.length = 0;
    const jid = '970599777888@s.whatsapp.net';
    sent.length = 0;
    const saved = await buildReply('عندي مشكلة في الموقع', jid);
    assert.ok(saved.includes('وصلت مشكلتك للدعم'), `الرد: ${saved}`);
    assert.ok(!saved.includes('أحمد'), `الصيانة ما لازم تذكر أحمد: ${saved}`);
    assert.ok(!saved.includes('شفرة'), `الرد لسا فيه سؤال شفرة: ${saved}`);
    assert.ok(!saved.includes('تم الإصلاح') && !saved.includes('صلّحنا'), `البوت ادّعى إصلاح: ${saved}`);
    assert.strictEqual(fakeMaintenance.length, 1, 'لازم تذكرة واحدة');
    assert.strictEqual(fakeMaintenance[0].sender_mask, '7888', 'القناع لازم آخر 4 أرقام بس');
    assert.strictEqual(fakeMaintenance[0].code, '');
    assert.ok(fakeMaintenance[0].problem.includes('مشكلة'), `المشكلة: ${fakeMaintenance[0].problem}`);
    assert.strictEqual(fakeMaintenance[0].status, 'new');

    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const listRes = await botFetch(`${base}/maintenance`);
      assert.strictEqual(listRes.status, 200);
      const listBody = await listRes.json();
      assert.strictEqual(listBody.tickets.length, 1);
      assert.strictEqual(listBody.tickets[0].code, '');
      assert.ok(!JSON.stringify(listBody).includes('970599777888'), 'الرقم الكامل ظهر في الرد!');

      const badId = await botFetch(`${base}/maintenance/abc/fixed`, { method: 'POST' });
      assert.strictEqual(badId.status, 400);
      const missing = await botFetch(`${base}/maintenance/999/fixed`, { method: 'POST' });
      assert.strictEqual(missing.status, 404);

      const id = listBody.tickets[0].id;
      sent.length = 0;
      const okRes = await botFetch(`${base}/maintenance/${id}/fixed`, { method: 'POST' });
      assert.strictEqual(okRes.status, 200);
      assert.strictEqual((await okRes.json()).fixed, true);
      assert.strictEqual(fakeMaintenance[0].status, 'fixed');
      assert.strictEqual(sent.length, 1, 'لازم رسالة واتساب واحدة للزبون');
      assert.strictEqual(sent[0].jid, jid);
      assert.ok(sent[0].body.includes('تم الإصلاح'), `الرسالة: ${sent[0].body}`);

      // إعادة الإصلاح لنفس التذكرة → already:true وبدون رسالة تانية
      sent.length = 0;
      const again = await botFetch(`${base}/maintenance/${id}/fixed`, { method: 'POST' });
      assert.strictEqual(again.status, 200);
      assert.strictEqual((await again.json()).already, true);
      assert.strictEqual(sent.length, 0, 'لازم ما تنبعت رسالة تانية');

      const st = await botFetch(`${base}/bot-state`);
      const sb = await st.json();
      assert.strictEqual(sb.maintenanceNew, 0, 'بعد الإصلاح ما لازم يضل تذاكر جديدة');
    } finally {
      srv.close();
    }
  });

  await check('v1.5.4: صيانة — «الموقع مش شغال» و«الكتاب ما وصلني» بيسجّلوا تذكرة مباشرة بلا شفرة، و«مش شغال» لسا تنزيل', async () => {
    const a = await buildReply('الموقع مش شغال', 'v154-maint1');
    assert.ok(a.includes('وصلت مشكلتك للدعم'), `«الموقع مش شغال»: ${a}`);
    assert.ok(!a.includes('شفرة'), `«الموقع مش شغال» لسا فيه شفرة: ${a}`);
    const b = await buildReply('الكتاب ما وصلني', 'v154-maint2');
    assert.ok(b.includes('وصلت مشكلتك للدعم'), `«الكتاب ما وصلني»: ${b}`);
    assert.ok(!b.includes('شفرة'), `«الكتاب ما وصلني» لسا فيه شفرة: ${b}`);
    const c = await buildReply('مش شغال', 'v154-maint3');
    assert.ok(c.includes('التنزيل علّق'), `«مش شغال» لسا لازم تروح للتنزيل: ${c}`);
  });

  await check('v1.4.0: الحارس بيرفض رد ذكاء فيه «تم تأكيد الدفع» أو «الوصل صحيح»', async () => {
    const saved = globalThis.fetch;
    try {
      globalThis.fetch = async () => ({ ok: true, text: async () => 'تم تأكيد الدفع ✅ كتابك بيوصلك هلأ.' });
      assert.strictEqual(await askAI('دفعت'), null, 'الحارس ما رفض «تم تأكيد الدفع»');
      globalThis.fetch = async () => ({ ok: true, text: async () => 'الوصل صحيح، تم التحقق من الوصل.' });
      assert.strictEqual(await askAI('بعت الوصل'), null, 'الحارس ما رفض «الوصل صحيح»');
    } finally {
      globalThis.fetch = saved;
    }
  });

  await check('v1.4.0: صدق الوصل — خطوات الشراء والوصل بيقولوا «أحمد بيأكّد» مش «بنتحقق»', async () => {
    const buy = await buildReply('كيف أشتري', 'v14-honest1');
    assert.ok(buy.includes('أحمد بيأكّد الدفع'), `خطوات الشراء: ${buy}`);
    assert.ok(!buy.includes('بنتحقق'), `خطوات الشراء لسا فيها «بنتحقق»: ${buy}`);
    const receipt = await buildReply('دفعت', 'v14-honest2');
    assert.ok(receipt.includes('أحمد بيأكّد'), `تأكيد الوصل: ${receipt}`);
    assert.ok(!receipt.includes('بنتحقق'), `تأكيد الوصل لسا فيه «بنتحقق»: ${receipt}`);
  });

  await check('v1.4.1: صيانة — الرد بيقول «الدعم» مش «أحمد بيفحص»، والحارس بيرفض ادّعاء فحص أحمد', async () => {
    const ask = await buildReply('عندي مشكلة في الموقع', 'v141-maint1');
    assert.ok(ask.includes('وصلت مشكلتك للدعم'), `الرد: ${ask}`);
    assert.ok(!ask.includes('أحمد'), `الرد لسا بيذكر أحمد: ${ask}`);
    assert.ok(!ask.includes('شفرة'), `الرد لسا فيه شفرة: ${ask}`);
    const saved = globalThis.fetch;
    try {
      globalThis.fetch = async () => ({ ok: true, text: async () => 'وصلت الشفرة لأحمد، بيفحص حسابك وبيرجعلك.' });
      assert.strictEqual(await askAI('عندي مشكلة'), null, 'الحارس ما رفض «وصلت الشفرة لأحمد»');
      globalThis.fetch = async () => ({ ok: true, text: async () => 'The code reached Ahmad, he will check your account.' });
      assert.strictEqual(await askAI('my book did not arrive'), null, 'الحارس ما رفض النسخة الإنجليزية');
    } finally {
      globalThis.fetch = saved;
    }
  });

  await check('v1.4.1 + C1: اللوحة — قسم «إدارة المتجر» + صيانة «لسند» + دخول بحساب المدير', async () => {
    const panelPath = path.join(__dirname, 'bot-panel', 'index.html');
    const panel = fs.readFileSync(panelPath, 'utf8');
    assert.ok(panel.includes('🏪 إدارة المتجر'), 'اللوحة ما فيها قسم إدارة المتجر');
    assert.ok(panel.includes('https://salahzarab.com/#/admin'), 'رابط إدارة المتجر مش موجود');
    assert.ok(panel.includes("'_blank'"), 'رابط إدارة المتجر لازم يفتح بتبويب جديد');
    assert.ok(panel.includes('🔧 الصيانة — لسند'), 'قسم الصيانة مش موسوم «لسند»');
    assert.ok(panel.includes('لسند</span>'), 'تذاكر الصيانة مش موسومة «لسند»');
    // دخول اللوحة (C1): نموذج دخول بحساب المدير — حقل كلمة مرور واحد بس،
    // بيروح لسيرفر البوت نفسه (POST /panel-login) وما بينحفظ أبداً
    // (لا localStorage ولا أي مكان). ما في إيميل ولا توكن مكتوب بالصفحة.
    const pwFields = panel.match(/type\s*=\s*["']password["']/gi) || [];
    assert.strictEqual(pwFields.length, 1, `لازم حقل كلمة مرور واحد بس (لقيت ${pwFields.length})`);
    assert.ok(panel.includes('id="panelLoginPassword"'), 'حقل كلمة مرور الدخول مش موجود');
    assert.ok(panel.includes('id="panelLoginId"'), 'حقل اسم دخول المدير مش موجود');
    assert.ok(panel.includes("'/panel-login'"), 'الدخول لازم ينادي /panel-login');
    assert.ok(panel.includes('panelLogin()'), 'دالة الدخول مش موجودة');
    // كلمة المرور ما بتتخزن: localStorage.setItem وحدة بس (رمز الجلسة)
    const setItems = panel.match(/localStorage\.setItem/g) || [];
    assert.strictEqual(setItems.length, 1, 'localStorage.setItem لازم مرة وحدة بس (رمز الجلسة)');
    assert.ok(!/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(panel), 'اللوحة فيها إيميل!');
    // ما في توكن مكتوب بالصفحة: ما في نص سداسي عشري طويل (قيمة رمز)
    assert.ok(!/["'][A-Fa-f0-9]{32,}["']/.test(panel), 'اللوحة فيها قيمة رمز مكتوبة!');
    assert.ok(panel.includes('id="panelTokenInput"'), 'حقل لصق رمز اللوحة (البديل) مش موجود');
    assert.ok(panel.includes('zrb-bot-panel-token'), 'مفتاح تخزين رمز اللوحة مش موجود');
    assert.ok(panel.includes("Authorization"), 'اللوحة ما بتبعت ترويسة المصادقة');
  });

  await check('affiliates: GET /referrals — نقرات روابط المسوّقين + فلترة بـ ref + حد limit', async () => {
    // بذرة نقرات وهمية: مسوّقان، 3 نقرات
    fakeClicks.length = 0;
    const seed = [
      { ref_code: 'ZR-AAAAAA', book_id: 'book-1' },
      { ref_code: 'ZR-AAAAAA', book_id: 'book-2' },
      { ref_code: 'ZR-BBBBBB', book_id: 'book-1' },
    ];
    for (const r of seed) {
      fakeClickClock += 1000;
      fakeClicks.push({ id: ++fakeClickId, ...r, created_at: new Date(fakeClickClock).toISOString() });
    }
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const allRes = await botFetch(`${base}/referrals`);
      assert.strictEqual(allRes.status, 200);
      const all = await allRes.json();
      assert.strictEqual(all.ok, true);
      assert.strictEqual(all.total, 3);
      assert.strictEqual(all.referrals.length, 3);
      assert.deepStrictEqual(all.byRef, { 'ZR-AAAAAA': 2, 'ZR-BBBBBB': 1 });
      // الأحدث أولاً
      assert.strictEqual(all.referrals[0].ref_code, 'ZR-BBBBBB');

      const oneRes = await botFetch(`${base}/referrals?ref=ZR-AAAAAA`);
      const one = await oneRes.json();
      assert.strictEqual(one.total, 2);
      assert.ok(one.referrals.every((r) => r.ref_code === 'ZR-AAAAAA'));

      const limRes = await botFetch(`${base}/referrals?limit=1`);
      const lim = await limRes.json();
      assert.strictEqual(lim.referrals.length, 1);
      assert.strictEqual(lim.total, 1);

      const noneRes = await botFetch(`${base}/referrals?ref=ZR-ZZZZZZ`);
      const none = await noneRes.json();
      assert.strictEqual(none.total, 0);
      assert.deepStrictEqual(none.byRef, {});
    } finally {
      srv.close();
    }
  });

  // ── v1.5.0: كتاب مش موجود + طلب كتاب + اكتشف الكتب + تحليل الوصل + استلام تلقائي ──
  await check('v1.5.0: كتاب مش موجود — «هل يوجد كتاب السحر الأسود» → «لسا لا يوجد» + بداية طلب الكتاب', async () => {
    const r = await buildReply('هل يوجد كتاب السحر الأسود', 't-bookreq-1');
    assert.ok(r.includes('لسا لا يوجد'), `الرد: ${r}`);
    assert.ok(r.includes('السحر الاسود'), 'لازم يذكر اسم الكتاب اللي انطلب');
    assert.ok(!r.includes('ما بعرف'), 'ممنوع «ما بعرف»');
    assert.ok(!r.includes('1. فإنك بأعيننا'), 'لازم ما يعرض قائمة الكتب بدل طلب الكتاب');
    // كتاب موجود لسا بيرد عادي — «هل يوجد كتاب ايمان» بيرد بكتب الإيمان مش بطلب كتاب
    const r2 = await buildReply('هل يوجد كتاب ايمان', 't-bookreq-2');
    assert.ok(r2.includes('فإنك بأعيننا'), `الرد: ${r2}`);
    assert.ok(!r2.includes('لسا لا يوجد'), 'كتاب الإيمان موجود — ما لازم يبدأ طلب كتاب');
  });

  await check('v1.5.4: طلب كتاب — التدفق كامل بلا شفرة (كتاب → اسم «محمد» → استلام + عربون) + حفظ مع كود مولّد', async () => {
    fakeBookRequests.length = 0;
    const jid = '970599000104@s.whatsapp.net';
    let r = await buildReply('هل يوجد كتاب السحر الأسود', jid);
    assert.ok(r.includes('لسا لا يوجد'), `الرد: ${r}`);
    // الاسم «محمد» — اسم زبون عادي، بيتسجّل كاسم مش تحويل لصاحب المتجر
    r = await buildReply('محمد', jid);
    assert.ok(r.includes('تم استلام طلبك يرجى الانتظار'), `الرد: ${r}`);
    assert.ok(!r.includes('شفرة'), `الرد لسا فيه سؤال شفرة: ${r}`);
    assert.ok(!r.includes('جاري'), 'الاسم ما لازم يتحوّل لصاحب المتجر');
    const extra = takeExtraReply(jid);
    assert.ok(extra && extra.includes('نصف المبلغ'), `الرسالة التانية (العربون): ${extra}`);
    assert.ok(extra.includes('0599624258'), 'العربون لازم يذكر رقم الدفع');
    assert.strictEqual(fakeBookRequests.length, 1, 'لازم صف طلب كتاب واحد');
    assert.strictEqual(fakeBookRequests[0].book_title, 'السحر الاسود');
    assert.strictEqual(fakeBookRequests[0].name, 'محمد');
    assert.match(fakeBookRequests[0].site_code, /^ZR-[A-HJ-KM-NP-TV-Z2-9]{6}$/, `كود الطلب: ${fakeBookRequests[0].site_code}`);
    assert.strictEqual(fakeBookRequests[0].status, 'pending');
    assert.strictEqual(fakeBookRequests[0].sender_mask, '0104', 'القناع لازم آخر 4 أرقام بس');
    // العربون بكلام «تم التحويل» → الحالة deposit
    r = await buildReply('تم التحويل', jid);
    assert.ok(r.includes('تم استلام طلبك، طلبك جاري المعاينة والتحقق منه'), `الرد: ${r}`);
    assert.ok(!r.includes('تم تأكيد الدفع'), 'ممنوع ادّعاء تأكيد الدفع من كلام الزبون');
    assert.strictEqual(fakeBookRequests[0].status, 'deposit');
  });

  await check('v1.5.4: طلب كتاب — إلغاء قبل الاسم ما بيحفظ شي، و«123» بانتظار العربون → تذكير بالوصل', async () => {
    fakeBookRequests.length = 0;
    const jid = 't-bookreq-cancel';
    let r = await buildReply('اطلب كتاب', jid);
    assert.ok(r.includes('شو اسم الكتاب'), `الرد: ${r}`);
    r = await buildReply('كتاب الطبخ', jid);
    assert.ok(r.includes('شو اسمك'), `الرد: ${r}`);
    r = await buildReply('بطلت', jid);
    assert.ok(r.includes('ألغيت طلب الكتاب'), `الرد: ${r}`);
    assert.strictEqual(fakeBookRequests.length, 0, 'طلب ملغي قبل الاسم ما لازم ينحفظ');
    // تدفق تاني (برقم واتساب حقيقي وهمي — الحفظ بس للمرسلين الحقيقيين):
    // الاسم → حفظ + عربون؛ مدخل عشوائي بانتظار العربون → تذكير
    const jid2 = '970599000107@s.whatsapp.net';
    r = await buildReply('اطلب كتاب', jid2);
    assert.ok(r.includes('شو اسم الكتاب'), `الرد: ${r}`);
    r = await buildReply('كتاب الطبخ', jid2);
    assert.ok(r.includes('شو اسمك'), `الرد: ${r}`);
    r = await buildReply('سارة', jid2);
    assert.ok(r.includes('تم استلام طلبك يرجى الانتظار'), `الرد: ${r}`);
    assert.ok(!r.includes('شفرة'), `الرد لسا فيه سؤال شفرة: ${r}`);
    const extra = takeExtraReply(jid2);
    assert.ok(extra && extra.includes('نصف المبلغ'), `الرسالة التانية (العربون): ${extra}`);
    assert.strictEqual(fakeBookRequests.length, 1, 'لازم صف طلب كتاب واحد');
    r = await buildReply('123', jid2);
    assert.ok(r.includes('بانتظار صورة الوصل'), `مدخل عشوائي لازم يرجع تذكير بالوصل: ${r}`);
    assert.ok(!r.includes('عشرة أرقام'), `الرد لسا فيه سؤال شفرة: ${r}`);
  });

  // ══════════════════════════════════════════════════════════════════
  // v1.5.4 — إلغاء خطوة الشفرة نهائياً + شفرة الكتاب ZR-XXXXXX + إصلاح 413
  // ══════════════════════════════════════════════════════════════════
  await check('v1.5.4: كود الطلب — generateOrderCode بصيغة ZR-XXXXXX، و normalizeOrderCode بيقبل الصيغتين ويرفض الغلط', async () => {
    for (let i = 0; i < 20; i++) {
      const c = generateOrderCode();
      assert.match(c, /^ZR-[A-HJ-KM-NP-TV-Z2-9]{6}$/, `كود مولّد غلط: ${c}`);
      assert.strictEqual(c.length, 9, 'كود الطلب 9 أحرف (ZR- + 6)');
    }
    assert.strictEqual(normalizeOrderCode('ZR-ABC234'), 'ZR-ABC234');
    assert.strictEqual(normalizeOrderCode('ABC234'), 'ZR-ABC234');
    assert.strictEqual(normalizeOrderCode('zr-abc234'), 'ZR-ABC234');
    assert.strictEqual(normalizeOrderCode('  ZR-ABC234  '), 'ZR-ABC234');
    assert.strictEqual(normalizeOrderCode('1234567890'), null, 'شفرة الموقع القديمة (10 أرقام) مش كود طلب');
    assert.strictEqual(normalizeOrderCode('ZR-ABC12'), null, '5 أحرف لازم تنرفض');
    assert.strictEqual(normalizeOrderCode('ZR-ABC2344'), null, '7 أحرف لازم تنرفض');
    assert.strictEqual(normalizeOrderCode('ZR-ABC1I3'), null, 'حرف I الملتبس لازم ينرفض');
    assert.strictEqual(normalizeOrderCode(''), null);
    assert.strictEqual(normalizeOrderCode(null), null);
    // parseSiteCode بقيت أداة خالصة (v1.4.0) — بلا أي مسار محادثة
    assert.strictEqual(parseSiteCode('1234567890'), '1234567890');
    assert.strictEqual(parseSiteCode('12345'), null);
  });

  await check('v1.5.4: نصوص الإتمام بـ replies.json — لا سؤال شفرة، والإتمام فيه {code} + الكتاب + الرابط', async () => {
    for (const k of ['purchase_ask_code', 'bookreq_ask_code', 'maint_ask_code', 'code_invalid', 'code_no_code_help', 'purchase_code_saved', 'purchase_code_skipped']) {
      assert.ok(!(k in REPLIES.replies), `المفتاح العربي ${k} لسا موجود`);
      assert.ok(!(k in REPLIES.en), `المفتاح الإنجليزي ${k} لسا موجود`);
    }
    assert.ok(REPLIES.replies.purchase_confirmed.includes('{code}'), 'الإتمام العربي لازم فيه {code}');
    assert.ok(REPLIES.replies.purchase_confirmed.includes('{title}'), 'الإتمام العربي لازم فيه {title}');
    assert.ok(REPLIES.replies.purchase_confirmed.includes('{store_url}'), 'الإتمام العربي لازم فيه {store_url}');
    assert.ok(REPLIES.replies.purchase_confirmed.includes('تم تأكيد الدفع'), 'الإتمام لازم يبدأ بتأكيد الدفع');
    assert.ok(!REPLIES.replies.purchase_confirmed.includes('شفرتك'), 'الإتمام ما لازم يسأل عن شفرة');
    assert.ok(REPLIES.en.purchase_confirmed.includes('{code}') && REPLIES.en.purchase_confirmed.includes('Payment confirmed'), 'الإتمام الإنجليزي لازم فيه الكود وتأكيد الدفع');
    assert.ok(REPLIES.replies.bookreq_confirmed.includes('{code}') && REPLIES.replies.bookreq_confirmed.includes('{title}'), 'إتمام طلب الكتاب لازم فيه الكود والكتاب');
    assert.ok(REPLIES.replies.bookreq_confirmed.includes('تم تأكيد طلب كتابك'), 'إتمام طلب الكتاب لازم يحافظ على جملة التأكيد');
    assert.ok(REPLIES.en.bookreq_confirmed.includes('{code}'), 'إتمام طلب الكتاب الإنجليزي لازم فيه الكود');
    // حقائق الذكاء والـ prompt ما عاد فيهم أي أمر بطلب الشفرة
    assert.ok(REPLIES.ai.facts.includes('شفرة العميل'), 'الحقائق لازم تشرح شفرة العميل التلقائية');
    assert.ok(REPLIES.ai.facts.includes('تلقائياً'), 'الحقائق لازم تقول إن الشفرة بتنبعت تلقائياً');
    assert.ok(!REPLIES.ai.facts.includes('بيطلب شفرته'), 'الحقائق لسا فيها طلب شفرة');
    assert.ok(!REPLIES.ai.system_prompt.includes('اطلب شفرته'), 'الـ prompt لسا فيه طلب شفرة');
    assert.ok(REPLIES.ai.facts.includes('ZR-XXXXXX'), 'الحقائق لازم تشرح شفرة الكتاب');
    // قالب syncFacts (بيعيد توليد الحقائق عند كل /config) — لازم يكون محدّث كمان
    applyReplies(JSON.parse(JSON.stringify(REPLIES)));
    const facts = getDerived().facts;
    assert.ok(facts.includes('شفرة العميل'), 'حقائق syncFacts لازم تشرح شفرة العميل التلقائية');
    assert.ok(!facts.includes('بيطلب شفرته'), 'حقائق syncFacts لسا فيها طلب شفرة');
    assert.ok(facts.includes('ZR-XXXXXX'), 'حقائق syncFacts لازم تشرح شفرة الكتاب');
  });

  await check('v1.5.4: تأكيد طلب قديم بحالة awaiting_code (من v1.5.3) بيكمل بكود مولّد، وكود غلط من اللوحة → 400', async () => {
    fakePurchases.length = 0;
    const jid = '970599123458@s.whatsapp.net';
    await buildReply('مرحبا', jid); // جلسة عشان findJidByMask يلاقي المحادثة
    // صف قديم: دفعه اتأكّد بس ضل بانتظار الشفرة، وبلا كود محفوظ
    fakePurchClock += 1000;
    fakePurchases.push({ id: ++fakePurchId, sender_mask: '3458', book_n: 1, book_title: 'فإنك بأعيننا', method: 'jawwal', status: 'awaiting_code', site_code: null, bank_needed: false, created_at: new Date(fakePurchClock).toISOString() });
    const id = fakePurchases[0].id;
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      sent.length = 0;
      const okRes = await botFetch(`${base}/purchases/${id}/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      assert.strictEqual(okRes.status, 200);
      const okBody = await okRes.json();
      assert.strictEqual(okBody.confirmed, true);
      assert.match(okBody.code, /^ZR-[A-HJ-KM-NP-TV-Z2-9]{6}$/, `الكود المولّد: ${okBody.code}`);
      assert.strictEqual(fakePurchases[0].status, 'done');
      assert.strictEqual(fakePurchases[0].site_code, okBody.code);
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0].jid, jid);
      assert.ok(sent[0].body.includes('فإنك بأعيننا'), `الرسالة: ${sent[0].body}`);
      assert.ok(sent[0].body.includes(okBody.code), `الرسالة لازم فيها الكود: ${sent[0].body}`);
      assert.ok(sent[0].body.includes('https://salahzarab.com/'), `الرسالة لازم فيها الرابط: ${sent[0].body}`);
      // كود غلط من اللوحة على طلب جديد → 400 والطلب بضل بانتظار التأكيد
      fakePurchClock += 1000;
      fakePurchases.push({ id: ++fakePurchId, sender_mask: '3458', book_n: 2, book_title: 'وجدت نفسي', method: 'palpay', status: 'awaiting_confirm', site_code: null, bank_needed: false, created_at: new Date(fakePurchClock).toISOString() });
      const id2 = fakePurchases[1].id;
      const badRes = await botFetch(`${base}/purchases/${id2}/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '12345' }) });
      assert.strictEqual(badRes.status, 400);
      assert.strictEqual((await badRes.json()).reason, 'invalid_code');
      assert.strictEqual(fakePurchases[1].status, 'awaiting_confirm', 'طلب مرفوض الكود لازم يضل بانتظار التأكيد');
      assert.strictEqual(sent.length, 1, 'لازم ما تنبعت رسالة للكود الغلط');
    } finally {
      srv.close();
    }
  });

  await check('v1.5.4: صيانة — إنجليزي: «my book did not arrive» → تذكرة مباشرة بلا شفرة', async () => {
    const jid = '970599777890@s.whatsapp.net';
    const r = await buildReply('my book did not arrive', jid);
    assert.ok(r.includes('reached support'), `الرد الإنجليزي: ${r}`);
    assert.ok(!r.toLowerCase().includes('code'), `الرد الإنجليزي لسا فيه شفرة: ${r}`);
  });

  await check('v1.5.4: /config — إعادة نشر الإعدادات الكاملة (~28KB) بتنجح، وجسم ~180KB بيتقبل (إصلاح 413)', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const post = async (body) => botFetch(`${base}/config`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      // الإعدادات الكاملة من الملف (~28KB) — هاد اللي كان بيفشل حياً بـ 413
      const full = await post({ replies: JSON.parse(JSON.stringify(REPLIES)) });
      assert.strictEqual(full.status, 200, 'إعادة نشر الإعدادات الكاملة لازم تنجح مش 413');
      assert.strictEqual((await full.json()).ok, true);
      // جسم ~180KB (أكبر من حد 64KB القديم بكتير) — لازم يتقبل مع الحد الجديد
      const big = await post({ replies: { ...JSON.parse(JSON.stringify(REPLIES)), _pad: 'x'.repeat(150000) } });
      assert.strictEqual(big.status, 200, 'جسم 180KB لازم يتقبل بعد رفع الحد');
      // جسم ~280KB (فوق حد 200KB الجديد) — لسا لازم ينرفض بـ 413
      const tooBig = await post({ replies: { ...JSON.parse(JSON.stringify(REPLIES)), _pad: 'x'.repeat(250000) } });
      assert.strictEqual(tooBig.status, 413, 'جسم فوق الحد لازم يرجع 413');
      // رجّع الإعدادات الأصلية
      const back = await post({ replies: JSON.parse(JSON.stringify(REPLIES)) });
      assert.strictEqual(back.status, 200);
    } finally {
      srv.close();
    }
  });

  await check('v1.5.4: اللوحة — حقل «الشفرة» بأقسام الطلبات وطلبات الكتب + زر التأكيد بيبعت الكود', async () => {
    const panelPath = path.join(__dirname, 'bot-panel', 'index.html');
    const panel = fs.readFileSync(panelPath, 'utf8');
    assert.ok(panel.includes('code-purchase-'), 'قسم الطلبات ما فيه حقل شفرة');
    assert.ok(panel.includes('code-bookreq-'), 'قسم طلبات الكتب ما فيه حقل شفرة');
    assert.ok(panel.includes('genOrderCode'), 'اللوحة ما فيها مولّد كود الطلب للتعبئة المسبقة');
    assert.ok(panel.includes("'/purchases/' + id + '/confirm'"), 'تأكيد الشراء لازم ينادي /purchases/:id/confirm');
    assert.ok(panel.includes("'/book-requests/' + id + '/confirm'"), 'تأكيد طلب الكتاب لازم ينادي /book-requests/:id/confirm');
    assert.ok(panel.includes('JSON.stringify({ code })'), 'زر التأكيد لازم يبعت الكود بالجسم');
    assert.ok(panel.includes('شفرة الكتاب'), 'اللوحة ما فيها تسمية «شفرة الكتاب»');
    assert.ok(!panel.includes('بيطلب منه شفرته من الموقع'), 'وصف قسم الطلبات لسا فيه سؤال الشفرة');
    assert.ok(!panel.includes('شفرة الموقع'), 'اللوحة لسا فيها عرض «شفرة الموقع» القديم');
    assert.ok(!panel.includes('بيفحص حساب الزبون بالشفرة'), 'وصف الصيانة لسا فيه الشفرة');
    assert.ok(panel.includes('🔧 الصيانة — لسند'), 'قسم الصيانة مش موسوم «لسند»');
    assert.ok(panel.includes('لسند</span>'), 'تذاكر الصيانة مش موسومة «لسند»');
    // نسخة gh-pages-shell لازم تضل مطابقة
    const shellPanel = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'whacka-rescue', 'gh-pages-shell', 'bot-panel', 'index.html'), 'utf8');
    assert.strictEqual(shellPanel, panel, 'نسختا اللوحة مش متطابقتين!');
  });

  // v1.5.5 — شفرة لكل كتاب + فحص الشفرة باللوحة + التأكيد بعد التحويل
  // ══════════════════════════════════════════════════════════════════
  await check('v1.5.5: /lookup-code — طلب شراء موجود (حروف صغيرة + شرطة زايدة) + الفحص للقراءة فقط', async () => {
    fakePurchases.length = 0;
    fakePurchClock += 1000;
    fakePurchases.push({ id: ++fakePurchId, sender_mask: '3458', book_n: 1, book_title: 'فإنك بأعيننا', method: 'jawwal', status: 'awaiting_confirm', site_code: 'ZR-ABC234', bank_needed: false, created_at: new Date(fakePurchClock).toISOString() });
    const before = JSON.stringify(fakePurchases[0]);
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const res = await botFetch(`${base}/lookup-code?code=${encodeURIComponent('abc-234')}`);
      assert.strictEqual(res.status, 200);
      const b = await res.json();
      assert.strictEqual(b.ok, true);
      assert.strictEqual(b.found, true);
      assert.strictEqual(b.type, 'purchase');
      assert.strictEqual(b.id, fakePurchases[0].id);
      assert.strictEqual(b.bookTitle, 'فإنك بأعيننا');
      assert.strictEqual(b.mask, '3458');
      assert.strictEqual(b.method, 'jawwal');
      assert.strictEqual(b.status, 'awaiting_confirm');
      assert.strictEqual(b.receipt, true, 'الوصل لازم يكون واصل بانتظار التأكيد');
      assert.strictEqual(b.code, 'ZR-ABC234');
      assert.ok(b.createdAt, 'لازم فيه تاريخ الإنشاء');
      assert.strictEqual(JSON.stringify(fakePurchases[0]), before, 'الفحص لازم ما يغيّر أي بيانات');
    } finally {
      srv.close();
    }
  });

  await check('v1.5.5: /lookup-code — طلب كتاب موجود + مش موجود + كود ناقص → 400 + كود غلط → 400 + بلا توكن → 401', async () => {
    fakeBookRequests.length = 0;
    fakeBookReqClock += 1000;
    fakeBookRequests.push({ id: ++fakeBookReqId, sender_mask: '7890', name: 'محمد', site_code: 'ZR-DEF567', book_title: 'العادات الذرية', status: 'deposit', created_at: new Date(fakeBookReqClock).toISOString() });
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const okRes = await botFetch(`${base}/lookup-code?code=ZR-DEF567`);
      assert.strictEqual(okRes.status, 200);
      const okBody = await okRes.json();
      assert.strictEqual(okBody.found, true);
      assert.strictEqual(okBody.type, 'book_request');
      assert.strictEqual(okBody.bookTitle, 'العادات الذرية');
      assert.strictEqual(okBody.mask, '7890');
      assert.strictEqual(okBody.method, null, 'طلب الكتاب ما إلو طريقة دفع');
      assert.strictEqual(okBody.status, 'deposit');
      assert.strictEqual(okBody.receipt, true, 'العربون وصل بالحالة deposit');
      assert.strictEqual(okBody.code, 'ZR-DEF567');

      const missRes = await botFetch(`${base}/lookup-code?code=ZR-ZZZ999`);
      assert.strictEqual(missRes.status, 200);
      const missBody = await missRes.json();
      assert.strictEqual(missBody.found, false);
      assert.strictEqual(missBody.hint, undefined, 'كود صالح مش موجود ما إلو تلميح');

      const emptyRes = await botFetch(`${base}/lookup-code`);
      assert.strictEqual(emptyRes.status, 400);
      assert.strictEqual((await emptyRes.json()).reason, 'missing_code');

      const badRes = await botFetch(`${base}/lookup-code?code=12345`);
      assert.strictEqual(badRes.status, 400);
      assert.strictEqual((await badRes.json()).reason, 'invalid_code');

      const noToken = await realFetch(`${base}/lookup-code?code=ZR-DEF567`);
      assert.strictEqual(noToken.status, 401, 'الفحص مقفل بالتوكن — بلا رمز لازم 401');
    } finally {
      srv.close();
    }
  });

  await check('v1.5.5: /lookup-code — إدخال 10 أرقام → hint device_code، واللوحة بتشرح الفرق', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const res = await botFetch(`${base}/lookup-code?code=${encodeURIComponent('123 456 7890')}`);
      assert.strictEqual(res.status, 200);
      const b = await res.json();
      assert.strictEqual(b.found, false);
      assert.strictEqual(b.hint, 'device_code');
    } finally {
      srv.close();
    }
    const panel = fs.readFileSync(path.join(__dirname, 'bot-panel', 'index.html'), 'utf8');
    assert.ok(panel.includes('هذه شفرة جهاز من المتجر'), 'اللوحة لازم تشرح إن 10 أرقام شفرة جهاز مش شفرة كتاب');
    assert.ok(panel.includes('شفرة الكتاب بتبدأ بـ ZR-'), 'اللوحة لازم تقول شفرة الكتاب بتبدأ بـ ZR-');
  });

  // ── (v1.5.6) التحقق العام من شفرة طلب مكتمل — GET /verify-order-code ──
  await check('v1.5.6: /verify-order-code — شفرة شراء done صالحة → valid:true + title، وبلا أي بيانات زبون', async () => {
    fakePurchases.length = 0;
    fakePurchClock += 1000;
    fakePurchases.push({ id: ++fakePurchId, sender_mask: '3458', book_n: 1, book_title: 'فإنك بأعيننا', method: 'jawwal', status: 'done', site_code: 'ZR-ABCD23', bank_needed: false, created_at: new Date(fakePurchClock).toISOString() });
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      // حروف صغيرة + فراغات وشرطات زايدة — التنظيف لازم يقبلها
      const res = await realFetch(`${base}/verify-order-code?code=${encodeURIComponent(' zr - abcd - 23 ')}`);
      assert.strictEqual(res.status, 200);
      const b = await res.json();
      assert.deepStrictEqual(Object.keys(b).sort(), ['title', 'valid'], 'الرد لازم يكون بس valid + title');
      assert.strictEqual(b.valid, true);
      assert.strictEqual(b.title, 'فإنك بأعيننا');
      const raw = JSON.stringify(b);
      assert.ok(!raw.includes('3458'), 'الرد سرّب mask الزبون');
      assert.ok(!raw.includes('jawwal'), 'الرد سرّب طريقة الدفع');
    } finally {
      srv.close();
    }
  });

  await check('v1.5.6: /verify-order-code — شفرة شراء مش مكتملة (awaiting_confirm) → valid:false', async () => {
    fakePurchases.length = 0;
    fakePurchClock += 1000;
    fakePurchases.push({ id: ++fakePurchId, sender_mask: '3458', book_n: 2, book_title: 'وجدت نفسي', method: 'jawwal', status: 'awaiting_confirm', site_code: 'ZR-EFGH45', bank_needed: false, created_at: new Date(fakePurchClock).toISOString() });
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const res = await realFetch(`${base}/verify-order-code?code=ZR-EFGH45`);
      assert.strictEqual(res.status, 200);
      const b = await res.json();
      assert.strictEqual(b.valid, false);
      assert.strictEqual(b.title, undefined, 'شفرة مش مكتملة ما لازم ترجع عنوان الكتاب');
      assert.ok(!JSON.stringify(b).includes('وجدت نفسي'), 'الرد سرّب عنوان كتاب غير مكتمل');
    } finally {
      srv.close();
    }
  });

  await check('v1.5.6: /verify-order-code — شفرة طلب كتاب → valid:false + hint book_request', async () => {
    fakeBookRequests.length = 0;
    fakeBookReqClock += 1000;
    fakeBookRequests.push({ id: ++fakeBookReqId, sender_mask: '7890', name: 'محمد', site_code: 'ZR-JKMN67', book_title: 'العادات الذرية', status: 'deposit', created_at: new Date(fakeBookReqClock).toISOString() });
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const res = await realFetch(`${base}/verify-order-code?code=ZR-JKMN67`);
      assert.strictEqual(res.status, 200);
      const b = await res.json();
      assert.strictEqual(b.valid, false);
      assert.strictEqual(b.hint, 'book_request');
      assert.strictEqual(b.title, undefined, 'طلب كتاب ما لازم يرجع عنوان');
    } finally {
      srv.close();
    }
  });

  await check('v1.5.6: /verify-order-code — شفرة غير موجودة → valid:false، وكود فاضي → 400 missing_code', async () => {
    fakePurchases.length = 0;
    fakeBookRequests.length = 0;
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const miss = await realFetch(`${base}/verify-order-code?code=ZR-ZZZZ99`);
      assert.strictEqual(miss.status, 200);
      const missBody = await miss.json();
      assert.strictEqual(missBody.valid, false);
      assert.strictEqual(missBody.hint, undefined, 'كود مش موجود ما إلو تلميح');

      const empty = await realFetch(`${base}/verify-order-code`);
      assert.strictEqual(empty.status, 400);
      assert.deepStrictEqual(await empty.json(), { ok: false, error: 'missing_code' });

      const spaces = await realFetch(`${base}/verify-order-code?code=${encodeURIComponent('   ')}`);
      assert.strictEqual(spaces.status, 400);
      assert.deepStrictEqual(await spaces.json(), { ok: false, error: 'missing_code' });
    } finally {
      srv.close();
    }
  });

  await check('v1.5.6: /verify-order-code — عامة بلا توكن (ليست 401) حتى مع PANEL_TOKEN مضبوط', async () => {
    fakePurchases.length = 0;
    fakePurchClock += 1000;
    fakePurchases.push({ id: ++fakePurchId, sender_mask: '3458', book_n: 1, book_title: 'فإنك بأعيننا', method: 'jawwal', status: 'done', site_code: 'ZR-ABCD23', bank_needed: false, created_at: new Date(fakePurchClock).toISOString() });
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      // بلا أي Authorization — لو النقطة مقفولة كانت رجعت 401
      const res = await realFetch(`${base}/verify-order-code?code=ZR-ABCD23`);
      assert.strictEqual(res.status, 200, 'النقطة العامة بلا توكن لازم 200 مش 401');
      assert.strictEqual((await res.json()).valid, true);
      // وبنفس الوقت /lookup-code المقفولة لسا بلا توكن → 401 (ما انكسر القفل)
      const gated = await realFetch(`${base}/lookup-code?code=ZR-ABCD23`);
      assert.strictEqual(gated.status, 401, '/lookup-code لازم تضل مقفولة بلا توكن');
    } finally {
      srv.close();
    }
  });

  await check('v1.5.6: /verify-order-code — CORS بلا تغيير: أصل المتجر بياخد سماح، وأصل غريب ما بياخد', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const store = await realFetch(`${base}/verify-order-code?code=ZR-ZZZZ99`, { headers: { Origin: 'https://00dust81-hub.github.io' } });
      assert.strictEqual(store.status, 200);
      assert.strictEqual(store.headers.get('access-control-allow-origin'), 'https://00dust81-hub.github.io', 'أصل المتجر لازم ياخد سماح CORS');
      // (v1.5.7) المتجر على salahzarab.com — لازم ياخد سماح كمان
      const live = await realFetch(`${base}/verify-order-code?code=ZR-ZZZZ99`, { headers: { Origin: 'https://salahzarab.com' } });
      assert.strictEqual(live.status, 200);
      assert.strictEqual(live.headers.get('access-control-allow-origin'), 'https://salahzarab.com', 'أصل المتجر الجديد (salahzarab.com) لازم ياخد سماح CORS');
      const evil = await realFetch(`${base}/verify-order-code?code=ZR-ZZZZ99`, { headers: { Origin: 'https://evil.example.com' } });
      assert.strictEqual(evil.status, 200);
      assert.strictEqual(evil.headers.get('access-control-allow-origin'), null, 'أصل غريب ما لازم ياخد سماح CORS');
      const local = await realFetch(`${base}/verify-order-code?code=ZR-ZZZZ99`, { headers: { Origin: 'http://localhost:3000' } });
      assert.strictEqual(local.headers.get('access-control-allow-origin'), 'http://localhost:3000', 'localhost لازم يضل مسموح للتطوير');
      const preflight = await realFetch(`${base}/verify-order-code?code=ZR-ZZZZ99`, { method: 'OPTIONS', headers: { Origin: 'https://00dust81-hub.github.io', 'Access-Control-Request-Method': 'GET' } });
      assert.strictEqual(preflight.status, 204);
      assert.strictEqual(preflight.headers.get('access-control-allow-origin'), 'https://00dust81-hub.github.io');
    } finally {
      srv.close();
    }
  });

  await check('v1.5.6: /verify-order-code — حد المعدل: 10 محاولات / 15 دقيقة لكل IP، والمحاولة 11 → 429', async () => {
    clearVerifyOrderCodeAttempts();
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      for (let i = 1; i <= 11; i++) {
        const res = await realFetch(`${base}/verify-order-code?code=ZR-ZZZZ99`);
        if (i <= 10) {
          assert.strictEqual(res.status, 200, `المحاولة ${i} لازم 200 (وصل ${res.status})`);
          assert.strictEqual((await res.json()).valid, false);
        } else {
          assert.strictEqual(res.status, 429, 'المحاولة 11 لازم 429');
          assert.deepStrictEqual(await res.json(), { ok: false, error: 'rate_limited' });
        }
      }
      // IP تاني (عبر X-Forwarded-For) ما تأثر بالحد — حصته لحاله
      const other = await realFetch(`${base}/verify-order-code?code=ZR-ZZZZ99`, { headers: { 'X-Forwarded-For': '203.0.113.7' } });
      assert.strictEqual(other.status, 200, 'IP مختلف لازم ما يتأثر بحد IP الأول');
    } finally {
      clearVerifyOrderCodeAttempts();
      srv.close();
    }
  });

  await check('v1.5.5: الفحص → تأكيد — الكود من نتيجة الفحص بيأكّد الطلب والبوت بيبعت «شفرة كتابك»', async () => {
    fakePurchases.length = 0;
    applyReplies(JSON.parse(JSON.stringify(REPLIES))); // الردود الحقيقية (شفرة كتابك)
    const jid = '970599123458@s.whatsapp.net';
    await buildReply('مرحبا', jid); // جلسة عشان findJidByMask يلاقي المحادثة
    fakePurchClock += 1000;
    fakePurchases.push({ id: ++fakePurchId, sender_mask: '3458', book_n: 1, book_title: 'فإنك بأعيننا', method: 'jawwal', status: 'awaiting_confirm', site_code: 'ZR-ABC234', bank_needed: false, created_at: new Date(fakePurchClock).toISOString() });
    const id = fakePurchases[0].id;
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const lookRes = await botFetch(`${base}/lookup-code?code=ZR-ABC234`);
      const lookBody = await lookRes.json();
      assert.strictEqual(lookBody.found, true);
      sent.length = 0;
      const okRes = await botFetch(`${base}/purchases/${id}/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: lookBody.code }) });
      assert.strictEqual(okRes.status, 200);
      const okBody = await okRes.json();
      assert.strictEqual(okBody.confirmed, true);
      assert.strictEqual(okBody.code, 'ZR-ABC234');
      assert.strictEqual(fakePurchases[0].status, 'done');
      assert.strictEqual(sent.length, 1);
      assert.ok(sent[0].body.includes('شفرة كتابك: ZR-ABC234'), `رسالة الإتمام: ${sent[0].body}`);
    } finally {
      srv.close();
    }
  });

  await check('v1.5.5: نصوص الإتمام — «شفرة كتابك» بدل «شفرة طلبك» + حقائق syncFacts بتقول «شفرة الكتاب»', async () => {
    assert.ok(REPLIES.replies.purchase_confirmed.includes('شفرة كتابك: {code}'), 'إتمام الشراء لازم يقول «شفرة كتابك»');
    assert.ok(!REPLIES.replies.purchase_confirmed.includes('شفرة طلبك'), 'إتمام الشراء لسا فيه «شفرة طلبك»');
    assert.ok(REPLIES.replies.bookreq_confirmed.includes('شفرة كتابك: {code}'), 'إتمام طلب الكتاب لازم يقول «شفرة كتابك»');
    assert.ok(!REPLIES.replies.bookreq_confirmed.includes('شفرة طلبك'), 'إتمام طلب الكتاب لسا فيه «شفرة طلبك»');
    assert.ok(REPLIES.en.purchase_confirmed.includes('Your book code: {code}'), 'الإتمام الإنجليزي لازم يقول «Your book code»');
    assert.ok(REPLIES.en.bookreq_confirmed.includes('Your book code: {code}'), 'إتمام طلب الكتاب الإنجليزي لازم يقول «Your book code»');
    applyReplies(JSON.parse(JSON.stringify(REPLIES)));
    const facts = getDerived().facts;
    assert.ok(facts.includes('شفرة الكتاب'), 'حقائق syncFacts لازم تقول «شفرة الكتاب»');
    assert.ok(!facts.includes('شفرة الطلب'), 'حقائق syncFacts لسا فيها «شفرة الطلب»');
    assert.ok(facts.includes('ZR-XXXXXX'), 'حقائق syncFacts لازم تشرح الشفرة');
  });

  await check('v1.5.5: اللوحة — قسم «🔍 فحص شفرة» + تسمية «شفرة الكتاب» + سطر التأكيد بعد التحويل', async () => {
    const panelPath = path.join(__dirname, 'bot-panel', 'index.html');
    const panel = fs.readFileSync(panelPath, 'utf8');
    assert.ok(panel.includes('🔍 فحص شفرة'), 'اللوحة ما فيها قسم فحص الشفرة');
    assert.ok(panel.includes('lookupCodeInput'), 'قسم الفحص ما فيه خانة إدخال');
    assert.ok(panel.includes("'/lookup-code?code='"), 'الفحص لازم ينادي /lookup-code');
    assert.ok(panel.includes('confirmLookup'), 'نتيجة الفحص ما فيها زر تأكيد');
    assert.ok(panel.includes('lookup-code-'), 'حقل شفرة نتيجة الفحص لازم يكون بمعرّف مميز');
    assert.ok(panel.includes('شفرة الكتاب'), 'اللوحة ما فيها تسمية «شفرة الكتاب»');
    assert.ok(panel.includes('أكّد بس بعد ما تشوف التحويل على واتساب'), 'اللوحة ما فيها سطر «أكّد بس بعد ما تشوف التحويل على واتساب»');
    assert.ok(panel.includes('تم التأكيد ✅ والبوت بعت الشفرة للزبون'), 'بعد التأكيد من الفحص لازم تظهر رسالة «تم التأكيد ✅ والبوت بعت الشفرة للزبون»');
    assert.ok(!panel.includes('شفرة الطلب'), 'اللوحة لسا فيها «شفرة الطلب» القديمة');
    // نسخة gh-pages-shell لازم تضل مطابقة
    const shellPanel = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'whacka-rescue', 'gh-pages-shell', 'bot-panel', 'index.html'), 'utf8');
    assert.strictEqual(shellPanel, panel, 'نسختا اللوحة مش متطابقتين!');
  });

  await check('v1.5.0: طلب كتاب — شراء جديد وسط التدفق بيلغي الطلب وبيبدأ الشراء', async () => {
    fakeBookRequests.length = 0;
    const jid = 't-bookreq-purchase';
    let r = await buildReply('هل يوجد كتاب الطبخ', jid);
    assert.ok(r.includes('لسا لا يوجد'), `الرد: ${r}`);
    r = await buildReply('بدي اشتري', jid);
    assert.ok(r.includes('هل تريد حجز كتابك وشرائه'), `الرد: ${r}`);
    assert.strictEqual(fakeBookRequests.length, 0, 'طلب الكتاب لازم يتلغى لما يبدأ الشراء');
  });

  await check('v1.5.0: «اكتشف الكتب» — بيظهر مرتين بس بكل محادثة وبعدين بيختفي', async () => {
    const jid = 't-discover-1';
    const r1 = await buildReply('مرحبا', jid);
    assert.ok(r1.includes('ادخل واكتشف الكتب'), 'أول رد لازم فيه الاقتراح');
    const r2 = await buildReply('الكتب', jid);
    assert.ok(r2.includes('ادخل واكتشف الكتب'), 'تاني رد لازم فيه الاقتراح');
    const r3 = await buildReply('كم سعر الأول', jid);
    assert.ok(!r3.includes('ادخل واكتشف الكتب'), 'تالت رد لازم ما فيه الاقتراح');
    const r4 = await buildReply('مرحبا', jid);
    assert.ok(!r4.includes('ادخل واكتشف الكتب'), 'رابع رد لازم ما فيه الاقتراح');
    // محادثة تانية (مرسل تاني) — العداد مستقل
    const r5 = await buildReply('مرحبا', 't-discover-2');
    assert.ok(r5.includes('ادخل واكتشف الكتب'), 'مرسل جديد لازم يشوف الاقتراح');
  });

  await check('v1.5.0: تحليل صورة الوصل — Vision ناجح (mock) → تفاصيل دقيقة بدون ادّعاء تأكيد', async () => {
    const realFetchFn = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (typeof url === 'string' && url.includes('text.pollinations.ai')) {
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'المبلغ: 10 شيكل — جوال باي — التاريخ: 30 تشرين الثاني 2026 — الرقم: 0599624258' } }] }) };
      }
      return fakeSupabase(url, opts);
    };
    try {
      const analysis = await analyzeReceiptImage(Buffer.from('fake-jpeg-bytes'));
      assert.ok(analysis && analysis.includes('10 شيكل'), `التحليل: ${analysis}`);
      assert.ok(analysis.includes('جوال باي'), `التحليل: ${analysis}`);
      assert.ok(!analysis.includes('تم تأكيد الدفع'), 'التحليل ممنوع يدّعي تأكيد الدفع');
    } finally {
      globalThis.fetch = realFetchFn;
    }
  });

  await check('v1.5.0: تحليل صورة الوصل — Vision مرفوض (402) → null + الرد العام الصادق (تدفق عربون كامل بصورة)', async () => {
    setMediaDownloader(async () => Buffer.from('fake-jpeg-bytes'));
    const realFetchFn = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (typeof url === 'string' && url.includes('text.pollinations.ai')) {
        return { ok: false, status: 402, json: async () => ({}) };
      }
      return fakeSupabase(url, opts);
    };
    try {
      const analysis = await analyzeReceiptImage(Buffer.from('fake-jpeg-bytes'));
      assert.strictEqual(analysis, null, 'لما Vision يرفض (402)، التحليل لازم يكون null');
      // التدفق كامل: طلب كتاب → عربون بصورة وصل → الرد العام بدون تفاصيل مخترعة
      fakeBookRequests.length = 0;
      const jid = '970599000105@s.whatsapp.net';
      await buildReply('هل يوجد كتاب الطبخ الصحي', jid);
      await buildReply('سارة', jid);
      await buildReply('0987654321', jid);
      assert.strictEqual(fakeBookRequests.length, 1);
      sent.length = 0;
      await handleIncoming({ key: { remoteJid: jid, fromMe: false }, message: { imageMessage: { caption: '' } } });
      assert.ok(sent.some((s) => s.body.includes('تم استلام طلبك، طلبك جاري المعاينة والتحقق منه')), `الردود: ${JSON.stringify(sent.map((s) => s.body))}`);
      assert.ok(!sent.some((s) => s.body.includes('تم تأكيد الدفع')), 'ممنوع ادّعاء تأكيد الدفع');
      assert.strictEqual(fakeBookRequests[0].status, 'deposit');
    } finally {
      globalThis.fetch = realFetchFn;
      setMediaDownloader(null);
    }
  });

  await check('v1.5.0: صورة وصل شراء — التحليل بيتلحق بالرد العام (mock) + الحالة awaiting_confirm', async () => {
    fakePurchases.length = 0;
    const jid = '970599000107@s.whatsapp.net';
    await buildReply('بدي اشتري', jid);
    await buildReply('1', jid);
    await buildReply('1', jid);
    await buildReply('1', jid);
    const askReceipt = await buildReply('تم التحويل', jid);
    assert.ok(askReceipt.includes('صورة الوصل'), `الرد: ${askReceipt}`);
    setMediaDownloader(async () => Buffer.from('fake-jpeg-bytes'));
    const realFetchFn = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (typeof url === 'string' && url.includes('text.pollinations.ai')) {
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'المبلغ: 7 شيكل — جوال باي — الرقم: 0599624258' } }] }) };
      }
      return fakeSupabase(url, opts);
    };
    try {
      sent.length = 0;
      await handleIncoming({ key: { remoteJid: jid, fromMe: false }, message: { imageMessage: { caption: '' } } });
      const body = sent.map((s) => s.body).join('\n');
      assert.ok(body.includes('وصل الإيصال'), `الرد: ${body}`);
      assert.ok(body.includes('7 شيكل'), 'لازم تفاصيل التحليل تظهر بالرد');
      assert.ok(body.includes('اللي شفته بالصورة'), `الرد: ${body}`);
      assert.ok(!body.includes('تم تأكيد الدفع'), 'ممنوع ادّعاء تأكيد الدفع');
      assert.strictEqual(fakePurchases[0].status, 'awaiting_confirm');
    } finally {
      globalThis.fetch = realFetchFn;
      setMediaDownloader(null);
    }
  });

  await check('v1.5.0: الحارس — تحليل فيه مبلغ غير كتالوجي بيمر (allowAnyPrice)، وادّعاء الدفع بيرفض', async () => {
    const ok = aiGuard('المبلغ: 17 شيكل — جوال باي — التاريخ: 30 تشرين الثاني 2026', { allowAnyPrice: true });
    assert.ok(ok && ok.includes('17 شيكل'), `الحارس رفض تحليل سليم: ${ok}`);
    const bad = aiGuard('المبلغ: 17 شيكل — تم تأكيد الدفع ✅', { allowAnyPrice: true });
    assert.strictEqual(bad, null, 'ادّعاء تأكيد الدفع لازم يترفض حتى بالتحليل');
    const bad2 = aiGuard('المبلغ: 17 شيكل', null);
    assert.strictEqual(bad2, null, 'بدون allowAnyPrice، مبلغ غير كتالوجي لازم يترفض');
  });

  await check('v1.5.0: استلام تلقائي — أحمد بيرد خلال دقيقتين → البوت بيضل ساكت، وبعد 90 ثانية صمت بيرجع', async () => {
    setTakeoverDelayMs(150);
    try {
      sent.length = 0;
      const jid = '970599000101@s.whatsapp.net';
      await handleIncoming({ key: { remoteJid: jid, fromMe: false }, message: { conversation: 'بدي صاحب المتجر' } });
      assert.ok(sent.some((s) => s.body.includes('جاري')), 'لازم البوت يقول «جاري»');
      sent.length = 0;
      await new Promise((r) => setTimeout(r, 50));
      // أحمد بيرد من تلفونه — البوت ما بيرد على رسالته
      await handleIncoming({ key: { remoteJid: jid, fromMe: true, id: '3EB0AAAA0001' }, message: { conversation: 'أهلاً فيك، شو بدك؟' } });
      assert.strictEqual(sent.length, 0, 'البوت لازم ما يرد على رسالة أحمد');
      // الزبون بيرد — البوت لسا ساكت (أحمد عم يحكي)
      await handleIncoming({ key: { remoteJid: jid, fromMe: false }, message: { conversation: 'بدي كتاب فإنك بأعيننا' } });
      assert.strictEqual(sent.length, 0, 'البوت لازم يضل ساكت وأحمد عم يحكي');
      // العد بيخلص (150ms من رسالة أحمد) والزبون لسا بستنى → البوت بيرجع
      // (الانتظار 400ms — هامش واسع عشان ما يصير سباق توقيت تحت الحمل)
      await new Promise((r) => setTimeout(r, 400));
      assert.ok(sent.some((s) => s.body.includes('لسا معك')), `البوت لازم يرجع بعد الصمت: ${JSON.stringify(sent.map((s) => s.body))}`);
    } finally {
      setTakeoverDelayMs(90 * 1000);
    }
  });

  await check('v1.5.0: استلام تلقائي — 90 ثانية صمت بدون رد أحمد → البوت بيرجع، وبعدها بيرد عادي', async () => {
    setTakeoverDelayMs(120);
    try {
      sent.length = 0;
      const jid = '970599000102@s.whatsapp.net';
      await handleIncoming({ key: { remoteJid: jid, fromMe: false }, message: { conversation: 'بدي صاحب المتجر' } });
      assert.ok(sent.some((s) => s.body.includes('جاري')), 'لازم البوت يقول «جاري»');
      sent.length = 0;
      await handleIncoming({ key: { remoteJid: jid, fromMe: false }, message: { conversation: 'لسا هون؟' } });
      assert.strictEqual(sent.length, 0, 'البوت لازم يسكت بعد «جاري»');
      await new Promise((r) => setTimeout(r, 400));
      assert.ok(sent.some((s) => s.body.includes('لسا معك')), 'البوت لازم يرجع بعد الصمت');
      sent.length = 0;
      await handleIncoming({ key: { remoteJid: jid, fromMe: false }, message: { conversation: 'بدي كتاب' } });
      assert.ok(sent.length > 0, 'بعد الاستلام البوت لازم يرد عادي');
    } finally {
      setTakeoverDelayMs(90 * 1000);
    }
  });

  await check('v1.5.0: استلام تلقائي — أحمد رد والزبون ما كتب شي → ما في متابعة', async () => {
    setTakeoverDelayMs(100);
    try {
      sent.length = 0;
      const jid = '970599000103@s.whatsapp.net';
      await handleIncoming({ key: { remoteJid: jid, fromMe: false }, message: { conversation: 'بدي صاحب المتجر' } });
      sent.length = 0;
      await handleIncoming({ key: { remoteJid: jid, fromMe: true, id: '3EB0BBBB0002' }, message: { conversation: 'تفضل' } });
      await new Promise((r) => setTimeout(r, 350));
      assert.strictEqual(sent.length, 0, 'ما لازم يبعت متابعة إذا الزبون ما بستنى رد');
    } finally {
      setTakeoverDelayMs(90 * 1000);
    }
  });

  // ── v1.5.7 — البوت الاحترافي ──────────────────────────────────────────
  await check('v1.5.7: مهلة الاستلام الافتراضية = 90 ثانية', async () => {
    assert.strictEqual(getTakeoverDelayMs(), 90 * 1000, `المهلة الافتراضية: ${getTakeoverDelayMs()}ms`);
  });

  await check('v1.5.7: حقائق الذكاء — 541 كتاب + salahzarab.com، بلا مسابقة وبلا 5 دقائق', async () => {
    const synced = syncFacts(JSON.parse(JSON.stringify(REPLIES)));
    assert.ok(synced.ai.facts.includes('541'), 'الحقائق لازم تذكر 541 كتاب');
    assert.ok(synced.ai.facts.includes('https://salahzarab.com/'), 'الحقائق لازم فيها رابط المتجر الجديد');
    assert.ok(!synced.ai.facts.includes('اربح 100 دولار'), 'المسابقة المنتهية لازم تنشال من الحقائق');
    assert.ok(!synced.ai.facts.includes('5 دقائق'), 'الـ 5 دقائق لازم تنشال من الحقائق');
    assert.ok(synced.ai.facts.includes('90 ثانية'), 'الحقائق لازم تذكر مهلة الـ 90 ثانية');
    assert.ok(synced.ai.facts.includes('شفرة العميل'), 'الحقائق لازم تشرح شفرة العميل التلقائية');
    assert.strictEqual(REPLIES.ai.facts, synced.ai.facts, 'ملف replies.json لازم يطابق ناتج syncFacts');
  });

  await check('v1.5.7: شفرة العميل — حتمية من الرقم، 10 أرقام، وبتتبعت مرة واحدة بأول تواصل', async () => {
    const c1 = deriveCustomerCode('970599000201');
    const c2 = deriveCustomerCode('970599000201');
    assert.strictEqual(c1, c2, 'نفس الرقم لازم يعطي نفس الشفرة');
    assert.match(c1, /^[1-9]\d{9}$/, `صيغة الشفرة: ${c1}`);
    assert.notStrictEqual(c1, deriveCustomerCode('970599000202'), 'رقمين مختلفين لازم شفرتين مختلفتين');
    assert.strictEqual(prettyCustomerCode(c1).replace(/\s/g, ''), c1, 'التجميع بأزواج ما لازم يغيّر الأرقام');
    fakeCustomerCodes.length = 0;
    sent.length = 0; eventLog.length = 0;
    const jid = '970599000201@s.whatsapp.net';
    await handleIncoming({ key: { remoteJid: jid, fromMe: false, id: '3EB0CC010001' }, message: { conversation: 'مرحبا' } });
    assert.strictEqual(sent.length, 1, 'لازم رد واحد بأول تواصل');
    assert.ok(sent[0].body.includes('شفرتك بالمتجر'), `الرد لازم فيه الشفرة: ${sent[0].body}`);
    assert.ok(sent[0].body.includes('ماذا تريد'), 'الرد لازم فيه الترحيب الجديد');
    assert.ok(sent[0].body.replace(/\s/g, '').includes(c1), 'الشفرة نفسها لازم تكون بالرد');
    assert.strictEqual(fakeCustomerCodes.length, 1, 'الشفرة لازم تنحفظ بالجدول');
    assert.strictEqual(fakeCustomerCodes[0].code, c1);
    sent.length = 0;
    await handleIncoming({ key: { remoteJid: jid, fromMe: false, id: '3EB0CC010002' }, message: { conversation: 'بدي اشتري' } });
    assert.ok(sent.length >= 1, 'لازم رد على الرسالة التانية');
    assert.ok(!sent[0].body.includes('شفرتك بالمتجر'), 'الشفرة ما لازم تنعاد بتاني رسالة');
  });

  await check('v1.5.7: رد بشري — «يكتب…» ثم قراءة ثم الرد، والكل خلال 10 ثوانٍ', async () => {
    sent.length = 0; eventLog.length = 0; presenceEvents.length = 0; readEvents.length = 0;
    const jid = '970599000203@s.whatsapp.net';
    const t0 = Date.now();
    await handleIncoming({ key: { remoteJid: jid, fromMe: false, id: '3EB0CC020001' }, message: { conversation: 'مرحبا' } });
    const elapsed = Date.now() - t0;
    assert.ok(presenceEvents.some((e) => e.presence === 'composing'), 'لازم يبعت «يكتب…»');
    assert.ok(readEvents.length >= 1, 'لازم يبعت إشعار قراءة قبل الرد');
    assert.strictEqual(sent.length, 1, 'لازم رد واحد');
    const firstComposing = eventLog.findIndex((e) => e.kind === 'presence' && e.presence === 'composing');
    const readIdx = eventLog.findIndex((e) => e.kind === 'read');
    const sentIdx = eventLog.findIndex((e) => e.kind === 'sent');
    assert.ok(firstComposing === 0, '«يكتب…» لازم تكون أول حدث');
    assert.ok(readIdx !== -1 && sentIdx !== -1 && readIdx < sentIdx, 'القراءة لازم تيجي قبل الرد');
    assert.ok(elapsed >= 5, `الرد أخد ${elapsed}ms — التأخير البشري ما اشتغل`);
    assert.ok(elapsed < 10000, `الرد أخد ${elapsed}ms — لازم أقل من 10 ثوانٍ`);
  });

  await check('v1.5.7: التأخير البشري الافتراضي 4–8 ثوانٍ (وسقف 10 ثوانٍ)', async () => {
    setHumanDelayMs(null);
    try {
      const d = humanDelayMs('x'.repeat(100));
      assert.ok(d >= 4000 && d <= 8000, `التأخير الافتراضي: ${d}ms`);
      assert.ok(humanDelayMs('x'.repeat(1000)) <= 8000, 'التأخير ما بيتجاوز 8 ثوانٍ مهما طال الرد');
      sent.length = 0;
      const jid = '970599000204@s.whatsapp.net';
      const t0 = Date.now();
      await handleIncoming({ key: { remoteJid: jid, fromMe: false, id: '3EB0CC030001' }, message: { conversation: 'مرحبا' } });
      const elapsed = Date.now() - t0;
      assert.ok(elapsed >= 4000 && elapsed < 10000, `الرد البشري أخد ${elapsed}ms — لازم بين 4 و10 ثوانٍ`);
      assert.strictEqual(sent.length, 1);
    } finally {
      setHumanDelayMs(5, 15);
    }
  });

  await check('v1.5.7: /test-chat — الترحيب الجديد بلا أسعار', async () => {
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const res = await botFetch(`${base}/test-chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'مرحبا', sessionId: 'v157-greet' }) });
      assert.strictEqual(res.status, 200);
      const body = await res.json();
      assert.ok(body.reply.includes('ماذا تريد'), `الترحيب: ${body.reply}`);
      assert.ok(!body.reply.includes('شيكل'), 'الترحيب لازم ما يذكر أسعار');
    } finally {
      srv.close();
    }
  });

  await check('v1.5.0: /book-requests + confirm + waiting — اللوحة (HTTP)', async () => {
    fakeBookRequests.length = 0;
    const jid = '970599000106@s.whatsapp.net';
    await buildReply('مرحبا', jid); // جلسة عشان findJidByMask يلاقي المحادثة
    const id = await saveBookRequest('0106', 'ليلى', '1122334455', 'كتاب الطبخ');
    assert.ok(id, 'لازم ينحفظ الطلب');
    const id2 = await saveBookRequest('0106', 'ليلى', '1122334455', 'كتاب الصيد');
    assert.ok(id2, 'لازم ينحفظ الطلب التاني');
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const listRes = await botFetch(`${base}/book-requests`);
      assert.strictEqual(listRes.status, 200);
      const listBody = await listRes.json();
      assert.strictEqual(listBody.requests.length, 2);
      assert.ok(!JSON.stringify(listBody).includes('970599000106'), 'الرقم الكامل ظهر في الرد!');
      const badId = await botFetch(`${base}/book-requests/abc/confirm`, { method: 'POST' });
      assert.strictEqual(badId.status, 400);
      const missing = await botFetch(`${base}/book-requests/999/confirm`, { method: 'POST' });
      assert.strictEqual(missing.status, 404);
      // تأكيد بدون كود من اللوحة: الشفرة القديمة (10 أرقام) مش كود طلب
      // صالح → السيرفر بيولّد كود جديد وبيبعته برسالة الإتمام
      sent.length = 0;
      const okRes = await botFetch(`${base}/book-requests/${id}/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      assert.strictEqual(okRes.status, 200);
      const okBody = await okRes.json();
      assert.strictEqual(okBody.confirmed, true);
      assert.match(okBody.code, /^ZR-[A-HJ-KM-NP-TV-Z2-9]{6}$/, `الكود المولّد: ${okBody.code}`);
      assert.strictEqual(fakeBookRequests.find((r) => r.id === id).status, 'confirmed');
      assert.strictEqual(fakeBookRequests.find((r) => r.id === id).site_code, okBody.code);
      assert.strictEqual(sent.length, 1, 'لازم رسالة واتساب واحدة للزبون');
      assert.strictEqual(sent[0].jid, jid);
      assert.ok(sent[0].body.includes('تم تأكيد طلب كتابك'), `الرسالة: ${sent[0].body}`);
      assert.ok(sent[0].body.includes('كتاب الطبخ'), `الرسالة لازم فيها الكتاب: ${sent[0].body}`);
      assert.ok(sent[0].body.includes(okBody.code), `الرسالة لازم فيها الكود: ${sent[0].body}`);
      assert.ok(sent[0].body.includes('https://salahzarab.com/'), `الرسالة لازم فيها رابط المتجر: ${sent[0].body}`);
      // تأكيد تاني → already
      const againRes = await botFetch(`${base}/book-requests/${id}/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      assert.strictEqual((await againRes.json()).already, true);
      // waiting — بلا رسالة للزبون
      sent.length = 0;
      const waitRes = await botFetch(`${base}/book-requests/${id2}/waiting`, { method: 'POST' });
      assert.strictEqual(waitRes.status, 200);
      assert.strictEqual(fakeBookRequests.find((r) => r.id === id2).status, 'waiting');
      assert.strictEqual(sent.length, 0, 'waiting ما لازم يبعت رسالة');
      // العداد — التاني waiting والأول confirmed → صفر pending
      assert.strictEqual(await countBookRequestsNew(), 0);
      const id3 = await saveBookRequest('0106', 'ليلى', '1122334455', 'كتاب جديد');
      assert.ok(id3);
      assert.strictEqual(await countBookRequestsNew(), 1);
      // تأكيد الطلب التالت بكود معدل من اللوحة
      sent.length = 0;
      const okRes3 = await botFetch(`${base}/book-requests/${id3}/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'ZR-ABC234' }) });
      assert.strictEqual(okRes3.status, 200);
      assert.strictEqual((await okRes3.json()).code, 'ZR-ABC234');
      assert.strictEqual(fakeBookRequests.find((r) => r.id === id3).status, 'confirmed');
      assert.strictEqual(fakeBookRequests.find((r) => r.id === id3).site_code, 'ZR-ABC234');
      assert.strictEqual(sent.length, 1);
      assert.ok(sent[0].body.includes('ZR-ABC234'), `الرسالة لازم فيها الكود المعدل: ${sent[0].body}`);
      assert.ok(sent[0].body.includes('كتاب جديد'), `الرسالة لازم فيها الكتاب: ${sent[0].body}`);
      assert.strictEqual(await countBookRequestsNew(), 0);
      // كود غلط من اللوحة → 400 والطلب بضل pending
      const id4 = await saveBookRequest('0106', 'ليلى', '1122334455', 'كتاب رابع');
      assert.ok(id4);
      const badCode = await botFetch(`${base}/book-requests/${id4}/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '12345' }) });
      assert.strictEqual(badCode.status, 400);
      assert.strictEqual((await badCode.json()).reason, 'invalid_code');
      assert.strictEqual(fakeBookRequests.find((r) => r.id === id4).status, 'pending');
      assert.strictEqual(sent.length, 1, 'لازم ما تنبعت رسالة للكود الغلط');
      assert.strictEqual(await countBookRequestsNew(), 1);
    } finally {
      srv.close();
    }
  });

  await check('v1.5.0: اللوحة — قسم «طلبات الكتب» + زر تأكيد + عداد جديد', async () => {
    const panel = fs.readFileSync(path.join(__dirname, 'bot-panel', 'index.html'), 'utf8');
    assert.ok(panel.includes('📚 طلبات الكتب'), 'اللوحة ما فيها قسم طلبات الكتب');
    assert.ok(panel.includes('/book-requests'), 'اللوحة ما بتنادي /book-requests');
    assert.ok(panel.includes('تأكيد الطلب'), 'اللوحة ما فيها زر تأكيد الطلب');
    assert.ok(panel.includes('bookRequestsNew'), 'اللوحة ما فيها عداد طلبات الكتب الجديدة');
    assert.ok(panel.includes('loadBookRequests()'), 'اللوحة ما بتحمّل طلبات الكتب عند الفتح');
    // نسخة gh-pages-shell لازم تضل مطابقة
    const shellPanel = fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', 'whacka-rescue', 'gh-pages-shell', 'bot-panel', 'index.html'), 'utf8');
    assert.strictEqual(shellPanel, panel, 'نسختا اللوحة مش متطابقتين!');
  });

  await check('v1.5.0: تحليل صورة الوصل — فحص حي (يتخطى إذا الحد اليومي واصل 402)', async () => {
    const buf = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAB4AUADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD7LoorH8X63/wj+kwX/wBl+0+bqNjY7PM2Y+03UVvvzg/d83djvtxkZyADYormdO8eeFdQvUs7XU3aZ7hLdA9rMgdpFlaNlLIA0beRKFkB2MUIDE4FM0z4heD9TbSBY6wJ/wC2d32Ei3lAk2l1OSVwnMbgb8ZKkDJoA6miuRi+JPgybTrO/ttWluYb2Iy2wt7KeWSVRIYztjVC5O5W+XGcKxxhSRe0DxTaa34iudO09Ums00iw1W3vUkys8d09yqgLjgAW4bOed/QY5AOgorzTw58VRPZaFd+JdHi0uPX9HXVdPWwuJdQlZT5WY2jSBX34mUgKGBCyHIC11dp408M3dstza6os0TS2sSMkTne1yqNAV+X5lYSKdwyo+bJG1sAHQUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFcp4r8KX2u63bXH9vPBpay2U1xYNAX3SWlz9ojaNt4EZZ9oclW3KigbcZrq6KAPJbX4PXsek63bzeLVfUNQtdPhh1BNPKzRy2k00q3EhaVjLI5lwxyoIHAAOBeuvhLB/ZfiKy07W3sDqMts+mulsD/AGYIJDMFUbhvzM8zE/LxJt7ZPplFAHmMnwn8ia9bStcjtree9hlhs5lLMyW6W6JNm3kRZFMima4lmzkDdsBDBedz4e+B38JSWW3VVvI7fw3puhuDbbC5s/O2zA7zjd57ZTBxgfNXZUUAebWXwosdL8C6F4d0SbTLC505LZb66GljZqvlQNGftEaOpcFm8zBc4ZVzuGQY/C3w/udH8TeFYi0sun+HNAt7KW6ZURb+4gjaGB1QMzLsSa6LBuMyR4LbePTaKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAoorzf4meM7/QfGmiWdlNdLY24juNXSLT3mRoZplgTzJAjCFVH2iXcSufJAyQSKAPSKK8m1P4t6vZJqNz/AMIdbyWdnFrF0JP7Wwz22l3X2e4cr5PDncjImSDlgWXAJveJfinNoul6nrL+Hlm0qBtTt7OUX2Jbi5sYp5JEdPLxGjfZZwH3MflBKjcKAPS6K4jxn49m0DUdV0+10T+0bixj0do0+1CPzm1C+ktAv3Tt2GMNnndux8uMnJ1Hxz4rfWNK0uw0PSotQTxJJo+owSak5hf/AIlcl6hjl8jdgqYySUBBUrgg7gAem0Vx/wAUrzXtNsdHv9H1WOxgXWtOt7yL7Msj3Ec99bwMgZshF2SSZIG7O3BXBzi6J4j16bxLpd7PqbSWGreItT0X+zTDGEtktRdbJVYL5hYmzJO5iP33AGBQB6VRXiXjfx74q8P6h8S5H1JV0+2t7m20J/s8f+g3sOkw3iqTt+fzPMlYb8gGHb0YCuh1jXfFs174lttLlu5o9P8AE0NoyWKW/wBrisjpltMwgEw2O/nS7ju3HYzheQoAB6ZRWD4A1JtW8JWV8+pHUnJkje4a2Nu7MkjIRJGQNkilSrjAAZWwAOK3qACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKyr/wAO6NfRaxFd2XnJrNv9mvw0j/vothTZ1+UbWb7uOST1Oa1aKAOan8CeFZ7Kezm0svBPbahayqbmXLRX8olu1zuz+8dQ2eq9FKjiln8DeFZ7+8vLjShM14syzRSTyPAfOXbKwhLeWrOuQzKoJy2Tyc9JRQBy1j8PvClm9zJHYXUsty9k80tzqFxPI5s5jNbZaSRj8jnOM89DkcVZ1Pwb4d1Caea4tJ1mm1Aak80F7NDILkWwtfMV43DL+5ATCkAjORkknoKKAKesaZY6vaJa6hB50MdzBdKu9lxLDKk0TZBB4eNDjocYOQSKoWnhTQbXxDJr8Fiy38jO+4zyGNXcAO6xFvLR2CjLKoJ5yTk1t0UAc54h8DeFfEGka1pOsaUt1Z65cJc6jGZpF86VI4o1YMrAphIYx8pH3fc5l1Hwf4ev3upbiylWa6vl1CSaG6lhlW4WBIBIjowaM+UiodhAIznO453qKAKejaZY6PpsWnadB5NtFuKruLElmLMzMxJZmYlixJJJJJJNXKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKK86+KPhrw5qfjTwHc6l4f0m9muNdkhmkuLOORpIxpl8wRiwJKhlUgHjIB7UAei0V5H8MfFWo6lr+hWN34lWU3WnST6lpiw28Y0y9XAWwAVAwG1p22sS/8Aom7O0sDhXIjOt3AsmRfGB1XXf7WKozXA07ybr7KZAoLmL/jw2DB5+6Cc0Ae80V88Wsmhw6BBY20HgmfRLC5sJbi7s7f7NpV/vguU+zXkg8zDRsI33sCN7wgouTWVqiaivhkGSPSZNYutJuF8NQXZkRrVjfXRtX08FSXcxvbAr8hREhJJGRQB9OUV4f4Zl8r4ofaNTm0ttWk1nVo7vydyahZ2SicwS3DliDbeUkAVSoAZo2DE5FSeA7qCTw94k1j4XLa3ou1tLOztLO6geZEQurajOruo86QOzYchnEMe4glgoB7ZRXzTaHwuPh5YeGdVlGk6rNq2uWemPrV/CDYR/wBpSmS+372BnjwEVs7jJnHyFnrY12SCy1jxYtpZaNq+sX51dJU021aLW7JBaytHJ5zZYKwSOJcJjdLGVZgcUAe/UV5N8BYoIdZ8QpZX2g31p9k08ibw/afZtO8zE29Qm9/34+Uu27lWhBCkV6zQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFABRRRQAUUUUAFFFFAH/9k=', 'base64');
    const analysis = await analyzeReceiptImage(buf);
    if (analysis === null) {
      console.log('    (تخطّي: Vision مش متاح هلأ — الحد اليومي 402 أو الشبكة)');
      return; // ما بيفشل الاختبار — الحد المجاني بيتجدد 00:00 UTC
    }
    assert.ok(typeof analysis === 'string' && analysis.length > 0, 'التحليل الحي لازم يرجع نص');
    assert.ok(!/تم تاكيد الدفع|الوصل صحيح/.test(analysis), 'التحليل الحي ممنوع يدّعي تأكيد');
  });
  // ── v1.5.1: نسخة عميل واتساب ويب — إصلاح انقطاع 405 ──────────────────────
  await check('v1.5.1: resolveWaVersion — بياخد النسخة الحية من web.whatsapp.com أولاً', async () => {
    let baileysCalled = false;
    const v = await resolveWaVersion({
      fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1056643362], isLatest: true }),
      fetchLatestBaileysVersion: async () => { baileysCalled = true; return { version: [2, 3000, 1043857760], isLatest: true }; },
    });
    assert.deepStrictEqual(v, [2, 3000, 1056643362]);
    assert.strictEqual(baileysCalled, false, 'ما كان لازم ينادي Baileys master والنسخة الحية موجودة');
  });

  await check('v1.5.1: resolveWaVersion — إذا النسخة الحية فشلت بياخد Baileys master إذا أحدث من آخر نسخة جيدة', async () => {
    const v = await resolveWaVersion({
      fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1043857760], isLatest: false, error: new Error('fetch failed') }),
      fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1060000000], isLatest: true }),
    });
    assert.deepStrictEqual(v, [2, 3000, 1060000000]);
  });

  await check('v1.5.1: resolveWaVersion — بيرفض نسخة Baileys القديمة حتى لو isLatest:true (فخ الصمت)', async () => {
    const v = await resolveWaVersion({
      fetchLatestWaWebVersion: async () => { throw new Error('network down'); },
      fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1043857760], isLatest: true }),
    });
    assert.deepStrictEqual(v, LAST_GOOD_WA_VERSION, 'لازم يرجع آخر نسخة جيدة مش المضمّنة القديمة');
    assert.ok(v[2] > 1043857760, 'آخر نسخة جيدة لازم تكون أحدث من المضمّنة بـ rc14');
  });

  await check('v1.5.1: resolveWaVersion — إذا كل المصادر فشلت بيرجع آخر نسخة جيدة', async () => {
    const v = await resolveWaVersion({
      fetchLatestWaWebVersion: async () => { throw new Error('down'); },
      fetchLatestBaileysVersion: async () => { throw new Error('down'); },
    });
    assert.deepStrictEqual(v, LAST_GOOD_WA_VERSION);
  });

  await check('v1.5.1: resolveWaVersion — بيرفض نسخة بشكل غلط', async () => {
    const v = await resolveWaVersion({
      fetchLatestWaWebVersion: async () => ({ version: '2.3000.x', isLatest: true }),
      fetchLatestBaileysVersion: async () => ({ version: [2, 3000], isLatest: true }),
    });
    assert.deepStrictEqual(v, LAST_GOOD_WA_VERSION);
  });

  // ── مفتاح خدمة Supabase (service role) — بعد قفل الوصول بـ anon ─────────
  // البوت لازم يبعت SUPABASE_SERVICE_ROLE_KEY لكل مكالمات Supabase، لأن
  // قواعد الحماية بتلغي كل وصول anon. env بتتقرأ مرة وحدة عند require،
  // فهالاختبارات بتشغّل probe بعملية منفصلة لكل وضع.
  function probeServiceKey(envExtra) {
    const outFile = path.join(__dirname, 'tmp', 'service-key-probe.json');
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    execFileSync(process.execPath, [path.join(__dirname, 'test-service-key-probe.js'), outFile], {
      env: {
        ...process.env,
        SUPABASE_URL: 'https://test.supabase.co',
        SUPABASE_ANON_KEY: 'test-anon-key-AAA',
        ...envExtra,
      },
      stdio: 'pipe',
    });
    return JSON.parse(fs.readFileSync(outFile, 'utf8'));
  }
  const SERVICE_KEY = 'test-service-key-SSS';
  const ANON_KEY = 'test-anon-key-AAA';

  await check('service-role: مع مفتاح الخدمة كل مكالمات Supabase بتبعت مفتاح الخدمة مش anon', async () => {
    const r = probeServiceKey({ SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY });
    assert.strictEqual(r.mode, 'service', 'الوضع لازم يكون service');
    assert.strictEqual(r.rpcError, null, `supabaseRpc ما كان لازم يفشل: ${r.rpcError}`);
    // sbHeaders (كل مكالمات REST المباشرة)
    assert.strictEqual(r.sbHeaders.apikey, SERVICE_KEY);
    assert.strictEqual(r.sbHeaders.Authorization, `Bearer ${SERVICE_KEY}`);
    assert.ok(!String(r.sbHeaders.apikey).includes(ANON_KEY), 'apikey لازم ما يحتوي anon');
    // supabaseRpc (أكواد الدخول /send-code + /verify-code)
    assert.ok(r.rpcHeaders, 'supabaseRpc لازم ينادي fetch');
    assert.strictEqual(r.rpcHeaders.apikey, SERVICE_KEY);
    assert.strictEqual(r.rpcHeaders.Authorization, `Bearer ${SERVICE_KEY}`);
    assert.ok(!String(r.rpcHeaders.Authorization).includes(ANON_KEY), 'Authorization لازم ما يحتوي anon');
    assert.ok(r.logs.some((l) => l.includes('using SUPABASE_SERVICE_ROLE_KEY')), 'لازم يسجّل إنه بيستخدم مفتاح الخدمة');
    assert.ok(!r.logs.some((l) => l.includes('falls back to SUPABASE_ANON_KEY')), 'ما لازم يطلع تحذير الرجوع لـ anon');
  });

  await check('service-role: بدون مفتاح الخدمة بيرجع لـ anon مع تحذير صريح', async () => {
    const r = probeServiceKey({ SUPABASE_SERVICE_ROLE_KEY: '' });
    assert.strictEqual(r.mode, 'anon', 'الوضع لازم يكون anon');
    assert.strictEqual(r.rpcError, null, `supabaseRpc ما كان لازم يفشل: ${r.rpcError}`);
    assert.strictEqual(r.sbHeaders.apikey, ANON_KEY);
    assert.strictEqual(r.sbHeaders.Authorization, `Bearer ${ANON_KEY}`);
    assert.strictEqual(r.rpcHeaders.apikey, ANON_KEY);
    assert.strictEqual(r.rpcHeaders.Authorization, `Bearer ${ANON_KEY}`);
    assert.ok(
      r.logs.some((l) => l.includes('SUPABASE_SERVICE_ROLE_KEY is NOT set')),
      'لازم يطلع تحذير صريح إن مفتاح الخدمة مش مضبوط'
    );
  });

  await check('service-role: العملية الرئيسية (بدون مفتاح خدمة) بوضع anon ومفتاح anon بس', async () => {
    // test.js نفسها شغالة بدون SUPABASE_SERVICE_ROLE_KEY — هاد بيثبت إن
    // التبديل ما كسّر الوضع القديم قبل ما ينحط المفتاح على Render.
    assert.strictEqual(supabaseKeyMode(), 'anon');
    const h = sbHeaders();
    assert.strictEqual(h.apikey, 'test-anon-key');
    assert.strictEqual(h.Authorization, 'Bearer test-anon-key');
  });

  // ── الدفع عبر جوال بي (v1.5.8) ──────────────────────────────────────
  // بيانات وهمية للاختبارات بس — أبداً مش قيم حقيقية.
  process.env.MAALCARDS_MANAGER_ID = '166';
  process.env.MAALCARDS_USERNAME = 'test-corp-user';
  process.env.MAALCARDS_PASSWORD = 'test-corp-pass';
  function resetJawwalTest() {
    fakeMaalScenario = 'ok';
    fakeMaalRevokeOnce = false;
    fakeMaalCalls = [];
    fakeJawwalPayments.length = 0;
    clearMaalToken();
    clearJawwalPending();
    clearJawwalRateLimits();
  }

  await check('جوال بي: تطبيع رقم الجوال الفلسطيني والتحقق من صيغته', async () => {
    assert.strictEqual(normalizeJawwalMobile('059-123-4567'), '0591234567');
    assert.strictEqual(normalizeJawwalMobile('970591234567'), '0591234567');
    assert.strictEqual(normalizeJawwalMobile('00970591234567'), '0591234567');
    assert.strictEqual(normalizeJawwalMobile('591234567'), '0591234567');
    assert.strictEqual(validJawwalMobile('0591234567'), true);
    assert.strictEqual(validJawwalMobile('059123456'), false);
    assert.strictEqual(validJawwalMobile('123'), false);
    assert.strictEqual(validJawwalMobile(''), false);
    assert.strictEqual(validJawwalMobile('0691234567'), false);
  });

  await check('جوال بي: رسائل الخطأ عربية صريحة وبلا رموز تقنية مكشوفة', async () => {
    assert.ok(jawwalErrorText('invalid_mobile').includes('05'), 'رسالة الجوال لازم تشرح الصيغة');
    assert.ok(jawwalErrorText('invoice_expired').includes('انتهت'), 'رسالة الانتهاء لازم تكون واضحة');
    assert.ok(!jawwalErrorText('jawwal_confirm_failed').includes('jawwal_confirm_failed'), 'الرمز التقني ما لازم يظهر للزبون');
    assert.ok(jawwalErrorText('unknown_code_xyz').length > 5, 'رمز مجهول لازم يرجع رسالة افتراضية');
  });

  await check('جوال بي: توكن MaalCards يُعاد استخدامه — دخول واحد لمكالمتين', async () => {
    resetJawwalTest();
    await maalSendOtp({ mobile: '0591234567', amount: 3 });
    await maalSendOtp({ mobile: '0591234567', amount: 3 });
    const signIns = fakeMaalCalls.filter((c) => c.path.endsWith('/corporate_sign_in'));
    assert.strictEqual(signIns.length, 1, `لازم دخول واحد فقط، صار ${signIns.length}`);
  });

  await check('جوال بي: 429 token_still_valid — يُعاد كما هو وبلا إعادة محاولة', async () => {
    resetJawwalTest();
    fakeMaalScenario = 'token-still-valid';
    await assert.rejects(maalSignIn(), (e) => e.code === 'token_still_valid' && e.retryAfter === 120);
    const signIns = fakeMaalCalls.filter((c) => c.path.endsWith('/corporate_sign_in'));
    assert.strictEqual(signIns.length, 1, 'ممنوع إعادة المحاولة بعد 429');
  });

  await check('جوال بي: 401 token_revoked — إعادة دخول واحدة فقط ثم تنجح المكالمة', async () => {
    resetJawwalTest();
    fakeMaalRevokeOnce = true;
    const out = await maalSendOtp({ mobile: '0591234567', amount: 3 });
    assert.strictEqual(out.invoiceId, 'SADCOR-TEST-001');
    const signIns = fakeMaalCalls.filter((c) => c.path.endsWith('/corporate_sign_in'));
    assert.strictEqual(signIns.length, 2, `لازم دخولان (أولي + بعد الإلغاء)، صار ${signIns.length}`);
  });

  await check('جوال بي: تأكيد برمز خاطئ / منتهي / مدفوع أصلاً', async () => {
    resetJawwalTest();
    fakeMaalScenario = 'bad-otp';
    await assert.rejects(maalConfirmPayment({ invoiceId: 'SADCOR-TEST-001', otp: '00000' }), (e) => e.code === 'jawwal_confirm_failed' && e.canRetry === true);
    fakeMaalScenario = 'expired';
    await assert.rejects(maalConfirmPayment({ invoiceId: 'SADCOR-TEST-001', otp: '12345' }), (e) => e.code === 'invoice_expired');
    fakeMaalScenario = 'already';
    const r = await maalConfirmPayment({ invoiceId: 'SADCOR-TEST-001', otp: '12345' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.already, true);
  });

  await check('جوال بي: سعر الكتاب من الكتالوج الوهمي (لا سعر من العميل)', async () => {
    resetJawwalTest();
    const b = await fetchStoreBookPrice('test-book');
    assert.strictEqual(b.price, 3, 'سعر الكتاب التجريبي لازم يكون 3');
    assert.strictEqual(b.title, 'كتاب تجريبي');
    assert.strictEqual(await fetchStoreBookPrice('no-such-book'), null);
    const free = await fetchStoreBookPrice('free-book');
    assert.strictEqual(free.price, 0);
  });

  await check('HTTP جوال بي: /api/jawwal/send_otp — مسار سعيد، والرد بلا أي توكن', async () => {
    resetJawwalTest();
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const res = await realFetch(`${base}/api/jawwal/send_otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobile: '0591234567', slug: 'test-book' }) });
      const body = await res.json();
      assert.strictEqual(res.status, 200, `send_otp: ${JSON.stringify(body)}`);
      assert.strictEqual(body.ok, true);
      assert.strictEqual(body.cor_invoice_id, 'SADCOR-TEST-001');
      assert.strictEqual(body.amount, 3, 'المبلغ لازم يكون سعر الكتاب الحقيقي (3) لا ما أرسله العميل');
      assert.ok(!JSON.stringify(body).includes(fakeMaalToken), 'الرد لازم ما يحتوي توكن MaalCards أبداً');
      assert.ok(!JSON.stringify(body).includes('test-corp'), 'الرد لازم ما يحتوي بيانات الدخول أبداً');
    } finally { srv.close(); }
  });

  await check('HTTP جوال بي: send_otp — جوال خاطئ / كتاب مفقود / كتاب مجاني', async () => {
    resetJawwalTest();
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const bad = await realFetch(`${base}/api/jawwal/send_otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobile: '123', slug: 'test-book' }) });
      assert.strictEqual(bad.status, 400);
      assert.strictEqual((await bad.json()).reason, 'invalid_mobile');
      const missing = await realFetch(`${base}/api/jawwal/send_otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobile: '0591234567', slug: 'no-such-book' }) });
      assert.strictEqual(missing.status, 404);
      assert.strictEqual((await missing.json()).reason, 'book_not_found');
      const free = await realFetch(`${base}/api/jawwal/send_otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobile: '0591234567', slug: 'free-book' }) });
      assert.strictEqual(free.status, 400);
      assert.strictEqual((await free.json()).reason, 'free_book');
    } finally { srv.close(); }
  });

  await check('HTTP جوال بي: send_otp — حد المعدل 5/15 دقيقة لكل IP', async () => {
    resetJawwalTest();
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      for (let i = 0; i < 5; i++) {
        const res = await realFetch(`${base}/api/jawwal/send_otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobile: '0591234567', slug: 'test-book' }) });
        assert.strictEqual(res.status, 200, `المحاولة ${i + 1} لازم تنجح`);
      }
      const sixth = await realFetch(`${base}/api/jawwal/send_otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobile: '0591234567', slug: 'test-book' }) });
      assert.strictEqual(sixth.status, 429);
      assert.strictEqual((await sixth.json()).reason, 'rate_limited');
    } finally { srv.close(); }
  });

  await check('HTTP جوال بي: تأكيد كامل — دفع يُسجَّل مرة واحدة، وإعادة التأكيد already', async () => {
    resetJawwalTest();
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const send = await realFetch(`${base}/api/jawwal/send_otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobile: '0591234567', slug: 'test-book' }) });
      assert.strictEqual(send.status, 200);
      const ok = await realFetch(`${base}/api/jawwal/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cor_invoice_id: 'SADCOR-TEST-001', otp: '12345', slug: 'test-book' }) });
      const okBody = await ok.json();
      assert.strictEqual(ok.status, 200, `confirm: ${JSON.stringify(okBody)}`);
      assert.strictEqual(okBody.confirmed, true);
      assert.strictEqual(okBody.jawwal_ref, '2923227000001');
      assert.strictEqual(fakeJawwalPayments.length, 1, 'الدفعة لازم تُسجَّل مرة واحدة');
      assert.strictEqual(fakeJawwalPayments[0].book_slug, 'test-book');
      assert.strictEqual(fakeJawwalPayments[0].amount, 3);
      const again = await realFetch(`${base}/api/jawwal/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cor_invoice_id: 'SADCOR-TEST-001', otp: '12345', slug: 'test-book' }) });
      const againBody = await again.json();
      assert.strictEqual(again.status, 200);
      assert.strictEqual(againBody.already, true, 'إعادة التأكيد لازم ترجع already بلا تكرار');
      assert.strictEqual(fakeJawwalPayments.length, 1, 'ممنوع تسجيل الدفعة مرتين');
    } finally { srv.close(); }
  });

  await check('HTTP جوال بي: تأكيد برمز خاطئ / منتهي / بصيغة غلط — بلا تسجيل دفعة', async () => {
    resetJawwalTest();
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      await realFetch(`${base}/api/jawwal/send_otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobile: '0591234567', slug: 'test-book' }) });
      fakeMaalScenario = 'bad-otp';
      const bad = await realFetch(`${base}/api/jawwal/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cor_invoice_id: 'SADCOR-TEST-001', otp: '00000', slug: 'test-book' }) });
      assert.strictEqual(bad.status, 402);
      assert.strictEqual((await bad.json()).reason, 'jawwal_confirm_failed');
      assert.strictEqual(fakeJawwalPayments.length, 0, 'رمز خاطئ لازم ما يسجّل دفعة');
      fakeMaalScenario = 'expired';
      const exp = await realFetch(`${base}/api/jawwal/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cor_invoice_id: 'SADCOR-TEST-001', otp: '12345', slug: 'test-book' }) });
      assert.strictEqual(exp.status, 409);
      assert.strictEqual((await exp.json()).reason, 'invoice_expired');
      assert.strictEqual(fakeJawwalPayments.length, 0);
      const fmt = await realFetch(`${base}/api/jawwal/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cor_invoice_id: 'SADCOR-TEST-001', otp: 'abc', slug: 'test-book' }) });
      assert.strictEqual(fmt.status, 400);
      assert.strictEqual((await fmt.json()).reason, 'invalid_otp');
    } finally { srv.close(); }
  });

  await check('جوال بي v1.5.16: كود المسوّق صالح/غير صالح (ZR- + 6 أحرف)', async () => {
    assert.strictEqual(validJawwalRefCode('ZR-ABC123'), true);
    assert.strictEqual(validJawwalRefCode('zr-abc123'), true, 'أحرف صغيرة تُقبَل وتُطبَّع');
    assert.strictEqual(validJawwalRefCode('ZR-ABC12'), false, '5 أحرف لا تكفي');
    assert.strictEqual(validJawwalRefCode('ZR-ABC1234'), false, '7 أحرف زيادة');
    assert.strictEqual(validJawwalRefCode('NOT-A-REF'), false);
    assert.strictEqual(validJawwalRefCode(''), false);
    assert.strictEqual(validJawwalRefCode(null), false);
  });

  await check('HTTP جوال بي v1.5.16: الـref يسافر send_otp ← confirm ويُحفظ ref_code مع الدفعة', async () => {
    resetJawwalTest();
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const send = await realFetch(`${base}/api/jawwal/send_otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobile: '0591234567', slug: 'test-book', refCode: 'ZR-AAAAAA' }) });
      assert.strictEqual(send.status, 200);
      const ok = await realFetch(`${base}/api/jawwal/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cor_invoice_id: 'SADCOR-TEST-001', otp: '12345', slug: 'test-book' }) });
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(fakeJawwalPayments.length, 1, 'الدفعة لازم تُسجَّل مرة واحدة');
      assert.strictEqual(fakeJawwalPayments[0].ref_code, 'ZR-AAAAAA', 'كود الشريك لازم يُحفظ مع الدفعة');
      assert.strictEqual(fakeJawwalPayments[0].book_slug, 'test-book');
      assert.strictEqual(fakeJawwalPayments[0].amount, 3);
    } finally { srv.close(); }
  });

  await check('HTTP جوال بي v1.5.16: ref غير صالح / مفقود → الدفعة تُسجَّل بلا شريك (ref_code null)', async () => {
    resetJawwalTest();
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      // ref غير صالح يُسقَط بصمت — الدفع يكمل بلا شريك.
      await realFetch(`${base}/api/jawwal/send_otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobile: '0591234567', slug: 'test-book', refCode: 'BAD-CODE' }) });
      const ok1 = await realFetch(`${base}/api/jawwal/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cor_invoice_id: 'SADCOR-TEST-001', otp: '12345', slug: 'test-book' }) });
      assert.strictEqual(ok1.status, 200);
      assert.strictEqual(fakeJawwalPayments.length, 1);
      assert.strictEqual(fakeJawwalPayments[0].ref_code, null, 'ref غير صالح لازم يصير null لا قيمة فاسدة');
      // بلا ref أصلاً → null كذلك.
      resetJawwalTest();
      await realFetch(`${base}/api/jawwal/send_otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobile: '0591234567', slug: 'test-book' }) });
      const ok2 = await realFetch(`${base}/api/jawwal/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cor_invoice_id: 'SADCOR-TEST-001', otp: '12345', slug: 'test-book' }) });
      assert.strictEqual(ok2.status, 200);
      assert.strictEqual(fakeJawwalPayments.length, 1);
      assert.strictEqual(fakeJawwalPayments[0].ref_code, null, 'بلا ref لازم ref_code يكون null');
    } finally { srv.close(); }
  });

  await check('HTTP جوال بي: /api/jawwal/payments — مقفولة بلا رمز لوحة، ومفتوحة به', async () => {
    resetJawwalTest();
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const noAuth = await realFetch(`${base}/api/jawwal/payments`);
      assert.strictEqual(noAuth.status, 401, 'قائمة الدفعات لازم ترفض بلا رمز');
      // سجّل دفعة أولاً عبر المسار الكامل
      await realFetch(`${base}/api/jawwal/send_otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobile: '0591234567', slug: 'test-book' }) });
      const ok = await realFetch(`${base}/api/jawwal/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cor_invoice_id: 'SADCOR-TEST-001', otp: '12345', slug: 'test-book' }) });
      assert.strictEqual(ok.status, 200);
      const list = await botFetch(`${base}/api/jawwal/payments`);
      const listBody = await list.json();
      assert.strictEqual(list.status, 200, `payments: ${JSON.stringify(listBody)}`);
      assert.strictEqual(listBody.ok, true);
      assert.strictEqual(listBody.total, 1);
      assert.strictEqual(listBody.payments[0].cor_invoice_id, 'SADCOR-TEST-001');
      assert.strictEqual(listBody.payments[0].book_title, 'كتاب تجريبي');
    } finally { srv.close(); }
  });

  await check('HTTP جوال بي: بلا بيانات MaalCards في env — المسارات ترد 503 ولا تنادي الـ API', async () => {
    resetJawwalTest();
    const savedUser = process.env.MAALCARDS_USERNAME;
    const savedPass = process.env.MAALCARDS_PASSWORD;
    delete process.env.MAALCARDS_USERNAME;
    delete process.env.MAALCARDS_PASSWORD;
    const srv = app.listen(0);
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const before = fakeMaalCalls.length;
      const res = await realFetch(`${base}/api/jawwal/send_otp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mobile: '0591234567', slug: 'test-book' }) });
      assert.strictEqual(res.status, 503);
      assert.strictEqual((await res.json()).reason, 'service_not_configured');
      assert.strictEqual(fakeMaalCalls.length, before, 'بلا بيانات ممنوع أي اتصال بـ MaalCards');
    } finally {
      srv.close();
      process.env.MAALCARDS_USERNAME = savedUser;
      process.env.MAALCARDS_PASSWORD = savedPass;
    }
  });

  console.log(`\nالنتيجة: ${pass} ناجح، ${fail} فاشل`);
  process.exit(fail ? 1 : 0);
})();
