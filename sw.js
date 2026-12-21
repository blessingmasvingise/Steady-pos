// ==========================================
// STEADY CORE POS SERVICE WORKER (OFFLINE ENGINE)
// ==========================================

// ⚡ THE RELEASE TRAIN: When you push updates between the 16th and 20th, 
// simply change this version number (e.g., 'v3.1') to force client phones to download the new code.
const CACHE_NAME = 'steady-core-pos-cache-v24';

// The files we want to save permanently to the phone's memory
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/style.css',
  '/app.js',
  '/manifest.json',
  '/icon-192.png',
  '/icon-512.png',
  '/apple-touch-icon.png',
  // We also cache the external libraries so they load offline
  'https://cdn.jsdelivr.net/npm/chart.js@4.6.3', // pinned: a new major version could break the charts
  'https://cdn.jsdelivr.net/npm/html5-qrcode@2.3.8/html5-qrcode.min.js', // camera barcode scanner
  'https://www.gstatic.com/firebasejs/10.8.1/firebase-app-compat.js',
  'https://www.gstatic.com/firebasejs/10.8.1/firebase-firestore-compat.js',
  'https://www.gstatic.com/firebasejs/10.8.1/firebase-auth-compat.js'
];

// 1. INSTALLATION: Download and save the app shell
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => {
        console.log('[Service Worker] Caching Steady Core POS Interface...');
        return cache.addAll(ASSETS_TO_CACHE);
      })
      .then(() => self.skipWaiting())
  );
});

// 2. ACTIVATION: Clean up old versions of the app when you release updates
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((cacheName) => {
          if (cacheName !== CACHE_NAME) {
            console.log('[Service Worker] Deleting old system cache:', cacheName);
            return caches.delete(cacheName);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

// 3. FETCHING: The Offline Interceptor
self.addEventListener('fetch', (event) => {
  // CRITICAL: We tell the Service Worker to IGNORE database requests. 
  // Firebase SDK handles its own offline data queuing. We only want to cache the UI files.
  if (event.request.method !== 'GET' || event.request.url.includes('firestore.googleapis.com')) {
    return;
  }

  // The app's own files (pages, app.js, styles): always the newest copy when online, so an
  // upload shows up on the next reload. The saved copy is only used when there is no internet.
  if (new URL(event.request.url).origin === self.location.origin) {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => caches.match(event.request)
          .then((cached) => cached || (event.request.mode === 'navigate' ? caches.match('/index.html') : undefined)))
    );
    return;
  }

  // Libraries from other sites (Firebase, Chart.js...): these never change, so the saved copy is used first
  event.respondWith(
    caches.match(event.request)
      .then((cachedResponse) => cachedResponse || fetch(event.request))
  );
});
