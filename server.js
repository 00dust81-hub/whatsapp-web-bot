// بوت واتساب غير رسمي — متجر د. صلاح زعرب — WhatsApp Web عبر Baileys
// ─────────────────────────────────────────────────────────────────────
// خدمة واحدة بتعمل شغلتين:
//   1) بترد على زباين المتجر لوحدها (نفس عقل بوت Cloud API: replies.json
//      + ذكاء Pollinations المجاني + حارس الأسعار — ما في أي سعر مخترع).
//   2) بتبعت كود الدخول (6 أرقام) على واتساب لزبون المتجر، وبتتحقق منه
//      (نفس منطق whatsapp-code-service: Supabase + SHA-256، ونفس شكل الـ API:
//      POST /send-code و POST /verify-code — واجهة المتجر ما بتتغير).
//
// الفرق عن النسخة الرسمية: ما في ميتا ولا Cloud API ولا توكن ولا قالب.
// الربط بيكون بمسح QR من تلفون صاحب المتجر (واتساب ← الأجهزة المرتبطة)،
// أو بكتابة كود ربط من 8 أحرف من صفحة /pair (نفس الخطوات، بدون مسح)،
// والجلسة بتنحفظ على القرص في auth_info/ فإعادة التشغيل ما بتحتاج مسح جديد
// (طالما القرص موجود — شوف README.md عن Render والنسيان).
//
// ⚠️ هاد مسار غير رسمي: واتساب ممكن يكتشف الأتمتة ويحظر الرقم 0595094659.
// صاحب المتجر انحذر من هاد الخطر واختار الطريق بنفسه. شوف README.md.
//
// التشغيل: npm install ثم node server.js
// الأسرار كلها من متغيّرات البيئة فقط — ما في أي توكن مكتوب هون.
// الاختبار: npm test

const crypto = require('node:crypto');
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const pino = require('pino');
const QRCode = require('qrcode');
const {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  downloadMediaMessage,
  Browsers,
} = require('@whiskeysockets/baileys');

const REPLIES = JSON.parse(fs.readFileSync(path.join(__dirname, 'replies.json'), 'utf8'));

// ── التاريخ (بتوقيت فلسطين — للمسابقة وحقائق الذكاء) ───────────────────
const AR_MONTHS = ['كانون الثاني', 'شباط', 'آذار', 'نيسان', 'أيار', 'حزيران', 'تموز', 'آب', 'أيلول', 'تشرين الأول', 'تشرين الثاني', 'كانون الأول'];
function todayParts() {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Hebron', year: 'numeric', month: '2-digit', day: '2-digit' });
  const parts = fmt.formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return { y: Number(get('year')), m: Number(get('month')), d: Number(get('day')) };
}
function todayIso() {
  const p = todayParts();
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}
function todayAr() {
  const p = todayParts();
  return `${p.d} ${AR_MONTHS[p.m - 1]} ${p.y}`;
}

// ── الردود الفعّالة (v1.2.0 — لوحة التحكم) ─────────────────────────────
// ACTIVE = الردود اللي البوت بيستخدمها هلأ: بتبدأ من replies.json، ولو في
// نسخة محفوظة بجدول bot_settings (Supabase) بتتغلّب عليها. D = القيم
// المشتقة منها (الكتب، الأسعار المسموحة، النصوص بعد التعبئة...).
// applyReplies بتبدّل الردود فوراً بالذاكرة؛ loadSettings بتقراها من
// Supabase عند الإقلاع وكل 60 ثانية؛ POST /reload بيفرض قراءة فورية.
let ACTIVE = REPLIES;
let paused = false; // إيقاف مؤقت: الرسايل بتتسجّل بس ما بينرد عليها

function derive(r) {
  const books = Array.isArray(r.books) ? r.books : [];
  const storeUrl = r.store_url || '';
  const payNumber = r.pay_number || '';
  const contestEnd = r.contest_end || '';
  const couponCode = typeof r.coupon_code === 'string' && r.coupon_code.trim() ? r.coupon_code.trim() : 'SALAH';
  const couponPercent = typeof r.coupon_percent === 'number' && Number.isFinite(r.coupon_percent) ? r.coupon_percent : 20;
  const discounted = books.map((b) => Math.round(b.price * (1 - couponPercent / 100) * 10) / 10);
  const validPrices = [...new Set([...books.map((b) => b.price), ...discounted])];
  const fill2 = (tpl) => String(tpl || '')
    .replaceAll('{store_url}', storeUrl)
    .replaceAll('{pay_number}', payNumber)
    .replaceAll('{contest_end}', contestEnd);
  // (v1.3.0) حالة المسابقة من تاريخ اليوم — النص بيتبدّل لوحده بعد انتهائها
  const contestEndIso = r.contest_end_iso || '';
  const contestOpen = contestEndIso ? (todayIso() <= contestEndIso) : true;
  // (v1.3.0) خريطة المواضيع من الكتب نفسها: كلمة مفتاحية (مطبّعة) → أرقام الكتب
  // (الأطول أولاً: «تطوير ذات» قبل «تطوير»؛ وكل كتاب بيحتفظ بتهجئة الكلمة الأصلية كعنوان)
  const topicsMap = new Map();
  const sortedTopics = [];
  books.forEach((b) => {
    (b.topics || []).forEach((kw) => {
      const k = normalize(String(kw || ''));
      if (!k) return;
      if (!topicsMap.has(k)) {
        topicsMap.set(k, { books: [], label: String(kw) });
        sortedTopics.push(k);
      }
      if (!topicsMap.get(k).books.includes(b.n)) topicsMap.get(k).books.push(b.n);
    });
  });
  sortedTopics.sort((a, b) => b.length - a.length);
  const en = r.en || {};
  const enFill = (tpl) => String(tpl || '')
    .replaceAll('{store_url}', storeUrl)
    .replaceAll('{pay_number}', payNumber)
    .replaceAll('{contest_end}', contestEnd);
  // (v1.3.0) حزمة الردود الإنجليزية — نفس مفاتيح الحزمة العربية
  const enBundle = {
    greeting: en.greeting || '',
    bookList: enFill(en.book_list_intro) + '\n' +
      books.map((b) => `${b.n}. ${b.title} — ${b.price} shekels`).join('\n') +
      `\n\nStore: ${storeUrl}`,
    bookListSuffix: enFill(en.book_list_suffix),
    buySteps: enFill(en.buy_steps),
    couponText: enFill(en.coupon),
    contestText: contestOpen ? enFill(en.contest) : enFill(en.contest_ended || en.contest),
    hoursText: enFill(en.hours),
    fallbackText: enFill(en.fallback),
    storeLinkText: enFill(en.store_link),
    deliveryText: enFill(en.delivery),
    receiptAck: enFill(en.receipt_ack),
    bookDetailTpl: enFill(en.book_detail),
    bookingAskName: enFill(en.booking_ask_name),
    bookingAskDay: enFill(en.booking_ask_day),
    bookingSaved: enFill(en.booking_saved),
    bookingInfo: enFill(en.booking_info),
    bookingCancelled: enFill(en.booking_cancelled),
    topicIntro: enFill(en.topic_intro),
    notFound: enFill(en.not_found),
    handover: enFill(en.handover),
    purchaseAsk: enFill(en.purchase_ask),
    purchasePickBook: enFill(en.purchase_pick_book),
    purchaseMethod: enFill(en.purchase_method),
    purchaseTransfer: enFill(en.purchase_transfer),
    purchaseTransferBank: enFill(en.purchase_transfer_bank),
    purchaseAskReceipt: enFill(en.purchase_ask_receipt),
    purchaseReceiptReceived: enFill(en.purchase_receipt_received),
    purchaseWaitingConfirm: enFill(en.purchase_waiting_confirm),
    purchaseConfirmed: enFill(en.purchase_confirmed),
    purchaseCancelled: enFill(en.purchase_cancelled),
    maintSaved: enFill(en.maint_saved),
    maintFixed: enFill(en.maint_fixed),
    bookreqNotFound: enFill(en.bookreq_not_found),
    bookreqAskTitle: enFill(en.bookreq_ask_title),
    bookreqAskName: enFill(en.bookreq_ask_name),
    bookreqSaved: enFill(en.bookreq_saved),
    bookreqDeposit: enFill(en.bookreq_deposit),
    bookreqDepositReceived: enFill(en.bookreq_deposit_received),
    bookreqDepositReminder: enFill(en.bookreq_deposit_reminder),
    bookreqConfirmed: enFill(en.bookreq_confirmed),
    bookreqCancelled: enFill(en.bookreq_cancelled),
    discover: enFill(en.discover),
    takeoverFollowup: enFill(en.takeover_followup),
    customerCodeLine: enFill(en.customer_code_line),
  };
  return {
    replies: r, books, storeUrl, payNumber, contestEnd, contestEndIso, contestOpen, couponCode, couponPercent,
    validPrices, topicsMap, sortedTopics, en: enBundle,
    bookList: fill2(r.replies && r.replies.book_list_intro) + '\n' +
      books.map((b) => `${b.n}. ${b.title} — ${b.price} شيكل`).join('\n') +
      `\n\nالمتجر: ${storeUrl}`,
    bookListSuffix: fill2(r.replies && r.replies.book_list_suffix),
    buySteps: fill2(r.replies && r.replies.buy_steps),
    contestText: contestOpen ? fill2(r.replies && r.replies.contest) : fill2(r.replies && (r.replies.contest_ended || r.replies.contest)),
    hoursText: (r.replies && r.replies.hours) || '',
    couponText: fill2(r.replies && r.replies.coupon),
    fallbackText: fill2(r.replies && r.replies.fallback),
    greetingText: r.greeting || '',
    maxReplyChars: (r.ai && r.ai.max_reply_chars) || 600,
    systemPrompt: (r.ai && r.ai.system_prompt) || '',
    facts: (r.ai && r.ai.facts) || '',
    timeoutMs: (r.ai && r.ai.timeout_ms) || 25000,
  };
}

let D = derive(ACTIVE);

// بيعيد توليد حقائق الذكاء الاصطناعي من الكتب والأسعار الحالية (عشان
// الأسعار بـ ai.facts تضل مطابقة لـ books — نفس قاعدة الـ README).
// وبيحدّث سطر المثال بنص الكوبون إذا كان بالصيغة المعروفة.
function syncFacts(r) {
  const books = Array.isArray(r.books) ? r.books : [];
  const couponCode = typeof r.coupon_code === 'string' && r.coupon_code.trim() ? r.coupon_code.trim() : 'SALAH';
  const couponPercent = typeof r.coupon_percent === 'number' && Number.isFinite(r.coupon_percent) ? r.coupon_percent : 20;
  // (v1.3.0) الكتالوج الكامل: العنوان + السعر + التصنيف + سطر وصف واحد لكل كتاب
  const lines = books.map((b) => {
    const cat = b.category ? ` — ${b.category}` : '';
    const desc = b.desc ? `: ${b.desc}` : '';
    return `${b.n}. ${b.title} — ${b.price} شيكل${cat}${desc}`;
  }).join('\n');
  r.ai = r.ai || {};
  r.ai.facts = `المتجر: 541 كتاباً رقمياً (PDF) على ${r.store_url} — الأقسام والأسعار: إيمان 3 شيكل، قصص 4 شيكل، تنمية 5 شيكل، تطوير 5 شيكل، روايات 6 شيكل، أدب 6 شيكل، نجاح 7 شيكل، ملخصات الكتب 3 شيكل، روائع عالمية 5 شيكل، التسويق الإلكتروني 3 شيكل، الذكاء الاصطناعي 3 شيكل.
الكتب الحصرية السبعة لد. صلاح زعرب (تُشترى بالأرقام 1-7):
${lines}
كوبون الخصم: ${couponCode} يعطي خصم ${couponPercent}% على أي كتاب.
الدفع: جوال باي أو بال بي على الرقم ${r.pay_number}، أو بنك فلسطين (رقم الحساب بيبعته أحمد على الواتساب — لا تخترع رقم حساب أبداً)؛ ثم إرسال صورة وصل الدفع على الواتساب، والبوت بيأكّد بس وصول الصورة — أحمد بيأكّد الدفع بنفسه.
الشراء الموجَّه: الزبون بيقول «بدي اشتري» → البوت بيسأله «هل تريد حجز كتابك وشرائه؟» وبيعرض الكتب مرقّمة → بيختار رقم → بيختار طريقة الدفع (1 جوال باي / 2 بال بي / 3 بنك فلسطين) → بيحوّل → بيقول «تم التحويل» → بيبعت صورة الوصل → أحمد بيأكّد الدفع من اللوحة → البوت بيبعت للزبون رسالة إتمام فيها شفرة الكتاب (ZR-XXXXXX) ورابط المتجر. البوت بيبعت للزبون شفرته بالمتجر تلقائياً بأول تواصل، وما بيطلب منه أي شفرة أبداً.
شفرة العميل: أول ما يتواصل زبون جديد، البوت بيبعتله تلقائياً شفرته بالمتجر (10 أرقام) مع أول رد — مرة واحدة بس. البوت ما بيطلب من الزبون أي شفرة أبداً، ولا بيسأله يجيب شفرة من أي صفحة. الشفرة بتنقبل بصفحة «شفرتي» بالمتجر، وطلبات المتجر بتتسجّل فيها.
شفرة الكتاب: كل طلب مكتمل بياخد شفرة قصيرة من السيرفر (ZR-XXXXXX — مثال ZR-ABC234) — بتتولد تلقائياً لما يوصل الوصل، وبتظهر بلوحة أحمد، وهو بيبعتها للزبون برسالة الإتمام بعد ما يأكّد الدفع. الزبون ما بينسأل عن أي شفرة أبداً.
الصيانة: إذا قال الزبون عنده مشكلة في الموقع أو الكتاب ما وصله → البوت بيسجّل تذكرة صيانة لسند (الدعم) مباشرة من وصف المشكلة، بدون ما يسأله عن أي شفرة → سند بيفحص حسابه وبيصلّحها → البوت بيبعت «تم الإصلاح ✅» بس لما يضغط «تم الإصلاح» باللوحة. البوت ما بيدّعي أبداً إنه صلّح شي أو فحص حساب بنفسه.
التسليم (5 خطوات): 1) يختار الكتاب 2) يحوّل سعره على جوال باي أو بال بي على الرقم ${r.pay_number} 3) يبعت صورة وصل الدفع على الواتساب 4) أحمد بيأكّد الدفع بنفسه 5) الكتاب بيوصله في «مكتبتي» على المتجر — رابط تحميل مباشر (كتب رقمية PDF، ما في توصيل فيزيائي)؛ ولو التنزيل علّق أحمد بيبعتله الـPDF على واتساب مباشرة. إذا قال الزبون إن التنزيل معلّق أو الكتاب ما نزل: اسأله أي كتاب، وقله يجرّب واي فاي أو شبكة أقوى — التنزيل بيعيد المحاولة تلقائياً.
المواعيد مع د. صلاح زعرب: بتتسجّل كطلب بس — أحمد بيأكّد الموعد والوقت بعد التواصل مع الزبون. ما في حجز مؤكد ولا رسوم معلنة.
المتجر: ${r.store_url}
طلب كتاب مش موجود: إذا سأل الزبون عن كتاب مش من كتب المتجر، قله «لسا لا يوجد، ولكن اكتب اسم الكتاب ونحن نعملك ياه» — وبعدين اسأله عن اسم الكتاب، وبعدين اسمه — وبعدها قله «تم استلام طلبك يرجى الانتظار» (والطلب بينحفظ مع شفرة كتاب مولّدة تلقائياً ZR-XXXXXX) وبعدين قله يبعت نصف المبلغ للكتاب أو جزء منه على جوال باي أو بال بي على الرقم 0599624258 ويبعت صورة الوصل. البوت ما بيأكّد أي دفع أبداً — أحمد بيأكّد الدفع بنفسه.
اقتراح «ادخل واكتشف الكتب»: البوت بيعرضه للزبون مرة أو مرتين بس بكل محادثة، وبعدين بيختفي — لا تكرره بكل رد.
تحويل لصاحب المتجر: إذا طلب الزبون يحكي مع صاحب المتجر، البوت بيقول «جاري» وبيسكت — وإذا أحمد ما رد خلال دقيقة ونصف (90 ثانية)، البوت بيرجع يرد على الزبون تلقائياً.
الرد على مدار الساعة (24/7) — الرد بياخد ثواني معدودة.`;
  if (r.replies && typeof r.replies.coupon === 'string') {
    // حدّث كود الكوبون ونسبة الخصم بالنص إذا كانوا بالصيغة المعروفة
    r.replies.coupon = r.replies.coupon
      .replace(/كوبون الخصم: \S+/, `كوبون الخصم: ${couponCode}`)
      .replace(/خصم \d+%/, `خصم ${couponPercent}%`);
    // حدّث سطر المثال (كتاب 1 + سعره بعد الخصم) إذا كان بالصيغة المعروفة
    const b1 = books[0];
    if (b1) {
      const disc = Math.round(b1.price * (1 - couponPercent / 100) * 10) / 10;
      const exRe = /مثال: كتاب «[^»]+» سعره [\d.,]+ شيكل، مع الكوبون بيصير [\d.,]+ شيكل\./;
      if (exRe.test(r.replies.coupon)) {
        r.replies.coupon = r.replies.coupon.replace(
          exRe,
          `مثال: كتاب «${b1.title}» سعره ${b1.price} شيكل، مع الكوبون بيصير ${disc} شيكل.`
        );
      }
    }
  }
  return r;
}

function validateReplies(r) {
  const bad = (msg) => { const e = new Error(msg); e.status = 400; e.code = 'invalid_config'; return e; };
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw bad('الردود لازم تكون كائن (object) — ابعت {replies: {...}}.');
  if (typeof r.greeting !== 'string' || !r.greeting.trim()) throw bad('الترحيب (greeting) مطلوب وما بيصير يكون فاضي.');
  if (!Array.isArray(r.books) || r.books.length === 0) throw bad('الكتب (books) لازم تكون قائمة فيها كتاب واحد على الأقل.');
  for (const b of r.books) {
    if (!b || typeof b.title !== 'string' || !b.title.trim()) throw bad('كل كتاب لازم يكون إلو عنوان (title).');
    if (typeof b.price !== 'number' || !Number.isFinite(b.price) || b.price <= 0) throw bad(`سعر كتاب «${(b && b.title) || '?'}» لازم يكون رقم أكبر من صفر.`);
    if (b.topics !== undefined && (!Array.isArray(b.topics) || b.topics.some((t) => typeof t !== 'string' || !t.trim()))) {
      throw bad(`مواضيع كتاب «${b.title}» (topics) لازم تكون قائمة كلمات نصية.`);
    }
  }
  if (!r.replies || typeof r.replies.fallback !== 'string' || !r.replies.fallback.trim()) throw bad('الرد الاحتياطي (replies.fallback) مطلوب وما بيصير يكون فاضي.');
  if (r.coupon_percent !== undefined && (typeof r.coupon_percent !== 'number' || r.coupon_percent < 0 || r.coupon_percent > 100)) throw bad('نسبة الكوبون (coupon_percent) لازم تكون رقم بين 0 و 100.');
  return true;
}

// دمج ردود جديدة فوق الحالية (الكائنات بتندمج، القوائم والنصوص بتتبدّل)،
// بعدين تحقق + مزامنة حقائق + تفعيل فوراً. بيرجع الردود الفعّالة.
function applyReplies(incoming) {
  const merged = JSON.parse(JSON.stringify(ACTIVE));
  for (const [k, v] of Object.entries(incoming || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && merged[k] && typeof merged[k] === 'object' && !Array.isArray(merged[k])) {
      merged[k] = { ...merged[k], ...v };
    } else {
      merged[k] = v;
    }
  }
  validateReplies(merged);
  syncFacts(merged);
  ACTIVE = merged;
  D = derive(ACTIVE);
  return ACTIVE;
}

function getActiveReplies() { return ACTIVE; }
function getDerived() { return D; }
function isPaused() { return paused; }

const app = express();
app.use(express.json({ limit: '200kb' })); // (v1.5.4) رفع حد الجسم: إعادة نشر الإعدادات الكاملة POST /config بجسم {"replies": <replies.json ~31KB>} فشلت حياً بـ 413 — الحد الجديد 200KB (6 أضعاف الحمل الحالي) مع بقاء حد يحمي السيرفر؛ والمسار مقفول برمز اللوحة أصلاً.

// ── Config (env only — never hardcode a token or key) ───────────────────
const PORT = Number(process.env.PORT || 3000);
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_ANON_KEY = (process.env.SUPABASE_ANON_KEY || '').trim();
// مفتاح الخدمة (service role) — بيتجاوز RLS، ولازم بعد ما قواعد حماية
// المتجر تسكّر الوصول بمفتاح anon. القيمة بتيجي من Render env بس،
// وبتنحط من لوحة Supabase (Settings → API) — أبداً مش من هاد الملف.
const SUPABASE_SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
// المفتاح الفعّال لكل مكالمات Supabase: مفتاح الخدمة أولاً، والـ anon
// بديل مؤقت بس مع تحذير صريح عند التشغيل.
const SUPABASE_KEY = SUPABASE_SERVICE_ROLE_KEY || SUPABASE_ANON_KEY;
const SUPABASE_KEY_MODE = SUPABASE_SERVICE_ROLE_KEY ? 'service' : (SUPABASE_ANON_KEY ? 'anon' : 'none');
// أي مفتاح قاعد بينبعت لـ Supabase — 'service' | 'anon' | 'none' (للاختبارات).
function supabaseKeyMode() { return SUPABASE_KEY_MODE; }

// ── قفل لوحة التحكم (C1 — تدقيق 2026-12-01) ─────────────────────────
// رمز اللوحة PANEL_TOKEN: سرّ منفصل تماماً عن hash مدير المتجر (الـ hash
// هو أصلاً اعتماد Supabase للمدير — ما بينعاد استخدامه هون أبداً).
// القيمة بتيجي من Render env بس، وما بتنكتب أبداً بهاد الملف ولا بأي ملف.
// بتتنقري عند كل طلب (مش عند الإقلاع) عشان الاختبارات تقدر تغيّرها.
// إذا PANEL_TOKEN مش مضبوط، المسارات المقفولة بترد 503 (مقفول) —
// أبداً مش مفتوح: نشر بدون رمز ما بيفتح البوت للكل بصمت.
function getPanelToken() { return (process.env.PANEL_TOKEN || '').trim(); }
function panelAuthConfigured() { return getPanelToken().length > 0; }
function warnPanelAuthConfig() {
  if (!panelAuthConfigured()) {
    console.log('WARNING: PANEL_TOKEN is NOT set — panel routes will answer 503 until it is set in Render env. Set PANEL_TOKEN to a random secret (e.g. crypto.randomBytes(32).toString("hex")) in Render → Environment.');
  } else {
    console.log('[panel] PANEL_TOKEN is set — panel routes require Bearer auth.');
  }
}
// مقارنة ثابتة الزمن: نهاش الطرفين بـ SHA-256 أولاً (طول ثابت 32 بايت)
// وبعدين timingSafeEqual — هيك ما بيتسرب لا القيمة ولا طولها.
function safeTokenEqual(provided, expected) {
  const a = crypto.createHash('sha256').update(String(provided)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}
// تحذير التشغيل: بيتنادى مرة وحدة عند الإقلاع (وبيتصدّر للاختبارات).
function warnSupabaseKeyConfig() {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    console.log('WARNING: SUPABASE_URL / SUPABASE_ANON_KEY not set — /send-code and /verify-code will fail until they are set.');
    return;
  }
  if (!SUPABASE_SERVICE_ROLE_KEY) {
    console.log('WARNING: SUPABASE_SERVICE_ROLE_KEY is NOT set — Supabase calls fall back to SUPABASE_ANON_KEY, which stops working once anon access is revoked (security lockdown). Set SUPABASE_SERVICE_ROLE_KEY in Render env.');
  } else {
    console.log('[supabase] using SUPABASE_SERVICE_ROLE_KEY for all Supabase calls.');
  }
}
const MOCK = process.env.WHATSAPP_MOCK === '1';
const AUTH_DIR = path.join(__dirname, process.env.WA_AUTH_DIR || 'auth_info');
const QR_FILE = path.join(__dirname, process.env.WA_QR_FILE || 'qr.png');
const CODE_TTL_SECONDS = 600; // 10 minutes — matches the SQL expiry
const CODE_TEXT = (code) =>
  `رمز الدخول إلى متجر د. صلاح زعرب هو ${code}. صالح لمدة 10 دقائق. لا تشاركه مع أحد.`;

