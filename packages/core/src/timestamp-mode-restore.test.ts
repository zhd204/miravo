import { afterEach, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { createEngine } from "./engine.ts";
import { createTmpFileUtils } from "./test-tmp-utils.ts";

const { tmpDir, cleanupTmpDir } = createTmpFileUtils(
  resolve(import.meta.dir, ".tmp-test-timestamp-mode"),
);
afterEach(cleanupTmpDir);

type Mode = "simulation" | "wall-clock";

/** Boot one run with the given template mode and return the config each adapter started with. */
async function boot(mode: Mode | undefined, disable = false) {
  const engine = createEngine({
    factoryName: "modes",
    persistence: { enabled: true, stateDir: tmpDir },
  });
  for (const name of ["mqtt", "opcua"]) {
    engine.registerAvailableAdapter(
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
      { host: "127.0.0.1", ...(mode ? { source_timestamp_mode: mode } : {}) },
    );
  }
  await engine.start();
  for (const adapter of engine.getAvailableAdapters()) {
    if (disable) await engine.disableAdapter(adapter.name);
    else if (!adapter.enabled) await engine.enableAdapter(adapter.name);
  }
  const modes = Object.fromEntries(
    engine.getAvailableAdapters().map((a) => [a.name, a.config?.["source_timestamp_mode"]]),
  );
  await engine.stop();
  return modes;
}

describe("timestamp mode across restarts", () => {
  test("a saved mode returns when the boot defaults have none", async () => {
    await boot("wall-clock");
    expect(await boot(undefined)).toEqual({ mqtt: "wall-clock", opcua: "wall-clock" });
  });

  test("an explicit template mode replaces the saved one and is saved in turn", async () => {
    await boot("wall-clock");
    expect(await boot("simulation")).toEqual({ mqtt: "simulation", opcua: "simulation" });
    expect(await boot(undefined)).toEqual({ mqtt: "simulation", opcua: "simulation" });
  });

  test("a disabled adapter follows the same rule", async () => {
    await boot("wall-clock");
    await boot("wall-clock", true);
    expect(await boot("simulation", true)).toEqual({ mqtt: "simulation", opcua: "simulation" });
  });
});
