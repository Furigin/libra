-- =====================================================================
--  StudyBalance — автоучёт приложений iPhone через «Команды».
--  Автоматизация на iPhone «приложение открыто / закрыто» шлёт POST на
--  /rest/v1/rpc/phone_event с секретным кодом. Пароль от аккаунта телефону не нужен.
--  Применить: Supabase → SQL Editor → вставить файл → Run. Можно запускать повторно.
-- =====================================================================

-- Секретный код для iPhone (создаётся на сайте: Настройки → iPhone)
alter table public.profiles add column if not exists phone_secret text unique;

-- s   — секретный код
-- e   — 'open' (приложение открыто) или 'close' (закрыто)
-- app — что показывать в истории (по умолчанию «iPhone»)
create or replace function public.phone_event(s text, e text, app text default 'iPhone')
returns text
language plpgsql
security definer            -- работает без входа, но только с верным секретным кодом
set search_path = public
as $$
declare
  uid   uuid;
  v_label text := coalesce(nullif(trim(app), ''), 'iPhone');
begin
  if s is null or length(s) < 16 then
    raise exception 'bad secret';
  end if;
  select user_id into uid from profiles where phone_secret = s;
  if uid is null then
    raise exception 'bad secret';
  end if;

  -- Закрываем всё, что было открыто с телефона (переход между приложениями).
  -- Дольше planned_end не засчитываем — это страховка, если «закрыто» не сработало.
  update sessions
     set ended_at = least(now(), coalesce(planned_end, now()))
   where user_id = uid and source = 'phone' and ended_at is null and not deleted;

  if e = 'open' then
    insert into sessions (user_id, kind, label, source, started_at, planned_end)
    values (uid, 'play', v_label, 'phone', now(), now() + interval '2 hours');
    return 'StudyBalance: засекаю ' || v_label;
  elsif e = 'close' then
    return 'StudyBalance: остановлено';
  else
    raise exception 'e must be open or close';
  end if;
end $$;

revoke all on function public.phone_event(text, text, text) from public;
grant execute on function public.phone_event(text, text, text) to anon, authenticated;
