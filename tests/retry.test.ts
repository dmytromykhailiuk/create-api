import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAPI } from "../src/index";
import {
  BASE_URL,
  cleanup,
  counting,
  failsThenSucceeds,
  failure,
  flushAsync,
  gaps,
  goOffline,
  goOnline,
  initOffline,
  initOnline,
  pending,
  requests,
  respondWith,
  setup,
} from "./helpers";

beforeEach(() => {
  setup();
  vi.useFakeTimers();
});
afterEach(cleanup);

describe("the budget", () => {
  it("does not retry by default", async () => {
    await initOnline();
    const attempt = failsThenSucceeds(1);
    const api = createAPI({ baseUrl: BASE_URL });

    await expect(api.get("users")).rejects.toBeInstanceOf(Response);
    expect(attempt.calls).toBe(1);
  });

  it("retries up to maxRetries and resolves as soon as it can", async () => {
    await initOnline();
    const attempt = failsThenSucceeds(2, "third time lucky");
    const api = createAPI({ baseUrl: BASE_URL });

    const call = pending(api.get("users", { maxRetries: 3, retryBaseDelay: 100 }));
    await vi.advanceTimersByTimeAsync(1000);

    await expect(call.then((response) => response.text())).resolves.toBe("third time lucky");
    expect(attempt.calls).toBe(3);
  });

  it("rejects with the last failure once the budget is gone", async () => {
    await initOnline();
    respondWith(() => failure(503));
    const api = createAPI({ baseUrl: BASE_URL });

    const call = pending(api.get("users", { maxRetries: 2, retryBaseDelay: 100 }));
    await vi.advanceTimersByTimeAsync(1000);

    const error = await call.catch((thrown) => thrown);
    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(503);
    expect(requests).toHaveLength(3);
  });

  it("takes its defaults from the client", async () => {
    await initOnline();
    const attempt = failsThenSucceeds(2);
    const api = createAPI({
      baseUrl: BASE_URL,
      defaultOptions: { maxRetries: 2, retryBaseDelay: 50 },
    });

    const call = pending(api.get("users"));
    await vi.advanceTimersByTimeAsync(1000);

    await expect(call).resolves.toBeInstanceOf(Response);
    expect(attempt.calls).toBe(3);
  });
});

