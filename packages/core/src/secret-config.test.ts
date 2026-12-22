import { afterEach, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { PersistedState } from "@miravo/shared";
import { createEngine } from "./engine.ts";
import { createTmpFileUtils } from "./test-tmp-utils.ts";

const { tmpDir, writeTmpFile, cleanupTmpDir } = createTmpFileUtils(
  resolve(import.meta.dir, ".tmp-test-secret-config"),
);

afterEach(cleanupTmpDir);

const PASSWORD = "pw-from-env";

function stubAdapter(name: string) {
  return {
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
  };
}

function createTestEngine(
  factoryName: string,
  name: string,
  defaults: Record<string, unknown>,
  configs: Array<Record<string, unknown>> = [],
) {
  const engine = createEngine({
    factoryName,
    persistence: { enabled: true, stateDir: tmpDir },
  });
  engine.registerAvailableAdapter(
    name,
    async (config) => {
      configs.push(config);
      return { endpoint: "mqtt://broker:1883?token=ENDPOINT-SECRET", adapter: stubAdapter(name) };
    },
    defaults,
  );
  return { engine, configs };
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (await Bun.file(path).exists()) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

async function saveAndExpose(
  factoryName: string,
  name: string,
  config: Record<string, unknown>,
  defaults: Record<string, unknown> = {},
) {
  const { engine } = createTestEngine(factoryName, name, defaults);
  expect((await engine.enableAdapter(name, config)).success).toBe(true);
  await engine.start();
  const path = `${tmpDir}/${factoryName}.json`;
  await waitForFile(path);
  const saved = await Bun.file(path).text();
  const exposed = engine.getAvailableAdapters().find((a) => a.name === name);
  await engine.stop();
  return {
    saved,
    state: JSON.parse(saved) as PersistedState,
    exposed,
    exposedText: JSON.stringify(exposed),
  };
}

function stateFile(factoryName: string, adapters: unknown[]): Promise<string> {
  return writeTmpFile(
    `${factoryName}.json`,
    JSON.stringify({
      version: 4,
      savedAt: new Date().toISOString(),
      factoryName,
      models: [],
      assets: [],
      templates: [],
      adapters,
    }),
  );
}

async function restore(
  factoryName: string,
  name: string,
  defaults: Record<string, unknown>,
  adapters: unknown[],
) {
  await stateFile(factoryName, adapters);
  const { engine, configs } = createTestEngine(factoryName, name, defaults);
  const warnings: string[] = [];
  engine.bus.on("engine:warn", (evt) => warnings.push(evt.message));
  await engine.start();
  const enabled = engine.getAvailableAdapters().find((a) => a.name === name)?.enabled;
  await engine.stop();
  return { configs, warnings, enabled };
}

describe("what reaches disk and /state", () => {
  test("Sparkplug persists identity while redacting broker credentials and restores fail-closed", async () => {
    const { saved, state, exposed } = await saveAndExpose("sc-sparkplug", "sparkplug", {
      embedded: false,
      groupId: "plant",
      edgeNodeId: "edge",
      primaryHostId: "host",
      external: "mqtt://operator:SPARKPLUG-URL-SECRET@broker:1883/path?token=SPARKPLUG-TOKEN",
      username: "SPARKPLUG-USER",
      password: "SPARKPLUG-PASSWORD",
    });
    for (const secret of [
      "SPARKPLUG-URL-SECRET",
      "SPARKPLUG-TOKEN",
      "SPARKPLUG-USER",
      "SPARKPLUG-PASSWORD",
    ]) {
      expect(saved).not.toContain(secret);
      expect(JSON.stringify(exposed)).not.toContain(secret);
    }
    expect(exposed?.config["groupId"]).toBe("plant");
    expect(exposed?.config["edgeNodeId"]).toBe("edge");
    expect(exposed?.config["primaryHostId"]).toBe("host");
    const result = await restore(
      "sc-sparkplug-restore",
      "sparkplug",
      { external: "mqtt://broker:1883/path" },
      [...state.adapters],
    );
    expect(result.enabled).toBe(false);
    expect(result.configs).toHaveLength(0);
    expect(
      result.warnings.some(
        (warning) => warning.includes("username") && warning.includes("password"),
      ),
    ).toBe(true);
  });

  test("mqtt keeps only allow-listed keys and never writes password, username or URL credentials", async () => {
    const { saved, state, exposed } = await saveAndExpose("sc-mqtt-allow", "mqtt", {
      embedded: false,
      external: "mqtt://plant:URL-SECRET@broker:1883/base?token=Q-SECRET#access_token=F-SECRET",
      username: "plant-user",
      password: PASSWORD,
      retain: false,
      metadata: "full",
      reconnect: { maxAttempts: 3, initialDelayMs: 500, maxDelayMs: 4000, apiKey: "NESTED-SECRET" },
      rbe: { enabled: true, deadband: 0.5 },
      unknownKey: "UNKNOWN-SECRET",
    });
    for (const secret of [
      PASSWORD,
      "plant-user",
      "URL-SECRET",
      "Q-SECRET",
      "F-SECRET",
      "NESTED-SECRET",
      "UNKNOWN-SECRET",
    ]) {
      expect(saved).not.toContain(secret);
    }
    const adapter = state.adapters[0];
    expect(adapter?.config).toEqual({
      name: "mqtt",
      enabled: true,
      embedded: false,
      external: "mqtt://broker:1883/base",
      retain: false,
      metadata: "full",
      reconnect: { maxAttempts: 3, initialDelayMs: 500, maxDelayMs: 4000 },
      rbe: { enabled: true, deadband: 0.5 },
    });
    expect(adapter?.secretPaths?.map((p) => p.join(".")).toSorted()).toEqual([
      "external",
      "external.credentials",
      "password",
      "username",
    ]);
    expect(exposed?.config).toEqual({ ...adapter?.config, credentialsConfigured: true });
    expect(exposed?.endpoint).toBe("mqtt://broker:1883");
  });

  test("opcua and modbus keep their documented keys only", async () => {
    const opcua = await saveAndExpose("sc-opcua", "opcua", {
      port: 4840,
      host: "0.0.0.0",
      security: "none",
      buildInfo: { productName: "Miravo", secret: "BI-SECRET" },
      write_budget: 1024,
      source_timestamp_mode: "wall-clock",
      factoryName: "plant",
      adminToken: "OPCUA-SECRET",
    });
    expect(opcua.saved).not.toContain("SECRET");
    expect(opcua.state.adapters[0]?.config).toEqual({
      name: "opcua",
      enabled: true,
      port: 4840,
      host: "0.0.0.0",
      security: "none",
      buildInfo: { productName: "Miravo" },
      write_budget: 1024,
      source_timestamp_mode: "wall-clock",
      factoryName: "plant",
    });
    expect(opcua.state.adapters[0]?.secretPaths).toBeUndefined();

    const modbus = await saveAndExpose("sc-modbus", "modbus", {
      port: 1502,
      host: "127.0.0.1",
      unitPassword: "MODBUS-SECRET",
    });
    expect(modbus.saved).not.toContain("MODBUS-SECRET");
    expect(modbus.state.adapters[0]?.config).toEqual({
      name: "modbus",
      enabled: true,
      port: 1502,
      host: "127.0.0.1",
    });
  });

  test("an unknown adapter persists and exposes no config", async () => {
    const { saved, state, exposed } = await saveAndExpose("sc-unknown", "custom", {
      port: 9000,
      note: "CUSTOM-SECRET",
    });
    expect(saved).not.toContain("CUSTOM-SECRET");
    expect(state.adapters[0]).toEqual({ name: "custom", enabled: true, config: {} });
    expect(exposed?.config).toEqual({});
  });

  test("regression: secret-bearing keys with innocuous names (credentials object, upstream.pass) are dropped", async () => {
    const { saved, exposedText } = await saveAndExpose("sc-objects", "mqtt", {
      port: 1883,
      credentials: { endpoint: "mqtt://other:1883", password: "CRED-SECRET" },
      upstream: { endpoint: "mqtt://other:1883", pass: "PASS-SECRET", pin: "PIN-SECRET" },
    });
    for (const secret of ["CRED-SECRET", "PASS-SECRET", "PIN-SECRET", "other:1883"]) {
      expect(saved).not.toContain(secret);
      expect(exposedText).not.toContain(secret);
    }
  });

  test("regression: bare auth query and fragment params on the external URL are dropped", async () => {
    const { saved, state, exposedText } = await saveAndExpose("sc-auth-query", "mqtt", {
      embedded: false,
      external: "wss://broker/mqtt?auth=Q-AUTH&qos=1#auth=F-AUTH",
    });
    expect(saved).not.toContain("AUTH");
    expect(exposedText).not.toContain("AUTH");
    expect(state.adapters[0]?.config["external"]).toBe("wss://broker/mqtt");
  });

  test("regression: tuple headers are dropped", async () => {
    const { saved, exposedText } = await saveAndExpose("sc-tuple-headers", "mqtt", {
      port: 1883,
      headers: [["Authorization", "Bearer TUPLE-SECRET"]],
      wsOptions: { headers: [["Cookie", "sid=TUPLE-SECRET"]] },
    });
    expect(saved).not.toContain("TUPLE-SECRET");
    expect(exposedText).not.toContain("TUPLE-SECRET");
  });

  test("an unparsable external is dropped and recorded", async () => {
    const { saved, state } = await saveAndExpose("sc-bad-external", "mqtt", {
      embedded: false,
      external: "UNPARSABLE-SECRET@bro ker",
    });
    expect(saved).not.toContain("UNPARSABLE-SECRET");
    expect(state.adapters[0]?.config["external"]).toBeUndefined();
    expect(state.adapters[0]?.secretPaths).toEqual([["external"]]);
  });

  test("regression: a hostless opaque external is dropped and recorded", async () => {
    const { saved, state, exposedText } = await saveAndExpose("sc-opaque-external", "mqtt", {
      embedded: false,
      external: "mqtt:user:OPAQUE-SECRET@broker",
    });
    expect(saved).not.toContain("OPAQUE-SECRET");
    expect(exposedText).not.toContain("OPAQUE-SECRET");
    expect(state.adapters[0]?.config["external"]).toBeUndefined();
    expect(state.adapters[0]?.secretPaths).toEqual([["external"]]);
  });
});

describe("restore", () => {
  const brokerA = "mqtt://plant:pw-a@broker-a:1883/base";
  const saved = {
    name: "mqtt",
    enabled: true,
    config: { embedded: false, external: "mqtt://broker-a:1883/base", port: 1883 },
    secretPaths: [["external"], ["username"], ["password"]],
  };

  test("restores the full boot URL and credentials when the broker matches", async () => {
    const defaults = { external: brokerA, username: "plant", password: PASSWORD };
    const { configs } = await restore("sc-restore-match", "mqtt", defaults, [saved]);
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({
      external: brokerA,
      username: "plant",
      password: PASSWORD,
      embedded: false,
      port: 1883,
    });
  });

  test("refuses when the boot broker differs in host or path", async () => {
    for (const external of [
      "mqtt://plant:pw@broker-b:1883/base",
      "mqtt://plant:pw@broker-a:1883",
    ]) {
      const { configs, warnings, enabled } = await restore(
        "sc-restore-mismatch",
        "mqtt",
        { external, username: "plant", password: PASSWORD },
        [saved],
      );
      expect(configs).toHaveLength(0);
      expect(enabled).toBe(false);
      expect(warnings.some((w) => w.includes('"mqtt" needs external'))).toBe(true);
    }
  });

  test("refuses when boot defaults lack the external URL, username or password", async () => {
    const { configs, warnings } = await restore("sc-restore-missing", "mqtt", {}, [saved]);
    expect(configs).toHaveLength(0);
    expect(warnings.some((w) => w.includes("needs username, password, external, which"))).toBe(
      true,
    );
  });

  test("regression: a credential-free saved external is refused without a boot broker", async () => {
    const { configs, warnings, enabled } = await restore("sc-restore-clean", "mqtt", {}, [
      { name: "mqtt", enabled: true, config: { embedded: false, external: "mqtt://b:1883" } },
    ]);
    expect(configs).toHaveLength(0);
    expect(enabled).toBe(false);
    expect(warnings.some((w) => w.includes('"mqtt" needs external'))).toBe(true);
  });

  test("regression: a dropped saved external is refused even when a boot broker is set", async () => {
    const opaque = {
      name: "mqtt",
      enabled: true,
      config: { embedded: false, port: 1883 },
      secretPaths: [["external"]],
    };
    const { configs, warnings, enabled } = await restore(
      "sc-restore-dropped-external",
      "mqtt",
      { external: "mqtt://new:NEW@broker-b:1883/path" },
      [opaque],
    );
    expect(configs).toHaveLength(0);
    expect(enabled).toBe(false);
    expect(warnings.some((w) => w.includes('"mqtt" needs external'))).toBe(true);
  });

  test("regression: a credential-free saved external is refused when the boot broker differs", async () => {
    const clean = {
      name: "mqtt",
      enabled: true,
      config: { embedded: false, external: "mqtt://b:1883" },
    };
    const other = await restore(
      "sc-restore-clean-mismatch",
      "mqtt",
      { external: "mqtt://c:1883" },
      [clean],
    );
    expect(other.configs).toHaveLength(0);
    expect(other.warnings.some((w) => w.includes('"mqtt" needs external'))).toBe(true);
    const same = await restore(
      "sc-restore-clean-match",
      "mqtt",
      { external: "mqtt://u:pw@b:1883" },
      [clean],
    );
    expect(same.configs[0]?.["external"]).toBe("mqtt://u:pw@b:1883");
  });

  test("regression: a credentialed saved external is refused when the boot URL has no credentials", async () => {
    const credentialed = {
      name: "mqtt",
      enabled: true,
      config: { embedded: false, external: "mqtt://broker:1883/base" },
      secretPaths: [["external"], ["external", "credentials"]],
    };
    const anon = await restore(
      "sc-restore-cred-anon",
      "mqtt",
      { external: "mqtt://broker:1883/base" },
      [credentialed],
    );
    expect(anon.configs).toHaveLength(0);
    expect(anon.enabled).toBe(false);
    expect(anon.warnings.some((w) => w.includes('"mqtt" needs external credentials'))).toBe(true);
    const supplied = await restore(
      "sc-restore-cred-supplied",
      "mqtt",
      { external: "mqtt://u:pw@broker:1883/base" },
      [credentialed],
    );
    expect(supplied.configs[0]?.["external"]).toBe("mqtt://u:pw@broker:1883/base");
  });

  test("ignores non-allow-listed keys in a hand-edited state file", async () => {
    const { configs } = await restore(
      "sc-restore-injected",
      "mqtt",
      { password: PASSWORD, username: "plant" },
      [
        {
          name: "mqtt",
          enabled: true,
          config: {
            port: 1883,
            password: "INJECTED",
            username: "injected-user",
            upstream: { pass: "INJECTED" },
          },
        },
      ],
    );
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({ port: 1883, password: PASSWORD, username: "plant" });
    expect(JSON.stringify(configs[0])).not.toContain("INJECTED");
    expect(configs[0]).not.toHaveProperty("upstream");
  });

  test("an unknown adapter restores from its defaults only", async () => {
    const { configs } = await restore("sc-restore-unknown", "custom", { port: 9000 }, [
      { name: "custom", enabled: true, config: { port: 1, token: "INJECTED" } },
    ]);
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({ port: 9000 });
    expect(JSON.stringify(configs[0])).not.toContain("INJECTED");
  });

  test("regression: a state file with duplicate adapter names is rejected before restore", async () => {
    const { configs, warnings } = await restore("sc-restore-duplicates", "mqtt", { port: 1 }, [
      { name: "mqtt", enabled: true, config: { port: 1883 } },
      { name: "mqtt", enabled: true, config: { port: 1884 } },
    ]);
    expect(configs).toHaveLength(0);
    expect(warnings.some((w) => w.includes("failed schema validation"))).toBe(true);
    expect(await Bun.file(`${tmpDir}/sc-restore-duplicates.json.corrupt`).exists()).toBe(true);
  });
});

test.each([
  {
    name: "sparkplug",
    defaults: {
      embedded: false,
      external: "mqtt://broker:1883",
      username: "plant",
      password: PASSWORD,
      groupId: "G",
      edgeNodeId: "N",
      primaryHostId: "old-host",
    },
    patch: { embedded: true, primaryHostId: null },
    cleared: ["external", "username", "password", "primaryHostId"],
  },
  {
    name: "mqtt",
    defaults: {
      embedded: true,
      reconnect: { maxAttempts: 5, initialDelayMs: 1000, maxDelayMs: 30000 },
    },
    patch: { reconnect: null },
    cleared: ["reconnect"],
  },
])(
  "$name connection clears persist without credentials and override boot defaults",
  async ({ name, defaults, patch, cleared }) => {
    const factoryName = `sc-cleared-${name}`;
    const { engine } = createTestEngine(factoryName, name, defaults);
    await engine.enableAdapter(name);
    await engine.start();
    expect((await engine.enableAdapter(name, patch, true)).success).toBe(true);
    await engine.stop();
    const saved = JSON.parse(
      await Bun.file(`${tmpDir}/${factoryName}.json`).text(),
    ) as PersistedState;
    expect(saved.adapters[0]?.config).toMatchObject(
      Object.fromEntries(cleared.map((key) => [key, null])),
    );
    expect(JSON.stringify(saved)).not.toContain(PASSWORD);
    const result = await restore(`sc-cleared-${name}-restore`, name, defaults, [...saved.adapters]);
    expect(result.enabled).toBe(true);
    expect(result.configs[0]).toMatchObject(
      Object.fromEntries(cleared.map((key) => [key, undefined])),
    );
  },
);
