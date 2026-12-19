import { afterEach, describe, expect, it } from "bun:test";

import { isProcessAlive } from "@vibecontrols/plugin-sdk";
import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import {
  CloudflareTunnelProvider,
  isTunnelExpired,
  resolveSessionExpiry,
  type CloudflareTunnelProviderOptions,
} from "../src/index";
import type { TunnelInfo } from "../src/types";

const STORAGE_NS = "tunnel-cloudflare";
const KEY_TUNNELS = "tunnels";
const KEY_AGENT_URL = "agent-tunnel-url";
const KEY_AGENT_PID = "agent-tunnel-pid";

const spawnedPids: number[] = [];

function spawnDummy(): Bun.Subprocess {
  const proc = Bun.spawn(["sleep", "30"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  spawnedPids.push(proc.pid);
  return proc;
}

function makeProvider(
  initial: Record<string, string> = {},
  options: CloudflareTunnelProviderOptions = {},
) {
  const store = new Map<string, string>(Object.entries(initial));
  const storage = {
    get: async (ns: string, key: string) => store.get(`${ns}:${key}`) ?? null,
    set: async (ns: string, key: string, value: string) => {
      store.set(`${ns}:${key}`, value);
    },
    delete: async (ns: string, key: string) => {
      store.delete(`${ns}:${key}`);
    },
    list: async (ns: string) => {
      const prefix = `${ns}:`;
      return [...store.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length));
    },
    deleteAll: async () => store.clear(),
  };
  const hostServices = {
    storage,
    logger: undefined,
  } as unknown as HostServices;
  const provider = new CloudflareTunnelProvider(hostServices, options);
  return { provider, store };
}

function seedTunnel(
  overrides: Partial<TunnelInfo> & { id: string },
): TunnelInfo {
  return {
    providerName: "tunnel-cloudflare",
    status: "active",
    protocol: "http",
    localPort: 8080,
    localHost: "127.0.0.1",
    url: `https://${overrides.id}.trycloudflare.com`,
    createdAt: new Date(1_000_000).toISOString(),
    ...overrides,
  };
}

afterEach(() => {
  while (spawnedPids.length > 0) {
    const pid = spawnedPids.pop()!;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already exited */
    }
  }
});

describe("BOFF-25831: Cloudflare expiry helpers", () => {
  it("resolves explicit expiresAt, falls back to ttlSeconds, and rejects malformed expiresAt", () => {
    const now = Date.parse("2026-12-19T12:00:00.000Z");
    expect(
      resolveSessionExpiry(
        { expiresAt: "2026-12-19T13:00:00Z", ttlSeconds: 60 },
        now,
      ),
    ).toBe("2026-12-19T13:00:00.000Z");

    expect(resolveSessionExpiry({ ttlSeconds: 120 }, now)).toBe(
      "2026-12-19T12:02:00.000Z",
    );

    expect(resolveSessionExpiry({}, now)).toBeUndefined();
    expect(resolveSessionExpiry({ ttlSeconds: 0 }, now)).toBeUndefined();
    expect(() =>
      resolveSessionExpiry({ expiresAt: "not-a-timestamp" }, now),
    ).toThrow(/Invalid expiresAt/);
  });

  it("checks both top-level expiresAt and legacy metadata.expiresAt", () => {
    const now = Date.parse("2026-12-19T12:00:00.000Z");
    expect(
      isTunnelExpired(
        seedTunnel({ id: "t1", expiresAt: "2026-12-19T11:59:59.000Z" }),
        now,
      ),
    ).toBe(true);
    expect(
      isTunnelExpired(
        seedTunnel({
          id: "t2",
          metadata: { expiresAt: "2026-12-19T11:00:00.000Z" },
        }),
        now,
      ),
    ).toBe(true);
    expect(
      isTunnelExpired(
        seedTunnel({ id: "t3", expiresAt: "2026-12-19T12:05:00.000Z" }),
        now,
      ),
    ).toBe(false);
    expect(isTunnelExpired(seedTunnel({ id: "t4" }), now)).toBe(false);
  });
});

