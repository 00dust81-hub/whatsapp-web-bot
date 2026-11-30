-- ══════════════════════════════════════════════════════════════════════
-- Bot control panel — Supabase SQL (v1.2.0)
-- متجر د. صلاح زعرب — لوحة تحكم بوت الواتساب
-- ══════════════════════════════════════════════════════════════════════
-- HOW TO RUN: Supabase Dashboard → SQL Editor → paste this whole file →
-- Run. Run it once; it is safe to run again (IF NOT EXISTS / OR REPLACE /
-- DROP POLICY IF EXISTS / ON CONFLICT DO NOTHING).
--
-- WHAT IT CREATES:
--   • table public.bot_messages — one row per logged message (incoming
--     customer message or bot reply). sender_mask holds ONLY the last 4
--     digits of the customer's number — a full phone number is NEVER
--     stored here. direction 'in' (customer) / 'out' (bot). type 'text' /
--     'image' (a photo — most likely a payment receipt) / 'other'.
--   • table public.bot_settings — a single row (id = 1): paused flag and
--     the bot's replies config (jsonb, null = use replies.json from the
--     repo). The service reads it on boot and every 60 seconds.
--
-- SECURITY — read this before changing anything:
--   • The dashboard page has NO login (Ahmad opens it from his phone), so
--     the anon key is the only credential the service and the page use.
--     bot_messages allows anon INSERT + SELECT (the service logs, the
--     dashboard reads). bot_settings allows anon SELECT + INSERT + UPDATE
--     (pause/resume/train from the dashboard). That means ANYONE who knows
--     the project URL + anon key (both already public in the store bundle)
--     could pause the bot or change its replies. This is the same trust
--     level the store already runs on (stat_events allows anon insert);
--     a password-protected dashboard is a later step, not this update.
--   • The service NEVER writes a full phone number to bot_messages —
--     only the last 4 digits (sender_mask). The phone_codes table (login
--     codes) is untouched by this file and keeps its own strict rules
--     (RLS with NO policies — RPCs only).
-- ══════════════════════════════════════════════════════════════════════

-- ── bot_messages ───────────────────────────────────────────────────────
create table if not exists public.bot_messages (
  id bigint generated always as identity primary key,
  sender_mask text not null,
  direction text not null check (direction in ('in', 'out')),
  type text not null check (type in ('text', 'image', 'other')),
  text text not null default '',
  created_at timestamptz not null default now()
);

-- Conversations list: newest message per customer first.
create index if not exists bot_messages_sender_created_idx
  on public.bot_messages (sender_mask, created_at desc);
-- "Messages today" counter + latest-first listing.
create index if not exists bot_messages_created_idx
  on public.bot_messages (created_at desc);

alter table public.bot_messages enable row level security;

drop policy if exists bot_messages_insert_anon on public.bot_messages;
create policy bot_messages_insert_anon
  on public.bot_messages for insert to anon
  with check (true);

drop policy if exists bot_messages_select_anon on public.bot_messages;
create policy bot_messages_select_anon
  on public.bot_messages for select to anon
  using (true);

grant select, insert on public.bot_messages to anon;
grant usage, select on sequence public.bot_messages_id_seq to anon;

-- ── bot_settings ───────────────────────────────────────────────────────
create table if not exists public.bot_settings (
  id int primary key,
  paused boolean not null default false,
  replies jsonb,
  updated_at timestamptz not null default now()
);

alter table public.bot_settings enable row level security;

drop policy if exists bot_settings_select_anon on public.bot_settings;
create policy bot_settings_select_anon
  on public.bot_settings for select to anon
  using (true);

drop policy if exists bot_settings_insert_anon on public.bot_settings;
create policy bot_settings_insert_anon
  on public.bot_settings for insert to anon
  with check (true);

drop policy if exists bot_settings_update_anon on public.bot_settings;
create policy bot_settings_update_anon
  on public.bot_settings for update to anon
  using (true)
  with check (true);

grant select, insert, update on public.bot_settings to anon;

-- The single settings row the service reads (id = 1). Created once.
insert into public.bot_settings (id, paused, replies)
  values (1, false, null)
  on conflict (id) do nothing;

-- ── Sanity checks (run after this file; expect: 0 / 0 / f) ─────────────
-- select count(*) from public.bot_messages;
-- select count(*) from public.bot_settings;
-- select paused from public.bot_settings where id = 1;
