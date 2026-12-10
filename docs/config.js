// =====================================================================
//  Настройка облака (Supabase). Пока пусто — сайт работает в локальном режиме
//  (данные только в этом браузере, без синхронизации и без программы-агента).
//
//  Где взять: Supabase → твой проект → Project Settings → API (или кнопка Connect)
//    SUPABASE_URL — Project URL, вида https://abcdefgh.supabase.co
//    SUPABASE_KEY — publishable key (sb_publishable_...) или старый «anon public» key
//
//  Этот ключ МОЖНО класть в публичный репозиторий: он открытый по задумке,
//  данные защищены правилами доступа (row level security) из supabase/schema.sql.
//  НИКОГДА не клади сюда service_role / secret key.
// =====================================================================
export const SUPABASE_URL = 'https://lfvzeodmaxeexoiblbug.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_W4v-EeiknfkPXLZVlLi_Gg_Qfc4p9hb';
