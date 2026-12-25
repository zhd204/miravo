import type { z } from "zod";
import type { PortFlow } from "./media.ts";
import type { ApiErrorResponseSchema } from "./schemas/api-error.ts";
import type {
  ChirpGeneratorSchema,
  CorrelatedGeneratorSchema,
  ExpressionGeneratorSchema,
  FaultSchema,
  FirstOrderLagGeneratorSchema,
  GateGeneratorSchema,
  HealthDependentGeneratorSchema,
  HysteresisRelayGeneratorSchema,
  ImpulseGeneratorSchema,
  InputPortDefinitionSchema,
  IntegratorGeneratorSchema,
  LeafGeneratorSchema,
  LifecycleSchema,
  MeanRevertingNoiseGeneratorSchema,
  NoiseGeneratorSchema,
  ParameterDefinitionSchema,
  RampGeneratorSchema,
  RandomWalkGeneratorSchema,
  SecondOrderGeneratorSchema,
  SineGeneratorSchema,
  SlewRateLimiterGeneratorSchema,
  StateMachineGeneratorSchema,
  StepGeneratorSchema,
  TimetableGeneratorSchema,
  TransportDelayGeneratorSchema,
  WaveformGeneratorSchema,
  WeightedSumGeneratorSchema,
} from "./schemas/asset-model.ts";
import type {
  AuthStatusResponseSchema,
  ChangePasswordRequestSchema,
  ChangePasswordResponseSchema,
  LoginRequestSchema,
  LoginResponseSchema,
  PersistedCredentialSchema,
} from "./schemas/auth.ts";
import type { ConsoleBootstrapResponseSchema, RuntimeSnapshotSchema } from "./schemas/bootstrap.ts";
import type {
  ClearFaultCommandSchema,
  CommandResultSchema,
  DisableAdapterCommandSchema,
  EnableAdapterCommandSchema,
  EngineCommandSchema,
  InvokeMethodCommandSchema,
  LoadTemplateCommandSchema,
  PauseCommandSchema,
  RemoveAssetCommandSchema,
  ResumeCommandSchema,
  SetMemberCommandSchema,
  SetParameterCommandSchema,
  SetSpeedCommandSchema,
  SpawnCommandSchema,
  TriggerFaultCommandSchema,
  UnloadTemplateCommandSchema,
  UnquarantineCommandSchema,
} from "./schemas/commands.ts";
import type {
  DiscoveredModelSchema,
  DiscoveredTemplateSchema,
  ValidationIssueSchema,
  ValidationResultSchema,
} from "./schemas/discovery.ts";
import type { EngineeringUnitSchema } from "./schemas/engineering-units.ts";
import type { FactoryNameSchema } from "./schemas/factory.ts";
import type {
  AssetModelSchema,
  BindingActiveFaultCodeSchema,
  BindingAvailabilityStateSchema,
  BindingFaultActiveSchema,
  BindingFaultCountSchema,
  BindingHealthStateSchema,
  BindingLifecycleStageSchema,
  BindingThresholdSchema,
  GeneratorConfig as GeneratorConfigType,
  MemberAccessSchema,
  MemberDataTypeSchema,
  MemberKindSchema,
  MemberSchema,
  MethodArgumentSchema,
  MethodRuntimeClearFaultsSchema,
  MethodRuntimeParameterWriteSchema,
  MethodRuntimeSchema,
  MethodRuntimeSetMembersSchema,
  MethodRuntimeSetParametersSchema,
  MethodRuntimeWriteSchema,
  MethodSchema,
  PropertyMemberSchema,
  RuntimeBindingSchema,
  VariableMemberSchema,
} from "./schemas/model-schema.ts";
import type { ObservationEffectSchema } from "./schemas/observation-effects.ts";
import type {
  PersistedAdapterSchema,
  PersistedAssetSchema,
  PersistedStateSchema,
  PersistedTemplateSchema,
} from "./schemas/persistence.ts";
import type {
  AdapterHealthSnapshotSchema,
  AdapterMetricsSchema,
  AvailableAdapterSchema,
  EngineMetricsSnapshotSchema,
  EngineStateSnapshotSchema,
  ProtocolConfigSchema,
} from "./schemas/protocol.ts";
import type {
  AreaSchema,
  AssetAssignmentSchema,
  InputBindingSchema,
  InputBindingsSchema,
  LineSchema,
  MiravoTemplateSchema,
  ModbusProtocolConfigSchema,
  MQTTMetadataModeSchema,
  MQTTProtocolConfigSchema,
  NamespaceSchema,
  OPCUAProtocolConfigSchema,
  ProtocolNameSchema,
  S7ProtocolConfigSchema,
  SettingsSchema,
  TemplateLimitsSchema,
} from "./schemas/template.ts";

