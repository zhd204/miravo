import type {
  AdapterMetrics,
  AssetGraphDelta,
  AssetGraphSnapshot,
  AssetNodeSnapshot,
  ProtocolAdapter,
  ProtocolConfig,
} from "@miravo/shared";
import {
  DEFAULT_OPCUA_PORT,
  emitHealthTransition,
  HealthTracker,
  isValidPort,
  OPCUAProtocolConfigSchema,
  ProtocolAdapterError,
  RejectedWriteLog,
  resolveSimEpochMs,
} from "@miravo/shared";
import { z } from "zod";
import type { OPCUAMemberWriter, OPCUAMethodInvoker } from "./address-space.ts";
import { AddressSpaceManager } from "./address-space.ts";
import { OpcuaWriteQueue } from "./opcua-write-queue.ts";
import type { EmbeddedOPCUAServerConfig } from "./server.ts";
import { EmbeddedOPCUAServer } from "./server.ts";

/**
 * Narrow bus interface for the OPC UA adapter. The core EventBus satisfies this
 * interface, keeping the protocols package decoupled from the core implementation.
 */
interface OPCUAAdapterBus {
  emit(type: "engine:error", event: { readonly error: Error; readonly context: string }): void;
  emit(type: "engine:warn", event: { readonly message: string; readonly context: string }): void;
  on(type: "asset:removed", handler: (event: { readonly id: string }) => void): void;
  on(
    type: "tick:complete",
    handler: (event: {
      readonly simulationEpochMs?: number | undefined;
      readonly graph: AssetGraphSnapshot;
      readonly delta: AssetGraphDelta;
    }) => void,
  ): void;
  // biome-ignore lint/suspicious/noExplicitAny: mitt off() requires broad handler type for compatibility
  off(type: "asset:removed", handler: (...args: any[]) => void): void;
  // biome-ignore lint/suspicious/noExplicitAny: mitt off() requires broad handler type for compatibility
  off(type: "tick:complete", handler: (...args: any[]) => void): void;
}

/**
 * Engine surface the adapter needs: method invocation plus, optionally, runtime member writes
 * (OPC UA client writes are rejected with BadNotWritable when `runtime` is absent).
 */
interface OPCUAEngine extends OPCUAMethodInvoker {
  readonly runtime?: OPCUAMemberWriter;
}

/** Supplies the wall clock used for the simulation anchor and for values without an engine stamp. */
interface OPCUAAdapterDependencies {
  readonly nowEpochMs: () => number;
}

const DEFAULT_OPCUA_DEPENDENCIES: OPCUAAdapterDependencies = {
  nowEpochMs: () => Date.now(),
};

const CREATION_TIME_BUDGET_MS = 400;

const DEFAULT_WRITE_BUDGET_PER_DRAIN = 8192;

type AdapterState = "stopped" | "starting" | "running" | "stopping";

const OPCUAAdapterConfigSchema = z.object({
  port: z.number().int().min(0).max(65535).default(DEFAULT_OPCUA_PORT),
  host: z.string().default("127.0.0.1"),
  security: z.enum(["none"]).default("none"),
  buildInfo: z.object({ productName: z.string().optional() }).optional(),
  factoryName: z.string().min(1),
  write_budget: z.number().int().min(512).max(65536).optional(),
  source_timestamp_mode:
    OPCUAProtocolConfigSchema.shape.source_timestamp_mode.default("simulation"),
});

/**
 * OPC UA protocol adapter for the Miravo factory simulator.
 *
 * Implements the `ProtocolAdapter` interface. Manages an embedded OPC UA server
 * and creates typed address space nodes from asset graph browse paths. ObjectTypes
 * are registered per asset model, assets are created with HasTypeDefinition
 * references, and member values are updated via O(1) lookups on each tick.
 *
 * Steady-state value updates are delta-driven: the adapter subscribes to
 * `tick:complete` on the event bus and upserts changed members into a
 * latest-value-wins pending write queue. The drain loop applies pending writes
 * within a bounded write budget per cycle.
 *
 * OPC UA source timestamps default to simulation time mapped to the adapter's
 * startup epoch. Wall-clock mode publishes the UTC time the engine stamped on each value.
 */
class OPCUAAdapter implements ProtocolAdapter {
  readonly name = "opcua";

  readonly #bus: OPCUAAdapterBus | undefined;
  readonly #engine: OPCUAEngine | undefined;
  readonly #dependencies: OPCUAAdapterDependencies;

  #server: EmbeddedOPCUAServer | null = null;
  #addressSpaceManager: AddressSpaceManager | null = null;
  #writeBudget = DEFAULT_WRITE_BUDGET_PER_DRAIN;
  #useWallClockTimestamps = false;

  #writeQueue: OpcuaWriteQueue;

  #state: AdapterState = "stopped";
  #stopPromise: Promise<void> | null = null;

