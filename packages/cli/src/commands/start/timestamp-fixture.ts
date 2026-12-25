import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngine, type MiravoEvents } from "@miravo/core";
import { MQTTAdapter } from "@miravo/mqtt";
import { OPCUAAdapter } from "@miravo/opcua";
import { AssetModelSchema } from "@miravo/shared";
import { connect, type MqttClient } from "mqtt";
import { OPCUACertificateManager } from "node-opcua-certificate-manager";
import { AttributeIds, type ClientSession, OPCUAClient } from "node-opcua-client";

export const MEMBERS = ["constant", "ramp", "gappy", "blink"] as const;
type Member = (typeof MEMBERS)[number];

const PATH = "plant/p1";
const variable = { kind: "variable", data_type: "Double", access: "read" } as const;
const ramp = { type: "integrator", input: { member: "constant" } } as const;

const MODEL = AssetModelSchema.parse({
  schema_version: "2",
  model: { name: "stamp-pump" },
  members: {
    constant: { ...variable, generator: { type: "expression", expression: "5" } },
    ramp: { ...variable, generator: ramp },
    /** Flips every simulated second, so it returns to its value over an even number of substeps. */
    blink: {
      ...variable,
      generator: {
        type: "waveform",
        shape: "square",
        center: 0,
        amplitude: 1,
        period: 2,
        duty_cycle: 0.5,
      },
    },
    gappy: {
      ...variable,
      generator: ramp,
      observation_effects: [{ type: "gap", probability: 0.2, duration: 4 }],
    },
  },
});

/** One engine with an injected UTC clock, serving real MQTT and OPC UA adapters read by real clients. */
export async function timestampFixture(mode?: "simulation" | "wall-clock", speed = 1) {
  const directory = await mkdtemp(join(tmpdir(), "miravo-timestamps-"));
  const cleanup: Array<() => Promise<unknown>> = [
    () => rm(directory, { recursive: true, force: true }),
  ];
  let now = 1_700_000_000_000;
  const clock = { nowEpochMs: () => now };
  const engine = createEngine({
    factoryName: "stamps",
    seed: 7,
    timeMultiplier: speed,
    persistence: { enabled: false },
    ...clock,
  });
  cleanup.push(() => engine.stop());
  engine.runtime.registerModel(MODEL);
  engine.runtime.spawn("stamp-pump", 1, { assetName: "p1", unsBasePath: "plant" });
  let last: MiravoEvents["tick:complete"] | undefined;
  engine.bus.on("tick:complete", (event) => {
    last = event;
  });

  const received = new Map<string, number>();
  let mqtt: MQTTAdapter | undefined;
  let session: ClientSession | undefined;
  let client: MqttClient | undefined;

  const common = { enabled: true, host: "127.0.0.1", port: 0, factoryName: "stamps" };
  const configured = { ...common, ...(mode ? { source_timestamp_mode: mode } : {}) };
  engine.registerAvailableAdapter(
    "mqtt",
    async (config) => {
      mqtt = new MQTTAdapter(engine.bus, clock);
      await mqtt.start(config);
      return { adapter: mqtt, endpoint: `mqtt://127.0.0.1:${mqtt.port}`, boundPort: mqtt.port };
    },
    { ...configured, name: "mqtt", embedded: true },
  );
  let opcuaPort: number | undefined;
  engine.registerAvailableAdapter(
    "opcua",
    async (config) => {
      const adapter = new OPCUAAdapter(engine.bus, engine, clock);
      await adapter.start(config);
      opcuaPort = adapter.port;
      return {
        adapter,
        endpoint: `opc.tcp://127.0.0.1:${adapter.port}`,
        boundPort: adapter.port,
      };
    },
    { ...configured, name: "opcua" },
  );

  async function enable(name: string): Promise<void> {
    const result = await engine.enableAdapter(name);
    if (!result.success) throw new Error(`${result.message} ${result.error ?? ""}`);
  }

  async function enableMqtt(): Promise<void> {
    await enable("mqtt");
    client?.end(true);
    received.clear();
    const next = connect(`mqtt://127.0.0.1:${mqtt?.port}`, { reconnectPeriod: 0 });
    client = next;
    cleanup.push(async () => next.end(true));
    next.on("message", (topic, payload) => {
      received.set(topic, JSON.parse(payload.toString()).timestamp);
    });
    await next.subscribeAsync(`${PATH}/#`);
  }

  async function enableOpcua(): Promise<void> {
    await enable("opcua");
    const manager = new OPCUACertificateManager({
      rootFolder: join(directory, crypto.randomUUID()),
      automaticallyAcceptUnknownCertificate: true,
      disableFileWatchers: true,
    });
    await manager.initialize();
    const opcua = OPCUAClient.create({
      clientCertificateManager: manager,
      endpointMustExist: false,
      connectionStrategy: { maxRetry: 0 },
    });
    await opcua.connect(`opc.tcp://127.0.0.1:${opcuaPort}`);
    const opened = await opcua.createSession();
    session = opened;
    cleanup.push(async () => {
      await opened.close().catch(() => {});
      await opcua.disconnect().catch(() => {});
      await manager.dispose();
    });
  }

  async function until(label: string, predicate: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!(await predicate())) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
      await Bun.sleep(2);
    }
  }

  async function readOpcua(): Promise<Record<Member, number | undefined>> {
    if (!session) throw new Error("Enable OPC UA first.");
    const values = await session.read(
      MEMBERS.map((name) => ({
        nodeId: `ns=1;s=${PATH}/${name}`,
        attributeId: AttributeIds.Value,
      })),
    );
    return Object.fromEntries(
      MEMBERS.map((name, i) => [name, values[i]?.sourceTimestamp?.getTime()]),
    ) as Record<Member, number | undefined>;
  }

  return {
    engine,
    enableMqtt,
    enableOpcua,
    readOpcua,
    until,
    mqttAdapter: () => {
      if (!mqtt) throw new Error("Enable MQTT first.");
      return mqtt;
    },
    now: () => now,
    readMqtt: () =>
      Object.fromEntries(MEMBERS.map((name) => [name, received.get(`${PATH}/${name}`)])) as Record<
        Member,
        number | undefined
      >,
    /** Advance UTC, run one tick and return the published member. */
    tick(ms = 1000): void {
      now += ms;
      engine.scheduler.tick();
    },
    published(name: Member) {
      const value = last?.graph.assets.get("p1")?.members.get(name);
      if (!value) throw new Error(`No published member ${name}.`);
      return value;
    },
    async close(): Promise<void> {
      for (const task of cleanup.reverse()) await task();
    },
  };
}
