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
  r.ai.facts = `الكتب (${books.length} كتب رقمية PDF من تأليف د. صلاح زعرب):\n${lines}\nكوبون الخصم: ${couponCode} يعطي خصم ${couponPercent}% على أي كتاب.\nالدفع: جوال باي أو بال بي على الرقم ${r.pay_number}، ثم إرسال صورة وصل الدفع على الواتساب، ويتم التحقق وإرسال الكتاب.\nالتسليم (5 خطوات): 1) يختار الكتاب 2) يحوّل سعره على جوال باي أو بال بي على الرقم ${r.pay_number} 3) يبعت صورة وصل الدفع على الواتساب 4) أحمد بيأكّد الدفع بنفسه 5) الكتاب بيوصله في «مكتبتي» على المتجر — رابط تحميل مباشر (كتب رقمية PDF، ما في توصيل فيزيائي)؛ ولو التنزيل علّق أحمد بيبعتله الـPDF على واتساب مباشرة. إذا قال الزبون إن التنزيل معلّق أو الكتاب ما نزل: اسأله أي كتاب، وقله يجرّب واي فاي أو شبكة أقوى — التنزيل بيعيد المحاولة تلقائياً.\nالمواعيد مع د. صلاح زعرب: بتتسجّل كطلب بس — أحمد بيأكّد الموعد والوقت بعد التواصل مع الزبون. ما في حجز مؤكد ولا رسوم معلنة.\nالمسابقة: «اربح 100 دولار» تنتهي ${r.contest_end}.\nالمتجر: ${r.store_url}\nالرد على مدار الساعة (24/7).`;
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
app.use(express.json({ limit: '64kb' }));

// ── Config (env only — never hardcode a token or key) ───────────────────
const PORT = Number(process.env.PORT || 3000);
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_ANON_KEY = (process.env.SUPABASE_ANON_KEY || '').trim();
const MOCK = process.env.WHATSAPP_MOCK === '1';
const AUTH_DIR = path.join(__dirname, process.env.WA_AUTH_DIR || 'auth_info');
const QR_FILE = path.join(__dirname, process.env.WA_QR_FILE || 'qr.png');
const CODE_TTL_SECONDS = 600; // 10 minutes — matches the SQL expiry
const CODE_TEXT = (code) =>
  `رمز الدخول إلى متجر د. صلاح زعرب هو ${code}. صالح لمدة 10 دقائق. لا تشاركه مع أحد.`;

