import { describe, expect, test } from "bun:test";
import type { AssetModel, MemberChanged, MemberValue } from "@miravo/shared";
import { AssetModelSchema } from "@miravo/shared";
import { createEngine } from "./engine.ts";
import type { MiravoEvents } from "./event-bus.ts";

const T0 = 1_700_000_000_000;

const MODEL: AssetModel = AssetModelSchema.parse({
  schema_version: "2",
  model: { name: "stamp-pump" },
  members: {
    constant: {
      kind: "variable",
      data_type: "Double",
      access: "read",
      generator: { type: "expression", expression: "5" },
    },
    setpoint: { kind: "variable", data_type: "Double", access: "readwrite", default: 10 },
    ramp: {
      kind: "variable",
      data_type: "Double",
      access: "read",
      generator: { type: "integrator", input: { member: "constant" } },
    },
    square: {
      kind: "variable",
      data_type: "Double",
      access: "read",
      generator: {
        type: "waveform",
        shape: "square",
        center: 0,
        amplitude: 1,
        period: 2,
        duty_cycle: 0.5,
      },
    },
    total: {
      kind: "variable",
      data_type: "Double",
      access: "read",
      generator: { type: "integrator", input: { member: "setpoint" } },
    },
  },
  faults: [
    {
      name: "sensor",
      trigger: { rate_per_hour: 0, condition: "constant > 99999" },
      effects: { constant: { quality: "uncertain" } },
    },
  ],
});

function rig(options: { timeMultiplier?: number; model?: AssetModel } = {}) {
  let now = T0;
  let reads = 0;
  const engine = createEngine({
    factoryName: "stamps",
    seed: 1,
    timeMultiplier: options.timeMultiplier ?? 1,
    persistence: { enabled: false },
    nowEpochMs: () => {
      reads++;
      return now;
    },
  });
  engine.runtime.registerModel(options.model ?? MODEL);
  engine.runtime.spawn("stamp-pump", 1, { assetName: "p1" });
  let last: MiravoEvents["tick:complete"] | undefined;
  engine.bus.on("tick:complete", (event) => {
    last = event;
  });
  return {
    engine,
    clockReads: () => reads,
    /** Advance UTC by `ms`, then run one tick. */
    tick(ms = 1000) {
      now += ms;
      engine.scheduler.tick();
      return now;
    },
    published(name: string): MemberValue {
      const value = last?.graph.assets.get("p1")?.members.get(name);
      if (!value) throw new Error(`No published member ${name}.`);
      return value;
    },
    delta(name: string): MemberChanged | undefined {
      return last?.delta.memberChanged.find((change) => change.memberName === name);
    },
  };
}

describe("engine UTC capture", () => {
  test("one tick stamps every new value with the same time, in the graph and the delta", () => {
    const r = rig();
    r.tick();
    const before = r.clockReads();
    const now = r.tick();
    expect(r.clockReads() - before).toBe(1);
    expect(r.published("ramp").observedAtMs).toBe(now);
    expect(r.delta("ramp")?.observedAtMs).toBe(now);
    expect(r.delta("total")?.observedAtMs).toBe(now);
  });

  test("an unchanged value keeps its first time", () => {
    const r = rig();
    const first = r.tick();
    for (let i = 0; i < 5; i++) r.tick();
    expect(r.published("constant").observedAtMs).toBe(first);
    expect(r.delta("constant")).toBeUndefined();
  });

  test("a quality-only change gets a new time", () => {
    const r = rig();
    const first = r.tick();
    r.engine.runtime.triggerFault("p1", "sensor");
    const changed = r.tick();
    expect(r.delta("constant")).toMatchObject({
      value: 5,
      quality: "uncertain",
      observedAtMs: changed,
    });
    expect(changed).toBeGreaterThan(first);
  });

  test("a sensor gap keeps the time it started and recovery gets a new one", () => {
    const base = MODEL.members["ramp"];
    const r = rig({
      model: AssetModelSchema.parse({
        ...MODEL,
        members: {
          ...MODEL.members,
          ramp: { ...base, observation_effects: [{ type: "gap", probability: 1, duration: 3 }] },
        },
      }),
    });
    const started = r.tick();
    expect(r.published("ramp")).toMatchObject({ quality: "bad", observedAtMs: started });
    r.tick();
    r.tick();
    expect(r.published("ramp")).toMatchObject({ quality: "bad", observedAtMs: started });
    const recovered = r.tick();
    expect(r.published("ramp")).toMatchObject({ quality: "good", observedAtMs: recovered });
  });

  test("a member reset and a client write get a new time", () => {
    const r = rig();
    for (let i = 0; i < 3; i++) r.tick();
    const old = r.published("setpoint").observedAtMs;
    r.engine.runtime.resetMembers("p1", ["total"]);
    expect(r.engine.runtime.setMemberValue("p1", "setpoint", 42)).toBe(true);
    const now = r.tick();
    expect(r.published("total")).toMatchObject({ value: 0, observedAtMs: now });
    expect(r.published("setpoint")).toMatchObject({ value: 42, observedAtMs: now });
    expect(old).toBe(T0 + 1000);
  });

  test("a rejected write that the tick restores is stamped as a new observation", () => {
    const r = rig();
    r.tick();
    const node = r.engine.runtime.getAssets().get("p1");
    node?.members.set("constant", { value: 99, quality: "good", timestamp: 1 });
    const now = r.tick();
    expect(r.delta("constant")).toMatchObject({ value: 5, observedAtMs: now });
  });

  test("a value that changes and returns within one tick keeps its published time", () => {
    const r = rig({ timeMultiplier: 2 });
    const first = r.tick();
    const value = r.published("square").value;
    r.tick();
    r.tick();
    expect(r.published("square")).toMatchObject({ value, observedAtMs: first });
    expect(r.delta("square")).toBeUndefined();
  });

  test("a late tick and a pause leave the next changed value at the current UTC time", () => {
    const r = rig();
    r.tick();
    const late = r.tick(7_400);
    expect(r.published("ramp").observedAtMs).toBe(late);
    r.engine.scheduler.pause();
    r.engine.scheduler.resume();
    const resumed = r.tick(600_000);
    expect(r.published("ramp").observedAtMs).toBe(resumed);
    expect(r.published("constant").observedAtMs).toBe(T0 + 1000);
  });

  test("the stamp stays out of live records, /state and asset detail", () => {
    const r = rig();
    r.tick();
    const live = r.engine.runtime.getAssets().get("p1")?.members.get("ramp");
    expect(live).not.toHaveProperty("observedAtMs");
    const exposed = JSON.stringify([
      r.engine.getState(),
      r.engine.getAssetDetail("p1"),
      r.engine.getAssetDetails(),
    ]);
    expect(exposed).not.toContain("observedAtMs");
  });
});
