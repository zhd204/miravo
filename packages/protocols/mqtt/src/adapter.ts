import type { ControlPlaneTransport } from "@miravo/core";
import type {
  AdapterMetrics,
  AssetGraphDelta,
  AssetGraphSnapshot,
  MemberChanged,
  ProtocolAdapter,
  ProtocolConfig,
  UNSSnapshot,
  UNSValue,
} from "@miravo/shared";
import {
  emitHealthTransition,
  FactoryNameSchema,
  HealthTracker,
  isValidPort,
  MQTTProtocolConfigSchema,
  ProtocolAdapterError,
  resolveSimEpochMs,
  TimestampModeSchema,
  toError,
} from "@miravo/shared";
import type { PublishPacket } from "aedes";
import type { MqttClient } from "mqtt";
import { connect } from "mqtt";
import { MQTTControlTransport } from "./control-transport.ts";
import { EmbeddedBroker } from "./embedded.ts";
import type { AdapterDependencies, ClientEventHandlers, StreamLike } from "./mqtt-utils.ts";
import {
  buildConnectOptions,
  captureSnapshot,
  DEFAULT_DEPENDENCIES,
  DEFAULT_EMBEDDED_BIND_HOST,
  DEFAULT_EMBEDDED_DRAIN_BUDGET,
  nanoid,
  resolveEmbeddedBrokerUrl,
  sanitizeDep,
} from "./mqtt-utils.ts";
import { serializePayload, serializePlainPayload } from "./payload.ts";
import { isInMqttScope, UNSProjection } from "./uns-projection.ts";

/**
 * Minimal event-emission surface required by this package.
 * Keeps protocols decoupled from the core EventBus implementation.
 */
interface AdapterBusEmitter {
  emit(type: "engine:error", event: { readonly error: Error; readonly context: string }): void;
  emit(type: "engine:warn", event: { readonly message: string; readonly context: string }): void;
}

/**
 * Full bus interface for delta-driven MQTT adapter behavior.
 * Extends AdapterBusEmitter with event subscription for tick:complete and asset:removed.
 * The core EventBus satisfies this interface.
 */
interface MQTTAdapterBus extends AdapterBusEmitter {
  on(
    type: "tick:complete",
    handler: (event: {
      readonly simulationEpochMs?: number | undefined;
      readonly graph: AssetGraphSnapshot;
      readonly delta: AssetGraphDelta;
    }) => void,
  ): void;
  on(type: "asset:removed", handler: (event: { readonly id: string }) => void): void;
  // biome-ignore lint/suspicious/noExplicitAny: mitt off() requires broad handler type for compatibility
  off(type: "tick:complete", handler: (...args: any[]) => void): void;
  // biome-ignore lint/suspicious/noExplicitAny: mitt off() requires broad handler type for compatibility
  off(type: "asset:removed", handler: (...args: any[]) => void): void;
}

/** Runtime check: does the bus support on/off for delta-driven behavior? */
function isFullBus(bus: AdapterBusEmitter): bus is MQTTAdapterBus {
  const candidate = bus as MQTTAdapterBus;
  return typeof candidate.on === "function" && typeof candidate.off === "function";
}

/** Reconnect policy parsed from MQTTReconnectSchema. */
interface ReconnectConfig {
  readonly maxAttempts: number;
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
}

type PublishMode = "embedded" | "external";

/**
 * MQTT protocol adapter that publishes every UNS path as its own MQTT topic.
 * Supports either an embedded broker (aedes) or an external broker URL.
 *
 * Timestamp behavior:
 * - Incoming UNS timestamps are simulation seconds.
 * - `simulation` mode publishes sim-anchored epoch ms (`simSecondsToEpochMs`).
 * - `wall-clock` mode publishes the UTC time the engine stamped on each value, never a publish time.
 */
class MQTTAdapter implements ProtocolAdapter {
  readonly name = "mqtt";

  #client: MqttClient | null = null;
  #embeddedBroker: EmbeddedBroker | null = null;
  #clientHandlers: ClientEventHandlers | null = null;
  #publishMode: PublishMode | null = null;
  #connected = false;
  #publicationHold: ReturnType<typeof setTimeout> | null = null;
  #starting = false;
  #stopped = false;
  #stopping: Promise<void> | null = null;
  #drainPromise: Promise<void> | null = null;
  #pendingSnapshot: AssetGraphSnapshot | null = null;
  #retain = false;
  #plainPayload = false;
  #useWallClockTimestamps = false;
  #messagesPublished = 0;
  #messagesAttempted = 0;
  #messagesFiltered = 0;
  #errorsCount = 0;
  #lastPublishMs = 0;
  #healthTracker = new HealthTracker();
  #engineStartedAtMs: number | null = null;
  #dependencies: AdapterDependencies;
  /** RBE: whether Report By Exception filtering is active. */
  #rbeEnabled = false;
  /** RBE: absolute deadband for numeric values. */
  #rbeDeadband = 0;
  /** RBE: last published value per UNS path, used for change detection.
   *  Stores only value+quality (not timestamp/metadata) to avoid pinning
   *  old snapshot metadata objects in memory across ticks. */
  #lastPublished: Map<
    string,
    { readonly value: UNSValue["value"]; readonly quality: UNSValue["quality"] }
  > = new Map();
  /** Partial delivery: rotating cursor index for fair topic coverage across ticks. */
  #cursor = 0;
  /** Broker URL stored after initial connection, used for reconnect attempts. */
  #brokerUrl: string | null = null;
  /** Active reconnect delay timer. Cleared in stop(). */
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Number of consecutive failed reconnect attempts (reset on success). */
  #reconnectAttempts = 0;
  #reconnectInFlight: symbol | null = null;
  /** Parsed reconnect policy; null means reconnect is disabled. */
  #reconnectConfig: ReconnectConfig | null = null;
  /** Broker credentials; null means anonymous. */
  #credentials: { username: string; password?: string | undefined } | null = null;
  /** Factory identity used in MQTT clientId generation. */
  #factoryName = "default";
  /** Consecutive ticks skipped because the client was disconnected. */
  #disconnectedSkips = 0;
  /** UNS projection: converts asset graph to flat topic/value map. */
  #projection: UNSProjection | null = null;
  /** Configurable drain budget for embedded mode (default: 16_384). */
  #embeddedDrainBudget = DEFAULT_EMBEDDED_DRAIN_BUDGET;
  /** Configurable batch size: synchronous publishes before yielding. Overrides dependencies default. */
  #publishBatchSize: number | null = null;

  /** Per-topic latest pending publish. Coalesces to latest value per topic. */
  #pendingPublishes: Map<string, Readonly<UNSValue>> = new Map();
  /** True once the first full projection has been seeded into #pendingPublishes. */
  #coldStartSeeded = false;
  #retainedTopics = new Map<string, symbol | null>();
  #pendingDeletes = new Set<string>();
  /** Maps assetId → set of projected topic paths for cleanup on removal. */
  #assetTopics: Map<string, Set<string>> = new Map();
  /** Bus handler ref for tick:complete cleanup. */
  #tickCompleteHandler:
    | ((event: {
        readonly simulationEpochMs?: number | undefined;
        readonly graph: AssetGraphSnapshot;
        readonly delta: AssetGraphDelta;
      }) => void)
    | null = null;
  /** Bus handler ref for asset:removed cleanup. */
  #assetRemovedHandler: ((event: { readonly id: string }) => void) | null = null;
  /** Last asset graph snapshot, stored for introspection. */
  #lastGraph: AssetGraphSnapshot | null = null;

