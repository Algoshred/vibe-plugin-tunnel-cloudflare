/**
 * Non-blocking external DNS & HTTP reachability monitor for quick tunnels
 * (BOFF-25899).
 *
 * A fresh `*.trycloudflare.com` quick-tunnel hostname frequently takes 3.5 to
 * 10 minutes before Cloudflare's DNS propagates globally. Blocking tunnel
 * startup on DNS propagation would stall daemon boot; conversely, pretending
 * the URL is immediately reachable makes Add Agent fail with "Failed to resolve
 * hostname".
 *
 * This monitor marks fresh quick tunnels as `"propagating"` immediately,
 * probes DNS + edge HTTP reachability asynchronously in the background without
 * blocking startup, and transitions to `"reachable"` as soon as the tunnel
 * answers (or `"unreachable"` if the propagation window expires).
 */

import { lookup as dnsLookupPromise } from "node:dns/promises";

import type {
  TunnelReachabilityInfo,
  TunnelReachabilityState,
} from "./types.js";

/** Default window (ms) during which DNS/edge errors are classified as propagating. */
export const DEFAULT_PROPAGATION_WINDOW_MS = 12 * 60 * 1000;

/** Default poll interval (ms) while a fresh quick tunnel is propagating. */
export const DEFAULT_REACHABILITY_PROBE_INTERVAL_MS = 5_000;

/** Per-probe HTTP timeout (ms). */
const DEFAULT_HTTP_TIMEOUT_MS = 4_000;

/** Returns true when `url` points at a Cloudflare quick-tunnel hostname. */
export function isQuickTunnelUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.endsWith(".trycloudflare.com");
  } catch {
    return false;
  }
}

/**
 * Returns true when an error indicates DNS has not propagated yet (NXDOMAIN /
 * ENOTFOUND / EAI_AGAIN / transient lookup error).
 */
export function isDnsNotReadyError(err: unknown): boolean {
  if (err && typeof err === "object" && "code" in err) {
    const code = String((err as { code?: unknown }).code ?? "").toUpperCase();
    if (
      code === "ENOTFOUND" ||
      code === "EAI_AGAIN" ||
      code === "ENODATA" ||
      code === "ESERVFAIL" ||
      code === "ETIMEOUT" ||
      code === "NXDOMAIN"
    ) {
      return true;
    }
  }
  const message = err instanceof Error ? err.message : String(err);
  return /ENOTFOUND|EAI_AGAIN|ENODATA|NXDOMAIN|Failed to resolve|getaddrinfo/i.test(
    message,
  );
}

export interface TunnelReachabilityMonitorDeps {
  /** Resolves a hostname; throws on NXDOMAIN/DNS failure. */
  dnsLookup?: (hostname: string) => Promise<void>;
  /**
   * Probes the tunnel URL over HTTP once DNS resolves. Returns the HTTP status
   * code (any `< 500` proves Cloudflare routed to the origin; `530`/`502`/`503`
   * indicates edge routing is still converging).
   */
  httpProbe?: (url: string) => Promise<number>;
  /** Injectable clock for deterministic unit tests. */
  now?: () => number;
  /** Interval between background probes while propagating. */
  intervalMs?: number;
  /** Maximum duration to classify DNS/edge propagation errors as `propagating`. */
  propagationWindowMs?: number;
  /** Invoked whenever the reachability state changes. */
  onStateChange?: (info: TunnelReachabilityInfo) => void | Promise<void>;
  /** Logger hooks (optional). */
  log?: {
    info?: (message: string, meta?: Record<string, unknown>) => void;
    warn?: (message: string, meta?: Record<string, unknown>) => void;
  };
}

async function defaultDnsLookup(hostname: string): Promise<void> {
  await dnsLookupPromise(hostname);
}

async function defaultHttpProbe(url: string): Promise<number> {
  const probeUrl = `${url.replace(/\/+$/, "")}/health/live`;
  const res = await fetch(probeUrl, {
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
  });
  return res.status;
}

export class TunnelReachabilityMonitor {
  private readonly dnsLookup: (hostname: string) => Promise<void>;
  private readonly httpProbe: (url: string) => Promise<number>;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly propagationWindowMs: number;
  private readonly onStateChange?: (
    info: TunnelReachabilityInfo,
  ) => void | Promise<void>;
  private readonly log?: TunnelReachabilityMonitorDeps["log"];

  private current: TunnelReachabilityInfo | null = null;
  private firstSeenMs = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private probing = false;
  private generation = 0;

