import { afterEach, describe, expect, test } from "bun:test";
import type { AssetGraphSnapshot, MemberValue } from "@miravo/shared";
import { connect, type MqttClient } from "mqtt";
import { MQTTAdapter } from "./adapter.ts";
import { EmbeddedBroker } from "./embedded.ts";
import { stopClient, waitForClientConnect } from "./test-helpers.ts";

const ADAPTER_CLOCK = 1_800_000_000_000;
const CAPTURED = 1_700_000_000_000;

function graph(members: Record<string, MemberValue>): AssetGraphSnapshot {
  return {
    assets: new Map([
      [
        "p1",
        {
          id: "p1",
          assetType: "pump",
          modelNamespace: undefined,
          displayName: "p1",
          browsePath: ["line", "p1"],
          memberDefs: new Map(),
          methodDefs: new Map(),
          members: new Map(Object.entries(members)),
          parameters: {},
          operatingHours: 0,
          lifecycleStage: "healthy",
          activeFaults: new Set<string>(),
        },
      ],
    ]),
  };
}

const value = (n: number, observedAtMs?: number): MemberValue => ({
  value: n,
  timestamp: 5,
  quality: "good",
  observedAtMs,
});

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for MQTT messages.");
    await Bun.sleep(5);
  }
}

describe("MQTT timestamp mode", () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const task of cleanup.splice(0).reverse()) await task();
  });

  async function rig(mode?: string) {
    const broker = new EmbeddedBroker();
    await broker.start(0, "127.0.0.1");
    cleanup.push(() => broker.stop());
    const url = `mqtt://127.0.0.1:${broker.port}`;
    const adapter = new MQTTAdapter(undefined, { nowEpochMs: () => ADAPTER_CLOCK });
    cleanup.push(() => adapter.stop());
    await adapter.start({
      name: "mqtt",
      enabled: true,
      embedded: false,
      external: url,
      retain: true,
      reconnect: { initialDelayMs: 20, maxDelayMs: 50 },
      ...(mode ? { source_timestamp_mode: mode } : {}),
    });
    const seen: Array<{ topic: string; timestamp: number }> = [];
    const client: MqttClient = connect(url, { reconnectPeriod: 0 });
    cleanup.push(() => stopClient(client));
    await waitForClientConnect(client);
    client.on("message", (topic, payload) => {
      seen.push({ topic, timestamp: JSON.parse(payload.toString()).timestamp });
    });
    await client.subscribeAsync("#");
    return { adapter, seen };
  }

  test("wall-clock publishes the engine stamp, not the adapter clock", async () => {
    const { adapter, seen } = await rig("wall-clock");
    await adapter.onTick(graph({ rpm: value(1, CAPTURED) }));
    await until(() => seen.length === 1);
    expect(seen[0]?.timestamp).toBe(CAPTURED);
  });

  test("wall-clock falls back to the adapter clock for a value with no stamp", async () => {
    const { adapter, seen } = await rig("wall-clock");
    await adapter.onTick(graph({ rpm: value(1) }));
    await until(() => seen.length === 1);
    expect(seen[0]?.timestamp).toBe(ADAPTER_CLOCK);
  });

  test.each([undefined, "simulation"])("mode %p keeps simulation time", async (mode) => {
    const { adapter, seen } = await rig(mode);
    await adapter.onTick(graph({ rpm: value(1, CAPTURED) }));
    await until(() => seen.length === 1);
    expect(seen[0]?.timestamp).toBe(ADAPTER_CLOCK + 5_000);
  });

  test("an unknown mode is refused with the fix", async () => {
    await expect(rig("utc")).rejects.toThrow(/source_timestamp_mode/);
  });

  test("a retained reconnect republishes unchanged topics with their original time", async () => {
    const { adapter, seen } = await rig("wall-clock");
    await adapter.onTick(graph({ rpm: value(1, CAPTURED), run: value(2, CAPTURED + 1_000) }));
    await until(() => seen.length === 2);
    const original = adapter.getClient();
    original?.stream.destroy();
    await until(() => adapter.getClient() !== original && adapter.getMetrics().connected === true);
    await until(() => seen.length === 4);
    const republished = new Map(seen.slice(2).map((m) => [m.topic, m.timestamp]));
    expect(republished).toEqual(
      new Map([
        ["line/p1/rpm", CAPTURED],
        ["line/p1/run", CAPTURED + 1_000],
      ]),
    );
  });
});
