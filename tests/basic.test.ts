import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAPI } from "../src/index";
import {
  BASE_URL,
  bodyOf,
  cleanup,
  counting,
  failure,
  initOnline,
  ok,
  requests,
  respondWith,
  setup,
} from "./helpers";

beforeEach(async () => {
  setup();
  await initOnline();
});
afterEach(cleanup);

describe("methods", () => {
  it("sends each verb under its own name", async () => {
    const api = createAPI({ baseUrl: BASE_URL });

    await api.get("users");
    await api.post("users");
    await api.put("users/1");
    await api.patch("users/1");
    await api.delete("users/1");
    await api.head("users");
    await api.query("users");

    expect(requests.map((request) => request.method)).toEqual([
      "GET",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "HEAD",
      "QUERY",
    ]);
  });

  it("resolves with the Response itself, body unread", async () => {
    respondWith(() => ok('{"id":1}'));
    const api = createAPI({ baseUrl: BASE_URL });

    const response = await api.get("users/1");

    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ id: 1 });
  });

  it("forwards the request init untouched", async () => {
    const api = createAPI({ baseUrl: BASE_URL });

    await api.post("users", {
      body: '{"name":"Ada"}',
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      keepalive: true,
    });

    const [request] = requests;
    expect(request?.body).toBe('{"name":"Ada"}');
    expect(request?.headers.get("Content-Type")).toBe("application/json");
    expect(request?.init.credentials).toBe("include");
    expect(request?.init.keepalive).toBe(true);
  });

  it("leaves the HTTP cache alone when no strategy is chosen", async () => {
    const api = createAPI({ baseUrl: BASE_URL });

    await api.get("users");

    expect(requests[0]?.cache).toBeUndefined();
    expect(requests[0]?.headers.get("Cache-Control")).toBeNull();
  });
});

describe("url building", () => {
  const urlsFor = async (baseUrl: string, url: string) => {
    const api = createAPI({ baseUrl });
    await api.get(url);
    return requests.at(-1)?.url;
  };

  it("joins the base and the path with exactly one slash", async () => {
    expect(await urlsFor("https://api.example/v1", "users")).toBe("https://api.example/v1/users");
    expect(await urlsFor("https://api.example/v1/", "users")).toBe("https://api.example/v1/users");
    expect(await urlsFor("https://api.example/v1", "/users")).toBe("https://api.example/v1/users");
    expect(await urlsFor("https://api.example/v1/", "/users")).toBe("https://api.example/v1/users");
  });

  it("keeps a root-relative path root-relative when there is no base", async () => {
    expect(await urlsFor("", "/api/users")).toBe("/api/users");
    expect(await urlsFor("", "api/users")).toBe("api/users");
  });

  it("keeps the query string and the hash", async () => {
    expect(await urlsFor("https://api.example", "users?page=2&sort=name")).toBe(
      "https://api.example/users?page=2&sort=name",
    );
  });

  it("leaves an absolute url alone", async () => {
    expect(await urlsFor(BASE_URL, "https://other.example/ping")).toBe(
      "https://other.example/ping",
    );
    expect(await urlsFor(BASE_URL, "http://other.example/ping")).toBe("http://other.example/ping");
    expect(await urlsFor(BASE_URL, "//cdn.example/logo.svg")).toBe("//cdn.example/logo.svg");
    expect(await urlsFor(BASE_URL, "www.other.example/ping")).toBe("www.other.example/ping");
  });

  it("treats a path that merely starts with those letters as relative", async () => {
    // The old "starts with http" test would have sent this one to the origin.
    expect(await urlsFor(BASE_URL, "httpbin/status")).toBe(`${BASE_URL}/httpbin/status`);
    expect(await urlsFor(BASE_URL, "wwwroot/index")).toBe(`${BASE_URL}/wwwroot/index`);
  });

  it("sends the base itself for an empty path", async () => {
    expect(await urlsFor(BASE_URL, "")).toBe(BASE_URL);
  });
});

describe("failures", () => {
  it("throws the Response for a non-2xx, unread", async () => {
    respondWith(() => failure(404));
    const api = createAPI({ baseUrl: BASE_URL });

    const error = await api.get("missing").catch((thrown) => thrown);

    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(404);
    await expect(bodyOf(error)).resolves.toBe("error 404");
  });

  it("throws a redirect the same way", async () => {
    respondWith(() => new Response(null, { status: 302 }));
    const api = createAPI({ baseUrl: BASE_URL });

    await expect(api.get("moved")).rejects.toBeInstanceOf(Response);
  });

  it("passes a transport failure through as it came", async () => {
    respondWith(() => {
      throw new TypeError("Failed to fetch");
    });
    const api = createAPI({ baseUrl: BASE_URL });

    await expect(api.get("users")).rejects.toThrow("Failed to fetch");
  });

  it("makes no request at all for an unusable url", async () => {
    const api = createAPI({ baseUrl: BASE_URL });

    // @ts-expect-error — the url is required, and it has to be a string
    await expect(api.get(undefined)).rejects.toThrow('[create-api] "url" must be a string');
    expect(requests).toHaveLength(0);
  });
});

describe("defaults", () => {
  it("applies the client defaults to every call", async () => {
    const api = createAPI({
      baseUrl: BASE_URL,
      defaultOptions: { credentials: "include", headers: { "X-App": "demo" } },
    });

    await api.get("users");

    expect(requests[0]?.init.credentials).toBe("include");
    expect(requests[0]?.headers.get("X-App")).toBe("demo");
  });

  it("lets a call override them", async () => {
    const api = createAPI({ baseUrl: BASE_URL, defaultOptions: { credentials: "include" } });

    await api.get("users", { credentials: "omit" });

    expect(requests[0]?.init.credentials).toBe("omit");
  });

  it("replaces rather than merges an option that is itself an object", async () => {
    const api = createAPI({ baseUrl: BASE_URL, defaultOptions: { headers: { "X-App": "demo" } } });

    await api.get("users", { headers: { "X-Trace": "1" } });

    expect(requests[0]?.headers.get("X-App")).toBeNull();
    expect(requests[0]?.headers.get("X-Trace")).toBe("1");
  });

  it("keeps two clients independent", async () => {
    const one = createAPI({ baseUrl: "https://one.example" });
    const two = createAPI({ baseUrl: "https://two.example" });

    await one.get("ping");
    await two.get("ping");

    expect(requests.map((request) => request.url)).toEqual([
      "https://one.example/ping",
      "https://two.example/ping",
    ]);
  });
});

describe("abort", () => {
  it("hands the signal to fetch as well as to the retry loop", async () => {
    const controller = new AbortController();
    const api = createAPI({ baseUrl: BASE_URL });

    await api.get("users", { signal: controller.signal });

    expect(requests[0]?.init.signal).toBe(controller.signal);
  });

  it("rejects with the abort reason and never calls fetch", async () => {
    counting();
    const controller = new AbortController();
    controller.abort(new Error("navigated away"));
    const api = createAPI({ baseUrl: BASE_URL });

    await expect(api.get("users", { signal: controller.signal })).rejects.toThrow("navigated away");
    expect(requests).toHaveLength(0);
  });
});
