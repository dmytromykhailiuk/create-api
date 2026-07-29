/**
 * A `fetch` client assembled from three layers that already exist on their
 * own: chainable interceptors, an offline-aware retry loop
 * ({@link https://npmjs.com/package/@dmytromykhailiuk/retry-request | retry-request})
 * and Cache API strategies
 * ({@link https://npmjs.com/package/@dmytromykhailiuk/cache-request | cache-request}).
 *
 * The network state under all of it comes from
 * {@link https://npmjs.com/package/@dmytromykhailiuk/network-connection | NetworkConnection},
 * which is a requirement rather than an enhancement: `NetworkConnection.init()`
 * must have run before the first request, or the call is refused before it
 * starts.
 */

import {
  type CacheFirstOptions,
  type NetworkFirstOptions,
  cacheFirst,
  networkFirst,
} from "@dmytromykhailiuk/cache-request";
import { NetworkConnection } from "@dmytromykhailiuk/network-connection";
import { type RetryOptions, retryRequest } from "@dmytromykhailiuk/retry-request";

/** The rest of the chain: the next interceptor, or `fetch` itself. */
export type NextHandler = (url: string, config: RequestInit) => Promise<Response>;

/**
 * A middleware around one request. Call `next` to continue — with the url and
 * config you want the rest of the chain to see — or return a `Response` of
 * your own to stop the chain there.
 */
export type HttpInterceptor = (
  url: string,
  config: RequestInit,
  next: NextHandler,
) => Promise<Response>;

/** The methods the client exposes, one function each. */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "QUERY";

/**
 * How a request is answered:
 *
 * - `"cache-first"` — a stored response wins; the network runs only on a miss.
 * - `"network-first"` — the network wins; the cache answers while offline.
 * - `"no-cache"` — no stored response is read or written, and the HTTP cache
 *   is bypassed too.
 *
 * Omitting it leaves caching entirely to the browser, which is the default.
 */
export type CacheStrategy = "cache-first" | "network-first" | "no-cache";

/**
 * Everything a request takes that is not about caching: the `fetch` init
 * (minus `method`, which the method you called already decided) and the retry
 * options (minus `ignoreConnectionForFirstAttempt`, which is derived from the
 * method — see {@link createAPI}).
 *
 * The single `signal` is passed to both layers, so aborting it cancels the
 * request in flight *and* the retry loop around it.
 */
export type BaseRequestOptions = Omit<RequestInit, "method"> &
  Omit<RetryOptions, "ignoreConnectionForFirstAttempt">;

/**
 * The cache options are only meaningful next to the strategy that reads them,
 * so without one they are typed away rather than silently ignored.
 */
interface NoCacheOptions {
  cacheName?: never;
  maxSize?: never;
  isOnlineFn?: never;
}

/**
 * Options for a single request. The cache half of it is discriminated by
 * `cacheStrategy`: `cacheName`, `maxSize` and `isOnlineFn` only exist where
 * the strategy that uses them is selected, and `maxSize` still requires a
 * `cacheName` of your own — the shared default bucket is never trimmed.
 */
export type RequestOptions =
  | (BaseRequestOptions & { cacheStrategy?: undefined } & NoCacheOptions)
  | (BaseRequestOptions & { cacheStrategy: "no-cache" } & NoCacheOptions)
  | (BaseRequestOptions & { cacheStrategy: "cache-first" } & CacheFirstOptions & {
        isOnlineFn?: never;
      })
  | (BaseRequestOptions & { cacheStrategy: "network-first" } & NetworkFirstOptions);

/** `Omit` that keeps a union a union instead of collapsing it. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * {@link RequestOptions} without `body`, for the methods that cannot carry
 * one — `fetch` throws a `TypeError` for a `GET` or `HEAD` with a body, and a
 * type error is the cheaper way to find that out.
 */
export type BodylessRequestOptions = DistributiveOmit<RequestOptions, "body">;

export type ApiRequest = (url: string, options?: RequestOptions) => Promise<Response>;

export type BodylessApiRequest = (
  url: string,
  options?: BodylessRequestOptions,
) => Promise<Response>;

/** The client returned by {@link createAPI}. */
export interface Api {
  get: BodylessApiRequest;
  post: ApiRequest;
  put: ApiRequest;
  patch: ApiRequest;
  delete: ApiRequest;
  head: BodylessApiRequest;
  query: ApiRequest;
  /**
   * Adds an interceptor to the end of the chain, after the ones passed to
   * {@link createAPI}, and returns a function that removes it again.
   *
   * The chain is read per attempt, so an interceptor registered mid-flight
   * applies to the next retry — which is what makes a refresh-token
   * interceptor installable after the client exists.
   */
  registerInterceptor: (interceptor: HttpInterceptor) => () => void;
}

