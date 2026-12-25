import { z } from "zod";
import {
  DEFAULT_MODBUS_PORT,
  DEFAULT_OPCUA_PORT,
  DEFAULT_S7_PORT,
  IDENTIFIER_REGEX,
  MAX_ASSET_COUNT,
  MAX_CONFIGURABLE_ASSET_COUNT,
  MAX_CONFIGURABLE_MEMBERS_PER_MODEL,
  MAX_MEMBERS_PER_MODEL,
  MIN_TICK_INTERVAL_MS,
} from "../constants.ts";
import { LifecycleMaintenanceSchema } from "./asset-model.ts";
import { MediumSchema } from "./floor-enums.ts";
import {
  checkPlantFlowStations,
  MinorStopsSchema,
  PlantFlowSchema,
  plantFlowStationIds,
} from "./plant-flow.ts";
import { SparkplugTemplateProtocolConfigSchema } from "./sparkplug.ts";

const UNS_PATH_IDENTIFIER_MESSAGE =
  "Must be 1-64 chars and contain only letters, numbers, underscores, or hyphens.";

/** Supported protocol names for scoping. */
const ProtocolNameSchema = z.enum(["mqtt", "opcua", "modbus", "sparkplug", "s7"]);

/**
 * Optional protocol scope override. When set, only the listed protocols apply
 * at this level. Resolution is nearest-scope-wins: asset → line → area → global.
 */
const ProtocolScopeSchema = z.array(ProtocolNameSchema).min(1);

/** Binds one input port of the spawned asset to a member of another asset in this template. */
const InputBindingSchema = z
  .object({
    /** Explicit `id` of the source assignment (the same ids flow stations use). */
    asset: z.string().regex(IDENTIFIER_REGEX, UNS_PATH_IDENTIFIER_MESSAGE),
    member: z.string().regex(IDENTIFIER_REGEX, UNS_PATH_IDENTIFIER_MESSAGE),
    /** Medium of the pipe this binding draws; overrides the model input's medium. */
    medium: MediumSchema.optional(),
    /** `false`: in this plant the binding is data only and draws no pipe, whatever the model input says. */
    pipe: z.literal(false).optional(),
  })
  .strict();

/**
 * One binding, or 2-64 bindings whose numeric values the port sums each substep (a main meter
 * reading its sub-meters).
 */
const InputBindingsSchema = z.union([
  InputBindingSchema,
  z.array(InputBindingSchema).min(2).max(64),
]);

/** The bindings of one port as a list: a single binding is a list of one. */
function bindingList<T>(bindings: T | readonly T[]): readonly T[] {
  return Array.isArray(bindings) ? bindings : [bindings as T];
}

/** Physical connection the simulation does not bind: a pipe between two explicit asset ids. */
const PipeSchema = z
  .object({
    from: z.string().regex(IDENTIFIER_REGEX, UNS_PATH_IDENTIFIER_MESSAGE),
    to: z.string().regex(IDENTIFIER_REGEX, UNS_PATH_IDENTIFIER_MESSAGE),
    medium: MediumSchema,
  })
  .strict();

/** Which model to spawn, how many, and with what parameter variation/overrides. */
const AssetAssignmentSchema = z
  .object({
    model: z.string().min(1),
    id: z.string().regex(IDENTIFIER_REGEX, UNS_PATH_IDENTIFIER_MESSAGE).optional(),
    count: z.number().int().positive().default(1),
    /** Parameter variation fraction [0, 1]. E.g., 0.1 = +/-10%. */
    variation: z.number().min(0).max(1).default(0),
    /** Runtime parameter overrides. Numeric-only because generator math is numeric. */
    parameters: z.record(z.string(), z.number()).optional(),
    /**
     * Cross-asset input bindings: model input port -> source asset member, or a list of them
     * that the port sums. With count > 1 every spawned asset gets the same bindings.
     */
    inputs: z
      .record(z.string().regex(IDENTIFIER_REGEX, UNS_PATH_IDENTIFIER_MESSAGE), InputBindingsSchema)
      .optional(),
    /**
     * How the console shows these assets: `name` is the label people read (needs an explicit
     * `id`).
     */
    display: z
      .object({
        name: z.string().trim().min(1).max(80),
      })
      .strict()
      .optional(),
    /** Initial operating hours for spawned assets. Advances lifecycle at spawn time. */
    starting_hours: z.number().nonnegative().optional(),
    /** Preventive maintenance for these assets, overriding the model's `lifecycle.maintenance`. */
    maintenance: LifecycleMaintenanceSchema.optional(),
    /** Protocol scope override for assets spawned from this assignment. */
    protocol_scope: ProtocolScopeSchema.optional(),
  })
  .strict();

