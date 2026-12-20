-- جدول حفظ جلسة الواتساب (بيستخدمه WA_AUTH_STORE=supabase)
create table if not exists public.wa_auth (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

alter table public.wa_auth enable row level security;
-- مفيش policies: service_role بس هو اللي بيوصل، وده بيتخطى RLS
