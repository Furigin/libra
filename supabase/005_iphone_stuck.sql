-- =====================================================================
--  StudyBalance — застрявшие сессии iPhone.
--  Если экран заблокировать прямо в приложении, «Команды» не присылают «закрыто»,
--  и раньше каждая такая игра записывалась как 2 часа. Теперь — 30 минут.
--  Применить: Supabase → SQL Editor → вставить файл → Run. Можно запускать повторно.
-- =====================================================================
-- s   — секретный код
-- e   — 'open' (приложение открыто) или 'close' (закрыто)
-- app — название в истории. Для учёбы: если есть предмет с таким же названием, берётся его коэффициент
-- k   — 'play' (игра, тратит баланс) или 'study' (учёба, пополняет)
create or replace function public.phone_event(s text, e text, app text default 'iPhone', k text default 'play')
returns text
language plpgsql
security definer            -- работает без входа, но только с верным секретным кодом
set search_path = public
as $$
declare
  uid        uuid;
  v_settings jsonb;
  v_kind     text := lower(coalesce(nullif(trim(k), ''), 'play'));
  v_label    text := coalesce(nullif(trim(app), ''), 'iPhone');
  v_ratio    numeric := 1;
  v_cap      interval := interval '2 hours';
begin
  if s is null or length(s) < 16 then
    raise exception 'bad secret';
  end if;
  select user_id, settings into uid, v_settings from profiles where phone_secret = s;
  if uid is null then
    raise exception 'bad secret';
  end if;
  if v_kind not in ('play', 'study') then
    raise exception 'k must be play or study';
  end if;

  -- Закрываем всё, что было открыто с телефона (переход между приложениями).
  -- Игра, у которой «закрыто» не пришло за 2 часа (заблокировал экран, сел телефон), — засчитываем 30 минут:
  -- сколько было на самом деле, узнать нельзя. Пришло вовремя — засчитываем всё.
  update sessions
     set ended_at = case when kind = 'play' and now() > planned_end then started_at + interval '30 minutes'
                         else least(now(), coalesce(planned_end, now())) end,
         planned_end = case when kind = 'play' and now() > planned_end then started_at + interval '30 minutes'
                            else planned_end end
   where user_id = uid and source = 'phone' and ended_at is null and not deleted;
  if e = 'open' then
    if v_kind = 'study' then
      -- Коэффициент: предмет с таким же названием → первый предмет → 2
      v_ratio := coalesce(
        (select (x->>'ratio')::numeric from jsonb_array_elements(coalesce(v_settings->'subjects', '[]'::jsonb)) x
          where lower(x->>'name') = lower(v_label) limit 1),
        (v_settings->'subjects'->0->>'ratio')::numeric,
        2);
      -- Учёба без помодоро засчитывается не дольше maxStudyMin (как на сайте)
      v_cap := make_interval(mins => coalesce((v_settings->>'maxStudyMin')::int, 120));
    end if;
    insert into sessions (user_id, kind, label, source, started_at, planned_end, ratio)
    values (uid, v_kind, v_label, 'phone', now(), now() + v_cap, v_ratio);
    return 'StudyBalance: ' || case when v_kind = 'study' then 'учёба ' else 'засекаю ' end || v_label;
  elsif e = 'close' then
    return 'StudyBalance: остановлено';
  else
    raise exception 'e must be open or close';
  end if;
end $$;

revoke all on function public.phone_event(text, text, text, text) from public;
grant execute on function public.phone_event(text, text, text, text) to anon, authenticated;

-- Уже записанные застрявшие игры: было ровно 2 часа, стало 30 минут.
-- Вернуть обратно можно по пометке в note: started_at + 2 часа.
update public.sessions
   set ended_at = started_at + interval '30 minutes',
       planned_end = started_at + interval '30 minutes',
       note = 'не пришло «закрыто»: было 2 ч, засчитано 30 мин'
 where source = 'phone' and kind = 'play' and not deleted
   and planned_end - started_at = interval '2 hours'
   and planned_end < now()
   and (ended_at is null or ended_at >= planned_end);