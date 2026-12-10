"""Мини-клиент Supabase через обычный HTTP (без лишних библиотек).

Вход по почте и паролю из .env, токен сам обновляется.
"""
import time

import requests


class SupaError(Exception):
    pass


class Supa:
    def __init__(self, url: str, key: str, email: str, password: str):
        self.url = url.rstrip("/")
        self.key = key
        self.email = email
        self.password = password
        self.token = None
        self.refresh_token = None
        self.expires_at = 0.0
        self.user_id = None
        self.http = requests.Session()

    # ---------- вход ----------
    def _auth_request(self, grant: str, body: dict):
        r = self.http.post(f"{self.url}/auth/v1/token", params={"grant_type": grant},
                           headers={"apikey": self.key}, json=body, timeout=15)
        if r.status_code != 200:
            raise SupaError(f"вход не удался ({r.status_code}): {r.text[:200]}")
        data = r.json()
        self.token = data["access_token"]
        self.refresh_token = data["refresh_token"]
        self.expires_at = time.time() + data.get("expires_in", 3600)
        self.user_id = data["user"]["id"]

    def ensure_auth(self):
        if self.token and time.time() < self.expires_at - 120:
            return
        if self.refresh_token:
            try:
                self._auth_request("refresh_token", {"refresh_token": self.refresh_token})
                return
            except SupaError:
                pass  # не вышло обновить — входим заново по паролю
        self._auth_request("password", {"email": self.email, "password": self.password})

    # ---------- запросы к таблицам ----------
    def _rest(self, method: str, table: str, params=None, json=None, prefer: str | None = None):
        self.ensure_auth()
        headers = {"apikey": self.key, "Authorization": f"Bearer {self.token}"}
        if prefer:
            headers["Prefer"] = prefer
        r = self.http.request(method, f"{self.url}/rest/v1/{table}", params=params, json=json,
                              headers=headers, timeout=15)
        if r.status_code >= 400:
            raise SupaError(f"{method} {table}: {r.status_code} {r.text[:200]}")
        return r.json() if r.text else None

    def upsert_sessions(self, rows: list[dict]):
        """Создать или обновить строки по id (повторная отправка безопасна)."""
        if rows:
            for row in rows:
                row["user_id"] = self.user_id
            self._rest("POST", "sessions", json=rows, prefer="resolution=merge-duplicates,return=minimal")

    def fetch_sessions(self, since_iso: str | None) -> list[dict]:
        """Все сессии, изменённые с since_iso (или вообще все), страницами по 1000."""
        out, offset = [], 0
        while True:
            params = {"select": "*", "order": "updated_at.asc", "limit": 1000, "offset": offset}
            if since_iso:
                params["updated_at"] = f"gte.{since_iso}"
            page = self._rest("GET", "sessions", params=params)
            out.extend(page)
            if len(page) < 1000:
                return out
            offset += 1000

    def fetch_profile(self) -> dict:
        rows = self._rest("GET", "profiles", params={"select": "*"})
        return rows[0] if rows else {}
