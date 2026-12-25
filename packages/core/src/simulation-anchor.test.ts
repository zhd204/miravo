import { afterEach, describe, expect, test } from "bun:test";
import { createEngine, type Engine } from "./engine.ts";

const T0 = 1_700_000_000_000;
let engine: Engine | undefined;
afterEach(async () => {
  await engine?.stop();
  engine = undefined;
});

function rig() {
  let now = T0;
  const created = createEngine({
    factoryName: "anchor",
    tickIntervalMs: 60_000,
    persistence: { enabled: false },
    nowEpochMs: () => now,
  });
  engine = created;
  const anchors: Array<number | undefined> = [];
  created.bus.on("tick:complete", (event) => {
    anchors.push(event.simulationEpochMs);
  });
  return {
    engine: created,
    anchors,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("simulation time anchor", () => {
  test("is the engine start, not the first tick", async () => {
    const r = rig();
    await r.engine.start();
    r.advance(60_000);
    r.engine.scheduler.tick();
    expect(r.anchors).toEqual([T0]);
  });

  test("does not move through ticks, pause, resume and speed changes", async () => {
    const r = rig();
    await r.engine.start();
    const steps = [
      { type: "pause" },
      { type: "resume" },
      { type: "setSpeed", multiplier: 5 },
    ] as const;
    for (const step of steps) {
      await r.engine.execute(step);
      r.advance(60_000);
      r.engine.scheduler.tick();
    }
    expect(r.anchors).toEqual([T0, T0, T0]);
  });

  test("is set at the first manual tick when the scheduler was never started", () => {
    const r = rig();
    r.engine.scheduler.tick();
    r.advance(1_000);
    r.engine.scheduler.tick();
    expect(r.anchors).toEqual([T0, T0]);
  });
});
