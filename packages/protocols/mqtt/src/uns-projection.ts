import type {
  AssetGraphSnapshot,
  AssetNodeSnapshot,
  MemberDefinition,
  MQTTMetadataMode,
  UNSSnapshot,
  UNSValue,
} from "@miravo/shared";

/**
 * Configuration for the MQTT UNS projection layer.
 * Controls how the asset graph is flattened into MQTT topic paths.
 */
interface UNSProjectionConfig {
  /** Whether to include property members. Default: false. */
  readonly includeProperties: boolean;
  /** Metadata level: "base" includes dataType, "full" adds access/euRange/kind. @default "base" */
  readonly metadataMode?: MQTTMetadataMode | undefined;
}

/**
 * Projects an AssetGraphSnapshot into a flat UNS topic map suitable for MQTT publishing.
 *
 * Default behavior: for each asset node, iterates its members and constructs the topic
 * path from `[...node.browsePath, memberName].join("/")`.
 *
 * When `includeProperties` is false (default), only entries in `node.members` are emitted.
 * When true, members with definitions are emitted regardless of memberDef kind.
 */
class UNSProjection {
  readonly #includeProperties: boolean;
  readonly #metadataMode: MQTTMetadataMode;
  readonly #metadataCache: Map<string, NonNullable<UNSValue["metadata"]>> = new Map();
  readonly #pathPrefixCache: Map<
    string,
    { readonly browsePath: readonly string[]; readonly prefix: string }
  > = new Map();
  readonly #topicCache: Map<
    string,
    { readonly browsePath: readonly string[]; readonly topic: string }
  > = new Map();

  constructor(config: UNSProjectionConfig) {
    this.#includeProperties = config.includeProperties;
    this.#metadataMode = config.metadataMode ?? "base";
  }

  /** Project the asset graph to a flat Map of topic → UNSValue. */
  project(graph: AssetGraphSnapshot): UNSSnapshot {
    const flat = new Map<string, Readonly<UNSValue>>();

    for (const [, node] of graph.assets) {
      if (!isInMqttScope(node)) continue;

      if (this.#includeProperties) {
        this.#projectAllMembers(node, flat);
      } else {
        this.#projectVariableMembers(node, flat);
      }
    }

    this.#pruneMetadataCache(graph);

    return flat;
  }

