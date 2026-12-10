-- =====================================================================
--  StudyBalance — схема базы Supabase.
--  Как применить: Supabase → SQL Editor → вставить весь файл → Run.
--  Файл можно запускать повторно: он ничего не сломает.
-- =====================================================================

-- ---------- Сессии: всё, что считается в балансе ----------
-- kind:
--   study  — учёба (пополняет баланс: минуты × ratio)
--   play   — игра / YouTube / TikTok (тратит баланс 1:1)
--   rest   — нейтральный отдых (не тратит и не пополняет, только статистика)
--   adjust — ручная поправка баланса на bonus_min минут (+ или −)
create table if not exists public.sessions (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null default auth.uid() references auth.users(id) on delete cascade,
  kind         text not null check (kind in ('study', 'play', 'rest', 'adjust')),
  label        text not null default '',          -- предмет / игра / «YouTube»
  source       text not null default 'manual',    -- manual = кнопка на сайте, agent = программа на ПК
  started_at   timestamptz not null default now(),
  ended_at     timestamptz,                       -- null = сессия идёт сейчас
  planned_end  timestamptz,                       -- учёба: после этого времени не засчитывается (конец помодоро или лимит)
  heartbeat_at timestamptz,                       -- агент: «я ещё жив». Если давно не обновлялся — сессия считается оборванной
  ratio        numeric not null default 1,        -- учёба: сколько минут игры даёт 1 минута учёбы (запоминается на момент старта)
  bonus_pct    numeric not null default 0,        -- помодоро: бонус в % за полностью досиженный фокус
  bonus_min    numeric not null default 0,        -- adjust: сколько минут добавить/убрать
  note         text not null default '',
  deleted      boolean not null default false,    -- мягкое удаление, чтобы другие устройства узнали об удалении
  updated_at   timestamptz not null default now()
);

create index if not exists sessions_user_updated on public.sessions (user_id, updated_at);

-- ---------- Профиль: настройки + общее состояние (помодоро) ----------
create table if not exists public.profiles (
  user_id    uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  settings   jsonb not null default '{}'::jsonb,
  state      jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- ---------- updated_at обновляется сам при любой правке ----------
create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

drop trigger if exists sessions_touch on public.sessions;
create trigger sessions_touch before insert or update on public.sessions
  for each row execute function public.touch_updated_at();

drop trigger if exists profiles_touch on public.profiles;
create trigger profiles_touch before insert or update on public.profiles
  for each row execute function public.touch_updated_at();

-- ---------- Доступ для залогиненных (в новых проектах Supabase не выдаётся сам) ----------
grant select, insert, update, delete on public.sessions to authenticated;
grant select, insert, update, delete on public.profiles to authenticated;

-- ---------- Доступ: каждый видит только свои строки ----------
alter table public.sessions enable row level security;
alter table public.profiles enable row level security;

drop policy if exists "own sessions" on public.sessions;
create policy "own sessions" on public.sessions
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

drop policy if exists "own profile" on public.profiles;
create policy "own profile" on public.profiles
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());
