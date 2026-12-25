import type { Medium } from "../media.ts";
import type { AssetControls, AssetParameters } from "../schemas/controls.ts";
import type {
  EngineMetricsSnapshot,
  EngineRunState,
  EngineStateSnapshot,
  MemberChanged,
  MemberScalar,
  ProtocolName,
  RuntimeSnapshot,
} from "../types.ts";

/** A single tag in the unified admin manifest. */
export interface ManifestTag {
  readonly asset: string;
  readonly browsePath: string;
  readonly member: string;
  readonly model: string;
  readonly dataType: string;
  readonly unit?: string | undefined;
  readonly euRange?: readonly [number, number] | undefined;
  readonly access: string;
  readonly kind: "variable" | "property";
  readonly protocols: Record<string, Record<string, unknown>>;
}

/** Unified protocol manifest returned by GET /api/manifest. */
export interface Manifest {
  readonly template?: string | undefined;
  readonly generatedAt: string;
  readonly protocols: Record<string, { enabled: boolean; port?: number | undefined }>;
  readonly tags: readonly ManifestTag[];
  readonly summary: {
    readonly totalTags: number;
    readonly totalAssets: number;
    readonly enabledProtocols: readonly string[];
  };
}

/** Discriminated union of logged event types stored in the EventLog ring buffer. */
export type LoggedEvent =
  | {
      readonly id: number;
      readonly type: "fault:triggered";
      readonly assetId: string;
      readonly fault: string;
      readonly effects: Readonly<Record<string, unknown>>;
      readonly tick: number;
      readonly simulationTime: number;
      readonly timestamp: number;
    }
  | {
      readonly id: number;
      readonly type: "fault:cleared";
      readonly assetId: string;
      readonly fault: string;
      readonly tick: number;
      readonly simulationTime: number;
      readonly timestamp: number;
    }
  | {
      readonly id: number;
      readonly type: "lifecycle:changed";
      readonly assetId: string;
      readonly from: string;
      readonly to: string;
      readonly operatingHours: number;
      readonly tick: number;
      readonly simulationTime: number;
      readonly timestamp: number;
    }
  | {
      readonly id: number;
      readonly type: "asset:maintenance";
      readonly assetId: string;
      readonly from: string;
      readonly to: string;
      readonly operatingHours: number;
      readonly reason: "manual" | "scheduled";
      readonly tick: number;
      readonly simulationTime: number;
      readonly timestamp: number;
    }
  | {
      readonly id: number;
      readonly type: "asset:created";
      readonly assetId: string;
      readonly assetType: string;
      readonly browsePath: readonly string[];
      readonly tick: number;
      readonly simulationTime: number;
      readonly timestamp: number;
    }
  | {
      readonly id: number;
      readonly type: "asset:removed";
      readonly assetId: string;
      readonly tick: number;
      readonly simulationTime: number;
      readonly timestamp: number;
    }
  | {
      readonly id: number;
      readonly type: "template:loaded" | "template:unloaded";
      readonly templateId: string;
      readonly assetCount: number;
      readonly tick: number;
      readonly simulationTime: number;
      readonly timestamp: number;
    }
  | {
      readonly id: number;
      readonly type: "engine:state-changed";
      readonly from: EngineRunState;
      readonly to: EngineRunState;
      readonly tick: number;
      readonly simulationTime: number;
      readonly timestamp: number;
    }
  | {
      readonly id: number;
      readonly type: "engine:error";
      readonly context: string;
      readonly message: string;
      readonly fix?: string | undefined;
      readonly tick: number;
      readonly simulationTime: number;
      readonly timestamp: number;
    }
  | {
      readonly id: number;
      readonly type: "integration:resource";
      readonly operationId: string;
      readonly operationType: "apply" | "cleanup";
      readonly templateId: string;
      readonly targetLabel: string;
      readonly hostname: string;
      readonly phase: string;
      readonly resourceType: string;
      readonly resourceName: string;
      readonly action: string;
      readonly status: "success" | "failed";
      readonly error?: string | undefined;
      readonly tick: number;
      readonly simulationTime: number;
      readonly timestamp: number;
    }
  | {
      readonly id: number;
      readonly type: "integration:operation";
      readonly operationId: string;
      readonly operationType: "apply" | "cleanup";
      readonly templateId: string;
      readonly targetLabel: string;
      readonly hostname: string;
      readonly applied: number;
      readonly failed: number;
      readonly duration: number;
      readonly tick: number;
      readonly simulationTime: number;
      readonly timestamp: number;
    };

/**
 * Distributive Omit that works correctly over discriminated unions.
 * Standard Omit collapses unions; this preserves each variant.
 */
export type DistributiveOmit<T, K extends string> = T extends unknown ? Omit<T, K> : never;

/** Payload passed to EventLog.push — a LoggedEvent without the auto-generated fields. */
export type LoggedEventPayload = DistributiveOmit<
  LoggedEvent,
  "id" | "tick" | "simulationTime" | "timestamp"
>;

