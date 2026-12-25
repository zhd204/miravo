import type { EventBus, MiravoEvents } from "@miravo/core";
import { subscribeToDomainEvents } from "@miravo/core";
import type { EngineMetricsSnapshot, RuntimeSnapshot, WSMessage } from "@miravo/shared";
import { MiravoError } from "@miravo/shared";
import type { ServerWebSocket } from "bun";

type Channel = "tick" | "faults" | "lifecycle" | "assets" | "engine" | "adapters";

const ALL_CHANNELS: ReadonlySet<Channel> = new Set([
  "tick",
  "faults",
  "lifecycle",
  "assets",
  "engine",
  "adapters",
]);

function isChannel(value: string): value is Channel {
  return (ALL_CHANNELS as ReadonlySet<string>).has(value);
}

interface WSClientData {
  channels: Set<Channel>;
  sessionId?: string | undefined;
  basicAuth?: boolean | undefined;
  viewToken?: boolean | undefined;
}

interface RuntimeSnapshotSource {
  readonly getState: () => unknown;
  readonly getMetrics: () => unknown;
  readonly getLoadedTemplates: () => unknown;
  readonly getAssetDetails: () => unknown;
  readonly getLines: () => unknown;
  readonly getTimeMultiplier: () => number;
}

interface WSHubOptions {
  readonly bus: EventBus;
  readonly snapshotSource: RuntimeSnapshotSource;
  readonly controlTokenRequired?: boolean;
  readonly maxConnections?: number;
  readonly backpressureThreshold?: number;
  readonly validateSession?: ((sessionId: string) => boolean) | undefined;
}

const DEFAULT_MAX_CONNECTIONS = 10;
const DEFAULT_BACKPRESSURE_THRESHOLD = 1024 * 64;
const MAX_WS_CONTROL_MESSAGE_BYTES = 4 * 1024;

class WSHub {
  readonly #clients = new Set<ServerWebSocket<WSClientData>>();
  readonly #maxConnections: number;
  readonly #backpressureThreshold: number;
  readonly #snapshotSource: RuntimeSnapshotSource;
  readonly #controlTokenRequired: boolean;
  readonly #validateSession: ((sessionId: string) => boolean) | undefined;
  readonly #bus: EventBus;
  readonly #tickHandler: (evt: MiravoEvents["tick:complete"]) => void;
  readonly #adapterEnabledHandler: (evt: MiravoEvents["adapter:enabled"]) => void;
  readonly #adapterDisabledHandler: (evt: MiravoEvents["adapter:disabled"]) => void;
  readonly #unsubscribeDomain: () => void;
  readonly #runtimeChangedHandler: (evt: MiravoEvents["runtime:changed"]) => void;
  #revision = 0;

