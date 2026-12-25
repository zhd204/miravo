import { afterEach, describe, expect, test } from "bun:test";
import { MEMBERS, timestampFixture } from "./timestamp-fixture.ts";

type Fixture = Awaited<ReturnType<typeof timestampFixture>>;

let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

/** Wait until both wires carry the engine's stamp for every member. */
async function settle(f: Fixture): Promise<void> {
  const expected = Object.fromEntries(MEMBERS.map((m) => [m, f.published(m).observedAtMs]));
  await f.until("MQTT", () => Bun.deepEquals(f.readMqtt(), expected));
  await f.until("OPC UA", async () => Bun.deepEquals(await f.readOpcua(), expected));
}

describe("wall-clock mode on MQTT and OPC UA", () => {
  test("the same value has the identical time on both, through sensor gaps", async () => {
    fixture = await timestampFixture("wall-clock");
    const f = fixture;
    await f.enableMqtt();
    await f.enableOpcua();
    let held = 0;
    for (let i = 0; i < 45; i++) {
      f.tick(i % 10 === 9 ? 7_300 : 1_000);
      await settle(f);
      expect(await f.readOpcua()).toEqual(f.readMqtt());
      if (f.published("gappy").quality === "bad" && f.published("gappy").observedAtMs !== f.now())
        held++;
    }
    expect(held).toBeGreaterThan(5);
    expect(f.readMqtt().ramp).toBe(f.now());
    expect(f.readMqtt().constant).toBe(1_700_000_001_000);
  }, 30_000);

  test("OPC UA enabled mid-run matches MQTT, unchanged values included", async () => {
    fixture = await timestampFixture("wall-clock");
    const f = fixture;
    await f.enableMqtt();
    for (let i = 0; i < 10; i++) f.tick();
    await f.enableOpcua();
    f.tick();
    await settle(f);
    const opcua = await f.readOpcua();
    expect(opcua).toEqual(f.readMqtt());
    expect(opcua.constant).toBe(1_700_000_001_000);
  });

  test("a value that changes and returns within one tick keeps its time on both", async () => {
    fixture = await timestampFixture("wall-clock", 4);
    const f = fixture;
    await f.enableMqtt();
    await f.enableOpcua();
    f.tick();
    await settle(f);
    const first = f.now();
    for (let i = 0; i < 5; i++) {
      f.tick();
      await settle(f);
      expect((await f.readOpcua()).blink).toBe(first);
      expect(f.readMqtt().blink).toBe(first);
      expect(f.readMqtt().ramp).toBe(f.now());
    }
  });

  test("held MQTT publication resumes with capture times, not publish times", async () => {
    fixture = await timestampFixture("wall-clock");
    const f = fixture;
    await f.enableMqtt();
    f.tick();
    await f.until("first publish", () => f.readMqtt().ramp === f.now());
    const release = f.mqttAdapter().pausePublication();
    f.tick(60_000);
    release();
    f.tick(60_000);
    await f.until("resumed publish", () => f.readMqtt().ramp === f.now());
    expect(f.readMqtt().constant).toBe(1_700_000_001_000);
  });
});

// The fixture's first tick sets the anchor: 1 s after its clock's origin, when simulation time is 0.
const ANCHOR = 1_700_000_001_000;

describe("simulation mode on MQTT and OPC UA", () => {
  /** Tick once and return the ramp time both adapters must publish. */
  async function tickAndRead(f: Fixture): Promise<number> {
    f.tick();
    const expected = ANCHOR + f.engine.scheduler.getSimulationTime() * 1000;
    await f.until("MQTT", () => f.readMqtt().ramp === expected);
    await f.until("OPC UA", async () => (await f.readOpcua()).ramp === expected);
    return expected;
  }

  test("an adapter enabled after a long 1x run does not jump into the future", async () => {
    fixture = await timestampFixture("simulation");
    const f = fixture;
    await f.enableMqtt();
    for (let i = 0; i < 600; i++) f.tick();
    await f.enableOpcua();
    const published = await tickAndRead(f);
    expect(published - f.now()).toBe(1_000);
  });

  test("disabling and enabling an adapter continues the same timeline", async () => {
    fixture = await timestampFixture("simulation");
    const f = fixture;
    await f.enableMqtt();
    await f.enableOpcua();
    const before = await tickAndRead(f);
    for (const name of ["mqtt", "opcua"]) {
      expect((await f.engine.disableAdapter(name)).success).toBe(true);
    }
    for (let i = 0; i < 99; i++) f.tick();
    await f.enableMqtt();
    await f.enableOpcua();
    expect(await tickAndRead(f)).toBe(before + 100_000);
  });

  test("a template with no mode uses simulation time on both", async () => {
    fixture = await timestampFixture();
    const f = fixture;
    await f.enableMqtt();
    await f.enableOpcua();
    for (let i = 0; i < 5; i++) await tickAndRead(f);
  });
});