  #pendingSnapshot: AssetGraphSnapshot | null = null;
  #drainPromise: Promise<void> | null = null;
  #scopedAssetIds: Set<string> | null = null;

  #assetRemovedHandler: ((event: { readonly id: string }) => void) | null = null;
  #tickCompleteHandler:
    | ((event: {
        readonly simulationEpochMs?: number | undefined;
        readonly graph: AssetGraphSnapshot;
        readonly delta: AssetGraphDelta;
      }) => void)
    | null = null;

  #messagesPublished = 0;
  #messagesAttempted = 0;
  #errorsCount = 0;
  readonly #rejectedWrites = new RejectedWriteLog({
    adapter: "OPC UA",
    warn: (message) => this.#bus?.emit("engine:warn", { message, context: "opcua:write-rejected" }),
  });
  #lastPublishMs = 0;
  #healthTracker = new HealthTracker();

  #engineStartedAtMs: number | null = null;

  constructor(
    bus?: OPCUAAdapterBus,
    engine?: OPCUAEngine,
    dependencies?: Partial<OPCUAAdapterDependencies>,
  ) {
    this.#bus = bus;
    this.#engine = engine;
    this.#dependencies = {
      nowEpochMs: dependencies?.nowEpochMs ?? DEFAULT_OPCUA_DEPENDENCIES.nowEpochMs,
    };
    this.#writeQueue = new OpcuaWriteQueue(bus, (timestamp, observedAtMs) =>
      this.#sourceTimeMs(timestamp, observedAtMs),
    );
  }

  /**
   * Starts the OPC UA adapter. Initializes the embedded server with an empty
   * address space. Nodes are created during onTick when assets are first seen.
   */
  async start(config: ProtocolConfig): Promise<void> {
    if (this.#state !== "stopped") {
      const messages: Record<Exclude<AdapterState, "stopped">, [string, string]> = {
        starting: [
          "OPC UA adapter is currently starting.",
          "Wait for the current start to complete before calling start() again.",
        ],
        running: [
          "OPC UA adapter is already running.",
          "Call `stop()` before starting the OPC UA adapter again.",
        ],
        stopping: [
          "OPC UA adapter is currently stopping.",
          "Wait for stop() to complete before calling start() again.",
        ],
      };
      const [message, fix] = messages[this.#state];
      throw new ProtocolAdapterError("opcua", message, fix);
    }

    this.#state = "starting";
    const startEpochMs = this.#dependencies.nowEpochMs();

    let server: EmbeddedOPCUAServer | null = null;

    try {
      const parsed = OPCUAAdapterConfigSchema.safeParse(config);
      if (!parsed.success) {
        throw new ProtocolAdapterError(
          "opcua",
          `Invalid OPC UA adapter config: ${parsed.error.issues.map((i) => i.message).join(", ")}`,
          "Check the `protocols.opcua` section in your .miravo.yaml template.",
        );
      }

      const adapterConfig = parsed.data;

      server = new EmbeddedOPCUAServer();
      this.#server = server;
      const serverConfig: EmbeddedOPCUAServerConfig = {
        port: adapterConfig.port,
        host: adapterConfig.host,
        security: adapterConfig.security,
        factoryName: adapterConfig.factoryName,
        ...(adapterConfig.buildInfo?.productName
          ? { buildInfo: { productName: adapterConfig.buildInfo.productName } }
          : {}),
      };
      await server.start(serverConfig);

      if (this.#state !== "starting") {
        await server.stop();
        return;
      }

      const addressSpace = server.addressSpace;
      if (!addressSpace) {
        throw new ProtocolAdapterError(
          "opcua",
          "OPC UA server started but address space is unavailable.",
          "This is a server bug. Please report it.",
        );
      }

      const namespace = addressSpace.getOwnNamespace();
      const objectsFolder = addressSpace.rootFolder.objects;
      const manager = new AddressSpaceManager(
        namespace,
        objectsFolder,
        this.#engine,
        this.#trackedWriter(),
      );

      let assetRemovedHandler: ((event: { readonly id: string }) => void) | null = null;
      let tickCompleteHandler:
        | ((event: {
            readonly simulationEpochMs?: number | undefined;
            readonly graph: AssetGraphSnapshot;
            readonly delta: AssetGraphDelta;
          }) => void)
        | null = null;

      if (this.#bus) {
        assetRemovedHandler = (event) => {
          this.#handleAssetRemoved(event);
        };
        this.#bus.on("asset:removed", assetRemovedHandler);

        tickCompleteHandler = (event) => {
          // The engine anchor replaces the start-time fallback, so all adapters share one timeline.
          this.#engineStartedAtMs = event.simulationEpochMs ?? this.#engineStartedAtMs;
          this.#handleTickComplete(event.graph, event.delta);
        };
        this.#bus.on("tick:complete", tickCompleteHandler);
      }

      server = null;
      this.#addressSpaceManager = manager;
      this.#writeBudget = adapterConfig.write_budget ?? DEFAULT_WRITE_BUDGET_PER_DRAIN;
      this.#useWallClockTimestamps = adapterConfig.source_timestamp_mode === "wall-clock";
      this.#assetRemovedHandler = assetRemovedHandler;
      this.#tickCompleteHandler = tickCompleteHandler;
      this.#state = "running";
      this.#engineStartedAtMs = startEpochMs;
      this.#pendingSnapshot = null;
      this.#drainPromise = null;
      this.#writeQueue.reset();

      this.#messagesPublished = 0;
      this.#messagesAttempted = 0;
      this.#errorsCount = 0;
      this.#rejectedWrites.reset();
      this.#lastPublishMs = 0;
    } catch (error) {
      if (server) {
        if (this.#server === server) {
          this.#server = null;
        }
        await server.stop().catch(() => {});
      }

      if (this.#state === "starting") {
        this.#state = "stopped";
      }

      if (error instanceof ProtocolAdapterError) {
        this.#bus?.emit("engine:error", { error, context: "opcua:start" });
        throw error;
      }

      const adapterError = new ProtocolAdapterError(
        "opcua",
        `OPC UA adapter failed to start: ${error instanceof Error ? error.message : String(error)}`,
        "Check OPC UA port/network settings and retry.",
      );
      this.#bus?.emit("engine:error", { error: adapterError, context: "opcua:start" });
      throw adapterError;
    }
  }

  /**
   * Stores the latest graph snapshot for structural operations (asset
   * creation, initial value seeding) and triggers the drain loop.
   * Steady-state value updates are driven by delta via the bus.
   */
  async onTick(graph: AssetGraphSnapshot): Promise<void> {
    if (this.#state !== "running") return;

    this.#pendingSnapshot = graph;
    if (this.#drainPromise) {
      await this.#drainPromise;
      return;
    }

    const drainPromise = this.#drainPendingSnapshots();
    this.#drainPromise = drainPromise;
    try {
      await drainPromise;
    } finally {
      if (this.#drainPromise === drainPromise) {
        this.#drainPromise = null;
      }
    }
  }

  /**
   * Stops the OPC UA adapter. Idempotent — safe to call multiple times.
   * If currently stopping, awaits the existing stop promise.
   */
  async stop(): Promise<void> {
    if (this.#state === "stopped") {
      return;
    }

    if (this.#state === "stopping" && this.#stopPromise) {
      await this.#stopPromise;
      return;
    }

    this.#state = "stopping";

    this.#stopPromise = this.#performStop();
    try {
      await this.#stopPromise;
    } finally {
      this.#state = "stopped";
      this.#stopPromise = null;
    }
  }

  /** Returns current adapter metrics. */
  getMetrics(): AdapterMetrics {
    return {
      connected: this.#server !== null && this.#state === "running",
      messagesPublished: this.#messagesPublished,
      messagesAttempted: this.#messagesAttempted,
      messagesFiltered: 0,
      errorsCount: this.#errorsCount,
      rejectedWrites: this.#rejectedWrites.total,
      lastPublishMs: this.#lastPublishMs,
      health: this.#healthTracker.snapshot(),
      clients: {
        active: this.#server?.sessionCount ?? 0,
        subscriptions: this.#server?.subscriptionCount ?? 0,
      },
    };
  }

  /** Protocol-specific introspection: returns the OPC UA tag map. */
  introspect(): Record<string, unknown> {
    const manager = this.#addressSpaceManager;
    if (!manager) {
      return { tags: [] };
    }
    return { tags: manager.getTagMap() };
  }

  /** Resolved OPC UA endpoint URL after start(); includes the OS-assigned port. */
  get endpointUrl(): string | undefined {
    return this.#server?.endpointUrl;
  }

  /** Bound OPC UA port after start(); undefined when stopped. */
  get port(): number | undefined {
    const port = this.#server?.port;
    return isValidPort(port) ? port : undefined;
  }

  async #performStop(): Promise<void> {
    if (this.#bus) {
      if (this.#assetRemovedHandler) {
        this.#bus.off("asset:removed", this.#assetRemovedHandler);
        this.#assetRemovedHandler = null;
      }
      if (this.#tickCompleteHandler) {
        this.#bus.off("tick:complete", this.#tickCompleteHandler);
        this.#tickCompleteHandler = null;
      }
    }

    const server = this.#server;
    this.#server = null;

    if (server) {
      await server.stop();
    }

    this.#addressSpaceManager = null;
    this.#engineStartedAtMs = null;
    this.#pendingSnapshot = null;
    this.#drainPromise = null;
    this.#scopedAssetIds = null;
    this.#writeQueue.reset();
    this.#rejectedWrites.dispose();
  }

  #trackedWriter(): OPCUAMemberWriter | undefined {
    const runtime = this.#engine?.runtime;
    if (!runtime) return undefined;
    return {
      writeMember: (assetId, memberName, value) => {
        const result = runtime.writeMember(assetId, memberName, value);
        if (!result.success) {
          this.#rejectedWrites.record(
            `${assetId}.${memberName}`,
            `${result.message} ${result.fix}`,
          );
        }
        return result;
      },
    };
  }

  #handleTickComplete(graph: AssetGraphSnapshot, delta: AssetGraphDelta): void {
    if (this.#state !== "running") return;
    for (const mc of delta.memberChanged) {
      const node = graph.assets.get(mc.assetId);
      if (node !== undefined && !isInOpcuaScope(node)) {
        continue;
      }
      if (
        node === undefined &&
        this.#scopedAssetIds !== null &&
        !this.#scopedAssetIds.has(mc.assetId)
      ) {
        continue;
      }
      this.#writeQueue.upsertWrite(
        mc,
        this.#useWallClockTimestamps
          ? (mc.observedAtMs ?? this.#dependencies.nowEpochMs())
          : undefined,
      );
    }
  }

  async #drainPendingSnapshots(): Promise<void> {
    while (this.#state === "running") {
      const pending = this.#pendingSnapshot;
      if (!pending) return;
      this.#pendingSnapshot = null;
      await this.#processGraph(pending);
    }
  }

  async #processGraph(graph: AssetGraphSnapshot): Promise<void> {
    const manager = this.#addressSpaceManager;
    if (!manager || this.#state !== "running") {
      return;
    }

    const startMs = performance.now();
    let budgetExhausted = false;
    const scopedAssetIds = new Set<string>();

    for (const [, node] of graph.assets) {
      if (!isInOpcuaScope(node)) continue;
      scopedAssetIds.add(node.id);

      try {
        if (!manager.hasAsset(node.id)) {
          if (budgetExhausted) {
            continue;
          }

          manager.createTypedAsset(
            node.id,
            node.browsePath,
            node.assetType,
            node.memberDefs,
            node.methodDefs,
          );

          this.#writeQueue.upsertSeed(node.id);

          if (performance.now() - startMs > CREATION_TIME_BUDGET_MS) {
            budgetExhausted = true;
          }
        }
      } catch (error) {
        this.#errorsCount++;
        this.#messagesAttempted++;
        this.#bus?.emit("engine:error", {
          error:
            error instanceof Error
              ? error
              : new ProtocolAdapterError(
                  "opcua",
                  `Failed to process node "${node.id}": ${String(error)}`,
                  "Check the OPC UA address space configuration and member definitions.",
                ),
          context: "opcua:node-processing",
        });
      }
    }
    this.#scopedAssetIds = scopedAssetIds;

    const seedResult = this.#writeQueue.seed(
      manager,
      graph,
      this.#writeBudget,
      this.#state === "running",
    );
    this.#messagesPublished += seedResult.published;
    this.#messagesAttempted += seedResult.attempted;
    this.#errorsCount += seedResult.errors;

    const pendingBefore = this.#writeQueue.pendingCount;

    const drainResult = this.#writeQueue.drain(
      manager,
      graph,
      this.#writeBudget,
      this.#state === "running",
    );
    this.#messagesPublished += drainResult.published;
    this.#messagesAttempted += drainResult.attempted;
    this.#errorsCount += drainResult.errors;

    this.#lastPublishMs = performance.now() - startMs;

    const pendingAfter = this.#writeQueue.pendingCount;
    const completed = pendingBefore - pendingAfter;
    const transition = this.#healthTracker.update(pendingAfter, completed);
    emitHealthTransition(this.#bus, "opcua", transition, this.#healthTracker);
  }

  #handleAssetRemoved(event: { readonly id: string }): void {
    const manager = this.#addressSpaceManager;
    if (!manager || this.#state !== "running") {
      return;
    }

    manager.removeAssetById(event.id);
    this.#writeQueue.clearAsset(event.id);
    this.#scopedAssetIds?.delete(event.id);
  }

  #sourceTimeMs(simTimestampSeconds: number, observedAtMs: number | undefined): number {
    if (this.#useWallClockTimestamps) return observedAtMs ?? this.#dependencies.nowEpochMs();
    return resolveSimEpochMs(
      this.#engineStartedAtMs,
      simTimestampSeconds,
      this.#dependencies.nowEpochMs,
    );
  }
}

function isInOpcuaScope(node: AssetNodeSnapshot): boolean {
  return node.protocolScope === undefined || node.protocolScope.includes("opcua");
}

export type { OPCUAAdapterBus, OPCUAAdapterDependencies };
export { OPCUAAdapter };
