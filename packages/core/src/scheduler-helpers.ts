import type {
  Generator,
  GeneratorConfig,
  MemberChanged,
  MemberDataType,
  MemberScalar,
  MemberValue,
  SeededRNG,
} from "@miravo/shared";
import { MIN_TICK_INTERVAL_MS, MiravoError } from "@miravo/shared";
import type { AssetNode } from "./asset-graph.ts";
import type { EventBus } from "./event-bus.ts";
import type { CompiledMember, CompiledModel } from "./model-compiler.ts";
import type { ObservationChain } from "./observation/index.ts";

export interface SchedulerOptions {
  readonly tickIntervalMs: number;
  readonly timeMultiplier: number;
  readonly maxStepS?: number | undefined;
  readonly maxSubsteps?: number | undefined;
  /**
   * Overrun threshold as a multiplier of tickIntervalMs. A tick is flagged as
   * an overrun when its wall-clock duration exceeds `tickIntervalMs × this`.
   * Increase for large deployments (5 000+ assets) where generator
   * evaluation legitimately approaches or exceeds one tick interval.
   * @default 1.5
   */
  readonly overrunThresholdMultiplier?: number | undefined;
  /** UTC clock in epoch ms, read once per tick. @default Date.now */
  readonly nowEpochMs?: (() => number) | undefined;
}

type MemberValuesByAsset = ReadonlyMap<string, ReadonlyMap<string, MemberValue>>;
/** Live nodes or published snapshots. */
type AssetMembers = ReadonlyMap<string, { readonly members: ReadonlyMap<string, MemberValue> }>;

export interface AssetEvaluationOptions {
  readonly tick: number;
  readonly simulationTime: number;
  readonly elapsedSeconds: number;
  readonly elapsedHours: number;
  readonly advanceLifecycle: boolean;
  readonly evaluateFaults: boolean;
  readonly applyObservationEffects: boolean;
  readonly persistPreviousValues: boolean;
  /** Input-port values resolved from the previous substep (see resolveInputPorts). */
  readonly inputPorts: ReadonlyMap<string, number>;
  readonly delta: MemberChanged[];
}

/** Contract for the runtime dependency the scheduler needs. Decouples from concrete TwinRuntime. */
export interface SchedulerRuntime {
  readonly lines?: {
    step(dt: number, end: number, delta: MemberChanged[]): void;
    isStation(id: string): boolean;
    stationRuns(id: string, state: unknown): boolean;
  };
  getAssets(): ReadonlyMap<string, AssetNode>;
  hasAsset(assetId: string): boolean;
  getModel(modelName: string): CompiledModel | undefined;
  getGenerators(assetId: string): ReadonlyMap<string, Generator> | undefined;
  getAssetRng(assetId: string): SeededRNG | undefined;
  getMemberOverride(assetId: string, memberName: string): MemberScalar | undefined;
  getMemberOverridesSnapshot(assetId: string): ReadonlyMap<string, MemberScalar>;
  getObservationChains(assetId: string): ReadonlyMap<string, ObservationChain> | undefined;
  maintainAsset(
    assetId: string,
    options: { readonly reason: "scheduled"; readonly clearFaults?: boolean },
  ): boolean;
  resetMembers(assetId: string, memberNames: readonly string[], time?: number): void;
}

/** Contract for lifecycle operations needed by the scheduler. */
export interface SchedulerLifecycle {
  advanceLifecycle(
    asset: AssetNode,
    model: CompiledModel,
    elapsedHours: number,
    bus: EventBus,
  ): void;
  isMaintenanceDue(asset: AssetNode): boolean;
  repairDelays(assetId: string): ReadonlyMap<string, number> | undefined;
  applyLifecycleEffects(
    value: MemberScalar,
    memberName: string,
    asset: AssetNode,
    model: CompiledModel,
  ): MemberScalar;
}

/** Contract for fault operations needed by the scheduler. */
export interface SchedulerFaultEngine {
  advanceRepair(assetId: string, fault: string, delay: number, stepSeconds: number): boolean;
  clearFault(asset: AssetNode, faultName: string, bus: EventBus): boolean;
  evaluateFaults(
    asset: AssetNode,
    model: CompiledModel,
    rng: SeededRNG,
    bus: EventBus,
    elapsedSeconds?: number,
    repairDelays?: ReadonlyMap<string, number>,
  ): void;
  applyFaultEffects(
    value: MemberScalar,
    memberName: string,
    asset: AssetNode,
    model: CompiledModel,
  ): MemberScalar;
  getFaultQuality(
    memberName: string,
    asset: AssetNode,
    model: CompiledModel,
  ): MemberValue["quality"];
}

export type AssetEvaluationResult = "ok" | "errored" | "skipped";

