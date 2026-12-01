// Probe صغير — بيشتغّل بعملية منفصلة عشان env بتتقرأ مرة وحدة عند require.
// بيطبع نتيجة أي مفتاح بيبعته server.js لـ Supabase بملف JSON (argv[2]).
// الاستخدام من test.js بس — مش من npm test مباشرة.
// Env اللي بيحطها المتصل: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY.
process.env.WA_AUTH_DIR = 'auth_info_test_tmp';

const fs = require('node:fs');
const outFile = process.argv[2];
if (!outFile) { console.error('usage: node test-service-key-probe.js <out-json>'); process.exit(2); }

// fetch وهمي: بيسجّل كل ترويسة بتنبعت لـ Supabase، وبيرجّع نجاح وهمي.
const captured = [];
globalThis.fetch = async (url, opts) => {
  captured.push({ url: String(url), headers: (opts && opts.headers) || {} });
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};

const { sbHeaders, supabaseRpc, supabaseKeyMode, warnSupabaseKeyConfig } = require('./server.js');

(async () => {
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => { logs.push(a.join(' ')); };
  let rpcHeaders = null;
  let rpcError = null;
  try {
    await supabaseRpc('request_phone_code', { p_phone: '970599000000', p_code_hash: 'a'.repeat(64) });
    const rpcCall = captured.find((c) => String(c.url).includes('/rest/v1/rpc/'));
    rpcHeaders = rpcCall ? rpcCall.headers : null;
  } catch (e) { rpcError = String((e && e.message) || e); }
  warnSupabaseKeyConfig();
  console.log = origLog;
  fs.writeFileSync(outFile, JSON.stringify({
    mode: supabaseKeyMode(),
    sbHeaders: sbHeaders(),
    rpcHeaders,
    rpcError,
    logs,
  }, null, 2));
})().catch((e) => { console.error(e); process.exit(1); });