// ── CORS: أصل المتجر + أصل اللوحة (GitHub Pages) + localhost للاختبارات ──
// قبل القفل كان أي Origin بينعكس (Access-Control-Allow-Origin: <الطالب>)
// — أي موقع كان بيقدر ينادي الـ API من متصفح الزائر. هلأ: الأصل غير
// المسموح ما بياخد ترويسة سماح، فالمتصفح بيحجب الرد. طلبات غير المتصفح
// (curl، السيرفر نفسه) ما بتتأثر بـ CORS — القفل عليها من الـ auth تحت.
// (v1.5.7) المتجر صار على salahzarab.com — لازم يكون مسموح (استرداد
// الشفرة /verify-order-code بيننادى من متصفح الزبون بعد الدفع)؛
// github.io بضل مسموح لأنه بيستضيف اللوحة ومرآة المتجر.
const PANEL_ALLOWED_ORIGINS = ['https://salahzarab.com', 'https://00dust81-hub.github.io'];
function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (PANEL_ALLOWED_ORIGINS.includes(origin)) return true;
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── قفل اللوحة (C1): Bearer قبل كل المسارات إلا المفتوحة عمداً ───────
// المفتوح عمداً بس:
// • /health (الـ keep-alive + فحص Render الصحي) و /status (حالة عامة بدون أسرار).
// • /verify-code (صفحة دخول المتجر #/phone-login بتناديه من متصفح الزبون
//   بدون رمز — والكود نفسه (6 أرقام) هو المصادقة).
// • /verify-order-code — مفتوح عمداً: المتجر بيناديه من متصفح الزبون
//   بدون رمز للتحقق من شفرة كتاب مكتمل؛ بيرجع بس {valid, title} بدون
//   أي بيانات زبون، ومحدود المحاولات (10 / 15 دقيقة لكل IP).
// • /send-code — مفتوح عمداً: دخول الهاتف من المتجر (#/phone-login،
//   «أرسل لي الكود واتساب») بيناديه من متصفح الزبون بدون رمز؛ قفله
//   بيكسر دخول الهاتف كاملاً. الإساءة منه محدودة: حرق حصة الأكواد بس،
//   ومقيدة أصلاً بـ 3 أكواد/ساعة لكل رقم (RPC request_phone_code)،
//   والكود نفسه بلا قيمة بدون رقم الهاتف صاحبه.
// • /panel-login — مفتوح بالضرورة: هو اللي بيصدر رمز الجلسة بعد التحقق
//   من حساب المدير؛ ومحدود المحاولات (5 محاولات فاشلة / 15 دقيقة لكل
//   اسم دخول) عشان ما ينفع للتخمين.
// كل شي تاني — بما فيه /qr و /qr.png و /pair (تسليم الجلسة — الأولوية
// القصوى) و /config و /pause و /stop وكل قراءات اللوحة — بيحتاج
// Authorization: Bearer <PANEL_TOKEN> أو رمز جلسة صادر صالح.
const PANEL_PUBLIC_PATHS = new Set(['/health', '/status', '/verify-code', '/send-code', '/panel-login', '/verify-order-code', '/api/jawwal/send_otp', '/api/jawwal/confirm']);
function requirePanelAuth(req, res, next) {
  if (req.method === 'OPTIONS') return next();
  if (PANEL_PUBLIC_PATHS.has(req.path)) return next();
  if (!panelAuthConfigured()) {
    return res.status(503).json({ ok: false, reason: 'panel_auth_not_configured', error: 'رمز اللوحة مش مضبوط على السيرفر بعد — بلّغ صاحب المتجر.' });
  }
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/.exec(header);
  if (match && safeTokenEqual(match[1], getPanelToken())) return next();
  if (match && isValidIssuedPanelToken(match[1])) return next();
  return res.status(401).json({ ok: false, reason: 'unauthorized', error: 'غير مصرّح — لازم رمز لوحة صحيح.' });
}
app.use(requirePanelAuth);

// ── إصدار رمز جلسة للوحة (C1 — دخول بحساب المدير بدل لصق الرمز) ──────
// POST /panel-login {loginId, password} — عام بالضرورة (هو اللي بيصدر
// الرمز). السيرفر بيهاش كلمة المرور (SHA-256) وبيتحقق منها عبر RPC
// admin_login المركزي — نفس حساب مدير المتجر، بنفس التطبيع — بمفتاح
// الخدمة. كلمة المرور ما بتنحفظ ولا بتنطبع ولا بترجع أبداً. عند النجاح
// بيصدر رمز جلسة عشوائي صالح 24 ساعة، وبيخزن هاشه بس (SHA-256) —
// الرمز نفسه ما بينحفظ بأي مكان.
// التخزين: صف bot_settings id=2 (عمود replies بيحمل {panel_tokens:
// [{hash, exp}]}) — صف منفصل عن إعدادات البوت (id=1) فما بيأثر على
// الردود ولا على loadSettings؛ بيتحمّل عند الإقلاع وكل 60 ثانية مع
// الإعدادات، فإعادة تشغيل السيرفر ما بتلغي الجلسات. لو فشل الحفظ بضل
// الرمز شغال بالذاكرة لحد إعادة التشغيل (بديل موثّق، مش صامت).
// ملاحظة: هاشات الرموز بتتقرا عبر anon REST لحد ما ينشغل ملف جداول
// البوت (supabase-bot-server.sql) اللي بيسحب سياسات anon عن جداول
// البوت — والهاش بلا قيمة بدون الرمز نفسه (SHA-256 ما بينعكس).
// حد المحاولات: 5 محاولات فاشلة / 15 دقيقة لكل اسم دخول (بالذاكرة —
// السيرفر نسخة وحدة على Render)؛ النجاح بيصفّر العداد.
function normalizePanelLoginId(value) {
  return String(value || '').trim().toLowerCase().split('@')[0].replace(/[^a-z0-9_]/g, '').slice(0, 30);
}
let panelSessionTtlMs = 24 * 3600 * 1000; // 24 ساعة
function setPanelTokenTtlMs(ms) {
  panelSessionTtlMs = Number(ms) > 0 ? Number(ms) : 24 * 3600 * 1000;
}
const issuedPanelTokens = new Map(); // sha256(token) → exp (ms)
function pruneIssuedPanelTokens(now) {
  for (const [hash, exp] of issuedPanelTokens) {
    if (exp <= now) issuedPanelTokens.delete(hash);
  }
}
function clearIssuedPanelTokens() { issuedPanelTokens.clear(); } // للاختبارات فقط
function isValidIssuedPanelToken(token) {
  if (!token || typeof token !== 'string') return false;
  const exp = issuedPanelTokens.get(sha256Hex(token));
  if (!exp) return false;
  if (exp <= Date.now()) { issuedPanelTokens.delete(sha256Hex(token)); return false; }
  return true;
}
async function savePanelTokens() {
  if (!sbConfigured()) return false;
  pruneIssuedPanelTokens(Date.now());
  const list = [...issuedPanelTokens.entries()].map(([hash, exp]) => ({ hash, exp }));
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/bot_settings?on_conflict=id`, {
      method: 'POST',
      headers: sbHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify([{ id: 2, replies: { panel_tokens: list }, updated_at: new Date().toISOString() }]),
    });
    if (!res.ok) { console.error('[panel] session token save failed:', res.status); return false; }
    return true;
  } catch (err) {
    console.error('[panel] session token save failed:', err && err.message);
    return false;
  }
}
async function loadPanelTokens() {
  if (!sbConfigured()) return { ok: false, reason: 'service_not_configured' };
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/rest/v1/bot_settings?id=eq.2&select=replies`, { headers: sbHeaders() });
  } catch {
    return { ok: false, reason: 'db_unreachable' };
  }
  if (!res.ok) return { ok: false, reason: 'db_error' };
  let rows = null;
  try { rows = await res.json(); } catch { rows = null; }
  const row = Array.isArray(rows) ? rows[0] : null;
  const list = row && row.replies && Array.isArray(row.replies.panel_tokens) ? row.replies.panel_tokens : [];
  const now = Date.now();
  let count = 0;
  for (const t of list) {
    if (t && typeof t.hash === 'string' && Number.isFinite(t.exp) && t.exp > now) {
      issuedPanelTokens.set(t.hash, t.exp);
      count++;
    }
  }
  pruneIssuedPanelTokens(now);
  return { ok: true, count };
}
async function storeIssuedPanelToken(token) {
  const hash = sha256Hex(token);
  issuedPanelTokens.set(hash, Date.now() + panelSessionTtlMs);
  const saved = await savePanelTokens();
  if (!saved) console.log('[panel] session token kept in memory only (DB save failed) — it will not survive a restart.');
  return hash;
}
const PANEL_LOGIN_MAX_FAILS = 5;
const PANEL_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const panelLoginAttempts = new Map(); // loginId → { fails, firstAt }
function panelLoginRateLimited(loginId) {
  const a = panelLoginAttempts.get(loginId);
  if (!a) return false;
  if (Date.now() - a.firstAt > PANEL_LOGIN_WINDOW_MS) { panelLoginAttempts.delete(loginId); return false; }
  return a.fails >= PANEL_LOGIN_MAX_FAILS;
}
function recordPanelLoginFailure(loginId) {
  const now = Date.now();
  const a = panelLoginAttempts.get(loginId);
  if (!a || now - a.firstAt > PANEL_LOGIN_WINDOW_MS) panelLoginAttempts.set(loginId, { fails: 1, firstAt: now });
  else a.fails += 1;
}
function clearPanelLoginFailures(loginId) { panelLoginAttempts.delete(loginId); }
function clearAllPanelLoginAttempts() { panelLoginAttempts.clear(); } // للاختبارات فقط

// POST /panel-login { loginId, password } — دخول اللوحة بحساب مدير المتجر.
// النجاح: { ok:true, token, expiresInSeconds } — رمز جلسة 24 ساعة.
// الفشل: 401 برسالة عامة وحدة (نفسها لاسم دخول مش موجود أو كلمة مرور
// غلط — عشان ما يتسرب مين موجود)؛ 429 بعد 5 محاولات فاشلة / 15 دقيقة.
app.post('/panel-login', async (req, res) => {
  const loginId = normalizePanelLoginId(req.body && req.body.loginId);
  const password = String((req.body && req.body.password) || '');
  if (!loginId || !password) {
    return res.status(400).json({ ok: false, reason: 'invalid', error: 'اكتب اسم الدخول وكلمة المرور.' });
  }
  if (panelLoginRateLimited(loginId)) {
    return res.status(429).json({ ok: false, reason: 'rate_limited', error: 'محاولات دخول كثيرة — انتظر ربع ساعة ثم أعد المحاولة.' });
  }
  let result;
  try {
    result = await supabaseRpc('admin_login', { p_login_id: loginId, p_password_hash: sha256Hex(password) });
  } catch (err) {
    return sendError(res, err);
  }
  if (result !== 'ok') {
    recordPanelLoginFailure(loginId);
    return res.status(401).json({ ok: false, reason: 'unauthorized', error: 'بيانات الدخول غير صحيحة.' });
  }
  clearPanelLoginFailures(loginId);
  const token = crypto.randomBytes(32).toString('hex');
  await storeIssuedPanelToken(token);
  return res.json({ ok: true, token, expiresInSeconds: Math.floor(panelSessionTtlMs / 1000) });
});

// ══════════════════════════════════════════════════════════════════════
// عقل البوت — منقول كما هو من whatsapp-bot/server.js
// ══════════════════════════════════════════════════════════════════════

// (v1.2.0) كل القيم تحت بتتقرا من D — الردود الفعّالة — عشان التعديل من
// لوحة التحكم (POST /config) يشتغل فوراً بدون إعادة نشر.
function fill(tpl) {
  return String(tpl || '')
    .replaceAll('{store_url}', D.storeUrl)
    .replaceAll('{pay_number}', D.payNumber)
    .replaceAll('{contest_end}', D.contestEnd);
}

// (v1.3.0) حزمة الردود حسب اللغة — نفس المفاتيح للعربي والإنجليزي.
// 'ar-formal' (فصحى) بيستخدم الحزمة العربية؛ الذكاء بياخد تعليم الفصحى من الـ prompt.
function stringsFor(lang) {
  if (lang === 'en' && D.en) return D.en;
  return {
    greeting: D.greetingText,
    bookList: D.bookList,
    bookListSuffix: D.bookListSuffix,
    buySteps: D.buySteps,
    couponText: D.couponText,
    contestText: D.contestText,
    hoursText: D.hoursText,
    fallbackText: D.fallbackText,
    storeLinkText: fill(D.replies.replies.store_link),
    deliveryText: fill(D.replies.replies.delivery || ''),
    receiptAck: fill(D.replies.replies.receipt_ack),
    bookDetailTpl: D.replies.replies.book_detail,
    bookingAskName: fill(D.replies.replies.booking_ask_name || ''),
    bookingAskDay: fill(D.replies.replies.booking_ask_day || ''),
    bookingSaved: fill(D.replies.replies.booking_saved || ''),
    bookingInfo: fill(D.replies.replies.booking_info || ''),
    bookingCancelled: fill(D.replies.replies.booking_cancelled || ''),
    topicIntro: fill(D.replies.replies.topic_intro || ''),
    notFound: fill(D.replies.replies.not_found || ''),
    handover: fill(D.replies.replies.handover || ''),
    purchaseAsk: fill(D.replies.replies.purchase_ask || ''),
    purchasePickBook: fill(D.replies.replies.purchase_pick_book || ''),
    purchaseMethod: fill(D.replies.replies.purchase_method || ''),
    purchaseTransfer: fill(D.replies.replies.purchase_transfer || ''),
    purchaseTransferBank: fill(D.replies.replies.purchase_transfer_bank || ''),
    purchaseAskReceipt: fill(D.replies.replies.purchase_ask_receipt || ''),
    purchaseReceiptReceived: fill(D.replies.replies.purchase_receipt_received || ''),
    purchaseWaitingConfirm: fill(D.replies.replies.purchase_waiting_confirm || ''),
    purchaseConfirmed: fill(D.replies.replies.purchase_confirmed || ''),
    purchaseCancelled: fill(D.replies.replies.purchase_cancelled || ''),
    maintSaved: fill(D.replies.replies.maint_saved || ''),
    maintFixed: fill(D.replies.replies.maint_fixed || ''),
    bookreqNotFound: fill(D.replies.replies.bookreq_not_found || ''),
    bookreqAskTitle: fill(D.replies.replies.bookreq_ask_title || ''),
    bookreqAskName: fill(D.replies.replies.bookreq_ask_name || ''),
    bookreqSaved: fill(D.replies.replies.bookreq_saved || ''),
    bookreqDeposit: fill(D.replies.replies.bookreq_deposit || ''),
    bookreqDepositReceived: fill(D.replies.replies.bookreq_deposit_received || ''),
    bookreqDepositReminder: fill(D.replies.replies.bookreq_deposit_reminder || ''),
    bookreqConfirmed: fill(D.replies.replies.bookreq_confirmed || ''),
    bookreqCancelled: fill(D.replies.replies.bookreq_cancelled || ''),
    discover: fill(D.replies.replies.discover || ''),
    takeoverFollowup: fill(D.replies.replies.takeover_followup || ''),
    customerCodeLine: fill(D.replies.replies.customer_code_line || ''),
  };
}

function bookDetail(book, S) {
  const tpl = (S && S.bookDetailTpl) || D.replies.replies.book_detail;
  return fill(tpl)
    .replaceAll('{title}', book.title)
    .replaceAll('{price}', String(book.price));
}

const sessions = new Map();
const testSessions = new Map(); // جلسات محادثة الاختبار من لوحة التحكم (ما بتمس واتساب)
function getSession(sender, store = sessions) {
  // (v1.3.0) history = آخر 6 تبادلات (زبون+بوت)؛ lastBook/lastTopicBooks =
  // سياق المحادثة لأسئلة المتابعة («وكم سعره؟» / «بدي إياه» / «الأول»)
  // (v1.5.0) bookreq = طلب كتاب مش موجود؛ discoverShown = عدّاد سطر «اكتشف الكتب»
  // (0..2 بكل محادثة)؛ ownerActive/handoverAt/handoverTimer = تحويل لصاحب المتجر
  // والاستلام التلقائي بعد دقيقة ونصف (90 ثانية)؛ lastInboundAt/lastOutboundAt = آخر رسالة من
  // الزبون / من أحمد — الاستلام بيصير بس إذا الزبون لسا بستنى رد.
  if (!store.has(sender)) store.set(sender, { state: 'idle', greeted: false, history: [], lastBook: null, lastTopicBooks: null, lang: 'ar', booking: null, purchase: null, maintenance: null, bookreq: null, discoverShown: 0, ownerActive: false, handoverAt: null, handoverTimer: null, lastInboundAt: null, lastOutboundAt: null, msgSeq: 0, lastInboundSeq: 0, lastOutboundSeq: 0, extraReply: null, _withImage: false, _imageMsg: null });
  const s = store.get(sender);
  if (!Array.isArray(s.history)) s.history = [];
  if (typeof s.discoverShown !== 'number') s.discoverShown = 0;
  if (typeof s.ownerActive !== 'boolean') s.ownerActive = false;
  return s;
}

function normalize(text) {
  return (text || '')
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0670]/g, '') // تشكيل وتنوين — «كتاباً» = «كتابا»
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[؟?!.,،]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// (v1.3.0) لغة الزبون من رسالته: إنجليزي (حروف لاتينية بس) / شامي (كلمات
// لهجة) / فصحى (صيغ رسمية) / شامي افتراضياً (جمهور المتجر فلسطيني).
function detectLang(rawText) {
  const text = String(rawText || '');
  const hasArabic = /[\u0600-\u06FF]/.test(text);
  const hasLatin = /[a-zA-Z]/.test(text);
  if (!hasArabic && hasLatin) return 'en';
  const t = normalize(text);
  if (/(^| )(بدي|شو|هاد|هادا|هيك|لسا|وين|ليش|هلا|هلق|عم|انتا|انتي)( |$)/.test(t)) return 'ar';
  if (/(اريد|ارغب|من فضلك|لو سمحت|هل يمكن|اود|يرجى|اتفضل)/.test(t)) return 'ar-formal';
  return 'ar';
}

// (v1.3.0) المواضيع: كلمة مفتاحية → كتبها (من خريطة D المشتقة من الكتب).
// بيرجع {books:[أرقام], label} أو null. الإنجليزي من r.en.topics.
function matchTopic(text, rawText, lang) {
  if (lang === 'en') {
    const topics = (D.replies.en && D.replies.en.topics) || {};
    const lower = String(rawText || '').toLowerCase();
    const keys = Object.keys(topics).sort((a, b) => b.length - a.length);
    for (const k of keys) {
      if (k && lower.includes(k.toLowerCase())) {
        const nums = [...new Set(topics[k])].filter((n) => D.books[n - 1]).sort((a, b) => a - b);
        if (nums.length) return { books: nums, label: k };
      }
    }
    return null;
  }
  for (const k of D.sortedTopics) {
    if (k && text.includes(k)) {
      const entry = D.topicsMap.get(k);
      const nums = [...entry.books].sort((a, b) => a - b);
      if (nums.length) return { books: nums, label: entry.label };
    }
  }
  // (v1.5.0) «ال» التعريف بتخفي الموضوع: «تطوير الذات» فيها «تطوير ذات»
  // بس مع «ال» — جرّب المطابقة بدون «ال» كمان.
  const textNoAl = text.replace(/ال/g, '');
  for (const k of D.sortedTopics) {
    const keyNoAl = k.replace(/ال/g, '');
    if (keyNoAl && textNoAl.includes(keyNoAl)) {
      const entry = D.topicsMap.get(k);
      const nums = [...entry.books].sort((a, b) => a - b);
      if (nums.length) return { books: nums, label: entry.label };
    }
  }
  return null;
}

// (v1.3.0) أسئلة المتابعة من سياق المحادثة: «وكم سعره؟» / «بدي إياه» /
// «الأول» / «التاني» — بتحل من آخر كتاب أو آخر قائمة مواضيع. بترجع الرد أو null.
// حارس: رسالة فيها موضوع أو «كتاب» جديد مش متابعة — خلّي فروع المواضيع
// والعناوين تتعامل معها.
function resolveFollowUp(text, rawText, session) {
  const lang = session.lang || 'ar';
  if (matchTopic(text, rawText, lang)) return null;
  if (/كتاب|كتب|a book|any book/.test(text) && !/(سعره|سعر هاد|how much is it|what.s the price)/.test(text)) return null;
  const S = stringsFor(lang);
  // الترتيبي: «الأول» = ال + أول — لازم نسمح ببادئة «ال» الاختيارية
  const ordIdxMap = { اول: 0, تاني: 1, تالت: 2, ثاني: 1, ثالث: 2, first: 0, second: 1, third: 2 };
  let ordinalIdx = null;
  const ordRe = lang === 'en' ? /\b(first|second|third)\b/ : /(^| )(ال)?(اول|تاني|تالت|ثاني|ثالث)( |$)/;
  const ordM = ordRe.exec(text);
  if (ordM) ordinalIdx = ordIdxMap[ordM[lang === 'en' ? 1 : 3]];
  const wantsPrice = lang === 'en'
    ? /(how much|price|want it|want this|buy it|take it)/.test(text)
    : /(سعر|سعره|بكم|بدي|اريد|ارغب|اشتري|اطلب|اخده|اخذ)/.test(text);
  if (session.lastBook) {
    const book = D.books[session.lastBook - 1];
    if (book && (wantsPrice || ordinalIdx === 0)) return bookDetail(book, S);
  }
  if (Array.isArray(session.lastTopicBooks) && session.lastTopicBooks.length) {
    if (ordinalIdx !== null && session.lastTopicBooks[ordinalIdx]) {
      const book = D.books[session.lastTopicBooks[ordinalIdx] - 1];
      if (book) { session.lastBook = book.n; return bookDetail(book, S); }
    }
    if (wantsPrice && session.lastTopicBooks.length === 1) {
      const book = D.books[session.lastTopicBooks[0] - 1];
      if (book) { session.lastBook = book.n; return bookDetail(book, S); }
    }
    if (wantsPrice && session.lastTopicBooks.length > 1 && ordinalIdx === null) {
      const lines = session.lastTopicBooks.map((n) => {
        const b = D.books[n - 1];
        return `• ${b.title} — ${b.price} ${lang === 'en' ? 'shekels' : 'شيكل'}`;
      }).join('\n');
      return lang === 'en'
        ? `Which one? Type its number or name 👇\n${lines}`
        : `أي واحد فيهم؟ اكتب رقمه أو اسمه 👇\n${lines}`;
    }
  }
  return null;
}

// (v1.3.0) رد قائمة مواضيع: عنوان + سعر لكل كتاب، بدون زيادة.
// (v1.3.1) الكتب مرقّمة موضعياً (1. 2. 3.) — الزبون بيختار رقم من القائمة،
// والرقم بيتفسّر موضعياً من lastTopicBooks بفرع الأرقام.
function topicReply(topic, S, lang) {
  const lines = topic.books.map((n, i) => {
    const b = D.books[n - 1];
    return `${i + 1}. ${b.title} — ${b.price} ${lang === 'en' ? 'shekels' : 'شيكل'}`;
  }).join('\n');
  const intro = (S.topicIntro || '').replaceAll('{topic}', topic.label);
  const pick = lang === 'en' ? 'Pick the book number from this list.' : 'اختار رقم الكتاب من القائمة.';
  return `${intro}\n${lines}\n\n${pick}\n${lang === 'en' ? 'Store: ' : 'المتجر: '}${D.storeUrl}`;
}

// (v1.3.0) رد «عنوان مش موجود»: حقيقة صادقة + أقرب الكتب + رابط المتجر —
// بدون ما نكرر اسم الكتاب الوهمي بالرد، وبدون «ما بعرف».
function notFoundReply(S, lang) {
  const lines = D.books.map((b) => `${b.n}. ${b.title} — ${b.price} ${lang === 'en' ? 'shekels' : 'شيكل'}`).join('\n');
  return (S.notFound || '').replaceAll('{books}', lines);
}

// (v1.3.1) خيارات مرقّمة + عرض التحدث مع صاحب المتجر — تُلحق بالردود الرئيسية.
// سطر التحويل بدون علامة استفهام عمداً: الترحيب لازم ما يسأل الزبون أي سؤال.
function escalationLine(lang) {
  return lang === 'en'
    ? 'To talk to the store owner himself, type "owner".'
    : 'لو بدك تحكي مع صاحب المتجر نفسه، اكتب «صاحب المتجر».';
}
function withEscalation(reply, lang) {
  return `${reply}\n\n${escalationLine(lang)}`;
}
function optionsHint(lang) {
  return lang === 'en'
    ? 'Pick a book number (1-7), or type "owner" to talk to the store owner.'
    : 'اختار رقم الكتاب (1-7)، أو اكتب «صاحب المتجر» لتحكي مع أحمد.';
}

// (v1.3.1) التنزيل معلّق — بيسأل أي كتاب (مرقّم)، وبينصح بواي فاي، وبيقول إن
// أحمد بيبعت الـPDF على واتساب لو ضل معلّق. مبني على آلية المتجر الحقيقية:
// التنزيل بيعيد المحاولة تلقائياً عند انقطاع الشبكة، وإذا فشل المتجر بيبعت
// الكتاب واتساب مباشرة.
function stuckReply(S, lang) {
  const lines = D.books.map((b) => `${b.n}. ${b.title} — ${b.price} ${lang === 'en' ? 'shekels' : 'شيكل'}`).join('\n');
  if (lang === 'en') {
    return `Download stuck? Don't worry 🌿\nWhich book? Pick its number:\n${lines}\n\nTry Wi-Fi or a stronger network — the download retries on its own. If it stays stuck, Ahmad will send you the PDF here on WhatsApp directly.`;
  }
  return `التنزيل علّق عندك؟ لا تقلق 🌿\nأي كتاب؟ اختار رقمه:\n${lines}\n\nجرّب على واي فاي أو شبكة أقوى — التنزيل بيعيد المحاولة لحاله، ولو ضل معلّق أحمد بيبعتلك الـPDF هون مباشرة.`;
}

