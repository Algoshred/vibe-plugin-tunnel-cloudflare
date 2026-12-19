import { afterEach, describe, expect, it } from "bun:test";

import { isProcessAlive } from "@vibecontrols/plugin-sdk";
import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import {
  CloudflareTunnelProvider,
  createPlugin,
  isAgentTunnelDisabled,
  isDnsNotReadyError,
  isQuickTunnelUrl,
  TunnelReachabilityMonitor,
} from "../src/index";

const STORAGE_NS = "tunnel-cloudflare";
const KEY_AGENT_URL = "agent-tunnel-url";
const KEY_AGENT_PID = "agent-tunnel-pid";
const KEY_TUNNELS = "tunnels";

const ENV_KEYS = [
  "AGENT_TUNNEL",
  "AGENT_TUNNEL_URL",
  "AGENT_TUNNEL_DETACH",
  "VIBECONTROLS_PROFILE",
] as const;

const spawnedPids: number[] = [];

function makeHostServices(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const registeredProviders = new Map<string, unknown>();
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
    registerProvider: (type: string, name: string, impl: unknown) => {
      registeredProviders.set(`${type}:${name}`, impl);
    },
    getAgentBaseUrl: () => "http://127.0.0.1:3005",
  } as unknown as HostServices;
  return { hostServices, store, registeredProviders };
}

afterEach(() => {
  for (const k of ENV_KEYS) {
    delete process.env[k];
  }
  while (spawnedPids.length > 0) {
    const pid = spawnedPids.pop()!;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already exited */
    }
  }
});

describe("BOFF-25832: isAgentTunnelDisabled normalization", () => {
  it("treats false, 0, FALSE, and whitespace-padded variants as disabled", () => {
    expect(isAgentTunnelDisabled({ AGENT_TUNNEL: "false" })).toBe(true);
    expect(isAgentTunnelDisabled({ AGENT_TUNNEL: "0" })).toBe(true);
    expect(isAgentTunnelDisabled({ AGENT_TUNNEL: "FALSE" })).toBe(true);
    expect(isAgentTunnelDisabled({ AGENT_TUNNEL: "  False  " })).toBe(true);
    expect(isAgentTunnelDisabled({ AGENT_TUNNEL: " 0 " })).toBe(true);
  });

  it("keeps default enabled when unset or set to true/1", () => {
    expect(isAgentTunnelDisabled({})).toBe(false);
    expect(isAgentTunnelDisabled({ AGENT_TUNNEL: "" })).toBe(false);
    expect(isAgentTunnelDisabled({ AGENT_TUNNEL: "true" })).toBe(false);
    expect(isAgentTunnelDisabled({ AGENT_TUNNEL: "1" })).toBe(false);
  });
});

