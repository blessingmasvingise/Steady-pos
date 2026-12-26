// ==========================================
// STEADY CORE POS SERVICE WORKER (OFFLINE ENGINE)
// ==========================================

// ⚡ THE RELEASE TRAIN: When you push updates between the 16th and 20th, 
// simply change this version number (e.g., 'v3.1') to force client phones to download the new code.
const CACHE_NAME = 'steady-core-pos-cache-v36';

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

  // The app's own files (pages, app.js, styles): the newest copy when the internet answers quickly,
  // so an upload shows up on the next reload. If it takes longer than NETWORK_WAIT_MS (weak signal) or
  // fails, the saved copy is used, and the newer one is saved for next time when it arrives.
  if (new URL(event.request.url).origin === self.location.origin) {
    event.respondWith(fromNetworkOrCache(event));
    return;
  }

  // Libraries from other sites (Firebase, Chart.js...): these never change, so the saved copy is used first
  event.respondWith(
    caches.match(event.request)
      .then((cachedResponse) => cachedResponse || fetch(event.request))
  );
});

const NETWORK_WAIT_MS = 3000;

function savedCopy(request) {
  return caches.match(request)
    .then((cached) => cached || (request.mode === 'navigate' ? caches.match('/index.html') : undefined));
}

function fromNetworkOrCache(event) {
  const request = event.request;
  const network = fetch(request).then((response) => {
    if (response.ok) {
      const copy = response.clone();
      event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)));
    }
    return response;
  });
  event.waitUntil(network.catch(() => {})); // let a slow download finish and be saved

  return new Promise((resolve, reject) => {
    let done = false;
    const useSaved = () => savedCopy(request).then((cached) => {
      if (done) return;
      if (cached) { done = true; resolve(cached); }
    });
    const timer = setTimeout(useSaved, NETWORK_WAIT_MS);
    network.then((response) => {
      clearTimeout(timer);
      if (!done) { done = true; resolve(response); }
    }, () => {
      clearTimeout(timer);
      savedCopy(request).then((cached) => {
        if (done) return;
        done = true;
        if (cached) resolve(cached); else reject(new Error('offline and not saved'));
      });
    });
  });
}