const StationSchema = z
  .object({
    asset: z.string().min(1),
    ideal_cycle_s: z.number().positive(),
    scrap_rate: z.number().min(0).max(1).default(0),
    /** Part-to-part cycle spread: each part takes ideal × (1 + |N(0, cycle_cv)|), never faster. 0 turns it off. */
    cycle_cv: z.number().min(0).max(0.5).default(0.02),
    minor_stops: MinorStopsSchema.optional(),
    buffer_after: z
      .object({
        capacity: z.number().int().positive(),
        initial: z.number().int().nonnegative().default(0),
      })
      .strict()
      .refine((b) => b.initial <= b.capacity, "Reduce initial to buffer capacity.")
      .optional(),
  })
  .strict();
const FlowSchema = z
  .object({
    source: z.literal("unlimited"),
    stations: z.array(StationSchema).min(1),
  })
  .strict();
const DaySchema = z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
const ClockSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM (00:00–23:59).");
const ShiftsSchema = z
  .object({
    start: z
      .string()
      .regex(
        /^(mon|tue|wed|thu|fri|sat|sun) ([01]\d|2[0-3]):[0-5]\d$/,
        "Use <day> HH:MM, e.g. mon 06:00.",
      )
      .default("mon 06:00"),
    timezone_offset_h: z.number().min(-14).max(14).default(0),
    pattern: z
      .array(
        z
          .object({
            days: z.array(DaySchema).min(1),
            start: ClockSchema,
            end: ClockSchema,
            breaks: z
              .array(z.object({ start: ClockSchema, minutes: z.number().positive() }).strict())
              .default([]),
          })
          .strict(),
      )
      .min(1),
    changeovers: z
      .array(
        z
          .object({
            every_parts: z.number().int().positive(),
            minutes: z.number().positive(),
            station: z.string().min(1),
            /** Station members that restart from their initial value, e.g. `tool_wear_pct` on a tool change. */
            resets: z.array(z.string().min(1)).optional(),
          })
          .strict(),
      )
      .default([]),
  })
  .strict();

/** A production line containing one or more asset assignments. */
const LineSchema = z
  .object({
    name: z.string().regex(IDENTIFIER_REGEX, UNS_PATH_IDENTIFIER_MESSAGE),
    assets: z.array(AssetAssignmentSchema).min(1),
    flow: FlowSchema.optional(),
    /** Protocol scope override for all assets in this line. */
    protocol_scope: ProtocolScopeSchema.optional(),
  })
  .strict();

/** A factory area containing one or more production lines. */
const AreaSchema = z
  .object({
    name: z.string().regex(IDENTIFIER_REGEX, UNS_PATH_IDENTIFIER_MESSAGE),
    lines: z.array(LineSchema).min(1),
    /** Protocol scope override for all assets in this area. */
    protocol_scope: ProtocolScopeSchema.optional(),
  })
  .strict();

/** ISA-95 hierarchy: paths are enterprise/site/area/line/asset/member. */
const ISA95NamespaceSchema = z
  .object({
    enterprise: z.string().regex(IDENTIFIER_REGEX, UNS_PATH_IDENTIFIER_MESSAGE),
    site: z.string().regex(IDENTIFIER_REGEX, UNS_PATH_IDENTIFIER_MESSAGE),
  })
  .strict();

