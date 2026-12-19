/**
 * @vibecontrols/vibe-plugin-tunnel-cloudflare
 *
 * Cloudflare Tunnel provider plugin for VibeControls Agent.
 * Spawns `cloudflared tunnel --url` processes to expose local ports via
 * trycloudflare.com quick tunnels and manages their full lifecycle.
 *
 * Storage namespace: "tunnel-cloudflare"
 *   - "tunnels"          → JSON array of TunnelInfo records
 *   - "agent-tunnel-url" → string | null (the main agent tunnel URL)
 *   - "agent-tunnel-pid" → string (PID of the agent tunnel process)
 *
 * Migrated to consume `@vibecontrols/plugin-sdk` for the contract,
 * lifecycle, telemetry, logger and subprocess helpers.
 */

import { createRequire } from "node:module";

import type { Subprocess } from "bun";
import { Elysia } from "elysia";

import {
  BoundLogger,
  createLifecycleHooks,
  gracefulKill as sdkGracefulKill,
  isProcessAlive,
  ProviderRegistry,
  TelemetryEmitter,
} from "@vibecontrols/plugin-sdk";
import type {
  HostServices,
  ProfileContext,
  VibePlugin,
  VibePluginFactory,
} from "@vibecontrols/plugin-sdk/contract";
import {
  CLOUDFLARED_DOWNLOADS,
  installBinary,
  resolveBinary,
} from "@vibecontrols/plugin-sdk/install";

import { AgentTunnelSupervisor } from "./agent-tunnel-supervisor.js";
import {
  isDnsNotReadyError,
  isQuickTunnelUrl,
  TunnelReachabilityMonitor,
  type TunnelReachabilityMonitorDeps,
} from "./reachability.js";
import type {
  AgentStorageProvider,
  IssueSessionRequest,
  TunnelInfo,
  TunnelProtocol,
  TunnelProvider,
  TunnelProviderCapabilities,
  TunnelReachabilityInfo,
  TunnelReachabilityState,
  TunnelSessionInfo,
} from "./types.js";

export {
  isDnsNotReadyError,
  isQuickTunnelUrl,
  TunnelReachabilityMonitor,
  type TunnelReachabilityInfo,
  type TunnelReachabilityMonitorDeps,
  type TunnelReachabilityState,
};

/**
 * Normalize `AGENT_TUNNEL` env flag. Returns true when explicitly disabled via
 * `"false"` or `"0"` (case-insensitive, trimmed). Unset or any other value
 * preserves the default enabled behaviour.
 */
export function isAgentTunnelDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = (env.AGENT_TUNNEL ?? "").trim().toLowerCase();
  return raw === "false" || raw === "0";
}

// cloudflared release manifest is the SDK's single shared `CLOUDFLARED_DOWNLOADS`
// (imported above) — the agent's pre-registration bootstrap tunnel uses the same
// source, so the two never drift. cloudflared is owned + installed by THIS
// plugin via the SDK installer into the agent's binary cache.

/**
 * Resolve the cloudflared binary path. Prefers the provider-managed cache
 * (absolute path, immune to the PATH snapshot `Bun.which` takes at process
 * start — the reason a freshly-installed cloudflared was invisible to the
 * running daemon on Windows), then the current PATH, then the bare name so the
 * OS gives a sensible "command not found".
 */
function resolveCloudflaredCmd(): string {
  return (
    resolveBinary("cloudflared") ??
    (process.platform === "win32" ? "cloudflared.exe" : "cloudflared")
  );
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PLUGIN_NAME = "tunnel-cloudflare";

/**
 * The published package version, read from package.json rather than pinned in
 * source. CI stamps the CalVer version at publish time, so a hand-maintained
 * constant drifts immediately: it still read `2026.509.3` while npm served
 * `2026.814.1`, which made the agent log "refreshed to X but registry latest
 * is Y — a stale resolver/cache may still be in play" on every boot and left
 * `plugins.json` reporting a version nobody was running. Resolves in both
 * layouts (`src/index.ts` and `dist/index.js` are each one level below the
 * package root); the literal is only a last-resort fallback.
 */
function resolvePluginVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    const pkg = require("../package.json") as { version?: string };
    if (typeof pkg.version === "string" && pkg.version) return pkg.version;
  } catch {
    /* fall through */
  }
  return "0.0.0-unknown";
}

const PLUGIN_VERSION = resolvePluginVersion();
const PROVIDER_NAME = "tunnel-cloudflare";
const STORAGE_NS = "tunnel-cloudflare";

/** Key under which the full tunnel list is persisted. */
const KEY_TUNNELS = "tunnels";
/** Key for the active agent tunnel URL. */
const KEY_AGENT_URL = "agent-tunnel-url";
/** Key for the agent tunnel process PID. */
const KEY_AGENT_PID = "agent-tunnel-pid";

/** Regex to extract the quick-tunnel URL from cloudflared output.
 * Excludes api.trycloudflare.com which is the API endpoint, not the tunnel URL. */
const TUNNEL_URL_RE = /(https:\/\/(?!api\.)[a-zA-Z0-9-]+\.trycloudflare\.com)/;

/** Maximum time (ms) to wait for cloudflared to print its URL. */
const URL_EXTRACT_TIMEOUT_MS = 30_000;

/** Grace period (ms) between SIGTERM and SIGKILL during shutdown. */
const KILL_GRACE_MS = 3_000;

/** Extra poll window (ms) after gracefulKill to confirm process exit. */
const KILL_CONFIRM_MS = 500;

/** Poll interval (ms) while confirming process exit. */
const KILL_CONFIRM_POLL_MS = 25;

/** Interval (ms) for the background expired/stale tunnel enforcement sweep. */
const DEFAULT_EXPIRY_SWEEP_INTERVAL_MS = 30_000;