// ══════════════════════════════════════════════════════════════════════
// (v1.4.0) شراء موجَّه + صيانة — شفرة الموقع: 10 أرقام بالظبط
// (صفحة «شفرتي» — /code — وبتظهر في «مكتبتي»؛ تُولَّد تلقائياً لكل جهاز).
// (v1.5.4) الزبون ما بينسأل عن الشفرة أبداً — parseSiteCode بقيت أداة
// خالصة (مستعملة بالاختبارات) بلا أي مسار محادثة بيستدعيها.
// ══════════════════════════════════════════════════════════════════════
function parseSiteCode(text) {
  const digits = String(text || '').replace(/\D/g, '');
  return digits.length === 10 ? digits : null;
}

// (v1.5.4) شفرة الكتاب — كود قصير بيولّده السيرفر لكل طلب مكتمل، على
// نمط رموز الإحالة ZR-XXXXXX (6 أحرف من مجموعة كروكفورد بدون حروف
// ملتبسة: بلا I و L و O و U). بتتولد لما يوصل الوصل (شراء) أو لما
// ينحفظ الطلب (طلب كتاب)، وبتنحفظ بعمود site_code الموجود أصلاً —
// بلا أي عمود جديد وبلا SQL. الصيانة تذكرة دعم مش طلب، فما إلها كود.
// normalizeOrderCode: بيقبل ZR-XXXXXX أو الـ 6 أحرف لحالها (وبأي حالة
// أحرف)، وبيرجع الشكل الموحّد ZR-XXXXXX أو null إذا مش صالح.
// resolveOrderCode: كود اللوحة أولاً (غلط → 400)، وإلا المحفوظ مع
// الطلب إذا صالح، وإلا كود جديد بيتولد هلأ.
const ORDER_CODE_CHARS = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
const ORDER_CODE_RE = /^ZR-[A-HJ-KM-NP-TV-Z2-9]{6}$/;
function generateOrderCode() {
  let code = 'ZR-';
  for (let i = 0; i < 6; i++) code += ORDER_CODE_CHARS[crypto.randomInt(ORDER_CODE_CHARS.length)];
  return code;
}
function normalizeOrderCode(value) {
  let v = String(value || '').trim().toUpperCase().replace(/\s+/g, '');
  if (v.startsWith('ZR-')) return ORDER_CODE_RE.test(v) ? v : null;
  if (v.startsWith('ZR')) v = v.slice(2);
  if (/^[A-HJ-KM-NP-TV-Z2-9]{6}$/.test(v)) return 'ZR-' + v;
  return null;
}
// ── (v1.5.7) شفرة العميل التلقائية — ربط الزبون بالمتجر ───────────────
// شفرة المتجر (10 أرقام، صفحة «شفرتي») بتتولد بمتصفح الزبون وبتنحفظ
// بـ localStorage بس — السيرفر ما بيعرفها، وما في أي جدول بيربط رقم
// الهاتف بالشفرة. فالبوت بيولّد للزبون شفرة دائمة حتمية من رقم هاتفه
// (SHA-256 → 10 أرقام)، بيخزّنها بجدول bot_customer_codes (phone_hash
// فقط — الرقم الكامل ما بينحفظ أبداً، زي قاعدة bot_purchases)، وبيبعتها
// له تلقائياً مع أول رد — مرة واحدة بس (وجود الصف بالجدول هو الدليل
// إنها انبعتت، فبتضل ثابتة حتى بعد إعادة التشغيل). الشفرة صالحة
// بالمتجر: أي 10 أرقام بتنقبل بصفحة «شفرتي» (setDeviceCode)، وطلبات
// المتجر بتتسجّل فيها buyerCode، وفحص الشفرة باللوحة بيلاقيها.
// ملف SQL الجدول: supabase-customer-codes.sql (لازم يتنفذ مرة واحدة
// بلوحة Supabase قبل النشر — بلا أي سياسة للـ anon: مفتاح الخدمة بس).
function deriveCustomerCode(phoneDigits, attempt = 0) {
  const h = sha256Hex(`${phoneDigits}#${attempt}`);
  const n = BigInt('0x' + h.slice(0, 12)) % 10000000000n;
  let code = String(n).padStart(10, '0');
  if (code[0] === '0') code = '1' + code.slice(1);
  return code;
}
function prettyCustomerCode(code) {
  return String(code || '').replace(/(\d{2})(?=\d)/g, '$1 ');
}
function customerCodeFromJid(jid) {
  const digits = String(jid || '').split('@')[0].replace(/\D/g, '');
  return /^\d{10,15}$/.test(digits) ? digits : null;
}
async function ensureCustomerCode(jid, session) {
  // جلسات الاختبار (test:...) ما إلها واتساب — بلا شفرة.
  if (!jid || String(jid).startsWith('test:') || !String(jid).includes('@s.whatsapp.net')) return null;
  if (session && session.customerCodeChecked) return null;
  const digits = customerCodeFromJid(jid);
  if (!digits || !sbConfigured()) return null;
  const phoneHash = sha256Hex(digits);
  const base = `${SUPABASE_URL}/rest/v1/bot_customer_codes`;
  try {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 5000);
    try {
      const sel = await fetch(`${base}?phone_hash=eq.${phoneHash}&select=phone_hash,code&limit=1`, { headers: sbHeaders(), signal: ctrl.signal });
      if (sel.ok) {
        const rows = await sel.json().catch(() => null);
        if (Array.isArray(rows) && rows[0] && /^\d{10}$/.test(rows[0].code)) {
          if (session) session.customerCodeChecked = true;
          return { code: rows[0].code, isNew: false };
        }
      }
      // أول تواصل: ولّد شفرة وخزّنها (تصادم نادر → محاولة تانية بسالت مختلف).
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = deriveCustomerCode(digits, attempt);
        const ins = await fetch(base, {
          method: 'POST',
          headers: sbHeaders({ Prefer: 'return=representation' }),
          body: JSON.stringify([{ phone_hash: phoneHash, code }]),
          signal: ctrl.signal,
        });
        if (ins.ok) {
          if (session) session.customerCodeChecked = true;
          return { code, isNew: true };
        }
        if (ins.status === 409) break; // الصف/الشفرة موجودين أصلاً — أعد القراءة
      }
      const re = await fetch(`${base}?phone_hash=eq.${phoneHash}&select=phone_hash,code&limit=1`, { headers: sbHeaders(), signal: ctrl.signal });
      if (re.ok) {
        const rows = await re.json().catch(() => null);
        if (Array.isArray(rows) && rows[0] && /^\d{10}$/.test(rows[0].code)) {
          if (session) session.customerCodeChecked = true;
          return { code: rows[0].code, isNew: false };
        }
      }
    } finally {
      clearTimeout(to);
    }
  } catch (err) {
    // نار وانسى: فشل الشفرة ما بيوقف الرد أبداً — المحاولة الجاية بتعيد.
    console.error('[customer-code] lookup failed:', err && err.message);
  }
  return null;
}
// بيلحق سطر الشفرة بأول رد بس — إذا الشفرة جديدة (أول تواصل).
function withCustomerCode(session, reply, codeInfo) {
  if (!codeInfo || !codeInfo.isNew) return reply;
  const S = stringsFor((session && session.lang) || 'ar');
  const line = String(S.customerCodeLine || '').replaceAll('{code}', prettyCustomerCode(codeInfo.code));
  if (!line) return reply;
  return `${line}\n\n${reply}`;
}

function resolveOrderCode(codeInput, stored) {
  const input = String(codeInput || '').trim();
  if (input) {
    const normalized = normalizeOrderCode(input);
    if (!normalized) {
      throw Object.assign(new Error('شفرة الكتاب مش صحيحة — لازم تكون على شكل ZR-XXXXXX (6 أحرف).'), { status: 400, code: 'invalid_code' });
    }
    return normalized;
  }
  return normalizeOrderCode(stored) || generateOrderCode();
}

const PAY_METHOD_LABELS = { jawwal: 'جوال باي', palpay: 'محفظة بال بي', bank: 'بنك فلسطين' };
const PAY_METHOD_LABELS_EN = { jawwal: 'Jawwal Pay', palpay: 'PalPay wallet', bank: 'Bank of Palestine' };

function purchaseBookList(lang) {
  return D.books.map((b) => `${b.n}. ${b.title} — ${b.price} ${lang === 'en' ? 'shekels' : 'شيكل'}`).join('\n');
}
function purchaseAskReply(S, lang) {
  return `${S.purchaseAsk}\n${S.purchasePickBook}\n${purchaseBookList(lang)}`;
}
function purchaseMethodReply(purchase, S, lang) {
  return fill(S.purchaseMethod)
    .replaceAll('{title}', purchase.bookTitle || '')
    .replaceAll('{price}', String(purchase.price || ''));
}
function purchaseTransferReply(purchase, S, lang) {
  if (purchase.method === 'bank') return S.purchaseTransferBank;
  const label = lang === 'en' ? (PAY_METHOD_LABELS_EN[purchase.method] || purchase.method) : (PAY_METHOD_LABELS[purchase.method] || purchase.method);
  return fill(S.purchaseTransfer)
    .replaceAll('{price}', String(purchase.price || ''))
    .replaceAll('{method}', label);
}
function pickBookNumber(text) {
  if (!/^[1-7]$/.test(text)) return null;
  return Number(text);
}
function pickNamedBookNumber(text) {
  if (!text || text.length < 4) return null;
  const b = D.books.find((x) => text.includes(normalize(x.title)) || normalize(x.title).includes(text));
  return b ? b.n : null;
}
function pickPayMethod(text) {
  if (/^[123]$/.test(text)) return ['jawwal', 'palpay', 'bank'][Number(text) - 1];
  if (/(جوال باي|جوال|jawwal)/.test(text)) return 'jawwal';
  if (/(بال بي|بالبي|palpay)/.test(text)) return 'palpay';
  if (/(بنك فلسطين|بنك|bank)/.test(text)) return 'bank';
  return null;
}

// (v1.3.1) طلب التحدث مع صاحب المتجر — تحويل صادق، بدون تظاهر.
// «أحمد» لحالها ما بتكفي (ممكن تكون اسم الزبون نفسه — «أنا أحمد»)، لازم
// نية واضحة (بدي/احكي/مع/صاحب) أو النداء المباشر «أحمد».
// (v1.3.1) عبارات صاحب المتجر — «صاحب المتجر» صريحة، أو فعل طلب قبل اسم أحمد
// («بدي أحمد» تحويل، أما «أنا أحمد بدي كتاب» فلا — الفعل بعد الاسم)
const OWNER_EXPLICIT_RE = /(صاحب المتجر|صاحب المحل|المدير|المالك|موظف|احكي مع حد|اتكلم مع حد|تكلم مع حد|بدي احكي|اريد التحدث|talk to (the )?(owner|manager|human|someone|a person)|speak to (the )?(owner|manager|human)|owner|manager|human|real person)/;
const OWNER_VERB_AHMAD_RE = /(بدي|اريد|عايز|ابغى|احكي|اتكلم|كلم|اربطني|وصلني|جيب)\s*(مع\s+)?احمد/;
function isOwnerRequest(text) {
  if (OWNER_EXPLICIT_RE.test(text)) return true;
  if (text === 'احمد') return true;
  if (OWNER_VERB_AHMAD_RE.test(text)) return true;
  return false;
}

// (v1.3.1) «بدي كتاب» بلا عنوان محدد → قائمة الكتب (بعد ما فشلت العناوين
// والمواضيع). لو في كلمة زيادة بعد «كتاب» ممكن تكون عنوان — بيروح لـ notFound.
function isWantBook(text) {
  if (/^(كتابا?|كتب|books?)$/.test(text)) return true;
  if (/(في كتب|شو عندكم كتب|عندكم كتب|i want a book|want a book|do you have (any )?books?|any books)/.test(text)) return true;
  const m = /^(بدي|اريد|عايز|عاوز|ابغى|ابغي|ممكن|هل يوجد|عندكم|عندك|do you have|is there|i want|want)\s+(كتابا?|كتب|a book|any book|books?)\s*$/.exec(text);
  return Boolean(m);
}

// حارس ضد اختراع الأسعار: أي "رقم شيكل" أو "رقم%" مش من القائمة الصحيحة → الرد مرفوض
// (v1.3.0) + ممنوع «ما بعرف» بكل صيغها + تأكيد موعد أو رسوم مخترعة.
const BANNED_PHRASES = ['ما بعرف', 'لا اعرف', 'مش عارف', 'ما عندي فكره', 'لا ادري', 'ما ادري', 'انا احمد', 'انا صاحب المتجر'];
// (v1.5.0) aiGuard(reply, { allowAnyPrice: true }) — للتحليل المرئي فقط:
// المبلغ فيه مشاهَد من صورة الوصل نفسها، مش ادّعاء سعر كتاب — ففحص قائمة الأسعار
// بيتخطّى هون. كل باقي الفحوصات (دفع مؤكد / «ما بعرف» / انتحال أحمد) بتضل شغالة.
function aiGuard(reply, opts) {
  if (!reply || typeof reply !== 'string') return null;
  let text = reply.replace(/\*\*/g, '').replace(/^#+\s*/gm, '').trim();
  if (!text) return null;
  const normText = normalize(text);
  for (const p of BANNED_PHRASES) {
    if (normText.includes(p)) return null;
  }
  if (/(تم (تاكيد )?الحجز|حجزك (مؤكد|تم|جاهز)|موعدك (يوم|بتاريخ|الساعه|الساعة|غدا|بكرا)|رسوم الموعد|سعر الموعد|تكلفه الموعد|الموعد مجاني)/.test(normText)) return null;
  // (v1.4.0) ممنوع ادّعاء تأكيد دفع أو تحقق من وصل — التأكيد بس من أحمد باللوحة
  if (/(تم تاكيد الدفع|الدفع مؤكد|تم التحقق من الوصل|الوصل صحيح|تم استلام الدفع|تم التاكد من الدفع|payment confirmed|receipt verified|payment verified)/.test(normText)) return null;
  // (v1.4.1) ممنوع ادّعاء إن المشكلة وصلت لأحمد أو إنه بيفحص الحساب — الصيانة لسند (الدعم)
  if (/(وصلت (الشفره|المشكله) لاحمد|احمد (بيفحص|بيصلح|سيفحص|راح يفحص)|reached ahmad|ahmad[^.]{0,40}(will check|is checking|will fix|will look|check your))/.test(normText)) return null;
  if (text.length > D.maxReplyChars) {
    text = text.slice(0, D.maxReplyChars);
    const cut = text.lastIndexOf(' ');
    if (cut > 100) text = text.slice(0, cut);
    text = text.trim() + '…';
  }
  if (!(opts && opts.allowAnyPrice)) {
    const priceRe = /(\d+(?:[.,]\d+)?)\s*(شيكل|شيقل|₪|shekels?)/g;
    let m;
    while ((m = priceRe.exec(text))) {
      if (!D.validPrices.includes(parseFloat(m[1].replace(',', '.')))) return null;
    }
    const pctRe = /(\d+)\s*%/g;
    while ((m = pctRe.exec(text))) {
      if (Number(m[1]) !== D.couponPercent) return null;
    }
  }
  return text;
}

async function askAI(userText, session) {
  const history = (session && Array.isArray(session.history) ? session.history : []).slice(-12);
  const historyText = history.length
    ? '\n\nسجل المحادثة مع هاد الزبون (الأحدث آخر شي):\n' + history.map((h) => (h.role === 'user' ? 'زبون: ' : 'بوت: ') + h.text).join('\n')
    : '';
  const prompt =
    D.systemPrompt.replace('{facts}', D.facts) +
    `\n\nتاريخ اليوم: ${todayAr()}.` +
    historyText +
    '\n\nرسالة الزبون: ' +
    userText +
    '\n\nردك:';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), D.timeoutMs);
  try {
    const res = await fetch(
      'https://text.pollinations.ai/' + encodeURIComponent(prompt),
      { signal: controller.signal }
    );
    if (!res.ok) return null;
    return aiGuard(await res.text());
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ── (v1.5.0) تحليل صورة وصل بالذكاء المرئي (Pollinations vision) ────────────
// بيرجع نص التحليل أو null إذا فشل/انرفض/فاضي — ما بيدّعي أي تحقق من الدفع أبداً.
// ⚠️ الحالة الصادقة (30 تشرين الثاني 2026): حد Pollinations المجاني (100 رد/يوم لكل IP)
// مستنفد من الـIP المشترك تبع هاد السيرفر، فالنداء بيرجع 402 والبوت بيستخدم الرد العام
// الصادق. التحليل بيشتغل تلقائياً لما الحد يتجدد (00:00 UTC) أو من IP تاني (مثل Render).
let mediaDownloader = null; // للاختبارات: دالة بديلة بتنزيل الصورة
function setMediaDownloader(fn) {
  mediaDownloader = fn;
}
async function downloadImageBuffer(msg) {
  if (mediaDownloader) return mediaDownloader(msg);
  // بلا مفتاح وسائط ما في شي ينزّل — بيرجع null فوراً بدل ما يعلّق
  const im = msg && msg.message && msg.message.imageMessage;
  if (!im || (!im.mediaKey && !im.directPath && !im.url)) return null;
  return downloadMediaMessage(msg, 'buffer', {});
}
async function analyzeReceiptImage(buffer) {
  if (!buffer || !buffer.length) return null;
  try {
    const b64 = Buffer.from(buffer).toString('base64');
    const res = await fetch('https://text.pollinations.ai/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'openai',
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Look at this receipt image and describe in Arabic, briefly and precisely, ONLY what you can actually see: the amount and currency, the payment method (Jawwal Pay / PalPay / bank), the date/time, and the recipient number if visible. If something is not readable, say so clearly. Do NOT claim the payment is verified or confirmed.' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + b64 } },
          ],
        }],
      }),
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!content || typeof content !== 'string' || !content.trim()) return null;
    // allowAnyPrice: المبلغ مشاهَد من الصورة نفسها، مش سعر كتاب — بس باقي الفحوصات شغالة
    return aiGuard(content.trim(), { allowAnyPrice: true });
  } catch (e) {
    return null;
  }
}
async function analyzeReceiptImageMsg(msg) {
  try {
    const buf = await downloadImageBuffer(msg);
    return await analyzeReceiptImage(buf);
  } catch (e) {
    return null;
  }
}

// يرجّع الرد حسب رسالة الزبون، وحالة جلسته (async بسبب الذكاء الاصطناعي).
// store = خزن الجلسات (الافتراضي جلسات واتساب؛ محادثة الاختبار بتستخدم خزن خاص).
// (v1.3.0) الغلاف بيسجّل كل تبادل بسجل المحادثة (آخر 6 تبادلات) عشان
// المتابعة والذكاء يفهموا السياق.
// (v1.5.0) سطر «ادخل واكتشف الكتب» — مرة أو مرتين بس بكل محادثة (لكل مرسل)،
// وبعدين بيختفي وما بيزعج الزبون. العداد بالذاكرة بس — إعادة تشغيل السيرفر بتصفّره.
function discoverLine(session, lang) {
  if (!session || typeof session.discoverShown !== 'number') return '';
  if (session.discoverShown >= 2) return '';
  session.discoverShown += 1;
  const S = stringsFor(lang || 'ar');
  return '\n\n' + S.discover;
}

// (v1.5.0) استخراج عنوان الكتاب من سؤال «هل يوجد كتاب X» / «بدي كتاب X».
// بيرجع العنوان أو null إذا ما في عنوان واضح بعد «كتاب».
// «عن» / «حول» في أول العنوان علامة موضوع مش عنوان («عن تطوير الذات»)
// — بتنشال، وإذا ضل شي قصير بيرجع null وبيروح الرد لمسار «أقرب الكتب».
function extractBookRequestTitle(text) {
  const m = /^(هل يوجد|عندكم|عندك|في|فيه|بدي|اريد|عايز|عاوز|ابغى|do you have|is there|i want|want)\s+(كتاب|كتب|a book|any book|books?)\s+(.+)$/.exec(String(text || '').trim());
  if (!m) return null;
  let title = m[3].trim().replace(/^(عن|حول|about)\s+/i, '');
  if (title.length < 2) return null;
  return title;
}

// (v1.5.0) رسالة تانية معلّقة من آلة الحالات (مثل رسالة العربون بعد «تم استلام طلبك»).
// handleIncoming بيبعتها بعد الرد الأساسي. بيرجع النص وبيمسحه.
function takeExtraReply(sender, store = sessions) {
  const session = getSession(sender, store);
  const extra = session.extraReply || null;
  session.extraReply = null;
  return extra;
}

async function buildReply(rawText, sender, store = sessions) {
  const session = getSession(sender, store);
  const reply = await buildReplyInner(rawText, sender, store, session);
  // (v1.5.0) تحويل لصاحب المتجر → البوت بيسكت وبيبدأ عدّاد 90 ثانية
  const isReal = store === sessions && String(sender || '').includes('@s.whatsapp.net');
  if (isReal) {
    const S0 = stringsFor(session.lang || 'ar');
    if (reply === S0.handover) armHandoverTimer(sender, session);
  }
  // (v1.5.0) اقتراح «ادخل واكتشف الكتب» — مرة أو مرتين بس بكل محادثة
  const finalReply = reply + discoverLine(session, session.lang || 'ar');
  session.history = session.history || [];
  session.history.push({ role: 'user', text: String(rawText || '').slice(0, 300) });
  session.history.push({ role: 'bot', text: String(finalReply || '').slice(0, 300) });
  if (session.history.length > 12) session.history = session.history.slice(-12);
  return finalReply;
}