export type GeneratorConfig = GeneratorConfigType;
export type LeafGeneratorConfig = z.infer<typeof LeafGeneratorSchema>;
export type ParameterDefinition = z.infer<typeof ParameterDefinitionSchema>;
export type InputPortDefinition = z.infer<typeof InputPortDefinitionSchema>;
export type SineGenerator = z.infer<typeof SineGeneratorSchema>;
export type RandomWalkGenerator = z.infer<typeof RandomWalkGeneratorSchema>;
export type NoiseGenerator = z.infer<typeof NoiseGeneratorSchema>;
export type StepGenerator = z.infer<typeof StepGeneratorSchema>;
export type CorrelatedGenerator = z.infer<typeof CorrelatedGeneratorSchema>;
export type StateMachineGenerator = z.infer<typeof StateMachineGeneratorSchema>;
export type HealthDependentGenerator = z.infer<typeof HealthDependentGeneratorSchema>;
export type RampGenerator = z.infer<typeof RampGeneratorSchema>;
export type MeanRevertingNoiseGenerator = z.infer<typeof MeanRevertingNoiseGeneratorSchema>;
export type TimetableGenerator = z.infer<typeof TimetableGeneratorSchema>;
export type FirstOrderLagGenerator = z.infer<typeof FirstOrderLagGeneratorSchema>;
export type GateGenerator = z.infer<typeof GateGeneratorSchema>;
export type IntegratorGenerator = z.infer<typeof IntegratorGeneratorSchema>;
export type TransportDelayGenerator = z.infer<typeof TransportDelayGeneratorSchema>;
export type SlewRateLimiterGenerator = z.infer<typeof SlewRateLimiterGeneratorSchema>;
export type SecondOrderGenerator = z.infer<typeof SecondOrderGeneratorSchema>;
export type HysteresisRelayGenerator = z.infer<typeof HysteresisRelayGeneratorSchema>;
export type WeightedSumGenerator = z.infer<typeof WeightedSumGeneratorSchema>;
export type ExpressionGenerator = z.infer<typeof ExpressionGeneratorSchema>;
export type WaveformGenerator = z.infer<typeof WaveformGeneratorSchema>;
export type ChirpGenerator = z.infer<typeof ChirpGeneratorSchema>;
export type ImpulseGenerator = z.infer<typeof ImpulseGeneratorSchema>;

export type Lifecycle = z.infer<typeof LifecycleSchema>;
export type Fault = z.infer<typeof FaultSchema>;
export type ObservationEffectConfig = z.infer<typeof ObservationEffectSchema>;

export type AssetModel = z.infer<typeof AssetModelSchema>;
export type MemberDataType = z.infer<typeof MemberDataTypeSchema>;
export type EngineeringUnit = z.infer<typeof EngineeringUnitSchema>;
export type MemberKind = z.infer<typeof MemberKindSchema>;
export type MemberAccess = z.infer<typeof MemberAccessSchema>;
export type VariableMember = z.infer<typeof VariableMemberSchema>;
export type PropertyMember = z.infer<typeof PropertyMemberSchema>;
export type Member = z.infer<typeof MemberSchema>;
export type RuntimeBinding = z.infer<typeof RuntimeBindingSchema>;
export type BindingThreshold = z.infer<typeof BindingThresholdSchema>;
export type BindingLifecycleStage = z.infer<typeof BindingLifecycleStageSchema>;
export type BindingHealthState = z.infer<typeof BindingHealthStateSchema>;
export type BindingFaultActive = z.infer<typeof BindingFaultActiveSchema>;
export type BindingFaultCount = z.infer<typeof BindingFaultCountSchema>;
export type BindingActiveFaultCode = z.infer<typeof BindingActiveFaultCodeSchema>;
export type BindingAvailabilityState = z.infer<typeof BindingAvailabilityStateSchema>;
export type MethodArgument = z.infer<typeof MethodArgumentSchema>;
export type MethodRuntimeWrite = z.infer<typeof MethodRuntimeWriteSchema>;
export type MethodRuntimeParameterWrite = z.infer<typeof MethodRuntimeParameterWriteSchema>;
export type MethodRuntimeSetMembers = z.infer<typeof MethodRuntimeSetMembersSchema>;
export type MethodRuntimeSetParameters = z.infer<typeof MethodRuntimeSetParametersSchema>;
export type MethodRuntimeClearFaults = z.infer<typeof MethodRuntimeClearFaultsSchema>;
export type MethodRuntime = z.infer<typeof MethodRuntimeSchema>;
export type Method = z.infer<typeof MethodSchema>;