  #projectVariableMembers(node: AssetNodeSnapshot, flat: Map<string, Readonly<UNSValue>>): void {
    for (const [memberName, memberValue] of node.members) {
      const path = this.#getTopic(node, memberName);
      const def = node.memberDefs.get(memberName);
      flat.set(path, {
        value: memberValue.value,
        timestamp: memberValue.timestamp,
        quality: memberValue.quality,
        observedAtMs: memberValue.observedAtMs,
        metadata: this.#getCachedMetadata(node, memberName, def),
      });
    }
  }

  #projectAllMembers(node: AssetNodeSnapshot, flat: Map<string, Readonly<UNSValue>>): void {
    for (const [memberName, def] of node.memberDefs) {
      const memberValue = node.members.get(memberName);
      if (!memberValue) continue;

      const path = this.#getTopic(node, memberName);
      flat.set(path, {
        value: memberValue.value,
        timestamp: memberValue.timestamp,
        quality: memberValue.quality,
        observedAtMs: memberValue.observedAtMs,
        metadata: this.#getCachedMetadata(node, memberName, def),
      });
    }
  }

  #getPathPrefix(node: AssetNodeSnapshot): string {
    const cached = this.#pathPrefixCache.get(node.id);
    if (cached && cached.browsePath === node.browsePath) {
      return cached.prefix;
    }

    const prefix = node.browsePath.join("/");
    this.#pathPrefixCache.set(node.id, { browsePath: node.browsePath, prefix });
    return prefix;
  }

  #getTopic(node: AssetNodeSnapshot, memberName: string): string {
    const cacheKey = `${node.id}\0${memberName}`;
    const cached = this.#topicCache.get(cacheKey);
    if (cached && cached.browsePath === node.browsePath) {
      return cached.topic;
    }

    const topic = `${this.#getPathPrefix(node)}/${memberName}`;
    this.#topicCache.set(cacheKey, { browsePath: node.browsePath, topic });
    return topic;
  }

  #getCachedMetadata(
    node: AssetNodeSnapshot,
    memberName: string,
    def: MemberDefinition | undefined,
  ): NonNullable<UNSValue["metadata"]> {
    const cacheKey = `${node.id}\0${memberName}`;
    const cached = this.#metadataCache.get(cacheKey);
    if (cached) return cached;
    const metadata = this.#buildMetadata(node, def);
    this.#metadataCache.set(cacheKey, metadata);
    return metadata;
  }

  #buildMetadata(
    node: AssetNodeSnapshot,
    def: MemberDefinition | undefined,
  ): NonNullable<UNSValue["metadata"]> {
    const base: NonNullable<UNSValue["metadata"]> = {
      unit: def?.unit,
      assetId: node.id,
      model: node.assetType,
      dataType: def?.dataType,
    };

    if (this.#metadataMode !== "full" || !def) return base;

    return {
      ...base,
      access: def.access,
      euRange: def.euRange,
      kind: def.kind,
    };
  }

  /**
   * Projects a single member change into a topic/value pair.
   * Used by the delta pipeline to map individual member changes to MQTT topics.
   * Returns null if the asset or member is absent from the graph,
   * or if the member is a property and properties are excluded.
   */
  projectMember(
    graph: AssetGraphSnapshot,
    assetId: string,
    memberName: string,
    value: number | string | boolean,
    quality: "good" | "bad" | "uncertain",
  ): { readonly topic: string; readonly unsValue: Readonly<UNSValue> } | null {
    const node = graph.assets.get(assetId);
    if (!node) return null;
    if (!isInMqttScope(node)) return null;

    const def = node.memberDefs.get(memberName);
    if (!this.#includeProperties && def?.kind === "property") return null;

    const memberValue = node.members.get(memberName);
    if (!memberValue) return null;

    const topic = this.#getTopic(node, memberName);
    const metadata = this.#getCachedMetadata(node, memberName, def);

    return {
      topic,
      unsValue: {
        value,
        timestamp: memberValue.timestamp,
        quality,
        observedAtMs: memberValue.observedAtMs,
        metadata,
      },
    };
  }

  /** Removes cached metadata for a specific asset (used on asset removal). */
  pruneAsset(assetId: string): void {
    this.#pathPrefixCache.delete(assetId);
    for (const key of this.#metadataCache.keys()) {
      if (key.startsWith(`${assetId}\0`)) {
        this.#metadataCache.delete(key);
      }
    }
    for (const key of this.#topicCache.keys()) {
      if (key.startsWith(`${assetId}\0`)) {
        this.#topicCache.delete(key);
      }
    }
  }

  #pruneMetadataCache(graph: AssetGraphSnapshot): void {
    for (const key of this.#metadataCache.keys()) {
      const assetId = key.substring(0, key.indexOf("\0"));
      const node = graph.assets.get(assetId);
      if (!node || !isInMqttScope(node)) {
        this.#metadataCache.delete(key);
      }
    }
    for (const key of this.#topicCache.keys()) {
      const assetId = key.substring(0, key.indexOf("\0"));
      const node = graph.assets.get(assetId);
      if (!node || !isInMqttScope(node)) {
        this.#topicCache.delete(key);
      }
    }
    for (const assetId of this.#pathPrefixCache.keys()) {
      const node = graph.assets.get(assetId);
      if (!node || !isInMqttScope(node)) {
        this.#pathPrefixCache.delete(assetId);
      }
    }
  }
}

export function isInMqttScope(node: AssetNodeSnapshot): boolean {
  return node.protocolScope === undefined || node.protocolScope.includes("mqtt");
}

export type { UNSProjectionConfig };
export { UNSProjection };
