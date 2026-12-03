-- ════════════════════════════════════════════════════════════════════
-- الدفع عبر جوال بي (v1.5.14) — جدول دفعات Jawwal Pay
-- التنفيذ: Supabase → SQL Editor → الصق هذا الملف كاملاً → Run.
-- ────────────────────────────────────────────────────────────────────
-- • الكتابة: مفتاح الخدمة فقط (خادم البوت يسجّل الدفعة عند التأكيد).
--   لا سياسات لـ anon/authenticated إطلاقاً → RLS يمنعهم من الكتابة
--   والقراءة معاً؛ مفتاح الخدمة يتجاوز RLS.
-- • القراءة (المدير): RPC أمني بنفس نمط اللوحة (admin_check بهاش
--   حساب المدير المركزي) — لا قراءة مباشرة من العميل أبداً.
-- • لا أسرار في هذا الملف: بيانات MaalCards في Render env فقط.
-- ════════════════════════════════════════════════════════════════════

create table if not exists public.jawwal_payments (
  id bigint generated always as identity primary key,
  cor_invoice_id text not null unique,
  jawwal_ref text not null default '',
  mobile text not null,
  book_slug text not null default '',
  book_title text not null default '',
  amount numeric(10, 2) not null default 0,
  currency text not null default 'ILS',
  status text not null default 'confirmed',
  confirmed_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

alter table public.jawwal_payments enable row level security;

-- لا سياسات لـ anon/authenticated عمداً: أي قراءة/كتابة مباشرة من
-- العميل مرفوضة. الخادم يكتب بمفتاح الخدمة (يتجاوز RLS)، والمدير
-- يقرأ عبر الـ RPC أدناه فقط.
-- (إن وُجدت سياسات قديمة على الجدول من تجربة سابقة، احذفها أولاً:
--  drop policy if exists "jawwal_payments_anon_read" on public.jawwal_payments;
--  drop policy if exists "jawwal_payments_auth_read" on public.jawwal_payments;)

create index if not exists jawwal_payments_confirmed_at_idx
  on public.jawwal_payments (confirmed_at desc);
create index if not exists jawwal_payments_mobile_idx
  on public.jawwal_payments (mobile);

-- ── قراءة المدير: أحدث الدفعات (نفس نمط admin_affiliates_list) ──
create or replace function public.admin_jawwal_payments(
  p_login_id text, p_password_hash text, p_limit int default 50)
returns jsonb
language sql
security definer
set search_path = public
as $$
  select case when public.admin_check(p_login_id, p_password_hash) then
    coalesce((select jsonb_agg(to_jsonb(j) order by j.confirmed_at desc)
              from (select * from public.jawwal_payments
                    order by confirmed_at desc
                    limit greatest(1, least(coalesce(p_limit, 50), 200))) j),
             '[]'::jsonb)
  else jsonb_build_object('ok', false, 'error', 'not_admin') end;
$$;

-- ── عدد دفعات جوال بي (لبطاقة العدّاد في اللوحة) ──
create or replace function public.admin_jawwal_payments_count(
  p_login_id text, p_password_hash text)
returns jsonb
language sql
security definer
set search_path = public
as $$
  select case when public.admin_check(p_login_id, p_password_hash) then
    jsonb_build_object(
      'ok', true,
      'count', (select count(*) from public.jawwal_payments),
      'total', (select coalesce(sum(amount), 0) from public.jawwal_payments),
      'currency', 'ILS')
  else jsonb_build_object('ok', false, 'error', 'not_admin') end;
$$;
