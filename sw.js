// Service worker for PWA — enables "Add to Home Screen" on mobile
// Goes up by one with every change of index.html: only then does a device renew the page it has stored
const CACHE = 'clemens-chat-v8';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(['/'])));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(replaceOlderPages());
});

// A page that an older version of this file had stored goes, and open windows load the new one
async function replaceOlderPages() {
  const older = (await caches.keys()).filter(name => name !== CACHE);
  await Promise.all(older.map(name => caches.delete(name)));
  await self.clients.claim();
  if (!older.length) return;
  for (const w of await self.clients.matchAll({type: 'window'})) {
    // Not waited for: the new page can only come once this worker is through here
    if (w.navigate) w.navigate(w.url).catch(() => {});
  }
}

self.addEventListener('fetch', (e) => {
  // The page comes from the network; the stored one only stands in without a connection.
  // It is asked for by its address, with 'no-cache', so the server is asked each time and it is always the newest one: the
  // browser's own request may be answered out of what the browser has stored, for Back above all
  if (e.request.mode === 'navigate') {
    const {url, headers} = e.request;
    e.respondWith(fetch(url, {headers, cache: 'no-cache', redirect: 'manual'}).catch(() => caches.match('/')));
  }
});