export type MemberScalar = number | string | boolean;

/** Why a runtime member write was rejected. Protocol adapters map this to their native error code. */
export type MemberWriteFailureReason =
  "not-found" | "not-writable" | "type-mismatch" | "out-of-range";

/** Outcome of a runtime member write; failures carry an actionable message and fix. */
export type MemberWriteResult =
  | { readonly success: true }
  | {
      readonly success: false;
      readonly reason: MemberWriteFailureReason;
      readonly message: string;
      readonly fix: string;
    };

export interface MethodDefinition {
  readonly description: string | undefined;
  readonly inputArguments: ReadonlyMap<string, MethodArgument>;
  readonly outputArguments: ReadonlyMap<string, MethodArgument>;
  readonly runtime: MethodRuntime | undefined;
}

export interface MemberValue {
  readonly value: MemberScalar;
  /** Simulation time in seconds. */
  readonly timestamp: number;
  readonly quality: "good" | "bad" | "uncertain";
  /** UTC epoch ms when the engine produced this value. Set on published values only. */
  readonly observedAtMs?: number | undefined;
}

export interface MemberDefinition {
  readonly kind: MemberKind;
  readonly unboundedString?: boolean;
  readonly dataType: MemberDataType;
  readonly access: MemberAccess;
  readonly unit: string | undefined;
  readonly euRange: readonly [number, number] | undefined;
  readonly enumValues?: readonly string[] | undefined;
  readonly binding?: RuntimeBinding | undefined;
}

export type AssetNodeSnapshot = Readonly<{
  id: string;
  assetType: string;
  modelNamespace: string | undefined;
  displayName: string;
  browsePath: readonly string[];
  protocolScope?: readonly ProtocolName[] | undefined;
  memberDefs: ReadonlyMap<string, MemberDefinition>;
  methodDefs: ReadonlyMap<string, MethodDefinition>;
  templateId?: string | undefined;
  members: ReadonlyMap<string, Readonly<MemberValue>>;
  parameters: Readonly<Record<string, number | string | boolean>>;
  operatingHours: number;
  lifecycleStage: string;
  activeFaults: ReadonlySet<string>;
  /** Input-port bindings (port name to its source members, summed when more than one). Absent when the asset has none. */
  inputBindings?: Readonly<Record<string, readonly ResolvedInputBinding[]>> | undefined;
  /** Resolved drawing kind and headline members. */
  display?: AssetDisplay | undefined;
}>;

export interface AssetGraphSnapshot {
  readonly assets: ReadonlyMap<string, AssetNodeSnapshot>;
}

/** A single member whose value or quality changed during a tick. */
export interface MemberChanged {
  readonly assetId: string;
  readonly memberName: string;
  readonly value: MemberScalar;
  readonly quality: "good" | "bad" | "uncertain";
  /** Frozen observation timestamp (e.g., during sensor gap). Undefined = use current simulation time. */
  readonly timestamp?: number | undefined;
  /** UTC epoch ms when the engine produced this value. Internal: never sent to the console. */
  readonly observedAtMs?: number | undefined;
}

/** Compact diff of member-level changes produced by the scheduler each tick. */
export interface AssetGraphDelta {
  readonly memberChanged: readonly MemberChanged[];
}

/**
 * Input reference for dynamic/transformer generators. Resolves to a numeric
 * value each tick via one of three mechanisms:
 * - `{ member: "name" }` — reads from another member evaluated earlier in the same tick
 * - `{ previous_member: "name" }` — reads another member's prior-tick process value
 * - `{ param: "name" }` — reads a static parameter value from the asset
 * - `{ port: "name" }` — reads a declared cross-asset input port
 * - `{ generator: { type: ... } }` — evaluates an inline nested generator
 */