  constructor(options: WSHubOptions) {
    this.#maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    this.#backpressureThreshold = options.backpressureThreshold ?? DEFAULT_BACKPRESSURE_THRESHOLD;
    this.#snapshotSource = options.snapshotSource;
    this.#controlTokenRequired = options.controlTokenRequired ?? true;
    this.#validateSession = options.validateSession;
    this.#bus = options.bus;
    this.#runtimeChangedHandler = () => this.#requestResync("runtime changed");
    this.#bus.on("runtime:changed", this.#runtimeChangedHandler);

    this.#tickHandler = (evt) => {
      const metrics = this.#snapshotSource.getMetrics() as EngineMetricsSnapshot;
      this.#broadcast(
        {
          type: "runtime:tick",
          revision: this.#nextRevision(),
          tick: evt.tick,
          simulationTime: evt.simulationTime,
          delta: evt.delta.memberChanged.map(({ observedAtMs: _internal, ...change }) => change),
          assetCount: evt.graph.assets.size,
          lines: this.#snapshotSource.getLines() as Extract<
            WSMessage,
            { type: "runtime:tick" }
          >["lines"],
          timeMultiplier: this.#snapshotSource.getTimeMultiplier(),
          metrics: {
            core: {
              memberValueCount: metrics.core.memberValueCount,
              quarantinedAssetCount: metrics.core.quarantinedAssetCount,
              engineErrorsCount: metrics.core.engineErrorsCount,
              tickOverrunsCount: metrics.core.tickOverrunsCount,
              circuitBreakerTripsCount: metrics.core.circuitBreakerTripsCount,
              uptimeMs: metrics.core.uptimeMs,
              actualTicksPerSecond: metrics.core.actualTicksPerSecond,
            },
            adapters: metrics.adapters,
          },
        },
        "tick",
      );
    };
    this.#bus.on("tick:complete", this.#tickHandler);

    this.#adapterEnabledHandler = (evt) => {
      this.#broadcast(
        {
          type: "runtime:event",
          revision: this.#nextRevision(),
          event: { kind: "adapter:enabled", name: evt.name, endpoint: evt.endpoint },
        },
        "adapters",
      );
      this.#requestResync("adapter enabled");
    };
    this.#adapterDisabledHandler = (evt) => {
      this.#broadcast(
        {
          type: "runtime:event",
          revision: this.#nextRevision(),
          event: { kind: "adapter:disabled", name: evt.name },
        },
        "adapters",
      );
      this.#requestResync("adapter disabled");
    };
    this.#bus.on("adapter:enabled", this.#adapterEnabledHandler);
    this.#bus.on("adapter:disabled", this.#adapterDisabledHandler);

    this.#unsubscribeDomain = subscribeToDomainEvents(options.bus, {
      "fault:triggered": (evt) => {
        this.#broadcast(
          {
            type: "runtime:event",
            revision: this.#nextRevision(),
            event: {
              kind: "fault:triggered",
              assetId: evt.assetId,
              fault: evt.fault,
              effects: evt.effects,
            },
          },
          "faults",
        );
        this.#requestResync("fault triggered");
      },
      "fault:cleared": (evt) => {
        this.#broadcast(
          {
            type: "runtime:event",
            revision: this.#nextRevision(),
            event: { kind: "fault:cleared", assetId: evt.assetId, fault: evt.fault },
          },
          "faults",
        );
        this.#requestResync("fault cleared");
      },
      "lifecycle:changed": (evt) => {
        this.#broadcast(
          {
            type: "runtime:event",
            revision: this.#nextRevision(),
            event: {
              kind: "lifecycle:changed",
              assetId: evt.assetId,
              from: evt.from,
              to: evt.to,
              operatingHours: evt.operatingHours,
            },
          },
          "lifecycle",
        );
        this.#requestResync("lifecycle changed");
      },
      "asset:maintenance": (evt) => {
        this.#broadcast(
          {
            type: "runtime:event",
            revision: this.#nextRevision(),
            event: {
              kind: "asset:maintenance",
              assetId: evt.assetId,
              from: evt.from,
              to: evt.to,
              operatingHours: evt.operatingHours,
              reason: evt.reason,
            },
          },
          "lifecycle",
        );
        this.#requestResync("asset maintained");
      },
      "asset:created": (evt) => {
        this.#broadcast(
          {
            type: "runtime:event",
            revision: this.#nextRevision(),
            event: {
              kind: "asset:created",
              id: evt.id,
              assetType: evt.assetType,
              browsePath: evt.browsePath,
            },
          },
          "assets",
        );
        this.#requestResync("asset created");
      },
      "asset:removed": (evt) => {
        this.#broadcast(
          {
            type: "runtime:event",
            revision: this.#nextRevision(),
            event: { kind: "asset:removed", id: evt.id },
          },
          "assets",
        );
        this.#requestResync("asset removed");
      },
      "template:loaded": (evt) => {
        this.#broadcast(
          {
            type: "runtime:event",
            revision: this.#nextRevision(),
            event: {
              kind: "template:loaded",
              templateId: evt.templateId,
              assetCount: evt.assetIds.length,
            },
          },
          "assets",
        );
        this.#requestResync("template loaded");
      },
      "template:unloaded": (evt) => {
        this.#broadcast(
          {
            type: "runtime:event",
            revision: this.#nextRevision(),
            event: {
              kind: "template:unloaded",
              templateId: evt.templateId,
              assetCount: evt.assetCount,
            },
          },
          "assets",
        );
        this.#requestResync("template unloaded");
      },
      "engine:state-changed": (evt) => {
        this.#broadcast(
          {
            type: "runtime:event",
            revision: this.#nextRevision(),
            event: { kind: "engine:state", from: evt.from, to: evt.to },
          },
          "engine",
        );
      },
      "engine:error": (evt) => {
        this.#broadcast(
          {
            type: "runtime:event",
            revision: this.#nextRevision(),
            event: {
              kind: "engine:error",
              context: evt.context,
              message: evt.error.message,
              ...(evt.error instanceof MiravoError && evt.error.fix ? { fix: evt.error.fix } : {}),
            },
          },
          "engine",
        );
      },
    });
  }

  #nextRevision(): number {
    return ++this.#revision;
  }

  get currentRevision(): number {
    return this.#revision;
  }

  buildRuntimeSnapshot(): RuntimeSnapshot {
    return JSON.parse(
      JSON.stringify({
        controlTokenRequired: this.#controlTokenRequired,
        state: this.#snapshotSource.getState(),
        metrics: this.#snapshotSource.getMetrics(),
        templates: this.#snapshotSource.getLoadedTemplates(),
        assetDetails: this.#snapshotSource.getAssetDetails(),
        revision: this.#nextRevision(),
      }),
    ) as RuntimeSnapshot;
  }

  #broadcast(message: WSMessage, channel?: Channel): void {
    const json = JSON.stringify(message);
    for (const ws of this.#clients) {
      if (!this.#isAuthorized(ws)) {
        this.#closeUnauthorized(ws);
        continue;
      }
      if (channel && !ws.data.channels.has(channel)) continue;

      if (ws.getBufferedAmount() > this.#backpressureThreshold) {
        try {
          ws.close(4008, "backpressure");
        } catch {}
        this.#clients.delete(ws);
        continue;
      }

      try {
        ws.send(json);
      } catch {
        this.#clients.delete(ws);
      }
    }
  }

  #requestResync(reason: string): void {
    this.#broadcast({
      type: "runtime:resync-required",
      revision: this.#nextRevision(),
      reason,
    });
  }

  onOpen(ws: ServerWebSocket<WSClientData>): void {
    if (this.#clients.size >= this.#maxConnections) {
      ws.close(1013, "Max connections exceeded");
      return;
    }
    if (!this.#isAuthorized(ws)) {
      this.#closeUnauthorized(ws);
      return;
    }

    this.#clients.add(ws);

    const snapshot = this.buildRuntimeSnapshot();
    const msg: WSMessage = { type: "runtime:snapshot", snapshot };
    ws.send(JSON.stringify(msg));
  }

  onMessage(ws: ServerWebSocket<WSClientData>, message: string | Buffer): void {
    if (!this.#isAuthorized(ws)) {
      this.#closeUnauthorized(ws);
      return;
    }

    const messageBytes =
      typeof message === "string"
        ? new TextEncoder().encode(message).byteLength
        : message.byteLength;
    if (messageBytes > MAX_WS_CONTROL_MESSAGE_BYTES) {
      try {
        ws.close(1009, "Message too big");
      } finally {
        this.#clients.delete(ws);
      }
      return;
    }

    const text = typeof message === "string" ? message : message.toString();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }

    if (typeof parsed !== "object" || parsed === null) return;
    const msg = parsed as Record<string, unknown>;

    if (msg["type"] === "subscribe" && Array.isArray(msg["channels"])) {
      const newChannels = new Set<Channel>();
      for (const ch of msg["channels"]) {
        if (typeof ch === "string" && isChannel(ch)) {
          newChannels.add(ch);
        }
      }
      ws.data.channels = newChannels;
    }
  }

  onClose(ws: ServerWebSocket<WSClientData>): void {
    this.#clients.delete(ws);
  }

  get connectionCount(): number {
    return this.#clients.size;
  }

  closeSession(sessionId: string): void {
    for (const ws of this.#clients) {
      if (ws.data.sessionId === sessionId) this.#closeUnauthorized(ws);
    }
  }

  closeAuthenticatedSessions(): void {
    for (const ws of this.#clients) {
      if (ws.data.sessionId || ws.data.basicAuth) this.#closeUnauthorized(ws);
    }
  }

  close(): void {
    this.#bus.off("runtime:changed", this.#runtimeChangedHandler);
    this.#bus.off("tick:complete", this.#tickHandler);
    this.#bus.off("adapter:enabled", this.#adapterEnabledHandler);
    this.#bus.off("adapter:disabled", this.#adapterDisabledHandler);
    this.#unsubscribeDomain();

    for (const ws of this.#clients) {
      try {
        ws.close(1001, "Server shutting down");
      } catch {}
    }
    this.#clients.clear();
  }

  #isAuthorized(ws: ServerWebSocket<WSClientData>): boolean {
    if (!this.#validateSession) return true;
    if (ws.data.basicAuth || ws.data.viewToken) return true;
    const sessionId = ws.data.sessionId;
    if (!sessionId) return false;
    return this.#validateSession(sessionId);
  }

  #closeUnauthorized(ws: ServerWebSocket<WSClientData>): void {
    try {
      ws.close(4001, "session revoked");
    } catch {}
    this.#clients.delete(ws);
  }
}

export type { WSClientData };
export { ALL_CHANNELS, WSHub };
