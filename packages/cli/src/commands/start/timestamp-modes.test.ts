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
