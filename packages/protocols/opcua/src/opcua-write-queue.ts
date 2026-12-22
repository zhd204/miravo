import type { AssetGraphSnapshot, MemberChanged } from "@miravo/shared";
import { ProtocolAdapterError } from "@miravo/shared";
import type { AddressSpaceManager } from "./address-space.ts";
import { inferValueVariant, memberValueToVariant } from "./type-mapper.ts";

interface PendingWrite {
  readonly value: number | string | boolean;
  readonly quality: "good" | "bad" | "uncertain";
  readonly timestamp?: number | undefined;
  readonly observedAtMs?: number | undefined;
}

interface WallClockSample {
  readonly timestamp: number | undefined;
  readonly value: PendingWrite["value"];
  readonly observedAtMs: number;
}

const MISSING_NODE_WARNING_INTERVAL_MS = 60_000;

const MAX_MISSING_NODE_WARNINGS = 10_000;

const MAX_PENDING_WRITES = 10_000;

const STALE_WARNING_MULTIPLIER = 5;

const PENDING_WRITE_OVERFLOW_WARNING_INTERVAL_MS = 60_000;

interface WriteQueueBus {
  emit(type: "engine:error", event: { readonly error: Error; readonly context: string }): void;
  emit(type: "engine:warn", event: { readonly message: string; readonly context: string }): void;
}

interface DrainResult {
  readonly published: number;
  readonly attempted: number;
  readonly errors: number;
}

interface SeedResult {
  readonly published: number;
  readonly attempted: number;
  readonly errors: number;
}

class OpcuaWriteQueue {
  readonly #bus: WriteQueueBus | undefined;
  readonly #computeExternalTs: (simTimestampSeconds: number) => number;

  #pendingWrites: Map<string, Map<string, PendingWrite>> = new Map();
  #pendingSeeds = new Map<string, number | undefined>();
  #wallClockSamples = new Map<string, Map<string, WallClockSample>>();
  #writeCursorIdx = 0;
  #missingNodeWarnings: Map<string, number> = new Map();
  #seedCursors: Map<string, number> = new Map();
  #lastPendingWriteOverflowWarningAt = 0;

  constructor(
    bus: WriteQueueBus | undefined,
    computeExternalTs: (simTimestampSeconds: number) => number,
  ) {
    this.#bus = bus;
    this.#computeExternalTs = computeExternalTs;
  }

  reset(): void {
    this.#pendingWrites = new Map();
    this.#pendingSeeds.clear();
    this.#wallClockSamples.clear();
    this.#writeCursorIdx = 0;
    this.#missingNodeWarnings = new Map();
    this.#seedCursors = new Map();
    this.#lastPendingWriteOverflowWarningAt = 0;
  }

  upsertWrite(mc: MemberChanged, observedAtMs?: number): void {
    let memberMap = this.#pendingWrites.get(mc.assetId);
    const isNewWrite = !memberMap?.has(mc.memberName);
    if (isNewWrite && this.pendingCount >= MAX_PENDING_WRITES) {
      this.#evictOldestWrite();
      this.#warnPendingWriteOverflow();
      memberMap = this.#pendingWrites.get(mc.assetId);
    }

    if (!memberMap) {
      memberMap = new Map();
      this.#pendingWrites.set(mc.assetId, memberMap);
    }
    const previous = observedAtMs === undefined ? undefined : memberMap.get(mc.memberName);
    memberMap.set(mc.memberName, {
      value: mc.value,
      quality: mc.quality,
      timestamp: mc.timestamp,
      observedAtMs:
        previous &&
        mc.timestamp !== undefined &&
        previous.timestamp === mc.timestamp &&
        previous.value === mc.value
          ? previous.observedAtMs
          : observedAtMs,
    });
  }

  upsertSeed(assetId: string, observedAtMs?: number): void {
    this.#pendingSeeds.set(assetId, observedAtMs);
  }

  clearAsset(assetId: string): void {
    this.#pendingWrites.delete(assetId);
    this.#pendingSeeds.delete(assetId);
    this.#seedCursors.delete(assetId);
    this.#wallClockSamples.delete(assetId);
  }

  get isEmpty(): boolean {
    return this.#pendingWrites.size === 0;
  }

