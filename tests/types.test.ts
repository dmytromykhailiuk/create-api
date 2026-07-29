/**
 * Type-level tests. Everything here is checked by `tsc` and run by nobody:
 * the calls live inside {@link typeCheck} thunks that are never invoked, so a
 * file full of deliberately wrong requests never touches the network.
 */

import { describe, expectTypeOf, it } from "vitest";
import {
  type Api,
  type BodylessRequestOptions,
  type CacheStrategy,
  type CreateApiOptions,
  type HttpInterceptor,
  type NextHandler,
  type RequestOptions,
  createAPI,
  createInterceptor,
} from "../src/index";

/** Compiled, never called. */
const typeCheck = (_thunk: () => unknown): void => undefined;

const api = createAPI({ baseUrl: "https://api.example" });

describe("the client", () => {
  it("answers every method with a Response", () => {
    expectTypeOf(createAPI).returns.toEqualTypeOf<Api>();
    expectTypeOf(api.get).returns.resolves.toEqualTypeOf<Response>();
    expectTypeOf(api.post).returns.resolves.toEqualTypeOf<Response>();
    expectTypeOf(api.query).returns.resolves.toEqualTypeOf<Response>();
  });

  it("needs a url and nothing else", () => {
    expectTypeOf(api.get).parameter(0).toEqualTypeOf<string>();
    expectTypeOf(api.post).parameter(1).toEqualTypeOf<RequestOptions | undefined>();
    typeCheck(() => api.get("users"));
    typeCheck(() => api.post("users"));
  });

  it("takes no options object at all in createAPI", () => {
    typeCheck(() => createAPI());
    typeCheck(() => createAPI({}));
    expectTypeOf(createAPI).parameter(0).toEqualTypeOf<CreateApiOptions | undefined>();
  });

  it("hands back an unregister function", () => {
    expectTypeOf(api.registerInterceptor).returns.toEqualTypeOf<() => void>();
  });

  it("rejects a url that is not a string", () => {
    // @ts-expect-error — the url is required
    typeCheck(() => api.get());
    // @ts-expect-error — and it is a string
    typeCheck(() => api.get(new URL("https://api.example/users")));
  });
});

describe("the request options", () => {
  it("carries the fetch init", () => {
    typeCheck(() =>
      api.post("users", {
        body: JSON.stringify({ name: "Ada" }),
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        mode: "cors",
        redirect: "follow",
        integrity: "sha256-…",
        keepalive: true,
        referrerPolicy: "no-referrer",
        signal: new AbortController().signal,
      }),
    );
  });

  it("carries the retry options", () => {
    typeCheck(() =>
      api.get("users", {
        maxRetries: 3,
        retryBaseDelay: 500,
        exponentialBackoff: false,
        retryOnlyOnConnectionFailure: true,
        maxDelay: 10_000,
        shouldRetry: (error, attempt) => attempt < 2 && error instanceof Response,
        onRetry: ({ error, attempt, delay }) => void [error, attempt, delay],
      }),
    );
  });

  it("owns the method — the function you called already chose it", () => {
    // @ts-expect-error — method is not yours to set
    typeCheck(() => api.get("users", { method: "POST" }));
  });

  it("owns the first-attempt rule — the method decides it", () => {
    // @ts-expect-error — derived from the method, not configurable
    typeCheck(() => api.get("users", { ignoreConnectionForFirstAttempt: true }));
  });

  it("rejects an option that does not exist", () => {
    // @ts-expect-error — no such option
    typeCheck(() => api.get("users", { timeout: 1000 }));
  });

  it("keeps a body away from the methods that cannot carry one", () => {
    expectTypeOf(api.get).parameter(1).toEqualTypeOf<BodylessRequestOptions | undefined>();
    expectTypeOf(api.head).parameter(1).toEqualTypeOf<BodylessRequestOptions | undefined>();
    // @ts-expect-error — fetch throws for a GET with a body
    typeCheck(() => api.get("users", { body: "{}" }));
    // @ts-expect-error — and for a HEAD with one
    typeCheck(() => api.head("users", { body: "{}" }));
  });

  it("lets QUERY carry one, which is the point of QUERY", () => {
    typeCheck(() => api.query("users", { body: JSON.stringify({ filter: "active" }) }));
    typeCheck(() => api.delete("users/1", { body: JSON.stringify({ reason: "spam" }) }));
  });
});

