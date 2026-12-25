import type { MiravoTemplate, ProtocolConfig } from "@miravo/shared";
import {
  ConfigValidationError,
  DEFAULT_MODBUS_PORT,
  DEFAULT_MQTT_PORT,
  DEFAULT_OPCUA_PORT,
  DEFAULT_S7_PORT,
} from "@miravo/shared";
import { displayHost } from "../../lib/detached-runtime.ts";
import type { MqttMode, MqttRunOverrides } from "./types.ts";

// ---------------------------------------------------------------------------
// Step 5: Adapter default config builders
// ---------------------------------------------------------------------------

/** The template's shared timestamp mode as adapter config; empty when the template sets none. */
function timestampModeConfig(template: MiravoTemplate | undefined): {
  readonly source_timestamp_mode?: "simulation" | "wall-clock";
} {
  const mode =
    template?.settings?.timestamp_mode ?? template?.protocols?.opcua?.source_timestamp_mode;
  return mode === undefined ? {} : { source_timestamp_mode: mode };
}

export function buildMQTTDefaultConfig(
  template: MiravoTemplate | undefined,
  portOverride: number | undefined,
  mqttOverrides: MqttRunOverrides,
  factoryName: string,
): Record<string, unknown> {
  const mqttConfig = template?.protocols?.mqtt;
  const port = portOverride ?? mqttConfig?.port ?? DEFAULT_MQTT_PORT;
  let embedded = mqttConfig?.embedded ?? true;
  let external = mqttConfig?.external;
  let host = mqttConfig?.host ?? "127.0.0.1";
  let username = mqttConfig?.username;
  let password = mqttConfig?.password;
  const modeOverride = mqttOverrides.mode;
  if (modeOverride !== undefined) {
    embedded = modeOverride === "embedded";
    if (embedded) {
      external = undefined;
      username = undefined;
      password = undefined;
    }
  }
  if (mqttOverrides.url !== undefined) external = mqttOverrides.url;
  if (mqttOverrides.host !== undefined) host = mqttOverrides.host;
  if (mqttOverrides.username !== undefined) username = mqttOverrides.username;
  if (mqttOverrides.password !== undefined) password = mqttOverrides.password;

  if (embedded && (external || username || password)) {
    throw new ConfigValidationError({
      message: "Embedded MQTT mode cannot be combined with external MQTT URL or credentials.",
      fix: "Use --mqtt-mode external for external broker settings, or remove external MQTT overrides.",
    });
  }
  if (!embedded && !external) {
    throw new ConfigValidationError({
      message: "MQTT mode is external but no broker URL was provided.",
      fix: "Set protocols.mqtt.external in template or pass --mqtt-url / MIRAVO_MQTT_URL.",
    });
  }
  if (password && !username) {
    throw new ConfigValidationError({
      message: "MQTT password was provided without username.",
      fix: "Provide --mqtt-username / MIRAVO_MQTT_USERNAME when setting a password.",
    });
  }

  const drainBudget = mqttOverrides.drainBudget ?? mqttConfig?.drain_budget;
  const batchSize = mqttOverrides.batchSize ?? mqttConfig?.batch_size;
  const brokerConcurrency = mqttOverrides.brokerConcurrency ?? mqttConfig?.broker_concurrency;

  return {
    name: "mqtt",
    enabled: true,
    factoryName: factoryName,
    embedded,
    port,
    host,
    retain: mqttConfig?.retain ?? true,
    ...(external !== undefined ? { external } : {}),
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(mqttConfig?.reconnect !== undefined ? { reconnect: mqttConfig.reconnect } : {}),
    ...(mqttConfig?.rbe !== undefined ? { rbe: mqttConfig.rbe } : {}),
    ...(mqttConfig?.metadata !== undefined ? { metadata: mqttConfig.metadata } : {}),
    ...(mqttConfig?.payload !== undefined ? { payload: mqttConfig.payload } : {}),
    ...(drainBudget !== undefined ? { drain_budget: drainBudget } : {}),
    ...(batchSize !== undefined ? { batch_size: batchSize } : {}),
    ...(brokerConcurrency !== undefined ? { broker_concurrency: brokerConcurrency } : {}),
    ...timestampModeConfig(template),
  };
}

