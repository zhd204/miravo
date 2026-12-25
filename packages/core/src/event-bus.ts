import type { AssetGraphDelta, AssetGraphSnapshot } from "@miravo/shared";
import mitt from "mitt";
import type { SerialCompletion } from "./line/plant-flow-types.ts";

// mitt requires a Record-compatible type (interfaces lack implicit index signatures)
type MiravoEvents = {
  /** Applied controls or scheduler state changes, not per-tick member evaluation. Omit assetId for engine-wide changes. */
  "runtime:changed": { readonly assetId?: string };
  "tick:complete": {
    readonly tick: number;
    readonly simulationTime: number;
    /** UTC epoch ms at simulation time 0; every adapter maps simulation time from this anchor. */
    readonly simulationEpochMs?: number | undefined;
    readonly graph: AssetGraphSnapshot;
    readonly delta: AssetGraphDelta;
  };

  /** Every tracked piece handed off or scrapped, including intermediate cycles within a tick. */
  "flow:serial": SerialCompletion;

  /** First serial lot at the run's first clock boundary, even when the source is stopped. */
  "flow:run": {
    readonly runId: string;
    readonly flow: string;
    readonly lotSeq: number;
    readonly productCode: string;
    readonly quantity: number;
  };
  /** Synchronous serial lot boundary. Call wait() before returning to defer the first start. */
  "flow:lot": MiravoEvents["flow:run"] & {
    wait(): void;
  };

  /** All synchronous gates agreed. Persist acceptance before material is consumed. */
  "flow:admitted": MiravoEvents["flow:run"];

  "asset:created": {
    readonly id: string;
    readonly assetType: string;
    readonly browsePath: readonly string[];
  };

  "asset:removed": {
    readonly id: string;
  };

  "lifecycle:changed": {
    readonly assetId: string;
    readonly from: string;
    readonly to: string;
    readonly operatingHours: number;
  };

  "asset:maintenance": {
    readonly assetId: string;
    /** Stage before maintenance. */
    readonly from: string;
    /** Stage restored to. */
    readonly to: string;
    readonly operatingHours: number;
    readonly reason: "manual" | "scheduled";
  };

  "fault:triggered": {
    readonly assetId: string;
    readonly fault: string;
    readonly effects: Readonly<Record<string, unknown>>;
  };

  "fault:cleared": {
    readonly assetId: string;
    readonly fault: string;
  };

  "engine:started": {
    readonly config: string;
    readonly assetCount: number;
  };

  "engine:stopped": {
    readonly reason: string;
  };

  "engine:warn": {
    readonly message: string;
    readonly context: string;
  };

  "engine:debug": {
    readonly message: string;
    readonly context: string;
  };

  "engine:error": {
    readonly error: Error;
    readonly context: string;
  };

  "engine:state-changed": {
    readonly from: "idle" | "running" | "paused" | "stopped";
    readonly to: "idle" | "running" | "paused" | "stopped";
  };

  "adapter:enabled": {
    readonly name: string;
    readonly endpoint: string;
  };

  "adapter:disabled": {
    readonly name: string;
  };

  "engine:restored": {
    readonly assetCount: number;
    readonly templateCount: number;
    readonly adapterCount: number;
    readonly stateFilePath: string;
  };

  /** Saved state for one template was not restored at startup: its file changed or is gone. */
  "engine:template-state-discarded": {
    readonly templateId: string;
    readonly templateName: string;
    readonly templatePath: string;
    readonly reason: "changed" | "not-found";
    /** Set when the file now resolves to a different template id than the saved one. */
    readonly loadedAs?: string;
  };

  "engine:reset": {
    readonly assetCount: number;
    readonly templateCount: number;
  };

  "template:loaded": {
    readonly templateId: string;
    readonly assetIds: readonly string[];
  };

  "template:unloaded": {
    readonly templateId: string;
    readonly assetCount: number;
  };
};

/** Create a typed event bus backed by mitt. All internal component communication flows through this bus. */
function createEventBus() {
  return mitt<MiravoEvents>();
}

type EventBus = ReturnType<typeof createEventBus>;

/**
 * The domain events that both EventLog and WSHub must handle.
 * Adding a new key here forces both consumers to handle it (compile error).
 */
type DomainEventKey =
  | "fault:triggered"
  | "fault:cleared"
  | "lifecycle:changed"
  | "asset:maintenance"
  | "asset:created"
  | "asset:removed"
  | "template:loaded"
  | "template:unloaded"
  | "engine:state-changed"
  | "engine:error";

type DomainEventHandlers = {
  readonly [K in DomainEventKey]: (evt: MiravoEvents[K]) => void;
};

/**
 * Subscribe to all domain events with typed handlers. Returns an unsubscribe function.
 * Both EventLog and WSHub use this to ensure they stay in sync when new event types are added.
 */
function subscribeToDomainEvents(bus: EventBus, handlers: DomainEventHandlers): () => void {
  const keys = Object.keys(handlers) as DomainEventKey[];
  for (const key of keys) {
    bus.on(key, handlers[key] as never);
  }
  return () => {
    for (const key of keys) {
      bus.off(key, handlers[key] as never);
    }
  };
}

export type { DomainEventHandlers, DomainEventKey, EventBus, MiravoEvents };
export { createEventBus, subscribeToDomainEvents };
