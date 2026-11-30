-- ══════════════════════════════════════════════════════════════════════
-- Bot maintenance tickets — Supabase SQL (v1.4.0 «النسخة الجبارة»)
-- متجر د. صلاح زعرب — تذاكر صيانة المتجر من بوت واتساب (🔧 الصيانة)
-- ══════════════════════════════════════════════════════════════════════
-- HOW TO RUN: Supabase Dashboard → SQL Editor → paste this whole file →
-- Run. Run it once; it is safe to run again (IF NOT EXISTS / OR REPLACE /
-- DROP POLICY IF EXISTS / ON CONFLICT DO NOTHING).
--
-- WHAT IT CREATES:
--   • table public.bot_maintenance — one row per maintenance ticket.
--     sender_mask holds ONLY the last 4 digits of the customer's number —
--     a full phone number is NEVER stored here. code = the customer's
--     10-digit site code (صفحة «شفرتي» في المتجر) — the bot asks for it
--     when the customer reports a problem. problem = the problem in the
--     customer's own words. status 'new' (waiting for Ahmad) or 'fixed'
--     (Ahmad fixed it and the bot told the customer «تم الإصلاح ✅»).
--
-- HONEST LIMIT — read this before changing anything:
--   • The bot NEVER claims it fixed anything itself or verified an
--     account. Only Ahmad fixes and verifies; the bot only delivers
--     Ahmad's fix message after he presses «✅ تم الإصلاح» in the
--     control panel (POST /maintenance/:id/fixed).
--
-- SECURITY — read this before changing anything:
--   • The dashboard page has NO login (Ahmad opens it from his phone), so
--     the anon key is the only credential the service and the page use.
--     bot_maintenance allows anon INSERT + SELECT + UPDATE (the service
--     records tickets, the dashboard reads them and marks them fixed).
--     That means ANYONE who knows the project URL + anon key (both
--     already public in the store bundle) could read the tickets or mark
--     them fixed. This is the same trust level the store already runs
--     on (stat_events allows anon insert); a password-protected
--     dashboard is a later step, not this update.
--   • The service NEVER writes a full phone number to bot_maintenance —
--     only the last 4 digits (sender_mask). The phone_codes table (login
--     codes) is untouched by this file and keeps its own strict rules
--     (RLS with NO policies — RPCs only).
-- ══════════════════════════════════════════════════════════════════════

-- ── bot_maintenance ────────────────────────────────────────────────────
create table if not exists public.bot_maintenance (
  id bigint generated always as identity primary key,
  sender_mask text not null,
  code text not null default '',
  problem text not null default '',
  status text not null default 'new' check (status in ('new', 'fixed')),
  created_at timestamptz not null default now()
);

-- Tickets list: newest first + "new tickets" counter.
create index if not exists bot_maintenance_created_idx
  on public.bot_maintenance (created_at desc);
create index if not exists bot_maintenance_status_created_idx
  on public.bot_maintenance (status, created_at desc);

alter table public.bot_maintenance enable row level security;

drop policy if exists bot_maintenance_insert_anon on public.bot_maintenance;
create policy bot_maintenance_insert_anon
  on public.bot_maintenance for insert to anon
  with check (true);

drop policy if exists bot_maintenance_select_anon on public.bot_maintenance;
create policy bot_maintenance_select_anon
  on public.bot_maintenance for select to anon
  using (true);

drop policy if exists bot_maintenance_update_anon on public.bot_maintenance;
create policy bot_maintenance_update_anon
  on public.bot_maintenance for update to anon
  using (true)
  with check (true);

grant select, insert, update on public.bot_maintenance to anon;
grant usage, select on sequence public.bot_maintenance_id_seq to anon;

-- ── Sanity checks (run after this file; expect: 0 / 0) ────────────────
-- select count(*) from public.bot_maintenance;
-- select count(*) from public.bot_maintenance where status = 'new';
