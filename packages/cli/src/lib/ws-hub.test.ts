import { describe, expect, test } from "bun:test";
import { createEventBus } from "@miravo/core";
import type { WSMessage } from "@miravo/shared";
import type { ServerWebSocket } from "bun";
import { ALL_CHANNELS, type WSClientData, WSHub } from "./ws-hub.ts";

interface MockSocketHarness {
  readonly socket: ServerWebSocket<WSClientData>;
  readonly messages: string[];
  readonly closeCodes: number[];
}

function createSnapshotSource() {
  return {
    getState: () => ({
      factoryName: "test-sim",
      models: [],
      assets: [],
      config: {
        seed: 1,
        tickIntervalMs: 1_000,
        timeMultiplier: 1,
        adapters: [],
      },
    }),
    getMetrics: () => ({
      factoryName: "test-sim",
      core: {
        state: "running",
        tickCount: 0,
        simulationTimeSeconds: 0,
        assetCount: 0,
        memberValueCount: 0,
        quarantinedAssetCount: 0,
        engineErrorsCount: 0,
        tickOverrunsCount: 0,
        circuitBreakerTripsCount: 0,
        uptimeMs: 0,
        actualTicksPerSecond: 0,
      },
      fleet: {
        modelBreakdown: [],
        lifecycleBreakdown: {},
        activeFaultCount: 0,
        faultBreakdown: [],
      },
      adapters: [],
    }),
    getLoadedTemplates: () => [],
    getAssetDetails: () => [],
    getLines: () => [],
    getTimeMultiplier: () => 1,
  };
}

function createSocket(data: Partial<WSClientData> = {}): MockSocketHarness {
  const messages: string[] = [];
  const closeCodes: number[] = [];
  const socket = {
    data: {
      channels: new Set(ALL_CHANNELS),
      ...data,
    },
    send(message: string) {
      messages.push(message);
      return messages.length;
    },
    close(code?: number) {
      closeCodes.push(code ?? 1005);
    },
    getBufferedAmount() {
      return 0;
    },
  } satisfies Pick<ServerWebSocket<WSClientData>, "data" | "send" | "close" | "getBufferedAmount">;

  return {
    socket: socket as ServerWebSocket<WSClientData>,
    messages,
    closeCodes,
  };
}

function openHub() {
  const bus = createEventBus();
  const hub = new WSHub({
    bus,
    snapshotSource: createSnapshotSource(),
  });
  const client = createSocket();

  hub.onOpen(client.socket);
  client.messages.length = 0;

  return { bus, hub, client };
}

function parseMessages(messages: readonly string[]): WSMessage[] {
  return messages.map((message) => JSON.parse(message) as WSMessage);
}

