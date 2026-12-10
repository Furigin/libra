// =====================================================================
//  store.js — где лежат данные.
//   local — только в этом браузере (localStorage). Работает без интернета и без аккаунта.
//   cloud — Supabase: сайт на телефоне, сайт на ПК и программа-агент видят одно и то же.
//  В облачном режиме всё тоже сначала пишется локально, а потом отправляется на сервер,
//  так что без интернета ничего не теряется — отправится, когда сеть появится.
// =====================================================================

import { SUPABASE_URL, SUPABASE_KEY } from '../config.js';

const LS = 'studybalance.';
const load = (k, def) => { try { return JSON.parse(localStorage.getItem(LS + k)) ?? def; } catch { return def; } };
const save = (k, v) => localStorage.setItem(LS + k, JSON.stringify(v));

// Все колонки таблицы sessions — каждая строка уходит на сервер полной,
// иначе Supabase подставит null в пропущенные поля.
const SESSION_DEFAULTS = {
  kind: 'study', label: '', source: 'manual', started_at: null, ended_at: null,
  planned_end: null, heartbeat_at: null, ratio: 1, bonus_pct: 0, bonus_min: 0,
  note: '', deleted: false,
};

export const cloudConfigured = Boolean(SUPABASE_URL && SUPABASE_KEY);
export { SUPABASE_URL, SUPABASE_KEY };

export class Store {
  constructor() {
    this.sessions = new Map();          // id -> строка сессии
    this.profile = { settings: {}, state: {}, updated_at: null };
    this.client = null;                 // клиент Supabase
    this.user = null;
    this.status = 'local';              // local | online | offline | login
    this.onChange = () => {};
    this._syncing = false;
  }

  // Режим: облако, если оно настроено и пользователь не выбрал «без аккаунта»
  get mode() { return cloudConfigured && !load('forceLocal', false) ? 'cloud' : 'local'; }
  get list() { return [...this.sessions.values()]; }
  // Ключ кэша: у каждого аккаунта свой, у локального режима свой
  get cacheKey() { return this.mode === 'cloud' ? `cache.${this.user?.id}` : 'local'; }

  async init() {
    if (this.mode === 'local') {
      this._loadCache();
      this.status = 'local';
      return;
    }
    // Библиотеку Supabase грузим только если она нужна (локальный режим работает офлайн)
    const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
    this.client = createClient(SUPABASE_URL, SUPABASE_KEY);
    const { data } = await this.client.auth.getSession();
    this.user = data.session?.user ?? null;
    this.client.auth.onAuthStateChange((_event, session) => {
      const changed = (session?.user?.id ?? null) !== (this.user?.id ?? null);
      this.user = session?.user ?? null;
      // Supabase просит не вызывать другие его методы прямо внутри этого колбэка — откладываем
      if (changed) setTimeout(() => { this._loadCache(); this.status = this.user ? 'online' : 'login'; this.onChange(); this.sync(); }, 0);
    });
    if (!this.user) { this.status = 'login'; return; }
    this._loadCache();
    this.status = 'online';
  }

  // ---------- кэш в браузере ----------
  _loadCache() {
    const c = load(this.cacheKey, null);
    this.sessions = new Map((c?.sessions || []).map((s) => [s.id, s]));
    this.profile = c?.profile || { settings: {}, state: {}, updated_at: null };
    this.lastSync = c?.lastSync || null;
    this.pending = c?.pending || {};            // id -> строка, ещё не отправленная на сервер
    this.profilePending = c?.profilePending || false;
  }
  _saveCache() {
    save(this.cacheKey, {
      sessions: this.list, profile: this.profile, lastSync: this.lastSync,
      pending: this.pending, profilePending: this.profilePending,
    });
  }

  // ---------- запись ----------
  async saveSession(row) {
    const full = { ...SESSION_DEFAULTS, ...row, updated_at: new Date().toISOString() };
    if (this.mode === 'cloud' && this.user) full.user_id = this.user.id;
    this.sessions.set(full.id, full);
    if (this.mode === 'cloud') this.pending[full.id] = full;
    this._saveCache();
    this.onChange();
    if (this.mode === 'cloud') this.sync();
  }

  async saveProfile() {
    this.profile.updated_at = new Date().toISOString();
    if (this.mode === 'cloud') this.profilePending = true;
    this._saveCache();
    this.onChange();
    if (this.mode === 'cloud') this.sync();
  }

