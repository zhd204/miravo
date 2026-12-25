import type {
  AvailableAdapter,
  CommandResult,
  Manifest,
  ProtocolAdapter,
  ProtocolConfig,
} from "@miravo/shared";
import { isValidPort, MiravoError } from "@miravo/shared";
import { resolveConnectionConfig } from "./adapter-connection-config.ts";
import type { AssetGraph } from "./asset-graph.ts";
import type { EventBus, MiravoEvents } from "./event-bus.ts";
import { buildManifest } from "./manifest.ts";
import { redactConfig, safeEndpoint } from "./secret-config.ts";

/** Factory function that creates and starts a protocol adapter. Returns the adapter and its endpoint string. */
export type AdapterFactory = (config: ProtocolConfig) => Promise<{
  readonly adapter: ProtocolAdapter;
  readonly endpoint: string;
  readonly boundPort?: number | undefined;
}>;

const ADAPTER_STOP_TIMEOUT_MS = 5_000;

/** Entry in the available adapter registry. */
export interface AdapterRegistryEntry {
  readonly factory: AdapterFactory;
  readonly defaultConfig: Record<string, unknown>;
  /** The actual config used to start the adapter (merged defaults + overrides). */
  activeConfig: Record<string, unknown> | null;
  configRevision: string;
  adapter: ProtocolAdapter | null;
  endpoint: string | null;
  boundPort: number | null;
  enabled: boolean;
  stopFailed: boolean;
  /** True while an enable/disable operation is in flight. Prevents concurrent mutations. */
  pending: boolean;
}

export interface RegisteredAdapter {
  readonly adapter: ProtocolAdapter;
  readonly tickHandler: (evt: MiravoEvents["tick:complete"]) => void;
}