export function validateSchedulerOptions(options: SchedulerOptions): void {
  if (
    options.maxStepS !== undefined &&
    (!Number.isFinite(options.maxStepS) || options.maxStepS <= 0)
  ) {
    throw new MiravoError(
      `Invalid maxStepS: ${options.maxStepS}.`,
      "Set maxStepS to a finite number > 0, or omit it for 1 simulated second.",
    );
  }
  if (
    options.maxSubsteps !== undefined &&
    (!Number.isInteger(options.maxSubsteps) || options.maxSubsteps < 1)
  ) {
    throw new MiravoError(
      `Invalid maxSubsteps: ${options.maxSubsteps}.`,
      "Set maxSubsteps to an integer >= 1, or omit it for 60.",
    );
  }
  if (!Number.isFinite(options.tickIntervalMs) || options.tickIntervalMs < MIN_TICK_INTERVAL_MS) {
    throw new MiravoError(
      `Invalid scheduler tickIntervalMs: ${options.tickIntervalMs}.`,
      `Set tickIntervalMs to a finite number >= ${MIN_TICK_INTERVAL_MS} milliseconds.`,
    );
  }

  if (
    !Number.isFinite(options.timeMultiplier) ||
    options.timeMultiplier <= 0 ||
    options.timeMultiplier > 1000
  ) {
    throw new MiravoError(
      `Invalid scheduler timeMultiplier: ${options.timeMultiplier}.`,
      "Set timeMultiplier to a finite number between 0 (exclusive) and 1000 (inclusive).",
    );
  }

  if (
    options.overrunThresholdMultiplier !== undefined &&
    (!Number.isFinite(options.overrunThresholdMultiplier) ||
      options.overrunThresholdMultiplier < 1 ||
      options.overrunThresholdMultiplier > 10)
  ) {
    throw new MiravoError(
      `Invalid scheduler overrunThresholdMultiplier: ${options.overrunThresholdMultiplier}.`,
      "Set overrunThresholdMultiplier to a finite number between 1 and 10 (inclusive), or omit it to use the default of 1.5.",
    );
  }
}

function compareNumbers(
  value: number,
  operator: ">" | ">=" | "<" | "<=" | "==" | "!=",
  threshold: number,
): boolean {
  switch (operator) {
    case ">":
      return value > threshold;
    case ">=":
      return value >= threshold;
    case "<":
      return value < threshold;
    case "<=":
      return value <= threshold;
    case "==":
      return value === threshold;
    case "!=":
      return value !== threshold;
    default: {
      const _exhaustive: never = operator;
      throw new MiravoError(
        `Unsupported comparison operator "${_exhaustive}".`,
        "Use one of >, >=, <, <=, ==, or != in the binding definition.",
      );
    }
  }
}

function getActiveFaultCode(asset: AssetNode, model: CompiledModel): string | undefined {
  for (const fault of model.faults ?? []) {
    if (asset.activeFaults.has(fault.name)) {
      return fault.name;
    }
  }

  const fallback = asset.activeFaults.values().next().value;
  return typeof fallback === "string" ? fallback : undefined;
}

export function evaluateBoundMemberValue(
  member: CompiledMember,
  asset: AssetNode,
  model: CompiledModel,
  processValues: ReadonlyMap<string, MemberScalar>,
): MemberScalar | undefined {
  const binding = member.binding;
  if (!binding) {
    throw new MiravoError(
      `Member "${member.name}" does not define a binding.`,
      "Only call evaluateBoundMemberValue for members with a binding.",
    );
  }

  switch (binding.type) {
    case "threshold":
    case "availability-state": {
      if (binding.type === "availability-state" && asset.activeFaults.size > 0) {
        return binding.faulted_state;
      }
      const source = processValues.get(binding.member);
      if (source === undefined) {
        const input = model.membersByName.get(binding.member);
        if (input?.generator || input?.binding) return undefined;
      }
      const matches =
        typeof source === "number" &&
        Number.isFinite(source) &&
        compareNumbers(source, binding.operator, binding.threshold);
      if (binding.type === "threshold") return matches;
      return matches ? binding.running_state : binding.stopped_state;
    }
    case "lifecycle-stage":
      return asset.lifecycleStage;
    case "health-state":
      if (asset.activeFaults.size > 0) {
        return "faulted";
      }
      return model.lifecycle ? asset.lifecycleStage : "normal";
    case "fault-active":
      return asset.activeFaults.size > 0;
    case "fault-count":
      return asset.activeFaults.size;
    case "active-fault-code":
      return getActiveFaultCode(asset, model) ?? binding.fallback;
    default: {
      const _exhaustive: never = binding;
      throw new MiravoError(
        `Unhandled binding for member "${member.name}": ${JSON.stringify(_exhaustive)}.`,
        "Use a supported binding type in the model definition.",
      );
    }
  }
}

/**
 * Copy every asset's members with the UTC time each value was produced. A member whose value and
 * quality match the published ones keeps its published time, unless it was written between ticks.
 * Live records stay unstamped, so a copied record can never carry an old time onto a new value.
 */