  constructor(deps: TunnelReachabilityMonitorDeps = {}) {
    this.dnsLookup = deps.dnsLookup ?? defaultDnsLookup;
    this.httpProbe = deps.httpProbe ?? defaultHttpProbe;
    this.now = deps.now ?? (() => Date.now());
    this.intervalMs = deps.intervalMs ?? DEFAULT_REACHABILITY_PROBE_INTERVAL_MS;
    this.propagationWindowMs =
      deps.propagationWindowMs ?? DEFAULT_PROPAGATION_WINDOW_MS;
    this.onStateChange = deps.onStateChange;
    this.log = deps.log;
  }

  /**
   * Begin tracking `url` without blocking the caller. Quick-tunnel URLs start
   * in `"propagating"` and are probed asynchronously in the background; all
   * other URLs start as `"reachable"`.
   */
  track(
    url: string,
    opts: { startPolling?: boolean } = {},
  ): TunnelReachabilityInfo {
    this.stopTimer();
    this.generation += 1;
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    this.firstSeenMs = nowMs;

    const initialState: TunnelReachabilityState = isQuickTunnelUrl(url)
      ? "propagating"
      : "reachable";

    this.current = {
      state: initialState,
      url,
      checkedAt: nowIso,
      firstSeenAt: nowIso,
      attempts: 0,
    };

    if (initialState === "propagating" && opts.startPolling !== false) {
      // Kick an immediate non-blocking probe, then poll on interval until
      // reachable or cleared.
      const gen = this.generation;
      queueMicrotask(() => {
        if (this.generation !== gen) return;
        void this.probeOnce().catch(() => {
          /* next interval retries */
        });
      });
      this.timer = setInterval(() => {
        if (this.generation !== gen) return;
        void this.probeOnce().catch(() => {
          /* next interval retries */
        });
      }, this.intervalMs);
      this.timer.unref?.();
    }

    return { ...this.current };
  }

  /** Return a snapshot of the current reachability state, or null if untracked. */
  getState(): TunnelReachabilityInfo | null {
    return this.current ? { ...this.current } : null;
  }

  /** Stop polling and discard the tracked state. */
  clear(): void {
    this.generation += 1;
    this.stopTimer();
    this.current = null;
    this.firstSeenMs = 0;
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Run a single DNS + HTTP reachability check against the tracked URL.
   * Exposed for deterministic unit testing and background polling.
   */
  async probeOnce(): Promise<TunnelReachabilityInfo | null> {
    if (!this.current || this.probing) return this.getState();
    const gen = this.generation;
    const targetUrl = this.current.url;
    let hostname: string;
    try {
      hostname = new URL(targetUrl).hostname;
    } catch {
      return this.getState();
    }

    this.probing = true;
    try {
      const prevState = this.current.state;
      const attempts = this.current.attempts + 1;
      let nextState: TunnelReachabilityState = prevState;
      let lastError: string | undefined;

      try {
        await this.dnsLookup(hostname);
        const status = await this.httpProbe(targetUrl);
        if (status > 0 && status < 500) {
          nextState = "reachable";
          lastError = undefined;
        } else {
          lastError = `HTTP ${status}`;
          const elapsed = this.now() - this.firstSeenMs;
          nextState =
            elapsed < this.propagationWindowMs ? "propagating" : "unreachable";
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        lastError = message;
        const elapsed = this.now() - this.firstSeenMs;
        const dnsNotReady = isDnsNotReadyError(err);
        if (
          elapsed < this.propagationWindowMs &&
          (dnsNotReady || isQuickTunnelUrl(targetUrl))
        ) {
          nextState = "propagating";
        } else {
          nextState = "unreachable";
        }
      }

      // A newer track() or clear() won the race while we were awaiting network I/O.
      if (this.generation !== gen || !this.current) {
        return this.getState();
      }

      const checkedAt = new Date(this.now()).toISOString();
      this.current = {
        ...this.current,
        state: nextState,
        checkedAt,
        attempts,
        ...(lastError ? { lastError } : { lastError: undefined }),
      };

      if (nextState === "reachable" || nextState === "unreachable") {
        this.stopTimer();
      }

      if (nextState !== prevState) {
        if (nextState === "reachable") {
          this.log?.info?.(
            "Agent tunnel external DNS/HTTP reachability confirmed",
            {
              url: targetUrl,
              attempts,
            },
          );
        } else if (nextState === "unreachable") {
          this.log?.warn?.(
            "Agent tunnel remained unreachable past propagation window",
            {
              url: targetUrl,
              attempts,
              lastError,
            },
          );
        }
        try {
          await this.onStateChange?.({ ...this.current });
        } catch {
          /* state change notification is best-effort */
        }
      }

      return { ...this.current };
    } finally {
      this.probing = false;
    }
  }
}