/** Flat namespace: paths are prefix/area/line/asset/member. */
const FlatNamespaceSchema = z
  .object({
    prefix: z.string().regex(IDENTIFIER_REGEX, UNS_PATH_IDENTIFIER_MESSAGE),
  })
  .strict();

/** UNS namespace structure: either ISA-95 hierarchy or flat prefix. */
const NamespaceSchema = z.union([ISA95NamespaceSchema, FlatNamespaceSchema]);

/** Exponential-backoff reconnect policy for the MQTT adapter. */
const MQTTReconnectSchema = z
  .object({
    /** Maximum reconnect attempts. 0 = unlimited. @default 0 */
    maxAttempts: z.number().int().min(0).default(0),
    /** Delay before the first reconnect attempt (ms). @default 1000 */
    initialDelayMs: z.number().int().positive().default(1_000),
    /** Cap on backoff delay regardless of attempt count (ms). @default 30000 */
    maxDelayMs: z.number().int().positive().default(30_000),
  })
  .strict();

/** Report By Exception: only publish values that changed beyond a deadband threshold. */
const MQTTRBESchema = z
  .object({
    /** Enable RBE filtering. @default false */
    enabled: z.boolean().default(false),
    /** Absolute deadband — numeric values must change by more than this to publish. @default 0 */
    deadband: z.number().nonnegative().default(0),
  })
  .strict();

/** Controls how much metadata is included in published MQTT payloads. */
const MQTTMetadataModeSchema = z.enum(["base", "full"]);

const MQTTProtocolConfigFieldsSchema = z.object({
  embedded: z.boolean().default(true),
  port: z.number().int().min(0).max(65535).default(1883),
  /** Embedded broker bind host. Use 0.0.0.0 to expose beyond this machine. @default "127.0.0.1" */
  host: z.string().default("127.0.0.1"),
  external: z.string().optional(),
  /** Publish member values retained so late subscribers get the last value of every tag. @default true */
  retain: z.boolean().default(true),
  /** Credentials for external broker authentication. Ignored when embedded. */
  username: z.string().optional(),
  /** Credentials for external broker authentication. Ignored when embedded. */
  password: z.string().optional(),
  /** When set, the adapter reconnects automatically on disconnect. */
  reconnect: MQTTReconnectSchema.optional(),
  /** Report By Exception filtering. Reduces traffic by skipping unchanged values. */
  rbe: MQTTRBESchema.optional(),
  /** Payload metadata level: "base" includes dataType, "full" adds access/euRange/kind. @default "base" */
  metadata: MQTTMetadataModeSchema.default("base"),
  /** Wire format: "envelope" publishes the JSON object (value, timestamp, quality, ...), "plain" publishes only the value as UTF-8 text (`42.5`, `true`, `running`). Plain drops timestamp, quality and metadata, so `metadata` has no effect. @default "envelope" */
  payload: z.enum(["envelope", "plain"]).default("envelope"),
  /** Max messages per embedded drain cycle. Higher = more throughput, more GC pressure. @default 16384 */
  drain_budget: z.number().int().min(512).max(65536).optional(),
  /** Synchronous publishes before yielding to the event loop. @default 2048 */
  batch_size: z.number().int().min(64).max(16384).optional(),
  /** Aedes internal message-processing concurrency. @default 500 */
  broker_concurrency: z.number().int().min(10).max(5000).optional(),
});

function refineMQTTProtocolConfig(
  schema: z.ZodObject<
    typeof MQTTProtocolConfigFieldsSchema.shape,
    z.core.$loose | z.core.$strip | z.core.$strict
  >,
) {
  return schema
    .refine((data) => !(data.embedded && data.external), {
      message:
        "Cannot use both 'embedded: true' and 'external' URL. " +
        "Set 'embedded: false' when using an external broker.",
    })
    .refine((data) => !data.password || data.username, {
      message: "Cannot set 'password' without 'username'.",
    });
}

