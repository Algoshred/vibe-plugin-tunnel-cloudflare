import { describe, expect, it } from "bun:test";
import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

import { CloudflareTunnelProvider } from "../src/index";

const STORAGE_NS = "tunnel-cloudflare";

function makeProvider(initial: Record<string, string> = {}) {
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
  return { provider: new CloudflareTunnelProvider(hostServices), store };
}

describe("BOFF-17642: Cloudflare tunnel deletion cleans local session data", () => {
  it("deletes sessions:<tunnelId> on tunnel delete and is idempotent on repeated delete", async () => {
    const { provider, store } = makeProvider();

    const session = await provider.issueSession({
      protocol: "http",
      localPort: 4321,
      localHost: "127.0.0.1",
      ttlSeconds: 3600,
      metadata: { label: "synthetic-dev" },
    });

    expect(await provider.list()).toHaveLength(1);
    expect(await provider.listSessions(session.tunnelId)).toHaveLength(1);
    expect(store.has(`${STORAGE_NS}:sessions:${session.tunnelId}`)).toBe(true);

    await provider.delete(session.tunnelId);

    expect(await provider.list()).toHaveLength(0);
    expect(await provider.listSessions(session.tunnelId)).toEqual([]);
    expect(store.has(`${STORAGE_NS}:sessions:${session.tunnelId}`)).toBe(false);

    // Repeated delete must be idempotent and not throw.
    await expect(provider.delete(session.tunnelId)).resolves.toBeUndefined();
  });

  it("cleans pre-existing orphan session entries on delete and listSessions", async () => {
    const orphanKey = `${STORAGE_NS}:sessions:orphan-tunnel-1`;
    const { provider, store } = makeProvider({
      [orphanKey]: JSON.stringify([
        {
          sessionId: "orphan-sess",
          tunnelId: "orphan-tunnel-1",
          provider: "cloudflare",
          credentials: { localUrl: "http://127.0.0.1:9999" },
        },
      ]),
    });

    // listSessions on a deleted/non-existent tunnel prunes its orphan entry and returns [].
    expect(await provider.listSessions("orphan-tunnel-1")).toEqual([]);
    expect(store.has(orphanKey)).toBe(false);

    // Re-seed another orphan and verify deleting an unrelated tunnel also prunes orphans.
    const orphanKey2 = `${STORAGE_NS}:sessions:orphan-tunnel-2`;
    store.set(
      orphanKey2,
      JSON.stringify([{ sessionId: "s2", tunnelId: "orphan-tunnel-2" }]),
    );

    const session = await provider.issueSession({
      protocol: "http",
      localPort: 5000,
    });
    await provider.delete(session.tunnelId);
    expect(store.has(orphanKey2)).toBe(false);
  });
});