export type GeneratorInput =
  | { member: string }
  | { previous_member: string }
  | { param: string }
  | { port: string }
  | { generator: GeneratorConfig };

export type MiravoTemplate = z.infer<typeof MiravoTemplateSchema>;
export type AssetAssignment = z.infer<typeof AssetAssignmentSchema>;
/** Template wiring of one input port to a member of another asset. */
export type InputBinding = z.infer<typeof InputBindingSchema>;
/** One binding of a port, or the list of bindings the port sums. */
export type InputBindings = z.infer<typeof InputBindingsSchema>;
/** An input binding with its physical direction resolved from the model; `medium` is the resolved one. */
export interface ResolvedInputBinding extends InputBinding {
  readonly flow?: PortFlow | undefined;
}
/** How an asset is shown: its headline member names. */
export interface AssetDisplay {
  readonly headline: readonly string[];
}
export type Area = z.infer<typeof AreaSchema>;
export type Line = z.infer<typeof LineSchema>;
export type Namespace = z.infer<typeof NamespaceSchema>;
export type Settings = z.infer<typeof SettingsSchema>;
export type TemplateLimits = z.infer<typeof TemplateLimitsSchema>;
export type MQTTProtocolConfig = z.infer<typeof MQTTProtocolConfigSchema>;
export type MQTTMetadataMode = z.infer<typeof MQTTMetadataModeSchema>;
export type OPCUAProtocolConfig = z.infer<typeof OPCUAProtocolConfigSchema>;
export type S7ProtocolConfig = z.infer<typeof S7ProtocolConfigSchema>;
export type ModbusProtocolConfig = z.infer<typeof ModbusProtocolConfigSchema>;
export type ProtocolName = z.infer<typeof ProtocolNameSchema>;

export type AdapterHealthSnapshot = z.infer<typeof AdapterHealthSnapshotSchema>;
export type AdapterMetrics = z.infer<typeof AdapterMetricsSchema>;
export type AvailableAdapter = z.infer<typeof AvailableAdapterSchema>;
export type ProtocolConfig = z.infer<typeof ProtocolConfigSchema>;
export type EngineMetricsSnapshot = z.infer<typeof EngineMetricsSnapshotSchema>;
export type EngineRunState = EngineMetricsSnapshot["core"]["state"];
export type EngineStateSnapshot = z.infer<typeof EngineStateSnapshotSchema>;
export type FactoryName = z.infer<typeof FactoryNameSchema>;

/**
 * A single member value stored in the UNS namespace.
 * Written by the scheduler each tick, read by protocol adapters via snapshots.
 * Quality is determined by observation effects only — faults change the plant, not the sensor.
 */
export interface UNSValue {
  readonly value: MemberScalar;
  /**
   * Deterministic simulation time in seconds (NOT wall-clock).
   * In `simulation` mode, protocol adapters map this to **sim-anchored** Unix epoch ms via `simSecondsToEpochMs`
   * — see `docs/wiki/07-protocol-adapter-timestamps.md`.
   */
  readonly timestamp: number;
  readonly quality: "good" | "bad" | "uncertain";
  /** UTC epoch ms when the engine produced this value. */
  readonly observedAtMs?: number | undefined;
  readonly metadata?:
    | {
        readonly unit?: string | undefined;
        readonly assetId?: string | undefined;
        readonly model?: string | undefined;
        /** Canonical data type (always included in MQTT payloads). */
        readonly dataType?: MemberDataType | undefined;
        /** Member access level (full metadata mode only). */
        readonly access?: MemberAccess | undefined;
        /** Engineering unit range [min, max] (full metadata mode only). */
        readonly euRange?: readonly [number, number] | undefined;
        /** Member kind: variable or property (full metadata mode only). */
        readonly kind?: MemberKind | undefined;
      }
    | undefined;
}

/** Immutable point-in-time copy of the UNS namespace, keyed by UNS path. */
export type UNSSnapshot = ReadonlyMap<string, Readonly<UNSValue>>;

