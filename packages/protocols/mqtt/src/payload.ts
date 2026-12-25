import type { UNSValue } from "@miravo/shared";

/** Wire payload emitted for each MQTT topic publish from a UNS snapshot entry. */
interface MQTTPayload {
  readonly value: number | string | boolean;
  readonly timestamp: number;
  readonly quality: "good" | "bad" | "uncertain";
  readonly unit?: string;
  readonly assetId?: string;
  readonly model?: string;
  readonly dataType?: string;
  readonly access?: string;
  readonly euRange?: readonly [number, number];
  readonly kind?: string;
}

type MutableMQTTPayload = { -readonly [K in keyof MQTTPayload]: MQTTPayload[K] };

/**
 * Serializes a UNS value into a compact JSON buffer for mqtt.js publish.
 * Undefined metadata keys are omitted so downstream consumers do not receive
 * placeholder fields.
 *
 * Wire `timestamp` is Unix epoch ms: sim-anchored, or the engine's UTC stamp in wall-clock mode (see `docs/wiki/07-protocol-adapter-timestamps.md`).
 *
 * @param entry       UNS value with simulation-relative timestamp.
 * @param externalTs  Epoch-ms timestamp for the wire payload
 *                    (replaces entry.timestamp which is simulation-relative).
 */
function serializePayload(entry: UNSValue, externalTs: number): Buffer {
  const metadata = entry.metadata;
  const payload: MutableMQTTPayload = {
    value: entry.value,
    timestamp: externalTs,
    quality: entry.quality,
  };

  if (metadata !== undefined) {
    if (metadata.unit !== undefined) payload.unit = metadata.unit;
    if (metadata.assetId !== undefined) payload.assetId = metadata.assetId;
    if (metadata.model !== undefined) payload.model = metadata.model;
    if (metadata.dataType !== undefined) payload.dataType = metadata.dataType;
    if (metadata.access !== undefined) payload.access = metadata.access;
    if (metadata.euRange !== undefined) payload.euRange = metadata.euRange;
    if (metadata.kind !== undefined) payload.kind = metadata.kind;
  }

  return Buffer.from(JSON.stringify(payload));
}

/**
 * Serializes only the value as UTF-8 text for retrofit-sensor style topics:
 * numbers via `String(value)`, booleans as `true`/`false`, strings as-is.
 * Timestamp, quality and metadata are dropped.
 */
function serializePlainPayload(entry: UNSValue): Buffer {
  return Buffer.from(String(entry.value), "utf8");
}

export type { MQTTPayload };
export { serializePayload, serializePlainPayload };
