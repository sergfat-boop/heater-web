/*
 * sw.js — офлайн-оболочка клиента отопления.
 *
 * Кэширует только статические файлы страницы. Данные (MQTT) идут напрямую
 * в брокер по WebSocket и в кэш не попадают. Нужен, чтобы страница открывалась
 * с домашнего экрана телефона даже при плохой связи и не мигала при загрузке.
 */
const CACHE = 'heater-web-v3';
const ASSETS = [
    './',
    './index.html',
    './style.css?v=55',
    './lib.js?v=55',
    './app.js?v=55',
    './vendor/mqtt.min.js',
    './manifest.json',
    './icons/icon-192.png',
    './icons/icon-512.png',
    './icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE)
            .then((cache) => cache.addAll(ASSETS))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET') {
        return;
    }
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) {
        return; /* WebSocket и чужие запросы не трогаем */
    }

    event.respondWith(
        /* network-first: при обновлении страницы не залипает старая версия,
         * а без сети отдаём копию из кэша */
        fetch(request)
            .then((response) => {
                if (response && response.ok) {
                    const copy = response.clone();
                    caches.open(CACHE).then((cache) => cache.put(request, copy));
                }
                return response;
            })
            .catch(() => {
                return caches.match(request).then((hit) => {
                    if (hit) {
                        return hit;
                    }
                    if (request.mode === 'navigate') {
                        return caches.match('./index.html');
                    }
                    return Response.error();
                });
            })
    );
});