/**
 * Clock behind published OPC UA and MQTT timestamps: `simulation` follows simulated time,
 * `wall-clock` publishes the UTC time the engine produced each value.
 */
const TimestampModeSchema = z.enum(["simulation", "wall-clock"]);

/** MQTT broker configuration. Embedded and external are mutually exclusive. Lenient: adapters parse runtime config that carries extra keys. */
const MQTTProtocolConfigSchema = refineMQTTProtocolConfig(MQTTProtocolConfigFieldsSchema);

/** OPC UA server configuration (tuning only — enable/disable is CLI-driven). */
const OPCUAProtocolConfigSchema = z
  .object({
    port: z.number().int().min(0).max(65535).default(DEFAULT_OPCUA_PORT),
    host: z.string().default("127.0.0.1"),
    security: z.enum(["none"]).default("none"),
    buildInfo: z
      .object({
        productName: z.string().default("Miravo"),
      })
      .strict()
      .optional(),
    /** Max address space writes per drain cycle. Higher = more throughput per tick. @default 8192 */
    write_budget: z.number().int().min(512).max(65536).optional(),
    /** Alias of `settings.timestamp_mode`; it applies to MQTT too. */
    source_timestamp_mode: TimestampModeSchema.optional(),
  })
  .strict();

/** Modbus TCP server configuration (tuning only — enable/disable is CLI-driven). */
const ModbusProtocolConfigSchema = z
  .object({
    /** TCP port. Default 1502. Use 502 explicitly when standard Modbus/TCP port binding is required. */
    port: z.number().int().min(0).max(65535).default(DEFAULT_MODBUS_PORT),
    host: z.string().default("127.0.0.1"),
  })
  .strict();

/** Classic S7 server; use port 102 explicitly when required by the client. */
const S7ProtocolConfigSchema = z
  .object({
    port: z.number().int().min(0).max(65535).default(DEFAULT_S7_PORT),
    host: z.string().trim().min(1).default("127.0.0.1"),
  })
  .strict();

/** Available protocol adapters. */
const ProtocolsConfigSchema = z
  .object({
    mqtt: refineMQTTProtocolConfig(MQTTProtocolConfigFieldsSchema.strict()).optional(),
    opcua: OPCUAProtocolConfigSchema.optional(),
    modbus: ModbusProtocolConfigSchema.optional(),
    s7: S7ProtocolConfigSchema.optional(),
    sparkplug: SparkplugTemplateProtocolConfigSchema.optional(),
  })
  .strict();

/** Template-local validation limits for large stress fixtures. */
const TemplateLimitsSchema = z
  .object({
    /** Maximum members allowed in a referenced asset model. @default 1000 */
    max_members_per_model: z
      .number()
      .int()
      .positive()
      .max(MAX_CONFIGURABLE_MEMBERS_PER_MODEL)
      .default(MAX_MEMBERS_PER_MODEL),
    /** Maximum assets allowed in a single asset assignment and warning threshold for total assets. @default 10000 */
    max_asset_count: z
      .number()
      .int()
      .positive()
      .max(MAX_CONFIGURABLE_ASSET_COUNT)
      .default(MAX_ASSET_COUNT),
  })
  .strict();