  /**
   * @param bus Optional engine-compatible emitter used for non-fatal adapter errors.
   *   When the bus also supports on/off (MQTTAdapterBus), the adapter subscribes
   *   to tick:complete for delta-driven publish and asset:removed for cleanup.
   * @param dependencies Optional test seams for clock and stream behavior.
   */
  constructor(
    private readonly bus?: AdapterBusEmitter,
    dependencies?: Partial<AdapterDependencies>,
  ) {
    this.#dependencies = {
      now: dependencies?.now ?? DEFAULT_DEPENDENCIES.now,
      nowEpochMs: dependencies?.nowEpochMs ?? DEFAULT_DEPENDENCIES.nowEpochMs,
      getStream: dependencies?.getStream ?? DEFAULT_DEPENDENCIES.getStream,
      connectTimeoutMs: dependencies?.connectTimeoutMs ?? DEFAULT_DEPENDENCIES.connectTimeoutMs,
      yieldToEventLoop: dependencies?.yieldToEventLoop ?? DEFAULT_DEPENDENCIES.yieldToEventLoop,
      publishBatchSize: sanitizeDep(
        dependencies?.publishBatchSize,
        DEFAULT_DEPENDENCIES.publishBatchSize,
      ),
      embeddedPublishTimeoutMs: sanitizeDep(
        dependencies?.embeddedPublishTimeoutMs,
        DEFAULT_DEPENDENCIES.embeddedPublishTimeoutMs,
      ),
    };
  }

  /**
   * Starts MQTT connectivity and validates adapter-specific protocol config.
   * Captures a fallback `engineStartedAtMs`, replaced by the engine's anchor on the first tick.
   */
  async start(config: ProtocolConfig): Promise<void> {
    if (this.#stopping !== null) {
      throw new ProtocolAdapterError(
        this.name,
        "Adapter is currently stopping.",
        "Await `stop()` completion before starting the MQTT adapter again.",
      );
    }

    if (this.#starting || this.#client || this.#embeddedBroker) {
      throw new ProtocolAdapterError(
        this.name,
        "Adapter is already running.",
        "Call `stop()` before starting the MQTT adapter again.",
      );
    }

    this.#starting = true;
    this.#stopped = false;
    const startEpochMs = this.#dependencies.nowEpochMs();
    let client: MqttClient | null = null;
    let embeddedBroker: EmbeddedBroker | null = null;
    let handlers: ClientEventHandlers | null = null;

    try {
      const mqttConfig = this.#parseConfig(config);
      const publishMode: PublishMode = mqttConfig.embedded ? "embedded" : "external";

      if (!mqttConfig.embedded && !mqttConfig.external) {
        throw new ProtocolAdapterError(
          this.name,
          "External MQTT mode requires an external broker URL.",
          'Provide `external: "mqtt://host:1883"` or set `embedded: true`.',
        );
      }

      if (mqttConfig.embedded) {
        embeddedBroker = new EmbeddedBroker();
        await embeddedBroker.start(mqttConfig.port, mqttConfig.host, mqttConfig.brokerConcurrency);
      }

      this.#throwIfStopped();

      const brokerUrl = mqttConfig.embedded
        ? resolveEmbeddedBrokerUrl(mqttConfig.host, embeddedBroker?.port ?? mqttConfig.port)
        : mqttConfig.external;

      if (!brokerUrl) {
        throw new ProtocolAdapterError(
          this.name,
          "Unable to resolve MQTT broker URL.",
          "Set `embedded: true` or provide a valid `external` MQTT URL.",
        );
      }

      const credentials =
        mqttConfig.username !== undefined
          ? { username: mqttConfig.username, password: mqttConfig.password }
          : undefined;

      if (publishMode === "external") {
        client = connect(
          buildConnectOptions(
            brokerUrl,
            `miravo-${mqttConfig.factoryName}-${nanoid(8)}`,
            credentials,
            this.#dependencies.connectTimeoutMs,
          ),
        );
        handlers = this.#registerClientHandlers(client);

        await this.#waitForInitialConnection(client, this.#dependencies.connectTimeoutMs);
      }

      this.#throwIfStopped();

      this.#client = client;
      this.#embeddedBroker = embeddedBroker;
      this.#clientHandlers = handlers;
      this.#publishMode = publishMode;
      this.#retain = mqttConfig.retain;
      this.#plainPayload = mqttConfig.payload === "plain";
      this.#useWallClockTimestamps = mqttConfig.timestampMode === "wall-clock";
      this.#connected =
        publishMode === "embedded" ? embeddedBroker?.isReady === true : client?.connected === true;
      this.#messagesPublished = 0;
      this.#messagesAttempted = 0;
      this.#messagesFiltered = 0;
      this.#errorsCount = 0;
      this.#lastPublishMs = 0;
      this.#engineStartedAtMs = startEpochMs;
      this.#brokerUrl = brokerUrl;
      this.#reconnectConfig = publishMode === "external" ? (mqttConfig.reconnect ?? null) : null;
      this.#reconnectAttempts = 0;
      this.#reconnectInFlight = null;
      this.#credentials = publishMode === "external" ? (credentials ?? null) : null;
      this.#factoryName = mqttConfig.factoryName;
      this.#rbeEnabled = mqttConfig.rbe?.enabled ?? false;
      this.#rbeDeadband = mqttConfig.rbe?.deadband ?? 0;
      this.#embeddedDrainBudget = mqttConfig.drainBudget ?? DEFAULT_EMBEDDED_DRAIN_BUDGET;
      this.#publishBatchSize = mqttConfig.batchSize ?? null;
      this.#projection = new UNSProjection({
        includeProperties: false,
        metadataMode: mqttConfig.metadata,
      });
      this.#lastPublished.clear();
      this.#cursor = 0;
      this.#pendingSnapshot = null;
      this.#drainPromise = null;
      this.#pendingPublishes = new Map();
      this.#coldStartSeeded = false;
      this.#assetTopics = new Map();

      // Subscribe to bus events for delta-driven behavior when available
      if (this.bus && isFullBus(this.bus)) {
        const fullBus = this.bus;

        this.#tickCompleteHandler = (event) => {
          // The engine anchor replaces the start-time fallback, so all adapters share one timeline.
          this.#engineStartedAtMs = event.simulationEpochMs ?? this.#engineStartedAtMs;
          this.#handleTickComplete(event.graph, event.delta);
        };
        fullBus.on("tick:complete", this.#tickCompleteHandler);

        this.#assetRemovedHandler = (event) => {
          this.#handleAssetRemoved(event);
        };
        fullBus.on("asset:removed", this.#assetRemovedHandler);
      } else {
        this.#tickCompleteHandler = null;
        this.#assetRemovedHandler = null;
      }
    } catch (error) {
      // startup must be all-or-nothing; never leave partial client/server state behind
      await this.#rollbackStart(client, handlers, embeddedBroker);
      const startError = this.#toStartError(error);
      this.#errorsCount++;
      this.#emitEngineError(startError, "mqtt:start");
      throw startError;
    } finally {
      this.#starting = false;
    }
  }

  /** Hold this adapter's telemetry for at most five minutes. Control traffic stays connected. */
  pausePublication(): () => void {
    if (this.#stopped || !this.#connected || this.#publicationHold) {
      throw new Error("Wait for connected, active MQTT publication before pausing telemetry.");
    }
    const release = () => {
      if (this.#publicationHold !== hold) return;
      clearTimeout(hold);
      this.#publicationHold = null;
      this.#pendingPublishes.clear();
      this.#lastPublished.clear();
      this.#coldStartSeeded = false;
    };
    const hold = setTimeout(release, 300_000);
    this.#publicationHold = hold;
    return release;
  }

  /**
   * Stores the latest graph snapshot and populates the pending publish queue.
   *
   * When a full bus is available (delta-driven mode), the first tick seeds the
   * queue from a full graph projection (cold start). Subsequent ticks rely on
   * delta entries arriving via the bus tick:complete handler.
   *
   * When no full bus is available, every tick does a full graph projection
   * (no-bus mode).
   *
   * The drain loop publishes pending entries with cursor rotation, RBE deadband,
   * batch yielding, and backpressure handling.
   */
  async onTick(graph: AssetGraphSnapshot): Promise<void> {
    if (this.#stopped) {
      return;
    }

    this.#lastGraph = graph;

    if (!this.#tickCompleteHandler) {
      // No event bus: full projection on every tick (no-bus mode)
      this.#populateFromProjection(graph);
    } else if (!this.#coldStartSeeded) {
      // Seed from the current graph on startup or retained-state reconnect.
      this.#populateFromProjection(graph);
      this.#coldStartSeeded = true;
    }

    await this.#drain(graph);
    if (
      !this.#reconnectInFlight &&
      !this.#publicationHold &&
      this.#pendingDeletes.size &&
      this.#client?.connected
    )
      this.#drainRetainedDeletes(this.#client);
  }

  async #drain(graph: AssetGraphSnapshot): Promise<void> {
    if (this.#publicationHold || this.#pendingPublishes.size === 0) {
      return;
    }

    // Use pendingSnapshot as a coalescing flag for the drain loop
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

  async #drainPendingSnapshots(): Promise<void> {
    while (!this.#stopped && !this.#publicationHold) {
      if (!this.#pendingSnapshot) {
        return;
      }

      this.#pendingSnapshot = null;

      if (this.#pendingPublishes.size === 0) {
        continue;
      }

      await this.#processTick(this.#pendingPublishes);
    }
  }

  async #processTick(snapshot: UNSSnapshot): Promise<void> {
    if (this.#stopped) {
      return;
    }

    if (this.#rbeEnabled) {
      // RBE pruning is handled elsewhere:
      // - No-bus mode: in #populateFromProjection (runs even for empty snapshots)
      // - Bus mode: via #handleInstanceRemoved on asset:removed events
    } else if (this.#lastPublished.size > 0) {
      this.#lastPublished.clear();
    }

    const sizeBefore = snapshot.size;

    if (snapshot.size === 0) {
      // nothing to drain
    } else if (this.#publishMode === "embedded") {
      const broker = this.#embeddedBroker;
      if (!broker?.isReady) {
        this.#handleDisconnected(snapshot, "embedded broker unavailable");
      } else {
        this.#disconnectedSkips = 0;
        await this.#processEmbeddedTick(snapshot, broker);
      }
    } else {
      const client = this.#client;
      if (!client?.connected) {
        this.#handleDisconnected(snapshot, "client disconnected");
      } else {
        this.#disconnectedSkips = 0;
        await this.#processExternalTick(snapshot, client);
      }
    }

    const completed = sizeBefore - this.#pendingPublishes.size;
    const transition = this.#healthTracker.update(this.#pendingPublishes.size, completed);
    emitHealthTransition(this.bus, "mqtt", transition, this.#healthTracker);
  }

  async #processExternalTick(snapshot: UNSSnapshot, client: MqttClient): Promise<void> {
    if (snapshot.size === 0) return;
    const stream = this.#dependencies.getStream(client);
    // Stream can be transiently unavailable during reconnect/teardown windows.
    if (!stream) {
      return;
    }

    // Raise maxListeners to match snapshot size so mqtt.js drain listeners
    // don't trigger a false MaxListenersExceededWarning. Only raise, never lower.
    const currentMax = stream.getMaxListeners?.() ?? 0;
    if (snapshot.size > currentMax) {
      stream.setMaxListeners?.(snapshot.size);
    }

    // Pre-loop backpressure: if the buffer is ALREADY full from a previous tick
    // that hasn't drained, skip this tick entirely and advance cursor for fairness.
    // We do NOT check mid-loop because writableLength grows monotonically during
    // a synchronous publish burst — it can't drain until we yield to the event loop.
    // That intra-tick growth is expected, not real congestion.
    if (this.#isBackpressured(stream)) {
      if (this.#stopped) {
        return;
      }
      this.#errorsCount++;
      this.#emitEngineError(
        this.#toOperationalError(
          `Backpressure: socket buffer full at tick start (${snapshot.size} messages skipped).`,
          "Reduce tick throughput or scale MQTT broker/network capacity to clear socket buffers.",
        ),
        "mqtt:backpressure",
      );
      // Advance cursor so next tick starts from a different position (fair rotation)
      this.#cursor = (this.#cursor + 1) % snapshot.size;
      return;
    }

    const { topicKeys, topicValues } = captureSnapshot(snapshot);
    const total = snapshot.size;
    const startIdx = this.#cursor % total;
    const startedAt = this.#dependencies.now();

    let processed = 0;
    let sinceYield = 0;
    for (let i = 0; i < total; i++) {
      if (this.#publicationHold || this.#stopped || this.#client !== client || !client.connected) {
        break;
      }

      const idx = (startIdx + i) % total;
      processed = i + 1;
      const topicPath = topicKeys[idx];
      if (!topicPath) continue;
      const value = this.#tickCompleteHandler ? snapshot.get(topicPath) : topicValues[idx];
      if (!value) continue;

      // RBE: skip values that haven't changed beyond the deadband
      if (this.#rbeEnabled && !this.#hasChanged(topicPath, value)) {
        this.#messagesFiltered++;
        this.#acknowledgePendingPublish(topicPath, value);
        continue;
      }

      try {
        this.#publish(client, topicPath, value);
        if (this.#retain && (this.#reconnectConfig || this.#assetRemovedHandler)) {
          this.#retainedTopics.set(topicPath, null);
        }
        this.#messagesAttempted++;
        if (this.#rbeEnabled) {
          this.#lastPublished.set(topicPath, { value: value.value, quality: value.quality });
        }
        this.#acknowledgePendingPublish(topicPath, value);
      } catch (error) {
        if (this.#stopped) {
          break;
        }
        this.#acknowledgePendingPublish(topicPath, value);
        this.#errorsCount++;
        this.#emitEngineError(
          this.#toOperationalError(
            `Failed to publish topic "${topicPath}".`,
            "Verify MQTT broker connectivity and payload/topic validity, then retry.",
            error,
          ),
          "mqtt:publish",
        );
      }

      sinceYield++;
      if (
        sinceYield >= (this.#publishBatchSize ?? this.#dependencies.publishBatchSize) &&
        i < total - 1
      ) {
        sinceYield = 0;
        await this.#dependencies.yieldToEventLoop();
        if (this.#stopped || this.#client !== client || !client.connected) {
          break;
        }

        // With explicit yields between batches, writableLength can now drain.
        // Re-checking here catches mid-tick saturation without waiting for next tick.
        if (this.#isBackpressured(stream)) {
          const deferred = total - processed;
          this.#errorsCount++;
          this.#emitEngineError(
            this.#toOperationalError(
              `Backpressure: socket buffer filled mid-tick (${deferred} messages deferred after ${processed} processed).`,
              "Reduce tick throughput or scale MQTT broker/network capacity to clear socket buffers.",
            ),
            "mqtt:backpressure",
          );
          break;
        }
      }
    }

    if (this.#stopped || this.#client !== client) {
      return;
    }

    // Advance cursor for next tick. When all entries were processed this wraps
    // to the same start index; when interrupted it continues from the first deferred entry.
    this.#cursor = (startIdx + processed) % total;

    this.#lastPublishMs = Math.max(0, this.#dependencies.now() - startedAt);

    // Detect growing backlog: more messages attempted than confirmed by callbacks.
    // A gap > 2× snapshot.size means at least 2 ticks' worth of data is buffered
    // in mqtt.js / the socket and hasn't been delivered to the broker yet.
    const backlog = this.#messagesAttempted - this.#messagesPublished;
    if (backlog > snapshot.size * 2) {
      this.#emitEngineError(
        this.#toOperationalError(
          `Publish backlog: ${backlog} unconfirmed messages (${this.#messagesAttempted} attempted, ${this.#messagesPublished} confirmed).`,
          "Scale broker/network throughput or reduce publish rate to keep confirmation backlog bounded.",
        ),
        "mqtt:backlog",
      );
    }
  }

  async #processEmbeddedTick(snapshot: UNSSnapshot, broker: EmbeddedBroker): Promise<void> {
    if (snapshot.size === 0) return;
    const { topicKeys, topicValues } = captureSnapshot(snapshot);
    const total = snapshot.size;
    const startIdx = this.#cursor % total;
    const startedAt = this.#dependencies.now();

    let processed = 0;
    let budgetUsed = 0;
    let batch: Promise<void>[] = [];

    for (let i = 0; i < total; i++) {
      if (
        this.#publicationHold ||
        this.#stopped ||
        this.#embeddedBroker !== broker ||
        !broker.isReady
      ) {
        break;
      }

      // Drain budget: cap per-cycle work to bound allocation rate and GC pressure.
      // Remaining entries stay in #pendingPublishes for the next drain cycle.
      // Budget check MUST precede `processed = i + 1` — the cursor depends on
      // processed reflecting the last fully-handled iteration.
      if (budgetUsed >= this.#embeddedDrainBudget) {
        break;
      }

      const idx = (startIdx + i) % total;
      processed = i + 1;
      const topicPath = topicKeys[idx];
      if (!topicPath) {
        continue;
      }
      const value = this.#tickCompleteHandler ? snapshot.get(topicPath) : topicValues[idx];
      if (!value) {
        continue;
      }

      if (this.#rbeEnabled && !this.#hasChanged(topicPath, value)) {
        this.#messagesFiltered++;
        this.#acknowledgePendingPublish(topicPath, value);
        continue;
      }

      try {
        this.#messagesAttempted++;
        budgetUsed++;
        batch.push(this.#publishEmbedded(broker, topicPath, value));
        if (this.#rbeEnabled) {
          this.#lastPublished.set(topicPath, { value: value.value, quality: value.quality });
        }
        this.#acknowledgePendingPublish(topicPath, value);
      } catch (error) {
        if (this.#stopped) {
          break;
        }
        this.#acknowledgePendingPublish(topicPath, value);
        this.#errorsCount++;
        this.#emitEngineError(
          this.#toOperationalError(
            `Failed to publish topic "${topicPath}".`,
            "Verify embedded broker health and payload/topic validity, then retry.",
            error,
          ),
          "mqtt:publish",
        );
      }

      if (
        batch.length >= (this.#publishBatchSize ?? this.#dependencies.publishBatchSize) &&
        i < total - 1
      ) {
        await this.#awaitBatchWithTimeout(batch, broker);
        batch = [];
        await this.#dependencies.yieldToEventLoop();
        if (this.#stopped || this.#embeddedBroker !== broker || !broker.isReady) {
          break;
        }
      }
    }

    if (batch.length > 0) {
      await this.#awaitBatchWithTimeout(batch, broker);
    }

    if (this.#stopped || this.#embeddedBroker !== broker) {
      return;
    }

    this.#cursor = (startIdx + processed) % total;
    this.#lastPublishMs = Math.max(0, this.#dependencies.now() - startedAt);
  }

  /**
   * Stops client/broker resources and transitions adapter to a disconnected state.
   * Shutdown is best-effort: cleanup continues even if one step fails.
   */
  async stop(): Promise<void> {
    if (this.#stopping !== null) {
      await this.#stopping;
      return;
    }

    const stopPromise = this.#stopInternal();
    this.#stopping = stopPromise;
    try {
      await stopPromise;
    } finally {
      this.#stopping = null;
    }
  }

  /** Returns current connection and publish/error counters for observability. */
  /** Returns the underlying MQTT client, or null if not started/connected. */
  getClient(): MqttClient | null {
    return this.#client;
  }

  /** Resolved broker URL after start(); includes the OS-assigned port in embedded mode. */
  get brokerUrl(): string | null {
    return this.#brokerUrl;
  }

  /** Bound embedded broker port after start(); undefined for external or stopped mode. */
  get port(): number | undefined {
    const port = this.#embeddedBroker?.port;
    return isValidPort(port) ? port : undefined;
  }

  getControlTransport(): ControlPlaneTransport | null {
    if (this.#publishMode === null) {
      return null;
    }
    return new MQTTControlTransport(this);
  }

  getMetrics(): AdapterMetrics {
    return {
      connected: this.#connected,
      brokerConnected: this.#connected,
      publishing: this.#connected && !this.#publicationHold,
      messagesPublished: this.#messagesPublished,
      messagesAttempted: this.#messagesAttempted,
      messagesFiltered: this.#messagesFiltered,
      errorsCount: this.#errorsCount,
      lastPublishMs: this.#lastPublishMs,
      health: this.#healthTracker.snapshot(),
      ...(this.#embeddedBroker
        ? {
            clients: {
              active: this.#embeddedBroker.clientCount,
              subscriptions: this.#embeddedBroker.subscriptionCount,
            },
          }
        : {}),
    };
  }

  /** Protocol-specific introspection: returns the MQTT tag (topic) map. */
  introspect(): Record<string, unknown> {
    const graph = this.#lastGraph;
    if (!graph) {
      return { tags: [] };
    }

    const tags: Array<{
      readonly topic: string;
      readonly assetId: string;
      readonly memberName: string;
      readonly dataType: string;
      readonly access: string;
      readonly unit: string | undefined;
    }> = [];

    for (const [id, node] of graph.assets) {
      if (!isInMqttScope(node)) continue;
      const pathPrefix = node.browsePath.join("/");
      for (const [memberName, def] of node.memberDefs) {
        // Mirror UNSProjection: it publishes every member that has a value, properties included
        if (!node.members.has(memberName)) continue;
        tags.push({
          topic: `${pathPrefix}/${memberName}`,
          assetId: id,
          memberName,
          dataType: def.dataType,
          access: def.access,
          unit: def.unit,
        });
      }
    }

    return { tags };
  }

  /**
   * Populates #pendingPublishes from a full graph projection.
   * Used for cold start and no-bus mode.
   *
   * In no-bus mode, the pending map is cleared first to preserve the old
   * coalescing behavior where only the latest snapshot matters.
   */
  #populateFromProjection(graph: AssetGraphSnapshot): void {
    const isDeltaDriven = this.#tickCompleteHandler !== null;
    if (!isDeltaDriven) {
      this.#pendingPublishes.clear();
    }
    const projected = this.#flattenGraph(graph);
    if (this.#reconnectInFlight && this.#client?.connected) {
      for (const [topic, deletion] of this.#retainedTopics) {
        if (deletion === null && !projected.has(topic)) this.#pendingDeletes.add(topic);
      }
    }
    for (const [topic, value] of projected) {
      this.#pendingDeletes.delete(topic);
      this.#pendingPublishes.set(topic, this.#withCaptureTime(value));
    }

    // In no-bus mode, prune RBE cache for topics absent from this projection.
    // This runs even for empty snapshots so disappeared topics are cleared.
    if (!isDeltaDriven && this.#rbeEnabled) {
      this.#pruneLastPublished(projected);
    }

    // Track topic → asset mapping for cleanup on removal (bus mode only;
    // in no-bus mode #instanceTopics is never consumed and would leak).
    if (isDeltaDriven) {
      for (const [, node] of graph.assets) {
        if (!isInMqttScope(node)) continue;
        const pathPrefix = node.browsePath.join("/");
        let topics = this.#assetTopics.get(node.id);
        if (!topics) {
          topics = new Set();
          this.#assetTopics.set(node.id, topics);
        }
        for (const memberName of node.members.keys()) {
          topics.add(`${pathPrefix}/${memberName}`);
        }
      }
    }
  }

  /**
   * Upserts delta entries into the pending publish queue.
   * Called from the bus tick:complete handler.
   */
  #handleTickComplete(graph: AssetGraphSnapshot, delta: AssetGraphDelta): void {
    if (this.#stopped || !this.#projection) return;

    this.#lastGraph = graph;
    for (const mc of delta.memberChanged) {
      this.#upsertFromDelta(graph, mc);
    }
  }

  /** Maps a single MemberChanged entry to an MQTT topic and upserts into pending publishes. */
  #upsertFromDelta(graph: AssetGraphSnapshot, mc: MemberChanged): void {
    if (!this.#projection) return;
    const result = this.#projection.projectMember(
      graph,
      mc.assetId,
      mc.memberName,
      mc.value,
      mc.quality,
    );
    if (!result) return;

    this.#pendingDeletes.delete(result.topic);
    this.#pendingPublishes.set(result.topic, this.#withCaptureTime(result.unsValue));

    let topics = this.#assetTopics.get(mc.assetId);
    if (!topics) {
      topics = new Set();
      this.#assetTopics.set(mc.assetId, topics);
    }
    topics.add(result.topic);
  }

  /** Handles dynamic asset removal: clears pending publishes and RBE state. */
  #handleAssetRemoved(event: { readonly id: string }): void {
    if (this.#lastGraph?.assets.has(event.id)) {
      const assets = new Map(this.#lastGraph.assets);
      assets.delete(event.id);
      this.#lastGraph = { ...this.#lastGraph, assets };
    }
    const topics = this.#assetTopics.get(event.id);
    if (topics) {
      for (const topic of topics) {
        if (this.#retain) {
          this.#publishRetainedTombstone(topic);
        }
        this.#pendingPublishes.delete(topic);
        this.#lastPublished.delete(topic);
      }
      this.#assetTopics.delete(event.id);
    }
    this.#projection?.pruneAsset(event.id);
  }

  /** Warns on repeated delivery skips when the current publish target is unavailable. */
  #handleDisconnected(snapshot: UNSSnapshot, target: string): void {
    this.#disconnectedSkips++;
    if (this.#disconnectedSkips === 1 || this.#disconnectedSkips % 5 === 0) {
      this.#emitEngineError(
        this.#toOperationalError(
          `MQTT ${target} — ${snapshot.size} messages deferred (${this.#disconnectedSkips} consecutive skipped tick(s)).`,
          "Restore MQTT connectivity or reduce tick throughput until the publish target recovers.",
        ),
        "mqtt:disconnected",
      );
    }
  }

  /** Parses adapter config and maps Zod errors to actionable protocol errors. */
  #parseConfig(config: ProtocolConfig) {
    const parsed = MQTTProtocolConfigSchema.safeParse(config);
    if (!parsed.success) {
      // Detect embedded+external conflict from the raw data rather than
      // matching Zod's refine message string (which is brittle across rewording).
      const raw = config as Record<string, unknown>;
      const isConflict = typeof raw["external"] === "string" && raw["embedded"] !== false;
      const hasPasswordWithoutUsername =
        typeof raw["password"] === "string" && typeof raw["username"] !== "string";
      const fix = isConflict
        ? "Set `embedded: false` when using an external broker URL."
        : hasPasswordWithoutUsername
          ? "Add `username` when using `password`."
          : "Provide a valid MQTT config with `embedded`, `port`, `external`, and `retain` fields.";
      throw new ProtocolAdapterError(
        this.name,
        `Invalid MQTT configuration: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
        fix,
      );
    }

    const rawSimulationName = (config as Record<string, unknown>)["factoryName"] ?? "default";
    const templateBundleNameParse = FactoryNameSchema.safeParse(rawSimulationName);
    if (!templateBundleNameParse.success) {
      throw new ProtocolAdapterError(
        this.name,
        `Invalid factory name "${String(rawSimulationName)}" for MQTT client identity.`,
        "Set a valid factory name via --name or MIRAVO_NAME (lowercase letters, numbers, hyphens).",
      );
    }

    const rawHost = (config as Record<string, unknown>)["host"];
    const host =
      rawHost === undefined
        ? DEFAULT_EMBEDDED_BIND_HOST
        : typeof rawHost === "string" && rawHost.trim().length > 0
          ? rawHost.trim()
          : null;
    if (host === null) {
      throw new ProtocolAdapterError(
        this.name,
        `Invalid MQTT bind host "${String(rawHost)}".`,
        "Set `host` to a non-empty hostname or IP address (for example, `127.0.0.1` or `0.0.0.0`).",
      );
    }

    const timestampMode = TimestampModeSchema.default("simulation").safeParse(
      (config as Record<string, unknown>)["source_timestamp_mode"],
    );
    if (!timestampMode.success) {
      throw new ProtocolAdapterError(
        this.name,
        "Invalid MQTT source_timestamp_mode.",
        "Set `settings.timestamp_mode` in the template to `simulation` or `wall-clock`.",
      );
    }

    return {
      ...parsed.data,
      timestampMode: timestampMode.data,
      factoryName: templateBundleNameParse.data,
      host,
      drainBudget: parsed.data.drain_budget,
      batchSize: parsed.data.batch_size,
      brokerConcurrency: parsed.data.broker_concurrency,
    };
  }

  /** Publish a control-plane topic through the active MQTT mode. */
  publishControlTopic(topic: string, payload: string, retain = false): void {
    if (this.#stopped || this.#publishMode === null) {
      return;
    }

    if (this.#publishMode === "embedded") {
      const broker = this.#embeddedBroker;
      if (!broker?.isReady) {
        return;
      }
      void broker
        .publish({
          cmd: "publish",
          topic,
          payload: Buffer.from(payload, "utf8"),
          qos: 0,
          retain,
          dup: false,
        })
        .catch((error) => {
          this.#emitEngineError(
            new ProtocolAdapterError(
              this.name,
              `Failed to publish control topic "${topic}": ${toError(error).message}`,
              "Retry the command after the MQTT adapter reconnects, or inspect the embedded broker state.",
            ),
            "mqtt:control-publish",
          );
        });
      return;
    }

    const client = this.#client;
    if (!client?.connected) {
      return;
    }
    try {
      client.publish(topic, payload, { qos: 0, retain });
    } catch {
      // Publish can throw during shutdown or reconnect races — non-fatal.
    }
  }

  /** Registers client lifecycle listeners and keeps adapter metrics/state in sync. */
  #registerClientHandlers(client: MqttClient): ClientEventHandlers {
    const handlers: ClientEventHandlers = {
      connect: () => {
        if (this.#stopped) {
          return;
        }
        this.#connected = true;
        this.#reconnectAttempts = 0;
      },
      close: () => {
        if (this.#stopped) {
          return;
        }
        this.#connected = false;
        this.#scheduleReconnect();
      },
      offline: () => {
        if (this.#stopped) {
          return;
        }
        this.#connected = false;
      },
      error: (error: Error) => {
        if (this.#stopped) {
          return;
        }
        this.#connected = false;
        this.#errorsCount++;
        this.#emitEngineError(
          this.#toOperationalError(
            "MQTT client emitted an error.",
            "Verify broker connectivity and network stability, then monitor reconnect events.",
            error,
          ),
          "mqtt:client",
        );
      },
    };

    client.on("connect", handlers.connect);
    client.on("close", handlers.close);
    client.on("offline", handlers.offline);
    client.on("error", handlers.error);

    return handlers;
  }

  /** Detaches previously registered client listeners. */
  #unregisterClientHandlers(client: MqttClient, handlers: ClientEventHandlers): void {
    client.off("connect", handlers.connect);
    client.off("close", handlers.close);
    client.off("offline", handlers.offline);
    client.off("error", handlers.error);
  }

  /** Waits for first successful connection or fails on timeout/error/close. */
  #waitForInitialConnection(client: MqttClient, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (client.connected) {
        resolve();
        return;
      }

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out after ${timeoutMs}ms while connecting to MQTT broker.`));
      }, timeoutMs);

      const cleanup = () => {
        clearTimeout(timer);
        client.off("connect", onConnect);
        client.off("error", onError);
        client.off("close", onClose);
      };

      const onConnect = () => {
        cleanup();
        resolve();
      };

      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };

      const onClose = () => {
        cleanup();
        reject(new Error("MQTT client closed before initial connection was established."));
      };

      client.once("connect", onConnect);
      client.once("error", onError);
      client.once("close", onClose);
    });
  }

  /** Encodes a value as the JSON envelope or, in plain mode, the bare value text. */
  #encodePayload(value: UNSValue): Buffer {
    return this.#plainPayload
      ? serializePlainPayload(value)
      : serializePayload(
          value,
          this.#useWallClockTimestamps && value.observedAtMs !== undefined
            ? value.observedAtMs
            : this.#computeExternalTs(value.timestamp),
        );
  }

  /** Wall-clock fallback for a value without an engine stamp: when the adapter first saw it. */
  #withCaptureTime(value: Readonly<UNSValue>): Readonly<UNSValue> {
    if (!this.#useWallClockTimestamps || value.observedAtMs !== undefined) return value;
    return { ...value, observedAtMs: this.#dependencies.nowEpochMs() };
  }

  /**
   * Publishes one UNS value to one MQTT topic.
   * The payload timestamp follows the configured timestamp mode.
   */
  #publish(client: MqttClient, topic: string, value: UNSValue): void {
    client.publish(topic, this.#encodePayload(value), { qos: 0, retain: this.#retain }, (error) => {
      if (this.#stopped || this.#client !== client) return;
      if (error) {
        this.#errorsCount++;
        this.#emitEngineError(
          this.#toOperationalError(
            `Failed to publish topic "${topic}".`,
            "Verify MQTT broker connectivity and payload/topic validity, then retry.",
            error,
          ),
          "mqtt:publish",
        );
      } else {
        this.#messagesPublished++;
      }
    });
  }

  /** Clears one retained MQTT topic from the active broker. */
  #publishRetainedTombstone(topic: string): void {
    if (this.#stopped || this.#publishMode === null) {
      return;
    }

    const payload = Buffer.alloc(0);
    if (this.#publishMode === "embedded") {
      const broker = this.#embeddedBroker;
      if (!broker?.isReady) {
        return;
      }

      this.#messagesAttempted++;
      void broker
        .publish({
          cmd: "publish",
          topic,
          payload,
          qos: 0,
          retain: true,
          dup: false,
        })
        .then(
          () => {
            if (!this.#stopped && this.#embeddedBroker === broker) {
              this.#messagesPublished++;
            }
          },
          (error) => {
            if (this.#stopped || this.#embeddedBroker !== broker) return;
            this.#errorsCount++;
            this.#emitEngineError(
              this.#toOperationalError(
                `Failed to tombstone retained topic "${topic}".`,
                "Verify embedded broker health, then remove the asset again or clear the retained MQTT topic manually.",
                error,
              ),
              "mqtt:tombstone",
            );
          },
        );
      return;
    }

    const client = this.#client;
    if (!client?.connected || !this.#retainedTopics.has(topic)) return;

    const deletion = Symbol();
    this.#retainedTopics.set(topic, deletion);
    const qos = this.#reconnectConfig ? 1 : 0;
    try {
      this.#messagesAttempted++;
      client.publish(topic, payload, { qos, retain: true }, (error) => {
        if (this.#stopped || this.#client !== client) return;
        if (error) {
          this.#errorsCount++;
          this.#emitEngineError(
            this.#toOperationalError(
              `Failed to tombstone retained topic "${topic}".`,
              "Verify MQTT broker connectivity, then remove the asset again or clear the retained MQTT topic manually.",
              error,
            ),
            "mqtt:tombstone",
          );
        } else {
          if (this.#retainedTopics.get(topic) === deletion) this.#retainedTopics.delete(topic);
          this.#messagesPublished++;
        }
      });
    } catch (error) {
      this.#errorsCount++;
      this.#emitEngineError(
        this.#toOperationalError(
          `Failed to tombstone retained topic "${topic}".`,
          "Verify MQTT broker connectivity, then remove the asset again or clear the retained MQTT topic manually.",
          error,
        ),
        "mqtt:tombstone",
      );
    }
  }

  /** Removes a pending topic only if it has not been superseded by a newer value. */
  #acknowledgePendingPublish(topic: string, value: Readonly<UNSValue>): void {
    if (this.#pendingPublishes.get(topic) === value) {
      this.#pendingPublishes.delete(topic);
    }
  }

  /**
   * Publishes directly into the embedded broker.
   * Returns the broker promise; timeout is handled at the batch level in
   * #processEmbeddedTick via #awaitBatchWithTimeout.
   *
   * Callbacks guard on broker identity (`this.#embeddedBroker === broker`) to
   * prevent ghost callbacks from mutating state after a batch timeout fires or
   * after a stop()/start() lifecycle boundary.
   */
  #publishEmbedded(broker: EmbeddedBroker, topic: string, value: UNSValue): Promise<void> {
    const packet = this.#createEmbeddedPacket(topic, value);

    return broker.publish(packet).then(
      () => {
        if (!this.#stopped && this.#embeddedBroker === broker) {
          this.#messagesPublished++;
        }
      },
      (error) => {
        if (this.#stopped || this.#embeddedBroker !== broker) return;
        this.#errorsCount++;
        this.#emitEngineError(
          this.#toOperationalError(
            `Failed to publish topic "${topic}".`,
            "Verify embedded broker health and subscriber throughput, then retry.",
            error,
          ),
          "mqtt:publish",
        );
      },
    );
  }

  /**
   * Awaits a batch of embedded publish promises with a single shared timeout.
   * Replaces the previous per-publish setTimeout pattern — one timer per batch
   * instead of one per message eliminates thousands of timer handle allocations.
   *
   * Guards on broker identity so a stale timeout from a previous lifecycle
   * does not mutate state after a fast stop()/start() cycle.
   *
   * try/finally ensures the timer is always cleared, even if Promise.all
   * propagates an unexpected rejection through Promise.race.
   */
  async #awaitBatchWithTimeout(batch: Promise<void>[], broker: EmbeddedBroker): Promise<void> {
    if (batch.length === 0) return;

    const timeoutMs = this.#dependencies.embeddedPublishTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });

    let result: "done" | "timeout";
    try {
      result = await Promise.race([Promise.all(batch).then(() => "done" as const), timeout]);
    } catch {
      // #publishEmbedded never rejects (errors are swallowed internally),
      // but guard defensively so the timer is always cleaned up.
      result = "done";
    } finally {
      clearTimeout(timer);
    }

    if (result === "timeout" && !this.#stopped && this.#embeddedBroker === broker) {
      this.#errorsCount++;
      this.#emitEngineError(
        this.#toOperationalError(
          `Batch of ${batch.length} embedded publishes timed out after ${timeoutMs}ms.`,
          "Reduce MQTT load, use an external broker for higher sustained throughput, or retry after subscribers drain.",
        ),
        "mqtt:publish",
      );
    }
  }

  /** Builds a minimal QoS 0 publish packet for direct embedded-broker delivery. */
  #createEmbeddedPacket(topic: string, value: UNSValue): PublishPacket {
    return {
      cmd: "publish",
      topic,
      payload: this.#encodePayload(value),
      qos: 0,
      retain: this.#retain,
      dup: false,
    };
  }

  /** Ends the mqtt.js client with a bounded wait to avoid hanging shutdown. */
  #endClient(client: MqttClient, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };

      const timer = setTimeout(() => {
        // Force-close to prevent half-open sockets on network stalls.
        // Resolve/reject immediately after the timeout boundary; don't wait for callback.
        try {
          client.end(true, () => {});
        } catch {
          // ignore force-end errors on timeout path
        }
        settle(() => {
          reject(new Error(`Timed out after ${timeoutMs}ms while disconnecting MQTT client.`));
        });
      }, timeoutMs);
      try {
        client.end(false, () => {
          settle(() => {
            resolve();
          });
        });
      } catch (error) {
        settle(() => {
          reject(toError(error));
        });
      }
    });
  }

  /** Force-closes a client with a bounded timeout and never throws. */
  #forceEndClient(client: MqttClient, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolve();
      }, timeoutMs);

      try {
        client.end(true, () => {
          clearTimeout(timer);
          resolve();
        });
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }

  /** Nulls all asset fields and resets counters. */
  #resetState(): void {
    this.#client = null;
    this.#embeddedBroker = null;
    this.#clientHandlers = null;
    this.#publishMode = null;
    this.#connected = false;
    this.#engineStartedAtMs = null;
    this.#brokerUrl = null;
    this.#reconnectConfig = null;
    this.#reconnectAttempts = 0;
    this.#reconnectInFlight = null;
    this.#credentials = null;
    this.#factoryName = "default";
    this.#disconnectedSkips = 0;
    this.#rbeEnabled = false;
    this.#rbeDeadband = 0;
    this.#projection = null;
    this.#lastPublished.clear();
    this.#cursor = 0;
    this.#pendingSnapshot = null;
    this.#drainPromise = null;
    this.#pendingPublishes = new Map();
    this.#coldStartSeeded = false;
    this.#assetTopics = new Map();
    this.#retainedTopics.clear();
    this.#pendingDeletes.clear();
    this.#lastGraph = null;
    this.#tickCompleteHandler = null;
    this.#assetRemovedHandler = null;
  }

  /** Reverts all partially initialized state when start() fails. */
  async #rollbackStart(
    client: MqttClient | null,
    handlers: ClientEventHandlers | null,
    embeddedBroker: EmbeddedBroker | null,
  ): Promise<void> {
    this.#resetState();

    if (client) {
      if (handlers) {
        this.#unregisterClientHandlers(client, handlers);
      }
      // force-end avoids hanging on half-open startup failures
      await Promise.allSettled([this.#forceEndClient(client, 2_000)]);
    }

    if (embeddedBroker) {
      await Promise.allSettled([embeddedBroker.stop()]);
    }
  }

  /** Maps unknown startup failures into actionable ProtocolAdapterError values. */
  #toStartError(error: unknown): ProtocolAdapterError {
    if (error instanceof ProtocolAdapterError) {
      return error;
    }

    const startError = toError(error);
    return new ProtocolAdapterError(
      this.name,
      `Failed to start MQTT adapter: ${startError.message}`,
      "Verify broker URL/port and connectivity, then retry.",
    );
  }

  /** Aborts an in-flight start() if stop() was called during an await window. */
  #throwIfStopped(): void {
    if (this.#stopped) {
      throw new ProtocolAdapterError(
        this.name,
        "Adapter was stopped during startup.",
        "Retry `start()` after the stop completes.",
      );
    }
  }

  /**
   * Schedules the next reconnect attempt using exponential backoff.
   * No-op when reconnect is not configured, adapter is stopped, or attempt
   * limit is reached.
   */
  #scheduleReconnect(): void {
    if (
      this.#stopped ||
      this.#publishMode !== "external" ||
      !this.#reconnectConfig ||
      this.#reconnectTimer !== null ||
      this.#reconnectInFlight
    ) {
      return;
    }
    const { maxAttempts, initialDelayMs, maxDelayMs } = this.#reconnectConfig;
    if (maxAttempts > 0 && this.#reconnectAttempts >= maxAttempts) {
      this.#emitEngineError(
        new ProtocolAdapterError(
          this.name,
          `MQTT reconnect gave up after ${this.#reconnectAttempts} attempt(s).`,
          "Check broker connectivity. Call start() to reinitialize the adapter.",
        ),
        "mqtt:reconnect-exhausted",
      );
      return;
    }
    const delay =
      Math.random() * Math.min(initialDelayMs * 2 ** this.#reconnectAttempts, maxDelayMs);
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      void this.#doReconnect();
    }, delay);
  }

  /** Attempts to create a fresh MQTT client and reconnect to the broker. */
  async #doReconnect(): Promise<void> {
    if (
      this.#stopped ||
      this.#publishMode !== "external" ||
      !this.#brokerUrl ||
      this.#reconnectInFlight
    )
      return;

    const attempt = Symbol();
    this.#reconnectInFlight = attempt;
    this.#reconnectAttempts++;
    const brokerUrl = this.#brokerUrl;

    // Detach and discard the stale client before creating a new one.
    const oldClient = this.#client;
    const oldHandlers = this.#clientHandlers;
    this.#client = null;
    this.#clientHandlers = null;
    if (oldClient && oldHandlers) {
      this.#unregisterClientHandlers(oldClient, oldHandlers);
      await this.#forceEndClient(oldClient, 2_000);
      if (this.#reconnectInFlight !== attempt) return;
    }

    let client: MqttClient | null = null;
    let handlers: ClientEventHandlers | null = null;

    try {
      client = connect(
        buildConnectOptions(
          brokerUrl,
          `miravo-${this.#factoryName}-${nanoid(8)}`,
          this.#credentials ?? undefined,
          this.#dependencies.connectTimeoutMs,
        ),
      );
      handlers = this.#registerClientHandlers(client);
      this.#client = client;
      this.#clientHandlers = handlers;
      await this.#waitForInitialConnection(client, this.#dependencies.connectTimeoutMs);
      if (this.#reconnectInFlight !== attempt) return;
      if (!client.connected) throw new Error("MQTT client closed during reconnect.");
      this.#connected = true;
      this.#reconnectAttempts = 0;
      if (this.#retain && this.#lastGraph) {
        this.#pendingPublishes.clear();
        this.#lastPublished.clear();
        this.#assetTopics.clear();
        this.#pendingDeletes.clear();
        for (const topic of this.#retainedTopics.keys()) this.#retainedTopics.set(topic, null);
        this.#populateFromProjection(this.#lastGraph);
        this.#coldStartSeeded = true;
        this.#cursor = 0;
        if (!this.#publicationHold) await this.#restoreRetained(client, this.#lastGraph);
      }
    } catch (err) {
      if (this.#reconnectInFlight !== attempt) return;
      this.#connected = false;
      this.#client = null;
      this.#clientHandlers = null;
      // Clean up the failed reconnect client so its permanent close handler
      // cannot fire #scheduleReconnect a second time (double-timer leak).
      if (client && handlers) {
        this.#unregisterClientHandlers(client, handlers);
      }
      if (client) {
        await this.#forceEndClient(client, 2_000);
        if (this.#reconnectInFlight !== attempt) return;
      }

      this.#errorsCount++;
      this.#emitEngineError(
        this.#toOperationalError(
          "MQTT reconnect attempt failed.",
          "Ensure the broker is reachable; reconnect will retry using exponential backoff.",
          err,
        ),
        "mqtt:reconnect",
      );
    } finally {
      if (this.#reconnectInFlight === attempt) {
        this.#reconnectInFlight = null;
        if (!this.#client?.connected) this.#scheduleReconnect();
      }
    }
  }

  #drainRetainedDeletes(client: MqttClient): boolean {
    if (this.#pendingPublishes.size) return false;
    const stream = this.#dependencies.getStream(client);
    if (!stream || this.#isBackpressured(stream)) return false;
    const batchSize = this.#publishBatchSize ?? this.#dependencies.publishBatchSize;
    let sent = 0;
    for (const topic of this.#pendingDeletes) {
      this.#pendingDeletes.delete(topic);
      this.#publishRetainedTombstone(topic);
      if (++sent === batchSize) break;
    }
    return true;
  }

  async #restoreRetained(client: MqttClient, graph: AssetGraphSnapshot): Promise<void> {
    while (!this.#publicationHold && this.#client === client && client.connected) {
      await this.#drain(graph);
      if (this.#publicationHold || this.#client !== client || !client.connected) return;
      if (!this.#pendingPublishes.size && !this.#pendingDeletes.size) return;
      if (!this.#drainRetainedDeletes(client)) {
        await Bun.sleep(50);
        continue;
      }
      if (!this.#pendingDeletes.size) return;
      await this.#dependencies.yieldToEventLoop();
    }
  }

  /**
   * Returns true when the value at this path has changed enough to warrant publishing.
   * Quality changes always trigger a publish. Numeric values use absolute deadband.
   * String and boolean values publish on any change.
   */
  #hasChanged(path: string, value: Readonly<UNSValue>): boolean {
    const last = this.#lastPublished.get(path);
    if (!last) return true;
    if (value.quality !== last.quality) return true;
    if (typeof value.value === "number" && typeof last.value === "number") {
      if (!Number.isFinite(value.value) || !Number.isFinite(last.value)) {
        return !Object.is(value.value, last.value);
      }
      return Math.abs(value.value - last.value) > this.#rbeDeadband;
    }
    return value.value !== last.value;
  }

  /** Drops cached RBE values for topics absent in this tick's snapshot. */
  #pruneLastPublished(snapshot: UNSSnapshot): void {
    if (this.#lastPublished.size === 0) {
      return;
    }

    for (const path of this.#lastPublished.keys()) {
      if (!snapshot.has(path)) {
        this.#lastPublished.delete(path);
      }
    }
  }

  /**
   * Returns true when the stream's write buffer exceeds its high-water mark.
   * For TCP (net.Socket): uses writableLength vs writableHighWaterMark.
   * For WSS (browserStreamBuilder): falls back to socket.bufferedAmount because
   * the Transform wrapper calls next() immediately after socket.send(), keeping
   * writableLength near zero even when the WebSocket is heavily backlogged.
   */
  #isBackpressured(stream: StreamLike): boolean {
    const len = typeof stream.writableLength === "number" ? stream.writableLength : null;
    const hwm =
      typeof stream.writableHighWaterMark === "number" ? stream.writableHighWaterMark : null;
    if (len !== null && hwm !== null && len > hwm) {
      return true;
    }
    // WSS fallback: mqtt.js browserStreamBuilder exposes the native WebSocket
    // on stream.socket. bufferedAmount is the only backpressure indicator available.
    // Threshold: 1MB (mqtt.js's own browserBufferSize default is 512KB).
    const buffered = stream.socket?.bufferedAmount;
    if (typeof buffered === "number" && buffered > 1_048_576) {
      return true;
    }
    return false;
  }

  /** Emits adapter errors to the optional external bus. */
  #emitEngineError(error: Error, context: string): void {
    this.bus?.emit("engine:error", { error, context });
  }

  /** Wraps operational failures in ProtocolAdapterError with actionable fix text. */
  #toOperationalError(message: string, fix: string, cause?: unknown): ProtocolAdapterError {
    if (cause === undefined) {
      return new ProtocolAdapterError(this.name, message, fix);
    }
    const root = toError(cause);
    return new ProtocolAdapterError(this.name, `${message} ${root.message}`, fix);
  }

  /** Performs one complete shutdown pass; wrapped by stop() for idempotent coalescing. */
  async #stopInternal(): Promise<void> {
    this.#stopped = true;
    if (this.#publicationHold) clearTimeout(this.#publicationHold);
    this.#publicationHold = null;

    // Cancel any pending reconnect before touching the client so the timer
    // callback cannot race with the shutdown path below.
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }

    if (this.bus && this.#tickCompleteHandler) {
      (this.bus as MQTTAdapterBus).off("tick:complete", this.#tickCompleteHandler);
      this.#tickCompleteHandler = null;
    }
    if (this.bus && this.#assetRemovedHandler) {
      (this.bus as MQTTAdapterBus).off("asset:removed", this.#assetRemovedHandler);
      this.#assetRemovedHandler = null;
    }

    const client = this.#client;
    const broker = this.#embeddedBroker;
    const handlers = this.#clientHandlers;

    this.#resetState();

    if (client) {
      if (handlers) {
        this.#unregisterClientHandlers(client, handlers);
      }
      try {
        await this.#endClient(client, 5_000);
      } catch (error) {
        this.#errorsCount++;
        this.#emitEngineError(
          this.#toOperationalError(
            "Failed to stop MQTT client cleanly.",
            "Check broker/network health and verify sockets are not blocked.",
            error,
          ),
          "mqtt:stop",
        );
      }
    }

    if (broker) {
      try {
        await broker.stop();
      } catch (error) {
        this.#errorsCount++;
        this.#emitEngineError(
          this.#toOperationalError(
            "Failed to stop embedded MQTT broker cleanly.",
            "Ensure no other process is holding broker resources, then retry shutdown.",
            error,
          ),
          "mqtt:stop",
        );
      }
    }
  }

  #flattenGraph(graph: AssetGraphSnapshot): UNSSnapshot {
    if (this.#projection) {
      return this.#projection.project(graph);
    }
    return new Map();
  }

  /** Sim-anchored epoch ms — delegates to shared `resolveSimEpochMs`. */
  #computeExternalTs(simTimestampSeconds: number): number {
    return resolveSimEpochMs(
      this.#engineStartedAtMs,
      simTimestampSeconds,
      this.#dependencies.nowEpochMs,
    );
  }
}

export type { MQTTAdapterBus };
export { MQTTAdapter };