  get pendingCount(): number {
    let count = 0;
    for (const memberMap of this.#pendingWrites.values()) {
      count += memberMap.size;
    }
    return count;
  }

  seed(
    manager: AddressSpaceManager,
    graph: AssetGraphSnapshot,
    writeBudget: number,
    adapterRunning: boolean,
  ): SeedResult {
    if (this.#pendingSeeds.size === 0 || writeBudget <= 0 || !adapterRunning) {
      return { published: 0, attempted: 0, errors: 0 };
    }

    let published = 0;
    let attempted = 0;
    let errors = 0;
    let writesThisCycle = 0;

    for (const [assetId, observedAtMs] of this.#pendingSeeds) {
      if (!adapterRunning || writesThisCycle >= writeBudget) break;

      const node = graph.assets.get(assetId);
      if (!node) {
        this.#pendingSeeds.delete(assetId);
        this.#seedCursors.delete(assetId);
        continue;
      }
      const pendingForAsset = this.#pendingWrites.get(assetId);
      const startMemberIdx = this.#seedCursors.get(assetId) ?? 0;
      let memberIdx = 0;

      for (const [memberName, memberValue] of node.members) {
        if (memberIdx < startMemberIdx) {
          memberIdx++;
          continue;
        }
        if (writesThisCycle >= writeBudget) {
          this.#seedCursors.set(assetId, memberIdx);
          return { published, attempted, errors };
        }

        const pending = pendingForAsset?.get(memberName);
        const def = node.memberDefs.get(memberName);
        const variant = def
          ? memberValueToVariant(pending?.value ?? memberValue.value, def.dataType)
          : inferValueVariant(pending?.value ?? memberValue.value);

        const seedQuality = pending?.quality ?? memberValue.quality;
        const seedTimestamp = this.#sourceTimestamp(
          assetId,
          memberName,
          pending?.timestamp ?? memberValue.timestamp,
          pending?.value ?? memberValue.value,
          pending?.observedAtMs ?? observedAtMs,
        );
        const updated = manager.updateMemberValue(
          assetId,
          memberName,
          variant,
          seedQuality,
          seedTimestamp,
        );
        if (updated) {
          published++;
        } else {
          errors++;
          this.#warnMissingNode(`${node.browsePath.join("/")}/${memberName}`);
        }
        attempted++;
        writesThisCycle++;
        memberIdx++;
        pendingForAsset?.delete(memberName);
      }

      if (pendingForAsset && pendingForAsset.size === 0) {
        this.#pendingWrites.delete(assetId);
      }
      this.#pendingSeeds.delete(assetId);
      this.#seedCursors.delete(assetId);
    }

