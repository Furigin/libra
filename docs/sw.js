// =====================================================================
//  Service worker: нужен, чтобы сайт ставился как приложение и открывался без сети.
//  Стратегия «сначала сеть»: всегда берём свежую версию, кэш — только если сети нет.
//  Поэтому после обновления сайта на GitHub Pages ничего чистить вручную не надо.
// =====================================================================
const CACHE = 'studybalance-v1';
const FILES = ['./', 'index.html', 'style.css', 'config.js', 'js/app.js', 'js/core.js', 'js/store.js',
  'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Запросы к Supabase и чужим сайтам не трогаем
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true })),
  );
});

// Нажатие на уведомление — открыть сайт
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then((list) => {
    if (list[0]) return list[0].focus();
    return self.clients.openWindow('./');
  }));
});
