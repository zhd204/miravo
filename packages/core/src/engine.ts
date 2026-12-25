import type {
  AssetDetail,
  AssetDetailSnapshot,
  AvailableAdapter,
  CommandResult,
  EngineCommand,
  LoadedTemplate,
  Manifest,
  MemberScalar,
  ModelSchema,
  PersistedAdapter,
} from "@miravo/shared";
import {
  DEFAULT_TICK_INTERVAL_MS,
  DEFAULT_TIME_MULTIPLIER,
  FactoryNameSchema,
  MiravoError,
} from "@miravo/shared";
import {
  type AdapterFactory,
  type AdapterRegistryEntry,
  createAdapterManager,
  type RegisteredAdapter,
} from "./adapter-manager.ts";
import { AssetGraph } from "./asset-graph.ts";
import { AssetRuntime } from "./asset-runtime.ts";
import { type CommandExecutorDeps, executeCommand } from "./command-executor.ts";
import { resolveMiravoHome } from "./content/content-catalog.ts";
import {
  type EngineAdapterMetrics,
  type EngineCoreMetrics,
  type EngineMetricsSnapshot,
  type EngineStateSnapshot,
  type FleetMetrics,
  getAssetDetail,
  getAssetDetails,
  getEventLog,
  getMetrics,
  getModelSchema,
  getState,
} from "./engine-introspection.ts";
import type { EventBus, MiravoEvents } from "./event-bus.ts";
import { createEventBus } from "./event-bus.ts";
import type { EventLogQuery, EventLogResult } from "./event-log.ts";
import { EventLog } from "./event-log.ts";
import { FaultEngine } from "./fault-engine.ts";
import { LifecycleEngine } from "./lifecycle.ts";
import type { LineSummary } from "./line/runtime.ts";
import { invokeMethod, type MethodInvocationResult } from "./method-invoker.ts";
import { createSeededRNG } from "./rng.ts";
import { Scheduler } from "./scheduler.ts";
import { restoreConfig } from "./secret-config.ts";
import { createStatePersistence, type StatePersistence } from "./state-persistence.ts";
import { type TemplateLoaderFn, TemplateRegistry } from "./template-registry.ts";

interface PersistenceOptions {
  /** Enable state persistence (default: true). */
  readonly enabled?: boolean;
  /** Directory to store state files (default: ~/.miravo/state). */
  readonly stateDir?: string;
  /** Reset state on start — ignore any existing snapshot (default: false). */
  readonly resetOnStart?: boolean;
  /** Skip loading any existing snapshot on start. */
  readonly skipLoad?: boolean;
  /** Skip all persistence writes for this engine asset. */
  readonly skipSave?: boolean;
  /** Register a model by name before restoring an asset if it is missing. */
  readonly ensureModelRegistered?: (modelName: string) => Promise<void> | void;
}