/** Simulation runtime settings: tick rate, time scaling, and RNG seed. */
const SettingsSchema = z
  .object({
    tick_interval_ms: z.number().int().min(MIN_TICK_INTERVAL_MS).default(1000),
    max_step_s: z.number().positive().default(1),
    max_substeps: z.number().int().min(1).default(60),
    /** Sim-time / wall-time ratio. 60 = 1 min wall-clock = 1 hour sim-time. */
    time_multiplier: z.number().positive().max(1000).default(1),
    /**
     * Master switch for random faults. When false, fault triggers without a `condition`
     * (pure rate or lifecycle-stage triggers) never fire on their own for this template's assets.
     * Conditional triggers and `miravo inject` keep working.
     */
    random_faults: z.boolean().default(true),
    /**
     * Clock for OPC UA and MQTT timestamps, `simulation` when omitted. Deliberately no Zod default:
     * restore must tell "not set" from an explicit `simulation`.
     */
    timestamp_mode: TimestampModeSchema.optional(),
    /** Optional seed for deterministic simulations. Omit for random behavior. */
    seed: z.number().int().optional(),
    /**
     * Overrun threshold as a multiplier of tick_interval_ms.
     * A tick is flagged as an overrun when its wall-clock duration exceeds
     * `tick_interval_ms × this`. Increase for large deployments (5 000+ assets).
     * @default 1.5
     */
    overrun_threshold_multiplier: z.number().min(1).max(10).optional(),
    /** Validation/resource limits for high-cardinality templates. */
    limits: TemplateLimitsSchema.optional(),
  })
  .strict();

