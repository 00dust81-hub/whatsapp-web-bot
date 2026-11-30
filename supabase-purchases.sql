-- ══════════════════════════════════════════════════════════════════════
-- Bot purchases — Supabase SQL (v1.4.0 «النسخة الجبارة»)
-- متجر د. صلاح زعرب — طلبات الشراء الموجَّهة من بوت واتساب
-- ══════════════════════════════════════════════════════════════════════
-- HOW TO RUN: Supabase Dashboard → SQL Editor → paste this whole file →
-- Run. Run it once; it is safe to run again (IF NOT EXISTS / OR REPLACE /
-- DROP POLICY IF EXISTS / ON CONFLICT DO NOTHING).
--
-- WHAT IT CREATES:
--   • table public.bot_purchases — one row per guided purchase.
--     sender_mask holds ONLY the last 4 digits of the customer's number —
--     a full phone number is NEVER stored here. book_n = the book's
--     number (1–7), book_title = its title, method = jawwal / palpay /
--     bank, status = awaiting_transfer / awaiting_receipt /
--     awaiting_confirm / awaiting_code / done / cancelled.
--     site_code = the customer's 10-digit site code (صفحة «شفرتي» في
--     المتجر) — filled in the LAST step, after Ahmad confirms the
--     payment. bank_needed = true when the customer picked Bank of
--     Palestine (the bot does NOT invent a bank account number — Ahmad
--     sends it himself on WhatsApp).
--
-- HONEST LIMIT — read this before changing anything:
--   • The bot NEVER verifies a payment. It only confirms a receipt
--     photo was received; Ahmad confirms the payment with one tap in
--     the control panel (POST /purchases/:id/confirm), and only then
--     does the bot tell the customer «تم تأكيد الدفع ✅».
--
-- SECURITY — read this before changing anything:
--   • The dashboard page has NO login (Ahmad opens it from his phone), so
--     the anon key is the only credential the service and the page use.
--     bot_purchases allows anon INSERT + SELECT + UPDATE (the service
--     records purchases, the dashboard reads them and confirms them).
--     That means ANYONE who knows the project URL + anon key (both
--     already public in the store bundle) could read the purchases or
--     mark them confirmed. This is the same trust level the store
--     already runs on (stat_events allows anon insert); a
--     password-protected dashboard is a later step, not this update.
--   • The service NEVER writes a full phone number to bot_purchases —
--     only the last 4 digits (sender_mask). The phone_codes table (login
--     codes) is untouched by this file and keeps its own strict rules
--     (RLS with NO policies — RPCs only).
-- ══════════════════════════════════════════════════════════════════════

-- ── bot_purchases ──────────────────────────────────────────────────────
create table if not exists public.bot_purchases (
  id bigint generated always as identity primary key,
  sender_mask text not null,
  book_n int not null default 0,
  book_title text not null default '',
  method text not null default '' check (method in ('jawwal', 'palpay', 'bank', '')),
  status text not null default 'awaiting_transfer'
    check (status in ('awaiting_transfer', 'awaiting_receipt', 'awaiting_confirm', 'awaiting_code', 'done', 'cancelled')),
  site_code text,
  bank_needed boolean not null default false,
  created_at timestamptz not null default now()
);

-- Purchases list: newest first + "awaiting confirmation" counter.
create index if not exists bot_purchases_created_idx
  on public.bot_purchases (created_at desc);
create index if not exists bot_purchases_status_created_idx
  on public.bot_purchases (status, created_at desc);

alter table public.bot_purchases enable row level security;

drop policy if exists bot_purchases_insert_anon on public.bot_purchases;
create policy bot_purchases_insert_anon
  on public.bot_purchases for insert to anon
  with check (true);

drop policy if exists bot_purchases_select_anon on public.bot_purchases;
create policy bot_purchases_select_anon
  on public.bot_purchases for select to anon
  using (true);

drop policy if exists bot_purchases_update_anon on public.bot_purchases;
create policy bot_purchases_update_anon
  on public.bot_purchases for update to anon
  using (true)
  with check (true);

grant select, insert, update on public.bot_purchases to anon;
grant usage, select on sequence public.bot_purchases_id_seq to anon;

-- ── Sanity checks (run after this file; expect: 0 / 0) ────────────────
-- select count(*) from public.bot_purchases;
-- select count(*) from public.bot_purchases where status = 'awaiting_confirm';
