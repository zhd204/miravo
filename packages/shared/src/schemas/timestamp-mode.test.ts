import { describe, expect, test } from "bun:test";
import { MiravoTemplateSchema } from "../index.ts";

type Mode = "simulation" | "wall-clock";

function parse(shared: Mode | undefined, alias: Mode | undefined) {
  return MiravoTemplateSchema.safeParse({
    kind: "MiravoTemplate",
    version: "1",
    name: "Modes",
    areas: [{ name: "a", lines: [{ name: "l", assets: [{ model: "pump" }] }] }],
    settings: shared ? { timestamp_mode: shared } : {},
    protocols: { opcua: alias ? { source_timestamp_mode: alias } : {} },
  });
}

describe("template timestamp mode", () => {
  test.each([
    ["shared key only", "wall-clock", undefined],
    ["OPC UA alias only", undefined, "wall-clock"],
    ["both keys equal", "wall-clock", "wall-clock"],
    ["neither key", undefined, undefined],
  ] as const)("accepts %s", (_name, shared, alias) => {
    const parsed = parse(shared, alias);
    expect(parsed.success).toBe(true);
    // No default: "not set" must stay distinguishable from "simulation".
    expect(parsed.data?.settings?.timestamp_mode).toBe(shared);
  });

  test("rejects different values and names both keys and the fix", () => {
    const parsed = parse("wall-clock", "simulation");
    expect(parsed.success).toBe(false);
    const message = parsed.error?.issues[0]?.message ?? "";
    expect(message).toContain("settings.timestamp_mode");
    expect(message).toContain("protocols.opcua.source_timestamp_mode");
    expect(message).toContain("Fix:");
  });

  test("rejects a timestamp key under protocols.mqtt", () => {
    const parsed = MiravoTemplateSchema.safeParse({
      kind: "MiravoTemplate",
      version: "1",
      name: "Modes",
      areas: [{ name: "a", lines: [{ name: "l", assets: [{ model: "pump" }] }] }],
      protocols: { mqtt: { source_timestamp_mode: "wall-clock" } },
    });
    expect(parsed.success).toBe(false);
  });
});
