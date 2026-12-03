-- ══════════════════════════════════════════════════════════════════════
-- Bot customer codes — Supabase SQL (v1.5.7 «البوت الاحترافي»)
-- متجر د. صلاح زعرب — شفرة العميل التلقائية (10 أرقام)
-- ══════════════════════════════════════════════════════════════════════
-- HOW TO RUN: Supabase Dashboard → SQL Editor → paste this whole file → Run.
-- Run it once; safe to run again (IF NOT EXISTS).
--
-- WHAT IT CREATES:
--   • table public.bot_customer_codes — one row per WhatsApp customer.
--     phone_hash = SHA-256 of the customer's phone digits (the full phone
--     number is NEVER stored — same rule as bot_purchases.sender_mask).
--     code = the customer's permanent 10-digit store code, generated
--     deterministically from the phone by the bot (SHA-256 → 10 digits),
--     sent automatically with the first reply, once only.
--     The code is a valid store code: any 10 digits can be adopted on the
--     store's «شفرتي» page (setDeviceCode), store orders carry it as
--     buyerCode, and the admin CodeCheck finds those orders.
--
-- SECURITY:
--   • RLS enabled with NO policies — only the service-role key (Render env)
--     can read/write, exactly like phone_codes. The anon key gets nothing.
-- ══════════════════════════════════════════════════════════════════════

create table if not exists public.bot_customer_codes (
  phone_hash text primary key,
  code text not null unique,
  created_at timestamptz not null default now()
);

alter table public.bot_customer_codes enable row level security;
-- (no policies on purpose — service role only)
