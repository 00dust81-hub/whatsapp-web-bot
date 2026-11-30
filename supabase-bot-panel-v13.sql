-- ══════════════════════════════════════════════════════════════════════
-- Bot appointments — Supabase SQL (v1.3.0)
-- متجر د. صلاح زعرب — طلبات حجز موعد مع د. صلاح زعرب
-- ══════════════════════════════════════════════════════════════════════
-- HOW TO RUN: Supabase Dashboard → SQL Editor → paste this whole file →
-- Run. Run it once; it is safe to run again (IF NOT EXISTS / OR REPLACE /
-- DROP POLICY IF EXISTS / ON CONFLICT DO NOTHING).
--
-- WHAT IT CREATES:
--   • table public.bot_appointments — one row per appointment request.
--     sender_mask holds ONLY the last 4 digits of the customer's number —
--     a full phone number is NEVER stored here. name = the name the
--     customer gave, day = their preferred day (free text, e.g. السبت).
--     status 'new' (just recorded) or 'contacted' (Ahmad called them).
--     The bot NEVER confirms an appointment — it only records the
--     request, and Ahmad confirms the time after contacting the customer.
--
-- SECURITY — read this before changing anything:
--   • The dashboard page has NO login (Ahmad opens it from his phone), so
--     the anon key is the only credential the service and the page use.
--     bot_appointments allows anon INSERT + SELECT + UPDATE (the service
--     records requests, the dashboard reads them and marks them
--     contacted). That means ANYONE who knows the project URL + anon key
--     (both already public in the store bundle) could read the requests
--     or mark them contacted. This is the same trust level the store
--     already runs on (stat_events allows anon insert); a
--     password-protected dashboard is a later step, not this update.
--   • The service NEVER writes a full phone number to bot_appointments —
--     only the last 4 digits (sender_mask). The phone_codes table (login
--     codes) is untouched by this file and keeps its own strict rules
--     (RLS with NO policies — RPCs only).
-- ══════════════════════════════════════════════════════════════════════

-- ── bot_appointments ───────────────────────────────────────────────────
create table if not exists public.bot_appointments (
  id bigint generated always as identity primary key,
  sender_mask text not null,
  name text not null default '',
  day text not null default '',
  status text not null default 'new' check (status in ('new', 'contacted')),
  created_at timestamptz not null default now()
);

-- Appointments list: newest first + "new requests" counter.
create index if not exists bot_appointments_created_idx
  on public.bot_appointments (created_at desc);
create index if not exists bot_appointments_status_created_idx
  on public.bot_appointments (status, created_at desc);

alter table public.bot_appointments enable row level security;

drop policy if exists bot_appointments_insert_anon on public.bot_appointments;
create policy bot_appointments_insert_anon
  on public.bot_appointments for insert to anon
  with check (true);

drop policy if exists bot_appointments_select_anon on public.bot_appointments;
create policy bot_appointments_select_anon
  on public.bot_appointments for select to anon
  using (true);

drop policy if exists bot_appointments_update_anon on public.bot_appointments;
create policy bot_appointments_update_anon
  on public.bot_appointments for update to anon
  using (true)
  with check (true);

grant select, insert, update on public.bot_appointments to anon;
grant usage, select on sequence public.bot_appointments_id_seq to anon;

-- ── Sanity checks (run after this file; expect: 0 / 0) ────────────────
-- select count(*) from public.bot_appointments;
-- select count(*) from public.bot_appointments where status = 'new';