// ── CORS: the store (GitHub Pages / Netlify) calls this from the browser ─
app.use((req, res, next) => {
  const origin = req.headers.origin || '*';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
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
  if (!store.has(sender)) store.set(sender, { state: 'idle', greeted: false, history: [], lastBook: null, lastTopicBooks: null, lang: 'ar', booking: null });
  const s = store.get(sender);
  if (!Array.isArray(s.history)) s.history = [];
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
function aiGuard(reply) {
  if (!reply || typeof reply !== 'string') return null;
  let text = reply.replace(/\*\*/g, '').replace(/^#+\s*/gm, '').trim();
  if (!text) return null;
  const normText = normalize(text);
  for (const p of BANNED_PHRASES) {
    if (normText.includes(p)) return null;
  }
  if (/(تم (تاكيد )?الحجز|حجزك (مؤكد|تم|جاهز)|موعدك (يوم|بتاريخ|الساعه|الساعة|غدا|بكرا)|رسوم الموعد|سعر الموعد|تكلفه الموعد|الموعد مجاني)/.test(normText)) return null;
  if (text.length > D.maxReplyChars) {
    text = text.slice(0, D.maxReplyChars);
    const cut = text.lastIndexOf(' ');
    if (cut > 100) text = text.slice(0, cut);
    text = text.trim() + '…';
  }
  const priceRe = /(\d+(?:[.,]\d+)?)\s*(شيكل|شيقل|₪|shekels?)/g;
  let m;
  while ((m = priceRe.exec(text))) {
    if (!D.validPrices.includes(parseFloat(m[1].replace(',', '.')))) return null;
  }
  const pctRe = /(\d+)\s*%/g;
  while ((m = pctRe.exec(text))) {
    if (Number(m[1]) !== D.couponPercent) return null;
  }
  return text;
}

async function askAI(userText, session) {
  const history = (session && Array.isArray(session.history) ? session.history : []).slice(-12);
  const historyText = history.length
    ? '\n\nسجل المحادثة مع هاد الزبون (الأحدث آخر شي):\n' + history.map((h) => (h.role === 'user' ? 'زبون: ' : 'بوت: ') + h.text).join('\n')
    : '';
  const contestLine = D.contestOpen
    ? `مسابقة «اربح 100 دولار» مفتوحة حتى ${D.contestEnd}`
    : `مسابقة «اربح 100 دولار» انتهت بتاريخ ${D.contestEnd} — لا تعلن عنها كأنها مفتوحة`;
  const prompt =
    D.systemPrompt.replace('{facts}', D.facts) +
    `\n\nتاريخ اليوم: ${todayAr()} — ${contestLine}.` +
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

// يرجّع الرد حسب رسالة الزبون، وحالة جلسته (async بسبب الذكاء الاصطناعي).
// store = خزن الجلسات (الافتراضي جلسات واتساب؛ محادثة الاختبار بتستخدم خزن خاص).
// (v1.3.0) الغلاف بيسجّل كل تبادل بسجل المحادثة (آخر 6 تبادلات) عشان
// المتابعة والذكاء يفهموا السياق.
async function buildReply(rawText, sender, store = sessions) {
  const session = getSession(sender, store);
  const reply = await buildReplyInner(rawText, sender, store, session);
  session.history = session.history || [];
  session.history.push({ role: 'user', text: String(rawText || '').slice(0, 300) });
  session.history.push({ role: 'bot', text: String(reply || '').slice(0, 300) });
  if (session.history.length > 12) session.history = session.history.slice(-12);
  return reply;
}

async function buildReplyInner(rawText, sender, store, session) {
  const text = normalize(rawText);
  const lang = detectLang(rawText);
  session.lang = lang;
  const S = stringsFor(lang);
  const isRealSender = String(sender || '').includes('@s.whatsapp.net');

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
  if (/((هل يوجد|عندكم|في|بدي|اريد|عندك|do you have|is there) (كتاب|كتب|a book|any book))|كتاب /.test(text)) {
    session.state = 'idle';
    return `${notFoundReply(S, lang)}\n\n${optionsHint(lang)}`;
  }

  if (/(وصل|اثبات|دفعت|حولت|حوّلت|تم الدفع|صوره|صورة|receipt|payment proof|i paid|paid)/.test(text)) {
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

  // (v1.3.1) تحية — دايماً الترحيب + خيارات مرقّمة، بدون أي سؤال.
  // الزبون بيختار رقم، ما بينسأل «شو قصدك؟» ولا «شو بتحب؟».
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
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    throw Object.assign(new Error('خدمة الأكواد غير مضبوطة بعد — بلّغ صاحب المتجر.'), { status: 503, code: 'service_not_configured' });
  }
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fnName}`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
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

// ترويسات PostgREST بالمفتاح العام (نفس نمط supabaseRpc)
function sbHeaders(extra) {
  return {
    apikey: SUPABASE_ANON_KEY,
    Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
    'Content-Type': 'application/json',
    ...(extra || {}),
  };
}
function sbConfigured() {
  return Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);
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
  return {
    state: connectionState,
    connected: connectionState === 'open',
    hasQr: fs.existsSync(QR_FILE) && connectionState !== 'open',
    qrAt: lastQrAt,
    pairingCode: lastPairingCode,
    pairingCodeAt: lastPairingCodeAt,
    mode: MOCK ? 'mock' : 'live',
    uptimeSec: Math.floor(process.uptime()),
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// إرسال رسالة نصية عادية (ردود البوت على الزباين)
async function sendWhatsApp(jid, body) {
  if (waSenderOverride) return waSenderOverride(jid, body);
  if (MOCK) {
    console.log(`[MOCK] WhatsApp to ${jid}: ${body.slice(0, 120)}`);
    return { mock: true };
  }
  if (!sock || connectionState !== 'open') {
    throw Object.assign(new Error('واتساب مش متصل حالياً — أعد المحاولة بعد قليل.'), { status: 503, code: 'whatsapp_not_connected' });
  }
  return sock.sendMessage(jid, { text: body });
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

async function startWhatsApp() {
  if (stopping) return;
  let version;
  try {
    const v = await fetchLatestBaileysVersion();
    version = v.version;
  } catch {
    version = undefined; // بيستخدم النسخة الافتراضية بالمكتبة
  }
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

// توجيه رسالة واردة واحدة للعقل، والرد عليها.
// (v1.2.0) كل رسالة واردة وكل رد بيتسجّلوا بجدول bot_messages (آخر 4 أرقام
// من رقم الزبون بس) — نار وانسى، التسجيل ما بيوقف الرد أبداً.
// إذا البوت موقوف مؤقتاً (paused): الرسالة بتتسجّل بس، وما بينرد عليها.
async function handleIncoming(msg) {
  const key = msg.key || {};
  if (key.fromMe) return;
  const jid = key.remoteJid || '';
  if (!jid || jid === 'status@broadcast' || jid.endsWith('@g.us')) return; // مجموعات + ستوري: ما بنرد
  const m = msg.message || {};
  if (m.protocolMessage || m.senderKeyDistributionMessage) return;

  const text = m.conversation || m.extendedTextMessage?.text || '';
  const image = m.imageMessage;
  const caption = image?.caption || '';
  const mask = maskJid(jid);

  if (text) {
    logBotMessage(mask, 'in', 'text', text);
    if (paused) return;
    const reply = await buildReply(text, jid);
    await sendWhatsApp(jid, reply);
    logBotMessage(mask, 'out', 'text', reply);
    return;
  }
  if (image) {
    logBotMessage(mask, 'in', 'image', '📷 صورة (إيصال محتمل)');
    if (paused) return;
    if (caption) {
      const reply = await buildReply(caption, jid);
      await sendWhatsApp(jid, reply);
      logBotMessage(mask, 'out', 'text', reply);
    } else {
      const reply = buildNonTextReply('image');
      await sendWhatsApp(jid, reply);
      logBotMessage(mask, 'out', 'text', reply);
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
    const reply = buildNonTextReply('other');
    await sendWhatsApp(jid, reply);
    logBotMessage(mask, 'out', 'text', reply);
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
  if (!s.connected) body += pairSection(s);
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

// GET /bot-state — حالة البوت للوحة التحكم.
app.get('/bot-state', async (_req, res) => {
  const s = getConnectionState();
  const messagesToday = sbConfigured() ? await countMessagesToday() : null;
  const appointmentsNew = sbConfigured() ? await countAppointmentsNew() : null;
  return res.json({
    ok: true,
    connected: s.connected,
    state: s.state,
    paused,
    uptimeSec: s.uptimeSec,
    messagesToday,
    appointmentsNew,
    mode: s.mode,
  });
});

// ── Start ────────────────────────────────────────────────────────────────
if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`whatsapp-web-bot listening on ${PORT} (mode: ${MOCK ? 'MOCK — nothing is sent on WhatsApp' : 'live'})`);
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) console.log('WARNING: SUPABASE_URL / SUPABASE_ANON_KEY not set — /send-code and /verify-code will fail until they are set.');
    console.log('Open /qr to pair WhatsApp (scan the code from the store phone).');
  });
  // (v1.2.0) إعدادات لوحة التحكم: قراءة أولية + تحديث كل 60 ثانية.
  loadSettings().then((r) => {
    if (r.ok) console.log('[panel] settings loaded (paused:', paused + ')');
    else if (r.reason !== 'service_not_configured') console.log('[panel] settings load failed:', r.reason, '— using file replies.');
  });
  setInterval(() => { loadSettings().catch(() => {}); }, 60000);
  startWhatsApp().catch((err) => console.error('[wa] failed to start:', err && err.message));
  process.on('SIGTERM', () => { stopping = true; process.exit(0); });
  process.on('SIGINT', () => { stopping = true; process.exit(0); });
}

module.exports = {
  app,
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
  sendWhatsApp,
  sendWhatsAppCode,
  handleIncoming,
  CODE_TEXT,
  PAIR_PHONE,
  requestPairingCode,
  setPairingCodeRequester,
  generatePairingCode,
  formatPairCode,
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