export function buildOPCUADefaultConfig(
  template: MiravoTemplate | undefined,
  portOverride: number | undefined,
  hostOverride: string | undefined,
  factoryName: string,
  writeBudgetOverride?: number,
): Record<string, unknown> {
  const opcuaConfig = template?.protocols?.opcua;
  const port = portOverride ?? opcuaConfig?.port ?? DEFAULT_OPCUA_PORT;
  const host = hostOverride ?? opcuaConfig?.host ?? "127.0.0.1";
  const writeBudget = writeBudgetOverride ?? opcuaConfig?.write_budget;

  return {
    name: "opcua",
    enabled: true,
    port,
    host,
    security: opcuaConfig?.security ?? "none",
    factoryName: factoryName,
    ...(opcuaConfig?.buildInfo ? { buildInfo: opcuaConfig.buildInfo } : {}),
    ...(writeBudget !== undefined ? { write_budget: writeBudget } : {}),
    ...timestampModeConfig(template),
  };
}

export function buildModbusDefaultConfig(
  template: MiravoTemplate | undefined,
  portOverride: number | undefined,
  hostOverride: string | undefined,
): Record<string, unknown> {
  const modbusConfig = template?.protocols?.modbus;
  const port = portOverride ?? modbusConfig?.port ?? DEFAULT_MODBUS_PORT;
  const host = hostOverride ?? modbusConfig?.host ?? "127.0.0.1";
  return { name: "modbus", enabled: true, port, host };
}

/** Derive the MQTT endpoint string from a resolved adapter config. */
export function buildMQTTEndpoint(config: ProtocolConfig, boundPort?: number | undefined): string {
  const cfg = config as Record<string, unknown>;
  const port = boundPort ?? cfg["port"] ?? DEFAULT_MQTT_PORT;
  const embedded = cfg["embedded"] ?? true;
  const external = cfg["external"] as string | undefined;
  const host = displayHost(String(cfg["host"] ?? "127.0.0.1"));
  return embedded ? `mqtt://${host}:${port}` : (external as string);
}

/** Derive the OPC UA endpoint string, preferring the server's advertised URL when it parses. */
export function buildOPCUAEndpoint(
  config: ProtocolConfig,
  boundPort?: number | undefined,
  advertised?: string | undefined,
): string {
  if (advertised !== undefined && URL.canParse(advertised)) return advertised;
  const cfg = config as Record<string, unknown>;
  const port = boundPort ?? cfg["port"] ?? DEFAULT_OPCUA_PORT;
  const host = cfg["host"] ?? "127.0.0.1";
  const resolvedDisplayHost = displayHost(String(host));
  return `opc.tcp://${resolvedDisplayHost}:${port}`;
}

export function buildModbusEndpoint(
  config: Record<string, unknown>,
  boundPort?: number | undefined,
): string {
  const port = boundPort ?? (config as { port?: number }).port ?? DEFAULT_MODBUS_PORT;
  const host = (config as { host?: string }).host ?? "127.0.0.1";
  return `modbus://${displayHost(String(host))}:${port}`;
}

export function parseMqttModeOption(raw: string | undefined): MqttMode | undefined {
  if (raw === undefined) {
    return undefined;
  }

  if (raw === "embedded" || raw === "external") {
    return raw;
  }

  throw new ConfigValidationError({
    message: `Invalid MQTT mode "${raw}".`,
    fix: "Use --mqtt-mode embedded|external or MIRAVO_MQTT_MODE=embedded|external.",
  });
}

export function buildS7DefaultConfig(
  template: MiravoTemplate | undefined,
  port: number | undefined,
  host: string | undefined,
  mappingId: string,
): Record<string, unknown> {
  return {
    name: "s7",
    enabled: true,
    port: port ?? template?.protocols?.s7?.port ?? DEFAULT_S7_PORT,
    host: host ?? template?.protocols?.s7?.host ?? "127.0.0.1",
    mappingId,
  };
}
export function buildS7Endpoint(config: Record<string, unknown>, boundPort?: number): string {
  return `s7://${displayHost(String(config["host"] ?? "127.0.0.1"))}:${boundPort ?? config["port"] ?? DEFAULT_S7_PORT}`;
}
