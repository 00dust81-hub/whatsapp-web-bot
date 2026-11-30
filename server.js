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

const STORE_URL = REPLIES.store_url;
const PAY_NUMBER = REPLIES.pay_number;
const CONTEST_END = REPLIES.contest_end;
const BOOKS = REPLIES.books;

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

const VALID_PRICES = [...new Set(BOOKS.flatMap((b) => [b.price, Math.round(b.price * 0.8 * 10) / 10]))];

function fill(tpl) {
  return tpl
    .replaceAll('{store_url}', STORE_URL)
    .replaceAll('{pay_number}', PAY_NUMBER)
    .replaceAll('{contest_end}', CONTEST_END);
}
function bookDetail(book) {
  return fill(REPLIES.replies.book_detail)
    .replaceAll('{title}', book.title)
    .replaceAll('{price}', String(book.price));
}

const BOOK_LIST =
  fill(REPLIES.replies.book_list_intro) +
  '\n' +
  BOOKS.map((b) => `${b.n}. ${b.title} — ${b.price} شيكل`).join('\n') +
  `\n\nالمتجر: ${STORE_URL}`;
const BUY_STEPS = fill(REPLIES.replies.buy_steps);
const CONTEST_TEXT = fill(REPLIES.replies.contest);
const HOURS_TEXT = REPLIES.replies.hours;
const COUPON_TEXT = fill(REPLIES.replies.coupon);
const FALLBACK_TEXT = fill(REPLIES.replies.fallback);
const GREETING_TEXT = REPLIES.greeting;

const sessions = new Map();
function getSession(sender) {
  if (!sessions.has(sender)) sessions.set(sender, { state: 'idle', greeted: false });
  return sessions.get(sender);
}

function normalize(text) {
  return (text || '')
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[؟?!.,،]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// حارس ضد اختراع الأسعار: أي "رقم شيكل" أو "رقم%" مش من القائمة الصحيحة → الرد مرفوض
function aiGuard(reply) {
  if (!reply || typeof reply !== 'string') return null;
  let text = reply.replace(/\*\*/g, '').replace(/^#+\s*/gm, '').trim();
  if (!text) return null;
  if (text.length > REPLIES.ai.max_reply_chars) {
    text = text.slice(0, REPLIES.ai.max_reply_chars);
    const cut = text.lastIndexOf(' ');
    if (cut > 100) text = text.slice(0, cut);
    text = text.trim() + '…';
  }
  const priceRe = /(\d+(?:[.,]\d+)?)\s*(شيكل|شيقل|₪)/g;
  let m;
  while ((m = priceRe.exec(text))) {
    if (!VALID_PRICES.includes(parseFloat(m[1].replace(',', '.')))) return null;
  }
  const pctRe = /(\d+)\s*%/g;
  while ((m = pctRe.exec(text))) {
    if (Number(m[1]) !== 20) return null;
  }
  return text;
}

async function askAI(userText) {
  const prompt =
    REPLIES.ai.system_prompt.replace('{facts}', REPLIES.ai.facts) +
    '\n\nرسالة الزبون: ' +
    userText +
    '\n\nردك:';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REPLIES.ai.timeout_ms);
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

// يرجّع الرد العربي حسب رسالة الزبون، وحالة جلسته (async بسبب الذكاء الاصطناعي)
async function buildReply(rawText, sender) {
  const session = getSession(sender);
  const text = normalize(rawText);

  if (/^[1-7]$/.test(text)) {
    const book = BOOKS[Number(text) - 1];
    session.state = 'idle';
    return bookDetail(book);
  }

  const named = BOOKS.find(
    (b) => text && text.length >= 4 && (text.includes(normalize(b.title)) || normalize(b.title).includes(text))
  );
  if (named) {
    session.state = 'idle';
    return bookDetail(named);
  }

  if (/(وصل|اثبات|دفعت|حولت|حوّلت|تم الدفع|صوره|صورة)/.test(text)) {
    session.state = 'awaiting_receipt';
    return fill(REPLIES.replies.receipt_ack);
  }

  if (/(كوبون|خصم|كود خصم|تخفيض|coupon)/.test(text)) {
    session.state = 'idle';
    return COUPON_TEXT;
  }

  if (/(كتب|قائمه|اسعار|الاسعار|كم سعر|بكم|سعر)/.test(text)) {
    session.state = 'awaiting_book';
    return BOOK_LIST + '\n\n' + fill(REPLIES.replies.book_list_suffix);
  }

  if (/(اشتري|شراء|اطلب|طلب|ادفع|الدفع|كيف ادفع|طريقه الدفع|حساب|محفظه)/.test(text)) {
    session.state = 'idle';
    return BUY_STEPS;
  }

  if (/(رابط|الموقع|المتجر|لينك|link|موقعكم)/.test(text)) {
    return fill(REPLIES.replies.store_link);
  }

  if (/(مسابقه|مسابقة|اربح|100 دولار|جائزه|هديه)/.test(text)) {
    return CONTEST_TEXT;
  }

  if (/(ساعات|دوام|متى|اوقات|بترد|بتفتح|بتسكر)/.test(text)) {
    return HOURS_TEXT;
  }

  if (/(سلام|مرحبا|هلا|اهلا|صباح|مساء|هاي|hello|hi\b)/.test(text) || text === '') {
    session.state = 'idle';
    if (!session.greeted) {
      session.greeted = true;
      return GREETING_TEXT;
    }
    return (await askAI(rawText)) || FALLBACK_TEXT;
  }

  return (await askAI(rawText)) || FALLBACK_TEXT;
}

// رد مهذب على الرسائل غير النصية (صور، صوتيات، ملصقات...)
function buildNonTextReply(type) {
  if (type === 'image') return REPLIES.non_text.image;
  return REPLIES.non_text.other;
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

// توجيه رسالة واردة واحدة للعقل، والرد عليها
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

  if (text) {
    const reply = await buildReply(text, jid);
    await sendWhatsApp(jid, reply);
    return;
  }
  if (image) {
    if (caption) {
      const reply = await buildReply(caption, jid);
      await sendWhatsApp(jid, reply);
    } else {
      await sendWhatsApp(jid, buildNonTextReply('image'));
    }
    return;
  }
  if (m.audioMessage || m.videoMessage || m.stickerMessage || m.documentMessage) {
    await sendWhatsApp(jid, buildNonTextReply('other'));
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

// ── Start ────────────────────────────────────────────────────────────────
if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`whatsapp-web-bot listening on ${PORT} (mode: ${MOCK ? 'MOCK — nothing is sent on WhatsApp' : 'live'})`);
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) console.log('WARNING: SUPABASE_URL / SUPABASE_ANON_KEY not set — /send-code and /verify-code will fail until they are set.');
    console.log('Open /qr to pair WhatsApp (scan the code from the store phone).');
  });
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
  BOOKS,
  BOOK_LIST,
  BUY_STEPS,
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
};