export interface CreateApiOptions {
  /**
   * Prefixed to every relative url. Absolute urls are left alone. Defaults to
   * `""`, which sends the url through untouched.
   */
  baseUrl?: string;
  /** The initial chain, outermost first. Copied — the array is never mutated. */
  interceptors?: HttpInterceptor[];
  /**
   * House style for every request, overridden per call by the options passed
   * to the method. A plain shallow merge: an option you set here is replaced,
   * not merged, by the same option there.
   */
  defaultOptions?: RequestOptions;
}

/** Methods that may attempt while the connection is still unconfirmed. */
const SAFE_METHODS: ReadonlySet<HttpMethod> = new Set<HttpMethod>(["GET", "HEAD", "QUERY"]);

const CACHE_STRATEGIES: ReadonlySet<string> = new Set<CacheStrategy>([
  "cache-first",
  "network-first",
  "no-cache",
]);

/**
 * A url that already says where it goes: it carries a scheme (`https://…`),
 * is protocol-relative (`//cdn…`), or starts with `www.`. Everything else is
 * a path, and gets the `baseUrl`.
 */
const ABSOLUTE_URL = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i;

const isAbsolute = (url: string): boolean => ABSOLUTE_URL.test(url) || url.startsWith("www.");

/**
 * Joins with exactly one slash while preserving what each side means: a
 * `baseUrl` keeps its scheme's `//`, and a path keeps the leading slash that
 * makes it root-relative when there is no `baseUrl` to attach it to.
 */
const joinPaths = (base: string, path: string): string => {
  if (!base) return path;
  if (!path) return base;
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
};

const assertString = (value: unknown, name: string): void => {
  if (typeof value !== "string") {
    throw new Error(`[create-api] "${name}" must be a string`);
  }
};

const assertInterceptor = (value: unknown): void => {
  if (typeof value !== "function") {
    throw new Error("[create-api] an interceptor must be a function");
  }
};

const assertCacheStrategy = (value: unknown): void => {
  if (value === undefined) return;
  if (typeof value !== "string" || !CACHE_STRATEGIES.has(value)) {
    throw new Error(
      '[create-api] "cacheStrategy" must be "cache-first", "network-first" or "no-cache"',
    );
  }
};

/**
 * Every `NetworkConnection` member throws until `init()` has run, and both
 * layers below read it. Checking here turns a dependency error surfacing from
 * somewhere inside a retry — or from a strategy's connectivity probe — into
 * one sentence naming the missing call.
 */
const assertConnectionReady = (): void => {
  try {
    void NetworkConnection.isOnline;
  } catch {
    throw new Error("[create-api] NetworkConnection.init() must be called before using the API");
  }
};

/**
 * The real network state, not `navigator.onLine` — which reports `true` for a
 * PWA refreshed while offline, exactly the case `network-first` exists for.
 */
const isOnline = (): boolean => NetworkConnection.isOnline;

/**
 * `Headers` rather than a spread: `headers` may arrive as a `Headers`
 * instance or as an array of pairs, and spreading either of those produces
 * something `fetch` will not read.
 */
const withoutHttpCache = (headers: HeadersInit | undefined): Headers => {
  const merged = new Headers(headers ?? {});
  merged.set("Cache-Control", "no-cache");
  return merged;
};

/**
 * `fetch` resolves for a 500 as happily as for a 200. Everything above this
 * layer — the retry loop, the cache strategies, your `catch` — needs a failed
 * request to *fail*, so a non-2xx response is thrown.
 *
 * The `Response` itself is what gets thrown, unread: the status, the headers
 * and the body are all still there for the caller to inspect.
 */
const safeFetch: NextHandler = (url, config) =>
  fetch(url, config).then((response) => {
    if (!response.ok) throw response;
    return response;
  });

/**
 * Folds the chain into one handler, from the inside out, so that the first
 * interceptor in the array is the outermost — the first to see the request
 * and the last to see the response.
 */
const chainInterceptors = (
  finalFetch: NextHandler,
  interceptors: readonly HttpInterceptor[],
): NextHandler =>
  interceptors.reduceRight<NextHandler>(
    (next, interceptor) => (url, config) => interceptor(url, config, next),
    finalFetch,
  );

/**
 * Identity, for the types: it gives an inline interceptor its parameter types
 * without the ceremony of annotating them, and it is the reason
 * `createInterceptor((url, config, next) => …)` type-checks its arguments.
 */
export const createInterceptor = (fn: HttpInterceptor): HttpInterceptor => {
  assertInterceptor(fn);
  return fn;
};