function raceTimeout(promise: Promise<void>, timeoutMs: number, label: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    promise,
    new Promise<void>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Adapter "${label}" stop() timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

interface AdapterManagerDeps {
  readonly bus: EventBus;
  readonly graph: AssetGraph;
  readonly adapters: RegisteredAdapter[];
  readonly adapterRegistry: Map<string, AdapterRegistryEntry>;
  readonly templateMetadata?: { readonly name: string; readonly path: string } | undefined;
  getEngineState(): string;
  getTimeMultiplier(): number;
}

export interface AdapterManager {
  registerAdapter(adapter: ProtocolAdapter): void;
  registerAvailableAdapter(
    name: string,
    factory: AdapterFactory,
    defaultConfig: Record<string, unknown>,
  ): void;
  enableAdapter(
    name: string,
    config?: Record<string, unknown> | null,
    reconfigure?: boolean,
  ): Promise<CommandResult>;
  disableAdapter(name: string): Promise<CommandResult>;
  getAvailableAdapters(): readonly AvailableAdapter[];
  getAdapterIntrospection(name: string): Record<string, unknown> | null;
  getManifest(): Manifest;
  /** Warn once when an enabled adapter publishes UTC timestamps while speed is not 1x. */
  warnDistortedTimestamps(): void;
  stopAll(): Promise<void>;
}

export function createAdapterManager(deps: AdapterManagerDeps): AdapterManager {
  const { bus, graph, adapters, adapterRegistry, templateMetadata, getEngineState } = deps;

  function publishesWallClock(name: string): boolean {
    const entry = adapterRegistry.get(name);
    return (
      (name === "opcua" || name === "mqtt") &&
      entry?.enabled === true &&
      entry.activeConfig?.["source_timestamp_mode"] === "wall-clock"
    );
  }

  function warnDistortedTimestamps(): void {
    const speed = deps.getTimeMultiplier();
    if (speed === 1 || ![...adapterRegistry.keys()].some(publishesWallClock)) return;
    const effect = speed > 1 ? `${speed}x too fast` : `too slow (${speed}x real speed)`;
    bus.emit("engine:warn", {
      message: `Timestamps are UTC but the simulation runs at ${speed}x, so rates and durations will look ${effect}. Set speed to 1, or set settings.timestamp_mode: simulation in the template.`,
      context: "timestamp-mode",
    });
  }

  /**
   * Register a protocol adapter.
   *
   * - The engine automatically wires adapter.onTick to every tick and drains
   *   the adapter (calling adapter.stop()) when engine.stop() is called.
   * - Call adapter.start() **before** registerAdapter() when the engine is
   *   already running. Ticks arrive immediately on registration.
   * - Registering on a stopped engine is a no-op: the adapter is not wired
   *   (the tick loop has permanently halted) and engine:error is emitted.
   */
  function registerAdapter(adapter: ProtocolAdapter): void {
    if (getEngineState() === "stopped") {
      bus.emit("engine:error", {
        error: new MiravoError(
          `registerAdapter("${adapter.name}") called on a stopped engine.`,
          "Engines cannot be restarted. Call createEngine() to create a fresh engine, then registerAdapter() before start().",
        ),
        context: "engine:registerAdapter",
      });
      return;
    }
    const tickHandler = (evt: MiravoEvents["tick:complete"]): void => {
      void adapter.onTick(evt.graph).catch((error) => {
        bus.emit("engine:error", {
          error:
            error instanceof Error
              ? error
              : new MiravoError(
                  `Adapter "${adapter.name}" rejected during onTick(): ${String(error)}`,
                  "Check the adapter's onTick() implementation for unhandled async failures.",
                ),
          context: `adapter:onTick:${adapter.name}`,
        });
      });
    };
    bus.on("tick:complete", tickHandler);
    adapters.push({ adapter, tickHandler });
  }

  function registerAvailableAdapter(
    name: string,
    factory: AdapterFactory,
    defaultConfig: Record<string, unknown>,
  ): void {
    adapterRegistry.set(name, {
      factory,
      defaultConfig,
      activeConfig: null,
      configRevision: crypto.randomUUID(),
      adapter: null,
      endpoint: null,
      boundPort: null,
      enabled: false,
      stopFailed: false,
      pending: false,
    });
  }

  async function enableAdapter(
    name: string,
    config?: Record<string, unknown> | null,
    reconfigure = false,
  ): Promise<CommandResult> {
    const entry = adapterRegistry.get(name);
    if (!entry) {
      return {
        success: false,
        command: "enableAdapter",
        message: `Adapter "${name}" is not registered.`,
        error: `Available adapters: ${[...adapterRegistry.keys()].join(", ") || "(none)"}`,
      };
    }
    if (entry.pending) {
      return {
        success: false,
        command: "enableAdapter",
        message: `Adapter "${name}" has an operation in progress.`,
        error: "Wait for the current enable/disable operation to complete.",
      };
    }
    if (entry.stopFailed) {
      return {
        success: false,
        command: "enableAdapter",
        message: `Adapter "${name}" previously failed to stop.`,
        error: "Restart Miravo before connecting again to avoid overlapping sessions.",
      };
    }
    if (entry.enabled && !reconfigure) {
      return {
        success: false,
        command: "enableAdapter",
        message: `Adapter "${name}" is already enabled.`,
        error: `Disable it first before re-enabling with new configuration.`,
      };
    }
    if (getEngineState() === "stopped") {
      return {
        success: false,
        command: "enableAdapter",
        message: `Cannot enable adapter on a stopped engine.`,
        error: "The engine has been stopped and cannot accept new adapters.",
      };
    }

    const { expectedRevision, ...changes } = config ?? {};
    if (
      Object.hasOwn(config ?? {}, "expectedRevision") &&
      expectedRevision !== entry.configRevision
    ) {
      return {
        success: false,
        command: "enableAdapter",
        message: "Adapter settings changed while editing.",
        error: "Cancel and reopen settings before applying credentials or connection changes.",
      };
    }

    let mergedConfig: ProtocolConfig;
    try {
      mergedConfig = reconfigure
        ? resolveConnectionConfig(name, entry.activeConfig ?? entry.defaultConfig, changes)
        : {
            ...(config === null
              ? entry.defaultConfig
              : (entry.activeConfig ?? entry.defaultConfig)),
            ...changes,
            name,
            enabled: true,
          };
    } catch (err) {
      return {
        success: false,
        command: "enableAdapter",
        message: err instanceof Error ? err.message : "Invalid connection configuration.",
        error: err instanceof MiravoError ? err.fix : "Check connection settings and try again.",
      };
    }

    entry.pending = true;
    try {
      if (entry.enabled) {
        const disabled = await disableAdapter(name, true);
        if (
          !disabled.success ||
          (disabled.data as { stopWarning?: boolean } | undefined)?.stopWarning
        ) {
          return {
            success: false,
            command: "enableAdapter",
            message: `Adapter "${name}" could not safely reconnect.`,
            error:
              "Stopping the previous connection failed. Check the adapter and restart Miravo before retrying.",
          };
        }
      }
      const created = await entry.factory(mergedConfig);
      const result = { ...created, endpoint: safeEndpoint(created.endpoint) };
      if (getEngineState() === "stopped") {
        try {
          await raceTimeout(result.adapter.stop(), ADAPTER_STOP_TIMEOUT_MS, name);
        } catch {}
        entry.pending = false;
        return {
          success: false,
          command: "enableAdapter",
          message: `Engine stopped while adapter "${name}" was starting.`,
          error: "The adapter was started but immediately stopped because the engine shut down.",
        };
      }
      entry.adapter = result.adapter;
      entry.endpoint = result.endpoint;
      entry.boundPort =
        isValidPort(result.boundPort) && result.boundPort > 0 ? result.boundPort : null;
      entry.activeConfig = mergedConfig;
      entry.configRevision = crypto.randomUUID();
      entry.enabled = true;
      registerAdapter(result.adapter);
      bus.emit("adapter:enabled", { name, endpoint: result.endpoint });
      // Before the engine runs, start() sends one warning for all adapters.
      if (getEngineState() !== "idle" && publishesWallClock(name)) warnDistortedTimestamps();
      return {
        success: true,
        command: "enableAdapter",
        message: `Adapter "${name}" enabled at ${result.endpoint}.`,
        data: { endpoint: result.endpoint },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      let fix = "Check the adapter configuration and try again.";
      if (message.includes("EADDRINUSE") || message.includes("in use")) {
        fix = "The port is already in use. Choose a different port or stop the process using it.";
      } else if (err instanceof MiravoError) {
        fix = err.fix;
      }
      return {
        success: false,
        command: "enableAdapter",
        message: reconfigure
          ? `Failed to connect adapter "${name}"; it is disabled.`
          : `Failed to enable adapter "${name}": ${message}`,
        error: reconfigure
          ? "Check the address, port, credentials and availability, then apply again. Previous successful settings are retained."
          : fix,
      };
    } finally {
      entry.pending = false;
    }
  }

  async function disableAdapter(name: string, reconnecting = false): Promise<CommandResult> {
    const entry = adapterRegistry.get(name);
    if (!entry) {
      return {
        success: false,
        command: "disableAdapter",
        message: `Adapter "${name}" is not registered.`,
        error: `Available adapters: ${[...adapterRegistry.keys()].join(", ") || "(none)"}`,
      };
    }
    if (entry.pending && !reconnecting) {
      return {
        success: false,
        command: "disableAdapter",
        message: `Adapter "${name}" has an operation in progress.`,
        error: "Wait for the current enable/disable operation to complete.",
      };
    }
    if (!entry.enabled || !entry.adapter) {
      bus.emit("adapter:disabled", { name });
      return {
        success: false,
        command: "disableAdapter",
        message: `Adapter "${name}" is not currently enabled.`,
        error: "Only enabled adapters can be disabled.",
      };
    }

    entry.pending = true;

    const idx = adapters.findIndex((a) => a.adapter === entry.adapter);
    if (idx !== -1) {
      const registered = adapters[idx];
      if (registered) {
        bus.off("tick:complete", registered.tickHandler);
      }
      adapters.splice(idx, 1);
    }

    let stopFailed = false;
    try {
      await raceTimeout(entry.adapter.stop(), ADAPTER_STOP_TIMEOUT_MS, name);
    } catch (err) {
      stopFailed = true;
      bus.emit("engine:error", {
        error:
          err instanceof Error
            ? err
            : new MiravoError(
                `Adapter "${name}" threw during stop(): ${String(err)}`,
                "Check the adapter's stop() implementation for unhandled errors.",
              ),
        context: `adapter:stop:${name}`,
      });
    }

    if (entry.activeConfig && entry.boundPort !== null && entry.boundPort > 0) {
      entry.activeConfig = { ...entry.activeConfig, port: entry.boundPort };
    }
    entry.adapter = null;
    entry.endpoint = null;
    entry.boundPort = null;
    entry.enabled = false;
    entry.stopFailed = stopFailed;
    entry.pending = reconnecting;
    bus.emit("adapter:disabled", { name });

    if (stopFailed) {
      return {
        success: true,
        command: "disableAdapter",
        message: `Adapter "${name}" disabled with warnings — stop() failed or timed out. The port may still be in use.`,
        data: { stopWarning: true },
      };
    }

    return {
      success: true,
      command: "disableAdapter",
      message: `Adapter "${name}" disabled.`,
    };
  }

  function getAvailableAdapters(): readonly AvailableAdapter[] {
    return [...adapterRegistry.entries()].map(([name, entry]) => {
      const boundPort =
        isValidPort(entry.boundPort) && entry.boundPort > 0 ? entry.boundPort : undefined;
      const config = entry.activeConfig ?? entry.defaultConfig;
      const external = config["external"];
      const url = typeof external === "string" && URL.canParse(external) ? new URL(external) : null;
      return {
        name,
        enabled: entry.enabled,
        configRevision: entry.configRevision,
        pending: entry.pending,
        ...(entry.endpoint ? { endpoint: entry.endpoint } : {}),
        ...(boundPort !== undefined ? { boundPort } : {}),
        config: {
          ...redactConfig(name, config),
          ...(name === "mqtt" || name === "sparkplug"
            ? {
                credentialsConfigured: Boolean(
                  config["username"] || config["password"] || url?.username || url?.password,
                ),
              }
            : {}),
        },
      };
    });
  }

  function getAdapterIntrospection(name: string): Record<string, unknown> | null {
    const entry = adapterRegistry.get(name);
    if (!entry?.adapter?.introspect) return null;
    return entry.adapter.introspect();
  }

  function getManifest(): Manifest {
    const snapshot = graph.snapshot();
    const available = getAvailableAdapters();

    const introspection = new Map<string, Record<string, unknown>>();
    for (const adapter of available) {
      if (adapter.enabled) {
        const data = getAdapterIntrospection(adapter.name);
        if (data) {
          introspection.set(adapter.name, data);
        }
      }
    }

    return buildManifest({
      graph: snapshot,
      availableAdapters: available,
      adapterIntrospection: introspection,
      templateName: templateMetadata?.name,
    });
  }

  async function stopAll(): Promise<void> {
    const stopTasks = adapters.map(async ({ adapter, tickHandler }) => {
      bus.off("tick:complete", tickHandler);
      try {
        await raceTimeout(adapter.stop(), ADAPTER_STOP_TIMEOUT_MS, adapter.name);
      } catch (err) {
        bus.emit("engine:error", {
          error:
            err instanceof Error
              ? err
              : new MiravoError(
                  `Adapter "${adapter.name}" threw during stop(): ${String(err)}`,
                  "Check the adapter's stop() implementation for unhandled errors.",
                ),
          context: `adapter:stop:${adapter.name}`,
        });
      }
    });

    await Promise.allSettled(stopTasks);
  }

  return {
    registerAdapter,
    registerAvailableAdapter,
    enableAdapter,
    disableAdapter,
    getAvailableAdapters,
    getAdapterIntrospection,
    getManifest,
    warnDistortedTimestamps,
    stopAll,
  };
}
