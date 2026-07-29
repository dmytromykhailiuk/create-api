import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAPI } from "../src/index";
import {
  BASE_URL,
  cachedUrls,
  cleanup,
  counting,
  failure,
  goOffline,
  initOnline,
  ok,
  removeCaches,
  requests,
  respondWith,
  seedCache,
  setup,
} from "./helpers";

beforeEach(async () => {
  setup();
  await initOnline();
});
afterEach(cleanup);

describe("cache-first", () => {
  it("goes to the network once and answers from the cache after that", async () => {
    const server = counting("users");
    const api = createAPI({ baseUrl: BASE_URL });

    const first = await api.get("users", { cacheStrategy: "cache-first" });
    const second = await api.get("users", { cacheStrategy: "cache-first" });

    await expect(first.text()).resolves.toBe("users-1");
    await expect(second.text()).resolves.toBe("users-1");
    expect(server.calls).toBe(1);
    expect(requests).toHaveLength(1);
  });

  it("keys the entry by the final url", async () => {
    counting();
    const api = createAPI({ baseUrl: BASE_URL });

    await api.get("users?page=1", { cacheStrategy: "cache-first" });

    expect(cachedUrls()).toEqual([`${BASE_URL}/users?page=1`]);
  });

  it("skips the interceptors on a hit — a cached answer is not a request", async () => {
    counting();
    const seen: string[] = [];
    const api = createAPI({
      baseUrl: BASE_URL,
      interceptors: [
        (url, config, next) => {
          seen.push(url);
          return next(url, config);
        },
      ],
    });

    await api.get("users", { cacheStrategy: "cache-first" });
    await api.get("users", { cacheStrategy: "cache-first" });

    expect(seen).toHaveLength(1);
  });

  it("never stores a failure", async () => {
    respondWith(() => failure(500));
    const api = createAPI({ baseUrl: BASE_URL });

    await expect(api.get("users", { cacheStrategy: "cache-first" })).rejects.toBeInstanceOf(
      Response,
    );
    expect(cachedUrls()).toEqual([]);
  });

  it("retries the miss, then stores what finally worked", async () => {
    vi.useFakeTimers();
    let calls = 0;
    respondWith(() => (++calls === 1 ? failure(503) : ok("recovered")));
    const api = createAPI({ baseUrl: BASE_URL });

    const call = api.get("users", {
      cacheStrategy: "cache-first",
      maxRetries: 1,
      retryBaseDelay: 100,
    });
    call.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(1000);

    await expect(call.then((response) => response.text())).resolves.toBe("recovered");
    expect(cachedUrls()).toEqual([`${BASE_URL}/users`]);
  });
});

describe("a bucket of your own", () => {
  it("writes into the named bucket instead of the shared one", async () => {
    counting();
    const api = createAPI({ baseUrl: BASE_URL });

    await api.get("logo.svg", { cacheStrategy: "cache-first", cacheName: "assets" });

    expect(cachedUrls("assets")).toEqual([`${BASE_URL}/logo.svg`]);
    expect(cachedUrls()).toEqual([]);
  });

  it("evicts the oldest entries past maxSize", async () => {
    counting();
    const api = createAPI({
      baseUrl: BASE_URL,
      defaultOptions: { cacheStrategy: "cache-first", cacheName: "assets", maxSize: 2 },
    });

    await api.get("a");
    await api.get("b");
    await api.get("c");

    expect(cachedUrls("assets")).toEqual([`${BASE_URL}/b`, `${BASE_URL}/c`]);
  });
});