describe("the cache options", () => {
  it("names the three strategies", () => {
    expectTypeOf<CacheStrategy>().toEqualTypeOf<"cache-first" | "network-first" | "no-cache">();
    typeCheck(() => api.get("users", { cacheStrategy: "cache-first" }));
    typeCheck(() => api.get("users", { cacheStrategy: "network-first" }));
    typeCheck(() => api.get("users", { cacheStrategy: "no-cache" }));
  });

  it("rejects a strategy it does not have", () => {
    // @ts-expect-error — not one of the three
    typeCheck(() => api.get("users", { cacheStrategy: "stale-while-revalidate" }));
  });

  it("takes a bucket where a strategy stores something", () => {
    typeCheck(() => api.get("users", { cacheStrategy: "cache-first", cacheName: "assets" }));
    typeCheck(() =>
      api.get("users", { cacheStrategy: "cache-first", cacheName: "assets", maxSize: 50 }),
    );
    typeCheck(() =>
      api.get("users", { cacheStrategy: "network-first", cacheName: "api", maxSize: 50 }),
    );
  });

  it("refuses a bucket where nothing is stored", () => {
    // @ts-expect-error — there is no strategy to read it
    typeCheck(() => api.get("users", { cacheName: "assets" }));
    // @ts-expect-error — no-cache stores nothing
    typeCheck(() => api.get("users", { cacheStrategy: "no-cache", cacheName: "assets" }));
  });

  it("refuses a cap on the shared bucket, which belongs to everyone", () => {
    // @ts-expect-error — maxSize needs a cacheName of your own
    typeCheck(() => api.get("users", { cacheStrategy: "cache-first", maxSize: 50 }));
    typeCheck(() =>
      // @ts-expect-error — an undefined cacheName is still the shared bucket
      api.get("users", { cacheStrategy: "network-first", cacheName: undefined, maxSize: 50 }),
    );
  });

  it("keeps isOnlineFn to the strategy that asks the question", () => {
    typeCheck(() => api.get("users", { cacheStrategy: "network-first", isOnlineFn: () => true }));
    typeCheck(() =>
      api.get("users", { cacheStrategy: "network-first", isOnlineFn: async () => true }),
    );
    // @ts-expect-error — cache-first never asks whether you are online
    typeCheck(() => api.get("users", { cacheStrategy: "cache-first", isOnlineFn: () => true }));
    // @ts-expect-error — and neither does a request without a strategy
    typeCheck(() => api.get("users", { isOnlineFn: () => true }));
  });

  it("accepts the same object as a client-wide default", () => {
    expectTypeOf<CreateApiOptions["defaultOptions"]>().toEqualTypeOf<RequestOptions | undefined>();
    typeCheck(() =>
      createAPI({
        defaultOptions: { cacheStrategy: "network-first", cacheName: "api", maxSize: 100 },
      }),
    );
  });
});

describe("interceptors", () => {
  it("types its three arguments and its result", () => {
    expectTypeOf<HttpInterceptor>().parameter(0).toEqualTypeOf<string>();
    expectTypeOf<HttpInterceptor>().parameter(1).toEqualTypeOf<RequestInit>();
    expectTypeOf<HttpInterceptor>().parameter(2).toEqualTypeOf<NextHandler>();
    expectTypeOf<HttpInterceptor>().returns.resolves.toEqualTypeOf<Response>();
  });

  it("infers them for an inline interceptor", () => {
    createInterceptor((url, config, next) => {
      expectTypeOf(url).toEqualTypeOf<string>();
      expectTypeOf(config).toEqualTypeOf<RequestInit>();
      return next(url, config);
    });
  });

  it("must return a promise of a Response", () => {
    // @ts-expect-error — a string is not a Response
    typeCheck(() => createInterceptor(async () => "not a response"));
    // @ts-expect-error — and it has to be awaited
    typeCheck(() => createInterceptor(() => new Response("sync")));
  });

  it("accepts an array of them at build time", () => {
    expectTypeOf<CreateApiOptions["interceptors"]>().toEqualTypeOf<HttpInterceptor[] | undefined>();
    typeCheck(() =>
      createAPI({ interceptors: [createInterceptor((url, config, next) => next(url, config))] }),
    );
  });
});
