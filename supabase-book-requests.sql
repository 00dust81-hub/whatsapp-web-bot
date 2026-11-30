-- ══════════════════════════════════════════════════════════════════════
-- Bot book requests — Supabase SQL (v1.5.0)
-- متجر د. صلاح زعرب — طلبات كتب مش موجودة بالمتجر (البوت بيعملها للزبون)
-- ══════════════════════════════════════════════════════════════════════
-- HOW TO RUN: Supabase Dashboard → SQL Editor → paste this whole file →
-- Run. Run it once; it is safe to run again (IF NOT EXISTS / OR REPLACE /
-- DROP POLICY IF EXISTS / ON CONFLICT DO NOTHING).
--
-- WHAT IT CREATES:
--   • table public.bot_book_requests — one row per custom-book request.
--     sender_mask holds ONLY the last 4 digits of the customer's number —
--     a full phone number is NEVER stored here. name = the customer's
--     name, site_code = the 10-digit site code (صفحة «شفرتي» في المتجر),
--     book_title = the requested book's title, status = pending /
--     deposit / waiting / confirmed.
--       pending   = الطلب وصل، بانتظار العربون (نصف المبلغ أو جزء منه)
--       deposit   = الزبون بعت صورة وصل أو قال إنه حوّل (العربون وصل —
--                   التأكيد النهائي لسا من أحمد باللوحة، مش من الصورة)
--       waiting   = بانتظار أحمد (من اللوحة)
--       confirmed = أحمد وافق — البوت بلّغ الزبون «تم تأكيد طلب كتابك ✅»
--
-- HONEST LIMIT — read this before changing anything:
--   • The bot NEVER verifies a payment. A receipt photo only means the
--     photo arrived; Ahmad confirms the deposit with one tap in the
--     control panel (POST /book-requests/:id/confirm), and only then
--     does the bot tell the customer the request is confirmed.
--   • The AI image analysis (Pollinations vision) only DESCRIBES what
--     it can see in the photo (amount / method / date / recipient) and
--     never claims a payment is verified. If the vision call fails
--     (e.g. the free daily limit is reached), the bot falls back to the
--     honest generic receipt message.
--
-- SECURITY — read this before changing anything:
--   • The dashboard page has NO login (Ahmad opens it from his phone), so
--     the anon key is the only credential the service and the page use.
--     bot_book_requests allows anon INSERT + SELECT + UPDATE (the service
--     records requests, the dashboard reads them and confirms them).
--     That means ANYONE who knows the project URL + anon key (both
--     already public in the store bundle) could read the requests or
--     mark them confirmed. This is the same trust level the store
--     already runs on (stat_events allows anon insert); a
--     password-protected dashboard is a later step, not this update.
--   • The service NEVER writes a full phone number to bot_book_requests —
--     only the last 4 digits (sender_mask). The phone_codes table (login
--     codes) is untouched by this file and keeps its own strict rules
--     (RLS with NO policies — RPCs only).
-- ══════════════════════════════════════════════════════════════════════

-- ── bot_book_requests ──────────────────────────────────────────────────
create table if not exists public.bot_book_requests (
  id bigint generated always as identity primary key,
  sender_mask text not null,
  name text not null default '',
  site_code text not null default '',
  book_title text not null default '',
  status text not null default 'pending'
    check (status in ('pending', 'deposit', 'waiting', 'confirmed')),
  created_at timestamptz not null default now()
);

-- Requests list: newest first + "new requests" counter.
create index if not exists bot_book_requests_created_idx
  on public.bot_book_requests (created_at desc);
create index if not exists bot_book_requests_status_created_idx
  on public.bot_book_requests (status, created_at desc);

alter table public.bot_book_requests enable row level security;

drop policy if exists bot_book_requests_insert_anon on public.bot_book_requests;
create policy bot_book_requests_insert_anon
  on public.bot_book_requests for insert to anon
  with check (true);

drop policy if exists bot_book_requests_select_anon on public.bot_book_requests;
create policy bot_book_requests_select_anon
  on public.bot_book_requests for select to anon
  using (true);

drop policy if exists bot_book_requests_update_anon on public.bot_book_requests;
create policy bot_book_requests_update_anon
  on public.bot_book_requests for update to anon
  using (true)
  with check (true);

grant select, insert, update on public.bot_book_requests to anon;
grant usage, select on sequence public.bot_book_requests_id_seq to anon;

-- ── Sanity checks (run after this file; expect: 0 / 0) ────────────────
-- select count(*) from public.bot_book_requests;
-- select count(*) from public.bot_book_requests where status = 'pending';