interface EngineOptions {
  readonly factoryName: string;
  readonly seed?: number;
  readonly tickIntervalMs?: number;
  readonly timeMultiplier?: number;
  /** Pause the engine when simulated time reaches exactly this many seconds. */
  readonly pauseAtSimulationSeconds?: number;
  readonly maxStepS?: number | undefined;
  readonly maxSubsteps?: number | undefined;
  /**
   * Hard ceiling enforced by `TwinRuntime.spawn`. Defaults to the system-wide
   * `MAX_CONFIGURABLE_TWIN_COUNT` when invoked from the CLI; tests may pass a
   * smaller value. Per-template caps are enforced at template-validation time
   * via `settings.limits.max_asset_count` and are independent of this ceiling.
   */
  readonly maxAssetCount?: number;
  /**
   * Overrun threshold multiplier (default 1.5). A tick is flagged when its
   * wall-clock duration exceeds `tickIntervalMs × this`. Raise for large
   * deployments where generator evaluation legitimately takes longer.
   */
  readonly overrunThresholdMultiplier?: number | undefined;
  /** UTC clock in epoch ms used to stamp values. Tests inject it. @default Date.now */
  readonly nowEpochMs?: (() => number) | undefined;
  readonly templateMetadata?: {
    readonly name: string;
    readonly path: string;
  };
  /**
   * Optional startup hook invoked after persistence restore/reset logic but
   * before the scheduler starts ticking. Use this to reconcile runtime
   * services (for example protocol adapters) against the final boot intent.
   */
  readonly beforeRun?:
    | ((context: {
        readonly restoredFromPersistence: boolean;
        /** Adapter names that were explicitly saved as disabled in the previous session. */
        readonly persistedDisabledAdapters: ReadonlySet<string>;
        /** Adapter names saved as enabled whose restore failed (for example a missing secret). */
        readonly failedAdapterRestores: ReadonlySet<string>;
      }) => Promise<void> | void)
    | undefined;
  /** Invocation-only configuration changes, applied before any persisted adapter binds. */
  readonly adapterRestoreConfig?: (
    name: string,
    config: Record<string, unknown>,
  ) => Record<string, unknown>;
  readonly persistence?: PersistenceOptions;
}

/** Public surface of a running Miravo engine. */
interface Engine {
  readonly bus: EventBus;
  readonly eventLog: EventLog;
  readonly runtime: AssetRuntime;
  readonly scheduler: Scheduler;
  readonly graph: AssetGraph;
  start(): Promise<void>;
  /** Return current core, fleet, and adapter health/performance counters. */
  getMetrics(): EngineMetricsSnapshot;
  /** Return a structural snapshot of models, assets, and config. */
  getState(): EngineStateSnapshot;
  /** Return a JSON-serializable detail view of a single asset, or undefined if not found. */
  getAssetDetail(id: string): AssetDetail | undefined;
  /** Return display data (name, member values, input bindings) for every asset. */
  getAssetDetails(): AssetDetailSnapshot[];
  /** Return station state, counts and buffer levels per line (the `lines` of getState()). */
  getLines(): readonly LineSummary[];
  /** Return the current simulation speed multiplier. */
  getTimeMultiplier(): number;
  /** Return a JSON-serializable model schema, or undefined if not found. */
  getModelSchema(name: string): ModelSchema | undefined;
  /** Return paginated events from the event log. */
  getEventLog(query?: EventLogQuery): EventLogResult;
  /** Return every loaded template with its live asset IDs. */
  getLoadedTemplates(): readonly LoadedTemplate[];
  /**
   * Execute a mutation command against the engine. All state changes
   * (spawn, remove, faults, pause, resume, speed) go through this method.
   * Returns a result indicating success or failure with an actionable message.
   * Never throws — validation errors are returned as `{ success: false }`.
   */
  execute(command: EngineCommand): Promise<CommandResult>;
  invokeMethod(
    assetId: string,
    methodName: string,
    argumentsMap?: Readonly<Record<string, MemberScalar>>,
  ): MethodInvocationResult;
  /** Register a protocol adapter so engine.stop() automatically drains it. */
  registerAdapter(adapter: import("@miravo/shared").ProtocolAdapter): void;
  /** Register an available adapter with its factory and default config. Does NOT start it. */
  registerAvailableAdapter(
    name: string,
    factory: AdapterFactory,
    defaultConfig: Record<string, unknown>,
  ): void;
  /** Enable an adapter. Pass null config to use registered boot defaults instead of retained edits. */
  enableAdapter(
    name: string,
    config?: Record<string, unknown> | null,
    reconfigure?: boolean,
  ): Promise<CommandResult>;
  /** Disable (stop) a running adapter at runtime. */
  disableAdapter(name: string): Promise<CommandResult>;
  /** Return available adapter list for /state endpoint. */
  getAvailableAdapters(): readonly AvailableAdapter[];
  /** Return protocol-specific introspection data for a named adapter, or null. */
  getAdapterIntrospection(name: string): Record<string, unknown> | null;
  /** Return a unified protocol manifest joining all tags with their protocol addresses. */
  getManifest(): Manifest;
  /** Set an external template loader to enable the loadTemplate command. */
  setTemplateLoader(loader: TemplateLoaderFn): void;
  stop(reason?: string): Promise<void>;
}