/** Maximum safe 32-bit signed setTimeout delay (ms). */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Resolve an optional session expiry timestamp from either an explicit
 * `expiresAt` ISO string (preferred — matches the control plane's exact clock)
 * or a positive `ttlSeconds` duration. Throws if `expiresAt` is malformed so
 * a broken expiry policy is never silently ignored (BOFF-25831).
 */
export function resolveSessionExpiry(
  req: Pick<IssueSessionRequest, "expiresAt" | "ttlSeconds">,
  nowMs: number = Date.now(),
): string | undefined {
  if (typeof req.expiresAt === "string" && req.expiresAt.trim().length > 0) {
    const parsed = Date.parse(req.expiresAt);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid expiresAt timestamp: "${req.expiresAt}"`);
    }
    return new Date(parsed).toISOString();
  }
  if (
    typeof req.ttlSeconds === "number" &&
    Number.isFinite(req.ttlSeconds) &&
    req.ttlSeconds > 0
  ) {
    return new Date(nowMs + req.ttlSeconds * 1000).toISOString();
  }
  return undefined;
}

/** Read a tunnel record's effective expiry timestamp (supports legacy metadata). */
function resolveTunnelExpiresAt(info: TunnelInfo): string | undefined {
  if (typeof info.expiresAt === "string" && info.expiresAt.trim().length > 0) {
    return info.expiresAt;
  }
  const metaExpiry = info.metadata?.["expiresAt"];
  if (typeof metaExpiry === "string" && metaExpiry.trim().length > 0) {
    return metaExpiry;
  }
  return undefined;
}

/** Returns true when a tunnel carries a valid expiry timestamp at or before `nowMs`. */
export function isTunnelExpired(
  info: TunnelInfo,
  nowMs: number = Date.now(),
): boolean {
  const raw = resolveTunnelExpiresAt(info);
  if (!raw) return false;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Tagged error so callers (start()) can distinguish rate-limit failures
 * from generic crashes and degrade gracefully. */
class CloudflaredRateLimitedError extends Error {
  constructor(detail: string) {
    super(`cloudflared rate-limited by trycloudflare.com: ${detail}`);
    this.name = "CloudflaredRateLimitedError";
  }
}

/**
 * Spawn `cloudflared tunnel` and wait for the quick-tunnel URL to appear on
 * stderr/stdout. Uses Bun's ReadableStream APIs.
 */
async function extractTunnelUrl(proc: Subprocess): Promise<string> {
  let combined = "";

  // Read from both stdout and stderr concurrently. cloudflared may print the
  // URL on either stream.
  const readStream = async (stream: ReadableStream<Uint8Array> | null) => {
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        combined += decoder.decode(value, { stream: true });
        const match = TUNNEL_URL_RE.exec(combined);
        if (match) return match[1]!;
      }
    } finally {
      reader.releaseLock();
    }
    return undefined;
  };

  // Race both streams and a timeout.
  const result = await Promise.race([
    readStream(proc.stdout as ReadableStream<Uint8Array> | null),
    readStream(proc.stderr as ReadableStream<Uint8Array> | null),
    new Promise<never>((_, reject) =>
      setTimeout(
        () =>
          reject(
            new Error(
              `Timed out after ${URL_EXTRACT_TIMEOUT_MS}ms waiting for tunnel URL`,
            ),
          ),
        URL_EXTRACT_TIMEOUT_MS,
      ),
    ),
  ]);

  if (!result) {
    // trycloudflare.com rate-limits per source IP. The error pattern is
    // `429 Too Many Requests` or `error code: 1015` in cloudflared's
    // stderr — surface that as a tagged error so callers can fall back.
    if (/429|too many requests|error code: 1015/i.test(combined)) {
      throw new CloudflaredRateLimitedError(
        combined.split("\n").find((l) => /429|1015/i.test(l)) ?? combined,
      );
    }
    throw new Error("cloudflared exited before producing a URL");
  }

  return result;
}

/**
 * Should the agent-tunnel supervisor keep its hands off?
 *
 * Pulled out as a pure rule because the answer has to survive a *race*: a
 * restart takes seconds, and a teardown can begin at any point inside it. The
 * transient `intentionalStops` marker is cleared as soon as `stop()` returns,
 * so an in-flight tick could see it gone and resurrect a tunnel the operator
 * just stopped — hence `agentTunnelDisabled`, which latches until something
 * deliberately starts the agent tunnel again.
 */
export function isAgentSupervisionPaused(state: {
  shuttingDown: boolean;
  agentTunnelDisabled: boolean;
  agentTunnelId: string | null;
  intentionalStops: ReadonlySet<string>;
}): boolean {
  if (state.shuttingDown || state.agentTunnelDisabled) return true;
  return (
    state.agentTunnelId !== null &&
    state.intentionalStops.has(state.agentTunnelId)
  );
}

/**
 * Strip the markers that describe a FAILED attempt (`degraded` +
 * `degradedReason`, set when trycloudflare rate-limits us). They belong to the
 * attempt, not to the tunnel, so they must not survive a successful one.
 */
export function withoutDegradedMarkers(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!metadata) return metadata;
  const cleaned = { ...metadata };
  delete cleaned["degraded"];
  delete cleaned["degradedReason"];
  return cleaned;
}

/**
 * True when a tunnel record describes something the agent is actually
 * reachable through: a real URL served by a live process we know the PID of.
 * The rate-limited placeholder (`https://rate-limited-*`, no PID) is the case
 * this exists to reject — publishing it would advertise a hostname that has
 * never resolved.
 */
export function isUsableAgentTunnel(info: TunnelInfo): boolean {
  if (!info.url) return false;
  if (info.metadata?.["degraded"]) return false;
  return typeof info.pid === "number" && info.pid > 0;
}

// ---------------------------------------------------------------------------
// CloudflareTunnelProvider
// ---------------------------------------------------------------------------

export interface CloudflareTunnelProviderOptions {
  /** Override reachability monitor deps (tests). */
  reachability?: TunnelReachabilityMonitorDeps;
  /** Injectable clock for deterministic expiry tests. */
  now?: () => number;
  /** Interval for the background expiry/stale sweep. */
  expirySweepIntervalMs?: number;
  /** Override SIGTERM→SIGKILL grace period (ms). */
  killGraceMs?: number;
  /** Injectable process liveness check (tests). */
  isAlive?: (pid: number) => boolean;
  /** Injectable graceful kill helper (tests). */
  killPid?: (pid: number, graceMs: number) => Promise<void>;
}

export interface ExpirySweepResult {
  stopped: string[];
  failed: string[];
  reapedStale: string[];
}

export class CloudflareTunnelProvider implements TunnelProvider {
  readonly name = PROVIDER_NAME;

  /** In-memory map of tunnel ID → spawned Subprocess. */
  private readonly processes = new Map<string, Subprocess>();

  private readonly storage: AgentStorageProvider;
  private readonly log: BoundLogger;

  /**
   * Agent-tunnel supervision state. The agent tunnel (and only the agent
   * tunnel) is kept alive automatically: it is the machine's single inbound
   * path, so losing it silently is what makes an agent look Degraded.
   */
  private readonly supervisor: AgentTunnelSupervisor;
  /** Non-blocking external DNS/HTTP reachability tracker (BOFF-25899). */
  private readonly reachabilityMonitor: TunnelReachabilityMonitor;
  /** Local port the agent tunnel fronts — needed to rebuild it after a crash. */
  private agentTunnelPort: number | null = null;
  /** Tunnel record id of the agent tunnel, when this provider spawned it. */
  private agentTunnelId: string | null = null;
  /** Set while the provider is tearing down (shutdown / nuke). */
  private shuttingDown = false;
  /**
   * Latched when the agent tunnel is deliberately stopped or deleted, and
   * cleared only by `startAgentTunnel`. Unlike `intentionalStops` this
   * outlives the stop call itself, so a restart still in flight can't resume
   * afterwards and re-create what the caller just took down.
   */
  private agentTunnelDisabled = false;
  /** Tunnel ids being stopped on purpose — their exits are not crashes. */
  private readonly intentionalStops = new Set<string>();
  /**
   * Per-tunnel start counter. A `start()` that loses the race (its cloudflared
   * died while a newer attempt already took over the record) must not write
   * its failure over the newer attempt's `active` row.
   */
  private readonly startEpoch = new Map<string, number>();
  /** Per-tunnel expiry timers enforcing `expiresAt` locally (BOFF-25831). */
  private readonly expiryTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  /** Background sweep that retries unconfirmed stops and catches missed expiries. */
  private expirySweepTimer: ReturnType<typeof setInterval> | null = null;
  private sweeping = false;
  private readonly now: () => number;
  private readonly expirySweepIntervalMs: number;
  private readonly killGraceMs: number;
  private readonly isAlive: (pid: number) => boolean;
  private readonly killPid: (pid: number, graceMs: number) => Promise<void>;

  constructor(
    hostServices: HostServices,
    options: CloudflareTunnelProviderOptions = {},
  ) {
    // The agent's runtime storage surface is richer than the SDK's neutral
    // StorageProvider (delete returns void; deleteAll sweeper). Narrow via
    // a single structural cast at the boundary.
    this.storage = hostServices.storage as unknown as AgentStorageProvider;
    this.log = new BoundLogger(hostServices.logger, PROVIDER_NAME);
    this.now = options.now ?? (() => Date.now());
    this.expirySweepIntervalMs =
      options.expirySweepIntervalMs ?? DEFAULT_EXPIRY_SWEEP_INTERVAL_MS;
    this.killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    this.isAlive = options.isAlive ?? isProcessAlive;
    this.killPid = options.killPid ?? sdkGracefulKill;
    this.reachabilityMonitor = new TunnelReachabilityMonitor({
      log: {
        info: (message, meta) => this.log.info(message, meta),
        warn: (message, meta) => this.log.warn(message, meta),
      },
      onStateChange: async (info) => {
        await this.syncReachabilityToStorage(info);
        await options.reachability?.onStateChange?.(info);
      },
      ...options.reachability,
    });
    this.supervisor = new AgentTunnelSupervisor({
      getAgentTunnelPid: () => this.readAgentTunnelPid(),
      isAlive: (pid) => this.isAlive(pid),
      clearAgentTunnel: () => this.clearAgentTunnelKeys(),
      restartAgentTunnel: () => this.restartAgentTunnel(),
      isPaused: () => this.isSupervisionPaused(),
      log: {
        info: (message, meta) => this.log.info(message, meta),
        warn: (message, meta) => this.log.warn(message, meta),
      },
    });
  }

  /**
   * Persist updated reachability metadata onto the tracked agent tunnel row
   * so `getStatus()` / `list()` reflect live DNS propagation transitions.
   */
  private async syncReachabilityToStorage(
    info: TunnelReachabilityInfo,
  ): Promise<void> {
    if (!this.agentTunnelId) return;
    try {
      const tunnels = await this.loadTunnels();
      const idx = tunnels.findIndex((t) => t.id === this.agentTunnelId);
      if (idx < 0 || tunnels[idx]!.url !== info.url) return;
      tunnels[idx] = {
        ...tunnels[idx]!,
        updatedAt: info.checkedAt,
        metadata: {
          ...tunnels[idx]!.metadata,
          reachability: info.state,
          reachabilityCheckedAt: info.checkedAt,
          ...(info.lastError
            ? { reachabilityError: info.lastError }
            : { reachabilityError: undefined }),
        },
      };
      await this.saveTunnels(tunnels);
    } catch {
      /* best effort: reachability metadata sync must never throw */
    }
  }

  // -----------------------------------------------------------------------
  // Agent-tunnel supervision
  // -----------------------------------------------------------------------

  /**
   * True while nobody wants the agent tunnel supervised — a teardown
   * (shutdown / nuke / detach) or a deliberate stop of the agent tunnel is in
   * flight. Checked on entry to a tick AND either side of a restart, because
   * building a tunnel takes seconds and a teardown can start mid-flight.
   */
  private isSupervisionPaused(): boolean {
    return isAgentSupervisionPaused({
      shuttingDown: this.shuttingDown,
      agentTunnelDisabled: this.agentTunnelDisabled,
      agentTunnelId: this.agentTunnelId,
      intentionalStops: this.intentionalStops,
    });
  }

  /** PID recorded for the agent tunnel, or null when none is persisted. */
  private async readAgentTunnelPid(): Promise<number | null> {
    const raw = await this.storage.get(STORAGE_NS, KEY_AGENT_PID);
    if (!raw) return null;
    const pid = parseInt(raw, 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  }

  /**
   * Forget the agent tunnel's URL + PID. Called the moment the owning process
   * is found dead so no consumer can keep publishing a `*.trycloudflare.com`
   * hostname that has already gone NXDOMAIN.
   */
  private async clearAgentTunnelKeys(): Promise<void> {
    this.reachabilityMonitor.clear();
    await this.storage.delete(STORAGE_NS, KEY_AGENT_URL);
    await this.storage.delete(STORAGE_NS, KEY_AGENT_PID);
  }

  /** Persist the agent tunnel's public URL + owning PID. */
  private async persistAgentTunnel(info: TunnelInfo): Promise<void> {
    if (info.url) {
      await this.storage.set(STORAGE_NS, KEY_AGENT_URL, info.url);
    }
    if (info.pid !== undefined) {
      await this.storage.set(STORAGE_NS, KEY_AGENT_PID, String(info.pid));
    }
  }

  /**
   * Rebuild the agent tunnel after its `cloudflared` died. Re-uses the
   * existing tunnel record when we own one (same id, fresh process, new
   * public URL — exactly what `rotate()` does) so a flapping tunnel doesn't
   * accumulate a record per crash; otherwise falls back to a full
   * `startAgentTunnel`, which also covers the adopted-bootstrap case where no
   * record of our own exists.
   *
   * Returns the new public URL, or null when the restart produced nothing
   * usable (unknown port, or a rate-limited placeholder) so the supervisor
   * backs off instead of treating it as recovered.
   */
  private async restartAgentTunnel(): Promise<string | null> {
    const port = this.agentTunnelPort;
    if (port === null) return null;
    // Re-check on entry: the supervisor's own check happened before the
    // liveness probe awaited storage.
    if (this.isSupervisionPaused()) return null;

    const info = await this.buildReplacementTunnel(port);
    if (!info) return null;

    // Building a tunnel takes seconds — long enough for a shutdown or an
    // explicit stop to have started meanwhile. Don't leave a cloudflared
    // running that everyone else believes is gone.
    if (this.isSupervisionPaused()) {
      this.log.warn(
        `Discarding replacement tunnel ${info.id} — teardown started while it was being built`,
      );
      await this.stopInternal(info.id).catch(() => {
        /* best effort: the teardown path sweeps what's left */
      });
      return null;
    }

    // Judge the tunnel we actually got, not the record we started from: a
    // rate-limited retry hands back a placeholder URL with no live process.
    if (!isUsableAgentTunnel(info)) {
      this.log.warn(
        `Replacement tunnel ${info.id} is not usable yet — backing off`,
        { url: info.url, degraded: info.metadata?.["degraded"] ?? false },
      );
      return null;
    }
    await this.persistAgentTunnel(info);
    return info.url;
  }

  /**
   * Re-use the existing tunnel record when we own one (same id, fresh process,
   * new public URL — exactly what `rotate()` does) so a flapping tunnel doesn't
   * accumulate a record per crash. Falls back to the full start path, which
   * also covers the adopted-bootstrap case where no record of our own exists.
   *
   * Deliberately calls `startAgentTunnelInternal` rather than the public
   * `startAgentTunnel`: the latter clears `shuttingDown`, which would undo a
   * teardown that began while this restart was in flight.
   */
  private async buildReplacementTunnel(
    port: number,
  ): Promise<TunnelInfo | null> {
    const existingId = this.agentTunnelId;
    if (existingId) {
      // Drop the dead handle so `start()` re-spawns rather than early-returning.
      this.processes.delete(existingId);
      const tunnels = await this.loadTunnels();
      if (tunnels.some((t) => t.id === existingId)) {
        return this.start(existingId);
      }
    }
    const info = await this.startAgentTunnelInternal(port);
    this.agentTunnelId = info.id;
    return info;
  }

  /**
   * React to an agent-tunnel process dying without waiting for the next poll.
   * Fire-and-forget: supervision must never throw into a process-exit handler.
   */
  private onAgentTunnelExited(): void {
    if (this.shuttingDown) return;
    void this.supervisor.tick().catch(() => {
      /* the periodic tick will retry */
    });
  }

  // -----------------------------------------------------------------------
  // Expiry & PID termination helpers (BOFF-25831)
  // -----------------------------------------------------------------------

  /** Start the background expiry/stale sweep timer. Idempotent. */
  startExpirySweep(): void {
    if (this.expirySweepTimer) return;
    this.expirySweepTimer = setInterval(() => {
      void this.enforceExpiredTunnels().catch(() => {
        /* next sweep retries */
      });
    }, this.expirySweepIntervalMs);
    this.expirySweepTimer.unref?.();
  }

  /** Stop the background expiry/stale sweep timer. Idempotent. */
  stopExpirySweep(): void {
    if (this.expirySweepTimer) {
      clearInterval(this.expirySweepTimer);
      this.expirySweepTimer = null;
    }
  }

  private clearExpiryTimer(tunnelId: string): void {
    const existing = this.expiryTimers.get(tunnelId);
    if (existing) {
      clearTimeout(existing);
      this.expiryTimers.delete(tunnelId);
    }
  }

  private clearAllExpiryTimers(): void {
    for (const timer of this.expiryTimers.values()) {
      clearTimeout(timer);
    }
    this.expiryTimers.clear();
  }

  private scheduleExpiry(tunnelId: string, expiresAt?: string): void {
    this.clearExpiryTimer(tunnelId);
    if (!expiresAt) return;
    const expiresMs = Date.parse(expiresAt);
    if (!Number.isFinite(expiresMs)) return;

    const remaining = expiresMs - this.now();
    if (remaining <= 0) {
      // Already expired — trigger immediate non-blocking enforcement.
      const timer = setTimeout(() => {
        this.expiryTimers.delete(tunnelId);
        void this.stopExpiredTunnel(tunnelId);
      }, 0);
      timer.unref?.();
      this.expiryTimers.set(tunnelId, timer);
      return;
    }

    const delay = Math.min(remaining, MAX_TIMEOUT_MS);
    const timer = setTimeout(() => {
      this.expiryTimers.delete(tunnelId);
      if (this.now() < expiresMs) {
        // Re-arm for windows longer than the 32-bit timer max.
        this.scheduleExpiry(tunnelId, expiresAt);
        return;
      }
      void this.stopExpiredTunnel(tunnelId);
    }, delay);
    timer.unref?.();
    this.expiryTimers.set(tunnelId, timer);
  }

  private async stopExpiredTunnel(tunnelId: string): Promise<void> {
    this.intentionalStops.add(tunnelId);
    try {
      await this.stopInternal(tunnelId, { reason: "expired" });
      this.log.info(`Tunnel ${tunnelId} stopped automatically at expiry`);
    } catch (err) {
      this.log.warn(
        `Expired tunnel ${tunnelId} failed to confirm stop — sweep will retry: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      this.intentionalStops.delete(tunnelId);
    }
  }

  /**
   * Kill each unique alive PID and confirm it actually exited. `sdkGracefulKill`
   * returns immediately after sending SIGKILL (and swallows EPERM), so checking
   * liveness afterward ensures we never report a surviving process as stopped.
   */
  private async verifyAndKillPids(
    candidatePids: Array<number | undefined>,
    proc?: Subprocess,
  ): Promise<number[]> {
    const pids = [
      ...new Set(
        candidatePids.filter(
          (pid): pid is number =>
            typeof pid === "number" && Number.isFinite(pid) && pid > 0,
        ),
      ),
    ];
    const survivors: number[] = [];

    for (const pid of pids) {
      if (!this.isAlive(pid)) continue;
      await this.killPid(pid, this.killGraceMs);

      // Reap Bun Subprocess handles before polling liveness so zombies do not
      // look alive on POSIX.
      if (proc && proc.pid === pid) {
        await Promise.race([
          proc.exited.catch(() => undefined),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, KILL_CONFIRM_MS);
            t.unref?.();
          }),
        ]);
      }

      let waited = 0;
      while (this.isAlive(pid) && waited < KILL_CONFIRM_MS) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, KILL_CONFIRM_POLL_MS);
          t.unref?.();
        });
        waited += KILL_CONFIRM_POLL_MS;
      }

      if (this.isAlive(pid)) {
        survivors.push(pid);
      }
    }

    return survivors;
  }

  /**
   * Enforce expiry timestamps and reconcile stale/stopping tunnel records
   * (BOFF-25831). Safe to run on startup (after agent restart) and on a
   * periodic interval. Never throws.
   */
  async enforceExpiredTunnels(): Promise<ExpirySweepResult> {
    const result: ExpirySweepResult = {
      stopped: [],
      failed: [],
      reapedStale: [],
    };
    if (this.sweeping) return result;
    this.sweeping = true;
    try {
      const nowMs = this.now();
      const tunnels = await this.loadTunnels();
      const agentPidRaw = await this.storage.get(STORAGE_NS, KEY_AGENT_PID);

      for (const tunnel of tunnels) {
        const isLiveState =
          tunnel.status === "active" ||
          tunnel.status === "starting" ||
          tunnel.status === "stopping";
        if (!isLiveState) {
          this.clearExpiryTimer(tunnel.id);
          continue;
        }

        const expired = isTunnelExpired(tunnel, nowMs);
        if (expired) {
          this.intentionalStops.add(tunnel.id);
          try {
            await this.stopInternal(tunnel.id, { reason: "expired" });
            result.stopped.push(tunnel.id);
          } catch (err) {
            result.failed.push(tunnel.id);
            this.log.warn(
              `Expiry sweep could not confirm stop for ${tunnel.id}: ${err instanceof Error ? err.message : String(err)}`,
            );
          } finally {
            this.intentionalStops.delete(tunnel.id);
          }
          continue;
        }

        // Reconcile dead PIDs for active/stopping records without live handles.
        const proc = this.processes.get(tunnel.id);
        const procAlive = proc ? this.isAlive(proc.pid) : false;
        const pidAlive =
          typeof tunnel.pid === "number" && tunnel.pid > 0
            ? this.isAlive(tunnel.pid)
            : false;

        if (
          (tunnel.status === "active" || tunnel.status === "stopping") &&
          !procAlive &&
          !pidAlive
        ) {
          const previousPid = tunnel.pid;
          const isAgent =
            tunnel.id === this.agentTunnelId ||
            Boolean(tunnel.metadata?.["isAgentTunnel"]) ||
            (agentPidRaw !== null &&
              previousPid !== undefined &&
              String(previousPid) === agentPidRaw);
          this.processes.delete(tunnel.id);
          this.clearExpiryTimer(tunnel.id);
          tunnel.status = "stopped";
          tunnel.pid = undefined;
          tunnel.updatedAt = new Date(nowMs).toISOString();
          await this.upsertTunnel(tunnel);
          if (isAgent) {
            await this.clearAgentTunnelKeys();
          }
          result.reapedStale.push(tunnel.id);
          continue;
        }

        const expiresAt = resolveTunnelExpiresAt(tunnel);
        if (expiresAt && !this.expiryTimers.has(tunnel.id)) {
          this.scheduleExpiry(tunnel.id, expiresAt);
        }
      }

      return result;
    } catch (err) {
      this.log.warn(
        `Expiry sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return result;
    } finally {
      this.sweeping = false;
    }
  }

  // -----------------------------------------------------------------------
  // Storage helpers
  // -----------------------------------------------------------------------

  /** Load the persisted tunnel list. */
  private async loadTunnels(): Promise<TunnelInfo[]> {
    const raw = await this.storage.get(STORAGE_NS, KEY_TUNNELS);
    if (!raw) return [];
    try {
      return JSON.parse(raw) as TunnelInfo[];
    } catch {
      this.log.warn("Corrupt tunnel list in storage — resetting");
      return [];
    }
  }

  /** Persist the tunnel list. */
  private async saveTunnels(tunnels: TunnelInfo[]): Promise<void> {
    await this.storage.set(STORAGE_NS, KEY_TUNNELS, JSON.stringify(tunnels));
  }

  /** Update a single tunnel record in the persisted list. */
  private async upsertTunnel(info: TunnelInfo): Promise<void> {
    const tunnels = await this.loadTunnels();
    const idx = tunnels.findIndex((t) => t.id === info.id);
    if (idx >= 0) {
      tunnels[idx] = info;
    } else {
      tunnels.push(info);
    }
    await this.saveTunnels(tunnels);
  }

  /** Remove a tunnel record from the persisted list. */
  private async removeTunnelRecord(tunnelId: string): Promise<void> {
    const tunnels = await this.loadTunnels();
    await this.saveTunnels(tunnels.filter((t) => t.id !== tunnelId));
  }

  // -----------------------------------------------------------------------
  // TunnelProvider implementation
  // -----------------------------------------------------------------------

  getCapabilities(): TunnelProviderCapabilities {
    return {
      provider: PROVIDER_NAME,
      supportsHttp: true,
      supportsHttps: true,
      supportsTcp: false,
      supportsUdp: false,
      // trycloudflare quick tunnels don't support customer-owned custom
      // domains. Named tunnels support them but require a Cloudflare Zero
      // Trust account and are not implemented yet.
      supportsCustomDomains: false,
      supportsManagedSubdomains: true,
      supportsSessionTokens: false,
      supportsLiveLogs: true,
      supportsUsageMetrics: false,
      supportsRotateCredentials: true,
      platforms: ["darwin", "linux", "win32"],
    };
  }

  async issueSession(req: IssueSessionRequest): Promise<TunnelSessionInfo> {
    // Reuse the backend tunnel id when the control plane supplies one so
    // that subsequent stop/start dispatches from the backend (which key
    // by backend id) resolve the same agent-side entry.
    const backendTunnelId =
      typeof req.metadata?.["backendTunnelId"] === "string"
        ? (req.metadata["backendTunnelId"] as string)
        : undefined;
    const tunnelId = backendTunnelId ?? crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const localHost = req.localHost ?? "127.0.0.1";
    const protocol: TunnelProtocol = req.protocol;
    const nowMs = this.now();
    const now = new Date(nowMs).toISOString();
    const expiresAt = resolveSessionExpiry(req, nowMs);

    const info: TunnelInfo = {
      id: tunnelId,
      providerName: PROVIDER_NAME,
      status: "stopped",
      protocol,
      localPort: req.localPort,
      localHost,
      url: "",
      sessionId,
      expiresAt,
      createdAt: now,
      metadata: {
        ...(req.metadata ?? {}),
        localUrl: `${protocol}://${localHost}:${req.localPort}`,
      },
    };
    await this.upsertTunnel(info);

    const session: TunnelSessionInfo = {
      sessionId,
      tunnelId,
      provider: PROVIDER_NAME,
      expiresAt,
      credentials: {
        localUrl: info.metadata!["localUrl"],
      },
    };
    // cloudflare's sessions are 1:1 with tunnels — persist the single session
    // via a session list keyed by tunnelId.
    await this.storage.set(
      STORAGE_NS,
      `sessions:${tunnelId}`,
      JSON.stringify([session]),
    );
    return session;
  }

  /**
   * Start a previously-issued tunnel. Spawns cloudflared and extracts the
   * public URL from its output.
   */
  async start(tunnelId: string): Promise<TunnelInfo> {
    const tunnels = await this.loadTunnels();
    const info = tunnels.find((t) => t.id === tunnelId);
    if (!info) {
      throw new Error(`Tunnel ${tunnelId} not found (issueSession first)`);
    }

    const expiresAt = resolveTunnelExpiresAt(info);
    if (isTunnelExpired(info, this.now())) {
      this.intentionalStops.add(tunnelId);
      try {
        await this.stopInternal(tunnelId, { reason: "expired" });
      } finally {
        this.intentionalStops.delete(tunnelId);
      }
      throw new Error(`Tunnel ${tunnelId} expired at ${expiresAt}`);
    }

    if (this.processes.has(tunnelId)) {
      return info;
    }

    // Reap any stale PID left over from a prior run before spawning a new one.
    if (info.pid && this.isAlive(info.pid)) {
      this.intentionalStops.add(tunnelId);
      try {
        const survivors = await this.verifyAndKillPids([info.pid]);
        if (survivors.length > 0) {
          throw new Error(
            `Cannot restart tunnel ${tunnelId}: prior process(es) still alive: ${survivors.join(", ")}`,
          );
        }
      } finally {
        this.intentionalStops.delete(tunnelId);
      }
    }

    const localUrl =
      (info.metadata?.["localUrl"] as string | undefined) ??
      `${info.protocol}://${info.localHost}:${info.localPort}`;

    await this.upsertTunnel({
      ...info,
      status: "starting",
      updatedAt: new Date().toISOString(),
    });

    this.log.info(`Starting tunnel ${tunnelId} → ${localUrl}`);

    // Claim this attempt. Everything below only writes to the record while it
    // is still the current attempt — a start that lost the race must never
    // stamp its failure over a newer attempt's `active` row.
    const epoch = (this.startEpoch.get(tunnelId) ?? 0) + 1;
    this.startEpoch.set(tunnelId, epoch);
    const isCurrentAttempt = () => this.startEpoch.get(tunnelId) === epoch;

    const proc = Bun.spawn(
      [resolveCloudflaredCmd(), "tunnel", "--url", localUrl],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    this.processes.set(tunnelId, proc);

    const isAgentTunnel = Boolean(info.metadata?.["isAgentTunnel"]);

    void proc.exited.then(async (code) => {
      // A deliberate stop kills the process before clearing the handle, so
      // only treat an exit as a crash when nobody asked for it.
      if (this.shuttingDown || this.intentionalStops.has(tunnelId)) return;
      // Our own handle, our own attempt — otherwise a newer start owns this id
      // and both the handle and the record belong to it.
      if (this.processes.get(tunnelId) !== proc || !isCurrentAttempt()) return;

      this.log.warn(
        `Tunnel ${tunnelId} process exited unexpectedly (code=${code})`,
      );
      this.processes.delete(tunnelId);

      // Record the crash BEFORE kicking recovery. These two write the same
      // record, so leaving the error write in flight lets it land after the
      // restart has already saved the fresh `active` row and flip a recovered
      // tunnel back to `error`.
      try {
        const current = await this.loadTunnels();
        const idx = current.findIndex((t) => t.id === tunnelId);
        if (idx >= 0 && isCurrentAttempt()) {
          current[idx] = {
            ...current[idx]!,
            status: "error",
            updatedAt: new Date().toISOString(),
            metadata: { ...current[idx]!.metadata, exitCode: code },
          };
          await this.saveTunnels(current);
        }
      } catch (err) {
        this.log.warn(
          `Failed to record exit of tunnel ${tunnelId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // The agent tunnel is the machine's only inbound path — start
      // recovery now rather than at the next poll.
      if (isAgentTunnel || tunnelId === this.agentTunnelId) {
        this.onAgentTunnelExited();
      }
    });

    try {
      const url = await extractTunnelUrl(proc);
      const initialReachability = isQuickTunnelUrl(url)
        ? "propagating"
        : "reachable";
      const activeInfo: TunnelInfo = {
        ...info,
        // A retry after a rate-limit reuses the record, so the previous
        // attempt's degraded markers are still on it. Leaving them would make
        // a genuinely healthy tunnel read as degraded forever.
        metadata: {
          ...withoutDegradedMarkers(info.metadata),
          reachability: initialReachability,
        },
        url,
        managedHostname: new URL(url).host,
        status: "active",
        pid: proc.pid,
        expiresAt,
        updatedAt: new Date(this.now()).toISOString(),
      };
      await this.upsertTunnel(activeInfo);
      if (isAgentTunnel || tunnelId === this.agentTunnelId) {
        this.reachabilityMonitor.track(url);
      }
      if (expiresAt) {
        this.scheduleExpiry(tunnelId, expiresAt);
      }
      this.log.info(`Tunnel ${tunnelId} active at ${url} (PID ${proc.pid})`);
      return activeInfo;
    } catch (err) {
      // Always reap our own process; only touch shared state while we still
      // own the id. A crash during URL extraction wakes the exit handler,
      // which can have driven a full recovery by the time we get here —
      // deleting the handle or writing an `error` row then would clobber the
      // tunnel that recovery just brought up.
      if (this.processes.get(tunnelId) === proc) {
        this.processes.delete(tunnelId);
      }
      if (this.isAlive(proc.pid)) {
        await this.verifyAndKillPids([proc.pid], proc);
      }
      if (!isCurrentAttempt()) throw err;
      // Quick-tunnel rate-limited by trycloudflare.com (429 / error 1015).
      // Mark the tunnel as `rate-limited` and surface a placeholder URL so
      // callers can distinguish "rate-limited, retry later" from a real
      // crash. Frontend / doctor scripts treat this as a known degraded
      // state instead of a hard failure.
      if (err instanceof CloudflaredRateLimitedError) {
        const placeholderHost = `rate-limited-${tunnelId}.trycloudflare.com`;
        const placeholderUrl = `https://${placeholderHost}`;
        const degraded: TunnelInfo = {
          ...info,
          url: placeholderUrl,
          managedHostname: placeholderHost,
          status: "active",
          updatedAt: new Date().toISOString(),
          metadata: {
            ...info.metadata,
            degraded: true,
            degradedReason: err.message,
          },
        };
        await this.upsertTunnel(degraded);
        this.log.warn(
          `Tunnel ${tunnelId} rate-limited; returning placeholder URL`,
        );
        return degraded;
      }
      const errorInfo: TunnelInfo = {
        ...info,
        status: "error",
        updatedAt: new Date().toISOString(),
        metadata: {
          ...info.metadata,
          error: err instanceof Error ? err.message : String(err),
        },
      };
      await this.upsertTunnel(errorInfo);
      throw err;
    }
  }

  async rotate(tunnelId: string): Promise<TunnelSessionInfo> {
    const tunnels = await this.loadTunnels();
    const info = tunnels.find((t) => t.id === tunnelId);
    if (!info) throw new Error(`Tunnel ${tunnelId} not found`);

    // Hold the "deliberate" flag across the whole stop→start window: a rotate
    // legitimately leaves the tunnel dead for a moment, and the supervisor
    // must not race in and spawn a competing cloudflared in that gap.
    this.intentionalStops.add(tunnelId);
    try {
      await this.stopInternal(tunnelId);
      // Re-use the tunnel's existing target + metadata and spin up a fresh
      // cloudflared process (which yields a new trycloudflare URL).
      const rotated = await this.start(tunnelId);
      if (tunnelId === this.agentTunnelId) {
        await this.persistAgentTunnel(rotated);
      }
    } finally {
      this.intentionalStops.delete(tunnelId);
    }
    const updated = (await this.loadTunnels()).find((t) => t.id === tunnelId);
    const sessionId = updated?.sessionId ?? crypto.randomUUID();
    return {
      sessionId,
      tunnelId,
      provider: PROVIDER_NAME,
      credentials: {
        localUrl: updated?.metadata?.["localUrl"] as string | undefined,
      },
    };
  }

  async attachCustomDomain(_tunnelId: string, _domain: string): Promise<void> {
    throw new Error(
      "Custom domains are not supported by the cloudflared quick-tunnel provider. Use the vibetunnels provider or wait for named-tunnel support.",
    );
  }

  async detachCustomDomain(_tunnelId: string, _domain: string): Promise<void> {
    throw new Error(
      "Custom domains are not supported by the cloudflared quick-tunnel provider.",
    );
  }

  async listSessions(tunnelId: string): Promise<TunnelSessionInfo[]> {
    const tunnels = await this.loadTunnels();
    const exists = tunnels.some((t) => t.id === tunnelId);
    const key = `sessions:${tunnelId}`;
    if (!exists) {
      // Clean up any orphaned session entry left over for a deleted tunnel.
      await this.storage.delete(STORAGE_NS, key);
      return [];
    }
    const raw = await this.storage.get(STORAGE_NS, key);
    if (!raw) return [];
    try {
      return JSON.parse(raw) as TunnelSessionInfo[];
    } catch {
      return [];
    }
  }

  /**
   * Remove any orphan `sessions:<tunnelId>` entries whose parent tunnel record
   * no longer exists in storage.
   */
  async pruneOrphanSessions(): Promise<number> {
    const tunnels = await this.loadTunnels();
    const validIds = new Set(tunnels.map((t) => t.id));
    const keys = await this.storage.list(STORAGE_NS);
    let pruned = 0;
    const nsPrefix = `${STORAGE_NS}:`;
    for (const rawKey of keys) {
      const key = rawKey.startsWith(nsPrefix)
        ? rawKey.slice(nsPrefix.length)
        : rawKey;
      if (!key.startsWith("sessions:")) continue;
      const tid = key.slice("sessions:".length);
      if (!validIds.has(tid)) {
        await this.storage.delete(STORAGE_NS, key);
        pruned += 1;
      }
    }
    return pruned;
  }

  async stop(tunnelId: string): Promise<void> {
    this.log.info(`Stopping tunnel ${tunnelId}`);
    // Mark the stop as deliberate for the whole teardown so neither the exit
    // handler nor the supervisor races in and "recovers" a tunnel the caller
    // just asked to shut down. `rotate()` stops then starts, so the flag is
    // cleared in `finally` — never left latched.
    this.intentionalStops.add(tunnelId);
    try {
      // Latch BEFORE the teardown: a supervisor tick that is already mid-restart
      // must see "disabled" the moment the stop begins, not after it finishes.
      // `supervisor.stop()` only cancels future intervals — it cannot cancel a
      // tick already in flight, and that tick re-checks the pause state before
      // it accepts the tunnel it built.
      if (tunnelId === this.agentTunnelId) {
        this.agentTunnelDisabled = true;
        this.supervisor.stop();
        this.reachabilityMonitor.clear();
      }
      await this.stopInternal(tunnelId);
    } finally {
      this.intentionalStops.delete(tunnelId);
    }
  }

  private async stopInternal(
    tunnelId: string,
    opts: { reason?: string } = {},
  ): Promise<void> {
    this.clearExpiryTimer(tunnelId);
    const tunnels = await this.loadTunnels();
    const tunnel = tunnels.find((t) => t.id === tunnelId);
    // Capture PID before clearing it on the record (fixes BOFF-25831 where
    // KEY_AGENT_PID was never deleted because tunnel.pid was already undefined).
    const previousPid = tunnel?.pid;
    const agentPidRaw = await this.storage.get(STORAGE_NS, KEY_AGENT_PID);
    const agentPid =
      agentPidRaw !== null ? parseInt(agentPidRaw, 10) : undefined;
    const isAgent =
      tunnelId === this.agentTunnelId ||
      Boolean(tunnel?.metadata?.["isAgentTunnel"]) ||
      (agentPid !== undefined &&
        Number.isFinite(agentPid) &&
        previousPid !== undefined &&
        previousPid === agentPid);

    // Update status to "stopping" before sending signals.
    if (tunnel) {
      tunnel.status = "stopping";
      tunnel.updatedAt = new Date(this.now()).toISOString();
      await this.upsertTunnel(tunnel);
    }

    // Kill ALL candidate PIDs (in-memory handle AND persisted PID, plus
    // agent PID when stopping the agent tunnel) and confirm exit.
    const proc = this.processes.get(tunnelId);
    const candidatePids: Array<number | undefined> = [
      proc?.pid,
      previousPid,
      isAgent ? agentPid : undefined,
    ];
    const survivors = await this.verifyAndKillPids(candidatePids, proc);

    if (survivors.length > 0) {
      if (!proc || !survivors.includes(proc.pid)) {
        this.processes.delete(tunnelId);
      }
      if (tunnel) {
        tunnel.status = "stopping";
        tunnel.pid = survivors[0];
        tunnel.updatedAt = new Date(this.now()).toISOString();
        tunnel.metadata = {
          ...tunnel.metadata,
          stopError: `Process(es) still alive after kill attempt: ${survivors.join(", ")}`,
        };
        await this.upsertTunnel(tunnel);
      }
      const message = `Failed to stop tunnel ${tunnelId}: process(es) still alive: ${survivors.join(", ")}`;
      this.log.warn(message);
      throw new Error(message);
    }

    this.processes.delete(tunnelId);

    // Mark as stopped in storage only after every process is confirmed dead.
    if (tunnel) {
      tunnel.status = "stopped";
      tunnel.pid = undefined;
      tunnel.updatedAt = new Date(this.now()).toISOString();
      const nextMeta: Record<string, unknown> = { ...tunnel.metadata };
      delete nextMeta["stopError"];
      if (opts.reason === "expired") {
        nextMeta["expired"] = true;
        nextMeta["stopReason"] = "expired";
      } else if (opts.reason) {
        nextMeta["stopReason"] = opts.reason;
      }
      tunnel.metadata = nextMeta;
      await this.upsertTunnel(tunnel);
    }

    // If this was the agent tunnel, clear the agent-specific keys.
    if (isAgent) {
      await this.clearAgentTunnelKeys();
    }

    this.log.info(`Tunnel ${tunnelId} stopped`);
  }

  async getStatus(tunnelId: string): Promise<TunnelInfo | null> {
    const tunnels = await this.loadTunnels();
    const tunnel = tunnels.find((t) => t.id === tunnelId) ?? null;
    if (!tunnel) return null;

    if (
      (tunnel.status === "active" ||
        tunnel.status === "starting" ||
        tunnel.status === "stopping") &&
      isTunnelExpired(tunnel, this.now())
    ) {
      await this.stopExpiredTunnel(tunnelId);
      const refreshed = await this.loadTunnels();
      return refreshed.find((t) => t.id === tunnelId) ?? null;
    }

    // Verify the process is actually alive if the status says "active" or "stopping".
    if (tunnel.status === "active" || tunnel.status === "stopping") {
      const proc = this.processes.get(tunnelId);
      const procAlive = proc ? this.isAlive(proc.pid) : false;
      const pidAlive =
        typeof tunnel.pid === "number" && tunnel.pid > 0
          ? this.isAlive(tunnel.pid)
          : false;
      const shouldReap =
        (tunnel.status === "active" && Boolean(tunnel.pid) && !pidAlive) ||
        (tunnel.status === "stopping" && !procAlive && !pidAlive);
      if (shouldReap) {
        const previousPid = tunnel.pid;
        const agentPidRaw = await this.storage.get(STORAGE_NS, KEY_AGENT_PID);
        const isAgent =
          tunnel.id === this.agentTunnelId ||
          Boolean(tunnel.metadata?.["isAgentTunnel"]) ||
          (agentPidRaw !== null &&
            previousPid !== undefined &&
            String(previousPid) === agentPidRaw);
        tunnel.status = "stopped";
        tunnel.pid = undefined;
        tunnel.updatedAt = new Date(this.now()).toISOString();
        await this.upsertTunnel(tunnel);
        this.processes.delete(tunnelId);
        this.clearExpiryTimer(tunnelId);
        if (isAgent) {
          await this.clearAgentTunnelKeys();
        }
      }
    }

    return tunnel;
  }

  async getActiveTunnelUrl(): Promise<string | null> {
    // In external-tunnel mode (AGENT_TUNNEL=false + AGENT_TUNNEL_URL), the URL
    // is passed via env var.
    const envUrl = (process.env.AGENT_TUNNEL_URL ?? "").trim();
    if (envUrl) return envUrl;

    const url = await this.storage.get(STORAGE_NS, KEY_AGENT_URL);
    if (!url) return null;

    // A quick-tunnel hostname only resolves while its `cloudflared` lives.
    // Handing out the URL of a dead process is what let the control plane sit
    // on an NXDOMAIN hostname and report the agent as Degraded — so treat a
    // dead owner as "no tunnel" and let the supervisor rebuild it. A URL with
    // no recorded PID is left alone: that's the externally-managed tunnel
    // case, where liveness is not ours to judge.
    const pid = await this.readAgentTunnelPid();
    if (pid !== null && !this.isAlive(pid)) return null;

    return url;
  }

  /**
   * Non-blocking external DNS/HTTP reachability state for the active agent
   * tunnel (BOFF-25899). Distinguishes fresh trycloudflare DNS propagation
   * (`propagating`) from confirmed availability (`reachable`) and prolonged
   * unreachability (`unreachable`).
   */
  async getTunnelReachability(): Promise<TunnelReachabilityInfo | null> {
    const envUrl = (process.env.AGENT_TUNNEL_URL ?? "").trim();
    if (envUrl) {
      const nowIso = new Date().toISOString();
      return {
        state: "reachable",
        url: envUrl,
        checkedAt: nowIso,
        firstSeenAt: nowIso,
        attempts: 0,
      };
    }
    return this.reachabilityMonitor.getState();
  }

  /**
   * Reap any stale agent tunnel left over from a prior run (e.g. after a soft
   * stop or switching an agent to `AGENT_TUNNEL=false`). Stops any still-alive
   * process recorded under `KEY_AGENT_PID` or an active `isAgentTunnel` record
   * and clears `KEY_AGENT_URL` and `KEY_AGENT_PID` so `getActiveTunnelUrl()`
   * cannot continue serving a stale URL (BOFF-25832).
   */
  async reapStaleAgentTunnel(): Promise<boolean> {
    this.agentTunnelDisabled = true;
    this.supervisor.stop();
    this.reachabilityMonitor.clear();

    const storedPid = await this.readAgentTunnelPid();
    const storedUrl = await this.storage.get(STORAGE_NS, KEY_AGENT_URL);
    let cleaned = Boolean(storedPid !== null || storedUrl);
    const survivors = new Set<number>();

    if (storedPid !== null && this.isAlive(storedPid)) {
      this.log.warn(
        `Reaping stale agent tunnel process (pid=${storedPid}) while AGENT_TUNNEL is disabled`,
      );
      for (const s of await this.verifyAndKillPids([storedPid])) {
        survivors.add(s);
      }
    }

    const tunnels = await this.loadTunnels();
    let tunnelsChanged = false;
    for (const tunnel of tunnels) {
      if (!tunnel.metadata?.["isAgentTunnel"]) continue;
      let tunnelSurvivor: number | undefined;
      if (
        tunnel.pid !== undefined &&
        tunnel.pid !== storedPid &&
        this.isAlive(tunnel.pid)
      ) {
        this.log.warn(
          `Reaping stale agent tunnel record ${tunnel.id} (pid=${tunnel.pid}) while AGENT_TUNNEL is disabled`,
        );
        const remaining = await this.verifyAndKillPids([tunnel.pid]);
        if (remaining.length > 0) {
          tunnelSurvivor = remaining[0];
          survivors.add(remaining[0]!);
        }
        cleaned = true;
      } else if (tunnel.pid !== undefined && survivors.has(tunnel.pid)) {
        tunnelSurvivor = tunnel.pid;
      }
      if (tunnelSurvivor !== undefined) {
        tunnel.status = "stopping";
        tunnel.pid = tunnelSurvivor;
        tunnel.updatedAt = new Date(this.now()).toISOString();
        tunnelsChanged = true;
      } else if (
        tunnel.status === "active" ||
        tunnel.status === "starting" ||
        tunnel.status === "stopping" ||
        tunnel.pid !== undefined
      ) {
        tunnel.status = "stopped";
        tunnel.pid = undefined;
        tunnel.updatedAt = new Date(this.now()).toISOString();
        tunnelsChanged = true;
        cleaned = true;
      }
    }
    if (tunnelsChanged) {
      await this.saveTunnels(tunnels);
    }

    if (survivors.size > 0) {
      this.log.warn(
        `Failed to reap stale agent tunnel PID(s): ${[...survivors].join(", ")}`,
      );
      return false;
    }

    await this.clearAgentTunnelKeys();
    return cleaned;
  }

  async list(): Promise<TunnelInfo[]> {
    return this.loadTunnels();
  }

  async delete(tunnelId: string): Promise<void> {
    this.log.info(`Deleting tunnel ${tunnelId}`);

    // Stop the process if it's still running.
    const tunnels = await this.loadTunnels();
    const tunnel = tunnels.find((t) => t.id === tunnelId);

    if (
      tunnel &&
      (tunnel.status === "active" ||
        tunnel.status === "starting" ||
        tunnel.status === "stopping" ||
        (tunnel.pid !== undefined && this.isAlive(tunnel.pid)))
    ) {
      await this.stop(tunnelId);
    }
    this.clearExpiryTimer(tunnelId);

    // Remove the tunnel record and its independent session entry (idempotent).
    await this.removeTunnelRecord(tunnelId);
    await this.storage.delete(STORAGE_NS, `sessions:${tunnelId}`);
    await this.pruneOrphanSessions();

    // A deleted agent tunnel has nothing left to supervise.
    if (tunnelId === this.agentTunnelId) {
      this.agentTunnelDisabled = true;
      this.supervisor.stop();
      this.reachabilityMonitor.clear();
      this.agentTunnelId = null;
      await this.storage.delete(STORAGE_NS, KEY_AGENT_URL);
      await this.storage.delete(STORAGE_NS, KEY_AGENT_PID);
    }

    this.log.info(`Tunnel ${tunnelId} deleted`);
  }

  /**
   * Detach from all tracked processes without killing them.
   * Used in AGENT_TUNNEL_DETACH mode so the tunnel survives a server restart.
   * Storage is preserved so the next startAgentTunnel can reconnect.
   */
  detachAll(): void {
    this.log.info("Detaching from all tunnels (processes left running)");
    // Detach hands ownership to whoever comes next (hot reload / external
    // manager) — supervising processes we no longer own would fight them.
    this.shuttingDown = true;
    this.supervisor.stop();
    this.stopExpirySweep();
    this.clearAllExpiryTimers();
    this.reachabilityMonitor.clear();
    this.processes.clear();
  }

  async healthCheck(): Promise<{ ok: boolean; message?: string }> {
    try {
      const result = Bun.spawnSync([resolveCloudflaredCmd(), "--version"], {
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      });
      if (result.exitCode !== 0) {
        return { ok: false, message: "cloudflared not available" };
      }
      const version = result.stdout.toString().trim();
      return { ok: true, message: version };
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error
            ? `cloudflared not available: ${err.message}`
            : "cloudflared not available",
      };
    }
  }

  // -----------------------------------------------------------------------
  // Agent tunnel helpers
  // -----------------------------------------------------------------------

  /**
   * Start the "agent tunnel" — the primary tunnel pointing at the agent's
   * own HTTP port so the agent is reachable from the internet.
   *
   * If AGENT_TUNNEL_DETACH=true and a previous cloudflared process is still
   * alive (e.g. after a watch-mode restart), reuses that process instead of
   * spawning a new one. This keeps the tunnel URL stable across hot-reloads.
   */
  async startAgentTunnel(agentPort: number): Promise<TunnelInfo> {
    // Remember what the agent tunnel is made of BEFORE trying to build it, so
    // the supervisor can rebuild it later even if this attempt fails.
    this.agentTunnelPort = agentPort;
    // The one entry point that means "the agent tunnel is wanted" — the only
    // place a deliberate stop/delete is un-latched.
    this.shuttingDown = false;
    this.agentTunnelDisabled = false;
    try {
      const info = await this.startAgentTunnelInternal(agentPort);
      this.agentTunnelId = info.id;
      return info;
    } finally {
      // Supervision starts even when this attempt threw (transient cloudflared
      // or network failure). Otherwise the one case that most needs retrying —
      // never got a tunnel at all — would be the one case that never retries,
      // leaving the agent with no inbound path until a manual restart.
      //
      // Unless this instance was retired while the start was in flight: the
      // boot-time double-init lands ~1.5s after the first, which is well
      // inside the seconds `cloudflared` takes to print a URL. Re-arming here
      // would undo the handover and put two supervisors back on one fleet.
      if (!this.shuttingDown) this.supervisor.start();
    }
  }

  /** `protected` so tests can stand in for the spawn without running cloudflared. */
  protected async startAgentTunnelInternal(
    agentPort: number,
  ): Promise<TunnelInfo> {
    // Adopt the bootstrap cloudflared if one is alive. The agent's
    // pre-config phase (src/core/tunnel-bootstrap.ts) spawns cloudflared
    // BEFORE finalize so the banner can print a tunnel URL.
    const profile = process.env.VIBECONTROLS_PROFILE ?? "default";
    const profileSuffix = profile.replace(/[^A-Za-z0-9_]/g, "_");
    const envBootstrapPid = process.env[`AGENT_TUNNEL_PID_${profileSuffix}`];
    const envBootstrapUrl = process.env[`AGENT_TUNNEL_URL_${profileSuffix}`];
    if (envBootstrapPid && envBootstrapUrl) {
      const pid = parseInt(envBootstrapPid, 10);
      if (!isNaN(pid) && isProcessAlive(pid)) {
        this.log.info(
          `Adopting bootstrap cloudflared (pid=${pid}) at ${envBootstrapUrl}`,
        );
        await this.storage.set(STORAGE_NS, KEY_AGENT_URL, envBootstrapUrl);
        await this.storage.set(STORAGE_NS, KEY_AGENT_PID, String(pid));
        const reachability = this.reachabilityMonitor.track(envBootstrapUrl);
        const adopted: TunnelInfo = {
          id: `agent-bootstrap-${pid}`,
          providerName: "cloudflare",
          status: "active",
          protocol: "http",
          localPort: agentPort,
          localHost: "127.0.0.1",
          url: envBootstrapUrl,
          pid,
          createdAt: new Date().toISOString(),
          metadata: {
            isAgentTunnel: true,
            name: "agent",
            adopted: true,
            reachability: reachability.state,
          },
        };
        delete process.env[`AGENT_TUNNEL_PID_${profileSuffix}`];
        delete process.env[`AGENT_TUNNEL_URL_${profileSuffix}`];
        return adopted;
      }
    }

    // Reuse existing tunnel if the process is still alive.
    const storedPidStr = await this.storage.get(STORAGE_NS, KEY_AGENT_PID);
    const storedUrl = await this.storage.get(STORAGE_NS, KEY_AGENT_URL);

    if (storedPidStr && storedUrl) {
      const storedPid = parseInt(storedPidStr, 10);
      if (!isNaN(storedPid) && isProcessAlive(storedPid)) {
        this.log.info(
          `Reusing existing agent tunnel (pid=${storedPid}) at ${storedUrl}`,
        );
        const reachability = this.reachabilityMonitor.track(storedUrl);
        const tunnels = await this.loadTunnels();
        const existing = tunnels.find(
          (t) => t.pid === storedPid && t.metadata?.["isAgentTunnel"],
        );
        if (existing) {
          return {
            ...existing,
            metadata: {
              ...existing.metadata,
              reachability: reachability.state,
            },
          };
        }
        return {
          id: `agent-stored-${storedPid}`,
          providerName: "cloudflare",
          status: "active",
          protocol: "http",
          localPort: agentPort,
          localHost: "127.0.0.1",
          url: storedUrl,
          pid: storedPid,
          createdAt: new Date().toISOString(),
          metadata: {
            isAgentTunnel: true,
            name: "agent",
            adopted: true,
            reachability: reachability.state,
          },
        };
      }
    }

    this.log.info(`Starting agent tunnel on port ${agentPort}`);

    const session = await this.issueSession({
      protocol: "http",
      localPort: agentPort,
      localHost: "127.0.0.1",
      metadata: { isAgentTunnel: true, name: "agent" },
    });
    // Claim the record BEFORE spawning. `issueSession` has already persisted
    // it, so if the spawn fails (cloudflared exits before printing a URL) the
    // supervisor must retry on THIS record — otherwise every retry issues a
    // fresh session and leaves a trail of stale isAgentTunnel error rows.
    this.agentTunnelId = session.tunnelId;
    const info = await this.start(session.tunnelId);

    await this.storage.set(STORAGE_NS, KEY_AGENT_URL, info.url);
    if (info.pid !== undefined) {
      await this.storage.set(STORAGE_NS, KEY_AGENT_PID, String(info.pid));
    }

    this.log.info(`Agent tunnel active at ${info.url}`);

    return info;
  }

  /**
   * Stop supervising WITHOUT touching any running process.
   *
   * `cloudflared` processes are global OS resources, but a daemon boot
   * initialises this plugin twice: once when it loads, and again after the
   * plugin manager refresh-installs `@latest` and re-inits it. Each init built
   * a provider with its own supervisor, so both polled the same agent tunnel,
   * both saw it die, and both rebuilt it — two `cloudflared` processes, one of
   * them instantly orphaned (observed live on 2026-08-14). The outgoing
   * instance stands down here so exactly one supervisor owns the fleet.
   */
  standDownSupervision(): void {
    this.shuttingDown = true;
    this.supervisor.stop();
    this.stopExpirySweep();
    this.clearAllExpiryTimers();
    this.reachabilityMonitor.clear();
  }

  /** Whether this instance is the one currently watching the agent tunnel. */
  get isSupervising(): boolean {
    return this.supervisor.isRunning;
  }

  /**
   * Tear down every tunnel this provider is tracking and clear storage.
   */
  async stopAll(): Promise<void> {
    this.log.info("Stopping all tunnels");
    // Teardown is deliberate — stand the supervisor down before killing
    // anything so it can't race a restart against the shutdown.
    this.shuttingDown = true;
    this.supervisor.stop();
    this.stopExpirySweep();
    this.clearAllExpiryTimers();
    this.reachabilityMonitor.clear();

    const tunnels = await this.loadTunnels();

    await Promise.allSettled(
      tunnels
        .filter(
          (t) =>
            t.status === "active" ||
            t.status === "starting" ||
            t.status === "stopping" ||
            (t.pid !== undefined && this.isAlive(t.pid)),
        )
        .map((t) => this.stop(t.id)),
    );

    for (const [id, proc] of this.processes) {
      if (this.isAlive(proc.pid)) {
        this.log.warn(`Killing orphaned process ${proc.pid} (tunnel ${id})`);
        await this.verifyAndKillPids([proc.pid], proc);
      }
    }
    this.processes.clear();

    await this.storage.deleteAll(STORAGE_NS);

    this.log.info("All tunnels stopped and storage cleared");
  }
}

// ---------------------------------------------------------------------------
// Plugin export
// ---------------------------------------------------------------------------

/** Singleton provider instance — initialised in onServerStart. */
let provider: CloudflareTunnelProvider | null = null;

function createPrereqsRoutes() {
  return new Elysia({ prefix: "/prereqs" })
    .get("/status", () => {
      const cf = resolveBinary("cloudflared");
      return {
        satisfied: !!cf,
        missing: cf
          ? []
          : [
              {
                name: "cloudflared",
                kind: "binary" as const,
                requiresSudo: false,
                detected: undefined,
              },
            ],
      };
    })
    .post("/install", async () => {
      // Already resolvable (cache or PATH)? Nothing to do.
      if (resolveBinary("cloudflared")) {
        return { ok: true, installed: [], pendingSudo: [], errors: [] };
      }
      // Auto-download cloudflared into the agent binary cache. No sudo: the
      // cache lives under the user's home dir.
      try {
        await installBinary({
          name: "cloudflared",
          downloads: CLOUDFLARED_DOWNLOADS,
          versionMatcher: "cloudflared version",
        });
        return {
          ok: true,
          installed: ["cloudflared"],
          pendingSudo: [],
          errors: [],
        };
      } catch (err) {
        // Auto-download failed (offline, unsupported arch) — fall back to a
        // manual instruction so the operator can still recover.
        const manual =
          process.platform === "darwin"
            ? "brew install cloudflared"
            : process.platform === "win32"
              ? "winget install Cloudflare.cloudflared    # or download from https://github.com/cloudflare/cloudflared/releases"
              : "see https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/";
        return {
          ok: false,
          installed: [],
          pendingSudo: [
            {
              name: "cloudflared",
              command: manual,
              reason: `cloudflared auto-download failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          errors: [err instanceof Error ? err.message : String(err)],
        };
      }
    })
    .post("/uninstall", () => ({ ok: true }));
}

/**
 * Local extension of the SDK contract — `prerequisites` and the
 * `providers` slot are agent-host extensions surfaced to the runtime
 * registry. The SDK contract leaves these to the host implementation.
 */
type CloudflareVibePlugin = VibePlugin & {
  prerequisites?: Array<{
    name: string;
    kind: "binary" | "npm" | "pip" | "cargo" | "manual";
    requiresSudo: boolean;
    description?: string;
  }>;
  providers?: { tunnel?: TunnelProvider };
};

/**
 * Plugin contract V2 factory. Builds a fresh VibePlugin (with its own
 * lifecycle/telemetry instances and providers bag) per call. The
 * `provider` module-level binding is reused across calls because
 * cloudflared subprocesses are global OS resources — having two
 * profile-instances spawn duplicate tunnels would be unsafe.
 */
export const createPlugin: VibePluginFactory = (
  _ctx: ProfileContext,
): VibePlugin => {
  const telemetry = new TelemetryEmitter(PLUGIN_NAME, PLUGIN_VERSION);

  const plugin: CloudflareVibePlugin = {
    capabilities: {
      storage: "rw",
      subprocess: true,
      telemetry: true,
    },
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description: "Cloudflare Tunnel provider for remote access",
    tags: ["backend", "provider"],
    apiPrefix: "/api/tunnel-cloudflare",
    // The agent adds this to its tunnel-URL allow-list at registration, so the
    // thin agent never hardcodes a cloudflare domain in its url-security layer.
    tunnelDomainSuffixes: [".trycloudflare.com"],

    prerequisites: [
      {
        name: "cloudflared",
        kind: "binary",
        requiresSudo: false,
        description:
          "Cloudflare tunnel daemon (auto-downloaded to the agent binary cache)",
      },
    ],

    // The `tunnel` slot is populated at runtime during onServerStart.
    providers: {},

    createRoutes: () => createPrereqsRoutes(),
    // Lifecycle hooks attached after `plugin` exists so onInit can mutate
    // `plugin.providers` (the agent reads it after onServerStart resolves).
    onServerStart: undefined,
    onServerStop: undefined,
  };

  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    telemetryEventName: "tunnel.provider.ready",
    onInit: async (hostServices: HostServices) => {
      const log = new BoundLogger(hostServices.logger, PROVIDER_NAME);
      log.info("Plugin initialising");

      // Create the provider and wire it into the plugin's providers bag +
      // the host's service registry. Any previous instance stands down first:
      // a boot inits this plugin twice (load, then refresh-install of @latest),
      // and two live supervisors would race to rebuild the same agent tunnel.
      provider?.standDownSupervision();
      provider = new CloudflareTunnelProvider(hostServices);
      plugin.providers = { tunnel: provider };

      const providers = new ProviderRegistry(hostServices);
      providers.registerProvider("tunnel", PROVIDER_NAME, provider);

      // Reconcile expired or stale session tunnels left from a prior run and
      // arm periodic local expiry enforcement (BOFF-25831).
      await provider.enforceExpiredTunnels();
      provider.startExpirySweep();

      telemetry.emit("tunnel.provider.ready", { provider: "cloudflare" });

      const externalTunnelUrl = (process.env.AGENT_TUNNEL_URL ?? "").trim();
      if (isAgentTunnelDisabled()) {
        if (externalTunnelUrl) {
          log.info(
            "AGENT_TUNNEL is disabled — provider registered, using external AGENT_TUNNEL_URL",
          );
        } else {
          log.info(
            "AGENT_TUNNEL is disabled — skipping cloudflared startup and reaping any stale agent tunnel",
          );
          await provider.reapStaleAgentTunnel();
        }
        return;
      }

      // Pre-flight: make sure cloudflared is available.
      const health = await provider.healthCheck();
      if (!health.ok) {
        log.warn(
          `cloudflared is not available — tunnel features will fail. ${health.message ?? ""}`,
        );
        return;
      }
      log.info(health.message ?? "cloudflared available");

      // Start the agent tunnel.
      try {
        const baseUrl = hostServices.getAgentBaseUrl?.() ?? "";
        const parsed = new URL(baseUrl);
        const agentPort = parseInt(parsed.port, 10);

        if (!Number.isFinite(agentPort) || agentPort <= 0) {
          log.warn(
            `Cannot determine agent port from "${baseUrl}" — skipping agent tunnel`,
          );
          return;
        }

        await provider.startAgentTunnel(agentPort);
      } catch (err) {
        log.error(
          `Failed to start agent tunnel: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    onShutdown: async () => {
      if (!provider) return;

      const externalTunnelUrl = (process.env.AGENT_TUNNEL_URL ?? "").trim();
      if (
        process.env.AGENT_TUNNEL_DETACH === "true" ||
        Boolean(externalTunnelUrl)
      ) {
        provider.detachAll();
        provider = null;
        return;
      }

      await provider.stopAll();
      provider = null;
    },
    // `vibe nuke` runs this while the daemon is still up, so the provider
    // singleton + its in-memory process map are reachable. Tear down every
    // cloudflared this provider spawned and wipe its storage. Unlike
    // onShutdown, nuke ALWAYS reaps (it ignores AGENT_TUNNEL_DETACH — a nuke
    // is a full teardown, not a hot reload). The agent never names cloudflared;
    // that knowledge lives here.
    onNuke: async (_hostServices, ctx) => {
      if (!provider) return { notes: ["tunnel provider not initialised"] };
      if (ctx.dryRun) {
        return { reaped: ["cloudflared tunnels + tunnel-cloudflare storage"] };
      }
      await provider.stopAll();
      provider = null;
      return { reaped: ["cloudflared tunnels + tunnel-cloudflare storage"] };
    },
  });

  plugin.onServerStart = lifecycle.onServerStart;
  plugin.onServerStop = lifecycle.onServerStop;
  plugin.onNuke = lifecycle.onNuke;

  return plugin;
};