async function buildReplyInner(rawText, sender, store, session) {
  const text = normalize(rawText);
  const lang = detectLang(rawText);
  session.lang = lang;
  const S = stringsFor(lang);
  const isRealSender = String(sender || '').includes('@s.whatsapp.net');

  // ── شراء موجَّه v1.4.0: آلة الحالات أولاً ──
  // ملاحظة: حالات الدفع الوسطى (pay_method/transfer/receipt/confirm) ما
  // بتبدأ بـ 'awaiting_purchase' — لهيك القائمة كاملة هون، مش startsWith بس.
  const PURCHASE_STATES = ['awaiting_purchase_confirm', 'awaiting_purchase_book', 'awaiting_pay_method', 'awaiting_transfer', 'awaiting_receipt', 'awaiting_confirm'];
  if (session.state && PURCHASE_STATES.includes(session.state)) {
    // طلب شراء جديد بأي وقت وسط التدفق → بيعيد من الأول (حالة نظيفة)
    if (/(بدي اشتري|بدي احجز كتاب|احجز كتاب|حجز كتاب|شراء|buy a book|i want to buy|want to buy|book a book)/.test(text)) {
      session.state = 'awaiting_purchase_confirm';
      session.purchase = null;
      session.lastTopicBooks = null;
      return purchaseAskReply(S, lang);
    }
    if (/^(الغاء|بطلت|الغي|كنسل|cancel)/.test(text)) {
      session.state = 'idle';
      session.purchase = null;
      return S.purchaseCancelled;
    }
    if (isOwnerRequest(text)) {
      session.state = 'idle';
      session.purchase = null;
      return S.handover;
    }
    const p = session.purchase || {};
    // تأكيد الشراء: رقم = اختيار الكتاب مباشرة؛ «أيوه» = اعرض الكتب؛ «لا» = إلغاء
    if (session.state === 'awaiting_purchase_confirm' || session.state === 'awaiting_purchase_book') {
      const n = pickBookNumber(text) || pickNamedBookNumber(text);
      if (n) {
        const book = D.books[n - 1];
        session.purchase = { bookN: book.n, bookTitle: book.title, price: book.price, id: null };
        session.state = 'awaiting_pay_method';
        return purchaseMethodReply(session.purchase, S, lang);
      }
      if (/^(ايوه|نعم|تمام|اه|اكيد|اوك|ok|yes|yep|sure)$/.test(text)) {
        session.state = 'awaiting_purchase_book';
        return purchaseAskReply(S, lang);
      }
      if (/^(لا|لأ|لا شكرا|مش بدي|not now|no|nope)$/.test(text)) {
        session.state = 'idle';
        session.purchase = null;
        return S.purchaseCancelled;
      }
      return purchaseAskReply(S, lang);
    }
    // اختيار طريقة الدفع: 1 جوال باي / 2 بال بي / 3 بنك فلسطين (أو الاسم)
    if (session.state === 'awaiting_pay_method') {
      const m = pickPayMethod(text);
      if (m) {
        p.method = m;
        p.methodLabel = PAY_METHOD_LABELS[m];
        p.bankNeeded = m === 'bank';
        session.purchase = p;
        session.state = 'awaiting_transfer';
        // الحفظ بس لمرسل واتساب حقيقي؛ محادثة الاختبار بتجرب التدفق بدون حفظ
        if (isRealSender) {
          p.id = await savePurchase(maskJid(sender), p.bookN, p.bookTitle, p.method, p.bankNeeded);
        }
        return purchaseTransferReply(p, S, lang);
      }
      return purchaseMethodReply(p, S, lang);
    }
    // بانتظار التحويل: «تم التحويل» → اطلب صورة الوصل
    if (session.state === 'awaiting_transfer') {
      if (/(تم التحويل|تم تحويل|حولت|تم الدفع|done|transferred|i (have )?transferred|sent (the )?money)/.test(text)) {
        // الصورة وصلت مع «تم التحويل» بنفس الرسالة — هي الوصل نفسه
        if (session._withImage) {
          session._withImage = false;
          session.state = 'awaiting_confirm';
          if (isRealSender && p.id) {
            // (v1.5.4) الطلب اكتمل من جهة الزبون — شفرة الكتاب بتتولد
            // هلأ وبتنحفظ مع الطلب (عمود site_code الموجود).
            if (!p.siteCode) p.siteCode = generateOrderCode();
            await updatePurchase(p.id, { status: 'awaiting_confirm', site_code: p.siteCode });
          }
          return S.purchaseReceiptReceived;
        }
        session.state = 'awaiting_receipt';
        if (isRealSender && p.id) await updatePurchase(p.id, { status: 'awaiting_receipt' });
        return S.purchaseAskReceipt;
      }
      return purchaseTransferReply(p, S, lang);
    }
    // بانتظار الوصل: الصورة هي الوصل (مع تعليق أو بدونه)؛ نص بلا صورة → اطلبه تاني
    if (session.state === 'awaiting_receipt') {
      if (session._withImage) {
        session._withImage = false;
        return await handlePurchaseReceipt(sender, session);
      }
      if (!p.bookN) return S.receiptAck;
      return S.purchaseAskReceipt;
    }
    // بانتظار تأكيد أحمد: أي رسالة → تذكير قصير (التأكيد بس من اللوحة)
    // (v1.5.4) ما عاد في أي خطوة شفرة بعد هون — التأكيد من اللوحة
    // بيبعت رسالة الإتمام مع شفرة الكتاب مباشرة.
    if (session.state === 'awaiting_confirm') {
      return S.purchaseWaitingConfirm;
    }
  }

  // ── (v1.5.0) طلب كتاب مش موجود: آلة الحالات ──
  const BOOKREQ_STATES = ['awaiting_bookreq_title', 'awaiting_bookreq_name', 'awaiting_bookreq_deposit'];
  if (session.state && BOOKREQ_STATES.includes(session.state)) {
    if (/(بدي اشتري|بدي احجز كتاب|احجز كتاب|حجز كتاب|شراء|buy a book|i want to buy|want to buy|book a book)/.test(text)) {
      // طلب شراء جديد — طلب الكتاب بيتلغى والشراء بيبدأ من الأول (مشغّل الشراء تحت)
      session.state = 'idle';
      session.bookreq = null;
    } else if (/^(الغاء|بطلت|الغي|كنسل|cancel)/.test(text)) {
      session.state = 'idle';
      session.bookreq = null;
      return S.bookreqCancelled;
    } else if (isOwnerRequest(text) && !(
      // (v1.3.1) الاسم «أحمد» نفسه ممكن يكون اسم الزبون لما بنسأل عن اسمه —
      // بهالحالة بس العبارات الصريحة بتتحسب تحويل لصاحب المتجر.
      session.state === 'awaiting_bookreq_name' &&
      !OWNER_EXPLICIT_RE.test(text) && !OWNER_VERB_AHMAD_RE.test(text)
    )) {
      session.state = 'idle';
      session.bookreq = null;
      return S.handover;
    } else if (session.state === 'awaiting_bookreq_title') {
      const title = String(rawText || '').trim().replace(/^(كتاب|الكتاب|book)\s+/i, '').slice(0, 120);
      if (title.length < 2) return S.bookreqAskTitle;
      session.bookreq = { title };
      session.state = 'awaiting_bookreq_name';
      return S.bookreqAskName;
    } else if (session.state === 'awaiting_bookreq_name') {
      const name = String(rawText || '').trim().slice(0, 60);
      if (name.length < 2) return S.bookreqAskName;
      // (v1.5.4) بلا أي سؤال شفرة: الطلب بينحفظ هلأ مباشرة مع شفرة
      // طلب مولّدة من السيرفر (عمود site_code الموجود — 9 أحرف).
      const orderCode = generateOrderCode();
      const req = { ...(session.bookreq || {}), name, siteCode: orderCode };
      session.state = 'awaiting_bookreq_deposit';
      if (isRealSender) {
        const id = await saveBookRequest(maskJid(sender), req.name, orderCode, req.title || '');
        req.id = id || null;
      }
      session.bookreq = req;
      // رسالة تانية بعد «تم استلام طلبك»: العربون (50%) — handleIncoming بيبعتها
      session.extraReply = S.bookreqDeposit;
      return S.bookreqSaved;
    } else if (session.state === 'awaiting_bookreq_deposit') {
      if (session._withImage) {
        session._withImage = false;
        return await handleBookRequestDeposit(sender, session, session._imageMsg);
      }
      if (/(تم التحويل|تم تحويل|حولت|تم الدفع|دفعت|done|transferred|i (have )?transferred|sent (the )?money)/.test(text)) {
        return await handleBookRequestDeposit(sender, session, null);
      }
      return S.bookreqDepositReminder;
    }
  }

  // (v1.4.0) طلب شراء وسط حجز موعد → الشراء بيبدأ، والحجز بيتلغى
  if ((session.state === 'awaiting_booking_name' || session.state === 'awaiting_booking_day') &&
      /(بدي اشتري|بدي احجز كتاب|احجز كتاب|حجز كتاب|شراء|buy a book|i want to buy|want to buy|book a book)/.test(text)) {
    session.state = 'idle';
    session.booking = null;
  }

  // ── حجز موعد: آلة الحالات أولاً (الاسم واليوم إجابات حرة) ──
  if (session.state === 'awaiting_booking_name' || session.state === 'awaiting_booking_day') {
    // (v1.3.1) طلب صاحب المتجر وسط الحجز — إلغاء الطلب وتحويل صادق.
    // بس العبارات الصريحة: الاسم «أحمد» نفسه ممكن يكون اسم الزبون لما
    // بينسأل عن اسمه، فما بيتحسب تحويل هون.
    if (OWNER_EXPLICIT_RE.test(text) || OWNER_VERB_AHMAD_RE.test(text)) {
      session.state = 'idle';
      session.booking = null;
      return S.handover;
    }
    if (/^(الغاء|بطلت|الغي|كنسل|cancel)/.test(text)) {
      session.state = 'idle';
      session.booking = null;
      return S.bookingCancelled;
    }
    if (session.state === 'awaiting_booking_name') {
      const name = String(rawText || '').trim().slice(0, 60);
      if (name.length < 2) return S.bookingAskName;
      session.booking = { name };
      session.state = 'awaiting_booking_day';
      return S.bookingAskDay.replaceAll('{name}', name);
    }
    const day = String(rawText || '').trim().slice(0, 60);
    const name = (session.booking && session.booking.name) || '';
    if (day.length < 2) return S.bookingAskDay.replaceAll('{name}', name);
    session.state = 'idle';
    session.booking = null;
    // الحفظ بس لمرسل واتساب حقيقي؛ محادثة الاختبار بتجرب التدفق بدون حفظ
    const saved = isRealSender ? await saveAppointment(maskJid(sender), name, day) : true;
    if (!saved) {
      return lang === 'en'
        ? 'Sorry — something went wrong while recording your request. Please try again, or write your message here.'
        : 'عذراً — صار خلل بتسجيل الطلب. جرّب تاني، أو اكتب رسالتك هون.';
    }
    return withEscalation(S.bookingSaved.replaceAll('{name}', name).replaceAll('{day}', day), lang);
  }

  // (v1.4.0) شراء موجَّه — «بدي اشتري» / «بدي احجز كتاب» / «حجز كتاب» / «شراء»
  // قبل فروع الحجز: «احجز كتاب» فيها «حجز» وكانت بتتحسب طلب موعد.
  if (/(بدي اشتري|بدي احجز كتاب|احجز كتاب|حجز كتاب|شراء|buy a book|i want to buy|want to buy|book a book)/.test(text)) {
    session.state = 'awaiting_purchase_confirm';
    session.purchase = null;
    session.lastTopicBooks = null;
    return purchaseAskReply(S, lang);
  }

  // (v1.4.0) صيانة — مشكلة بالموقع / الكتاب ما وصل — قبل «التنزيل معلّق»
  // («الموقع مش شغال» فيها «مش شغال» وكانت بتروح لمسار التنزيل)
  if (/(عندي مشكله|في مشكله|مشكله في الموقع|مشكلة في الموقع|الموقع مش شغال|الموقع معطل|الكتاب ما وصلني|ما وصلني الكتاب|في عطل|عطل في الموقع|مشكله|site (is )?not working|website (is )?not working|my book (didn.t|did not) arrive|book didn.t arrive)/.test(text)) {
    // (v1.5.4) بلا أي سؤال شفرة: التذكرة بتنحفظ هلأ مباشرة من وصف
    // المشكلة (code = '' — العمود NOT NULL — والتذكرة تذكرة دعم مش
    // طلب، فما إلها شفرة كتاب).
    if (isRealSender) await saveMaintenance(maskJid(sender), '', String(rawText || '').slice(0, 200));
    session.state = 'idle';
    return S.maintSaved;
  }

  // (v1.5.0) طلب كتاب جديد — الزبون بده كتاب مش موجود أصلاً
  if (/(اطلب كتاب|اعملولي كتاب|اعملي كتاب|سويلي كتاب|كتاب مش موجود|اطلب كتاب جديد|بدي كتاب جديد|request a book|make me a book|new book request)/.test(text)) {
    session.state = 'awaiting_bookreq_title';
    session.bookreq = {};
    return S.bookreqAskTitle;
  }

  // معلومات الموعد (سعر/رسوم/أوقات) — بدون بدء الحجز وبدون أي تأكيد
  if (/(موعد|حجز|عياد|لقاء|جلسه|استشار|معاد|appointment)/.test(text) && /(سعر|رسوم|تكلفه|متاح|متى|ايمتى|الساعه|كم|price|fee|cost|available|when|what time)/.test(text)) {
    session.state = 'idle';
    return S.bookingInfo;
  }

  // بدء حجز موعد مع الدكتور
  if (/(موعد|حجز|عياد|اقابل|لقاء|جلسه|استشار|معاد|appointment|meet the doctor|book an appointment)/.test(text)) {
    session.state = 'awaiting_booking_name';
    session.booking = null;
    return S.bookingAskName;
  }

  // (v1.3.1) طلب صاحب المتجر — «جاري» + أحمد بيرد بنفسه (بدون تظاهر)
  if (isOwnerRequest(text)) {
    session.state = 'idle';
    return S.handover;
  }

  // (v1.3.1) التنزيل معلّق — قبل العناوين و«مش موجود» (هاد كان الخلل الحي:
  // «معلق الكتاب في تنزيله» انحسبت بحث عن عنوان وهمي)
  if (/(معلق|علق التنزيل|مش شغال|ما شغال|مش عم ينزل|ما عم ينزل|ما بينزل|ما نزل|التنزيل|تنزيل|download|stuck|not downloading|didn.t download)/.test(text)) {
    session.state = 'awaiting_book';
    session.lastTopicBooks = null;
    session.lastBook = null;
    return withEscalation(stuckReply(S, lang), lang);
  }

  // (v1.3.1) اختيار برقم — موضعي من قائمة المواضيع إذا كانت معروضة
  // («2» بعد قائمة إيمان = الكتاب التاني بالقائمة)، وإلا الرقم العام 1-7.
  if (/^[1-7]$/.test(text)) {
    const n = Number(text);
    let book = null;
    if (Array.isArray(session.lastTopicBooks) && session.lastTopicBooks.length && n <= session.lastTopicBooks.length) {
      book = D.books[session.lastTopicBooks[n - 1] - 1];
    } else {
      book = D.books[n - 1];
    }
    session.state = 'idle';
    session.lastBook = book.n;
    session.lastTopicBooks = null;
    return withEscalation(bookDetail(book, S), lang);
  }

  const named = D.books.find(
    (b) => text && text.length >= 4 && (text.includes(normalize(b.title)) || normalize(b.title).includes(text))
  );
  if (named) {
    session.state = 'idle';
    session.lastBook = named.n;
    session.lastTopicBooks = null;
    return withEscalation(bookDetail(named, S), lang);
  }

  // (v1.3.0) متابعة من السياق: «وكم سعره؟» / «بدي إياه» / «الأول»
  const follow = resolveFollowUp(text, rawText, session);
  if (follow) {
    session.state = 'idle';
    return withEscalation(follow, lang);
  }

  // (v1.3.0) مواضيع: «كتاب عن الإيمان» → كتب الإيمان (مش عنوان وهمي)
  const topic = matchTopic(text, rawText, lang);
  if (topic) {
    session.lastTopicBooks = topic.books;
    session.lastBook = null;
    session.state = 'awaiting_book';
    return withEscalation(topicReply(topic, S, lang), lang);
  }

  // (v1.3.1) بدي كتاب (بدون عنوان محدد) → قائمة الكتب — قبل «عنوان مش موجود»
  // عشان «بدي كتاب» ما تنفهم كبحث عن عنوان وهمي.
  if (isWantBook(text)) {
    session.state = 'awaiting_book';
    session.lastTopicBooks = null;
    return withEscalation(S.bookList + '\n\n' + (S.bookListSuffix || ''), lang);
  }

  // (v1.3.1) التسليم — آلية الاستلام بخمس خطوات (قبل الوصل — «بيوصل» فيها «وصل»)
  if (/(توصيل|توصل|شحن|بيوصل|ديليفري|استلم|استلام|تسليم|وين الكتاب|بيوصلني|كيف بستلم|delivery|shipping|receive|how do i (receive|get))/.test(text)) {
    session.state = 'idle';
    session.lastTopicBooks = null;
    return `${S.deliveryText}\n\n${optionsHint(lang)}`;
  }

  // (v1.3.0) عنوان مش موجود: حقيقة صادقة + أقرب الكتب + رابط المتجر
  // (v1.5.0) إذا في عنوان واضح («هل يوجد كتاب X») — بدل «ما بعرف»: البوت بيقول
  // «لسا لا يوجد» وبيبدأ طلب الكتاب: الاسم بعدين الشفرة بعدين العربون.
  if (/((هل يوجد|عندكم|في|بدي|اريد|عندك|do you have|is there) (كتاب|كتب|a book|any book))|كتاب /.test(text)) {
    const reqTitle = extractBookRequestTitle(text);
    if (reqTitle) {
      session.state = 'awaiting_bookreq_name';
      session.bookreq = { title: reqTitle };
      session.lastTopicBooks = null;
      session.lastBook = null;
      return withEscalation(fill(S.bookreqNotFound).replaceAll('{title}', reqTitle), lang);
    }
    session.state = 'idle';
    return `${notFoundReply(S, lang)}\n\n${optionsHint(lang)}`;
  }

  if (/(وصل|اثبات|دفعت|حولت|حوّلت|تم الدفع|تم التحويل|تم تحويل|صوره|صورة|receipt|payment proof|i paid|paid)/.test(text)) {
    session.state = 'awaiting_receipt';
    return withEscalation(S.receiptAck, lang);
  }

  if (/(كوبون|خصم|كود خصم|تخفيض|coupon|discount)/.test(text)) {
    session.state = 'idle';
    return withEscalation(S.couponText, lang);
  }

  if (/(كتب|قائمه|اسعار|الاسعار|كم سعر|بكم|سعر|كتاب|books|book list|prices|\bbook\b|price|how much)/.test(text)) {
    session.state = 'awaiting_book';
    session.lastTopicBooks = null;
    return withEscalation(S.bookList + '\n\n' + (S.bookListSuffix || ''), lang);
  }

  if (/(اشتري|شراء|اطلب|طلب|ادفع|الدفع|كيف ادفع|طريقه الدفع|حساب|محفظه|how to buy|how do i buy|\bbuy\b|\border\b)/.test(text)) {
    session.state = 'idle';
    return withEscalation(S.buySteps, lang);
  }

  if (/(رابط|الموقع|المتجر|لينك|link|store link|website)/.test(text)) {
    return withEscalation(S.storeLinkText, lang);
  }

  if (/(مسابقه|مسابقة|اربح|100 دولار|جائزه|هديه|contest|win 100|100 dollars)/.test(text)) {
    return withEscalation(S.contestText, lang);
  }

  if (/(ساعات|دوام|متى|اوقات|بترد|بتفتح|بتسكر|hours|open)/.test(text)) {
    return withEscalation(S.hoursText, lang);
  }

  // (v1.5.7) تحية احترافية قصيرة — «تفضّل، ماذا تريد؟» — بدون سرد الكتب
  // أو الأسعار (أمر أحمد 2026-12-03). القائمة والأسعار بيظهروا بس لما
  // الزبون يطلب «الكتب» أو يبدأ الشراء.
  if (/(سلام|مرحبا|هلا|اهلا|صباح|مساء|هاي|كيفك|كيف حالك|كيف الحال|اخبارك|شو اخبارك|hello|hi\b|hey\b|salam\b|good morning|good evening)/.test(text) || text === '') {
    session.state = 'idle';
    session.lastTopicBooks = null;
    session.greeted = true;
    return withEscalation(S.greeting, lang);
  }

  return (await askAI(rawText, session)) || S.fallbackText;
}

// رد مهذب على الرسائل غير النصية (صور، صوتيات، ملصقات...)
function buildNonTextReply(type) {
  if (type === 'image') return D.replies.non_text.image;
  return D.replies.non_text.other;
}

// ══════════════════════════════════════════════════════════════════════
// خدمة كود الدخول — منقولة كما هي من whatsapp-code-service/server.js
// (الفرق الوحيد: الإرسال هون عبر Baileys بدل Cloud API — ما في قالب)
// ══════════════════════════════════════════════════════════════════════

function normalizePhone(raw) {
  let s = String(raw || '').replace(/[\s\-().]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (s.startsWith('+970')) s = s.slice(4);
  else if (s.startsWith('970')) s = s.slice(3);
  if (/^5\d{8}$/.test(s)) s = '0' + s;
  if (!/^05\d{8}$/.test(s)) return null;
  return '+970' + s.slice(1);
}

// +9705xxxxxxxx → 9705xxxxxxxx@s.whatsapp.net
function normalizePhoneToJid(raw) {
  const phone = normalizePhone(raw);
  if (!phone) return null;
  return phone.slice(1) + '@s.whatsapp.net';
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function sixDigitCode() {
  return String(crypto.randomInt(100000, 1000000));
}

async function supabaseRpc(fnName, body) {
  if (!SUPABASE_URL || !SUPABASE_KEY) {
    throw Object.assign(new Error('خدمة الأكواد غير مضبوطة بعد — بلّغ صاحب المتجر.'), { status: 503, code: 'service_not_configured' });
  }
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fnName}`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      },
      body: JSON.stringify(body),
    });
  } catch {
    throw Object.assign(new Error('تعذّر الاتصال بقاعدة البيانات — تحقّق من الإنترنت وحاول مجدداً.'), { status: 502, code: 'db_unreachable' });
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    console.error(`[supabase] rpc ${fnName} failed:`, res.status, data);
    throw Object.assign(new Error('تعذّر حفظ الكود — أعد المحاولة.'), { status: 502, code: 'db_error' });
  }
  return typeof data === 'string' ? data : data;
}

function sendError(res, err) {
  const status = (err && err.status) || 500;
  const code = (err && err.code) || 'internal_error';
  const message = (err && err.message) || 'حدث خطأ غير متوقع — أعد المحاولة.';
  return res.status(status).json({ ok: false, reason: code, error: message });
}

// ══════════════════════════════════════════════════════════════════════
// لوحة التحكم (v1.2.0) — تسجيل المحادثات + إعدادات البوت (Supabase)
// ══════════════════════════════════════════════════════════════════════

// ترويسات PostgREST بالمفتاح الفعّال (مفتاح الخدمة أولاً — نفس نمط supabaseRpc)
function sbHeaders(extra) {
  return {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    ...(extra || {}),
  };
}
function sbConfigured() {
  return Boolean(SUPABASE_URL && SUPABASE_KEY);
}

// آخر 4 أرقام من رقم الزبون بس — الرقم الكامل ما بينحفظ ولا بينرجع أبداً.
function maskJid(jid) {
  const digits = String(jid || '').split('@')[0].replace(/\D/g, '');
  return digits.slice(-4) || '????';
}

// تسجيل رسالة بجدول bot_messages — نار وانسى: ما بيوقف الرد أبداً،
// وأي فشل بصير بصمت (الكونسول بس). بيرجع Promise عشان الاختبارات تقدر تستناه.
function logBotMessage(senderMask, direction, type, text) {
  if (!sbConfigured()) return Promise.resolve(false);
  return fetch(`${SUPABASE_URL}/rest/v1/bot_messages`, {
    method: 'POST',
    headers: sbHeaders({ Prefer: 'return=minimal' }),
    body: JSON.stringify([{
      sender_mask: String(senderMask || '????').slice(-4),
      direction, type,
      text: String(text || '').slice(0, 2000),
    }]),
  }).then((res) => res.ok).catch((err) => {
    console.error('[panel] log failed:', err && err.message);
    return false;
  });
}

// قراءة إعدادات البوت من bot_settings (صف id=1): paused + replies.
// عند الإقلاع وكل 60 ثانية و POST /reload. أي فشل بيخلّي القيم الحالية.
async function loadSettings() {
  if (!sbConfigured()) return { ok: false, reason: 'service_not_configured' };
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/rest/v1/bot_settings?id=eq.1&select=paused,replies`, { headers: sbHeaders() });
  } catch {
    return { ok: false, reason: 'db_unreachable' };
  }
  if (!res.ok) return { ok: false, reason: 'db_error' };
  let rows = null;
  try { rows = await res.json(); } catch { rows = null; }
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return { ok: true, empty: true };
  paused = !!row.paused;
  if (row.replies && typeof row.replies === 'object') {
    try {
      applyReplies(row.replies);
    } catch (err) {
      console.error('[settings] stored replies invalid, keeping current:', err && err.message);
    }
  }
  return { ok: true };
}

// حفظ إعدادات (upsert على صف id=1). بيرجع true إذا انحفظ، false إذا فشل.
async function saveSettings(patch) {
  if (!sbConfigured()) return false;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/bot_settings?on_conflict=id`, {
      method: 'POST',
      headers: sbHeaders({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
      body: JSON.stringify([{ id: 1, ...patch, updated_at: new Date().toISOString() }]),
    });
    if (!res.ok) {
      console.error('[settings] save failed:', res.status);
      return false;
    }
    return true;
  } catch (err) {
    console.error('[settings] save failed:', err && err.message);
    return false;
  }
}

// قراءة آخر رسايل bot_messages (الأحدث أولاً) — للوحة التحكم.
async function fetchBotMessages(limit = 200) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/bot_messages?select=sender_mask,direction,type,text,created_at&order=created_at.desc&limit=${limit}`,
    { headers: sbHeaders() }
  );
  if (!res.ok) throw Object.assign(new Error('تعذّر قراءة المحادثات من قاعدة البيانات.'), { status: 502, code: 'db_error' });
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

// عدد رسايل اليوم (من بداية اليوم UTC) — من ترويسة Content-Range.
async function countMessagesToday() {
  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0);
  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/bot_messages?select=id&created_at=gte.${dayStart.toISOString()}&limit=1`,
      { headers: sbHeaders({ Prefer: 'count=exact' }) }
    );
    if (!res.ok) return null;
    const range = res.headers && res.headers.get ? res.headers.get('content-range') : null;
    if (!range) return null;
    const total = Number(String(range).split('/')[1]);
    return Number.isFinite(total) ? total : null;
  } catch {
    return null;
  }
}

// (v1.3.0) طلبات المواعيد — جدول bot_appointments (آخر 4 أرقام بس،
// الرقم الكامل ما بينحفظ أبداً). الحالة: 'new' أو 'contacted'.
async function saveAppointment(senderMask, name, day) {
  if (!sbConfigured()) return false;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/bot_appointments`, {
      method: 'POST',
      headers: sbHeaders({ Prefer: 'return=minimal' }),
      body: JSON.stringify([{
        sender_mask: String(senderMask || '????').slice(-4),
        name: String(name || '').slice(0, 60),
        day: String(day || '').slice(0, 60),
        status: 'new',
      }]),
    });
    if (!res.ok) {
      console.error('[panel] appointment save failed:', res.status);
      return false;
    }
    return true;
  } catch (err) {
    console.error('[panel] appointment save failed:', err && err.message);
    return false;
  }
}

async function fetchAppointments(limit = 100) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/bot_appointments?select=id,sender_mask,name,day,status,created_at&order=created_at.desc&limit=${limit}`,
    { headers: sbHeaders() }
  );
  if (!res.ok) throw Object.assign(new Error('تعذّر قراءة طلبات المواعيد من قاعدة البيانات.'), { status: 502, code: 'db_error' });
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

async function markAppointmentContacted(id) {
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/bot_appointments?id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: sbHeaders({ Prefer: 'return=representation' }),
      body: JSON.stringify({ status: 'contacted' }),
    });
    if (!res.ok) return false;
    const rows = await res.json().catch(() => []);
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

// عدد طلبات المواعيد الجديدة — للوحة التحكم.
async function countAppointmentsNew() {
  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/bot_appointments?select=id&status=eq.new&limit=1`,
      { headers: sbHeaders({ Prefer: 'count=exact' }) }
    );
    if (!res.ok) return null;
    const range = res.headers && res.headers.get ? res.headers.get('content-range') : null;
    if (!range) return null;
    const total = Number(String(range).split('/')[1]);
    return Number.isFinite(total) ? total : null;
  } catch {
    return null;
  }
}