describe("network-first", () => {
  it("prefers the network and refreshes the entry", async () => {
    const server = counting("fresh");
    const api = createAPI({ baseUrl: BASE_URL });

    const first = await api.get("feed", { cacheStrategy: "network-first" });
    const second = await api.get("feed", { cacheStrategy: "network-first" });

    await expect(first.text()).resolves.toBe("fresh-1");
    await expect(second.text()).resolves.toBe("fresh-2");
    expect(server.calls).toBe(2);
  });

  it("answers from the cache while the connection is down", async () => {
    counting("fresh");
    const api = createAPI({ baseUrl: BASE_URL });

    await api.get("feed", { cacheStrategy: "network-first" });
    goOffline();
    const offlineResponse = await api.get("feed", { cacheStrategy: "network-first" });

    await expect(offlineResponse.text()).resolves.toBe("fresh-1");
    // No second attempt: the strategy answered before the request layer.
    expect(requests).toHaveLength(1);
  });

  it("trusts NetworkConnection rather than navigator.onLine", async () => {
    await seedCache(`${BASE_URL}/feed`, "from the cache");
    counting("network");
    const api = createAPI({ baseUrl: BASE_URL });

    goOffline();
    // jsdom still reports the browser as online — the exact lie a refreshed
    // PWA tells, and the reason the connection layer exists.
    expect(navigator.onLine).toBe(true);

    const response = await api.get("feed", { cacheStrategy: "network-first" });

    await expect(response.text()).resolves.toBe("from the cache");
    expect(requests).toHaveLength(0);
  });

  it("throws when it is offline with nothing stored", async () => {
    const api = createAPI({ baseUrl: BASE_URL });
    goOffline();

    await expect(api.get("feed", { cacheStrategy: "network-first" })).rejects.toThrow(
      "Offline and no cache",
    );
  });

  it("takes an isOnlineFn of your own", async () => {
    await seedCache(`${BASE_URL}/feed`, "stored");
    counting();
    const api = createAPI({ baseUrl: BASE_URL });

    const response = await api.get("feed", {
      cacheStrategy: "network-first",
      isOnlineFn: () => false,
    });

    await expect(response.text()).resolves.toBe("stored");
    expect(requests).toHaveLength(0);
  });
});

describe("the HTTP cache", () => {
  it("is bypassed under every strategy, including no-cache", async () => {
    counting();
    const api = createAPI({ baseUrl: BASE_URL });

    await api.get("a", { cacheStrategy: "cache-first" });
    await api.get("b", { cacheStrategy: "network-first" });
    await api.get("c", { cacheStrategy: "no-cache" });

    for (const request of requests) {
      expect(request.cache).toBe("no-store");
      expect(request.headers.get("Cache-Control")).toBe("no-cache");
    }
  });

  it("keeps the headers the caller set", async () => {
    counting();
    const api = createAPI({ baseUrl: BASE_URL });

    await api.get("a", {
      cacheStrategy: "no-cache",
      headers: { Authorization: "Bearer t-1", "Cache-Control": "max-age=60" },
    });

    expect(requests[0]?.headers.get("Authorization")).toBe("Bearer t-1");
    // The one header the strategy owns is the one it overwrites.
    expect(requests[0]?.headers.get("Cache-Control")).toBe("no-cache");
  });

  it("merges into a Headers instance as readily as into an object", async () => {
    counting();
    const api = createAPI({ baseUrl: BASE_URL });

    await api.get("a", {
      cacheStrategy: "no-cache",
      headers: new Headers({ "X-App": "demo" }),
    });

    expect(requests[0]?.headers.get("X-App")).toBe("demo");
    expect(requests[0]?.headers.get("Cache-Control")).toBe("no-cache");
  });
});

describe("no strategy, no storage", () => {
  it("stores nothing without a strategy", async () => {
    counting();
    const api = createAPI({ baseUrl: BASE_URL });

    await api.get("users");

    expect(cachedUrls()).toEqual([]);
  });

  it("stores nothing under no-cache either", async () => {
    counting();
    const api = createAPI({ baseUrl: BASE_URL });

    await api.get("users", { cacheStrategy: "no-cache" });
    await api.get("users", { cacheStrategy: "no-cache" });

    expect(cachedUrls()).toEqual([]);
    expect(requests).toHaveLength(2);
  });
});

describe("where there is no Cache API", () => {
  it("falls through to the network instead of failing", async () => {
    removeCaches();
    const server = counting("live");
    const api = createAPI({ baseUrl: BASE_URL });

    const first = await api.get("users", { cacheStrategy: "cache-first" });
    const second = await api.get("users", { cacheStrategy: "cache-first" });

    await expect(first.text()).resolves.toBe("live-1");
    await expect(second.text()).resolves.toBe("live-2");
    expect(server.calls).toBe(2);
  });
});