describe("BOFF-25832: AGENT_TUNNEL disabled lifecycle + stale PID reaping", () => {
  for (const val of ["false", "0", "FALSE"]) {
    it(`reaps stale agent PID and clears stored keys on init when AGENT_TUNNEL=${val}`, async () => {
      process.env.AGENT_TUNNEL = val;

      // Spawn a real dummy process to confirm stale PID reaping kills it.
      const dummy = Bun.spawn(["sleep", "30"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      spawnedPids.push(dummy.pid);
      expect(isProcessAlive(dummy.pid)).toBe(true);

      const { hostServices, store } = makeHostServices({
        [`${STORAGE_NS}:${KEY_AGENT_URL}`]: "https://stale.trycloudflare.com",
        [`${STORAGE_NS}:${KEY_AGENT_PID}`]: String(dummy.pid),
        [`${STORAGE_NS}:${KEY_TUNNELS}`]: JSON.stringify([
          {
            id: "agent-old",
            providerName: "tunnel-cloudflare",
            status: "active",
            protocol: "http",
            localPort: 3005,
            localHost: "127.0.0.1",
            url: "https://stale.trycloudflare.com",
            pid: dummy.pid,
            createdAt: new Date(0).toISOString(),
            metadata: { isAgentTunnel: true },
          },
        ]),
      });

      const plugin = createPlugin({ name: "default" } as never) as ReturnType<
        typeof createPlugin
      > & {
        providers?: { tunnel?: CloudflareTunnelProvider };
      };
      await plugin.onServerStart?.(undefined as never, hostServices);

      // Process was reaped and storage keys cleared.
      await dummy.exited;
      expect(isProcessAlive(dummy.pid)).toBe(false);
      expect(store.has(`${STORAGE_NS}:${KEY_AGENT_URL}`)).toBe(false);
      expect(store.has(`${STORAGE_NS}:${KEY_AGENT_PID}`)).toBe(false);

      const tunnelProvider = plugin.providers?.tunnel;
      expect(tunnelProvider).toBeDefined();
      expect(await tunnelProvider!.getActiveTunnelUrl()).toBeNull();
      expect(tunnelProvider!.isSupervising).toBe(false);

      const records = await tunnelProvider!.list();
      expect(records[0]?.status).toBe("stopped");
      expect(records[0]?.pid).toBeUndefined();

      await plugin.onServerStop?.(hostServices);
    });
  }

  it("preserves external AGENT_TUNNEL_URL when AGENT_TUNNEL=false", async () => {
    process.env.AGENT_TUNNEL = "false";
    process.env.AGENT_TUNNEL_URL = "https://external.example.com";

    const { hostServices, store } = makeHostServices({
      [`${STORAGE_NS}:custom-key`]: "keep-me",
    });

    const plugin = createPlugin({ name: "default" } as never) as ReturnType<
      typeof createPlugin
    > & {
      providers?: { tunnel?: CloudflareTunnelProvider };
    };
    await plugin.onServerStart?.(undefined as never, hostServices);

    const tunnelProvider = plugin.providers?.tunnel;
    expect(await tunnelProvider!.getActiveTunnelUrl()).toBe(
      "https://external.example.com",
    );
    const reachability = await tunnelProvider!.getTunnelReachability();
    expect(reachability?.state).toBe("reachable");
    expect(reachability?.url).toBe("https://external.example.com");

    // In external AGENT_TUNNEL_URL mode, shutdown detaches without wiping storage.
    await plugin.onServerStop?.(hostServices);
    expect(store.get(`${STORAGE_NS}:custom-key`)).toBe("keep-me");
  });

  it("stops all tunnels on shutdown when AGENT_TUNNEL=false without detach or external URL", async () => {
    process.env.AGENT_TUNNEL = "false";

    const { hostServices, store } = makeHostServices({
      [`${STORAGE_NS}:leftover`]: "should-be-cleared",
    });

    const plugin = createPlugin({ name: "default" } as never);
    await plugin.onServerStart?.(undefined as never, hostServices);
    expect(store.has(`${STORAGE_NS}:leftover`)).toBe(true);

    // Without AGENT_TUNNEL_DETACH=true or AGENT_TUNNEL_URL, onShutdown runs stopAll().
    await plugin.onServerStop?.(hostServices);
    expect(store.size).toBe(0);
  });

  it("detaches on shutdown when AGENT_TUNNEL_DETACH=true", async () => {
    process.env.AGENT_TUNNEL = "false";
    process.env.AGENT_TUNNEL_DETACH = "true";

    const { hostServices, store } = makeHostServices({
      [`${STORAGE_NS}:preserve-on-detach`]: "yes",
    });

    const plugin = createPlugin({ name: "default" } as never);
    await plugin.onServerStart?.(undefined as never, hostServices);
    await plugin.onServerStop?.(hostServices);

    expect(store.get(`${STORAGE_NS}:preserve-on-detach`)).toBe("yes");
  });
});

describe("BOFF-25899: non-blocking DNS/HTTP reachability state", () => {
  it("classifies quick tunnel hostnames and DNS-not-ready errors accurately", () => {
    expect(isQuickTunnelUrl("https://bright-fox.trycloudflare.com")).toBe(true);
    expect(isQuickTunnelUrl("https://agent.example.com")).toBe(false);
    expect(isQuickTunnelUrl("not-a-url")).toBe(false);

    const enotfound = Object.assign(new Error("getaddrinfo ENOTFOUND"), {
      code: "ENOTFOUND",
    });
    expect(isDnsNotReadyError(enotfound)).toBe(true);
    expect(isDnsNotReadyError(new Error("Failed to resolve hostname"))).toBe(
      true,
    );
    expect(isDnsNotReadyError(new Error("ECONNREFUSED"))).toBe(false);
  });

  it("starts quick tunnels in propagating, stays propagating on ENOTFOUND/530, and transitions to reachable", async () => {
    let nowMs = 1_000_000;
    let phase: "dns-miss" | "edge-530" | "ok" = "dns-miss";
    const transitions: string[] = [];

    const monitor = new TunnelReachabilityMonitor({
      now: () => nowMs,
      propagationWindowMs: 600_000,
      dnsLookup: async () => {
        if (phase === "dns-miss") {
          throw Object.assign(new Error("getaddrinfo ENOTFOUND"), {
            code: "ENOTFOUND",
          });
        }
      },
      httpProbe: async () => (phase === "edge-530" ? 530 : 200),
      onStateChange: (info) => {
        transitions.push(info.state);
      },
    });

    const initial = monitor.track("https://fresh-wolf.trycloudflare.com", {
      startPolling: false,
    });
    expect(initial.state).toBe("propagating");
    expect(initial.attempts).toBe(0);

    // 1. DNS still propagating
    nowMs += 10_000;
    const afterDnsMiss = await monitor.probeOnce();
    expect(afterDnsMiss?.state).toBe("propagating");
    expect(afterDnsMiss?.attempts).toBe(1);
    expect(afterDnsMiss?.lastError).toContain("ENOTFOUND");
    expect(transitions).toEqual([]);

    // 2. DNS resolves, Cloudflare edge still returning 530
    phase = "edge-530";
    nowMs += 10_000;
    const after530 = await monitor.probeOnce();
    expect(after530?.state).toBe("propagating");
    expect(after530?.attempts).toBe(2);
    expect(after530?.lastError).toBe("HTTP 530");
    expect(transitions).toEqual([]);

    // 3. Edge routing converges -> reachable
    phase = "ok";
    nowMs += 10_000;
    const afterOk = await monitor.probeOnce();
    expect(afterOk?.state).toBe("reachable");
    expect(afterOk?.attempts).toBe(3);
    expect(afterOk?.lastError).toBeUndefined();
    expect(transitions).toEqual(["reachable"]);

    monitor.clear();
  });

  it("transitions to unreachable once propagation window expires", async () => {
    let nowMs = 1_000_000;
    const transitions: string[] = [];

    const monitor = new TunnelReachabilityMonitor({
      now: () => nowMs,
      propagationWindowMs: 60_000,
      dnsLookup: async () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND"), {
          code: "ENOTFOUND",
        });
      },
      httpProbe: async () => 200,
      onStateChange: (info) => {
        transitions.push(info.state);
      },
    });

    monitor.track("https://stuck-name.trycloudflare.com", {
      startPolling: false,
    });
    nowMs += 65_000;
    const result = await monitor.probeOnce();
    expect(result?.state).toBe("unreachable");
    expect(result?.lastError).toContain("ENOTFOUND");
    expect(transitions).toEqual(["unreachable"]);

    monitor.clear();
  });

  it("exposes propagating state immediately on adopted bootstrap quick tunnel without blocking", async () => {
    process.env.VIBECONTROLS_PROFILE = "default";
    process.env.AGENT_TUNNEL_PID_default = String(process.pid);
    process.env.AGENT_TUNNEL_URL_default =
      "https://adopted-quick.trycloudflare.com";

    const { hostServices } = makeHostServices();
    const provider = new CloudflareTunnelProvider(hostServices, {
      reachability: {
        intervalMs: 60_000,
        dnsLookup: async () => {
          throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
        },
        httpProbe: async () => 530,
      },
    });

    try {
      const info = await provider.startAgentTunnel(3005);
      expect(info.url).toBe("https://adopted-quick.trycloudflare.com");
      expect(info.metadata?.["reachability"]).toBe("propagating");

      const reachability = await provider.getTunnelReachability();
      expect(reachability?.state).toBe("propagating");
      expect(reachability?.url).toBe("https://adopted-quick.trycloudflare.com");
    } finally {
      provider.standDownSupervision();
      delete process.env.AGENT_TUNNEL_PID_default;
      delete process.env.AGENT_TUNNEL_URL_default;
    }
  });
});
