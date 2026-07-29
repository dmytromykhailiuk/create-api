/**
 * The connection layer is a hard precondition, not an integration: without it
 * the retry loop cannot tell a dead connection from a server error and
 * `network-first` cannot tell whether to trust the network. Nothing here is
 * allowed to degrade silently.
 */

import { NetworkConnection } from "@dmytromykhailiuk/network-connection";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAPI } from "../src/index";
import {
  BASE_URL,
  cleanup,
  counting,
  flushAsync,
  initOffline,
  initOnline,
  pending,
  requests,
  seedCache,
  setup,
} from "./helpers";

const MESSAGE = "[create-api] NetworkConnection.init() must be called before using the API";

beforeEach(() => {
  setup();
  NetworkConnection.destroy();
});
afterEach(cleanup);

describe("before init()", () => {
  it("builds the client happily — it is the requests that need the network", () => {
    expect(() => createAPI({ baseUrl: BASE_URL })).not.toThrow();
  });

  it("refuses every method, before a request is made", async () => {
    counting();
    const api = createAPI({ baseUrl: BASE_URL });

    for (const call of [
      api.get("users"),
      api.post("users", { body: "{}" }),
      api.put("users/1", { body: "{}" }),
      api.patch("users/1", { body: "{}" }),
      api.delete("users/1"),
      api.head("users"),
      api.query("users"),
    ]) {
      await expect(call).rejects.toThrow(MESSAGE);
    }
    expect(requests).toHaveLength(0);
  });

  it("refuses even when a cached answer would have been available", async () => {
    await seedCache(`${BASE_URL}/feed`, "stored");
    const api = createAPI({ baseUrl: BASE_URL });

    await expect(api.get("feed", { cacheStrategy: "cache-first" })).rejects.toThrow(MESSAGE);
    await expect(api.get("feed", { cacheStrategy: "network-first" })).rejects.toThrow(MESSAGE);
  });

  it("rejects rather than throwing, so one catch covers every failure", async () => {
    const api = createAPI({ baseUrl: BASE_URL });

    const call = api.get("users");
    expect(call).toBeInstanceOf(Promise);
    await expect(call).rejects.toThrow(MESSAGE);
  });
});

describe("after destroy()", () => {
  it("refuses the next request the same way", async () => {
    await initOnline();
    const api = createAPI({ baseUrl: BASE_URL });
    await expect(api.get("users")).resolves.toBeInstanceOf(Response);

    NetworkConnection.destroy();

    await expect(api.get("users")).rejects.toThrow(MESSAGE);
  });

  it("fails a request that was parked waiting for the connection", async () => {
    vi.useFakeTimers();
    await initOffline();
    const api = createAPI({ baseUrl: BASE_URL });

    const call = pending(api.post("users", { body: "{}" }));
    await flushAsync();
    NetworkConnection.destroy();
    await flushAsync();

    // The layer that was the only thing able to wake this call is gone;
    // carrying on would mean guessing.
    await expect(call).rejects.toThrow("[network-connection]");
    expect(requests).toHaveLength(0);
  });
});
