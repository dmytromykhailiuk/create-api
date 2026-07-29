/**
 * One `fetch` stub stands in for two different networks: the healthcheck the
 * connection layer polls, and the API the client under test calls. They are
 * routed by url so a test can knock one down without touching the other.
 *
 * jsdom has no Cache API either, so `caches` is faked with the parts the
 * strategies rely on — insertion-ordered keys and per-bucket isolation.
 */

import { NetworkConnection } from "@dmytromykhailiuk/network-connection";
import { vi } from "vitest";

export const HEALTH_URL = "https://health.example/ping";
export const BASE_URL = "https://api.example/v1";

/* ── the fetch stub ───────────────────────────────────────────────── */

export interface RecordedRequest {
  url: string;
  /** `Date.now()` when the attempt was made — the gaps are the backoff delays. */
  at: number;
  method: string;
  headers: Headers;
  cache: RequestCache | undefined;
  body: BodyInit | null | undefined;
  init: RequestInit;
}

/** Every API request that reached `fetch`, oldest first. */
export const requests: RecordedRequest[] = [];

type ApiHandler = (url: string, init: RequestInit) => Response | Promise<Response>;

let apiHandler: ApiHandler = () => new Response("ok", { status: 200 });
let reachable = true;

/** What the API answers with from now on. */
export const respondWith = (handler: ApiHandler) => {
  apiHandler = handler;
};

/** A body-carrying 200, fresh on every call. */
export const ok = (body = "ok") => new Response(body, { status: 200 });

/** A response the client turns into a rejection. */
export const failure = (status = 500) => new Response(`error ${status}`, { status });

/**
 * An API that fails `failures` times and then answers — the shape every retry
 * test needs. Counts its calls.
 */
export const failsThenSucceeds = (failures: number, body = "ok") => {
  const handler = () => {
    handler.calls++;
    return handler.calls <= failures ? failure(503) : ok(body);
  };
  handler.calls = 0;
  respondWith(handler);
  return handler;
};

/** An API that answers a different body every time, so caching is visible. */
export const counting = (label = "body") => {
  const handler = () => ok(`${label}-${++handler.calls}`);
  handler.calls = 0;
  respondWith(handler);
  return handler;
};

/**
 * Pulls the plug on the *transport*: both the healthcheck and the API start
 * throwing the `TypeError` a browser throws when a request cannot leave.
 */
export const unplug = () => {
  reachable = false;
};

export const plugBackIn = () => {
  reachable = true;
};

const installFetch = () => {
  const fetchMock = vi.fn(async (input: unknown, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : String(input);
    if (url === HEALTH_URL) {
      if (!reachable) throw new TypeError("Failed to fetch");
      return new Response(null, { status: 200 });
    }

    // Recorded before the transport is consulted: an attempt that left the
    // client and died on the way out is still an attempt the client made.
    requests.push({
      url,
      at: Date.now(),
      method: init.method ?? "GET",
      headers: new Headers(init.headers ?? {}),
      cache: init.cache,
      body: init.body,
      init,
    });
    if (!reachable) throw new TypeError("Failed to fetch");
    return apiHandler(url, init);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

/* ── the connection layer ─────────────────────────────────────────── */

/** Boots the real connection layer with a reachable healthcheck. */
export const initOnline = async () => {
  NetworkConnection.destroy();
  plugBackIn();
  await NetworkConnection.init(HEALTH_URL);
};

/** Boots the real connection layer with an unreachable healthcheck. */
export const initOffline = async () => {
  NetworkConnection.destroy();
  unplug();
  await NetworkConnection.init(HEALTH_URL);
};

/** The `offline` event is believed at once — no healthcheck involved. */
export const goOffline = () => {
  unplug();
  window.dispatchEvent(new Event("offline"));
};

/**
 * The `online` event only starts a healthcheck, so the state flips a
 * microtask later — await {@link flushAsync} after calling this.
 */
export const goOnline = () => {
  plugBackIn();
  window.dispatchEvent(new Event("online"));
};

/** Drain the microtask queue so settled promises run their continuations. */
export const flushAsync = async (rounds = 10) => {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
};

/**
 * Marks a promise that is asserted on later, after the timers have run: the
 * catch is attached now so a rejection in the meantime is never counted as
 * unhandled.
 */
export const pending = <T>(promise: Promise<T>): Promise<T> => {
  promise.catch(() => undefined);
  return promise;
};

/* ── the fake Cache API ───────────────────────────────────────────── */

const buckets = new Map<string, Map<string, Response>>();

class FakeCache {
  constructor(private readonly store: Map<string, Response>) {}

  async match(key: RequestInfo) {
    const hit = this.store.get(toUrl(key));
    // The real Cache API hands out a new Response per match — cloning keeps
    // the stored body intact for later reads.
    return hit ? hit.clone() : undefined;
  }

  async put(key: RequestInfo, response: Response) {
    // Per spec, put removes any matching record before appending the new one,
    // so re-caching a key makes it the newest entry.
    const url = toUrl(key);
    this.store.delete(url);
    this.store.set(url, response);
  }

  async keys() {
    return [...this.store.keys()].map((url) => new Request(url));
  }

  async delete(key: RequestInfo) {
    return this.store.delete(toUrl(key));
  }
}

const toUrl = (key: RequestInfo): string =>
  typeof key === "string" ? new URL(key, "https://api.example/").toString() : key.url;

const fakeCaches = {
  async open(cacheName: string) {
    let bucket = buckets.get(cacheName);
    if (!bucket) {
      bucket = new Map();
      buckets.set(cacheName, bucket);
    }
    return new FakeCache(bucket) as unknown as Cache;
  },
  async has(cacheName: string) {
    return buckets.has(cacheName);
  },
  async delete(cacheName: string) {
    return buckets.delete(cacheName);
  },
  async keys() {
    return [...buckets.keys()];
  },
};

const setCaches = (value: unknown) => {
  Object.defineProperty(globalThis, "caches", { value, configurable: true, writable: true });
};

/** Simulate an environment without the Cache API (Node, insecure context). */
export const removeCaches = () => {
  setCaches(undefined);
};

/** Urls currently stored in a bucket, oldest first. */
export const cachedUrls = (cacheName = "general-cache") => [
  ...(buckets.get(cacheName)?.keys() ?? []),
];

/** Puts a response in a bucket without going through the client. */
export const seedCache = async (url: string, body: string, cacheName = "general-cache") => {
  const cache = await fakeCaches.open(cacheName);
  await cache.put(url, ok(body));
};

/* ── lifecycle ────────────────────────────────────────────────────── */

/** A clean world: empty caches, a recording `fetch`, nothing recorded yet. */
export const setup = () => {
  buckets.clear();
  requests.length = 0;
  reachable = true;
  apiHandler = () => ok();
  setCaches(fakeCaches);
  installFetch();
};

export const cleanup = () => {
  NetworkConnection.destroy();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
};

/** Milliseconds between consecutive attempts — the backoff, as observed. */
export const gaps = (): number[] =>
  requests.slice(1).map((request, index) => request.at - (requests[index] as RecordedRequest).at);

/** The body of a response, or of a `Response` that was thrown. */
export const bodyOf = async (value: unknown): Promise<string> =>
  value instanceof Response ? await value.text() : String(value);