/** Root schema for .miravo.yaml files. Defines deployment topology and runtime settings. */
const MiravoTemplateSchema = z
  .object({
    kind: z.literal("MiravoTemplate"),
    version: z.literal("1"),
    name: z.string().min(1),
    description: z.string().optional(),
    namespace: NamespaceSchema.optional(),
    areas: z.array(AreaSchema).min(1),
    pipes: z.array(PipeSchema).optional(),
    protocols: ProtocolsConfigSchema.optional(),
    shifts: ShiftsSchema.optional(),
    /** Material flows across areas and lines, with lots (opt-in; line `flow` stays as it is). */
    flows: z.array(PlantFlowSchema).optional(),
    settings: SettingsSchema.optional(),
  })
  .strict()
  .superRefine((template, ctx) => {
    const mode = template.settings?.timestamp_mode;
    const alias = template.protocols?.opcua?.source_timestamp_mode;
    if (mode !== undefined && alias !== undefined && mode !== alias) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["settings", "timestamp_mode"],
        message: `settings.timestamp_mode '${mode}' conflicts with protocols.opcua.source_timestamp_mode '${alias}'. Fix: keep settings.timestamp_mode, which covers OPC UA and MQTT, and remove protocols.opcua.source_timestamp_mode.`,
      });
    }
    const ids = new Set<string>();
    const stations = new Set<string>();
    template.areas.forEach((area, areaIndex) => {
      area.lines.forEach((line, lineIndex) => {
        const linePath = ["areas", areaIndex, "lines", lineIndex];
        line.assets.forEach((assignment, assetIndex) => {
          if (assignment.id && (assignment.count !== 1 || ids.has(assignment.id))) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [...linePath, "assets", assetIndex],
              message: `Assignment id '${assignment.id}' must be unique with count: 1. Fix: use a unique id and count: 1.`,
            });
          }
          if (assignment.display?.name !== undefined && !assignment.id) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [...linePath, "assets", assetIndex, "display", "name"],
              message: `display.name '${assignment.display.name}' names one asset. Fix: give this assignment an explicit id with count: 1.`,
            });
          }
          if (assignment.id) ids.add(assignment.id);
        });
        const flow = line.flow;
        (flow?.stations ?? []).forEach((station, stationIndex) => {
          const stationPath = [...linePath, "flow", "stations", stationIndex];
          const assignment = line.assets.find((a) => a.id === station.asset);
          if (!assignment || assignment.count !== 1 || stations.has(station.asset)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [...stationPath, "asset"],
              message: `Invalid station '${station.asset}'. Fix: reference a unique assignment id with count: 1 in this same line.`,
            });
          }
          stations.add(station.asset);
          if (flow && stationIndex < flow.stations.length - 1 && !station.buffer_after) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: stationPath,
              message: `Station '${station.asset}' needs buffer_after. Fix: add buffer_after: { capacity: 1 }.`,
            });
          }
        });
      });
    });
    const pipeKeys = new Set<string>();
    (template.pipes ?? []).forEach((pipe, pipeIndex) => {
      const idList = [...ids].join(", ") || "(none: give the assets an explicit id)";
      for (const end of ["from", "to"] as const) {
        if (!ids.has(pipe[end])) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["pipes", pipeIndex, end],
            message: `pipes[${pipeIndex}].${end} '${pipe[end]}' is not an asset id in this template. Fix: use an explicit id with count: 1. Ids: ${idList}.`,
          });
        }
      }
      if (pipe.from === pipe.to) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["pipes", pipeIndex, "to"],
          message: `pipes[${pipeIndex}] joins '${pipe.from}' to itself. Fix: set 'to' to a different asset id.`,
        });
      }
      const key = `${pipe.from}\u0000${pipe.to}\u0000${pipe.medium}`;
      if (pipeKeys.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["pipes", pipeIndex],
          message: `pipes[${pipeIndex}] repeats ${pipe.from} -> ${pipe.to} (${pipe.medium}). Fix: remove the duplicate entry.`,
        });
      }
      pipeKeys.add(key);
    });
    checkPlantFlowStations(template, ids, stations, ctx);
    for (const id of plantFlowStationIds(template.flows?.filter((flow) => flow.serials)))
      stations.add(id);
    for (const rule of template.shifts?.changeovers ?? []) {
      if (!stations.has(rule.station))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Unknown changeover station '${rule.station}'. Fix: reference a line or serial flow station id.`,
        });
    }
    const maxAssetCount = template.settings?.limits?.max_asset_count ?? MAX_ASSET_COUNT;
    for (let areaIndex = 0; areaIndex < template.areas.length; areaIndex++) {
      const area = template.areas[areaIndex];
      if (!area) continue;
      for (let lineIndex = 0; lineIndex < area.lines.length; lineIndex++) {
        const line = area.lines[lineIndex];
        if (!line) continue;
        for (let assetIndex = 0; assetIndex < line.assets.length; assetIndex++) {
          const assignment = line.assets[assetIndex];
          if (!assignment || assignment.count <= maxAssetCount) continue;

          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["areas", areaIndex, "lines", lineIndex, "assets", assetIndex, "count"],
            message: `Asset assignment count must be at most ${maxAssetCount}. Fix: reduce count or set settings.limits.max_asset_count higher.`,
          });
        }
      }
    }
  });

function resolveTemplateLimits(template: {
  readonly settings?:
    | {
        readonly limits?:
          | {
              readonly max_members_per_model?: number | undefined;
              readonly max_asset_count?: number | undefined;
            }
          | undefined;
      }
    | undefined;
}): {
  readonly maxMembersPerModel: number;
  readonly maxAssetCount: number;
} {
  return {
    maxMembersPerModel: template.settings?.limits?.max_members_per_model ?? MAX_MEMBERS_PER_MODEL,
    maxAssetCount: template.settings?.limits?.max_asset_count ?? MAX_ASSET_COUNT,
  };
}

export {
  AreaSchema,
  AssetAssignmentSchema,
  bindingList,
  FlatNamespaceSchema,
  InputBindingSchema,
  InputBindingsSchema,
  ISA95NamespaceSchema,
  LineSchema,
  MiravoTemplateSchema,
  ModbusProtocolConfigSchema,
  MQTTMetadataModeSchema,
  MQTTProtocolConfigSchema,
  MQTTRBESchema,
  MQTTReconnectSchema,
  NamespaceSchema,
  OPCUAProtocolConfigSchema,
  ProtocolNameSchema,
  ProtocolScopeSchema,
  ProtocolsConfigSchema,
  resolveTemplateLimits,
  S7ProtocolConfigSchema,
  SettingsSchema,
  TemplateLimitsSchema,
  TimestampModeSchema,
};
