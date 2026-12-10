// Minimal offline-first service worker for the Gym Tracker PWA.
// App data lives in IndexedDB (Dexie); this caches the app shell and the files
// the shell loads, so the PWA opens with no network after one visit. It is
// intentionally simple — no Workbox needed.
const CACHE = "gym-tracker-shell-v1";
// Shell files whose names stay the same from build to build.
const STATIC_SHELL = ["/manifest.webmanifest", "/icons/icon.svg"];

// The script and stylesheet a built index.html loads. Their names carry a hash
// that changes with every build, so they are read from the page, not listed here.
function shellAssets(html) {
  const urls = new Set();
  for (const match of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) urls.add(match[1]);
  return [...urls];
}

function sameOrigin(url) {
  return new URL(url).origin === self.location.origin;
}

// The host answers any path it has no file for with the page itself, status
// 200 (vercel.json rewrites everything to /index.html). So "ok" is not enough
// to tell a bundle from the page sent in its place.
function isHtml(response) {
  return (response.headers.get("content-type") || "").includes("text/html");
}

// A whole answer: 200, not an error, a partial range or an empty reply.
function isPage(response) {
  return response.status === 200 && isHtml(response);
}

function isFile(response) {
  return response.status === 200 && !isHtml(response);
}

// Fetch one of this app's files, refusing the page sent in place of a missing one.
async function fetchFile(url) {
  const response = await fetch(url);
  if (!isFile(response)) throw new Error(`Could not fetch ${url}`);
  return response;
}

// The newest entry stored under a URL, whatever request stored it.
//
// A URL can have more than one entry. They differ by a header that "Vary"
// names, and a page's own request and this worker's do not send the same ones.
// An earlier worker also kept anything that came back "ok", so an older entry
// can be the page that was sent in place of a missing file. Entries come back
// in the order they were stored, so the last one is the current one.
//
// Taking the newest is what lets this worker never delete an entry for one of
// its own files. Storing is a single cache.put, which reads the whole body
// before it changes anything, so a file that worked is never without a copy:
// not while it is being replaced, and not if the replacement fails.
async function newest(cache, request) {
  const entries = await cache.matchAll(request, { ignoreVary: true });
  return entries[entries.length - 1];
}

// Make `response`, a page just fetched, the offline copy — but only once every
// script and stylesheet it loads is in the cache. If one of them cannot be
// fetched or stored this throws and the page already kept stays, with its own
// files, so an app that opened offline before still does.
async function keepPage(cache, response) {
  const html = await response.clone().text();
  for (const url of shellAssets(html)) {
    const kept = await newest(cache, url);
    if (kept && isFile(kept)) continue;
    await cache.put(url, await fetchFile(url));
  }
  await cache.put("/index.html", response.clone());
  await cache.put("/", response);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      for (const url of STATIC_SHELL) await cache.put(url, await fetchFile(url));
      // On a first visit the page has loaded its bundles before this worker
      // controls it, so the fetch handler below never sees them. keepPage
      // stores them now; otherwise the shell would open offline with nothing
      // to run.
      const page = await fetch("/index.html");
      if (!isPage(page)) throw new Error("Could not fetch the app shell");
      await keepPage(cache, page);
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // A cache under another name belongs to a version that named it
      // differently. Install has already filled this one, so it can go.
      const names = await caches.keys();
      await Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name)));
      // An earlier version of this worker also stored answers from other origins
      // (cloud-sync reads). They are never served again, and they are user data.
      const cache = await caches.open(CACHE);
      for (const request of await cache.keys()) {
        if (!sameOrigin(request.url)) await cache.delete(request, { ignoreVary: true });
      }
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  // Only this app's own files are cached. A request to another origin (the
  // Supabase API when sync is on) goes straight to the network: answering a
  // data read from a cache would hand the sync layer an old copy of the cloud.
  if (!sameOrigin(request.url)) return;

  // Network-first for navigations so fresh builds win; fall back to the kept page offline.
  if (request.mode === "navigate") {
    // Clone before the browser starts reading the answer.
    const answered = fetch(request).then((res) => ({ res, copy: isPage(res) ? res.clone() : null }));
    event.respondWith(
      answered
        .then(({ res }) => res)
        .catch(async () => {
          const cache = await caches.open(CACHE);
          return (await newest(cache, "/index.html")) || newest(cache, "/");
        })
    );
    // Keep a good page for offline use, once its files are stored. An error
    // page, or a page whose files cannot be fetched, never replaces the copy
    // already kept.
    event.waitUntil(
      answered
        .then(({ copy }) => copy && caches.open(CACHE).then((cache) => keepPage(cache, copy)))
        .catch(() => {})
    );
    return;
  }

  // Cache-first for static assets: the newest entry under the URL, whichever
  // request stored it. Matching on the request's headers as well would miss.
  // A host may answer with "Vary: Origin", and a <script crossorigin> request
  // does not carry the same Origin header as the install-time request that
  // filled the cache, so the app would not start offline.
  const answered = caches.open(CACHE).then(async (cache) => {
    const kept = await newest(cache, request);
    if (kept) return { res: kept, copy: null };
    const res = await fetch(request);
    // Clone before the browser starts reading the answer.
    return { res, copy: isFile(res) ? res.clone() : null };
  });
  event.respondWith(answered.then(({ res }) => res));
  // Keep what was fetched for next time. put reads the whole body before it
  // stores anything, so a download that breaks off is simply not kept.
  event.waitUntil(
    answered
      .then(({ copy }) => copy && caches.open(CACHE).then((cache) => cache.put(request, copy)))
      .catch(() => {})
  );
});
