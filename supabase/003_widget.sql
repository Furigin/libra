-- =====================================================================
--  StudyBalance — данные для виджета iPhone (Scriptable).
--  Виджет шлёт POST на /rest/v1/rpc/phone_status с тем же секретным кодом,
--  что и автоматизации «Команд», и сам считает баланс из сессий.
--  Применить: Supabase → SQL Editor → вставить файл → Run. Можно запускать повторно.
-- =====================================================================
create or replace function public.phone_status(s text)
returns json
language plpgsql
security definer            -- работает без входа, но только с верным секретным кодом
set search_path = public
as $$
declare
  uid uuid;
begin
  if s is null or length(s) < 16 then
    raise exception 'bad secret';
  end if;
  select user_id into uid from profiles where phone_secret = s;
  if uid is null then
    raise exception 'bad secret';
  end if;

  return json_build_object(
    'settings', (select settings from profiles where user_id = uid),
    'state',    (select state from profiles where user_id = uid),
    'sessions', coalesce((
      select json_agg(json_build_object(
        'kind', kind, 'label', label, 'source', source,
        'started_at', started_at, 'ended_at', ended_at, 'planned_end', planned_end,
        'heartbeat_at', heartbeat_at, 'ratio', ratio, 'bonus_pct', bonus_pct, 'bonus_min', bonus_min))
      from sessions where user_id = uid and not deleted), '[]'::json)
  );
end $$;

revoke all on function public.phone_status(text) from public;
grant execute on function public.phone_status(text) to anon, authenticated;
