/**
 * sw-off.js
 * The off switch for My Books' service worker. Not published as it is: if
 * sw.js ever goes wrong, a commit copies this file over mybooks/sw.js. Each
 * browser then fetches it at its next update check, and it deletes My
 * Books' caches and unregisters itself. Pages that are open keep working
 * from the network (this worker answers no requests), and the library in
 * IndexedDB is not touched. The app registering sw.js again only repeats
 * the same clean-up.
 */
self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((names) => Promise.all(names.filter((n) => n.startsWith('mybooks-')).map((n) => caches.delete(n))))
    .then(() => self.registration.unregister()));
});
