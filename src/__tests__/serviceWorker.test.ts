import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// public/sw.js is a plain script, copied to the site root as it is. These tests
// run it against stand-ins for the worker globals: a network that can be
// switched off, made to fail for one file, or made to break off part-way
// through a download; a cache that reads the whole body before it stores
// anything and honours Vary, as a browser's does; and the events a browser
// would send. Answers are real Response objects, so a body that cannot be read,
// or is read twice, fails here as it would there. The network behaves like the
// real host in one respect that matters: a path with no file behind it is
// answered with the page, status 200.

const SOURCE = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");

const ORIGIN = "https://gym.example";
// A cloud-sync read: another origin, and the same URL on every pull.
const API_READ = "https://project.supabase.example/rest/v1/set_entries?select=data&user_id=eq.me";

const SCRIPT = "/assets/index-BXCzSY1d.js";
const STYLES = "/assets/index-CZ2bNFRt.css";
const NEW_SCRIPT = "/assets/index-NEWBUILD.js";
const MANIFEST = "/manifest.webmanifest";

const BUILT_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <link rel="manifest" href="${MANIFEST}" />
    <link rel="icon" type="image/svg+xml" href="/icons/icon.svg" />
    <script type="module" crossorigin src="${SCRIPT}"></script>
    <link rel="stylesheet" crossorigin href="${STYLES}">
  </head>
  <body><div id="root"></div></body>