/** Discriminated domain event payloads delivered inside `runtime:event` WS messages. */
export type RuntimeEvent =
  | {
      readonly kind: "fault:triggered";
      readonly assetId: string;
      readonly fault: string;
      readonly effects: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "fault:cleared";
      readonly assetId: string;
      readonly fault: string;
    }
  | {
      readonly kind: "lifecycle:changed";
      readonly assetId: string;
      readonly from: string;
      readonly to: string;
      readonly operatingHours: number;
    }
  | {
      readonly kind: "asset:maintenance";
      readonly assetId: string;
      readonly from: string;
      readonly to: string;
      readonly operatingHours: number;
      readonly reason: "manual" | "scheduled";
    }
  | {
      readonly kind: "asset:created";
      readonly id: string;
      readonly assetType: string;
      readonly browsePath: readonly string[];
    }
  | {
      readonly kind: "asset:removed";
      readonly id: string;
    }
  | {
      readonly kind: "template:loaded" | "template:unloaded";
      readonly templateId: string;
      readonly assetCount: number;
    }
  | {
      readonly kind: "engine:state";
      readonly from: EngineRunState;
      readonly to: EngineRunState;
    }
  | {
      readonly kind: "engine:error";
      readonly context: string;
      readonly message: string;
      readonly fix?: string | undefined;
    }
  | {
      readonly kind: "adapter:enabled";
      readonly name: string;
      readonly endpoint: string;
    }
  | {
      readonly kind: "adapter:disabled";
      readonly name: string;
    };

/** Server → Client WebSocket message types. Shared between ws-hub (server) and console (client). */
export type WSMessage =
  | {
      readonly type: "runtime:snapshot";
      readonly snapshot: RuntimeSnapshot;
    }
  | {
      readonly type: "runtime:tick";
      readonly revision: number;
      readonly tick: number;
      readonly simulationTime: number;
      readonly delta: readonly Omit<MemberChanged, "observedAtMs">[];
      readonly assetCount: number;
      readonly lines: NonNullable<EngineStateSnapshot["lines"]>;
      readonly timeMultiplier: number;
      readonly metrics: {
        readonly core: {
          readonly memberValueCount: number;
          readonly quarantinedAssetCount: number;
          readonly engineErrorsCount: number;
          readonly tickOverrunsCount: number;
          readonly circuitBreakerTripsCount: number;
          readonly uptimeMs: number;
          readonly actualTicksPerSecond: number;
        };
        readonly adapters: EngineMetricsSnapshot["adapters"];
      };
    }
  | {
      readonly type: "runtime:event";
      readonly revision: number;
      readonly event: RuntimeEvent;
    }
  | {
      readonly type: "runtime:resync-required";
      readonly revision: number;
      readonly reason: string;
    };

export interface EventLogQuery {
  readonly type?: LoggedEvent["type"];
  readonly assetId?: string;
  readonly limit?: number;
  readonly cursor?: number;
}

export interface EventLogResult {
  readonly events: readonly LoggedEvent[];
  readonly nextCursor: number | null;
  readonly hasMore: boolean;
}

/** JSON-serializable asset detail for the REST API. */
export interface AssetDetail {
  readonly id: string;
  readonly assetType: string;
  readonly browsePath: readonly string[];
  readonly lifecycleStage: string;
  readonly operatingHours: number;
  readonly activeFaults: readonly string[];
  readonly isQuarantined: boolean;
  readonly parameters: AssetParameters;
  readonly controls: AssetControls;
  /** Cross-asset input ports: current value (what the next substep reads) and source binding. */
  readonly inputs: Readonly<
    Record<
      string,
      {
        value: number;
        default: number;
        unit?: string | undefined;
        /** The port's only source, or the first of a summing port's; null when unbound. */
        binding: { readonly asset: string; readonly member: string } | null;
        /** Every source the port reads, in the template's order; more than one means the value is their sum. */
        sources: readonly { readonly asset: string; readonly member: string }[];
      }
    >
  >;
  readonly members: Readonly<
    Record<
      string,
      {
        value: MemberScalar;
        quality: "good" | "bad" | "uncertain";
        timestamp: number;
        meta: {
          kind: string;
          dataType: string;
          access: string;
          unit: string | null;
          euRange: readonly [number, number] | null;
        };
      }
    >
  >;
  readonly methods: Readonly<
    Record<
      string,
      {
        description: string | null;
        inputArguments: ReadonlyArray<{
          name: string;
          dataType: string;
          description: string | null;
        }>;
        outputArguments: ReadonlyArray<{
          name: string;
          dataType: string;
          description: string | null;
        }>;
      }
    >
  >;
}

/** JSON-serializable model schema for the REST API. */
export interface ModelSchema {
  readonly name: string;
  readonly description: string | null;
  readonly parameters: Readonly<
    Record<string, { type: string; default: MemberScalar; unit?: string | undefined }>
  >;
  /** Declared input ports. Omitted by producers that do not model them (LE static export). */
  readonly inputs?:
    | Readonly<
        Record<
          string,
          { default: number; unit?: string | undefined; description?: string | undefined }
        >
      >
    | undefined;
  readonly members: Readonly<
    Record<
      string,
      {
        kind: string;
        dataType: string;
        access: string;
        unit: string | null;
        euRange: readonly [number, number] | null;
        default: number | string | boolean | null;
      }
    >
  >;
  readonly methods: Readonly<
    Record<
      string,
      {
        description: string | null;
        inputArguments: ReadonlyArray<{
          name: string;
          dataType: string;
          description: string | null;
        }>;
        outputArguments: ReadonlyArray<{
          name: string;
          dataType: string;
          description: string | null;
        }>;
      }
    >
  >;
  readonly faults: readonly string[];
  readonly lifecycle: { stages: readonly string[]; totalHours: number } | null;
}