// (v1.4.0) الطلبات — جدول bot_purchases (آخر 4 أرقام بس،
// الرقم الكامل ما بينحفظ أبداً). الحالات: awaiting_transfer /
// awaiting_receipt / awaiting_confirm / awaiting_code / done / cancelled.
// site_code = شفرة الكتاب (ZR-XXXXXX) — بتتولد لما يوصل الوصل،
// وبتنبعت للزبون برسالة الإتمام بعد تأكيد أحمد من اللوحة.
async function savePurchase(senderMask, bookN, bookTitle, method, bankNeeded) {
  if (!sbConfigured()) return null;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/bot_purchases`, {
      method: 'POST',
      headers: sbHeaders({ Prefer: 'return=representation' }),
      body: JSON.stringify([{
        sender_mask: String(senderMask || '????').slice(-4),
        book_n: Number(bookN) || 0,
        book_title: String(bookTitle || '').slice(0, 120),
        method: String(method || '').slice(0, 20),
        status: 'awaiting_transfer',
        bank_needed: !!bankNeeded,
      }]),
    });
    if (!res.ok) {
      console.error('[panel] purchase save failed:', res.status);
      return null;
    }
    const rows = await res.json().catch(() => []);
    return Array.isArray(rows) && rows[0] ? rows[0].id : null;
  } catch (err) {
    console.error('[panel] purchase save failed:', err && err.message);
    return null;
  }
}

async function updatePurchase(id, patch) {
  if (!sbConfigured() || id == null) return false;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/bot_purchases?id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: sbHeaders({ Prefer: 'return=minimal' }),
      body: JSON.stringify(patch),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function fetchPurchases(limit = 100) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/bot_purchases?select=id,sender_mask,book_n,book_title,method,status,site_code,bank_needed,created_at&order=created_at.desc&limit=${limit}`,
    { headers: sbHeaders() }
  );
  if (!res.ok) throw Object.assign(new Error('تعذّر قراءة الطلبات من قاعدة البيانات.'), { status: 502, code: 'db_error' });
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

async function fetchPurchaseById(id) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/bot_purchases?select=id,sender_mask,book_n,book_title,method,status,site_code,bank_needed,created_at&id=eq.${encodeURIComponent(id)}`,
    { headers: sbHeaders() }
  );
  if (!res.ok) return null;
  const rows = await res.json().catch(() => []);
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

// (v1.5.5) طلبات شراء إلها شفرة كتاب معينة — لفحص الشفرة من اللوحة.
async function fetchPurchasesByCode(code) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/bot_purchases?select=id,sender_mask,book_n,book_title,method,status,site_code,bank_needed,created_at&site_code=eq.${encodeURIComponent(code)}&order=created_at.desc&limit=1`,
    { headers: sbHeaders() }
  );
  if (!res.ok) throw Object.assign(new Error('تعذّر قراءة الطلبات من قاعدة البيانات.'), { status: 502, code: 'db_error' });
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

// (affiliates) نقرات روابط المسوّقين — جدول affiliate_clicks.
// refCode اختياري (تصفية مسوّق واحد)، limit افتراضي 100 وأقصى 500.
async function fetchReferrals(refCode, limit = 100) {
  const lim = Math.max(1, Math.min(500, Number(limit) || 100));
  let url = `${SUPABASE_URL}/rest/v1/affiliate_clicks?select=id,ref_code,book_id,created_at&order=created_at.desc&limit=${lim}`;
  if (refCode) url += `&ref_code=eq.${encodeURIComponent(refCode)}`;
  const res = await fetch(url, { headers: sbHeaders() });
  if (!res.ok) throw Object.assign(new Error('تعذّر قراءة نقرات الإحالة من قاعدة البيانات.'), { status: 502, code: 'db_error' });
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

// عدد الطلبات بانتظار تأكيد الدفع — للوحة التحكم.
async function countPurchasesAwaitingConfirm() {
  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/bot_purchases?select=id&status=eq.awaiting_confirm&limit=1`,
      { headers: sbHeaders({ Prefer: 'count=exact' }) }
    );
    if (!res.ok) return null;
    const range = res.headers && res.headers.get ? res.headers.get('content-range') : null;
    if (!range) return null;
    const total = Number(String(range).split('/')[1]);
    return Number.isFinite(total) ? total : null;
  } catch {
    return null;
  }
}

// (v1.4.0) الصيانة — جدول bot_maintenance (آخر 4 أرقام بس).
// code = '' دايماً من v1.5.4 (الزبون ما بينسأل عن شفرة — التذكرة
// تذكرة دعم مش طلب، فما إلها شفرة كتاب)؛ problem = وصف المشكلة
// بكلام الزبون، status 'new' (بانتظار الفحص) أو 'fixed' (تم الإصلاح من سند).
async function saveMaintenance(senderMask, code, problem) {
  if (!sbConfigured()) return null;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/bot_maintenance`, {
      method: 'POST',
      headers: sbHeaders({ Prefer: 'return=representation' }),
      body: JSON.stringify([{
        sender_mask: String(senderMask || '????').slice(-4),
        code: String(code || '').slice(0, 10),
        problem: String(problem || '').slice(0, 200),
        status: 'new',
      }]),
    });
    if (!res.ok) {
      console.error('[panel] maintenance save failed:', res.status);
      return null;
    }
    const rows = await res.json().catch(() => []);
    return Array.isArray(rows) && rows[0] ? rows[0].id : null;
  } catch (err) {
    console.error('[panel] maintenance save failed:', err && err.message);
    return null;
  }
}

async function fetchMaintenance(limit = 100) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/bot_maintenance?select=id,sender_mask,code,problem,status,created_at&order=created_at.desc&limit=${limit}`,
    { headers: sbHeaders() }
  );
  if (!res.ok) throw Object.assign(new Error('تعذّر قراءة تذاكر الصيانة من قاعدة البيانات.'), { status: 502, code: 'db_error' });
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

async function fetchMaintenanceById(id) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/bot_maintenance?select=id,sender_mask,code,problem,status,created_at&id=eq.${encodeURIComponent(id)}`,
    { headers: sbHeaders() }
  );
  if (!res.ok) return null;
  const rows = await res.json().catch(() => []);
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

async function markMaintenanceFixed(id) {
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/bot_maintenance?id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: sbHeaders({ Prefer: 'return=representation' }),
      body: JSON.stringify({ status: 'fixed' }),
    });
    if (!res.ok) return false;
    const rows = await res.json().catch(() => []);
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

// عدد تذاكر الصيانة الجديدة — للوحة التحكم.
async function countMaintenanceNew() {
  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/bot_maintenance?select=id&status=eq.new&limit=1`,
      { headers: sbHeaders({ Prefer: 'count=exact' }) }
    );
    if (!res.ok) return null;
    const range = res.headers && res.headers.get ? res.headers.get('content-range') : null;
    if (!range) return null;
    const total = Number(String(range).split('/')[1]);
    return Number.isFinite(total) ? total : null;
  } catch {
    return null;
  }
}

// ══════════════════════════════════════════════════════════════════════
// (v1.5.0) طلبات الكتب — جدول bot_book_requests (آخر 4 أرقام بس).
// ══════════════════════════════════════════════════════════════════════
async function saveBookRequest(senderMask, name, siteCode, bookTitle) {
  if (!sbConfigured()) return null;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/bot_book_requests`, {
      method: 'POST',
      headers: sbHeaders({ Prefer: 'return=representation' }),
      body: JSON.stringify([{
        sender_mask: String(senderMask || '????').slice(-4),
        name: String(name || '').slice(0, 60),
        site_code: String(siteCode || '').slice(0, 10),
        book_title: String(bookTitle || '').slice(0, 120),
        status: 'pending',
      }]),
    });
    if (!res.ok) {
      console.error('[panel] book request save failed:', res.status);
      return null;
    }
    const rows = await res.json().catch(() => []);
    return Array.isArray(rows) && rows[0] ? rows[0].id : null;
  } catch (err) {
    console.error('[panel] book request save failed:', err && err.message);
    return null;
  }
}

async function updateBookRequest(id, patch) {
  if (!sbConfigured()) return false;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/bot_book_requests?id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: sbHeaders({ Prefer: 'return=representation' }),
      body: JSON.stringify(patch || {}),
    });
    if (!res.ok) return false;
    const rows = await res.json().catch(() => []);
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}

async function fetchBookRequests(limit = 100) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/bot_book_requests?select=id,sender_mask,name,site_code,book_title,status,created_at&order=created_at.desc&limit=${limit}`,
    { headers: sbHeaders() }
  );
  if (!res.ok) throw Object.assign(new Error('تعذّر قراءة طلبات الكتب من قاعدة البيانات.'), { status: 502, code: 'db_error' });
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

async function fetchBookRequestById(id) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/bot_book_requests?select=id,sender_mask,name,site_code,book_title,status,created_at&id=eq.${encodeURIComponent(id)}`,
    { headers: sbHeaders() }
  );
  if (!res.ok) return null;
  const rows = await res.json().catch(() => []);
  return Array.isArray(rows) && rows[0] ? rows[0] : null;
}

// (v1.5.5) طلبات كتب إلها شفرة كتاب معينة — لفحص الشفرة من اللوحة.
async function fetchBookRequestsByCode(code) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/bot_book_requests?select=id,sender_mask,name,site_code,book_title,status,created_at&site_code=eq.${encodeURIComponent(code)}&order=created_at.desc&limit=1`,
    { headers: sbHeaders() }
  );
  if (!res.ok) throw Object.assign(new Error('تعذّر قراءة طلبات الكتب من قاعدة البيانات.'), { status: 502, code: 'db_error' });
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

// عدد طلبات الكتب الجديدة (بانتظار العربون) — للوحة التحكم.
async function countBookRequestsNew() {
  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/bot_book_requests?select=id&status=eq.pending&limit=1`,
      { headers: sbHeaders({ Prefer: 'count=exact' }) }
    );
    if (!res.ok) return null;
    const range = res.headers && res.headers.get ? res.headers.get('content-range') : null;
    if (!range) return null;
    const total = Number(String(range).split('/')[1]);
    return Number.isFinite(total) ? total : null;
  } catch {
    return null;
  }
}

// (v1.5.0) استلام العربون لطلب كتاب: صورة وصل (بتتحلل) أو كلام «حوّلت».
// ما بيدّعي أبداً إن الدفع اتأكّد — أحمد بيأكّده من اللوحة.
async function handleBookRequestDeposit(jid, session, msg) {
  const S = stringsFor(session.lang || 'ar');
  const req = session.bookreq || {};
  session.state = 'idle';
  session._withImage = false;
  let analysis = null;
  if (msg) {
    analysis = await analyzeReceiptImageMsg(msg);
    session._imageMsg = null;
  }
  if (String(jid || '').includes('@s.whatsapp.net') && req.id) {
    await updateBookRequest(req.id, { status: 'deposit' });
  }
  session.bookreq = null;
  let reply = S.bookreqDepositReceived;
  if (analysis) reply += '\n\n📸 اللي شفته بالصورة:\n' + analysis;
  return reply;
}

// ══════════════════════════════════════════════════════════════════════
// النقل — Baileys (WhatsApp Web) + QR
// ══════════════════════════════════════════════════════════════════════

let sock = null;
let waSenderOverride = null; // للاختبارات فقط: دالة بديلة للإرسال
let connectionState = 'starting'; // starting | waiting-qr | connecting | open | closed | logged-out
let lastQrAt = null;
let reconnectDelayMs = 5000;
let stopping = false;

// كود الربط برقم الهاتف (8 أحرف) — بديل عن مسح QR؛ بينحفظ بالذاكرة بس
const PAIR_PHONE = '970595094659'; // رقم المتجر بصيغة دولية بدون +
let lastPairingCode = null;
let lastPairingCodeAt = null;
let pairingCodeRequester = null; // للاختبارات فقط: دالة بديلة لطلب الكود
function setPairingCodeRequester(fn) {
  pairingCodeRequester = fn;
}

function setWhatsAppSender(fn) {
  waSenderOverride = fn;
}
function getConnectionState() {
  // الشكل العام الآمن: كود الربط (pairingCode) سرّ لتسليم الجلسة — ما
  // بيظهر أبداً بأي رد عام. /health و /status مفتوحان بدون رمز، ولو
  // ضل الكود هون كان أي حدا بيقدر يقراه من /status ويربط الجلسة
  // لتلفونه (نفس ثغرة /pair). الكود بيتاخد بس من /pair المقفول
  // (بيرجعه صراحة) ومن صفحة /qr المقفولة (بتقرا lastPairingCode مباشرة).
  return {
    state: connectionState,
    connected: connectionState === 'open',
    hasQr: fs.existsSync(QR_FILE) && connectionState !== 'open',
    qrAt: lastQrAt,
    mode: MOCK ? 'mock' : 'live',
    uptimeSec: Math.floor(process.uptime()),
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// إرسال رسالة نصية عادية (ردود البوت على الزباين)
async function sendWhatsApp(jid, body) {
  let res;
  if (waSenderOverride) res = await waSenderOverride(jid, body);
  else if (MOCK) {
    console.log(`[MOCK] WhatsApp to ${jid}: ${body.slice(0, 120)}`);
    res = { mock: true };
  } else {
    if (!sock || connectionState !== 'open') {
      throw Object.assign(new Error('واتساب مش متصل حالياً — أعد المحاولة بعد قليل.'), { status: 503, code: 'whatsapp_not_connected' });
    }
    res = await sock.sendMessage(jid, { text: body });
  }
  // (v1.5.0) تتبّع رسائل البوت نفسه — Baileys بيرجّعها كـ fromMe، ولازم
  // نفرّقها عن رسائل أحمد من تلفونه في handleIncoming.
  trackOwnSentId(res && res.key && res.key.id);
  return res;
}

// ── (v1.5.7) رد بشري: تأخير + «يكتب…» + قراءة متأخرة ──────────────────
// البوت ما بيرد فوراً: عند وصول رسالة زبون بيظهر «يكتب…» (composing)
// وبيرد بعد تأخير بيشبه الإنسان (4–8 ثوانٍ حسب طول الرد)، وما بيتجاوز
// 10 ثوانٍ من وصول الرسالة إلى إرسال الرد. إشعار القراءة (العلامة
// الزرقاء) ما بينبعت لحظة الوصول — بينبعت قبل الرد مباشرة.
// Baileys ما بيبعت قراءة تلقائياً (ما في أي استدعاء لـ readMessages
// بالكود القديم — الرسايل كانت بتضل بلا علامة زرقاء)، فالسلوك الجديد
// (قراءة قبل الرد مباشرة) مقصود ومضبوط هون.
// ⚠️ سقف الـ 10 ثوانٍ: التأخير نفسه ما بيتجاوز 8 ثوانٍ، بس إذا عقل
// الذكاء المجاني تأخر أكتر من ~8 ثوانٍ، الرد بيطلع أول ما يجهز —
// «يكتب…» بتضل ظاهرة طول هاد الوقت، فالإحساس بضل بشري.
const HUMAN_REPLY_MIN_MS = 4000;
const HUMAN_REPLY_MAX_MS = 8000;
let humanDelayOverride = null; // للاختبارات فقط — {min, max} أو null للافتراضي
function setHumanDelayMs(min, max) {
  humanDelayOverride = (min == null) ? null : { min: Number(min) || 0, max: Number(max) || 0 };
}
function getHumanDelayMs() {
  return humanDelayOverride || { min: HUMAN_REPLY_MIN_MS, max: HUMAN_REPLY_MAX_MS };
}
function humanDelayMs(reply) {
  const o = getHumanDelayMs();
  const byLen = 3500 + Math.min(String(reply || '').length, 400) * 12;
  return Math.max(o.min, Math.min(o.max, byLen));
}
let presenceSenderOverride = null; // للاختبارات: (jid, presence) => {}
function setPresenceSender(fn) { presenceSenderOverride = fn; }
let readSenderOverride = null; // للاختبارات: (jid, key) => {}
function setReadSender(fn) { readSenderOverride = fn; }
async function sendPresence(jid, presence) {
  try {
    if (presenceSenderOverride) { await presenceSenderOverride(jid, presence); return; }
    if (MOCK || !sock || connectionState !== 'open') return;
    await sock.sendPresenceUpdate(presence, jid);
  } catch (err) {
    console.error('[presence] failed:', err && err.message);
  }
}
async function markRead(jid, key) {
  try {
    if (readSenderOverride) { await readSenderOverride(jid, key); return; }
    if (MOCK || !sock || connectionState !== 'open' || !key) return;
    await sock.readMessages([key]);
  } catch (err) {
    console.error('[read] failed:', err && err.message);
  }
}
// جلسة رد بشري واحدة: بتبلّش «يكتب…» من لحظة الاستلام، وsend() بيستنى
// باقي التأخير، وبعدين بيبعت القراءة، وبيوقف «يكتب…»، وبيبعت الرد.
// cancel() بيوقف «يكتب…» بدون إرسال (رد مبكر/خطأ).
function startHumanReply(jid, msgKey) {
  const startedAt = Date.now();
  let stopped = false;
  let refreshTimer = null;
  const stopTyping = async () => {
    if (stopped) return;
    stopped = true;
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
    await sendPresence(jid, 'paused');
  };
  void sendPresence(jid, 'composing');
  refreshTimer = setInterval(() => { void sendPresence(jid, 'composing'); }, 4000);
  if (refreshTimer && typeof refreshTimer.unref === 'function') refreshTimer.unref();
  return {
    startedAt,
    cancel: stopTyping,
    async send(body) {
      const delay = humanDelayMs(body);
      const remain = delay - (Date.now() - startedAt);
      if (remain > 0) await sleep(remain);
      await markRead(jid, msgKey);
      await stopTyping();
      return sendWhatsApp(jid, body);
    },
  };
}

// ── (v1.5.0) الاستلام التلقائي بعد دقيقة ونصف (90 ثانية) من صمت أحمد ────────────────────
// (v1.5.7) المهلة كانت 5 دقائق — صارت 90 ثانية بأمر أحمد (2026-12-03).
// لما البوت يحوّل لصاحب المتجر («جاري») بيسكت وبيبدأ عدّاد 90 ثانية.
// رسالة من أحمد (fromMe) بتلغي العد وبيبدأ عد جديد. إذا العد خلص والزبون لسا
// بستنى رد، البوت بيرجع يرد تلقائياً وبيرجع للردود العادية.
// ⚠️ المؤقتات بالذاكرة بس — إعادة تشغيل السيرفر / إعادة النشر بتمسحها.
let TAKEOVER_DELAY_MS = 90 * 1000; // (v1.5.7) دقيقة ونصف — أمر أحمد 2026-12-03
function setTakeoverDelayMs(ms) {
  TAKEOVER_DELAY_MS = ms;
}
function getTakeoverDelayMs() {
  return TAKEOVER_DELAY_MS;
}
const ownSentIds = new Set();
function trackOwnSentId(id) {
  if (!id) return;
  ownSentIds.add(String(id));
  if (ownSentIds.size > 1000) {
    const first = ownSentIds.values().next().value;
    ownSentIds.delete(first);
  }
}
function isOwnSentId(id) {
  if (!id) return false;
  const s = String(id);
  return ownSentIds.has(s) || s.startsWith('BAE5'); // BAE5 = ID رسالة صادرة من Baileys
}
function armHandoverTimer(jid, session) {
  cancelHandoverTimer(session);
  session.ownerActive = true;
  session.handoverAt = new Date().toISOString();
  session.handoverTimer = setTimeout(() => { void fireTakeover(jid); }, TAKEOVER_DELAY_MS);
  if (session.handoverTimer && typeof session.handoverTimer.unref === 'function') session.handoverTimer.unref();
}
function cancelHandoverTimer(session) {
  if (session && session.handoverTimer) {
    clearTimeout(session.handoverTimer);
    session.handoverTimer = null;
  }
}
async function fireTakeover(jid) {
  const session = sessions.get(jid);
  if (!session) return;
  session.handoverTimer = null;
  session.handoverAt = null;
  // أحمد رد على آخر رسالة — بس نرجع للردود العادية بصمت، بدون متابعة.
  // (v1.5.0) المقارنة بأرقام تسلسلية مش بالوقت — رسالتين بنفس الميلي ثانية
  // كانوا بيخلوا المقارنة بالوقت تفشل أحياناً.
  const customerWaiting = (session.lastInboundSeq || 0) > (session.lastOutboundSeq || 0);
  session.ownerActive = false;
  session.state = 'idle';
  if (paused) return; // البوت موقوف مؤقتاً — ما بيبعت أي متابعة
  if (!customerWaiting) return;
  const S = stringsFor(session.lang || 'ar');
  try {
    await sendWhatsApp(jid, S.takeoverFollowup);
    void logBotMessage(maskJid(jid), 'out', 'text', S.takeoverFollowup);
    session.lastOutboundAt = Date.now();
  } catch (err) {
    console.error('[takeover] follow-up failed:', err && err.message);
  }
}

// إرسال كود الدخول (رسالة نصية عادية — ما في قالب بهاد المسار)
async function sendWhatsAppCode(to, code) {
  const jid = normalizePhoneToJid(to);
  if (!jid) {
    throw Object.assign(new Error('هاد الرقم مش مسجّل على واتساب — تأكّد من الرقم أو سجّل دخول بالبريد.'), { status: 400, code: 'not_on_whatsapp' });
  }
  if (waSenderOverride) return waSenderOverride(jid, CODE_TEXT(code));
  if (MOCK) {
    console.log(`[MOCK] WhatsApp code for ${to}: ${code} (mock mode — NOT sent)`);
    return { mock: true };
  }
  if (!sock || connectionState !== 'open') {
    throw Object.assign(new Error('خدمة واتساب مش متصلة حالياً — أعد المحاولة بعد قليل.'), { status: 503, code: 'whatsapp_not_connected' });
  }
  // تأكد إن الرقم على واتساب قبل الإرسال (رسالة خطأ أوضح للزبون)
  try {
    const [info] = await sock.onWhatsApp(jid);
    if (info && info.exists === false) {
      throw Object.assign(new Error('هاد الرقم مش مسجّل على واتساب — تأكّد من الرقم أو سجّل دخول بالبريد.'), { status: 400, code: 'not_on_whatsapp' });
    }
  } catch (err) {
    if (err && err.code === 'not_on_whatsapp') throw err;
    console.error('[whatsapp] onWhatsApp check failed, trying send anyway:', err && err.message);
  }
  try {
    return await sock.sendMessage(jid, { text: CODE_TEXT(code) });
  } catch (err) {
    console.error('[whatsapp] send failed:', err && err.message);
    throw Object.assign(new Error('تعذّر إرسال الكود على واتساب — أعد المحاولة.'), { status: 502, code: 'whatsapp_send_failed' });
  }
}

// كود ربط من 8 أحرف (حروف وأرقام بدون حروف ملتبسة) — للوضع الوهمي فقط
const PAIR_CODE_CHARS = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
function generatePairingCode() {
  let code = '';
  for (let i = 0; i < 8; i++) code += PAIR_CODE_CHARS[crypto.randomInt(PAIR_CODE_CHARS.length)];
  return code;
}

// عرض الكود مجموعتين (ABCD EFGH) عشان يتقري بسهولة — الكتابة بدون فراغ
function formatPairCode(code) {
  return code ? `${code.slice(0, 4)} ${code.slice(4)}` : '';
}

// طلب كود ربط 8 أحرف من واتساب لرقم المتجر (بديل عن مسح QR).
// بيرجع كود جديد كل مرة بينطلب — الكود بينتهي بسرعة (حوالي دقيقة)،
// فاللي بده يربط لازم يكتب الكود بتلفونه فور ظهوره.
async function requestPairingCode() {
  if (connectionState === 'open') {
    throw Object.assign(new Error('البوت متصل أصلاً — ما في حاجة لكود ربط.'), { status: 409, code: 'already_connected' });
  }
  let code;
  if (pairingCodeRequester) {
    code = await pairingCodeRequester();
  } else if (MOCK) {
    code = generatePairingCode();
  } else if (!sock) {
    throw Object.assign(new Error('خدمة واتساب لسا عم تجهّز — استنى كم ثانية وأعد المحاولة.'), { status: 503, code: 'whatsapp_starting' });
  } else {
    code = await sock.requestPairingCode(PAIR_PHONE);
  }
  if (!code || String(code).length !== 8) {
    throw Object.assign(new Error('تعذّر إنشاء كود الربط — أعد المحاولة.'), { status: 502, code: 'pairing_failed' });
  }
  lastPairingCode = String(code);
  lastPairingCodeAt = new Date().toISOString();
  // الكود نفسه ما بينطبع بالكونسول أبداً — بيتقري بس من /pair
  console.log('[wa] pairing code ready — open /pair to read it.');
  return { pairingCode: lastPairingCode, pairingCodeAt: lastPairingCodeAt };
}

async function clearAuthDir() {
  try {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  } catch { /* ignore */ }
}

async function writeQrPng(qrString) {
  try {
    const buf = await QRCode.toBuffer(qrString, { type: 'png', width: 512, margin: 1 });
    fs.writeFileSync(QR_FILE, buf);
    lastQrAt = new Date().toISOString();
    console.log(`[wa] QR ready — open /qr or send ${QR_FILE} to the owner to scan.`);
  } catch (err) {
    console.error('[wa] failed to write QR png:', err && err.message);
  }
}

// ── نسخة عميل واتساب ويب (v1.5.1 — إصلاح انقطاع 405) ──────────────────────
// 2026-12-01: السوكيت كان بينقطع على طول بـ «connection closed (status 405)»
// وبيرجع يعيد الاتصال للأبد — حتى بعد إعادة التشغيل. السبب: نسخة عميل واتساب
// ويب اللي بتمرر لـ makeWASocket كانت قديمة، وواتساب بطل يقبلها.
// الدليل: النسخة المضمّنة بـ Baileys ‏7.0.0-rc14 هي [2, 3000, 1043857760]
// (من تموز 2026)، بينما النسخة الحية اللي بيخدمها web.whatsapp.com/sw.js
// هي [2, 3000, 1056643362] (مقيسة حي 2026-12-01). والكود القديم كان بيجيب
// النسخة من fetchLatestBaileysVersion بس — وهاد بيرجع نسخة مستودع Baileys
// (نفس القديمة)، وفوق هيك الدالة ما بترمي خطأ أبداً (بترجع
// { version: bundled, isLatest: false, error }) فالـ try/catch ما كان يشتغل
// والكود كان بيمرر النسخة القديمة بصمت.
// الحل: جرّب fetchLatestWaWebVersion أولاً (النسخة الحية من واتساب نفسه)،
// بعدين fetchLatestBaileysVersion، وما تقبل أي نسخة أقدم من آخر نسخة جيدة
// معروفة (LAST_GOOD_WA_VERSION) — هيك ما بنرجع لورا أبداً. كل خطوة بتتسجل
// بالكونسول عشان أي فشل يبين بدل ما ينسكت عنه.
const BUNDLED_BAILEYS_VERSION = [2, 3000, 1043857760]; // المضمّنة بـ rc14 — قديمة، لا تستخدمها
const LAST_GOOD_WA_VERSION = [2, 3000, 1056643362]; // آخر نسخة حيّة موثقة من web.whatsapp.com/sw.js (2026-12-01)
function isValidVersion(v) {
  return Array.isArray(v) && v.length === 3 && v.every((n) => Number.isInteger(n) && n >= 0);
}
function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}
// fetchers قابلة للحقن — للاختبارات بس (الافتراضي: دوال Baileys الحقيقية).
async function resolveWaVersion(fetchers = {}) {
  const waWeb = fetchers.fetchLatestWaWebVersion || fetchLatestWaWebVersion;
  const baileys = fetchers.fetchLatestBaileysVersion || fetchLatestBaileysVersion;
  const attempts = [
    ['web.whatsapp.com (live)', waWeb],
    ['Baileys master', baileys],
  ];
  for (const [source, fn] of attempts) {
    try {
      const r = await fn();
      if (r && r.isLatest && isValidVersion(r.version) && compareVersions(r.version, LAST_GOOD_WA_VERSION) >= 0) {
        console.log(`[wa] WA Web version ${r.version.join('.')} (from ${source})`);
        return r.version;
      }
      const why = !r ? 'no result'
        : !r.isLatest ? 'not latest'
        : !isValidVersion(r.version) ? 'bad version shape'
        : `stale (${r.version.join('.')} < ${LAST_GOOD_WA_VERSION.join('.')})`;
      console.warn(`[wa] version from ${source} rejected (${why})${r && r.error ? ` — ${r.error.message || r.error}` : ''}`);
    } catch (err) {
      console.warn(`[wa] version fetch from ${source} failed:`, err && err.message);
    }
  }
  console.warn(`[wa] using last known-good WA Web version ${LAST_GOOD_WA_VERSION.join('.')} (fetches failed — check network)`);
  return LAST_GOOD_WA_VERSION;
}

async function startWhatsApp() {
  if (stopping) return;
  const version = await resolveWaVersion();
  let state;
  try {
    state = await useMultiFileAuthState(AUTH_DIR);
  } catch (err) {
    console.error('[wa] auth state unreadable, clearing and retrying:', err && err.message);
    await clearAuthDir();
    state = await useMultiFileAuthState(AUTH_DIR);
  }
  const { state: authState, saveCreds } = state;
  const socket = makeWASocket({
    auth: authState,
    logger: pino({ level: 'error' }),
    browser: Browsers.macOS('Chrome'),
    printQRInTerminal: false,
    ...(version ? { version } : {}),
  });
  sock = socket;
  socket.ev.on('creds.update', saveCreds);

  socket.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      connectionState = 'waiting-qr';
      await writeQrPng(qr);
    }
    if (connection === 'connecting') connectionState = 'connecting';
    if (connection === 'open') {
      connectionState = 'open';
      reconnectDelayMs = 5000;
      try { fs.rmSync(QR_FILE, { force: true }); } catch { /* ignore */ }
      lastQrAt = null;
      lastPairingCode = null;
      lastPairingCodeAt = null;
      console.log('[wa] connected ✅ — bot is live on WhatsApp.');
    }
    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = statusCode === 401; // 401 = logged out (DisconnectReason.loggedOut)
      console.log(`[wa] connection closed (status ${statusCode}).`);
      sock = null;
      if (loggedOut) {
        // الجلسة انتهت (تسجيل خروج من التلفون) — امسح الاعتماديات واطلب مسح جديد
        connectionState = 'logged-out';
        console.log('[wa] logged out — clearing session, a fresh QR will be generated.');
        await clearAuthDir();
        try { fs.rmSync(QR_FILE, { force: true }); } catch { /* ignore */ }
        if (!stopping) {
          await sleep(3000);
          startWhatsApp();
        }
        return;
      }
      connectionState = 'closed';
      if (!stopping) {
        const delay = reconnectDelayMs;
        reconnectDelayMs = Math.min(reconnectDelayMs * 2, 60000);
        console.log(`[wa] reconnecting in ${delay / 1000}s…`);
        await sleep(delay);
        startWhatsApp();
      }
    }
  });

  socket.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        await handleIncoming(msg);
      } catch (err) {
        console.error('[wa] handle message error:', err && err.message);
      }
    }
  });
}