    return { published, attempted, errors };
  }

  drain(
    manager: AddressSpaceManager,
    graph: AssetGraphSnapshot,
    writeBudget: number,
    adapterRunning: boolean,
  ): DrainResult {
    if (this.#pendingWrites.size === 0) {
      return { published: 0, attempted: 0, errors: 0 };
    }

    const assetIds = [...this.#pendingWrites.keys()];
    const total = assetIds.length;
    if (total === 0) {
      return { published: 0, attempted: 0, errors: 0 };
    }

    let published = 0;
    let attempted = 0;
    let errors = 0;
    let writesThisCycle = 0;
    const startIdx = this.#writeCursorIdx % total;

    for (let i = 0; i < total; i++) {
      if (!adapterRunning) break;

      const idx = (startIdx + i) % total;
      const assetId = assetIds[idx];
      if (!assetId) continue;

      const memberMap = this.#pendingWrites.get(assetId);
      if (!memberMap || memberMap.size === 0) {
        this.#pendingWrites.delete(assetId);
        continue;
      }

      if (!manager.hasAsset(assetId)) {
        if (!graph.assets.has(assetId)) {
          this.#pendingWrites.delete(assetId);
          this.#wallClockSamples.delete(assetId);
        }
        continue;
      }

      const node = graph.assets.get(assetId);

      for (const [memberName, pending] of memberMap) {
        if (writesThisCycle >= writeBudget) {
          this.#writeCursorIdx = idx;
          return { published, attempted, errors };
        }

        const def = node?.memberDefs.get(memberName);
        const variant = def
          ? memberValueToVariant(pending.value, def.dataType)
          : inferValueVariant(pending.value);

        const sourceTimestamp = this.#sourceTimestamp(
          assetId,
          memberName,
          pending.timestamp,
          pending.value,
          pending.observedAtMs,
        );
        const updated = manager.updateMemberValue(
          assetId,
          memberName,
          variant,
          pending.quality,
          sourceTimestamp,
        );
        if (updated) {
          published++;
        } else {
          errors++;
          const path = node
            ? `${node.browsePath.join("/")}/${memberName}`
            : `${assetId}/${memberName}`;
          this.#warnMissingNode(path);
        }
        attempted++;
        writesThisCycle++;
        memberMap.delete(memberName);
      }

      if (memberMap.size === 0) {
        this.#pendingWrites.delete(assetId);
      }
    }

    this.#writeCursorIdx = (startIdx + total) % Math.max(total, 1);

    return { published, attempted, errors };
  }

  #sourceTimestamp(
    assetId: string,
    memberName: string,
    timestamp: number | undefined,
    value: PendingWrite["value"],
    observedAtMs: number | undefined,
  ): Date | undefined {
    if (observedAtMs === undefined) {
      return timestamp === undefined ? undefined : new Date(this.#computeExternalTs(timestamp));
    }

    let samples = this.#wallClockSamples.get(assetId);
    const previous = samples?.get(memberName);
    // A held observation may change quality without gaining a new sample time.
    if (
      previous &&
      timestamp !== undefined &&
      previous.timestamp === timestamp &&
      previous.value === value
    ) {
      return new Date(previous.observedAtMs);
    }
    if (!samples) {
      samples = new Map();
      this.#wallClockSamples.set(assetId, samples);
    }
    samples.set(memberName, { timestamp, value, observedAtMs });
    return new Date(observedAtMs);
  }

  #warnMissingNode(path: string): void {
    if (!this.#bus) {
      return;
    }

    const now = Date.now();
    const lastWarning = this.#missingNodeWarnings.get(path);

    if (lastWarning !== undefined && now - lastWarning < MISSING_NODE_WARNING_INTERVAL_MS) {
      return;
    }

    if (this.#missingNodeWarnings.size >= MAX_MISSING_NODE_WARNINGS && lastWarning === undefined) {
      this.#evictStaleWarnings(now);
      if (this.#missingNodeWarnings.size >= MAX_MISSING_NODE_WARNINGS) {
        return;
      }
    }

    this.#missingNodeWarnings.set(path, now);
    this.#bus.emit("engine:error", {
      error: new ProtocolAdapterError(
        "opcua",
        `No OPC UA variable node found for path "${path}".`,
        "Ensure the asset and its members are registered before publishing values.",
      ),
      context: "opcua:missing-node",
    });
  }

  #evictStaleWarnings(now: number): void {
    const evictionThresholdMs = MISSING_NODE_WARNING_INTERVAL_MS * STALE_WARNING_MULTIPLIER;
    for (const [path, timestamp] of this.#missingNodeWarnings) {
      if (now - timestamp > evictionThresholdMs) {
        this.#missingNodeWarnings.delete(path);
      }
    }
  }

  #evictOldestWrite(): void {
    for (const [assetId, memberMap] of this.#pendingWrites) {
      const oldestMemberName = memberMap.keys().next().value;
      if (oldestMemberName === undefined) {
        this.#pendingWrites.delete(assetId);
        continue;
      }

      memberMap.delete(oldestMemberName);
      if (memberMap.size === 0) {
        this.#pendingWrites.delete(assetId);
      }
      return;
    }
  }

  #warnPendingWriteOverflow(): void {
    if (!this.#bus) {
      return;
    }

    const now = Date.now();
    if (
      this.#lastPendingWriteOverflowWarningAt !== 0 &&
      now - this.#lastPendingWriteOverflowWarningAt < PENDING_WRITE_OVERFLOW_WARNING_INTERVAL_MS
    ) {
      return;
    }

    this.#lastPendingWriteOverflowWarningAt = now;
    this.#bus.emit("engine:warn", {
      message: `OPC UA pending write queue exceeded ${MAX_PENDING_WRITES} entries; dropped the oldest queued write.`,
      context: "opcua:write-queue-overflow",
    });
  }
}

export { OpcuaWriteQueue };
