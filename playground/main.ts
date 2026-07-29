import { NetworkConnection } from "@dmytromykhailiuk/network-connection";
import {
  type HttpInterceptor,
  type RequestOptions,
  createAPI,
  createInterceptor,
} from "../src/index";

/* ── tiny DOM helpers ─────────────────────────────────────────────── */

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const input = (id: string) => $(id) as HTMLInputElement;
const select = (id: string) => $(id) as HTMLSelectElement;
const on = (id: string, fn: () => void | Promise<void>) =>
  $(id).addEventListener("click", () => void fn());

const logEl = $("log");
const log = (key: string, message: string) => {
  const line = document.createElement("div");
  line.innerHTML = `<span class="t">${new Date().toLocaleTimeString()}</span><span class="k">${key}</span>`;
  line.append(message);
  logEl.prepend(line);
};

/* ── the connection layer, which is a hard requirement ────────────── */

// A file served by this very dev server: reachable exactly while the browser
// has a network, which is the whole question NetworkConnection answers.
const HEALTHCHECK_URL = "./health.txt";

const paintNetwork = () => {
  const badge = $("net-badge");
  let online: boolean;
  try {
    online = NetworkConnection.isOnline;
  } catch {
    badge.textContent = "not initialized";
    badge.className = "badge off";
    $("net-value").textContent = "Every method of the API would refuse to run.";
    return;
  }
  badge.textContent = online ? "online" : "offline";
  badge.className = `badge ${online ? "on" : "off"}`;
  $("net-value").textContent = online
    ? `healthcheck ${HEALTHCHECK_URL} answered — writes go out immediately.`
    : `healthcheck ${HEALTHCHECK_URL} failed — writes park, reads still try once.`;
};

// Every 2s: catches the silent drops where no `offline` event ever fires.
// Pressing a button before this resolves is exactly the error the library
// gives you for using the API without an initialized connection layer.
void NetworkConnection.init(HEALTHCHECK_URL, { pingInterval: 2000 }).then(paintNetwork);
paintNetwork();
window.addEventListener("online", () => setTimeout(paintNetwork, 300));
window.addEventListener("offline", paintNetwork);
setInterval(paintNetwork, 500);

/* ── the client ───────────────────────────────────────────────────── */

// No baseUrl: the playground's urls are relative to this dev server anyway,
// and leaving it empty keeps `./data.json` exactly as typed.
const api = createAPI();

const rows = $("attempts");
let attempts = 0;
let lastAt = 0;
let controller = new AbortController();

const addRow = (request: string, outcome: string) => {
  const now = Date.now();
  const gap = lastAt ? `${now - lastAt} ms` : "—";
  lastAt = now;
  let network: string;
  try {
    network = NetworkConnection.isOnline ? "online" : "offline";
  } catch {
    network = "—";
  }
  const row = document.createElement("tr");
  row.innerHTML = `<td>${++attempts}</td><td>${new Date().toLocaleTimeString()}</td><td>${gap}</td><td>${request}</td><td>${outcome}</td><td>${network}</td>`;
  rows.prepend(row);
};

/* ── the interceptors ─────────────────────────────────────────────── */

/**
 * The one every app writes. The token is read when the request is made, so
 * editing the field mid-backoff changes what the *next* attempt sends.
 */
