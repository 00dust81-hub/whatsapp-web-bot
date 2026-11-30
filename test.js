// اختبارات بوت واتساب (Baileys) — متجر د. صلاح زعرب
// التشغيل: npm test
// - اختبارات العقل منقولة من بوت Cloud API (نفس الحالات).
// - اختبارات الأكواد بتستخدم Supabase وهمية (stub) + مرسل واتساب وهمي —
//   ما في أي إرسال حقيقي ولا أي كود حقيقي بينبعت.
// - فيها مكالمة حقيقية واحدة مجانية لـ Pollinations (بتتخطى إذا حد الـ 100 رد
//   اليومي واصل على IP هاد الجهاز المشترك — 402).
process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  app, buildReply, buildNonTextReply, askAI, REPLIES,
  normalizePhone, normalizePhoneToJid, sha256Hex,
  setWhatsAppSender, getConnectionState, sendWhatsAppCode, handleIncoming,
  CODE_TEXT, requestPairingCode, setPairingCodeRequester, generatePairingCode,
} = require('./server.js');

const CATALOG_PRICES = [3, 7, 8, 10, 12];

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
const fakeDb = new Map(); // phone → { hash, createdAt, attempts, used }
function fakeSupabase(url, opts) {
  if (typeof url === 'string' && url.includes('/rest/v1/rpc/')) {
    const fn = url.split('/rpc/')[1];
    const body = JSON.parse(opts.body);
    const json = async () => fakeRpc(fn, body);
    return Promise.resolve({ ok: true, status: 200, json });
  }
  return realFetch(url, opts);
}
function fakeRpc(fn, body) {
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
setWhatsAppSender(async (jid, body) => {
  sent.push({ jid, body });
  return { mock: true };
});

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
  await check('التحية: رد احترافي فيه اسم المتجر وعرض مساعدة', async () => {
    const r = await buildReply('مرحبا', 't-greet');
    assert.ok(r.includes('د. صلاح زعرب'), 'لا يوجد اسم المتجر');
    assert.ok(r.includes('الكتب') && r.includes('كيف أشتري'), 'لا يوجد عرض مساعدة');
    assert.ok(r.includes('شو بتحب'), 'لا ينتهي بسؤال');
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

  await check('رابط المتجر الجديد في الردود والحقائق (GitHub Pages)', async () => {
    const r = await buildReply('رابط المتجر', 't-url');
    assert.ok(r.includes('https://00dust81-hub.github.io/'), `الرد: ${r}`);
    assert.ok(REPLIES.ai.facts.includes('https://00dust81-hub.github.io/'));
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
    const probe = await realFetch('https://text.pollinations.ai/' + encodeURIComponent('قل مرحبا بالعربي فقط.'));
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
      const badPhone = await realFetch(`${base}/send-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '12345' }) });
      assert.strictEqual(badPhone.status, 400);
      assert.strictEqual((await badPhone.json()).reason, 'invalid_phone');

      sent.length = 0;
      const sendRes = await realFetch(`${base}/send-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '0591234567' }) });
      const sendBody = await sendRes.json();
      assert.strictEqual(sendRes.status, 200, `send-code: ${JSON.stringify(sendBody)}`);
      assert.strictEqual(sendBody.ok, true);
      assert.strictEqual(sendBody.expiresInSeconds, 600);
      assert.strictEqual(sent.length, 1, 'لازم رسالة واتساب واحدة تنبعت');
      assert.strictEqual(sent[0].jid, '970591234567@s.whatsapp.net');
      const code = sent[0].body.match(/(\d{6})/)[1];
      assert.ok(/^\d{6}$/.test(code), `الكود: ${code}`);

      const wrongRes = await realFetch(`${base}/verify-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '0591234567', code: '000000' }) });
      assert.strictEqual(wrongRes.status, 400);
      assert.strictEqual((await wrongRes.json()).reason, 'wrong_code');

      const okRes = await realFetch(`${base}/verify-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '0591234567', code }) });
      assert.strictEqual(okRes.status, 200, `verify: ${JSON.stringify(await okRes.clone().json())}`);
      assert.strictEqual((await okRes.json()).ok, true);

      const shortRes = await realFetch(`${base}/verify-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone: '0591234567', code: '123' }) });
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
      const root = await realFetch(`${base}/`);
      assert.ok(root.ok);
      const health = await realFetch(`${base}/health`);
      const h = await health.json();
      assert.strictEqual(health.status, 200);
      assert.strictEqual(h.service, 'whatsapp-web-bot');
      assert.ok('state' in h, 'health لازم فيه حالة الواتساب');
      const status = await realFetch(`${base}/status`);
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
      const page1 = await realFetch(`${base}/qr`);
      const html1 = await page1.text();
      assert.strictEqual(page1.status, 200);
      assert.ok(html1.includes('QR') || html1.includes('كود'), 'صفحة QR لازم تذكر الكود');
      const png404 = await realFetch(`${base}/qr.png`);
      assert.strictEqual(png404.status, 404);

      // مع ملف QR وهمي (PNG 1×1)
      const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
      fs.writeFileSync(qrFile, tinyPng);
      const page2 = await realFetch(`${base}/qr`);
      const html2 = await page2.text();
      assert.ok(html2.includes('/qr.png'), 'الصفحة لازم تعرض صورة QR');
      assert.ok(html2.includes('امسح'), 'الصفحة لازم تقول امسح الكود');
      const png200 = await realFetch(`${base}/qr.png`);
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
      const noSock = await realFetch(`${base}/pair?format=json`);
      assert.strictEqual(noSock.status, 503);
      assert.strictEqual((await noSock.json()).reason, 'whatsapp_starting');

      // بديل وهمي ثابت للاختبار
      setPairingCodeRequester(async () => 'ABCDEFGH');
      const pairRes = await realFetch(`${base}/pair?format=json`);
      assert.strictEqual(pairRes.status, 200);
      const pairBody = await pairRes.json();
      assert.strictEqual(pairBody.ok, true);
      assert.strictEqual(pairBody.pairingCode, 'ABCDEFGH');
      assert.ok(pairBody.pairingCodeAt, 'لازم pairingCodeAt');

      const statusRes = await realFetch(`${base}/status`);
      const st = await statusRes.json();
      assert.strictEqual(st.pairingCode, 'ABCDEFGH', '/status لازم يشمل الكود');
      assert.strictEqual(st.pairingCodeAt, pairBody.pairingCodeAt);

      // صفحة HTML بتعرض الكود وخطوات الربط
      const page = await realFetch(`${base}/pair`);
      const html = await page.text();
      assert.strictEqual(page.status, 200);
      assert.ok(html.includes('ABCD EFGH'), 'الصفحة لازم تعرض الكود مجموعتين');
      assert.ok(html.includes('الأجهزة المرتبطة'), 'الصفحة لازم فيها خطوات الربط');
      assert.ok(html.includes('الربط برقم الهاتف بدلاً من ذلك'), 'الصفحة لازم فيها اسم زر واتساب');

      // /qr لسا شغالة وبتشاور على /pair وبتعرض الكود الحالي
      const qrPage = await realFetch(`${base}/qr`);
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

  console.log(`\nالنتيجة: ${pass} ناجح، ${fail} فاشل`);
  process.exit(fail ? 1 : 0);
})();