// (v1.4.0) وصول صورة الوصل وسط تدفق الشراء: الحالة → بانتظار تأكيد أحمد.
// البوت بيأكّد بس وصول الصورة — التحقق من الدفع نفسه من أحمد باللوحة.
async function handlePurchaseReceipt(jid, session) {
  const S = stringsFor(session.lang || 'ar');
  const p = session.purchase || {};
  session.state = 'awaiting_confirm';
  session._withImage = false;
  // (v1.5.0) إذا في صورة وصل — حلّلها وألحق التفاصيل (أو الرد العام الصادق إذا فشل)
  let analysis = null;
  if (session._imageMsg) {
    analysis = await analyzeReceiptImageMsg(session._imageMsg);
    session._imageMsg = null;
  }
  if (String(jid || '').includes('@s.whatsapp.net') && p.id) {
    // (v1.5.4) الطلب اكتمل من جهة الزبون — شفرة الكتاب بتتولد هلأ
    // وبتنحفظ مع الطلب (عمود site_code الموجود).
    if (!p.siteCode) p.siteCode = generateOrderCode();
    await updatePurchase(p.id, { status: 'awaiting_confirm', site_code: p.siteCode });
  }
  let reply = S.purchaseReceiptReceived;
  if (analysis) reply += '\n\n📸 اللي شفته بالصورة:\n' + analysis;
  return reply;
}

// توجيه رسالة واردة واحدة للعقل، والرد عليها.
// (v1.2.0) كل رسالة واردة وكل رد بيتسجّلوا بجدول bot_messages (آخر 4 أرقام
// من رقم الزبون بس) — نار وانسى، التسجيل ما بيوقف الرد أبداً.
// إذا البوت موقوف مؤقتاً (paused): الرسالة بتتسجّل بس، وما بينرد عليها.
async function handleIncoming(msg) {
  const key = msg.key || {};
  const jid = key.remoteJid || '';
  if (!jid || jid === 'status@broadcast' || jid.endsWith('@g.us')) return; // مجموعات + ستوري: ما بنرد
  const m = msg.message || {};
  if (m.protocolMessage || m.senderKeyDistributionMessage) return;

  const text = m.conversation || m.extendedTextMessage?.text || '';
  const image = m.imageMessage;
  const caption = image?.caption || '';
  const mask = maskJid(jid);

  // (v1.5.0) رسالة من أحمد نفسه من تلفونه (مش من البوت): بتلغي مؤقت الاستلام
  // وبيبدأ عد دقيقة ونصف (90 ثانية) جديد، والبوت بيضل ساكت لحد ما يرجع. رسائل البوت نفسه
  // (صدى الإرسال) بتتفلتر بـ isOwnSentId وما بتوصل هون.
  if (key.fromMe) {
    if (isOwnSentId(key.id)) return;
    const session = getSession(jid);
    session.lastOutboundAt = Date.now();
    session.msgSeq = (session.msgSeq || 0) + 1;
    session.lastOutboundSeq = session.msgSeq;
    armHandoverTimer(jid, session);
    if (text) void logBotMessage(mask, 'out', 'text', text);
    else if (image) void logBotMessage(mask, 'out', 'image', '📷 صورة');
    return;
  }

  const session = getSession(jid);
  session.lastInboundAt = Date.now();
  session.msgSeq = (session.msgSeq || 0) + 1;
  session.lastInboundSeq = session.msgSeq;

  // (v1.5.0) أحمد عم يحكي مع الزبون — البوت ساكت: سجّل الرسالة بس، بدون رد.
  if (session.ownerActive) {
    if (text) logBotMessage(mask, 'in', 'text', text);
    else if (image) logBotMessage(mask, 'in', 'image', '📷 صورة (إيصال محتمل)');
    else if (m.audioMessage || m.videoMessage || m.stickerMessage || m.documentMessage) {
      const label = m.audioMessage ? '🎤 رسالة صوتية'
        : m.videoMessage ? '🎥 فيديو'
        : m.stickerMessage ? 'ملصق'
        : '📄 ملف';
      logBotMessage(mask, 'in', 'other', label);
    }
    return;
  }

  if (text) {
    logBotMessage(mask, 'in', 'text', text);
    if (paused) return;
    // (v1.5.7) شفرة العميل بتنجاب بالتوازي مع بناء الرد، والرد بيطلع
    // بتأخير بشري («يكتب…» + قراءة قبل الرد مباشرة).
    const codePromise = ensureCustomerCode(jid, session);
    const hr = startHumanReply(jid, key);
    try {
      let reply = await buildReply(text, jid);
      reply = withCustomerCode(session, reply, await codePromise);
      await hr.send(reply);
      logBotMessage(mask, 'out', 'text', reply);
      // (v1.5.0) رسالة تانية معلّقة (مثل العربون بعد «تم استلام طلبك»)
      const extra = takeExtraReply(jid);
      if (extra) {
        await sendWhatsApp(jid, extra);
        logBotMessage(mask, 'out', 'text', extra);
      }
    } catch (err) {
      await hr.cancel();
      throw err;
    }
    return;
  }
  if (image) {
    logBotMessage(mask, 'in', 'image', '📷 صورة (إيصال محتمل)');
    if (paused) return;
    session._imageMsg = msg;
    // (v1.5.7) رد بشري + شفرة عميل بأول تواصل — زي فرع النص.
    const codePromise = ensureCustomerCode(jid, session);
    const hr = startHumanReply(jid, key);
    try {
      if (caption) {
        // الصورة وصلت مع تعليق — التعليق بيمر على العقل، وعلامة _withImage
        // بتخلي حالة «بانتظار الوصل» تعرف إن الصورة موجودة فعلاً.
        session._withImage = true;
        let reply = await buildReply(caption, jid);
        reply = withCustomerCode(session, reply, await codePromise);
        await hr.send(reply);
        logBotMessage(mask, 'out', 'text', reply);
        const extra = takeExtraReply(jid);
        if (extra) {
          await sendWhatsApp(jid, extra);
          logBotMessage(mask, 'out', 'text', extra);
        }
        session._imageMsg = null;
      } else if (session.state === 'awaiting_bookreq_deposit' && session.bookreq) {
        // (v1.5.0) صورة وصل العربون لطلب كتاب — بتتحلل، وبتنحفظ الحالة deposit
        let reply = await handleBookRequestDeposit(jid, session, msg);
        reply = withCustomerCode(session, reply, await codePromise);
        await hr.send(reply);
        logBotMessage(mask, 'out', 'text', reply);
      } else if (session.state === 'awaiting_receipt' && session.purchase) {
        let reply = await handlePurchaseReceipt(jid, session);
        reply = withCustomerCode(session, reply, await codePromise);
        await hr.send(reply);
        logBotMessage(mask, 'out', 'text', reply);
      } else {
        session._imageMsg = null;
        let reply = buildNonTextReply('image');
        reply = withCustomerCode(session, reply, await codePromise);
        await hr.send(reply);
        logBotMessage(mask, 'out', 'text', reply);
      }
    } catch (err) {
      session._imageMsg = null;
      await hr.cancel();
      throw err;
    }
    return;
  }
  if (m.audioMessage || m.videoMessage || m.stickerMessage || m.documentMessage) {
    const label = m.audioMessage ? '🎤 رسالة صوتية'
      : m.videoMessage ? '🎥 فيديو'
      : m.stickerMessage ? 'ملصق'
      : '📄 ملف';
    logBotMessage(mask, 'in', 'other', label);
    if (paused) return;
    // (v1.5.7) رد بشري + شفرة عميل بأول تواصل — زي باقي الفروع.
    const codePromise = ensureCustomerCode(jid, session);
    const hr = startHumanReply(jid, key);
    try {
      let reply = buildNonTextReply('other');
      reply = withCustomerCode(session, reply, await codePromise);
      await hr.send(reply);
      logBotMessage(mask, 'out', 'text', reply);
    } catch (err) {
      await hr.cancel();
      throw err;
    }
  }
}

// ══════════════════════════════════════════════════════════════════════
// HTTP routes
// ══════════════════════════════════════════════════════════════════════

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'whatsapp-web-bot', ...getConnectionState(), time: new Date().toISOString() });
});

app.get('/status', (_req, res) => res.json({ ok: true, ...getConnectionState() }));

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'whatsapp-web-bot (Baileys)', ...getConnectionState(), qr: '/qr', pair: '/pair' });
});

// قسم كود الربط اللي بيظهر تحت QR — أو رابط لطلبه إذا ما في كود حالي
function pairSection(s) {
  if (s.pairingCode) {
    return `<hr style="margin:24px 0" /><p>أو اربط برقم الهاتف بدل المسح — الكود الحالي:</p><p style="font-size:32px;letter-spacing:8px;font-weight:800;direction:ltr">${formatPairCode(s.pairingCode)}</p><p>واتساب ← الأجهزة المرتبطة ← ربط جهاز ← «الربط برقم الهاتف بدلاً من ذلك» ← اكتب الكود. <a href="/pair">صفحة الكود</a></p>`;
  }
  return `<hr style="margin:24px 0" /><p>أو اربط برقم الهاتف بدل المسح: <a href="/pair">اطلب كود ربط (8 أرقام)</a></p>`;
}

// صفحة QR — صاحب المتجر بيمسحها من تلفونه (واتساب ← الأجهزة المرتبطة)
app.get('/qr', (_req, res) => {
  const s = getConnectionState();
  let body;
  if (s.connected) {
    body = `<h2>✅ متصل — البوت شغال على واتساب</h2><p>ما في حاجة تمسح أي شي. إذا بدك تفصل الجلسة، افصلها من واتساب على تلفونك (الأجهزة المرتبطة).</p>`;
  } else if (s.hasQr) {
    body = `<h2>📱 امسح هاد الكود من تلفونك</h2><p>واتساب ← القائمة (⋮) ← الأجهزة المرتبطة ← ربط جهاز ← امسح الكود.</p><img src="/qr.png" alt="WhatsApp QR" style="width:min(90vw,360px);height:auto;border:1px solid #ccc;border-radius:12px" /><p>الكود بيتجدد كل شوي — الصفحة بتتحدث لوحدها. إذا انتهت صلاحيته، بظهر كود جديد.</p>`;
  } else {
    body = `<h2>⏳ عم بجهّز كود الـ QR…</h2><p>استنى كم ثانية، الصفحة بتتحدث لوحدها.</p>`;
  }
  if (!s.connected) body += pairSection({ pairingCode: lastPairingCode });
  res.send(`<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="8"><title>ربط بوت المتجر — واتساب</title></head><body style="font-family:system-ui,sans-serif;max-width:480px;margin:40px auto;padding:0 16px;text-align:center"><h1>🤖 بوت متجر د. صلاح زعرب</h1>${body}<p style="color:#666;font-size:14px">الحالة: ${s.state} — <a href="/status">/status</a> · <a href="/health">/health</a></p></body></html>`);
});

app.get('/qr.png', (_req, res) => {
  if (!fs.existsSync(QR_FILE) || getConnectionState().connected) {
    return res.status(404).json({ ok: false, error: 'no QR right now — the bot is either connected or still starting' });
  }
  res.sendFile(QR_FILE);
});