describe("ws-hub resync contract", () => {
  test("closeSession revokes a connected client", () => {
    const { hub, client } = openHub();
    const sessionClient = createSocket({ sessionId: "sess-1" });
    try {
      hub.onOpen(sessionClient.socket);
      expect(hub.connectionCount).toBe(2);

      hub.closeSession("sess-1");

      expect(hub.connectionCount).toBe(1);
      expect(sessionClient.closeCodes).toEqual([4001]);
      expect(client.closeCodes).toEqual([]);
    } finally {
      hub.close();
    }
  });

  test("expired sessions are closed on open", () => {
    const bus = createEventBus();
    const hub = new WSHub({
      bus,
      snapshotSource: createSnapshotSource(),
      validateSession: (sessionId) => sessionId !== "expired",
    });
    const client = createSocket({ sessionId: "expired" });

    try {
      hub.onOpen(client.socket);

      expect(hub.connectionCount).toBe(0);
      expect(client.closeCodes).toEqual([4001]);
    } finally {
      hub.close();
    }
  });

  test("auth-required hubs reject sockets without session data", () => {
    const bus = createEventBus();
    const hub = new WSHub({
      bus,
      snapshotSource: createSnapshotSource(),
      validateSession: () => true,
    });
    const client = createSocket();

    try {
      hub.onOpen(client.socket);

      expect(hub.connectionCount).toBe(0);
      expect(client.closeCodes).toEqual([4001]);
    } finally {
      hub.close();
    }
  });

  test("auth-required hubs accept sockets authenticated by Basic Auth", () => {
    const bus = createEventBus();
    const hub = new WSHub({
      bus,
      snapshotSource: createSnapshotSource(),
      validateSession: () => false,
    });
    const client = createSocket({ basicAuth: true });

    try {
      hub.onOpen(client.socket);

      expect(hub.connectionCount).toBe(1);
      expect(client.closeCodes).toEqual([]);
      expect(parseMessages(client.messages)[0]?.type).toBe("runtime:snapshot");
    } finally {
      hub.close();
    }
  });

  test("auth-required hubs accept view-token sockets and ignore their control messages", () => {
    const bus = createEventBus();
    const hub = new WSHub({
      bus,
      snapshotSource: createSnapshotSource(),
      validateSession: () => false,
    });
    const client = createSocket({ viewToken: true });

    try {
      hub.onOpen(client.socket);
      expect(hub.connectionCount).toBe(1);
      expect(parseMessages(client.messages)[0]?.type).toBe("runtime:snapshot");

      hub.onMessage(client.socket, JSON.stringify({ type: "command", command: { type: "pause" } }));
      expect(client.closeCodes).toEqual([]);
      expect(hub.connectionCount).toBe(1);
    } finally {
      hub.close();
    }
  });

  test("runtime snapshot carries the source's asset details", () => {
    const assetDetails = [
      {
        id: "press-001",
        name: "Press 1",
        display: { kind: "press" as const, headline: ["state"] },
        parameters: {},
        controls: { members: [], methods: [], faults: [] },
        members: [
          {
            name: "state",
            value: "running",
            quality: "good" as const,
            unit: null,
            kind: "variable",
            dataType: "String",
          },
        ],
        inputs: [
          {
            port: "supply_air_pressure",
            asset: "compressor-001",
            member: "header_pressure",
            flow: "in" as const,
            medium: "air" as const,
          },
        ],
      },
    ];
    const hub = new WSHub({
      bus: createEventBus(),
      snapshotSource: { ...createSnapshotSource(), getAssetDetails: () => assetDetails },
    });
    try {
      expect(hub.buildRuntimeSnapshot().assetDetails).toEqual(assetDetails);
    } finally {
      hub.close();
    }
  });

  test("password rotation closes Basic Auth sockets", () => {
    const bus = createEventBus();
    const hub = new WSHub({
      bus,
      snapshotSource: createSnapshotSource(),
      validateSession: () => true,
    });
    const client = createSocket({ basicAuth: true });

    try {
      hub.onOpen(client.socket);
      expect(hub.connectionCount).toBe(1);

      hub.closeAuthenticatedSessions();

      expect(hub.connectionCount).toBe(0);
      expect(client.closeCodes).toEqual([4001]);
    } finally {
      hub.close();
    }
  });

  test("oversized control messages close and free connection slots", () => {
    const { hub, client } = openHub();
    try {
      hub.onMessage(client.socket, "x".repeat(4 * 1024 + 1));

      expect(hub.connectionCount).toBe(0);
      expect(client.closeCodes).toEqual([1009]);
    } finally {
      hub.close();
    }
  });

  test("send failures free connection slots before onClose", () => {
    const bus = createEventBus();
    const hub = new WSHub({
      bus,
      snapshotSource: createSnapshotSource(),
    });
    const client = createSocket();

    hub.onOpen(client.socket);
    client.socket.send = (() => {
      throw new Error("socket closed");
    }) as typeof client.socket.send;
    try {
      expect(hub.connectionCount).toBe(1);

      bus.emit("lifecycle:changed", {
        assetId: "pump-001",
        from: "new",
        to: "running",
        operatingHours: 1,
      });

      expect(hub.connectionCount).toBe(0);
    } finally {
      hub.close();
    }
  });

  test.each([
    {
      label: "asset:created",
      emit(bus: ReturnType<typeof createEventBus>) {
        bus.emit("asset:created", {
          id: "pump-001",
          assetType: "pump",
          browsePath: ["plant", "line-1", "pump-001"],
        });
      },
      expected: [
        {
          type: "runtime:event",
          revision: 2,
          event: {
            kind: "asset:created",
            id: "pump-001",
            assetType: "pump",
            browsePath: ["plant", "line-1", "pump-001"],
          },
        },
        {
          type: "runtime:resync-required",
          revision: 3,
          reason: "asset created",
        },
      ],
    },
    {
      label: "asset:removed",
      emit(bus: ReturnType<typeof createEventBus>) {
        bus.emit("asset:removed", {
          id: "pump-001",
        });
      },
      expected: [
        {
          type: "runtime:event",
          revision: 2,
          event: {
            kind: "asset:removed",
            id: "pump-001",
          },
        },
        {
          type: "runtime:resync-required",
          revision: 3,
          reason: "asset removed",
        },
      ],
    },
    {
      label: "template:loaded",
      emit(bus: ReturnType<typeof createEventBus>) {
        bus.emit("template:loaded", { templateId: "plant", assetIds: ["plant-pump-001"] });
      },
      expected: [
        {
          type: "runtime:event",
          revision: 2,
          event: { kind: "template:loaded", templateId: "plant", assetCount: 1 },
        },
        { type: "runtime:resync-required", revision: 3, reason: "template loaded" },
      ],
    },
    {
      label: "template:unloaded",
      emit(bus: ReturnType<typeof createEventBus>) {
        bus.emit("template:unloaded", { templateId: "plant", assetCount: 4 });
      },
      expected: [
        {
          type: "runtime:event",
          revision: 2,
          event: { kind: "template:unloaded", templateId: "plant", assetCount: 4 },
        },
        { type: "runtime:resync-required", revision: 3, reason: "template unloaded" },
      ],
    },
    {
      label: "adapter:enabled",
      emit(bus: ReturnType<typeof createEventBus>) {
        bus.emit("adapter:enabled", {
          name: "mqtt",
          endpoint: "mqtt://127.0.0.1:1883",
        });
      },
      expected: [
        {
          type: "runtime:event",
          revision: 2,
          event: {
            kind: "adapter:enabled",
            name: "mqtt",
            endpoint: "mqtt://127.0.0.1:1883",
          },
        },
        {
          type: "runtime:resync-required",
          revision: 3,
          reason: "adapter enabled",
        },
      ],
    },
    {
      label: "adapter:disabled",
      emit(bus: ReturnType<typeof createEventBus>) {
        bus.emit("adapter:disabled", {
          name: "mqtt",
        });
      },
      expected: [
        {
          type: "runtime:event",
          revision: 2,
          event: {
            kind: "adapter:disabled",
            name: "mqtt",
          },
        },
        {
          type: "runtime:resync-required",
          revision: 3,
          reason: "adapter disabled",
        },
      ],
    },
  ])("$label requests runtime resync", ({ emit, expected }) => {
    const { bus, hub, client } = openHub();
    try {
      emit(bus);
      expect(parseMessages(client.messages)).toEqual([...expected]);
    } finally {
      hub.close();
    }
  });

  test("lifecycle:changed emits runtime event and invalidates snapshots", () => {
    const { bus, hub, client } = openHub();
    try {
      bus.emit("lifecycle:changed", {
        assetId: "pump-001",
        from: "new",
        to: "running",
        operatingHours: 12.5,
      });

      expect(parseMessages(client.messages)).toEqual([
        {
          type: "runtime:event",
          revision: 2,
          event: {
            kind: "lifecycle:changed",
            assetId: "pump-001",
            from: "new",
            to: "running",
            operatingHours: 12.5,
          },
        },
        { type: "runtime:resync-required", revision: 3, reason: "lifecycle changed" },
      ]);
    } finally {
      hub.close();
    }
  });

  test.each([
    {
      label: "fault:triggered",
      emit(bus: ReturnType<typeof createEventBus>) {
        bus.emit("fault:triggered", {
          assetId: "pump-001",
          fault: "overheat",
          effects: {
            temperature: 120,
          },
        });
      },
      expected: [
        {
          type: "runtime:event",
          revision: 2,
          event: {
            kind: "fault:triggered",
            assetId: "pump-001",
            fault: "overheat",
            effects: {
              temperature: 120,
            },
          },
        },
        { type: "runtime:resync-required", revision: 3, reason: "fault triggered" },
      ],
    },
    {
      label: "fault:cleared",
      emit(bus: ReturnType<typeof createEventBus>) {
        bus.emit("fault:cleared", {
          assetId: "pump-001",
          fault: "overheat",
        });
      },
      expected: [
        {
          type: "runtime:event",
          revision: 2,
          event: {
            kind: "fault:cleared",
            assetId: "pump-001",
            fault: "overheat",
          },
        },
        { type: "runtime:resync-required", revision: 3, reason: "fault cleared" },
      ],
    },
  ])("$label emits runtime event and invalidates snapshots", ({ emit, expected }) => {
    const { bus, hub, client } = openHub();
    try {
      emit(bus);
      expect(parseMessages(client.messages)).toEqual([...expected]);
    } finally {
      hub.close();
    }
  });

  test("tick messages include live core counters and adapter metrics", () => {
    const lines = [
      {
        line: "machining",
        stations: [{ id: "cnc-001", state: "running", good: 3, scrap: 1 }],
        buffers: [{ after: "cnc-001", level: 2, capacity: 10 }],
      },
    ];
    const bus = createEventBus();
    const hub = new WSHub({
      bus,
      snapshotSource: {
        getState: () => ({
          factoryName: "test-sim",
          models: [],
          assets: [],
          config: {
            seed: 1,
            tickIntervalMs: 1_000,
            timeMultiplier: 1,
            adapters: ["mqtt"],
          },
        }),
        getMetrics: () => ({
          factoryName: "test-sim",
          core: {
            state: "running",
            tickCount: 7,
            simulationTimeSeconds: 7,
            assetCount: 0,
            memberValueCount: 12,
            quarantinedAssetCount: 0,
            engineErrorsCount: 0,
            tickOverrunsCount: 0,
            circuitBreakerTripsCount: 0,
            uptimeMs: 1_500,
            actualTicksPerSecond: 9.5,
          },
          fleet: {
            modelBreakdown: [],
            lifecycleBreakdown: {},
            activeFaultCount: 0,
            faultBreakdown: [],
          },
          adapters: [
            {
              name: "mqtt",
              metrics: {
                connected: true,
                messagesPublished: 42,
                messagesAttempted: 45,
                messagesFiltered: 3,
                errorsCount: 1,
                lastPublishMs: 2.5,
              },
            },
          ],
        }),
        getLoadedTemplates: () => [],
        getAssetDetails: () => [],
        getLines: () => lines,
        getTimeMultiplier: () => 4,
      },
    });
    const client = createSocket();

    hub.onOpen(client.socket);
    client.messages.length = 0;

    try {
      bus.emit("tick:complete", {
        tick: 7,
        simulationTime: 7,
        graph: { assets: new Map() },
        delta: {
          memberChanged: [
            {
              assetId: "p1",
              memberName: "rpm",
              value: 1,
              quality: "good",
              timestamp: 7,
              observedAtMs: 1_700_000_000_000,
            },
          ],
        },
      });

      expect(parseMessages(client.messages)).toEqual([
        {
          type: "runtime:tick",
          revision: 2,
          tick: 7,
          simulationTime: 7,
          delta: [{ assetId: "p1", memberName: "rpm", value: 1, quality: "good", timestamp: 7 }],
          assetCount: 0,
          lines,
          timeMultiplier: 4,
          metrics: {
            core: {
              memberValueCount: 12,
              quarantinedAssetCount: 0,
              engineErrorsCount: 0,
              tickOverrunsCount: 0,
              circuitBreakerTripsCount: 0,
              uptimeMs: 1_500,
              actualTicksPerSecond: 9.5,
            },
            adapters: [
              {
                name: "mqtt",
                metrics: {
                  connected: true,
                  messagesPublished: 42,
                  messagesAttempted: 45,
                  messagesFiltered: 3,
                  errorsCount: 1,
                  lastPublishMs: 2.5,
                },
              },
            ],
          },
        },
      ]);
    } finally {
      hub.close();
    }
  });
});
