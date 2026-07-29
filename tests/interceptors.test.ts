import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type HttpInterceptor, createAPI, createInterceptor } from "../src/index";
import {
  BASE_URL,
  cleanup,
  counting,
  failsThenSucceeds,
  failure,
  initOnline,
  ok,
  pending,
  requests,
  respondWith,
  setup,
} from "./helpers";

beforeEach(async () => {
  setup();
  await initOnline();
});
afterEach(cleanup);

/** An interceptor that writes its name into a shared log, in and out. */
const tracer =
  (name: string, log: string[]): HttpInterceptor =>
  async (url, config, next) => {
    log.push(`${name} →`);
    const response = await next(url, config);
    log.push(`${name} ←`);
    return response;
  };

describe("the chain", () => {
  it("runs the first interceptor outermost", async () => {
    const log: string[] = [];
    const api = createAPI({
      baseUrl: BASE_URL,
      interceptors: [tracer("one", log), tracer("two", log)],
    });

    await api.get("users");

    expect(log).toEqual(["one →", "two →", "two ←", "one ←"]);
  });

  it("passes the url and config it was given to the next link", async () => {
    const api = createAPI({
      baseUrl: BASE_URL,
      interceptors: [
        (url, config, next) =>
          next(`${url}?traced=1`, {
            ...config,
            headers: { ...config.headers, "X-Trace": "abc" },
          }),
      ],
    });

    await api.get("users");

    expect(requests[0]?.url).toBe(`${BASE_URL}/users?traced=1`);
    expect(requests[0]?.headers.get("X-Trace")).toBe("abc");
    expect(requests[0]?.method).toBe("GET");
  });

  it("stops the chain where an interceptor answers on its own", async () => {
    const inner = vi.fn<HttpInterceptor>(async (url, config, next) => next(url, config));
    const api = createAPI({
      baseUrl: BASE_URL,
      interceptors: [async () => ok("from the interceptor"), inner],
    });

    const response = await api.get("users");

    await expect(response.text()).resolves.toBe("from the interceptor");
    expect(inner).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });

  it("rejects the call with whatever an interceptor throws", async () => {
    const api = createAPI({
      baseUrl: BASE_URL,
      interceptors: [
        async () => {
          throw new Error("no token");
        },
      ],
    });

    await expect(api.get("users")).rejects.toThrow("no token");
    expect(requests).toHaveLength(0);
  });

  it("sees the failed Response as a rejection it can handle", async () => {
    respondWith(() => failure(418));
    const api = createAPI({
      baseUrl: BASE_URL,
      interceptors: [
        async (url, config, next) =>
          next(url, config).catch((error) =>
            error instanceof Response && error.status === 418
              ? ok("teapot handled")
              : Promise.reject(error),
          ),
      ],
    });

    await expect(api.get("brew").then((response) => response.text())).resolves.toBe(
      "teapot handled",
    );
  });
});

describe("an auth interceptor", () => {
  /** The shape the docs use: a token read at request time, not at build time. */
  const authInterceptor = (getToken: () => string | null) =>
    createInterceptor(async (url, config, next) => {
      const token = getToken();
      if (!token) return next(url, config);

      const headers = new Headers(config.headers);
      headers.set("Authorization", `Bearer ${token}`);
      return next(url, { ...config, headers });
    });

  it("adds the token to every request", async () => {
    const api = createAPI({
      baseUrl: BASE_URL,
      interceptors: [authInterceptor(() => "t-1")],
    });

    await api.get("users");
    await api.post("users", { body: "{}" });

    expect(requests.map((request) => request.headers.get("Authorization"))).toEqual([
      "Bearer t-1",
      "Bearer t-1",
    ]);
  });

  it("reads the token per request, so a refresh lands on the next one", async () => {
    let token = "t-1";
    const api = createAPI({ baseUrl: BASE_URL, interceptors: [authInterceptor(() => token)] });

    await api.get("users");
    token = "t-2";
    await api.get("users");

    expect(requests.map((request) => request.headers.get("Authorization"))).toEqual([
      "Bearer t-1",
      "Bearer t-2",
    ]);
  });

  it("sends no header at all when there is no token", async () => {
    const api = createAPI({ baseUrl: BASE_URL, interceptors: [authInterceptor(() => null)] });

    await api.get("public");

    expect(requests[0]?.headers.has("Authorization")).toBe(false);
  });

  it("refreshes on a 401 and replays the request once", async () => {
    let token = "expired";
    let refreshes = 0;
    respondWith((_url, init) =>
      new Headers(init.headers).get("Authorization") === "Bearer fresh" ? ok("data") : failure(401),
    );

    const api = createAPI({
      baseUrl: BASE_URL,
      interceptors: [
        // Outermost: it replays through the whole chain below it, so the auth
        // interceptor re-reads the token it just refreshed.
        async (url, config, next) =>
          next(url, config).catch(async (error) => {
            if (!(error instanceof Response) || error.status !== 401) throw error;
            refreshes++;
            token = "fresh";
            return next(url, config);
          }),
        authInterceptor(() => token),
      ],
    });

    await expect(api.get("users").then((response) => response.text())).resolves.toBe("data");
    expect(refreshes).toBe(1);
    expect(requests).toHaveLength(2);
  });
});