export function stampMembers(
  assets: AssetMembers,
  published: MemberValuesByAsset | null,
  written: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  nowMs: number,
): MemberValuesByAsset {
  const stamped = new Map<string, ReadonlyMap<string, MemberValue>>();
  for (const [assetId, node] of assets) {
    const before = published?.get(assetId);
    const writtenMembers = written?.get(assetId);
    const members = new Map<string, MemberValue>();
    for (const [name, live] of node.members) {
      const prior = before?.get(name);
      const unchanged =
        prior !== undefined &&
        prior.value === live.value &&
        prior.quality === live.quality &&
        !writtenMembers?.has(name);
      if (unchanged && prior.timestamp === live.timestamp) members.set(name, prior);
      else members.set(name, { ...live, observedAtMs: unchanged ? prior.observedAtMs : nowMs });
    }
    stamped.set(assetId, members);
  }
  return stamped;
}

/** Compare the final substep snapshot with the start of the wall tick. */
export function collectFinalDelta(
  assets: AssetMembers,
  startValues: MemberValuesByAsset,
  delta: MemberChanged[],
  forced: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): void {
  for (const [assetId, node] of assets) {
    const before = startValues.get(assetId);
    const forcedMembers = forced.get(assetId);
    for (const [memberName, value] of node.members) {
      const initial = before?.get(memberName);
      if (
        !initial ||
        initial.value !== value.value ||
        initial.quality !== value.quality ||
        forcedMembers?.has(memberName)
      ) {
        delta.push({ assetId, memberName, ...value });
      }
    }
  }
}

/**
 * Members whose live value already differs from the published baseline: written
 * between ticks. Forcing them into the next delta lets a protocol client's
 * rejected write be corrected even when the tick restores the published value.
 */
export function collectWrittenSincePublish(
  assets: AssetMembers,
  published: MemberValuesByAsset,
): Map<string, Set<string>> {
  const written = new Map<string, Set<string>>();
  const changes: MemberChanged[] = [];
  collectFinalDelta(assets, published, changes);
  for (const { assetId, memberName } of changes) {
    const members = written.get(assetId) ?? new Set<string>();
    members.add(memberName);
    written.set(assetId, members);
  }
  return written;
}

/**
 * Canonical member-write helper. Compares against the previous tick's value
 * (from `previousMembers`) and quality (from `node.members` — only the
 * scheduler modifies quality). Writes the new MemberValue into the live node
 * and appends a MemberChanged record only when value or quality actually
 * changed. When both are unchanged the write is skipped and the existing
 * MemberValue object (and its timestamp) is preserved.
 *
 * Why `previousMembers` for value comparison: `TwinRuntime.setMemberValue()`
 * writes directly to `node.members` for instant visibility. If we compared
 * against `node.members`, out-of-band writes between ticks would be invisible
 * to the delta pipeline. `previousMembers` stores the values from the
 * previous tick's evaluation and is never modified between ticks.
 */
export function writeMemberValue(
  node: AssetNode,
  memberName: string,
  newValue: MemberScalar,
  timestamp: number,
  quality: MemberValue["quality"],
  delta: MemberChanged[],
): void {
  const existing = node.members.get(memberName);
  const prevValue = node.previousMembers.get(memberName);
  if (
    prevValue === undefined ||
    prevValue !== newValue ||
    existing?.value !== newValue ||
    existing?.quality !== quality
  ) {
    node.members.set(memberName, { value: newValue, timestamp, quality });
    delta.push({
      assetId: node.id,
      memberName,
      value: newValue,
      quality,
      timestamp,
    });
  }
}

const INTEGER_RANGES: ReadonlyMap<MemberDataType, readonly [number, number]> = new Map([
  ["Int32", [-2_147_483_648, 2_147_483_647]],
  ["UInt16", [0, 65_535]],
  ["UInt32", [0, 4_294_967_295]],
]);

/**
 * Integer data types truncate toward zero and clamp to the type's range so every
 * protocol and the admin API publish the same whole number. Other types and
 * non-finite values pass through untouched (non-finite is reported by the caller).
 */
export function coerceToDataType(value: MemberScalar, dataType: MemberDataType): MemberScalar {
  const range = INTEGER_RANGES.get(dataType);
  if (range === undefined || typeof value !== "number" || !Number.isFinite(value)) return value;
  return Math.trunc(Math.max(range[0], Math.min(range[1], value))) || 0;
}

/**
 * Recursively collect all generator configs reachable from a root generator (pre-order).
 * Used by Nyquist validation to check periodic generators nested inside composites
 * (gate, weighted-sum, health-dependent, first-order-lag, etc.).
 */
export function collectGeneratorTree(root: GeneratorConfig): GeneratorConfig[] {
  const all: GeneratorConfig[] = [root];

  if (root.type === "health-dependent") {
    for (const stage of Object.values(root.stages)) {
      all.push(...collectGeneratorTree(stage));
    }
  } else if (
    root.type === "gate" ||
    root.type === "first-order-lag" ||
    root.type === "integrator" ||
    root.type === "transport-delay" ||
    root.type === "slew-rate-limiter" ||
    root.type === "second-order" ||
    root.type === "hysteresis-relay"
  ) {
    if ("generator" in root.input) {
      all.push(...collectGeneratorTree(root.input.generator));
    }
  } else if (root.type === "weighted-sum") {
    for (const term of root.terms) {
      if ("generator" in term.input) {
        all.push(...collectGeneratorTree(term.input.generator));
      }
    }
  }

  return all;
}