/** Every option, flattened — the union is the caller's contract, not ours. */
type MergedOptions = BaseRequestOptions & {
  cacheStrategy?: CacheStrategy;
  cacheName?: string;
  maxSize?: number;
  isOnlineFn?: () => boolean | Promise<boolean>;
};

/**
 * Builds a client for one API: a base url, a chain of interceptors, and a set
 * of defaults every request starts from.
 *
 * A request runs through four layers, outside in:
 *
 * ```
 * cache strategy → retry loop → interceptors → fetch
 * ```
 *
 * which is the order that makes each one honest. A cached answer costs
 * nothing, so the strategy is asked first — and a cache hit therefore skips
 * the retries and the interceptors entirely. Retries sit outside the chain so
 * that every attempt re-enters it from the top, which is what lets an
 * interceptor add a freshly refreshed token to the second try. And `fetch` is
 * wrapped so that a non-2xx response throws, because every layer above it
 * needs a failure to look like one.
 *
 * `GET`, `HEAD` and `QUERY` start their first attempt without waiting for the
 * connection to be confirmed — a service worker or a cache may answer them
 * with no network at all. The other methods, which change something on the
 * server, wait. Retries always wait, for every method.
 *
 * `NetworkConnection.init()` must have run before the first request: the
 * retry loop reads the connection state, `network-first` reads it to decide
 * between the network and the cache, and neither has an honest default.
 *
 * @param options See {@link CreateApiOptions}.
 */
export const createAPI = (options: CreateApiOptions = {}): Api => {
  const { baseUrl = "", interceptors = [], defaultOptions = {} } = options;

  assertString(baseUrl, "baseUrl");
  if (!Array.isArray(interceptors)) {
    throw new Error('[create-api] "interceptors" must be an array');
  }
  for (const interceptor of interceptors) assertInterceptor(interceptor);

  // A copy: `registerInterceptor` must not write into an array the caller
  // still holds — and may well be sharing with another client.
  const registeredInterceptors: HttpInterceptor[] = [...interceptors];

  const registerInterceptor = (interceptor: HttpInterceptor): (() => void) => {
    assertInterceptor(interceptor);
    registeredInterceptors.push(interceptor);

    return () => {
      const index = registeredInterceptors.indexOf(interceptor);
      if (index !== -1) registeredInterceptors.splice(index, 1);
    };
  };

  const createMethodRequest =
    (method: HttpMethod) =>
    async (url: string, callOptions: RequestOptions = {}): Promise<Response> => {
      assertString(url, "url");

      const {
        cacheStrategy,
        cacheName,
        maxSize,
        isOnlineFn,
        maxRetries,
        retryBaseDelay,
        exponentialBackoff,
        retryOnlyOnConnectionFailure,
        maxDelay,
        shouldRetry,
        onRetry,
        signal,
        ...init
      } = { ...defaultOptions, ...callOptions } as MergedOptions;

      assertCacheStrategy(cacheStrategy);
      assertConnectionReady();

      const fullUrl = isAbsolute(url) ? url : joinPaths(baseUrl, url);

      const config: RequestInit = { ...init, method, signal };

      // A strategy answers from the Cache API, which is storage this library
      // owns and can evict; leaving the opaque HTTP cache on top of it would
      // mean two caches disagreeing about the same url, with only one of them
      // under your control. `"no-cache"` bypasses it for the same reason,
      // minus the storage.
      if (cacheStrategy) {
        config.cache = "no-store";
        config.headers = withoutHttpCache(init.headers);
      }

      // Rebuilt per attempt, from the live array: an interceptor registered
      // while this request was in flight applies to its next try.
      const attempt = (): Promise<Response> =>
        chainInterceptors(safeFetch, registeredInterceptors)(fullUrl, config);

      const request = (): Promise<Response> =>
        retryRequest(attempt, {
          maxRetries,
          retryBaseDelay,
          exponentialBackoff,
          retryOnlyOnConnectionFailure,
          maxDelay,
          shouldRetry,
          onRetry,
          signal,
          ignoreConnectionForFirstAttempt: SAFE_METHODS.has(method),
        });

      if (cacheStrategy === "cache-first") {
        return cacheFirst(fullUrl, request, { cacheName, maxSize } as CacheFirstOptions);
      }

      if (cacheStrategy === "network-first") {
        return networkFirst(fullUrl, request, {
          cacheName,
          maxSize,
          isOnlineFn: isOnlineFn ?? isOnline,
        } as NetworkFirstOptions);
      }

      return request();
    };

  return {
    get: createMethodRequest("GET"),
    post: createMethodRequest("POST"),
    put: createMethodRequest("PUT"),
    patch: createMethodRequest("PATCH"),
    delete: createMethodRequest("DELETE"),
    head: createMethodRequest("HEAD"),
    query: createMethodRequest("QUERY"),
    registerInterceptor,
  };
};