const authInterceptor = createInterceptor(async (url, config, next) => {
  const token = input("i-token").value.trim();
  if (!token) return next(url, config);

  const headers = new Headers(config.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return next(url, { ...config, headers });
});

/** Watches every attempt go past, without changing any of them. */
const traceInterceptor = createInterceptor(async (url, config, next) => {
  const auth = new Headers(config.headers).get("Authorization") ?? "no token";
  const label = `${config.method} ${url} · ${auth}`;
  try {
    const response = await next(url, config);
    addRow(label, `${response.status}`);
    return response;
  } catch (error) {
    addRow(label, error instanceof Response ? `${error.status}` : "network error");
    throw error;
  }
});

/**
 * Stands in for a server having a bad day: fails the first N attempts of a
 * run without touching the network. An interceptor that never calls `next`
 * is the whole mocking story.
 */
let flakyAttempts = 0;
const flakyInterceptor: HttpInterceptor = async (url, config, next) => {
  const failures = Number(input("i-fails").value);
  if (++flakyAttempts <= failures) {
    throw new Response(`flaky: attempt ${flakyAttempts} of ${failures} rejected`, {
      status: 503,
    });
  }
  return next(url, config);
};

let unregisters: Array<() => void> = [];

const rebuildChain = () => {
  for (const unregister of unregisters) unregister();
  unregisters = [];

  const chain: Array<[string, HttpInterceptor]> = [];
  if (input("i-trace").checked) chain.push(["trace", traceInterceptor]);
  if (input("i-auth").checked) chain.push(["auth", authInterceptor]);
  if (input("i-flaky").checked) chain.push(["flaky", flakyInterceptor]);

  for (const [, interceptor] of chain) unregisters.push(api.registerInterceptor(interceptor));

  $("chain-badge").textContent = String(chain.length);
  $("chain-value").textContent = chain.length
    ? `${chain.map(([name]) => name).join(" → ")} → fetch`
    : "fetch";
};

for (const id of ["i-trace", "i-auth", "i-flaky"]) {
  input(id).addEventListener("change", rebuildChain);
}
rebuildChain();

/* ── the options ──────────────────────────────────────────────────── */

const readOptions = (): RequestOptions => {
  const base = {
    maxRetries: Number(input("o-max").value),
    retryBaseDelay: Number(input("o-base").value),
    maxDelay: Number(input("o-cap").value),
    exponentialBackoff: input("o-expo").checked,
    retryOnlyOnConnectionFailure: input("o-only").checked,
    signal: controller.signal,
  };

  const cacheName = input("o-bucket").value.trim() || undefined;
  const maxSize = Number(input("o-size").value);
  const strategy = select("o-strategy").value;

  // The union is discriminated, so each branch carries exactly the cache
  // options its strategy can read — and nothing else compiles.
  if (strategy === "cache-first" && cacheName) {
    return { ...base, cacheStrategy: "cache-first", cacheName, maxSize };
  }
  if (strategy === "network-first" && cacheName) {
    return { ...base, cacheStrategy: "network-first", cacheName, maxSize };
  }
  if (strategy === "no-cache") {
    return { ...base, cacheStrategy: "no-cache" };
  }
  return base;
};

const paintCacheBadge = () => {
  $("cache-badge").textContent = select("o-strategy").value || "none";
};
select("o-strategy").addEventListener("change", () => {
  paintCacheBadge();
  void paintBucket();
});
paintCacheBadge();

const paintBucket = async () => {
  const name = input("o-bucket").value.trim();
  const target = $("cache-value");
  if (!name || !globalThis.caches) {
    target.textContent = "no bucket";
    return;
  }
  if (!(await caches.has(name))) {
    target.textContent = `${name}: empty`;
    return;
  }
  const keys = await (await caches.open(name)).keys();
  target.textContent = keys.length
    ? `${name}:\n${keys.map((request) => request.url).join("\n")}`
    : `${name}: empty`;
};
void paintBucket();

/* ── running one ──────────────────────────────────────────────────── */

let started = 0;

/** Shared by both buttons: the retry loop narrating what it is doing. */
const retryLogging = {
  onRetry: ({ attempt, delay }: { attempt: number; delay: number }) =>
    log("onRetry", `attempt ${attempt} failed — waiting ${Math.round(delay)} ms`),
};

const send = async (method: "get" | "post", url: string) => {
  controller = new AbortController();
  flakyAttempts = 0;
  const run = ++started;
  const options = readOptions();
  $("req-badge").textContent = `${method} in flight`;
  $("req-value").textContent = `#${run} ${method.toUpperCase()} ${url}…`;
  log("run", `#${run} ${method.toUpperCase()} ${url}`);

  try {
    const response =
      method === "get"
        ? await api.get(url, { ...options, ...retryLogging })
        : await api.post(url, {
            ...options,
            ...retryLogging,
            body: JSON.stringify({ sentAt: new Date().toISOString() }),
            headers: { "Content-Type": "application/json" },
          });

    const body = await response.text();
    $("req-badge").textContent = `${response.status}`;
    $("req-value").textContent = body.slice(0, 400);
    log("resolved", `#${run} → ${response.status}`);
  } catch (error) {
    const message =
      error instanceof Response
        ? `${error.status} ${await error.text()}`
        : error instanceof Error
          ? error.message
          : String(error);
    $("req-badge").textContent = "rejected";
    $("req-value").textContent = `rejected: ${message}`;
    log("rejected", `#${run} → ${message}`);
  } finally {
    void paintBucket();
  }
};

on("get", () => send("get", input("r-url").value.trim()));
on("post", () => send("post", input("r-url").value.trim()));
on("get-missing", () => send("get", "missing.json"));

on("abort", () => {
  controller.abort(new Error("aborted from the playground"));
  log("abort", "signal aborted");
});

on("cache-clear", async () => {
  const name = input("o-bucket").value.trim();
  if (!name || !globalThis.caches) return;
  log("cache", (await caches.delete(name)) ? `deleted ${name}` : `${name} did not exist`);
  await paintBucket();
});

on("clear", () => {
  rows.replaceChildren();
  logEl.replaceChildren();
  attempts = 0;
  lastAt = 0;
});