// ── كود الربط برقم الهاتف (بديل عن مسح QR) ──────────────────────────────
function pairPage(inner, s) {
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ربط بوت المتجر برقم الهاتف — واتساب</title></head><body style="font-family:system-ui,sans-serif;max-width:480px;margin:40px auto;padding:0 16px;text-align:center"><h1>🤖 بوت متجر د. صلاح زعرب</h1>${inner}<p style="color:#666;font-size:14px">الحالة: ${s.state} — <a href="/qr">صفحة QR</a> · <a href="/status">/status</a> · <a href="/health">/health</a></p></body></html>`;
}

// GET /pair — بيطلب كود ربط جديد (8 أحرف) وبيرجعه JSON أو صفحة عربية.
// كل زيارة للصفحة بتطلب كود جديد — الكود بينتهي بسرعة (حوالي دقيقة)،
// فاللي بده يربط لازم يكتب الكود بتلفونه فور ظهوره.
app.get('/pair', async (req, res) => {
  const wantsJson = (req.headers.accept || '').includes('application/json') || req.query.format === 'json';
  const s = getConnectionState();
  if (s.connected) {
    if (wantsJson) return res.json({ ok: true, connected: true, ...getConnectionState() });
    return res.send(pairPage(`<h2>✅ متصل — البوت شغال على واتساب</h2><p>ما في حاجة لأي كود ربط.</p>`, getConnectionState()));
  }
  try {
    const { pairingCode, pairingCodeAt } = await requestPairingCode();
    if (wantsJson) return res.json({ ok: true, pairingCode, pairingCodeAt, ...getConnectionState() });
    const inner = `<h2>🔢 كود الربط برقم الهاتف</h2><p>اكتب هاد الكود بتلفونك — ما في حاجة تمسح QR:</p><p style="font-size:44px;letter-spacing:10px;font-weight:800;direction:ltr">${formatPairCode(pairingCode)}</p><p>واتساب ← القائمة (⋮) ← <b>الأجهزة المرتبطة</b> ← <b>ربط جهاز</b> ← <b>«الربط برقم الهاتف بدلاً من ذلك»</b> ← اكتب الكود (8 أحرف، بدون فراغ).</p><p>الكود بينتهي بسرعة (حوالي دقيقة) — إذا ما زبط، <a href="/pair">اطلب كود جديد</a>.</p>`;
    return res.send(pairPage(inner, getConnectionState()));
  } catch (err) {
    if (wantsJson) return sendError(res, err);
    return res.status((err && err.status) || 500).send(pairPage(`<h2>⏳ ${err.message || 'تعذّر إنشاء الكود — أعد المحاولة.'}</h2><p><a href="/pair">حاول مجدداً</a> · <a href="/qr">أو ارجع لمسح QR</a></p>`, getConnectionState()));
  }
});

// POST /send-code { phone } — نفس شكل خدمة الأكواد القديمة
app.post('/send-code', async (req, res) => {
  const phone = normalizePhone(req.body && req.body.phone);
  if (!phone) {
    return res.status(400).json({
      ok: false,
      reason: 'invalid_phone',
      error: 'رقم الهاتف غير صحيح — أدخل رقماً فلسطينياً يبدأ بـ 05 (مثال: 0591234567).',
    });
  }
  const code = sixDigitCode();
  try {
    const result = await supabaseRpc('request_phone_code', {
      p_phone: phone,
      p_code_hash: sha256Hex(code),
    });
    if (result === 'rate_limited') {
      return res.status(429).json({
        ok: false,
        reason: 'rate_limited',
        error: 'وصلت لحدّ إرسال الأكواد لهذا الرقم (٣ أكواد بالساعة) — انتظر ساعة ثم أعد المحاولة.',
      });
    }
    if (result !== 'ok') {
      return res.status(502).json({ ok: false, reason: 'db_error', error: 'تعذّر حفظ الكود — أعد المحاولة.' });
    }
    await sendWhatsAppCode(phone, code);
    return res.json({ ok: true, expiresInSeconds: CODE_TTL_SECONDS });
  } catch (err) {
    return sendError(res, err);
  }
});

// POST /verify-code { phone, code } — نفس شكل خدمة الأكواد القديمة
app.post('/verify-code', async (req, res) => {
  const phone = normalizePhone(req.body && req.body.phone);
  const code = String((req.body && req.body.code) || '').replace(/\D/g, '');
  if (!phone) {
    return res.status(400).json({ ok: false, reason: 'invalid_phone', error: 'رقم الهاتف غير صحيح — أدخل رقماً فلسطينياً يبدأ بـ 05.' });
  }
  if (code.length !== 6) {
    return res.status(400).json({ ok: false, reason: 'invalid_code', error: 'الكود من ٦ أرقام — أدخله كاملاً.' });
  }
  try {
    const result = await supabaseRpc('verify_phone_code', {
      p_phone: phone,
      p_code_hash: sha256Hex(code),
    });
    if (result === 'ok') return res.json({ ok: true });
    const messages = {
      wrong_code: 'الكود غير صحيح — أعد إدخاله.',
      expired: 'انتهت صلاحية الكود (١٠ دقائق) — اطلب كوداً جديداً.',
      not_found: 'لا يوجد كود لهذا الرقم — اطلب كوداً جديداً.',
      too_many_attempts: 'محاولات خاطئة كثيرة — اطلب كوداً جديداً.',
      invalid: 'بيانات غير صحيحة — أعد المحاولة.',
    };
    return res.status(400).json({
      ok: false,
      reason: result || 'wrong_code',
      error: messages[result] || messages.wrong_code,
    });
  } catch (err) {
    return sendError(res, err);
  }
});

// ══════════════════════════════════════════════════════════════════════
// لوحة التحكم (v1.2.0) — محادثات، اختبار، إيقاف، تدريب
// ══════════════════════════════════════════════════════════════════════

// GET /conversations — آخر 100 رسالة، مجمّعة حسب الزبون (آخر 4 أرقام بس).
app.get('/conversations', async (_req, res) => {
  if (!sbConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: 'قاعدة البيانات مش مضبوطة بعد — بلّغ صاحب المتجر.' });
  }
  try {
    const rows = await fetchBotMessages(200);
    const byMask = new Map();
    for (const r of rows) {
      const mask = String(r.sender_mask || '????').slice(-4);
      if (!byMask.has(mask)) byMask.set(mask, { senderMask: mask, lastMessageAt: r.created_at, messageCount: 0, messages: [] });
      const c = byMask.get(mask);
      c.messageCount += 1;
      c.messages.unshift({ direction: r.direction, type: r.type, text: r.text, createdAt: r.created_at });
    }
    const conversations = [...byMask.values()].sort((a, b) => String(b.lastMessageAt).localeCompare(String(a.lastMessageAt)));
    return res.json({ ok: true, conversations });
  } catch (err) {
    return sendError(res, err);
  }
});

// POST /test-chat {text, sessionId} — احكِ مع البوت من لوحة التحكم.
// بيستخدم نفس عقل الردود (buildReply) مع جلسة اختبار منفصلة — ما بيبعت
// شي على واتساب، وما بيتسجّل بجدول المحادثات.
app.post('/test-chat', async (req, res) => {
  const text = String((req.body && req.body.text) || '').trim();
  const sessionId = String((req.body && req.body.sessionId) || 'default').slice(0, 64) || 'default';
  if (!text) {
    return res.status(400).json({ ok: false, reason: 'empty_text', error: 'اكتب رسالة أولاً.' });
  }
  try {
    const reply = await buildReply(text, `test:${sessionId}`, testSessions);
    return res.json({ ok: true, reply });
  } catch (err) {
    return sendError(res, err);
  }
});

// GET /config — الردود الفعّالة حالياً + حالة الإيقاف.
app.get('/config', (_req, res) => {
  return res.json({ ok: true, paused, replies: getActiveReplies() });
});

// POST /config {replies} — غيّر كلام البوت (تدريب). بيتحقق من الردود،
// بيطبّقها فوراً بالذاكرة، وبيحفظها بـ bot_settings عشان تضل بعد إعادة التشغيل.
app.post('/config', async (req, res) => {
  const incoming = req.body && req.body.replies;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return res.status(400).json({
      ok: false,
      reason: 'invalid_config',
      error: 'الردود لازم تكون كائن (object) — ابعت {replies: {...}}.',
    });
  }
  try {
    applyReplies(incoming);
  } catch (err) {
    return sendError(res, err);
  }
  const persisted = await saveSettings({ replies: getActiveReplies() });
  return res.json({
    ok: true,
    persisted,
    ...(persisted ? {} : { warning: 'انحفظ التغيير بالذاكرة بس — ما انحفظ بقاعدة البيانات، فبيرجع للقديم بعد إعادة التشغيل.' }),
  });
});

// POST /reload — اقرأ الإعدادات من Supabase فوراً (بدل انتظار الـ 60 ثانية).
app.post('/reload', async (_req, res) => {
  const r = await loadSettings();
  return res.json({ ok: true, reloaded: r.ok, paused, reason: r.reason || null });
});

// POST /pause — إيقاف مؤقت: الرسايل بتتسجّل بس، وما بينرد عليها.
app.post('/pause', async (_req, res) => {
  paused = true;
  const persisted = await saveSettings({ paused: true });
  return res.json({ ok: true, paused: true, persisted });
});

// POST /resume — استئناف الردود.
app.post('/resume', async (_req, res) => {
  paused = false;
  const persisted = await saveSettings({ paused: false });
  return res.json({ ok: true, paused: false, persisted });
});

// POST /stop {confirm:true} — إيقاف كامل: بيفصل البوت عن واتساب وبيمسح
// الجلسة. لازم confirm:true. بعد الإيقاف بيلزم ربط جديد من /pair.
app.post('/stop', async (req, res) => {
  if (!req.body || req.body.confirm !== true) {
    return res.status(400).json({
      ok: false,
      reason: 'confirm_required',
      error: 'لتوقيف البوت كاملاً أكّد أولاً (confirm: true) — بعد الإيقاف بيلزم ربط جديد من /pair.',
    });
  }
  if (sock) {
    try { await sock.logout(); } catch (err) { console.error('[panel] logout failed:', err && err.message); }
  }
  await clearAuthDir();
  try { fs.rmSync(QR_FILE, { force: true }); } catch { /* ignore */ }
  sock = null;
  connectionState = 'logged-out';
  lastPairingCode = null;
  lastPairingCodeAt = null;
  lastQrAt = null;
  return res.json({
    ok: true,
    stopped: true,
    message: 'البوت توقف كاملاً وانفصل عن واتساب. لإرجاعه: افتح /pair واكتب كود ربط جديد من تلفونك (واتساب ← الأجهزة المرتبطة ← ربط جهاز ← «الربط برقم الهاتف بدلاً من ذلك»).',
  });
});

// (v1.3.0) طلبات المواعيد — للوحة التحكم.
app.get('/appointments', async (_req, res) => {
  if (!sbConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: 'قاعدة البيانات مش مضبوطة بعد — بلّغ صاحب المتجر.' });
  }
  try {
    const rows = await fetchAppointments();
    return res.json({ ok: true, appointments: rows });
  } catch (err) {
    return sendError(res, err);
  }
});

// POST /appointments/:id/contacted — علّم الطلب إنه تم التواصل مع صاحبه.
app.post('/appointments/:id/contacted', async (req, res) => {
  if (!sbConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: 'قاعدة البيانات مش مضبوطة بعد — بلّغ صاحب المتجر.' });
  }
  const id = String(req.params.id || '');
  if (!/^\d+$/.test(id)) {
    return res.status(400).json({ ok: false, reason: 'invalid_id', error: 'رقم الطلب غير صحيح.' });
  }
  const ok = await markAppointmentContacted(id);
  if (!ok) {
    return res.status(404).json({ ok: false, reason: 'not_found', error: 'طلب الموعد مش موجود.' });
  }
  return res.json({ ok: true, contacted: true });
});

// (v1.3.1) موافقة المدير — أحمد بيضغط «✅ المدير موافق» على محادثة
// بلوحة التحكم، والبوت بيبعت للزبون: «تم، المدير موافق على طلبك، يرجى
// الانتظار». الرسالة بتتبعت بس لما أحمد يضغط — البوت ما بيدّعي موافقة لحاله.
// الزبون بيتحدد من جلسات الذاكرة بآخر 4 أرقام (الرقم الكامل ما بينحفظ أبداً).
const APPROVAL_TEXT = 'تم، المدير موافق على طلبك، يرجى الانتظار';
function findJidByMask(mask) {
  const m = String(mask || '').replace(/\D/g, '').slice(-4);
  if (m.length !== 4) return null;
  for (const key of sessions.keys()) {
    if (typeof key === 'string' && key.endsWith('@s.whatsapp.net') && maskJid(key) === m) return key;
  }
  return null;
}
async function approveByMask(mask) {
  const jid = findJidByMask(mask);
  if (!jid) {
    throw Object.assign(new Error('ما لقيت محادثة بهاد الرقم — لازم الزبون يكون حكى مع البوت بعد آخر إعادة تشغيل.'), { status: 404, code: 'unknown_mask' });
  }
  // الاختبارات بتحط مرسل وهمي (waSenderOverride)؛ والـ MOCK بيسمح بالإرسال
  // الوهمي؛ غير هيك لازم سوكيت واتساب متصل فعلاً.
  const canSend = Boolean(waSenderOverride) || MOCK || getConnectionState().connected;
  if (!canSend) {
    throw Object.assign(new Error('واتساب مش متصل حالياً — أعد المحاولة بعد قليل.'), { status: 503, code: 'whatsapp_not_connected' });
  }
  await sendWhatsApp(jid, APPROVAL_TEXT);
  void logBotMessage(maskJid(jid), 'out', 'text', APPROVAL_TEXT);
  return { jid, mask: maskJid(jid) };
}
app.post('/approve', async (req, res) => {
  try {
    const r = await approveByMask(req.body && req.body.mask);
    return res.json({ ok: true, approved: true, mask: r.mask });
  } catch (err) {
    return sendError(res, err);
  }
});

// (v1.4.0) الطلبات — للوحة التحكم.
app.get('/purchases', async (_req, res) => {
  if (!sbConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: 'قاعدة البيانات مش مضبوطة بعد — بلّغ صاحب المتجر.' });
  }
  try {
    const rows = await fetchPurchases();
    return res.json({ ok: true, purchases: rows });
  } catch (err) {
    return sendError(res, err);
  }
});

// (v1.5.5) فحص شفرة كتاب من اللوحة — للقراءة فقط، ما بيغيّر أي بيانات.
// الزبون بيعطي أحمد الشفرة، وأحمد بيفحصها هون: لأي كتاب ولمين وحالتها.
// - إدخال فاضي → 400 missing_code؛ شفرة مش صالحة → 400 invalid_code.
// - إدخال 10 أرقام = شفرة جهاز من المتجر، مش شفرة كتاب → hint device_code.
// - الشراء أولاً، بعدين طلب الكتاب. الوصل: بالشراء وصل لما الحالة
//   awaiting_confirm / awaiting_code / done؛ بطلب الكتاب وصل العربون
//   لما الحالة deposit / waiting / confirmed.
async function lookupOrderCode(codeInput) {
  const raw = String(codeInput || '').trim();
  if (!raw) {
    throw Object.assign(new Error('اكتب الشفرة أولاً.'), { status: 400, code: 'missing_code' });
  }
  if (parseSiteCode(raw)) {
    return { found: false, hint: 'device_code' };
  }
  const code = normalizeOrderCode(raw.replace(/[\s-]/g, ''));
  if (!code) {
    throw Object.assign(new Error('الشفرة مش صحيحة — لازم تكون على شكل ZR-XXXXXX.'), { status: 400, code: 'invalid_code' });
  }
  const pRows = await fetchPurchasesByCode(code);
  if (pRows.length) {
    const r = pRows[0];
    return {
      found: true, type: 'purchase', id: r.id,
      bookTitle: r.book_title || '', mask: r.sender_mask || '????',
      method: r.method || null, status: r.status || '',
      receipt: ['awaiting_confirm', 'awaiting_code', 'done'].includes(r.status),
      code: r.site_code || code, createdAt: r.created_at || null,
    };
  }
  const bRows = await fetchBookRequestsByCode(code);
  if (bRows.length) {
    const r = bRows[0];
    return {
      found: true, type: 'book_request', id: r.id,
      bookTitle: r.book_title || '', mask: r.sender_mask || '????',
      method: null, status: r.status || '',
      receipt: ['deposit', 'waiting', 'confirmed'].includes(r.status),
      code: r.site_code || code, createdAt: r.created_at || null,
    };
  }
  return { found: false };
}

// GET /lookup-code?code=ZR-XXXXXX — فحص شفرة كتاب من اللوحة (مقفل بالتوكن
// مثل باقي نقاط اللوحة — requirePanelAuth).
app.get('/lookup-code', async (req, res) => {
  if (!sbConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: 'قاعدة البيانات مش مضبوطة بعد — بلّغ صاحب المتجر.' });
  }
  try {
    const r = await lookupOrderCode(req.query.code || '');
    return res.json({ ok: true, ...r });
  } catch (err) {
    return sendError(res, err);
  }
});

// (v1.5.6) التحقق العام من شفرة طلب مكتمل — للمتجر، مش للوحة.
// GET /verify-order-code?code=ZR-XXXXXX — عامة (بلا توكن) لأن المتجر على
// https://00dust81-hub.github.io بيناديها من متصفح الزبون بعد الدفع،
// والزبون بيستلم كتابه بمكانه بالمتجر بدون انتقال لصفحة تانية.
// الرد بس {valid, title} عند الصلاحية — أبداً ما بيرجع أي بيانات زبون
// (لا رقم، لا mask، لا طريقة دفع). شفرة طلب كتاب → {valid:false,
// hint:'book_request'}؛ شفرة شراء مش مكتملة أو مش موجودة → {valid:false}.
// حد المعدل: 10 محاولات / 15 دقيقة لكل IP (بالذاكرة — السيرفر نسخة وحدة
// على Render)، على هاي النقطة بس. كود فاضي → 400 {ok:false,
// error:'missing_code'}؛ بعد الحد → 429 {ok:false, error:'rate_limited'}.
const VERIFY_ORDER_CODE_MAX = 10;
const VERIFY_ORDER_CODE_WINDOW_MS = 15 * 60 * 1000;
const verifyOrderCodeAttempts = new Map(); // ip → { count, firstAt }
function verifyOrderCodeClientIp(req) {
  const xff = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
  if (xff) return xff; // Render (وغيره) بيحط IP الزبون الحقيقي هون
  return req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
}
function verifyOrderCodeRateLimited(ip) {
  const now = Date.now();
  const a = verifyOrderCodeAttempts.get(ip);
  if (!a) return false;
  if (now - a.firstAt > VERIFY_ORDER_CODE_WINDOW_MS) { verifyOrderCodeAttempts.delete(ip); return false; }
  return a.count >= VERIFY_ORDER_CODE_MAX;
}
function recordVerifyOrderCodeAttempt(ip) {
  const now = Date.now();
  const a = verifyOrderCodeAttempts.get(ip);
  if (!a || now - a.firstAt > VERIFY_ORDER_CODE_WINDOW_MS) verifyOrderCodeAttempts.set(ip, { count: 1, firstAt: now });
  else a.count += 1;
}
function clearVerifyOrderCodeAttempts() { verifyOrderCodeAttempts.clear(); } // للاختبارات فقط
async function verifyOrderCode(codeInput) {
  const raw = String(codeInput || '').trim();
  if (!raw) {
    throw Object.assign(new Error('اكتب الشفرة أولاً.'), { status: 400, code: 'missing_code' });
  }
  const code = normalizeOrderCode(raw.replace(/[\s-]/g, ''));
  if (!code) return { valid: false };
  const pRows = await fetchPurchasesByCode(code);
  if (pRows.length) {
    const r = pRows[0];
    if (r.status === 'done') return { valid: true, title: r.book_title || '' };
    return { valid: false };
  }
  const bRows = await fetchBookRequestsByCode(code);
  if (bRows.length) return { valid: false, hint: 'book_request' };
  return { valid: false };
}
app.get('/verify-order-code', async (req, res) => {
  if (!sbConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: 'قاعدة البيانات مش مضبوطة بعد — بلّغ صاحب المتجر.' });
  }
  const raw = String(req.query.code || '').trim();
  if (!raw) {
    return res.status(400).json({ ok: false, error: 'missing_code' });
  }
  const ip = verifyOrderCodeClientIp(req);
  if (verifyOrderCodeRateLimited(ip)) {
    return res.status(429).json({ ok: false, error: 'rate_limited' });
  }
  recordVerifyOrderCodeAttempt(ip);
  try {
    const r = await verifyOrderCode(raw);
    return res.json(r);
  } catch (err) {
    return sendError(res, err);
  }
});

// POST /purchases/:id/confirm — أحمد بيأكّد الدفع من اللوحة.
// GET /referrals — نقرات روابط المسوّقين (للوحة التحكم).
// ?ref=ZR-XXXXXX لتصفية مسوّق واحد، ?limit= للحد (افتراضي 100، أقصى 500).
// الرد: أحدث النقرات + عدّاد لكل ref_code من الصفوف المرجَعة.
app.get('/referrals', async (req, res) => {
  if (!sbConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: 'قاعدة البيانات مش مضبوطة بعد — بلّغ صاحب المتجر.' });
  }
  try {
    const rows = await fetchReferrals(req.query.ref || '', req.query.limit);
    const byRef = {};
    for (const r of rows) byRef[r.ref_code] = (byRef[r.ref_code] || 0) + 1;
    return res.json({ ok: true, referrals: rows, total: rows.length, byRef });
  } catch (err) {
    return sendError(res, err);
  }
});
// ══════════════════════════════════════════════════════════════════════
// v1.5.8 — الدفع عبر جوال بي (MaalCards Corporate API)
// v1.5.9 — الـref يسافر مع الدفع (send_otp ← confirm → jawwal_payments.ref_code)
// ──────────────────────────────────────────────────────────────────────
// المتجر موقع ثابت بلا خادم، فالأسرار لا تعيش فيه: هذا السيرفر هو
// الوكيل الوحيد. العميل يرسل (الجوال + slug الكتاب) فقط — السعر يُحدَّد
// هنا من الكتالوج الحقيقي، ولا يُقبل أي مبلغ من العميل أبداً.
// الدليل: دخول ← توكن ساعة ← send_otp ← confirm_payment. سياسة التوكن
// صارمة: دخول مرة واحدة وإعادة استخدام حتى الانتهاء؛ 429 = توقف ولا
// تعاود (إعادة المحاولة تمنع الحساب 15 دقيقة).
// Cloudflare 1010 حجب وكيل Python الافتراضي في اختبار حي (2026-12-03) —
// لازم User-Agent متصفح عادي، وإلا لا يصل الطلب إلى الـ API أصلاً.
// الأسرار من Render env فقط (MAALCARDS_*): لا قيمة مكتوبة هنا أبداً.
// ══════════════════════════════════════════════════════════════════════
const MAAL_BASE = 'https://api.maalcards.com';
const MAAL_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MAAL_TOKEN_MARGIN_MS = 120000; // إعادة الدخول قبل انتهاء التوكن بدقيقتين
function getMaalConfig() {
  return {
    managerId: Number(process.env.MAALCARDS_MANAGER_ID || 166),
    username: (process.env.MAALCARDS_USERNAME || '').trim(),
    password: (process.env.MAALCARDS_PASSWORD || '').trim(),
  };
}
function maalConfigured() {
  const c = getMaalConfig();
  return Boolean(c.username && c.password);
}

// رقم جوال فلسطيني: 05XXXXXXXX (10 أرقام) — نفس قواعد maal.js في المتجر.
function normalizeJawwalMobile(input) {
  let digits = String(input || '').replace(/\D/g, '');
  if (digits.startsWith('00970')) digits = digits.slice(5);
  else if (digits.startsWith('970')) digits = digits.slice(3);
  if (digits.length === 9 && digits.startsWith('5')) digits = '0' + digits;
  return digits;
}
function validJawwalMobile(input) {
  return /^05\d{8}$/.test(normalizeJawwalMobile(input));
}

// v1.5.16: كود المسوّق (ZR- + 6 أحرف) — نفس نمط affiliates.js.
// كود ref ليس سراً (كود رابط علني)، لكن كود غير صالح يُسقَط بصمت.
function validJawwalRefCode(ref) {
  return /^ZR-[A-Z0-9]{6}$/.test(String(ref || '').trim().toUpperCase());
}

// رسائل عربية صريحة لرموز خطأ MaalCards — بلا أي تفاصيل تقنية للزبون.
function jawwalErrorText(code) {
  switch (String(code || '')) {
    case 'invalid_mobile': return 'رقم الجوال مش صحيح — لازم يبدأ بـ 05 ويكون 10 أرقام.';
    case 'invalid_slug': return 'الكتاب مش موجود — اختر كتاباً من المتجر وحاول مجدداً.';
    case 'book_not_found': return 'الكتاب مش موجود في المتجر حالياً.';
    case 'free_book': return 'هذا الكتاب مجاني — حمّله مباشرة بدون دفع.';
    case 'invalid_invoice': return 'بيانات الدفع غير مكتملة — ابدأ من جديد.';
    case 'invalid_otp': return 'الرمز لازم يكون أرقام فقط.';
    case 'invoice_not_found': return 'انتهت صلاحية الطلب — ابدأ الدفع من جديد.';
    case 'invoice_expired': return 'انتهت مهلة رمز التحقق — أرسل رمزاً جديداً.';
    case 'invoice_confirmed': return 'هذا الطلب مدفوع بالفعل.';
    case 'jawwal_confirm_failed': return 'لم يتم خصم المبلغ — تحقق من رصيد المحفظة أو أعد إرسال الرمز.';
    case 'jawwal_send_otp_failed': return 'تعذّر إرسال رمز التحقق إلى هذا الرقم — تأكد أنه رقم جوال بي مفعّل.';
    case 'invalid_credentials': return 'خدمة الدفع غير مهيأة — بلّغ صاحب المتجر.';
    case 'account_disabled': return 'حساب الدفع موقوف — بلّغ صاحب المتجر.';
    case 'corporate_api_disabled': return 'الدفع عبر جوال بي موقوف حالياً — استخدم واتساب.';
    case 'corporate_blocked': return 'الدفع متوقف مؤقتاً — جرّب بعد ربع ساعة أو استخدم واتساب.';
    case 'token_still_valid': return 'خدمة الدفع مشغولة — جرّب بعد قليل.';
    case 'rate_limited': return 'محاولات كثيرة — جرّب بعد قليل.';
    case 'service_not_configured': return 'خدمة الدفع مش مضبوطة بعد — بلّغ صاحب المتجر.';
    case 'db_error': return 'تعذّر حفظ الدفعة — بلّغ صاحب المتجر برقم الفاتورة.';
    default: return 'تعذّر إتمام الدفع عبر جوال بي — أعد المحاولة أو استخدم واتساب.';
  }
}

// ── توكن MaalCards: واحد لكل الحساب، يُحفظ في الذاكرة ويُعاد استخدامه ──
let maalToken = null; // { token, expiresAtMs }
let maalSignInFlight = null; // single-flight: دخول واحد جارٍ فقط
function clearMaalToken() { maalToken = null; maalSignInFlight = null; } // للاختبارات فقط

async function maalFetch(path, { method = 'POST', body = null, token = null, fetchFn = fetch } = {}) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': MAAL_UA };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchFn(`${MAAL_BASE}${path}`, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, ok: res.ok, data: data || {} };
}

function maalApiError(res, fallbackCode) {
  const inner = res.data && res.data.data;
  const code = String((res.data && (res.data.code || res.data.error)) || fallbackCode || 'maal_error');
  const err = new Error(jawwalErrorText(code));
  err.status = res.status;
  err.code = code;
  err.retryAfter = Number((res.data && (res.data.retry_after || (inner && inner.retry_after))) || 0) || 0;
  err.failureCode = String((inner && inner.failure_code) || '');
  err.canRetry = inner ? inner.can_retry !== false : true;
  return err;
}

async function maalSignIn(fetchFn = fetch) {
  if (maalToken && maalToken.expiresAtMs - Date.now() > MAAL_TOKEN_MARGIN_MS) return maalToken.token;
  if (maalSignInFlight) return maalSignInFlight;
  maalSignInFlight = (async () => {
    if (!maalConfigured()) {
      throw Object.assign(new Error('بيانات دخول خدمة الدفع لم تصل إلى الخادم بعد.'), { status: 503, code: 'service_not_configured' });
    }
    const cfg = getMaalConfig();
    const res = await maalFetch('/api/auth/corporate_sign_in', {
      body: { manager_id: cfg.managerId, username: cfg.username, password: cfg.password },
      fetchFn,
    });
    if (!res.ok) throw maalApiError(res, 'sign_in_failed');
    const d = res.data.data || res.data;
    const token = String(d.access_token || d.token || '');
    if (!token) throw Object.assign(new Error('خدمة الدفع لم ترجع رمز دخول.'), { status: 502, code: 'no_token' });
    const expiresAtMs = d.expires_at
      ? new Date(d.expires_at).getTime()
      : Date.now() + (Number(d.expires_in) || 3600) * 1000;
    maalToken = { token, expiresAtMs };
    return token;
  })();
  try {
    return await maalSignInFlight;
  } finally {
    maalSignInFlight = null;
  }
}

// مكالمة موثّقة مع إعادة دخول واحدة فقط عند 401 token_revoked —
// وبدون أي حلقة: 429 يُعاد كما هو (إعادة المحاولة تمنع الحساب).
async function maalAuthed(path, body, fetchFn = fetch) {
  let token = await maalSignIn(fetchFn);
  let res = await maalFetch(path, { body, token, fetchFn });
  if (res.status === 401) {
    clearMaalToken();
    token = await maalSignIn(fetchFn);
    res = await maalFetch(path, { body, token, fetchFn });
  }
  return res;
}

async function maalSendOtp({ mobile, amount, fetchFn = fetch }) {
  const res = await maalAuthed('/api/jawwal/corporate/send_otp', { mobile_number: mobile, amount }, fetchFn);
  if (!res.ok) throw maalApiError(res, 'jawwal_send_otp_failed');
  const d = res.data.data || {};
  const invoiceId = String(d.cor_invoice_id || '');
  if (!invoiceId) throw Object.assign(new Error('خدمة الدفع لم ترجع رقم فاتورة.'), { status: 502, code: 'no_invoice' });
  return { invoiceId, expiresAt: String(d.expires_at || ''), amount: Number(d.amount ?? amount) || 0, mobile: String(d.mobile_number || mobile) };
}

async function maalConfirmPayment({ invoiceId, otp, fetchFn = fetch }) {
  const res = await maalAuthed('/api/jawwal/corporate/confirm_payment', { cor_invoice_id: invoiceId, otp }, fetchFn);
  const d = res.data.data || res.data || {};
  if (res.ok && res.data.success !== false) {
    return { ok: true, data: d };
  }
  const err = maalApiError(res, 'jawwal_confirm_failed');
  // إعادة بعد انقطاع اتصال: MaalCards تقول إن الفاتورة مدفوعة أصلاً.
  if (err.code === 'invoice_confirmed') return { ok: true, already: true, data: d };
  throw err;
}

// ── سعر الكتاب الحقيقي من الكتالوج (Supabase — مفتاح الخدمة) ──
// لا يُقبل أي سعر من العميل: السعر هنا فقط هو ما يُخصم.
async function fetchStoreBookPrice(slug, fetchFn = fetch) {
  const clean = String(slug || '').trim();
  if (!clean) return null;
  const url = `${SUPABASE_URL}/rest/v1/store_books?select=slug,title,price,currency&slug=eq.${encodeURIComponent(clean)}&limit=1`;
  const res = await fetchFn(url, { headers: sbHeaders() });
  if (!res.ok) throw Object.assign(new Error('تعذّر قراءة الكتالوج.'), { status: 502, code: 'db_error' });
  const rows = await res.json();
  if (!Array.isArray(rows) || !rows.length) return null;
  const r = rows[0];
  return { slug: String(r.slug || ''), title: String(r.title || ''), price: Number(r.price) || 0, currency: String(r.currency || 'ILS').toUpperCase() };
}

// ── جدول jawwal_payments (Supabase — مفتاح الخدمة) ──
async function fetchJawwalPaymentByInvoice(corInvoiceId, fetchFn = fetch) {
  const url = `${SUPABASE_URL}/rest/v1/jawwal_payments?select=*&cor_invoice_id=eq.${encodeURIComponent(corInvoiceId)}&limit=1`;
  const res = await fetchFn(url, { headers: sbHeaders() });
  if (!res.ok) throw Object.assign(new Error('تعذّر قراءة الدفعات.'), { status: 502, code: 'db_error' });
  const rows = await res.json();
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

async function recordJawwalPayment(row, fetchFn = fetch) {
  const res = await fetchFn(`${SUPABASE_URL}/rest/v1/jawwal_payments`, {
    method: 'POST',
    headers: sbHeaders({ Prefer: 'return=representation' }),
    body: JSON.stringify(row),
  });
  if (!res.ok) throw Object.assign(new Error('تعذّر حفظ الدفعة.'), { status: 502, code: 'db_error' });
  const rows = await res.json().catch(() => []);
  return Array.isArray(rows) && rows.length ? rows[0] : row;
}

async function fetchJawwalPayments(limit = 50, fetchFn = fetch) {
  const lim = Math.max(1, Math.min(200, Number(limit) || 50));
  const url = `${SUPABASE_URL}/rest/v1/jawwal_payments?select=*&order=confirmed_at.desc&limit=${lim}`;
  const res = await fetchFn(url, { headers: sbHeaders() });
  if (!res.ok) throw Object.assign(new Error('تعذّر قراءة الدفعات.'), { status: 502, code: 'db_error' });
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

// فواتير بانتظار التأكيد (ذاكرة فقط — لتسجيل الكتاب مع الدفعة عند التأكيد).
const jawwalPending = new Map(); // cor_invoice_id → { slug, title, amount, mobile, refCode, at }
function rememberJawwalInvoice(invoiceId, info) { jawwalPending.set(invoiceId, { ...info, at: Date.now() }); }
function forgetJawwalInvoice(invoiceId) { jawwalPending.delete(invoiceId); }
function clearJawwalPending() { jawwalPending.clear(); } // للاختبارات فقط

// حدود معدل لمسارات جوال بي — نفس نمط /verify-order-code (ذاكرة، نسخة واحدة).
function jawwalRateLimiter(max, windowMs) {
  const attempts = new Map();
  return {
    limited(ip) {
      const now = Date.now();
      const a = attempts.get(ip);
      if (!a) return false;
      if (now - a.firstAt > windowMs) { attempts.delete(ip); return false; }
      return a.count >= max;
    },
    record(ip) {
      const now = Date.now();
      const a = attempts.get(ip);
      if (!a || now - a.firstAt > windowMs) attempts.set(ip, { count: 1, firstAt: now });
      else a.count += 1;
    },
    clear() { attempts.clear(); },
  };
}
const jawwalSendOtpLimiter = jawwalRateLimiter(5, 15 * 60 * 1000);
const jawwalConfirmLimiter = jawwalRateLimiter(10, 15 * 60 * 1000);
function clearJawwalRateLimits() { jawwalSendOtpLimiter.clear(); jawwalConfirmLimiter.clear(); } // للاختبارات فقط

// POST /api/jawwal/send_otp {mobile, slug, refCode?} — عامة (الزبون بلا توكن)،
// محدودة 5/15 دقيقة لكل IP. ترجع {cor_invoice_id, expires_at, amount}
// فقط — توكن MaalCards لا يخرج من السيرفر أبداً.
app.post('/api/jawwal/send_otp', async (req, res) => {
  if (!sbConfigured() || !maalConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: jawwalErrorText('service_not_configured') });
  }
  const mobile = normalizeJawwalMobile(req.body?.mobile);
  const slug = String(req.body?.slug || '').trim();
  // v1.5.16: الـref يأتي من صفحة الدفع (زبون دخل من رابط شريك).
  // كود غير صالح يُسقَط بصمت — الطلب يكمل بلا شريك، بلا خطأ.
  const refCodeRaw = String(req.body?.refCode || '').trim().toUpperCase();
  const refCode = validJawwalRefCode(refCodeRaw) ? refCodeRaw : null;
  if (!validJawwalMobile(mobile)) {
    return res.status(400).json({ ok: false, reason: 'invalid_mobile', error: jawwalErrorText('invalid_mobile') });
  }
  if (!slug) {
    return res.status(400).json({ ok: false, reason: 'invalid_slug', error: jawwalErrorText('invalid_slug') });
  }
  const ip = verifyOrderCodeClientIp(req);
  if (jawwalSendOtpLimiter.limited(ip)) {
    return res.status(429).json({ ok: false, reason: 'rate_limited', error: jawwalErrorText('rate_limited') });
  }
  jawwalSendOtpLimiter.record(ip);
  try {
    const book = await fetchStoreBookPrice(slug);
    if (!book) return res.status(404).json({ ok: false, reason: 'book_not_found', error: jawwalErrorText('book_not_found') });
    if (!(book.price > 0)) return res.status(400).json({ ok: false, reason: 'free_book', error: jawwalErrorText('free_book') });
    const out = await maalSendOtp({ mobile, amount: book.price });
    rememberJawwalInvoice(out.invoiceId, { slug: book.slug, title: book.title, amount: out.amount, mobile, refCode });
    return res.json({ ok: true, cor_invoice_id: out.invoiceId, expires_at: out.expiresAt, amount: out.amount, mobile: out.mobile });
  } catch (err) { return sendError(res, err); }
});

// POST /api/jawwal/confirm {cor_invoice_id, otp, slug?} — عامة، محدودة
// 10/15 دقيقة لكل IP. عند النجاح تسجّل الدفعة في jawwal_payments
// (مرة واحدة — إن كانت مسجلة أصلاً ترجع already:true بلا تكرار).
app.post('/api/jawwal/confirm', async (req, res) => {
  if (!sbConfigured() || !maalConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: jawwalErrorText('service_not_configured') });
  }
  const invoiceId = String(req.body?.cor_invoice_id || '').trim();
  const otp = String(req.body?.otp || '').trim();
  const slug = String(req.body?.slug || '').trim();
  if (!invoiceId) {
    return res.status(400).json({ ok: false, reason: 'invalid_invoice', error: jawwalErrorText('invalid_invoice') });
  }
  if (!/^\d{4,6}$/.test(otp)) {
    return res.status(400).json({ ok: false, reason: 'invalid_otp', error: jawwalErrorText('invalid_otp') });
  }
  const ip = verifyOrderCodeClientIp(req);
  if (jawwalConfirmLimiter.limited(ip)) {
    return res.status(429).json({ ok: false, reason: 'rate_limited', error: jawwalErrorText('rate_limited') });
  }
  jawwalConfirmLimiter.record(ip);
  try {
    const out = await maalConfirmPayment({ invoiceId, otp });
    const d = out.data || {};
    const pending = jawwalPending.get(invoiceId);
    const bookSlug = (pending && pending.slug) || slug;
    let book = null;
    if (bookSlug) { try { book = await fetchStoreBookPrice(bookSlug); } catch { book = null; } }
    const amount = Number(d.amount ?? (pending && pending.amount) ?? (book && book.price) ?? 0) || 0;
    const mobile = String(d.mobile_number || (pending && pending.mobile) || '');
    const existing = await fetchJawwalPaymentByInvoice(invoiceId);
    if (existing) {
      forgetJawwalInvoice(invoiceId);
      return res.json({ ok: true, already: true, confirmed: true, jawwal_ref: existing.jawwal_ref || String(d.jawwal_ref || ''), amount });
    }
    const row = {
      cor_invoice_id: invoiceId,
      jawwal_ref: String(d.jawwal_ref || ''),
      mobile,
      book_slug: (book && book.slug) || bookSlug || '',
      book_title: (book && book.title) || (pending && pending.title) || '',
      amount,
      currency: (book && book.currency) || 'ILS',
      status: 'confirmed',
      confirmed_at: String(d.confirmed_at || new Date().toISOString()),
      // v1.5.16: كود الشريك الذي جاب الزبون — يظهر في تبويب «دفع جوال بي».
      ref_code: (pending && pending.refCode) || null,
    };
    const saved = await recordJawwalPayment(row);
    forgetJawwalInvoice(invoiceId);
    return res.json({ ok: true, confirmed: true, jawwal_ref: saved.jawwal_ref || row.jawwal_ref, amount: saved.amount ?? amount });
  } catch (err) { return sendError(res, err); }
});

// GET /api/jawwal/payments?limit=50 — للمدير فقط (رمز اللوحة أو جلسة صادرة).
app.get('/api/jawwal/payments', async (req, res) => {
  if (!sbConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: jawwalErrorText('service_not_configured') });
  }
  try {
    const rows = await fetchJawwalPayments(req.query.limit);
    return res.json({ ok: true, payments: rows, total: rows.length });
  } catch (err) { return sendError(res, err); }
});

// البوت بيبعت للزبون رسالة إتمام: «تم تأكيد الدفع ✅» + الكتاب +
// شفرة الكتاب + رابط المتجر — والتأكيد بس لما أحمد يضغط، البوت ما
// بيدّعي تأكيد لحاله أبداً. الشفرة: اللي أحمد كتبها بحقل «الشفرة»
// باللوحة أولاً، وإلا المحفوظة مع الطلب، وإلا شفرة جديدة بتتولد هلأ
// (طلبات v1.5.3 القديمة بحالة awaiting_code ما كان إلها شفرة محفوظة
// — بتتكمل من هون كمان). مسموح تأكيد طلب بحالة awaiting_code (طلب
// قديم اتأكّد دفعه بس ضل بانتظار الشفرة) — بيتكمل مباشرة لـ done.
async function confirmPurchaseById(id, codeInput) {
  const row = await fetchPurchaseById(id);
  if (!row) {
    throw Object.assign(new Error('الطلب مش موجود.'), { status: 404, code: 'not_found' });
  }
  if (row.status === 'done') {
    throw Object.assign(new Error('الطلب مكتمل أصلاً.'), { status: 400, code: 'already_done' });
  }
  if (row.status !== 'awaiting_confirm' && row.status !== 'awaiting_code') {
    throw Object.assign(new Error('الطلب لسا ما وصل لمرحلة تأكيد الدفع.'), { status: 400, code: 'wrong_status' });
  }
  const code = resolveOrderCode(codeInput, row.site_code);
  const jid = findJidByMask(row.sender_mask);
  if (!jid) {
    throw Object.assign(new Error('ما لقيت محادثة بهاد الرقم — لازم الزبون يكون حكى مع البوت بعد آخر إعادة تشغيل.'), { status: 404, code: 'unknown_mask' });
  }
  const canSend = Boolean(waSenderOverride) || MOCK || getConnectionState().connected;
  if (!canSend) {
    throw Object.assign(new Error('واتساب مش متصل حالياً — أعد المحاولة بعد قليل.'), { status: 503, code: 'whatsapp_not_connected' });
  }
  const ok = await updatePurchase(id, { status: 'done', site_code: code });
  if (!ok) {
    throw Object.assign(new Error('تعذّر حفظ التأكيد — أعد المحاولة.'), { status: 502, code: 'db_error' });
  }
  const session = getSession(jid);
  session.state = 'idle';
  session.purchase = null;
  const S = stringsFor(session.lang || 'ar');
  const msg = fill(S.purchaseConfirmed).replaceAll('{title}', row.book_title || '').replaceAll('{code}', code);
  await sendWhatsApp(jid, msg);
  void logBotMessage(maskJid(jid), 'out', 'text', msg);
  return { mask: maskJid(jid), title: row.book_title || '', code };
}
app.post('/purchases/:id/confirm', async (req, res) => {
  if (!sbConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: 'قاعدة البيانات مش مضبوطة بعد — بلّغ صاحب المتجر.' });
  }
  const id = String(req.params.id || '');
  if (!/^\d+$/.test(id)) {
    return res.status(400).json({ ok: false, reason: 'invalid_id', error: 'رقم الطلب غير صحيح.' });
  }
  try {
    const r = await confirmPurchaseById(id, req.body && req.body.code);
    return res.json({ ok: true, confirmed: true, mask: r.mask, code: r.code });
  } catch (err) {
    return sendError(res, err);
  }
});

// (v1.4.0) الصيانة — للوحة التحكم.
app.get('/maintenance', async (_req, res) => {
  if (!sbConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: 'قاعدة البيانات مش مضبوطة بعد — بلّغ صاحب المتجر.' });
  }
  try {
    const rows = await fetchMaintenance();
    return res.json({ ok: true, tickets: rows });
  } catch (err) {
    return sendError(res, err);
  }
});

// POST /maintenance/:id/fixed — سند صلّح المشكلة، والبوت بيبلّغ
// الزبون «تم الإصلاح ✅». البوت ما بيدّعي أبداً إنه صلّح شي لحاله.
async function fixMaintenanceById(id) {
  const row = await fetchMaintenanceById(id);
  if (!row) {
    throw Object.assign(new Error('التذكرة مش موجودة.'), { status: 404, code: 'not_found' });
  }
  if (row.status === 'fixed') return { already: true, mask: row.sender_mask };
  const jid = findJidByMask(row.sender_mask);
  if (!jid) {
    throw Object.assign(new Error('ما لقيت محادثة بهاد الرقم — لازم الزبون يكون حكى مع البوت بعد آخر إعادة تشغيل.'), { status: 404, code: 'unknown_mask' });
  }
  const canSend = Boolean(waSenderOverride) || MOCK || getConnectionState().connected;
  if (!canSend) {
    throw Object.assign(new Error('واتساب مش متصل حالياً — أعد المحاولة بعد قليل.'), { status: 503, code: 'whatsapp_not_connected' });
  }
  const ok = await markMaintenanceFixed(id);
  if (!ok) {
    throw Object.assign(new Error('تعذّر حفظ الإصلاح — أعد المحاولة.'), { status: 502, code: 'db_error' });
  }
  const session = getSession(jid);
  const S = stringsFor(session.lang || 'ar');
  await sendWhatsApp(jid, S.maintFixed);
  void logBotMessage(maskJid(jid), 'out', 'text', S.maintFixed);
  return { mask: row.sender_mask };
}
app.post('/maintenance/:id/fixed', async (req, res) => {
  if (!sbConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: 'قاعدة البيانات مش مضبوطة بعد — بلّغ صاحب المتجر.' });
  }
  const id = String(req.params.id || '');
  if (!/^\d+$/.test(id)) {
    return res.status(400).json({ ok: false, reason: 'invalid_id', error: 'رقم التذكرة غير صحيح.' });
  }
  try {
    const r = await fixMaintenanceById(id);
    return res.json({ ok: true, fixed: true, already: !!r.already, mask: r.mask });
  } catch (err) {
    return sendError(res, err);
  }
});

// (v1.5.0) طلبات الكتب — للوحة التحكم.
app.get('/book-requests', async (_req, res) => {
  if (!sbConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: 'قاعدة البيانات مش مضبوطة بعد — بلّغ صاحب المتجر.' });
  }
  try {
    const rows = await fetchBookRequests();
    return res.json({ ok: true, requests: rows });
  } catch (err) {
    return sendError(res, err);
  }
});

// POST /book-requests/:id/confirm — أحمد وافق على طلب الكتاب، والبوت بيبلّغ
// الزبون رسالة إتمام: «تم تأكيد طلب كتابك ✅» + الكتاب + شفرة الكتاب +
// رابط المتجر. (العربون بيتأكّد من اللوحة، مش من الصورة.) الشفرة: اللي
// أحمد كتبها بحقل «الشفرة» باللوحة أولاً، وإلا المحفوظة مع الطلب، وإلا
// شفرة جديدة بتتولد هلأ.
async function confirmBookRequestById(id, codeInput) {
  const row = await fetchBookRequestById(id);
  if (!row) {
    throw Object.assign(new Error('الطلب مش موجود.'), { status: 404, code: 'not_found' });
  }
  if (row.status === 'confirmed') return { already: true, mask: row.sender_mask };
  const code = resolveOrderCode(codeInput, row.site_code);
  const jid = findJidByMask(row.sender_mask);
  if (!jid) {
    throw Object.assign(new Error('ما لقيت محادثة بهاد الرقم — لازم الزبون يكون حكى مع البوت بعد آخر إعادة تشغيل.'), { status: 404, code: 'unknown_mask' });
  }
  const canSend = Boolean(waSenderOverride) || MOCK || getConnectionState().connected;
  if (!canSend) {
    throw Object.assign(new Error('واتساب مش متصل حالياً — أعد المحاولة بعد قليل.'), { status: 503, code: 'whatsapp_not_connected' });
  }
  const ok = await updateBookRequest(id, { status: 'confirmed', site_code: code });
  if (!ok) {
    throw Object.assign(new Error('تعذّر حفظ التأكيد — أعد المحاولة.'), { status: 502, code: 'db_error' });
  }
  const session = getSession(jid);
  const S = stringsFor(session.lang || 'ar');
  const msg = fill(S.bookreqConfirmed).replaceAll('{title}', row.book_title || '').replaceAll('{code}', code);
  await sendWhatsApp(jid, msg);
  void logBotMessage(maskJid(jid), 'out', 'text', msg);
  return { mask: row.sender_mask, code };
}
app.post('/book-requests/:id/confirm', async (req, res) => {
  if (!sbConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: 'قاعدة البيانات مش مضبوطة بعد — بلّغ صاحب المتجر.' });
  }
  const id = String(req.params.id || '');
  if (!/^\d+$/.test(id)) {
    return res.status(400).json({ ok: false, reason: 'invalid_id', error: 'رقم الطلب غير صحيح.' });
  }
  try {
    const r = await confirmBookRequestById(id, req.body && req.body.code);
    return res.json({ ok: true, confirmed: true, already: !!r.already, mask: r.mask, code: r.code || null });
  } catch (err) {
    return sendError(res, err);
  }
});

// POST /book-requests/:id/waiting — بانتظار العربون (ما في رسالة للزبون).
async function waitBookRequestById(id) {
  const row = await fetchBookRequestById(id);
  if (!row) {
    throw Object.assign(new Error('الطلب مش موجود.'), { status: 404, code: 'not_found' });
  }
  if (row.status === 'waiting') return { already: true, mask: row.sender_mask };
  if (row.status === 'confirmed') {
    throw Object.assign(new Error('الطلب اتأكّد أصلاً.'), { status: 400, code: 'already_done' });
  }
  const ok = await updateBookRequest(id, { status: 'waiting' });
  if (!ok) {
    throw Object.assign(new Error('تعذّر حفظ الحالة — أعد المحاولة.'), { status: 502, code: 'db_error' });
  }
  return { mask: row.sender_mask };
}
app.post('/book-requests/:id/waiting', async (req, res) => {
  if (!sbConfigured()) {
    return res.status(503).json({ ok: false, reason: 'service_not_configured', error: 'قاعدة البيانات مش مضبوطة بعد — بلّغ صاحب المتجر.' });
  }
  const id = String(req.params.id || '');
  if (!/^\d+$/.test(id)) {
    return res.status(400).json({ ok: false, reason: 'invalid_id', error: 'رقم الطلب غير صحيح.' });
  }
  try {
    const r = await waitBookRequestById(id);
    return res.json({ ok: true, waiting: true, already: !!r.already, mask: r.mask });
  } catch (err) {
    return sendError(res, err);
  }
});

// GET /bot-state — حالة البوت للوحة التحكم.
app.get('/bot-state', async (_req, res) => {
  const s = getConnectionState();
  const messagesToday = sbConfigured() ? await countMessagesToday() : null;
  const appointmentsNew = sbConfigured() ? await countAppointmentsNew() : null;
  const purchasesAwaiting = sbConfigured() ? await countPurchasesAwaitingConfirm() : null;
  const maintenanceNew = sbConfigured() ? await countMaintenanceNew() : null;
  const bookRequestsNew = sbConfigured() ? await countBookRequestsNew() : null;
  return res.json({
    ok: true,
    connected: s.connected,
    state: s.state,
    paused,
    uptimeSec: s.uptimeSec,
    messagesToday,
    appointmentsNew,
    purchasesAwaiting,
    maintenanceNew,
    bookRequestsNew,
    mode: s.mode,
  });
});

// ── Start ────────────────────────────────────────────────────────────────
if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`whatsapp-web-bot listening on ${PORT} (mode: ${MOCK ? 'MOCK — nothing is sent on WhatsApp' : 'live'})`);
    warnSupabaseKeyConfig();
    warnPanelAuthConfig();
    console.log('Open /qr to pair WhatsApp (scan the code from the store phone).');
  });
  // (v1.2.0) إعدادات لوحة التحكم: قراءة أولية + تحديث كل 60 ثانية.
  loadSettings().then((r) => {
    if (r.ok) console.log('[panel] settings loaded (paused:', paused + ')');
    else if (r.reason !== 'service_not_configured') console.log('[panel] settings load failed:', r.reason, '— using file replies.');
  });
  // (C1) رموز جلسات اللوحة: قراءة أولية + تحديث كل 60 ثانية مع الإعدادات.
  loadPanelTokens().then((r) => {
    if (r.ok && r.count) console.log('[panel] session tokens loaded:', r.count);
  });
  setInterval(() => { loadSettings().catch(() => {}); loadPanelTokens().catch(() => {}); }, 60000);
  startWhatsApp().catch((err) => console.error('[wa] failed to start:', err && err.message));
  process.on('SIGTERM', () => { stopping = true; process.exit(0); });
  process.on('SIGINT', () => { stopping = true; process.exit(0); });
}

module.exports = {
  app,
  // قفل اللوحة (C1 — تدقيق 2026-12-01)
  getPanelToken,
  panelAuthConfigured,
  warnPanelAuthConfig,
  isAllowedOrigin,
  // دخول اللوحة بحساب المدير — رمز جلسة صادر (C1)
  normalizePanelLoginId,
  setPanelTokenTtlMs,
  isValidIssuedPanelToken,
  loadPanelTokens,
  savePanelTokens,
  clearIssuedPanelTokens,
  clearPanelLoginFailures,
  clearAllPanelLoginAttempts,
  clearVerifyOrderCodeAttempts,
  // Supabase: أي مفتاح بينبعت (service أولاً — للاختبارات)
  supabaseRpc,
  sbHeaders,
  supabaseKeyMode,
  warnSupabaseKeyConfig,
  buildReply,
  buildNonTextReply,
  askAI,
  aiGuard,
  REPLIES,
  normalizePhone,
  normalizePhoneToJid,
  sha256Hex,
  setWhatsAppSender,
  getConnectionState,
  startWhatsApp,
  resolveWaVersion,
  LAST_GOOD_WA_VERSION,
  sendWhatsApp,
  sendWhatsAppCode,
  handleIncoming,
  // الرد البشري + شفرة العميل (v1.5.7)
  setHumanDelayMs,
  getHumanDelayMs,
  humanDelayMs,
  setPresenceSender,
  setReadSender,
  sendPresence,
  markRead,
  startHumanReply,
  getTakeoverDelayMs,
  deriveCustomerCode,
  prettyCustomerCode,
  ensureCustomerCode,
  withCustomerCode,
  CODE_TEXT,
  PAIR_PHONE,
  requestPairingCode,
  setPairingCodeRequester,
  generatePairingCode,
  formatPairCode,
  // الدفع عبر جوال بي (v1.5.9)
  normalizeJawwalMobile,
  validJawwalMobile,
  validJawwalRefCode,
  jawwalErrorText,
  maalSignIn,
  maalSendOtp,
  maalConfirmPayment,
  fetchStoreBookPrice,
  recordJawwalPayment,
  fetchJawwalPaymentByInvoice,
  fetchJawwalPayments,
  clearMaalToken,
  clearJawwalPending,
  clearJawwalRateLimits,
  // لوحة التحكم (v1.2.0)
  getActiveReplies,
  getDerived,
  applyReplies,
  validateReplies,
  syncFacts,
  isPaused,
  maskJid,
  logBotMessage,
  loadSettings,
  saveSettings,
  fetchBotMessages,
  countMessagesToday,
  testSessions,
  // العقل v1.3.0 — مواضيع، ذاكرة، مواعيد، لغة
  // (v1.3.1) تسليم، خيارات مرقّمة، تحويل لصاحب المتجر، موافقة المدير
  APPROVAL_TEXT,
  approveByMask,
  findJidByMask,
  // الشراء الموجَّه والصيانة (v1.4.0) — شفرة الكتاب (v1.5.4)
  parseSiteCode,
  generateOrderCode,
  normalizeOrderCode,
  handlePurchaseReceipt,
  savePurchase,
  updatePurchase,
  fetchPurchases,
  fetchPurchaseById,
  fetchPurchasesByCode,
  lookupOrderCode,
  countPurchasesAwaitingConfirm,
  confirmPurchaseById,
  // إحالات المسوّقين (affiliates) — نقرات روابط #/book/<id>?ref=
  fetchReferrals,
  saveMaintenance,
  fetchMaintenance,
  fetchMaintenanceById,
  markMaintenanceFixed,
  countMaintenanceNew,
  fixMaintenanceById,
  // طلبات الكتب (v1.5.0)
  saveBookRequest,
  updateBookRequest,
  fetchBookRequests,
  fetchBookRequestById,
  fetchBookRequestsByCode,
  countBookRequestsNew,
  confirmBookRequestById,
  waitBookRequestById,
  handleBookRequestDeposit,
  // تحليل صور الوصل (v1.5.0)
  analyzeReceiptImage,
  analyzeReceiptImageMsg,
  setMediaDownloader,
  // الاستلام التلقائي بعد 90 ثانية (v1.5.0 — المهلة صارت 90 ثانية في v1.5.7)
  setTakeoverDelayMs,
  armHandoverTimer,
  cancelHandoverTimer,
  fireTakeover,
  isOwnSentId,
  trackOwnSentId,
  // «اكتشف الكتب» + طلب كتاب (v1.5.0)
  discoverLine,
  extractBookRequestTitle,
  takeExtraReply,
  isOwnerRequest,
  isWantBook,
  escalationLine,
  withEscalation,
  optionsHint,
  stuckReply,
  normalize,
  detectLang,
  matchTopic,
  resolveFollowUp,
  stringsFor,
  todayAr,
  todayIso,
  saveAppointment,
  fetchAppointments,
  markAppointmentContacted,
  countAppointmentsNew,
};
