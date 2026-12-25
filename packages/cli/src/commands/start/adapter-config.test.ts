import { describe, expect, test } from "bun:test";
import { MiravoTemplateSchema } from "@miravo/shared";
import { buildMQTTDefaultConfig, buildOPCUADefaultConfig } from "./adapter-config.ts";

function modes(input: { shared?: string; alias?: string }) {
  const template = MiravoTemplateSchema.parse({
    kind: "MiravoTemplate",
    version: "1",
    name: "Modes",
    areas: [{ name: "a", lines: [{ name: "l", assets: [{ model: "pump" }] }] }],
    settings: input.shared ? { timestamp_mode: input.shared } : {},
    protocols: { opcua: input.alias ? { source_timestamp_mode: input.alias } : {} },
  });
  return [
    buildMQTTDefaultConfig(template, undefined, {}, "modes"),
    buildOPCUADefaultConfig(template, undefined, undefined, "modes"),
  ];
}

describe("timestamp mode in adapter boot config", () => {
  test.each([
    { shared: "wall-clock" },
    { alias: "wall-clock" },
    { shared: "wall-clock", alias: "wall-clock" },
  ])("%o reaches MQTT and OPC UA", (input) => {
    for (const config of modes(input)) expect(config["source_timestamp_mode"]).toBe("wall-clock");
  });

  test("an explicit simulation mode is passed on", () => {
    for (const config of modes({ shared: "simulation" }))
      expect(config["source_timestamp_mode"]).toBe("simulation");
  });

  test("a template with no mode adds no key", () => {
    for (const config of modes({})) expect(config).not.toHaveProperty("source_timestamp_mode");
  });
});
