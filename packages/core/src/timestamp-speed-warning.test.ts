import { afterEach, describe, expect, test } from "bun:test";
import { createEngine, type Engine } from "./engine.ts";

let engine: Engine | undefined;
afterEach(async () => {
  await engine?.stop();
  engine = undefined;
});

function rig(speed: number, mode: "simulation" | "wall-clock" = "wall-clock") {
  const created = createEngine({
    factoryName: "speed-warning",
    timeMultiplier: speed,
    tickIntervalMs: 60_000,
    persistence: { enabled: false },
  });
  engine = created;
  for (const name of ["mqtt", "opcua", "modbus"]) {
    created.registerAvailableAdapter(
      name,
      async () => ({
        endpoint: `${name}://127.0.0.1:1`,
        adapter: {
          name,
          start: async () => {},
          stop: async () => {},
          onTick: async () => {},
          getMetrics: () => ({
            connected: true,
            messagesPublished: 0,
            messagesAttempted: 0,
            messagesFiltered: 0,
            errorsCount: 0,
            lastPublishMs: 0,
          }),
        },
      }),
      { source_timestamp_mode: mode },
    );
  }
  const warnings: string[] = [];
  created.bus.on("engine:warn", (event) => {
    if (event.context === "timestamp-mode") warnings.push(event.message);
  });
  const setSpeed = (multiplier: number) => created.execute({ type: "setSpeed", multiplier });
  return { engine: created, warnings, setSpeed };
}

describe("wall-clock timestamps away from 1x", () => {
  test("start sends one warning for both adapters, with the fix", async () => {
    const r = rig(10);
    await r.engine.enableAdapter("mqtt");
    await r.engine.enableAdapter("opcua");
    expect(r.warnings).toEqual([]);
    await r.engine.start();
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("10x");
    expect(r.warnings[0]).toContain("settings.timestamp_mode: simulation");
    for (let i = 0; i < 5; i++) r.engine.scheduler.tick();
    expect(r.warnings).toHaveLength(1);
  });

  test("a speed change warns once per different value and not at 1x", async () => {
    const r = rig(1);
    await r.engine.enableAdapter("mqtt");
    await r.engine.enableAdapter("opcua");
    await r.engine.start();
    expect(r.warnings).toEqual([]);
    await r.setSpeed(20);
    await r.setSpeed(20);
    expect(r.warnings).toHaveLength(1);
    await r.setSpeed(1);
    expect(r.warnings).toHaveLength(1);
    await r.setSpeed(0.5);
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings[1]).toContain("slow");
  });

  test("enabling a wall-clock adapter while already fast warns once", async () => {
    const r = rig(10);
    await r.engine.start();
    await r.engine.enableAdapter("modbus");
    expect(r.warnings).toEqual([]);
    await r.engine.enableAdapter("opcua");
    expect(r.warnings).toHaveLength(1);
  });

  test("simulation mode never warns", async () => {
    const r = rig(10, "simulation");
    await r.engine.enableAdapter("mqtt");
    await r.engine.start();
    await r.setSpeed(50);
    await r.engine.enableAdapter("opcua");
    expect(r.warnings).toEqual([]);
  });
});