describe("registerInterceptor", () => {
  it("appends after the ones the client was built with", async () => {
    const log: string[] = [];
    const api = createAPI({ baseUrl: BASE_URL, interceptors: [tracer("built-in", log)] });

    api.registerInterceptor(tracer("late", log));
    await api.get("users");

    expect(log).toEqual(["built-in →", "late →", "late ←", "built-in ←"]);
  });

  it("returns a function that removes it again", async () => {
    const log: string[] = [];
    const api = createAPI({ baseUrl: BASE_URL });

    const unregister = api.registerInterceptor(tracer("temporary", log));
    await api.get("users");
    unregister();
    await api.get("users");

    expect(log).toEqual(["temporary →", "temporary ←"]);
  });

  it("is idempotent, so removing twice is harmless", async () => {
    const api = createAPI({ baseUrl: BASE_URL });
    const unregister = api.registerInterceptor(async (url, config, next) => next(url, config));

    unregister();
    expect(() => unregister()).not.toThrow();
    await expect(api.get("users")).resolves.toBeInstanceOf(Response);
  });

  it("never writes into the array the caller passed in", async () => {
    const interceptors: HttpInterceptor[] = [];
    const api = createAPI({ baseUrl: BASE_URL, interceptors });

    api.registerInterceptor(async (url, config, next) => next(url, config));

    expect(interceptors).toHaveLength(0);
  });

  it("applies to the next attempt of a request already in flight", async () => {
    vi.useFakeTimers();
    const attempt = failsThenSucceeds(1);
    const seen: string[] = [];
    const api = createAPI({ baseUrl: BASE_URL });

    const call = pending(api.get("users", { maxRetries: 1, retryBaseDelay: 100 }));
    await vi.advanceTimersByTimeAsync(1);
    api.registerInterceptor(async (url, config, next) => {
      seen.push(url);
      return next(url, config);
    });
    await vi.advanceTimersByTimeAsync(500);

    await expect(call).resolves.toBeInstanceOf(Response);
    expect(attempt.calls).toBe(2);
    // Registered after the first attempt had already gone out.
    expect(seen).toEqual([`${BASE_URL}/users`]);
  });

  it("rejects anything that is not a function", () => {
    const api = createAPI({ baseUrl: BASE_URL });

    // @ts-expect-error — an interceptor is a function
    expect(() => api.registerInterceptor("nope")).toThrow(
      "[create-api] an interceptor must be a function",
    );
  });
});

describe("createInterceptor", () => {
  it("hands back the very same function", () => {
    const fn: HttpInterceptor = async (url, config, next) => next(url, config);
    expect(createInterceptor(fn)).toBe(fn);
  });

  it("refuses a non-function early, where the mistake was made", () => {
    // @ts-expect-error — an interceptor is a function
    expect(() => createInterceptor(42)).toThrow("[create-api] an interceptor must be a function");
  });

  it("runs its result like any other interceptor", async () => {
    counting();
    const api = createAPI({
      baseUrl: BASE_URL,
      interceptors: [createInterceptor(async (url, config, next) => next(`${url}/v2`, config))],
    });

    await api.get("users");

    expect(requests[0]?.url).toBe(`${BASE_URL}/users/v2`);
  });
});