/** A template loaded into the factory. Identity is the template id; it loads at most once. */
export interface LoadedTemplate {
  readonly templateId: string;
  readonly templateName: string;
  /** Entry file path, used to reload the template after a restart. */
  readonly templatePath: string;
  /** SHA-256 of the template entry YAML body for persistence provenance. */
  readonly entryHash?: string | undefined;
  readonly assetIds: string[];
  readonly models: readonly string[];
  readonly areas: readonly { readonly name: string; readonly lines: readonly string[] }[];
  /** Physical connections the template declares beyond its input bindings. */
  readonly pipes: readonly {
    readonly from: string;
    readonly to: string;
    readonly medium: Medium;
  }[];
  /**
   * Every physical connection among the template's live assets, in flow direction, each from, to
   * and medium once. Recomputed on every read, like `assetIds`.
   */
  readonly connections: readonly PlantConnection[];
}

/**
 * One physical connection of a plant. `bound`: an input port with a `flow` that the simulation
 * reads, so the consumer responds to the source. `declared`: a template `pipes` entry, drawn but
 * not simulated; never show it as flowing.
 */
export interface PlantConnection {
  readonly from: string;
  readonly to: string;
  readonly medium: Medium;
  readonly kind: "bound" | "declared";
}

/** Source layer for a template bundle discovered by the content catalog. */
export const TemplateBundleSource = {
  Cwd: "cwd",
  Personal: "personal",
  Namespace: "namespace",
  Builtin: "builtin",
} as const;

export type TemplateBundleSource = (typeof TemplateBundleSource)[keyof typeof TemplateBundleSource];

/** Template bundle folder metadata for catalog listings. */
export interface TemplateBundleSummary {
  readonly id: string;
  readonly source: TemplateBundleSource;
  readonly path: string;
  readonly description?: string | undefined;
  readonly models: readonly string[];
  readonly modelCount: number;
}

/** Resolved runnable template bundle entry point. */
export interface ResolvedTemplateBundle {
  readonly id: string;
  readonly source: TemplateBundleSource;
  readonly bundleRoot: string;
  readonly entryPath: string;
}

export interface ResolvedModelPath {
  readonly path: string;
  readonly source: "sibling" | "builtin";
}

/** Asset model metadata scoped to one template bundle. */
export interface ModelSummary {
  readonly bundleId: string;
  readonly source: TemplateBundleSource;
  readonly path: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly memberCount: number;
  readonly methodCount: number;
  readonly faultCount: number;
  readonly hasLifecycle: boolean;
  readonly lifecycleStageCount: number;
}

/** Template metadata for the catalog endpoint. */
export interface CatalogTemplate {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly category: string;
  readonly models: readonly string[];
  readonly assetCount: number;
  readonly memberCount: number;
  readonly source: string;
}

/** Model metadata for the catalog models endpoint. */
export interface CatalogModel {
  readonly name: string;
  readonly description: string | null;
  readonly memberCount: number;
  readonly methodCount: number;
  readonly faultCount: number;
  readonly hasLifecycle: boolean;
  readonly lifecycleStageCount: number;
  readonly source: string;
}

/** Asset assignment within a template topology. */
export interface CatalogTemplateAssetAssignment {
  readonly model: string;
  readonly count: number;
  readonly variation: number;
  readonly parameters?: Readonly<Record<string, number>> | undefined;
  readonly protocol_scope?: readonly ProtocolName[] | undefined;
}

/** Production line within a template topology. */
export interface CatalogTemplateLine {
  readonly name: string;
  readonly assets: readonly CatalogTemplateAssetAssignment[];
  readonly protocol_scope?: readonly ProtocolName[] | undefined;
}

/** Area within a template topology. */
export interface CatalogTemplateArea {
  readonly name: string;
  readonly lines: readonly CatalogTemplateLine[];
  readonly protocol_scope?: readonly ProtocolName[] | undefined;
}

/** Extended template metadata with topology for the detail endpoint. */
export interface CatalogTemplateDetail extends CatalogTemplate {
  readonly topology: readonly CatalogTemplateArea[];
  readonly namespace?:
    | {
        readonly enterprise?: string | undefined;
        readonly site?: string | undefined;
        readonly prefix?: string | undefined;
      }
    | undefined;
  readonly settings?:
    | {
        readonly tickIntervalMs?: number | undefined;
        readonly timeMultiplier?: number | undefined;
        readonly limits?:
          | {
              readonly maxMembersPerModel?: number | undefined;
              readonly maxAssetCount?: number | undefined;
            }
          | undefined;
      }
    | undefined;
}