describe("the delays", () => {
  it("backs off exponentially from the base", async () => {
    await initOnline();
    respondWith(() => failure(500));
    const api = createAPI({ baseUrl: BASE_URL });

    const call = pending(api.get("users", { maxRetries: 3, retryBaseDelay: 100 }));
    await vi.advanceTimersByTimeAsync(10_000);
    await call.catch(() => undefined);

    expect(requests).toHaveLength(4);
    expect(gaps()).toEqual([100, 200, 400]);
  });

  it("waits a flat delay with exponentialBackoff off, up to maxDelay", async () => {
    await initOnline();
    respondWith(() => failure(500));
    const api = createAPI({ baseUrl: BASE_URL });

    const call = pending(
      api.get("users", {
        maxRetries: 3,
        retryBaseDelay: 100,
        exponentialBackoff: false,
        maxDelay: 100,
      }),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await call.catch(() => undefined);

    expect(gaps()).toEqual([100, 100, 100]);
  });
});

describe("the hooks", () => {
  it("hands shouldRetry the thrown Response, so a status can decide", async () => {
    await initOnline();
    respondWith(() => failure(404));
    const api = createAPI({ baseUrl: BASE_URL });
    const seen: number[] = [];

    const call = pending(
      api.get("missing", {
        maxRetries: 5,
        retryBaseDelay: 10,
        shouldRetry: (error) => {
          if (error instanceof Response) seen.push(error.status);
          return error instanceof Response && error.status >= 500;
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    await call.catch(() => undefined);

    expect(seen).toEqual([404]);
    // Asked once, answered "no" — the remaining budget is left unspent.
    expect(requests).toHaveLength(1);
  });

  it("reports every retry through onRetry", async () => {
    await initOnline();
    const server = failsThenSucceeds(2);
    const api = createAPI({ baseUrl: BASE_URL });
    const retries: Array<{ attempt: number; delay: number }> = [];

    const call = pending(
      api.get("users", {
        maxRetries: 3,
        retryBaseDelay: 100,
        onRetry: ({ attempt, delay }) => retries.push({ attempt, delay }),
      }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    await call;

    expect(retries).toEqual([
      { attempt: 1, delay: 100 },
      { attempt: 2, delay: 200 },
    ]);
    expect(server.calls).toBe(3);
  });

  it("keeps the retry options out of the request itself", async () => {
    await initOnline();
    counting();
    const api = createAPI({ baseUrl: BASE_URL });

    await api.get("users", {
      maxRetries: 1,
      retryBaseDelay: 10,
      exponentialBackoff: false,
      retryOnlyOnConnectionFailure: true,
      maxDelay: 100,
      shouldRetry: () => true,
      onRetry: () => undefined,
    });

    const init = requests[0]?.init as Record<string, unknown>;
    for (const key of [
      "maxRetries",
      "retryBaseDelay",
      "exponentialBackoff",
      "retryOnlyOnConnectionFailure",
      "maxDelay",
      "shouldRetry",
      "onRetry",
      "cacheStrategy",
    ]) {
      expect(init).not.toHaveProperty(key);
    }
  });
});

describe("the connection", () => {
  it("lets a GET try once while the connection is still down", async () => {
    await initOffline();
    const api = createAPI({ baseUrl: BASE_URL });

    // The transport is dead, so the attempt fails — but it was made: a
    // service worker or an HTTP cache could have answered it.
    await expect(api.get("users")).rejects.toThrow("Failed to fetch");
    expect(requests).toHaveLength(1);
  });

  it("does the same for HEAD and QUERY", async () => {
    await initOffline();
    const api = createAPI({ baseUrl: BASE_URL });

    await expect(api.head("users")).rejects.toThrow("Failed to fetch");
    await expect(api.query("users")).rejects.toThrow("Failed to fetch");
    expect(requests).toHaveLength(2);
  });

  it("parks a POST until the connection is verified back", async () => {
    await initOffline();
    counting();
    const api = createAPI({ baseUrl: BASE_URL });

    const call = pending(api.post("users", { body: "{}" }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toHaveLength(0);

    goOnline();
    await flushAsync();

    await expect(call).resolves.toBeInstanceOf(Response);
    expect(requests).toHaveLength(1);
  });

  it("parks the retries of a GET too, so a dead connection costs no attempts", async () => {
    await initOnline();
    respondWith(() => failure(503));
    const api = createAPI({ baseUrl: BASE_URL });

    const call = pending(api.get("users", { maxRetries: 2, retryBaseDelay: 100 }));
    await flushAsync();
    expect(requests).toHaveLength(1);

    goOffline();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(requests).toHaveLength(1);

    goOnline();
    await flushAsync();
    await vi.advanceTimersByTimeAsync(60_000);

    await call.catch(() => undefined);
    expect(requests).toHaveLength(3);
  });

  it("never repeats a request the server answered, with retryOnlyOnConnectionFailure", async () => {
    await initOnline();
    respondWith(() => failure(500));
    const api = createAPI({ baseUrl: BASE_URL });

    const call = pending(
      api.post("orders", {
        body: "{}",
        maxRetries: 5,
        retryBaseDelay: 10,
        retryOnlyOnConnectionFailure: true,
      }),
    );
    await vi.advanceTimersByTimeAsync(1000);

    await expect(call).rejects.toBeInstanceOf(Response);
    expect(requests).toHaveLength(1);
  });
});

describe("abort", () => {
  it("ends a backoff in progress", async () => {
    await initOnline();
    respondWith(() => failure(500));
    const controller = new AbortController();
    const api = createAPI({ baseUrl: BASE_URL });

    const call = pending(
      api.get("users", { maxRetries: 5, retryBaseDelay: 1000, signal: controller.signal }),
    );
    await flushAsync();
    expect(requests).toHaveLength(1);

    controller.abort(new Error("left the page"));
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(call).rejects.toThrow("left the page");
    expect(requests).toHaveLength(1);
  });

  it("ends a request parked waiting for the network", async () => {
    await initOffline();
    const controller = new AbortController();
    const api = createAPI({ baseUrl: BASE_URL });

    const call = pending(api.post("users", { body: "{}", signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort(new Error("left the page"));
    await flushAsync();

    await expect(call).rejects.toThrow("left the page");
    expect(requests).toHaveLength(0);
  });
});