/**
 * Contract for external protocol integrations (MQTT, HTTP, etc.).
 * Lifecycle: start() -> onTick()* -> stop(). Adapters subscribe to the
 * event bus "tick:complete" event and call onTick() with each snapshot.
 *
 * **Timestamps:** Any time value exposed to clients (JSON payloads, OPC UA
 * `Date` timestamps, etc.) MUST be Unix epoch milliseconds in the shared timestamp mode:
 * **sim-anchored** (`simSecondsToEpochMs` from this package) or the engine's `observedAtMs` — see
 * `docs/wiki/07-protocol-adapter-timestamps.md`. Adapters that do not surface time
 * (e.g. register-only Modbus) are exempt. Sparkplug uses actual UTC capture and
 * publication timestamps, as required by the Sparkplug specification.
 */
export interface ProtocolAdapter {
  readonly name: string;
  start(config: ProtocolConfig): Promise<void>;
  stop(): Promise<void>;
  onTick(graph: AssetGraphSnapshot): Promise<void>;
  getMetrics(): AdapterMetrics;
  /** Optional protocol-specific introspection data (e.g., Modbus register map). */
  introspect?(): Record<string, unknown>;
}

/**
 * Deterministic random number generator. Same seed always produces identical
 * sequences. Each asset gets its own forked RNG so assets are
 * statistically independent but reproducible.
 */
export interface SeededRNG {
  /** Uniform float in [0, 1). Advances internal state by 1 step. */
  next(): number;
  /** Integer in [min, max] inclusive. Throws RangeError if max < min. */
  nextInt(min: number, max: number): number;
  /** Normal distribution via Box-Muller transform. Consumes 2 RNG steps. */
  nextGaussian(mean: number, stddev: number): number;
  /** Create a deterministic child RNG. Advances parent state by 1 step. */
  fork(seed: string): SeededRNG;
  /** Identity-derived child, independent of parent draws/declaration order. */
  forkStable?(seed: string): SeededRNG;
}

/**
 * Read-only snapshot of asset state passed to generators each tick.
 * Generators use this to produce member values based on current simulation
 * state, parameters, lifecycle stage, and active faults.
 */
export interface GeneratorContext {
  /** Monotonically increasing tick counter (1-based). */
  readonly tick: number;
  /** Accumulated simulation time in seconds. */
  readonly simulationTime: number;
  /** Asset's resolved numeric parameter values (filtered from full parameters — string/bool excluded). */
  readonly parameters: Readonly<Record<string, number>>;
  /**
   * This member's value from the previous tick (undefined on first tick).
   * Sourced from previousMembers which stores OBSERVED values (after observation
   * effects), not process truth. Generators that use currentValue for continuity
   * (e.g. random-walk, mean-reverting-noise) therefore track the observed tag,
   * not the clean process value.
   */
  readonly currentValue?: MemberScalar | undefined;
  /** All member values generated so far THIS tick (for correlated generators). */
  readonly memberValues: ReadonlyMap<string, MemberScalar>;
  /**
   * Prior-tick process truth keyed by member name. When the scheduler has no
   * prior process history yet, it seeds this map from the asset's last known
   * values so `previous_member` can start from declared defaults.
   */
  readonly previousProcessValues: ReadonlyMap<string, MemberScalar>;
  /**
   * Resolved input-port values for this substep (port name to number). Bound
   * ports carry the source member's process value from the previous completed
   * substep (its bootstrapped value before that); unbound ports and a missing
   * source carry the port default.
   */
  readonly inputPorts: ReadonlyMap<string, number>;
  readonly lifecycleStage: string;
  readonly activeFaults: ReadonlySet<string>;
  /** Asset-specific RNG for deterministic noise and randomness. */
  readonly rng: SeededRNG;
  /** Elapsed seconds this tick (tickIntervalMs × timeMultiplier / 1000). */
  readonly dt: number;
}

/**
 * Produces a member value given the current simulation context.
 * Generators are per-asset (not shared) because stateful generators
 * like random-walk and state-machine hold mutable closure state.
 */
export interface Generator {
  readonly type: string;
  generate(context: GeneratorContext): MemberScalar;
}

/**
 * Options for TwinRuntime.spawn(). All fields are optional.
 */
