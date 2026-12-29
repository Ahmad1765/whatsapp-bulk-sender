// Service worker: lets the phone install the app, opens it even with no connection.

const CACHE = 'bulk-v3'
const SHELL = ['/', '/app.js', '/voice.js', '/styles.css', '/icon.svg', '/fonts/sans.woff2', '/manifest.webmanifest', '/icons/icon-192.png']

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name)
    await self.clients.claim()
  })())
})

// The app's own files: fresh from the server when it can be reached, saved copy when it can't.
// The server's data (/api/) is never cached, so the app never shows old progress as if it were current.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url)
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return
  e.respondWith((async () => {
    try {
      const fresh = await fetch(e.request)
      if (fresh.ok) (await caches.open(CACHE)).put(url.pathname === '/' || e.request.mode === 'navigate' ? '/' : e.request, fresh.clone())
      return fresh
    } catch {
      return (await caches.match(e.request.mode === 'navigate' ? '/' : e.request)) || Response.error()
    }
  })())
})
