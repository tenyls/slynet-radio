// SlyNet Radio — service worker: быстрый запуск и работа оболочки без сети.
// Радиопотоки, каталог станций и внешние сервисы НЕ кэшируются.
//
// Оболочка (index.html) и файлы сборки, на которые она ссылается (assets/*.js, *.css), кэшируются ВМЕСТЕ:
// новая страница попадает в кэш только после того, как скачались все её файлы. Так из кэша никогда не отдаётся
// страница, ссылающаяся на уже удалённые с сервера файлы (из-за этого экран висел на «загружается дольше обычного»).
const CACHE = 'slynet-shell-v5';
const SHELL = 'index.html';

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(['logo.png', 'manifest.webmanifest']).catch(() => {}))
      .then(() => refreshShell().catch(() => {})) // оболочка не скачалась — не страшно, тогда просто сеть
  );
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
  );
  self.clients.claim();
});

// Сеть с ограничением по времени: на iPhone после сна сеть может «висеть» без ошибки — тогда отдаём копию из кэша
function fetchWithTimeout(req, opts, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    fetch(req, opts).then((r) => { clearTimeout(t); resolve(r); }, (err) => { clearTimeout(t); reject(err); });
  });
}

// Это настоящий файл сборки, а не «запасная» страница сайта (Cloudflare на любой неизвестный адрес отдаёт index.html)
function isRealAsset(res, url) {
  if (!res || !res.ok) return false;
  const type = (res.headers.get('content-type') || '').toLowerCase();
  if (/\.(js|mjs|css)$/.test(url.pathname) && type.includes('text/html')) return false;
  return true;
}

// Скачать свежую страницу и все её файлы сборки; в кэш страница кладётся последней — только когда всё скачалось
let refreshing = null;
function refreshShell() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const res = await fetchWithTimeout(new Request('./', { cache: 'no-cache' }), {}, 15000);
    if (!res.ok || !(res.headers.get('content-type') || '').toLowerCase().includes('text/html')) throw new Error('bad shell');
    const html = await res.clone().text();
    const base = new URL('./', self.registration.scope);
    const refs = new Set();
    const re = /(?:src|href)="([^"]*\/assets\/[^"]+)"/g;
    let m;
    while ((m = re.exec(html))) refs.add(new URL(m[1], base).href);
    const cache = await caches.open(CACHE);
    await Promise.all([...refs].map(async (href) => {
      if (await cache.match(href)) return;
      const r = await fetchWithTimeout(href, { cache: 'reload' }, 20000);
      if (!isRealAsset(r, new URL(href))) throw new Error('bad asset ' + href);
      await cache.put(href, r);
    }));
    await cache.put(SHELL, res);
    // Убираем файлы старых версий (кроме тех, что нужны новой странице)
    const keep = new Set([...refs]);
    for (const k of await cache.keys()) {
      const u = new URL(k.url);
      if (u.pathname.includes('/assets/') && !keep.has(u.href)) await cache.delete(k);
    }
  })().finally(() => { refreshing = null; });
  return refreshing;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;

  // Данные (content.json, catalog.json) — всегда сначала сеть, чтобы обновления из админки сразу были видны
  if (url.pathname.endsWith('.json') && !url.pathname.endsWith('manifest.webmanifest')) {
    e.respondWith(
      fetchWithTimeout(req, { cache: 'no-store' }, 8000)
        .then((res) => {
          if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
          return res;
        })
        .catch(() => caches.match(req).then((r) => r || fetch(req)))
    );
    return;
  }

  // Запуск приложения (страница): сразу копия из кэша — без белого экрана на iPhone, пока ждём сеть;
  // свежая версия скачивается в фоне (вместе со своими файлами) и откроется при следующем запуске.
  // Если копии ещё нет — обычная загрузка из сети.
  const shell = req.mode === 'navigate' && (url.pathname.endsWith('/') || url.pathname.endsWith('/index.html'));
  if (shell) {
    e.waitUntil(refreshShell().catch(() => {}));
    e.respondWith(
      caches.match(SHELL).then((cached) => cached || fetch(req))
    );
    return;
  }

  const isAsset = url.pathname.includes('/assets/');
  if (!isAsset) {
    e.respondWith(
      fetchWithTimeout(req, { cache: 'no-cache' }, req.mode === 'navigate' ? 3500 : 6000)
        .then((res) => {
          if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
          return res;
        })
        .catch(() =>
          caches
            .match(req)
            .then((r) => r || (req.mode === 'navigate' ? caches.match(SHELL) : null))
            .then((r) => r || fetch(req)) // в кэше нет — ждём сеть дальше, без таймаута
        )
    );
    return;
  }

  // Файлы сборки (с хэшем в имени) — из кэша, иначе из сети; «запасную» страницу вместо файла в кэш не кладём
  e.respondWith(
    caches.match(req).then(
      (cached) =>
        cached ||
        fetch(req).then((res) => {
          if (isRealAsset(res, url)) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
    )
  );
});

// Сообщение от страницы: «сбросить всё» (если страница не смогла запуститься)
self.addEventListener('message', (e) => {
  if (e.data === 'reset') {
    e.waitUntil(caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k)))));
  }
});