</html>`;
// The page after a deploy: same stylesheet, renamed script.
const REDEPLOYED_PAGE = BUILT_PAGE.replace(SCRIPT, NEW_SCRIPT);

type Served = string | { status: number; body: string };

const SITE: Record<string, Served> = {
  "/": BUILT_PAGE,
  "/index.html": BUILT_PAGE,
  [MANIFEST]: "{}",
  "/icons/icon.svg": "<svg />",
  [SCRIPT]: "console.log('app')",
  [STYLES]: "body{}",
};

interface FakeRequest {
  url: string;
  method: string;
  mode: string;
  headers: Record<string, string>;
}

interface MatchOptions {
  ignoreVary?: boolean;
}

/** What the cache keeps of an answer: enough to hand back a fresh Response each time. */
interface Entry {
  request: FakeRequest;
  status: number;
  headers: [string, string][];
  body: ArrayBuffer;
}

interface Storage {
  entries: Entry[];
}

/** How one request for a path goes wrong. */
interface Fault {
  /** The answer does not start until this settles. */
  after?: Promise<unknown>;
  /** The headers arrive, then the transfer stops part-way through the body. */
  breaksOff?: boolean;
}

type Listener = (event: never) => void;

function toRequest(target: string | FakeRequest, headers: Record<string, string> = {}): FakeRequest {
  if (typeof target !== "string") return target;
  return { url: new URL(target, ORIGIN).href, method: "GET", mode: "cors", headers };
}

function contentType(path: string): string {
  if (path.endsWith(".js")) return "text/javascript";
  if (path.endsWith(".css")) return "text/css";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".webmanifest")) return "application/manifest+json";
  return "text/html";
}

/** The request headers a stored answer depends on, from its Vary header. */
function varied(entry: Entry): string[] {
  const vary = entry.headers.find(([name]) => name.toLowerCase() === "vary")?.[1] ?? "";
  return vary
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

/** The text of an answer, or undefined if there was none or it could not be read. */
async function body(answer: Promise<Response | undefined> | Response | undefined) {
  try {
    return await (await answer)?.text();
  } catch {
    return undefined;
  }
}

/** Poll until the worker has got somewhere, for steps it does not let anyone wait on. */
async function until(done: () => boolean): Promise<void> {
  for (let tries = 0; tries < 500 && !done(); tries++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (!done()) throw new Error("the worker never got there");
}

/**
 * Load the worker script for a site that serves `site` (paths, or full URLs for
 * other origins). Pass another worker's `storage` to share its cache, as a new
 * version of the worker shares the old one's.
 */
function startWorker(site: Record<string, Served>, storage: Storage = { entries: [] }) {
  const { entries } = storage;
  const listeners = new Map<string, Listener>();
  const pending = new Set<Promise<unknown>>();
  const state = {
    online: true,
    skippedWaiting: false,
    failing: new Set<string>(), // paths the network cannot supply right now
    faults: new Map<string, Fault[]>(), // per path, how its next requests go wrong, in order
    fetched: [] as string[], // every path asked of the network, in order
    deleted: [] as string[], // every entry the worker deleted, as cached() names them
    stores: 0, // how many times something was stored through this worker
    storeFailsAt: 0, // the store with this number fails, as when storage is full
  };

  /** Make the nth store from now fail, after its body has been read. */
  function failStore(nth: number): void {
    state.storeFailsAt = state.stores + nth;
  }

  const nameOf = (request: FakeRequest): string => {
    const url = new URL(request.url);
    return url.origin === ORIGIN ? url.pathname : url.href;
  };

  /** Remember work the worker started, so idle() can wait for it. */
  function track<T>(work: Promise<T>): Promise<T> {
    pending.add(work);
    work.then(
      () => pending.delete(work),
      () => pending.delete(work)
    );
    return work;
  }

  async function fetchStub(target: string | FakeRequest): Promise<Response> {
    const url = new URL(toRequest(target).url);
    const local = url.origin === ORIGIN;
    const key = local ? url.pathname + url.search : url.href;
    state.fetched.push(key);
    const fault = state.faults.get(key)?.shift();
    if (fault?.after) await fault.after;
    if (!state.online || state.failing.has(key)) throw new TypeError("Failed to fetch");

    let served = site[key];
    let type = local ? contentType(url.pathname) : "application/json";
    if (served === undefined && local) {
      // No such file: the host sends the page instead.
      served = site["/index.html"];
      type = "text/html";
    }
    const { status, body: text } =
      served === undefined
        ? { status: 404, body: "Not found" }
        : typeof served === "string"
          ? { status: 200, body: served }
          : served;
    const headers = {
      "content-type": type,
      // The app's own host answers per Origin, as a dev server or a CDN may.
      vary: local ? "Origin" : "Accept-Encoding",
    };
    if (!fault?.breaksOff) return new Response(text, { status, headers });

    const partial = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text.slice(0, 3)));
        controller.error(new TypeError("network error"));
      },
    });
    return new Response(partial, { status, headers });
  }

  function matches(entry: Entry, query: FakeRequest, options: MatchOptions = {}): boolean {
    return (
      entry.request.url === query.url &&
      (options.ignoreVary ||
        varied(entry).every((header) => entry.request.headers[header] === query.headers[header]))
    );
  }

  function find(target: string | FakeRequest, options?: MatchOptions): Entry[] {
    const query = toRequest(target);
    return entries.filter((entry) => matches(entry, query, options));
  }

  function remove(found: Entry[]): boolean {
    for (const entry of found) entries.splice(entries.indexOf(entry), 1);
    return found.length > 0;
  }

  const revive = (entry: Entry) => new Response(entry.body.slice(0), entry);

  const cache = {
    // The first entry the query matches, as the real thing gives.
    match: async (target: string | FakeRequest, options?: MatchOptions) => {
      const [entry] = find(target, options);
      return entry && revive(entry);
    },
    // Every entry the query matches, in the order they were stored.
    matchAll: async (target: string | FakeRequest, options?: MatchOptions) =>
      find(target, options).map(revive),
    // Like the real thing: the whole body is read first, and if that fails, or
    // the write itself fails, nothing is stored and nothing is replaced. Then
    // the new entry takes the place of the ones its own request matches, and of
    // no others, and goes to the end.
    put: (target: string | FakeRequest, response: Response) =>
      track(
        (async () => {
          const request = toRequest(target);
          const bytes = await response.arrayBuffer();
          state.stores += 1;
          if (state.stores === state.storeFailsAt) {
            throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
          }
          remove(find(request));
          entries.push({ request, status: response.status, headers: [...response.headers], body: bytes });
        })()
      ),
    keys: async (target?: string | FakeRequest, options?: MatchOptions) =>
      (target === undefined ? entries : find(target, options)).map((entry) => entry.request),
    // Every entry the query matches goes, not just the first.
    delete: async (target: string | FakeRequest, options?: MatchOptions) => {
      const found = find(target, options);
      state.deleted.push(...found.map((entry) => nameOf(entry.request)));
      return remove(found);
    },
  };
  const caches = {
    open: async () => cache,
    match: cache.match,
    keys: async () => ["gym-tracker-shell-v1"],
    delete: async () => true,
  };
  const scope = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    skipWaiting: async () => {
      state.skippedWaiting = true;
    },
    clients: { claim: async () => undefined },
  };

  new Function("self", "caches", "fetch", SOURCE)(scope, caches, fetchStub);

  /** Fire a lifecycle event and wait for what the worker passed to waitUntil. */
  async function lifecycle(type: "install" | "activate"): Promise<void> {
    let work: Promise<unknown> = Promise.resolve();
    const event = { waitUntil: (promise: Promise<unknown>) => (work = promise) };
    listeners.get(type)?.(event as never);
    await work;
  }

  /**
   * Send a page's request through the worker; undefined if the worker left it
   * alone. Vite builds load their script and stylesheet with `crossorigin`, and
   * to the cache such a request differs in its Origin header from one the worker
   * made itself. Seen in Chromium: a strict lookup missed the install-time entry.
   */
  async function request(
    url: string,
    { mode = "cors", method = "GET" } = {}
  ): Promise<Response | undefined> {
    let answer: Promise<Response | undefined> | undefined;
    const headers: Record<string, string> = mode === "cors" ? { origin: ORIGIN } : {};
    const event = {
      request: { ...toRequest(url, headers), mode, method },
      respondWith: (promise: Promise<Response | undefined>) => (answer = promise),
      waitUntil: (promise: Promise<unknown>) => void track(promise),
    };
    listeners.get("fetch")?.(event as never);
    return answer;
  }

  /** Open the app: the page, then the script and stylesheet that page names. */
  async function open(): Promise<{ page?: string; script?: string; styles?: string }> {
    const page = await body(request("/", { mode: "navigate" }));
    const src = page?.match(/src="([^"]+)"/)?.[1];
    const href = page?.match(/rel="stylesheet" crossorigin href="([^"]+)"/)?.[1];
    return {
      page,
      script: src ? await body(request(src)) : undefined,
      styles: href ? await body(request(href)) : undefined,
    };
  }

  /** Wait for the cache writes the worker started without holding up an answer. */
  async function idle(): Promise<void> {
    do {
      await Promise.allSettled([...pending]);
      await new Promise((resolve) => setTimeout(resolve, 0));
    } while (pending.size > 0);
  }

  /** What the cache holds, as paths for the app's own files and full URLs otherwise. */
  function cached(): string[] {
    return entries.map(({ request }) => nameOf(request)).sort();
  }

  /** The text of every entry kept under one of the app's paths, oldest first. */
  function kept(path: string): string[] {
    return find(path, { ignoreVary: true }).map((entry) => new TextDecoder().decode(entry.body));
  }

  return {
    state,
    storage,
    lifecycle,
    request,
    open,
    idle,
    cached,
    kept,
    failStore,
    put: cache.put,
    fetch: fetchStub,
  };
}

const WORKING_APP = { page: BUILT_PAGE, script: "console.log('app')", styles: "body{}" };
const NEW_APP = { page: REDEPLOYED_PAGE, script: "console.log('new app')", styles: "body{}" };

/** An installed app with a working offline copy, and the site it came from. */
async function installedApp() {
  const site = { ...SITE };
  const worker = startWorker(site);
  await worker.lifecycle("install");
  await worker.lifecycle("activate");
  return { site, worker };
}

/**
 * Store `response` under `path` the way a page's own request does: with an
 * Origin header, so the entry sits beside one the worker stored, not in its place.
 */
async function storeFromPage(
  worker: ReturnType<typeof startWorker>,
  path: string,
  response: Response
): Promise<void> {
  await worker.put(
    { url: ORIGIN + path, method: "GET", mode: "cors", headers: { origin: ORIGIN } },
    response
  );
}

/** Replace the site with a new build: a new page and a renamed script. */
function deploy(site: Record<string, Served>): void {
  site["/"] = REDEPLOYED_PAGE;
  site["/index.html"] = REDEPLOYED_PAGE;
  site[NEW_SCRIPT] = "console.log('new app')";
  delete site[SCRIPT];
}

describe("service worker", () => {
  describe("first install", () => {
    it("caches the shell and the script and stylesheet it loads", async () => {
      const worker = startWorker(SITE);

      await worker.lifecycle("install");

      expect(worker.cached()).toEqual(Object.keys(SITE).sort());
      expect(worker.state.skippedWaiting).toBe(true);
    });

    it("opens the app with no network after that one install", async () => {
      const { worker } = await installedApp();
      worker.state.online = false;

      expect(await worker.open()).toEqual(WORKING_APP);
    });

    it("does not install when the network cannot supply a file the page needs", async () => {
      const worker = startWorker(SITE);
      worker.state.failing.add(SCRIPT);

      await expect(worker.lifecycle("install")).rejects.toThrow("Failed to fetch");
      expect(worker.state.skippedWaiting).toBe(false);
      expect(worker.cached()).not.toContain("/index.html");
    });

    it("does not accept the host's fallback page in place of a missing bundle", async () => {
      const { [SCRIPT]: _missing, ...withoutScript } = SITE;
      const worker = startWorker(withoutScript);

      await expect(worker.lifecycle("install")).rejects.toThrow(`Could not fetch ${SCRIPT}`);
      expect(worker.cached()).not.toContain(SCRIPT);
      expect(worker.cached()).not.toContain("/index.html");
    });

    it("does not install with the fallback page in place of the manifest", async () => {
      const { [MANIFEST]: _missing, ...withoutManifest } = SITE;
      const worker = startWorker(withoutManifest);

      await expect(worker.lifecycle("install")).rejects.toThrow(`Could not fetch ${MANIFEST}`);
      expect(worker.cached()).toEqual([]);
    });

    it("does not accept part of a file", async () => {
      const worker = startWorker({ ...SITE, [SCRIPT]: { status: 206, body: "console.log(" } });

      await expect(worker.lifecycle("install")).rejects.toThrow(`Could not fetch ${SCRIPT}`);
      expect(worker.cached()).not.toContain(SCRIPT);
    });

    it("installs with the shell alone when the page loads nothing from /assets/", async () => {
      const devPage = `<body><script type="module" src="/src/main.tsx"></script></body>`;
      const worker = startWorker({ ...SITE, "/": devPage, "/index.html": devPage });

      await worker.lifecycle("install");

      expect(worker.cached()).toEqual(["/", "/icons/icon.svg", "/index.html", MANIFEST].sort());
    });
  });

  describe("after a deploy", () => {
    it("picks up the new build on the next online visit and keeps it for offline", async () => {
      const { site, worker } = await installedApp();
      deploy(site);

      // Online: the page comes from the network, and so does the bundle it asks for.
      expect((await worker.open()).page).toBe(REDEPLOYED_PAGE);
      await worker.idle();

      worker.state.online = false;
      expect(await worker.open()).toEqual(NEW_APP);
    });

    it("keeps the last good offline copy when a new page's bundle cannot be fetched", async () => {
      const { site, worker } = await installedApp();
      deploy(site);
      worker.state.failing.add(NEW_SCRIPT);

      // Online, the visitor gets the new page as the network sent it.
      expect((await worker.open()).page).toBe(REDEPLOYED_PAGE);
      await worker.idle();

      // Offline, the copy that works is still the one kept.
      worker.state.online = false;
      expect(await worker.open()).toEqual(WORKING_APP);

      // Once the bundle can be fetched, the next online visit moves the copy on.
      worker.state.online = true;
      worker.state.failing.clear();
      await worker.open();
      await worker.idle();
      worker.state.online = false;
      expect(await worker.open()).toEqual(NEW_APP);
    });

    it("keeps the last good offline copy when a new bundle's download breaks off", async () => {
      const { site, worker } = await installedApp();
      deploy(site);
      // The headers of the new bundle arrive, so it looks fetched. Its body does not.
      worker.state.faults.set(NEW_SCRIPT, [{ breaksOff: true }, { breaksOff: true }]);

      await worker.open();
      await worker.idle();

      worker.state.online = false;
      expect(await worker.open()).toEqual(WORKING_APP);
    });

    it("keeps a stored bundle when an overlapping visit's download of it breaks off", async () => {
      const { site, worker } = await installedApp();
      deploy(site);
      // Two visits start together, and both find the new bundle missing. The
      // first downloads it and keeps the new page. The second's download
      // answers late and breaks off part-way through.
      let first = () => {};
      let second = () => {};
      worker.state.faults.set(NEW_SCRIPT, [
        { after: new Promise<void>((resolve) => (first = resolve)) },
        { after: new Promise<void>((resolve) => (second = resolve)), breaksOff: true },
      ]);

      await Promise.all([
        worker.request("/", { mode: "navigate" }),
        worker.request("/", { mode: "navigate" }),
      ]);
      const asked = () => worker.state.fetched.filter((path) => path === NEW_SCRIPT).length;
      await until(() => asked() === 2);
      first();
      await until(() => worker.kept("/index.html").at(-1) === REDEPLOYED_PAGE);
      second();
      await worker.idle();

      // The second visit must not have cost the first one's bundle.
      worker.state.online = false;
      expect(await worker.open()).toEqual(NEW_APP);
    });

    it("leaves a working offline copy alone when a new worker's install fails", async () => {
      const { site, worker } = await installedApp();
      deploy(site);
      const next = startWorker(site, worker.storage);
      next.state.failing.add(NEW_SCRIPT);

      await expect(next.lifecycle("install")).rejects.toThrow("Failed to fetch");

      // The install was rejected, so the worker already active keeps serving.
      worker.state.online = false;
      expect(await worker.open()).toEqual(WORKING_APP);
    });

    it("keeps a working manifest when its replacement's download breaks off", async () => {
      const { site, worker } = await installedApp();
      const next = startWorker(site, worker.storage);
      next.state.faults.set(MANIFEST, [{ breaksOff: true }]);

      await expect(next.lifecycle("install")).rejects.toThrow();

      worker.state.online = false;
      expect(await body(worker.request(MANIFEST))).toBe("{}");
    });

    it("asks the network for a bundle only when it is not cached yet", async () => {
      const { worker } = await installedApp();
      worker.state.fetched.length = 0;

      await worker.open();
      await worker.idle();

      // The page is fetched fresh; its script and stylesheet are already kept.
      expect(worker.state.fetched).toEqual(["/"]);
    });
  });

  describe("what an earlier worker left in the cache", () => {
    // The earlier worker stored whatever came back "ok", so the page the host
    // sends for a missing file could end up under that file's name.
    async function withFallbackStoredAs(path: string) {
      const worker = startWorker(SITE);
      await storeFromPage(worker, path, await worker.fetch("/no-such-file.js"));
      return worker;
    }

    it("serves the real bundle, not the fallback page stored under its name", async () => {
      const worker = await withFallbackStoredAs(SCRIPT);

      await worker.lifecycle("install");
      await worker.lifecycle("activate");

      // The old entry is still there, and is never the one chosen.
      expect(worker.kept(SCRIPT)).toEqual([BUILT_PAGE, "console.log('app')"]);
      worker.state.online = false;
      expect(await worker.open()).toEqual(WORKING_APP);
    });

    it("serves the real manifest, not the fallback page stored under its name", async () => {
      const worker = await withFallbackStoredAs(MANIFEST);

      await worker.lifecycle("install");

      expect(await body(worker.request(MANIFEST))).toBe("{}");
    });

    it("serves the newest copy of a file that two kinds of request have stored", async () => {
      const worker = startWorker(SITE);
      const older = new Response(`{"name":"before"}`, {
        headers: { "content-type": "application/manifest+json", vary: "Origin" },
      });
      await storeFromPage(worker, MANIFEST, older);

      // The install stores the current manifest from the worker's own request,
      // which does not replace the page's entry: both are kept.
      await worker.lifecycle("install");

      expect(worker.kept(MANIFEST)).toEqual([`{"name":"before"}`, "{}"]);
      expect(await body(worker.request(MANIFEST))).toBe("{}");
    });

    it("drops the other-origin answers it stored, and nothing else, when the new worker activates", async () => {
      const worker = startWorker({ ...SITE, [API_READ]: `[{"id":"old-row"}]` });
      await worker.lifecycle("install");
      await worker.put(API_READ, await worker.fetch(API_READ));
      expect(worker.cached()).toContain(API_READ);

      await worker.lifecycle("activate");

      expect(worker.cached()).toEqual(Object.keys(SITE).sort());
      expect(worker.state.deleted).toEqual([API_READ]);
    });
  });

  describe("a file that worked is never without a copy", () => {
    it("deletes none of its own files, through an install, a deploy and a stale cache", async () => {
      const worker = startWorker({ ...SITE });
      // Start from a cache where the fallback page sits under the bundle's name.
      await storeFromPage(worker, SCRIPT, await worker.fetch("/no-such-file.js"));
      await worker.lifecycle("install");
      await worker.lifecycle("activate");

      const site = { ...SITE };
      const visitor = startWorker(site, worker.storage);
      deploy(site);
      await visitor.open();
      await visitor.idle();

      expect([...worker.state.deleted, ...visitor.state.deleted]).toEqual([]);
      visitor.state.online = false;
      expect(await visitor.open()).toEqual(NEW_APP);
    });

    // A new worker installs over a working copy: manifest, icon, page under
    // both its names. Whichever of those writes fails, everything that worked
    // before is still served afterwards. The manifest has an entry from a
    // page's request as well, as a file the browser asked for itself would.
    it.each([1, 2, 3, 4])("keeps every working file when write %i of an update fails", async (nth) => {
      const { site, worker } = await installedApp();
      await storeFromPage(worker, MANIFEST, await worker.fetch(MANIFEST));
      const next = startWorker(site, worker.storage);
      next.failStore(nth);

      await expect(next.lifecycle("install")).rejects.toThrow("quota");

      worker.state.online = false;
      expect(await worker.open()).toEqual(WORKING_APP);
      expect(await body(worker.request(MANIFEST))).toBe("{}");
      expect(await body(worker.request("/icons/icon.svg"))).toBe("<svg />");
    });

    it("keeps the kept page and its bundle when storing a new bundle fails", async () => {
      const { site, worker } = await installedApp();
      deploy(site);
      // The visit stores the new bundle first; that write is the one that fails.
      worker.failStore(1);

      await worker.request("/", { mode: "navigate" });
      await worker.idle();

      worker.state.online = false;
      expect(await worker.open()).toEqual(WORKING_APP);
    });
  });

  describe("what it refuses to keep", () => {
    it("does not let an error page replace the cached shell", async () => {
      const { site, worker } = await installedApp();

      site["/"] = { status: 503, body: "Service unavailable" };
      expect((await worker.request("/", { mode: "navigate" }))?.status).toBe(503);
      await worker.idle();

      worker.state.online = false;
      expect(await worker.open()).toEqual(WORKING_APP);
    });

    it("does not keep a file opened in its own tab as the shell", async () => {
      const { worker } = await installedApp();

      expect(await body(worker.request("/icons/icon.svg", { mode: "navigate" }))).toBe("<svg />");
      await worker.idle();

      worker.state.online = false;
      expect(await worker.open()).toEqual(WORKING_APP);
    });

    it("does not store the fallback page under a missing file's name", async () => {
      const { worker } = await installedApp();

      // No such file, so the host answers with the page.
      expect(await body(worker.request("/assets/index-GONE.js"))).toBe(BUILT_PAGE);
      await worker.idle();

      expect(worker.cached()).not.toContain("/assets/index-GONE.js");
    });

    it("sends a read from another origin straight to the network", async () => {
      const worker = startWorker({ ...SITE, [API_READ]: "[]" });
      await worker.lifecycle("install");
      await worker.lifecycle("activate");

      expect(await worker.request(API_READ)).toBeUndefined();
      await worker.idle();
      expect(worker.cached()).not.toContain(API_READ);
    });

    it("leaves requests that are not GET alone", async () => {
      const { worker } = await installedApp();

      expect(await worker.request("/anything", { method: "POST" })).toBeUndefined();
    });
  });
});