/**
 * Create and wire all core engine components: event bus, asset graph, RNG,
 * lifecycle engine, fault engine, asset runtime, and tick scheduler.
 *
 * The returned engine is not started — call start() to begin the tick loop.
 * Use stop(reason?) to halt the scheduler and emit "engine:stopped".
 *
 * @param options - Seed for deterministic RNG, tick interval, time multiplier.
 *   Defaults: seed=Date.now(), tickIntervalMs=1000, timeMultiplier=1.
 */
function createEngine(options: EngineOptions): Engine {
  const nameParsed = FactoryNameSchema.safeParse(options.factoryName);
  if (!nameParsed.success) {
    throw new MiravoError(
      `Invalid factory name "${options.factoryName}".`,
      "Use lowercase letters, numbers, and hyphens only (for example: north-plant).",
    );
  }

  const factoryName = nameParsed.data;
  const seed = options?.seed ?? Date.now();
  const tickIntervalMs = options?.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
  const timeMultiplier = options?.timeMultiplier ?? DEFAULT_TIME_MULTIPLIER;
  const maxAssetCount = options?.maxAssetCount;
  const overrunThresholdMultiplier = options?.overrunThresholdMultiplier;
  const templateMetadata = options?.templateMetadata;

  const bus = createEventBus();
  const eventLog = new EventLog(bus);
  const graph = new AssetGraph();
  const rng = createSeededRNG(seed);
  const lifecycleEngine = new LifecycleEngine();
  const faultEngine = new FaultEngine();
  const runtime = new AssetRuntime(
    bus,
    graph,
    rng,
    lifecycleEngine,
    faultEngine,
    maxAssetCount === undefined ? {} : { maxAssetCount: maxAssetCount },
  );
  const scheduler = new Scheduler(
    {
      tickIntervalMs,
      timeMultiplier,
      maxStepS: options.maxStepS,
      maxSubsteps: options.maxSubsteps,
      overrunThresholdMultiplier,
      nowEpochMs: options.nowEpochMs,
    },
    runtime,
    graph,
    lifecycleEngine,
    faultEngine,
    bus,
  );

  const adapters: RegisteredAdapter[] = [];
  const adapterRegistry = new Map<string, AdapterRegistryEntry>();

  type EngineState = "idle" | "running" | "paused" | "stopped";
  let engineState: EngineState = "idle";
  let startPromise: Promise<void> | null = null;

  const stateDir = options.persistence?.stateDir ?? `${resolveMiravoHome()}/state`;
  const persistenceEnabled = options.persistence?.enabled ?? true;
  const resetOnStart = options.persistence?.resetOnStart ?? false;
  const skipPersistenceLoad = options.persistence?.skipLoad ?? false;
  const skipPersistenceSave = options.persistence?.skipSave ?? false;
  let persistence: StatePersistence | null = null;
  const beforeRun = options.beforeRun;

  const templates = new TemplateRegistry(runtime, scheduler, bus);

  if (persistenceEnabled) {
    persistence = createStatePersistence({
      factoryName: factoryName,
      stateDir,
      runtime,
      bus,
      templates,
      getAdapters: () =>
        [...adapterRegistry.entries()].map(([name, entry]) => ({
          name,
          enabled: entry.enabled,
          config: {
            ...(entry.activeConfig ?? entry.defaultConfig),
            ...(entry.enabled && entry.boundPort !== null && entry.boundPort > 0
              ? { port: entry.boundPort }
              : {}),
          },
        })),
      restoreAdapter: async (adapter: PersistedAdapter) => {
        const defaults = adapterRegistry.get(adapter.name)?.defaultConfig ?? {};
        const restored = restoreConfig(
          adapter.name,
          defaults,
          adapter.config,
          adapter.secretPaths ?? [],
        );
        if ("missing" in restored) {
          throw new MiravoError(
            `Adapter "${adapter.name}" needs ${restored.missing.join(", ")}, which is not saved.`,
            `Provide it in the adapter's default config (for MQTT: MIRAVO_MQTT_USERNAME or --mqtt-username, MIRAVO_MQTT_PASSWORD, MIRAVO_MQTT_URL, or the protocols.mqtt template fields) and restart, or run 'miravo adapter enable ${adapter.name}' to replace the saved config with the boot defaults.`,
          );
        }
        if (!adapter.enabled) {
          const entry = adapterRegistry.get(adapter.name);
          if (!entry) return;
          if (entry.enabled) {
            const result = await adapterMgr.disableAdapter(adapter.name);
            if (!result.success || entry.stopFailed)
              throw new MiravoError(
                "Could not restore disabled adapter settings.",
                "Restart Miravo and check the adapter shutdown error.",
              );
          }
          entry.activeConfig = { ...restored.config, name: adapter.name, enabled: false };
          entry.configRevision = crypto.randomUUID();
          return;
        }
        const config =
          options.adapterRestoreConfig?.(adapter.name, restored.config) ?? restored.config;
        const result = await adapterMgr.enableAdapter(adapter.name, config);
        if (!result.success) {
          throw new MiravoError(
            result.message,
            result.error ?? `Check the persisted configuration for adapter "${adapter.name}".`,
          );
        }
      },
      ensureModelRegistered: options.persistence?.ensureModelRegistered,
    });
  }

  function transitionState(to: EngineState): void {
    const from = engineState;
    if (from === to) return;
    engineState = to;
    bus.emit("engine:state-changed", { from, to });
    bus.emit("runtime:changed", {});
  }

  if (options.pauseAtSimulationSeconds !== undefined) {
    scheduler.setPauseTarget(options.pauseAtSimulationSeconds);
    scheduler.onPauseTargetReached(() => {
      if (engineState !== "running") return;
      scheduler.pause();
      transitionState("paused");
    });
  }

  let engineErrorsCount = 0;
  let tickOverrunsCount = 0;
  let circuitBreakerTripsCount = 0;

  let startedAtMs = 0;

  const TICK_RATE_WINDOW = 20;
  const recentTickTimestamps: number[] = [];

  const tickRateHandler = (): void => {
    const now = performance.now();
    recentTickTimestamps.push(now);
    if (recentTickTimestamps.length > TICK_RATE_WINDOW) {
      recentTickTimestamps.shift();
    }
  };

  let lastEngineError: { readonly context: string; readonly message: string } | undefined;

  const errorCountHandler = (evt: MiravoEvents["engine:error"]): void => {
    engineErrorsCount++;
    lastEngineError = { context: evt.context, message: evt.error.message };
    if (evt.context.startsWith("circuit-breaker ")) {
      circuitBreakerTripsCount++;
    }
  };

  const overrunHandler = (evt: MiravoEvents["engine:warn"]): void => {
    if (evt.context === "tick-overrun") tickOverrunsCount++;
  };

  bus.on("engine:reset", () => runtime.lines.reset(true));
  bus.on("tick:complete", tickRateHandler);
  bus.on("engine:error", errorCountHandler);
  bus.on("engine:warn", overrunHandler);

  async function clearEnabledAdaptersForRestore(): Promise<void> {
    const enabledAdapterNames = [...adapterRegistry.entries()]
      .filter(([, entry]) => entry.enabled)
      .map(([name]) => name);

    for (const name of enabledAdapterNames) {
      const result = await adapterMgr.disableAdapter(name);
      if (!result.success) {
        throw new MiravoError(
          `Failed to reconcile adapter "${name}" before restore: ${result.message}`,
          result.error ?? "Disable the adapter manually and retry startup.",
        );
      }
      if ((result.data as { stopWarning?: boolean } | undefined)?.stopWarning === true) {
        throw new MiravoError(
          `Failed to safely reconcile adapter "${name}" before restore.`,
          `The previous ${name.toUpperCase()} adapter asset did not stop cleanly. Free the port or clear the persisted adapter state before retrying.`,
        );
      }
    }
  }

  const adapterMgr = createAdapterManager({
    bus,
    graph,
    adapters,
    adapterRegistry,
    templateMetadata,
    getEngineState: () => engineState,
    getTimeMultiplier: () => scheduler.getTimeMultiplier(),
  });

  function getCommandExecutorDeps(): CommandExecutorDeps {
    return {
      runtime,
      scheduler,
      adapterManager: adapterMgr,
      bus,
      templates,
      persistence,
      ensureModelRegistered: options.persistence?.ensureModelRegistered,
      getEngineState: () => engineState,
      transitionState,
    };
  }

  async function start(): Promise<void> {
    if (startPromise) {
      return startPromise;
    }
    if (engineState === "running" || engineState === "paused") {
      bus.emit("engine:error", {
        error: new MiravoError(
          "Engine.start() called on an already-running engine.",
          "Call stop() before calling start() again.",
        ),
        context: "engine:start",
      });
      return;
    }
    if (engineState === "stopped") {
      bus.emit("engine:error", {
        error: new MiravoError(
          "Engine.start() called on a stopped engine.",
          "Engines cannot be restarted after stop(). Call createEngine() to create a fresh engine.",
        ),
        context: "engine:start",
      });
      return;
    }

    startPromise = (async (): Promise<void> => {
      let restoredFromPersistence = false;
      let persistedDisabledAdapters = new Set<string>();
      let failedAdapterRestores = new Set<string>();
      if (persistence && !resetOnStart && !skipPersistenceLoad) {
        const savedState = await persistence.load();
        if (savedState) {
          await clearEnabledAdaptersForRestore();
          const { assetCount, templateCount, adapterCount, failedAdapters } =
            await persistence.restore(savedState);
          failedAdapterRestores = new Set(failedAdapters);
          restoredFromPersistence = true;
          persistedDisabledAdapters = new Set(
            savedState.adapters.filter((a) => !a.enabled).map((a) => a.name),
          );
          bus.emit("engine:restored", {
            assetCount,
            templateCount,
            adapterCount,
            stateFilePath: persistence.getStateFilePath(),
          });
        }
      } else if (persistence && resetOnStart) {
        await persistence.clear();
      }

      if ((engineState as string) === "stopped") {
        await persistence?.disable();
        return;
      }

      await beforeRun?.({
        restoredFromPersistence,
        persistedDisabledAdapters,
        failedAdapterRestores,
      });

      if ((engineState as string) === "stopped") {
        await persistence?.disable();
        return;
      }

      if (!skipPersistenceSave) {
        persistence?.enable();
        await persistence?.flush();
      }

      runtime.lines.reset();
      transitionState("running");
      startedAtMs = performance.now();
      scheduler.start();

      bus.emit("engine:started", {
        config: `seed=${seed}`,
        assetCount: runtime.getAssetCount(),
      });
      adapterMgr.warnDistortedTimestamps();
    })().finally(() => {
      startPromise = null;
    });

    await startPromise;
  }

  async function stop(reason?: string): Promise<void> {
    if (engineState === "stopped") return;
    const neverRan = engineState === "idle";
    transitionState("stopped");
    scheduler.stop();
    recentTickTimestamps.length = 0;
    try {
      bus.emit("engine:stopped", { reason: reason ?? "manual" });
    } catch {}
    await adapterMgr.stopAll();
    if (skipPersistenceSave || neverRan) {
      await persistence?.disable();
    } else {
      await persistence?.disable({ flush: true });
    }
    eventLog.close();
    bus.off("tick:complete", tickRateHandler);
    bus.off("engine:error", errorCountHandler);
    bus.off("engine:warn", overrunHandler);
    bus.all.clear();
    adapters.length = 0;
  }

  return {
    bus,
    eventLog,
    runtime,
    scheduler,
    graph,
    start,
    getMetrics(): EngineMetricsSnapshot {
      return getMetrics({
        factoryName: factoryName,
        engineState,
        startedAtMs,
        engineErrorsCount,
        lastEngineError,
        tickOverrunsCount,
        circuitBreakerTripsCount,
        recentTickTimestamps,
        runtime,
        scheduler,
        adapters,
      });
    },
    getState(): EngineStateSnapshot {
      return getState({
        factoryName: factoryName,
        seed,
        tickIntervalMs,
        templateMetadata,
        runtime,
        scheduler,
        adapters,
        getAvailableAdapters: adapterMgr.getAvailableAdapters,
      });
    },
    getAssetDetail(id: string): AssetDetail | undefined {
      const [resolved, ...others] = runtime.assetIdCandidates(id);
      if (resolved === undefined || others.length > 0) return undefined;
      return getAssetDetail({ id: resolved, graph, runtime, scheduler });
    },
    getAssetDetails(): AssetDetailSnapshot[] {
      return getAssetDetails(graph, runtime);
    },
    getLines(): readonly LineSummary[] {
      return runtime.lines.summary();
    },
    getTimeMultiplier(): number {
      return scheduler.getTimeMultiplier();
    },
    getModelSchema(name: string): ModelSchema | undefined {
      return getModelSchema({ name, runtime });
    },
    getEventLog(query?: EventLogQuery): EventLogResult {
      return getEventLog(eventLog, query);
    },
    getLoadedTemplates(): readonly LoadedTemplate[] {
      return templates.list();
    },
    async execute(command: EngineCommand): Promise<CommandResult> {
      if (command.type === "resetFactory") {
        await startPromise?.catch(() => {});
        const flushed = persistence?.isEnabled() ?? false;
        const result = await executeCommand(command, getCommandExecutorDeps());
        if (result.success && !skipPersistenceSave && persistence && !flushed) {
          try {
            await persistence.clear();
          } catch (err) {
            return {
              success: false,
              command: command.type,
              message: `Factory reset in memory, but the old snapshot at ${persistence.getStateFilePath()} could not be deleted: ${err instanceof Error ? err.message : String(err)}. It returns on the next start.`,
              error: `Fix: check that ${persistence.getStateFilePath()} and its directory are writable, then reset again.`,
            };
          }
        }
        return result;
      }
      return executeCommand(command, getCommandExecutorDeps());
    },
    invokeMethod(
      assetId: string,
      methodName: string,
      argumentsMap: Readonly<Record<string, MemberScalar>> = {},
    ): MethodInvocationResult {
      const result = invokeMethod(assetId, methodName, argumentsMap, runtime);
      if (result.success) {
        scheduler.reconcileAsset(assetId);
        persistence?.save();
      }
      return result;
    },
    registerAdapter: adapterMgr.registerAdapter,
    registerAvailableAdapter: adapterMgr.registerAvailableAdapter,
    enableAdapter: adapterMgr.enableAdapter,
    disableAdapter: adapterMgr.disableAdapter,
    getAvailableAdapters: adapterMgr.getAvailableAdapters,
    getAdapterIntrospection: adapterMgr.getAdapterIntrospection,
    getManifest: adapterMgr.getManifest,
    setTemplateLoader(loader: TemplateLoaderFn): void {
      templates.setLoader(loader);
    },
    stop,
  };
}

export type {
  AdapterFactory,
  AssetDetail,
  Engine,
  EngineAdapterMetrics,
  EngineCoreMetrics,
  EngineMetricsSnapshot,
  EngineOptions,
  EngineStateSnapshot,
  FleetMetrics,
  LoadedTemplate,
  MethodInvocationResult,
  ModelSchema,
};
export { createEngine };