export interface SpawnOptions {
  /** Exact asset name. Only valid when spawning a single asset. */
  readonly assetName?: string | undefined;
  /** Prefix for generated asset names. */
  readonly assetPrefix?: string | undefined;
  /** Parameter variation fraction [0, 1]. E.g., 0.1 = +/-10% randomized. */
  readonly variation?: number | undefined;
  /** UNS path prefix prepended to asset ID (e.g., "site/line"). */
  readonly unsBasePath?: string | undefined;
  /** Last UNS path segment when it differs from the id: a template's explicit id as written. */
  readonly browseName?: string | undefined;
  /** Hard parameter overrides (bypass variation). */
  readonly parameterOverrides?: Record<string, number> | undefined;
  /** Initial operating hours (triggers lifecycle advancement at spawn). */
  readonly startingHours?: number | undefined;
  /** Preventive maintenance overriding the model's `lifecycle.maintenance`. */
  readonly maintenance?: Lifecycle["maintenance"] | undefined;
  /** Owning template id. Set during template loading; absent for standalone spawns. */
  readonly templateId?: string | undefined;
  /** Protocols this asset should be exposed through. Undefined means all enabled adapters. */
  readonly protocolScope?: readonly ProtocolName[] | undefined;
  /** Input-port bindings applied to every spawned asset (port name to source asset member, or a list the port sums). */
  readonly inputBindings?: Readonly<Record<string, InputBindings>> | undefined;
  /** Label the console shows instead of the id (template `display.name`). */
  readonly displayName?: string | undefined;
}

export type SpawnCommand = z.infer<typeof SpawnCommandSchema>;
export type RemoveAssetCommand = z.infer<typeof RemoveAssetCommandSchema>;
export type SetParameterCommand = z.infer<typeof SetParameterCommandSchema>;
export type SetMemberCommand = z.infer<typeof SetMemberCommandSchema>;
export type TriggerFaultCommand = z.infer<typeof TriggerFaultCommandSchema>;
export type ClearFaultCommand = z.infer<typeof ClearFaultCommandSchema>;
export type PauseCommand = z.infer<typeof PauseCommandSchema>;
export type ResumeCommand = z.infer<typeof ResumeCommandSchema>;
export type SetSpeedCommand = z.infer<typeof SetSpeedCommandSchema>;
export type UnquarantineCommand = z.infer<typeof UnquarantineCommandSchema>;
export type InvokeMethodCommand = z.infer<typeof InvokeMethodCommandSchema>;
export type LoadTemplateCommand = z.infer<typeof LoadTemplateCommandSchema>;
export type UnloadTemplateCommand = z.infer<typeof UnloadTemplateCommandSchema>;
export type EnableAdapterCommand = z.infer<typeof EnableAdapterCommandSchema>;
export type DisableAdapterCommand = z.infer<typeof DisableAdapterCommandSchema>;
export type EngineCommand = z.infer<typeof EngineCommandSchema>;
export type CommandResult = z.infer<typeof CommandResultSchema>;

export type LoginRequest = z.infer<typeof LoginRequestSchema>;
export type LoginResponse = z.infer<typeof LoginResponseSchema>;
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequestSchema>;
export type ChangePasswordResponse = z.infer<typeof ChangePasswordResponseSchema>;
export type AuthStatusResponse = z.infer<typeof AuthStatusResponseSchema>;
export type PersistedCredential = z.infer<typeof PersistedCredentialSchema>;
export type ConsoleBootstrapResponse = z.infer<typeof ConsoleBootstrapResponseSchema>;
export type RuntimeSnapshot = z.infer<typeof RuntimeSnapshotSchema>;
/** One asset's display data inside a runtime snapshot. */
export type AssetDetailSnapshot = RuntimeSnapshot["assetDetails"][number];
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;
export type * from "./types/api-contract.ts";
export type * from "./types/integration.ts";

export type PersistedAsset = z.infer<typeof PersistedAssetSchema>;
export type PersistedTemplate = z.infer<typeof PersistedTemplateSchema>;
export type PersistedAdapter = z.infer<typeof PersistedAdapterSchema>;
export type PersistedState = z.infer<typeof PersistedStateSchema>;

export type DiscoveredModel = z.infer<typeof DiscoveredModelSchema>;
export type DiscoveredTemplate = z.infer<typeof DiscoveredTemplateSchema>;
export type ValidationIssue = z.infer<typeof ValidationIssueSchema>;
export type ValidationResult = z.infer<typeof ValidationResultSchema>;

export type SparkplugProtocolConfig = z.infer<
  typeof import("./schemas/sparkplug.ts").SparkplugProtocolConfigSchema
>;
