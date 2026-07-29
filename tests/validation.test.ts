import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAPI, createInterceptor } from "../src/index";
import { BASE_URL, cleanup, counting, initOnline, requests, setup } from "./helpers";

beforeEach(async () => {
  setup();
  await initOnline();
});
afterEach(cleanup);

describe("createAPI", () => {
  it("takes no options at all", async () => {
    counting();
    const api = createAPI();

    await api.get("/api/users");

    expect(requests[0]?.url).toBe("/api/users");
  });

  it("refuses a baseUrl that is not a string", () => {
    // @ts-expect-error — a baseUrl is a string
    expect(() => createAPI({ baseUrl: 42 })).toThrow('[create-api] "baseUrl" must be a string');
  });

  it("refuses an interceptors option that is not an array", () => {
    // @ts-expect-error — interceptors come as an array
    expect(() => createAPI({ interceptors: {} })).toThrow(
      '[create-api] "interceptors" must be an array',
    );
  });

  it("refuses an interceptor that is not a function, at build time", () => {
    // @ts-expect-error — an interceptor is a function
    expect(() => createAPI({ interceptors: [null] })).toThrow(
      "[create-api] an interceptor must be a function",
    );
  });
});

describe("a request", () => {
  it("refuses a url that is not a string", async () => {
    const api = createAPI({ baseUrl: BASE_URL });

    // @ts-expect-error — the url is a string
    await expect(api.get({ url: "users" })).rejects.toThrow('[create-api] "url" must be a string');
    expect(requests).toHaveLength(0);
  });

  it("names the cache strategies it accepts", async () => {
    const api = createAPI({ baseUrl: BASE_URL });

    await expect(
      // @ts-expect-error — not one of the three strategies
      api.get("users", { cacheStrategy: "stale-while-revalidate" }),
    ).rejects.toThrow(
      '[create-api] "cacheStrategy" must be "cache-first", "network-first" or "no-cache"',
    );
    expect(requests).toHaveLength(0);
  });

  it("passes an out-of-range retry option to the layer that owns it", async () => {
    const api = createAPI({ baseUrl: BASE_URL });

    await expect(api.get("users", { maxRetries: -1 })).rejects.toThrow(
      '[retry-request] "maxRetries" must be a non-negative integer or Infinity',
    );
    expect(requests).toHaveLength(0);
  });

  it("reports every mistake as a rejection, never as a throw", async () => {
    const api = createAPI({ baseUrl: BASE_URL });

    // @ts-expect-error — deliberately wrong, to prove where it surfaces
    const call = api.get("users", { cacheStrategy: "nope" });

    expect(call).toBeInstanceOf(Promise);
    await expect(call).rejects.toThrow("[create-api]");
  });
});

describe("createInterceptor", () => {
  it("accepts a function", () => {
    expect(() => createInterceptor(async (url, config, next) => next(url, config))).not.toThrow();
  });

  it("refuses anything else", () => {
    // @ts-expect-error — an interceptor is a function
    expect(() => createInterceptor(undefined)).toThrow(
      "[create-api] an interceptor must be a function",
    );
  });
});