  // ---------- синхронизация с Supabase ----------
  // Сначала отправляем своё, потом забираем изменения (в т.ч. от агента на ПК).
  async sync() {
    if (this.mode !== 'cloud' || !this.user || this._syncing) return;
    this._syncing = true;
    try {
      await this._push();
      await this._pull();
      this.status = 'online';
    } catch (e) {
      console.warn('sync failed', e);
      this.status = 'offline';
    } finally {
      this._syncing = false;
      this._saveCache();
      this.onChange();
    }
  }

  async _push() {
    const rows = Object.values(this.pending);
    if (rows.length) {
      const { error } = await this.client.from('sessions').upsert(rows);
      if (error) throw error;
      for (const r of rows) if (this.pending[r.id] === r) delete this.pending[r.id];
    }
    if (this.profilePending) {
      const { error } = await this.client.from('profiles').upsert({
        user_id: this.user.id, settings: this.profile.settings, state: this.profile.state,
      });
      if (error) throw error;
      this.profilePending = false;
    }
  }

  async _pull() {
    // Берём всё, что изменилось с прошлого раза (с запасом 30 с на расхождение часов),
    // страницами по 1000 строк — больше Supabase за раз не отдаёт.
    const since = this.lastSync ? new Date(Date.parse(this.lastSync) - 30_000).toISOString() : null;
    let maxSeen = this.lastSync;
    for (let from = 0; ; from += 1000) {
      let q = this.client.from('sessions').select('*').order('updated_at', { ascending: true }).range(from, from + 999);
      if (since) q = q.gte('updated_at', since);
      const { data, error } = await q;
      if (error) throw error;
      for (const row of data) {
        if (!this.pending[row.id]) this.sessions.set(row.id, row); // своё неотправленное не затираем
        if (!maxSeen || row.updated_at > maxSeen) maxSeen = row.updated_at;
      }
      if (data.length < 1000) break;
    }
    this.lastSync = maxSeen;

    const { data: prof, error } = await this.client.from('profiles').select('*').maybeSingle();
    if (error) throw error;
    if (prof && !this.profilePending) this.profile = { settings: prof.settings, state: prof.state, updated_at: prof.updated_at };
    if (prof) this.profile.phone_secret = prof.phone_secret || null;
  }

  // ---------- iPhone: секретный код для автоматизаций «Команд» ----------
  async setPhoneSecret(secret) {
    const { error } = await this.client.from('profiles').upsert({ user_id: this.user.id, phone_secret: secret });
    if (error) throw error;
    this.profile.phone_secret = secret;
    this._saveCache();
    this.onChange();
  }

  // Тот же вызов, что делает iPhone — чтобы проверить, что код рабочий
  async testPhoneEvent(secret) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/phone_event`, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ s: secret, e: 'close' }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(body?.message || `HTTP ${res.status}`);
    return body;
  }

  // ---------- аккаунт ----------
  async signIn(email, password) {
    const { error } = await this.client.auth.signInWithPassword({ email, password });
    if (error) throw error;
  }
  async signUp(email, password) {
    const { data, error } = await this.client.auth.signUp({ email, password });
    if (error) throw error;
    return data.session ? 'ok' : 'confirm'; // confirm — Supabase ждёт подтверждения по почте
  }
  async signOut() { await this.client.auth.signOut(); }

  useLocal(flag) { save('forceLocal', flag); location.reload(); }

  // ---------- экспорт / импорт (резервная копия) ----------
  exportJSON() {
    return JSON.stringify({ version: 1, exported_at: new Date().toISOString(), sessions: this.list, profile: this.profile }, null, 2);
  }
  async importJSON(text) {
    const data = JSON.parse(text);
    if (!Array.isArray(data.sessions)) throw new Error('В файле нет списка sessions');
    for (const s of data.sessions) {
      const row = { ...SESSION_DEFAULTS, ...s };
      delete row.user_id; // при импорте в другой аккаунт id пользователя должен быть свой
      if (this.mode === 'cloud' && this.user) row.user_id = this.user.id;
      this.sessions.set(row.id, row);
      if (this.mode === 'cloud') this.pending[row.id] = row;
    }
    if (data.profile) { this.profile = { ...this.profile, settings: data.profile.settings || {}, state: {} }; this.profilePending = this.mode === 'cloud'; }
    this._saveCache();
    this.onChange();
    this.sync();
  }
}