describe("BOFF-25831: Cloudflare PID-based stop confirmation & agent key cleanup", () => {
  it("clears KEY_AGENT_URL and KEY_AGENT_PID when stopping the agent tunnel", async () => {
    const dummy = spawnDummy();
    expect(isProcessAlive(dummy.pid)).toBe(true);

    const { provider, store } = makeProvider({
      [`${STORAGE_NS}:${KEY_AGENT_URL}`]: "https://agent.trycloudflare.com",
      [`${STORAGE_NS}:${KEY_AGENT_PID}`]: String(dummy.pid),
      [`${STORAGE_NS}:${KEY_TUNNELS}`]: JSON.stringify([
        seedTunnel({
          id: "agent-1",
          pid: dummy.pid,
          metadata: { isAgentTunnel: true },
        }),
      ]),
    });

    await provider.stop("agent-1");
    await dummy.exited;

    expect(isProcessAlive(dummy.pid)).toBe(false);
    expect(store.has(`${STORAGE_NS}:${KEY_AGENT_URL}`)).toBe(false);
    expect(store.has(`${STORAGE_NS}:${KEY_AGENT_PID}`)).toBe(false);

    const status = await provider.getStatus("agent-1");
    expect(status?.status).toBe("stopped");
    expect(status?.pid).toBeUndefined();
  });

  it("kills persisted PID after restart even without an in-memory Subprocess handle", async () => {
    const dummy = spawnDummy();
    const { provider } = makeProvider({
      [`${STORAGE_NS}:${KEY_TUNNELS}`]: JSON.stringify([
        seedTunnel({ id: "tun-restart", pid: dummy.pid }),
      ]),
    });

    await provider.stop("tun-restart");
    await dummy.exited;

    expect(isProcessAlive(dummy.pid)).toBe(false);
    const status = await provider.getStatus("tun-restart");
    expect(status?.status).toBe("stopped");
    expect(status?.pid).toBeUndefined();
  });

  it("keeps status=stopping and retains pid when kill fails to terminate the process", async () => {
    const alivePids = new Set<number>([55555]);
    const killAttempts: number[] = [];

    const { provider, store } = makeProvider(
      {
        [`${STORAGE_NS}:${KEY_AGENT_URL}`]: "https://agent.trycloudflare.com",
        [`${STORAGE_NS}:${KEY_AGENT_PID}`]: "55555",
        [`${STORAGE_NS}:${KEY_TUNNELS}`]: JSON.stringify([
          seedTunnel({
            id: "tun-stubborn",
            pid: 55555,
            metadata: { isAgentTunnel: true },
          }),
        ]),
      },
      {
        killGraceMs: 0,
        isAlive: (pid) => alivePids.has(pid),
        killPid: async (pid) => {
          killAttempts.push(pid);
          // Process refuses to die on first attempt.
        },
      },
    );

    await expect(provider.stop("tun-stubborn")).rejects.toThrow(
      /still alive: 55555/,
    );
    expect(killAttempts).toEqual([55555]);
    expect(store.get(`${STORAGE_NS}:${KEY_AGENT_PID}`)).toBe("55555");

    const stuck = await provider.getStatus("tun-stubborn");
    expect(stuck?.status).toBe("stopping");
    expect(stuck?.pid).toBe(55555);
    expect(String(stuck?.metadata?.["stopError"])).toContain("55555");

    // Once the process actually exits, getStatus reconciles to stopped and clears agent keys.
    alivePids.delete(55555);
    const reconciled = await provider.getStatus("tun-stubborn");
    expect(reconciled?.status).toBe("stopped");
    expect(reconciled?.pid).toBeUndefined();
    expect(store.has(`${STORAGE_NS}:${KEY_AGENT_URL}`)).toBe(false);
    expect(store.has(`${STORAGE_NS}:${KEY_AGENT_PID}`)).toBe(false);
  });

  it("refuses to start an already-expired tunnel and marks it stopped with stopReason=expired", async () => {
    const now = Date.parse("2026-12-19T12:00:00.000Z");
    const { provider } = makeProvider({}, { now: () => now });

    const session = await provider.issueSession({
      protocol: "http",
      localPort: 4000,
      expiresAt: "2026-12-19T11:59:00.000Z",
    });
    expect(session.expiresAt).toBe("2026-12-19T11:59:00.000Z");

    await expect(provider.start(session.tunnelId)).rejects.toThrow(/expired/);
    const status = await provider.getStatus(session.tunnelId);
    expect(status?.status).toBe("stopped");
    expect(status?.metadata?.["expired"]).toBe(true);
    expect(status?.metadata?.["stopReason"]).toBe("expired");
  });

  it("enforceExpiredTunnels kills expired real PIDs, retries unconfirmed stops, and reaps stale records", async () => {
    const dummy = spawnDummy();
    let nowMs = Date.parse("2026-12-19T12:00:00.000Z");
    const aliveFakePids = new Set<number>([66666]);

    const { provider } = makeProvider(
      {
        [`${STORAGE_NS}:${KEY_TUNNELS}`]: JSON.stringify([
          seedTunnel({
            id: "tun-expired-real",
            pid: dummy.pid,
            expiresAt: "2026-12-19T11:55:00.000Z",
          }),
          seedTunnel({
            id: "tun-expired-stuck",
            pid: 66666,
            expiresAt: "2026-12-19T11:55:00.000Z",
          }),
          seedTunnel({
            id: "tun-dead-stopping",
            status: "stopping",
            pid: 77777,
          }),
        ]),
      },
      {
        now: () => nowMs,
        killGraceMs: 0,
        isAlive: (pid) =>
          pid === dummy.pid ? isProcessAlive(pid) : aliveFakePids.has(pid),
        killPid: async (pid, graceMs) => {
          if (pid === dummy.pid) {
            process.kill(pid, "SIGKILL");
            await dummy.exited;
          }
          // For pid 66666 simulate refusal on first attempt (no-op).
          void graceMs;
        },
      },
    );

    const first = await provider.enforceExpiredTunnels();
    expect(first.stopped).toEqual(["tun-expired-real"]);
    expect(first.failed).toEqual(["tun-expired-stuck"]);
    expect(first.reapedStale).toEqual(["tun-dead-stopping"]);
    expect(isProcessAlive(dummy.pid)).toBe(false);

    const realAfter = await provider.getStatus("tun-expired-real");
    expect(realAfter?.status).toBe("stopped");
    expect(realAfter?.pid).toBeUndefined();
    expect(realAfter?.metadata?.["stopReason"]).toBe("expired");

    const stuckAfter = await provider.getStatus("tun-expired-stuck");
    expect(stuckAfter?.status).toBe("stopping");
    expect(stuckAfter?.pid).toBe(66666);

    // Second sweep after 66666 exits transitions it cleanly to stopped.
    aliveFakePids.delete(66666);
    nowMs += 1_000;
    const second = await provider.enforceExpiredTunnels();
    expect(second.stopped).toEqual(["tun-expired-stuck"]);
    const stuckFinal = await provider.getStatus("tun-expired-stuck");
    expect(stuckFinal?.status).toBe("stopped");
    expect(stuckFinal?.pid).toBeUndefined();
  });

  it("stops stopping tunnels with live PIDs on delete() and stopAll()", async () => {
    const dummyDelete = spawnDummy();
    const dummyStopAll = spawnDummy();
    const { provider } = makeProvider({
      [`${STORAGE_NS}:${KEY_TUNNELS}`]: JSON.stringify([
        seedTunnel({
          id: "tun-del-stopping",
          status: "stopping",
          pid: dummyDelete.pid,
        }),
        seedTunnel({
          id: "tun-all-stopping",
          status: "stopping",
          pid: dummyStopAll.pid,
        }),
      ]),
    });

    await provider.delete("tun-del-stopping");
    await dummyDelete.exited;
    expect(isProcessAlive(dummyDelete.pid)).toBe(false);

    await provider.stopAll();
    await dummyStopAll.exited;
    expect(isProcessAlive(dummyStopAll.pid)).toBe(false);
  });

  it("automatically triggers expiry stop when background sweep runs", async () => {
    const dummy = spawnDummy();
    const { provider } = makeProvider(
      {
        [`${STORAGE_NS}:${KEY_TUNNELS}`]: JSON.stringify([
          seedTunnel({
            id: "tun-auto-expire",
            pid: dummy.pid,
            expiresAt: new Date(Date.now() - 1000).toISOString(),
          }),
        ]),
      },
      { expirySweepIntervalMs: 25 },
    );

    provider.startExpirySweep();
    try {
      await Promise.race([
        dummy.exited,
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("Timed out waiting for expiry sweep kill")),
            3000,
          ),
        ),
      ]);
      expect(isProcessAlive(dummy.pid)).toBe(false);
    } finally {
      provider.standDownSupervision();
    }
  });
});
