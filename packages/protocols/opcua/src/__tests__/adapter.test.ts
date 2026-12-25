import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type {
  AssetGraphDelta,
  AssetGraphSnapshot,
  AssetNodeSnapshot,
  MemberAccess,
  MemberDataType,
  MemberDefinition,
  MemberKind,
  MemberValue,
  MethodDefinition,
  ProtocolConfig,
} from "@miravo/shared";
import { ProtocolAdapterError } from "@miravo/shared";
import mitt from "mitt";
import { StatusCodes } from "node-opcua-status-code";
import { OPCUAAdapter, type OPCUAAdapterBus } from "../adapter.ts";
import { EmbeddedOPCUAServer } from "../server.ts";

let addVariableDelayMs = 0;
let blockServerStart = false;
let resolveServerStart: (() => void) | null = null;
let serverStopCalls = 0;

let addVariableCalls: MockCallRecord[] = [];

let addObjectTypeCalls: MockCallRecord[] = [];

let addObjectCalls: MockCallRecord[] = [];
let addMethodCalls: MockCallRecord[] = [];
let setValueFromSourceCalls: Array<{
  readonly browseName: string;
  readonly variant: unknown;
  readonly statusCode?: unknown;
  readonly sourceTimestamp?: unknown;
}> = [];

function createMockVariable(browseName: string) {
  return {
    setValueFromSource(variant: unknown, statusCode?: unknown, sourceTimestamp?: unknown) {
      setValueFromSourceCalls.push({ browseName, variant, statusCode, sourceTimestamp });
    },
    browseName: { name: browseName },
    nodeId: { namespace: 1, value: "" },
  };
}

function createMockObject() {
  return {};
}

interface MockCallRecord {
  readonly [key: string]: unknown;
}

function createMockObjectType(browseName: string) {
  return { browseName: { name: browseName }, nodeId: { namespace: 1, value: "" } };
}

function createServerStartBarrier(): Promise<void> {
  return new Promise<void>((resolve) => {
    resolveServerStart = resolve;
  });
}

function createMockAddressSpace() {
  return {
    getOwnNamespace: () => ({
      addVariable(config: MockCallRecord) {
        if (addVariableDelayMs > 0) {
          const start = performance.now();
          while (performance.now() - start < addVariableDelayMs) {}
        }
        addVariableCalls.push(config);
        return createMockVariable(String(config["browseName"] ?? ""));
      },
      addFolder(_parent: unknown, _config: unknown) {
        return createMockObject();
      },
      addObject(config: MockCallRecord) {
        addObjectCalls.push(config);
        return createMockObject();
      },
      addObjectType(config: MockCallRecord) {
        addObjectTypeCalls.push(config);
        return createMockObjectType(String(config["browseName"] ?? ""));
      },
      addMethod(_parent: unknown, config: MockCallRecord) {
        const methodNode = {
          boundMethod: undefined as unknown,
          bindMethod(fn: unknown) {
            methodNode.boundMethod = fn;
          },
        };
        addMethodCalls.push({ ...config, methodNode });
        return methodNode;
      },
      deleteNode(_node: unknown) {},
      index: 1,
    }),
    rootFolder: { objects: createMockObject() },
  };
}

class MockEmbeddedOPCUAServer {
  #addressSpace = createMockAddressSpace();
  async start() {
    if (blockServerStart) {
      await createServerStartBarrier();
    }
  }
  async stop() {
    serverStopCalls++;
    resolveServerStart?.();
    resolveServerStart = null;
  }
  get addressSpace() {
    return this.#addressSpace;
  }
  get isRunning() {
    return true;
  }
  get port() {
    return 0;
  }
  get endpointUrl() {
    return "opc.tcp://localhost:0/miravo";
  }
}

// Bun's module mocks update live imports across test files. Capture the real
// export before replacing it; mock.restore() does not undo module mocks.
const RealEmbeddedOPCUAServer = EmbeddedOPCUAServer;
beforeAll(() => {
  mock.module("../server.ts", () => ({ EmbeddedOPCUAServer: MockEmbeddedOPCUAServer }));
});
afterAll(() => {
  mock.module("../server.ts", () => ({ EmbeddedOPCUAServer: RealEmbeddedOPCUAServer }));
});

type TestBusEvents = {
  "engine:error": { readonly error: Error; readonly context: string };
  "engine:warn": { readonly message: string; readonly context: string };
  "asset:removed": { readonly id: string };
  "tick:complete": {
    readonly graph: AssetGraphSnapshot;
    readonly delta: AssetGraphDelta;
  };
};

function createTestBus() {
  const emitter = mitt<TestBusEvents>();
  const errors: Array<{ readonly error: Error; readonly context: string }> = [];
  const warnings: Array<{ readonly message: string; readonly context: string }> = [];

  emitter.on("engine:error", (event) => {
    errors.push(event);
  });
  emitter.on("engine:warn", (event) => {
    warnings.push(event);
  });

  return {
    bus: emitter as unknown as OPCUAAdapterBus,
    emitter,
    errors,
    warnings,
  };
}

function createTestConfig(overrides: Record<string, unknown> = {}): ProtocolConfig {
  return {
    name: "opcua",
    enabled: true,
    port: 0,
    host: "127.0.0.1",
    security: "none",
    factoryName: "test",
    ...overrides,
  };
}

function defaultMemberDef(overrides?: Partial<MemberDefinition>): MemberDefinition {
  return {
    kind: "variable" as MemberKind,
    dataType: "Double" as MemberDataType,
    access: "read" as MemberAccess,
    unit: undefined,
    euRange: undefined,
    ...overrides,
  };
}

function createTestSnapshot(
  entries: ReadonlyArray<{
    readonly path: string;
    readonly value: number | string | boolean;
    readonly timestamp?: number;
    readonly observedAtMs?: number;
    readonly quality?: "good" | "bad" | "uncertain";
    readonly metadata?: {
      readonly unit?: string;
      readonly assetId?: string;
      readonly model?: string;
    };
    readonly memberDef?: Partial<MemberDefinition>;
  }>,
): AssetGraphSnapshot {
  interface SnapshotNode {
    readonly browsePath: string[];
    readonly members: Map<string, Readonly<MemberValue>>;
    readonly memberDefs: Map<string, MemberDefinition>;
    readonly methodDefs: Map<string, MethodDefinition>;
    readonly id: string;
    readonly assetType: string;
  }

  const nodes = new Map<string, SnapshotNode>();

  for (const entry of entries) {
    const parts = entry.path.split("/");
    const lastPart = parts[parts.length - 1];
    const memberName = parts.length > 1 && lastPart !== undefined ? lastPart : entry.path;
    const browsePath = parts.length > 1 ? parts.slice(0, -1) : [];
    const nodeKey = browsePath.join("/");

    let node: SnapshotNode | undefined = nodes.get(nodeKey);
    if (!node) {
      const nextNode: SnapshotNode = {
        browsePath,
        members: new Map(),
        memberDefs: new Map(),
        methodDefs: new Map<string, MethodDefinition>(),
        id: entry.metadata?.assetId ?? (nodeKey || "root"),
        assetType: entry.metadata?.model ?? "test-asset",
      };
      nodes.set(nodeKey, nextNode);
      node = nextNode;
    }

    node.members.set(memberName, {
      value: entry.value,
      timestamp: entry.timestamp ?? 1,
      quality: entry.quality ?? "good",
      observedAtMs: entry.observedAtMs,
    });

    node.memberDefs.set(
      memberName,
      defaultMemberDef({
        unit: entry.metadata?.unit,
        ...entry.memberDef,
      }),
    );
  }

  const assets = new Map<string, AssetNodeSnapshot>();
  for (const [, node] of nodes) {
    const snapshot: AssetNodeSnapshot = {
      id: node.id,
      assetType: node.assetType,
      modelNamespace: undefined,
      displayName: node.id,
      browsePath: node.browsePath,
      memberDefs: node.memberDefs,
      methodDefs: node.methodDefs,
      members: node.members,
      parameters: {},
      operatingHours: 0,
      lifecycleStage: "running",
      activeFaults: new Set(),
    };
    assets.set(node.id, snapshot);
  }

  return { assets };
}

beforeEach(() => {
  addVariableDelayMs = 0;
  blockServerStart = false;
  resolveServerStart = null;
  serverStopCalls = 0;
  addVariableCalls = [];
  addObjectTypeCalls = [];
  addObjectCalls = [];
  addMethodCalls = [];
  setValueFromSourceCalls = [];
});

afterEach(() => {
  addVariableDelayMs = 0;
  blockServerStart = false;
  resolveServerStart?.();
  resolveServerStart = null;
});

describe("OPCUAAdapter", () => {
  describe("initial state", () => {
    test("name is 'opcua'", () => {
      const adapter = new OPCUAAdapter();
      expect(adapter.name).toBe("opcua");
    });

    test("getMetrics returns zeros and disconnected before start", () => {
      const adapter = new OPCUAAdapter();
      const metrics = adapter.getMetrics();

      expect(metrics.connected).toBe(false);
      expect(metrics.messagesPublished).toBe(0);
      expect(metrics.messagesAttempted).toBe(0);
      expect(metrics.messagesFiltered).toBe(0);
      expect(metrics.errorsCount).toBe(0);
      expect(metrics.lastPublishMs).toBe(0);
    });

    test("onTick is a no-op when adapter is stopped", async () => {
      const adapter = new OPCUAAdapter();
      await adapter.onTick(createTestSnapshot([{ path: "any/path", value: 1 }]));

      expect(adapter.getMetrics().messagesAttempted).toBe(0);
    });

    test("failed startup emits error on bus", async () => {
      const { bus, errors } = createTestBus();
      const adapter = new OPCUAAdapter(bus);

      const badConfig = createTestConfig({ factoryName: "" });

      await expect(adapter.start(badConfig)).rejects.toThrow(ProtocolAdapterError);
      expect(errors.some((e) => e.context === "opcua:start")).toBe(true);
    });

    test("stop during startup cancels the pending server start", async () => {
      blockServerStart = true;
      const adapter = new OPCUAAdapter();

      const startPromise = adapter.start(createTestConfig());
      await Promise.resolve();
      await adapter.stop();
      await startPromise;

      expect(serverStopCalls).toBeGreaterThanOrEqual(1);
      expect(adapter.getMetrics().connected).toBe(false);
    });
  });

  describe("typed asset creation and onTick", () => {
    let adapter: OPCUAAdapter;
    let emitter: ReturnType<typeof createTestBus>["emitter"];
    let errors: Array<{ readonly error: Error; readonly context: string }>;

    beforeAll(async () => {
      const testBus = createTestBus();
      emitter = testBus.emitter;
      errors = testBus.errors;
      adapter = new OPCUAAdapter(testBus.bus);
      await adapter.start(createTestConfig());
    });

    afterAll(async () => {
      await adapter.stop();
    });

    test("onTick creates typed assets and updates metrics", async () => {
      const snapshot = createTestSnapshot([
        {
          path: "site/line-1/pump-001/rpm",
          value: 1500,
          metadata: { assetId: "pump-001" },
        },
        {
          path: "site/line-1/pump-001/pressure",
          value: 3.5,
          metadata: { assetId: "pump-001" },
        },
      ]);

      const publishedBefore = adapter.getMetrics().messagesPublished;
      await adapter.onTick(snapshot);

      const metrics = adapter.getMetrics();
      expect(metrics.messagesPublished).toBe(publishedBefore + 2);
      expect(metrics.errorsCount).toBe(0);
      expect(metrics.lastPublishMs).toBeGreaterThanOrEqual(0);

      expect(addObjectTypeCalls.length).toBeGreaterThanOrEqual(1);
      expect(addObjectTypeCalls.some((c) => c["browseName"] === "test-asset")).toBe(true);

      const assetCall = addObjectCalls.find(
        (c) =>
          c["browseName"] === "pump-001" &&
          c["typeDefinition"] !== undefined &&
          c["typeDefinition"] !== null,
      );
      expect(assetCall).toBeDefined();
    });

    test("runtime-backed methods are exposed as executable and call the shared invoker", async () => {
      const invocations: Array<{
        assetId: string;
        methodName: string;
        argumentsMap: Readonly<Record<string, number | string | boolean>> | undefined;
      }> = [];
      const adapterWithMethods = new OPCUAAdapter(undefined, {
        invokeMethod(assetId, methodName, argumentsMap) {
          invocations.push({ assetId: assetId, methodName, argumentsMap });
          return { success: true, outputs: { accepted: true } };
        },
      });

      await adapterWithMethods.start(createTestConfig());
      try {
        const assets = new Map<string, AssetNodeSnapshot>();
        assets.set("pump-010", {
          id: "pump-010",
          assetType: "test-asset",
          modelNamespace: undefined,
          displayName: "pump-010",
          browsePath: ["site", "line-1", "pump-010"],
          memberDefs: new Map(),
          methodDefs: new Map([
            [
              "Stop",
              {
                description: "Stop the asset",
                inputArguments: new Map(),
                outputArguments: new Map([["accepted", { data_type: "Boolean" }]]),
                runtime: {
                  type: "set-members",
                  writes: [{ member: "run_command", value: false }],
                },
              },
            ],
          ]),
          members: new Map(),
          parameters: {},
          operatingHours: 0,
          lifecycleStage: "running",
          activeFaults: new Set(),
        });

        await adapterWithMethods.onTick({ assets });

        const methodCall = addMethodCalls.find((call) => call["browseName"] === "Stop");
        expect(methodCall).toBeDefined();
        expect(methodCall?.["executable"]).toBe(true);
        expect(methodCall?.["userExecutable"]).toBe(true);

        const methodNode = methodCall?.["methodNode"] as
          | {
              boundMethod?: (
                inputArguments: unknown[],
                context: unknown,
                callback: (
                  error: Error | null,
                  result?: { outputArguments: Array<{ value: unknown }> },
                ) => void,
              ) => void;
            }
          | undefined;
        expect(methodNode?.boundMethod).toBeDefined();

        const result = await new Promise<{ outputArguments: Array<{ value: unknown }> }>(
          (resolvePromise, reject) => {
            methodNode?.boundMethod?.([], {}, (error, methodResult) => {
              if (error) {
                reject(error);
                return;
              }
              if (!methodResult) {
                reject(new Error("Expected a method result."));
                return;
              }
              resolvePromise(methodResult);
            });
          },
        );
        expect(invocations).toEqual([
          { assetId: "pump-010", methodName: "Stop", argumentsMap: {} },
        ]);
        expect(result?.outputArguments[0]?.value).toBe(true);
      } finally {
        await adapterWithMethods.stop();
      }
    });

    test("paths with too few segments create asset with empty browse path", async () => {
      const snapshot = createTestSnapshot([{ path: "single", value: 42 }]);

      const errorsBefore = adapter.getMetrics().errorsCount;
      await adapter.onTick(snapshot);

      expect(adapter.getMetrics().errorsCount).toBe(errorsBefore);
    });

    test("removed asset is re-created on next tick", async () => {
      const snapshot = createTestSnapshot([
        {
          path: "factory/area-2/motor-001/speed",
          value: 3000,
          metadata: { assetId: "motor-001" },
        },
      ]);
      const publishedBefore = adapter.getMetrics().messagesPublished;
      await adapter.onTick(snapshot);
      expect(adapter.getMetrics().messagesPublished).toBe(publishedBefore + 1);

      emitter.emit("asset:removed", { id: "motor-001" });

      const errorsBefore = adapter.getMetrics().errorsCount;
      await adapter.onTick(snapshot);
      expect(adapter.getMetrics().errorsCount).toBe(errorsBefore);
      expect(addObjectCalls.filter((c) => c["browseName"] === "motor-001")).toHaveLength(2);
    });

    test("missing-node warning is rate-limited", async () => {
      const assets = new Map<string, AssetNodeSnapshot>();
      assets.set("orphan", {
        id: "orphan",
        assetType: "test-asset",
        modelNamespace: undefined,
        displayName: "orphan",
        browsePath: ["orphan-path", "orphan"],
        memberDefs: new Map(),
        methodDefs: new Map(),
        members: new Map([["ghost", { value: 42, timestamp: 1, quality: "good" as const }]]),
        parameters: {},
        operatingHours: 0,
        lifecycleStage: "running",
        activeFaults: new Set(),
      });
      const snapshot: AssetGraphSnapshot = { assets };

      const warningsBefore = errors.filter((e) => e.context === "opcua:missing-node").length;
      await adapter.onTick(snapshot);
      const warningsAfterFirst = errors.filter((e) => e.context === "opcua:missing-node").length;
      expect(warningsAfterFirst).toBe(warningsBefore + 1);

      await adapter.onTick(snapshot);
      const warningsAfterSecond = errors.filter((e) => e.context === "opcua:missing-node").length;
      expect(warningsAfterSecond).toBe(warningsBefore + 1);
    });
  });

  describe("typed member metadata", () => {
    test("variables use componentOf and correct accessLevel", async () => {
      const adapter = new OPCUAAdapter();
      await adapter.start(createTestConfig());
      addVariableCalls = [];

      try {
        const snapshot = createTestSnapshot([
          {
            path: "site/pump-002/rpm",
            value: 1500,
            metadata: { assetId: "pump-002", model: "pump-model" },
            memberDef: { kind: "variable", dataType: "Double", access: "readwrite" },
          },
        ]);

        await adapter.onTick(snapshot);

        const rpmCall = addVariableCalls.find((c) => c["browseName"] === "rpm");
        expect(rpmCall).toBeDefined();
        expect(rpmCall?.["componentOf"]).toBeDefined();
        expect(rpmCall?.["propertyOf"]).toBeUndefined();
        expect(rpmCall?.["accessLevel"]).toBe(3); // CurrentRead | CurrentWrite
      } finally {
        await adapter.stop();
      }
    });

    test("properties use propertyOf and read-only accessLevel", async () => {
      const adapter = new OPCUAAdapter();
      await adapter.start(createTestConfig());
      addVariableCalls = [];

      try {
        const snapshot = createTestSnapshot([
          {
            path: "site/pump-003/serial_number",
            value: "SN-001",
            metadata: { assetId: "pump-003", model: "pump-model" },
            memberDef: { kind: "property", dataType: "String", access: "read" },
          },
        ]);

        await adapter.onTick(snapshot);

        const snCall = addVariableCalls.find((c) => c["browseName"] === "serial_number");
        expect(snCall).toBeDefined();
        expect(snCall?.["propertyOf"]).toBeDefined();
        expect(snCall?.["componentOf"]).toBeUndefined();
        expect(snCall?.["accessLevel"]).toBe(1); // CurrentRead only
      } finally {
        await adapter.stop();
      }
    });

    test("Miravo data types are mapped correctly", async () => {
      const adapter = new OPCUAAdapter();
      await adapter.start(createTestConfig());
      addVariableCalls = [];

      try {
        const snapshot = createTestSnapshot([
          {
            path: "site/dev-001/temp",
            value: 25,
            metadata: { assetId: "dev-001" },
            memberDef: { dataType: "Float" },
          },
          {
            path: "site/dev-001/count",
            value: 100,
            metadata: { assetId: "dev-001" },
            memberDef: { dataType: "UInt32" },
          },
          {
            path: "site/dev-001/active",
            value: true,
            metadata: { assetId: "dev-001" },
            memberDef: { dataType: "Boolean" },
          },
        ]);

        await adapter.onTick(snapshot);

        // DataType enum values: Float=10, UInt32=7, Boolean=1
        const tempCall = addVariableCalls.find((c) => c["browseName"] === "temp");
        const countCall = addVariableCalls.find((c) => c["browseName"] === "count");
        const activeCall = addVariableCalls.find((c) => c["browseName"] === "active");

        expect(tempCall?.["dataType"]).toBe(10); // DataType.Float
        expect(countCall?.["dataType"]).toBe(7); // DataType.UInt32
        expect(activeCall?.["dataType"]).toBe(1); // DataType.Boolean
      } finally {
        await adapter.stop();
      }
    });
  });

  describe("node creation budget", () => {
    test("defers asset creation beyond time budget", async () => {
      addVariableDelayMs = 0.5;

      const adapter = new OPCUAAdapter();
      await adapter.start(createTestConfig());

      try {
        const assetCount = 2_000;
        const entries = Array.from({ length: assetCount }, (_, i) => ({
          path: `budget-test/area/device-${String(i).padStart(5, "0")}/sensor`,
          value: i,
          metadata: { assetId: `device-${String(i).padStart(5, "0")}` },
        }));
        const snapshot = createTestSnapshot(entries);

        await adapter.onTick(snapshot);
        const m1 = adapter.getMetrics();
        expect(m1.messagesPublished).toBeGreaterThan(0);
        expect(m1.messagesPublished).toBeLessThan(assetCount);
        expect(m1.errorsCount).toBe(0);

        for (let i = 0; i < 50; i++) {
          const before = adapter.getMetrics().messagesPublished;
          await adapter.onTick(snapshot);
          const publishedThisTick = adapter.getMetrics().messagesPublished - before;
          if (publishedThisTick === 0) break;
        }

        expect(adapter.getMetrics().messagesPublished).toBe(assetCount);
        expect(adapter.getMetrics().errorsCount).toBe(0);

        addVariableDelayMs = 0;
        const mBefore = adapter.getMetrics();
        await adapter.onTick(snapshot);
        const mAfter = adapter.getMetrics();
        expect(mAfter.messagesPublished - mBefore.messagesPublished).toBe(0);
      } finally {
        addVariableDelayMs = 0;
        await adapter.stop();
      }
    }, 30_000);
  });
});

describe("OPCUAAdapter delta pipeline", () => {
  async function createDeltaTestAdapter() {
    const testBus = createTestBus();
    const adapter = new OPCUAAdapter(testBus.bus);
    await adapter.start(createTestConfig());
    return { adapter, emitter: testBus.emitter, errors: testBus.errors };
  }

  test("adapter consumes delta through the bus while keeping onTick(graph)", async () => {
    const { adapter, emitter } = await createDeltaTestAdapter();
    try {
      const snapshot = createTestSnapshot([
        { path: "site/pump-100/rpm", value: 1500, metadata: { assetId: "pump-100" } },
      ]);

      await adapter.onTick(snapshot);
      expect(adapter.getMetrics().messagesPublished).toBe(1);

      emitter.emit("tick:complete", {
        graph: snapshot,
        delta: {
          memberChanged: [{ assetId: "pump-100", memberName: "rpm", value: 1600, quality: "good" }],
        },
      });

      const before = adapter.getMetrics().messagesPublished;
      await adapter.onTick(snapshot);
      expect(adapter.getMetrics().messagesPublished).toBe(before + 1);
    } finally {
      await adapter.stop();
    }
  });

  test("new assets seed initial values once", async () => {
    const { adapter } = await createDeltaTestAdapter();
    try {
      const snapshot = createTestSnapshot([
        { path: "site/pump-200/rpm", value: 1500, metadata: { assetId: "pump-200" } },
        { path: "site/pump-200/pressure", value: 3.5, metadata: { assetId: "pump-200" } },
      ]);

      await adapter.onTick(snapshot);
      expect(adapter.getMetrics().messagesPublished).toBe(2);

      const before = adapter.getMetrics().messagesPublished;
      await adapter.onTick(snapshot);
      expect(adapter.getMetrics().messagesPublished).toBe(before);
    } finally {
      await adapter.stop();
    }
  });

  test("pending writes coalesce to latest value per member", async () => {
    const { adapter, emitter } = await createDeltaTestAdapter();
    try {
      const snapshot = createTestSnapshot([
        { path: "site/pump-300/rpm", value: 1500, metadata: { assetId: "pump-300" } },
      ]);

      await adapter.onTick(snapshot);
      const seeded = adapter.getMetrics().messagesPublished;
      expect(seeded).toBe(1);

      emitter.emit("tick:complete", {
        graph: snapshot,
        delta: {
          memberChanged: [{ assetId: "pump-300", memberName: "rpm", value: 1600, quality: "good" }],
        },
      });
      emitter.emit("tick:complete", {
        graph: snapshot,
        delta: {
          memberChanged: [{ assetId: "pump-300", memberName: "rpm", value: 1700, quality: "good" }],
        },
      });

      const before = adapter.getMetrics().messagesPublished;
      await adapter.onTick(snapshot);
      expect(adapter.getMetrics().messagesPublished).toBe(before + 1);
    } finally {
      await adapter.stop();
    }
  });

  test("removed assets clear pending work", async () => {
    const { adapter, emitter } = await createDeltaTestAdapter();
    try {
      const snapshot = createTestSnapshot([
        { path: "site/pump-400/rpm", value: 1500, metadata: { assetId: "pump-400" } },
      ]);

      await adapter.onTick(snapshot);
      expect(adapter.getMetrics().messagesPublished).toBe(1);

      emitter.emit("tick:complete", {
        graph: snapshot,
        delta: {
          memberChanged: [{ assetId: "pump-400", memberName: "rpm", value: 1600, quality: "good" }],
        },
      });

      emitter.emit("asset:removed", { id: "pump-400" });

      const before = adapter.getMetrics().messagesPublished;
      await adapter.onTick({ assets: new Map() });
      expect(adapter.getMetrics().messagesPublished).toBe(before);
    } finally {
      await adapter.stop();
    }
  });

  test("quality change via delta is published", async () => {
    const { adapter, emitter } = await createDeltaTestAdapter();
    try {
      const snapshot = createTestSnapshot([
        { path: "site/pump-600/rpm", value: 1500, metadata: { assetId: "pump-600" } },
      ]);

      await adapter.onTick(snapshot);
      expect(adapter.getMetrics().messagesPublished).toBe(1);

      emitter.emit("tick:complete", {
        graph: snapshot,
        delta: {
          memberChanged: [
            { assetId: "pump-600", memberName: "rpm", value: 1500, quality: "uncertain" },
          ],
        },
      });

      const before = adapter.getMetrics().messagesPublished;
      await adapter.onTick(snapshot);
      expect(adapter.getMetrics().messagesPublished).toBe(before + 1);
    } finally {
      await adapter.stop();
    }
  });

  test("initial seeding prefers newer pending delta values for the same member", async () => {
    const { adapter, emitter } = await createDeltaTestAdapter();
    try {
      const staleSnapshot = createTestSnapshot([
        { path: "site/pump-700/rpm", value: 1500, metadata: { assetId: "pump-700" } },
      ]);

      emitter.emit("tick:complete", {
        graph: createTestSnapshot([
          { path: "site/pump-700/rpm", value: 1600, metadata: { assetId: "pump-700" } },
        ]),
        delta: {
          memberChanged: [{ assetId: "pump-700", memberName: "rpm", value: 1600, quality: "good" }],
        },
      });

      await adapter.onTick(staleSnapshot);

      const rpmWrites = setValueFromSourceCalls.filter((call) => call.browseName === "rpm");
      expect(rpmWrites.length).toBeGreaterThan(0);
      expect((rpmWrites.at(-1)?.variant as { value?: unknown } | undefined)?.value).toBe(1600);
      expect(adapter.getMetrics().messagesPublished).toBe(1);
    } finally {
      await adapter.stop();
    }
  });

  test("seed path forwards memberValue.timestamp as SourceTimestamp when no pending delta", async () => {
    const engineStartedAtMs = 1_700_000_000_000;
    const testBus = createTestBus();
    const adapter = new OPCUAAdapter(testBus.bus, undefined, {
      nowEpochMs: () => engineStartedAtMs,
    });
    await adapter.start(createTestConfig());
    try {
      const snapshot = createTestSnapshot([
        {
          path: "site/pump-900/rpm",
          value: 1500,
          timestamp: 42.5,
          metadata: { assetId: "pump-900" },
        },
      ]);

      await adapter.onTick(snapshot);

      const rpmWrites = setValueFromSourceCalls.filter((call) => call.browseName === "rpm");
      expect(rpmWrites.length).toBe(1);
      const timestamp = rpmWrites[0]?.sourceTimestamp;
      if (!(timestamp instanceof Date)) throw new Error("Expected a Date source timestamp");
      expect(timestamp.getTime()).toBe(engineStartedAtMs + 42_500);
    } finally {
      await adapter.stop();
    }
  });

  test("wall-clock source timestamps are captured before drain and preserve frozen observations", async () => {
    const { bus, emitter } = createTestBus();
    let now = 1_700_000_000_000;
    const adapter = new OPCUAAdapter(bus, undefined, { nowEpochMs: () => now });
    const assetId = "pump-925";
    const rpm = { path: "site/pump-925/rpm", metadata: { assetId } };
    const lastSourceTimestamp = () => {
      const timestamp = setValueFromSourceCalls
        .filter((call) => call.browseName === "rpm")
        .at(-1)?.sourceTimestamp;
      if (!(timestamp instanceof Date)) throw new Error("Expected a Date source timestamp");
      return timestamp.getTime();
    };

    await adapter.start(createTestConfig({ source_timestamp_mode: "wall-clock" }));
    try {
      now += 74_000;
      await adapter.onTick(
        createTestSnapshot([{ ...rpm, value: 1500, timestamp: 1, observedAtMs: now }]),
      );
      expect(lastSourceTimestamp()).toBe(now);

      const observedAt = now + 1_000;
      now = observedAt;
      const live = createTestSnapshot([
        { ...rpm, value: 1600, timestamp: 2, observedAtMs: observedAt },
      ]);
      emitter.emit("tick:complete", {
        graph: live,
        delta: {
          memberChanged: [
            {
              assetId,
              memberName: "rpm",
              value: 1600,
              quality: "good",
              timestamp: 2,
              observedAtMs: observedAt,
            },
          ],
        },
      });
      now += 7_000;
      await adapter.onTick(live);
      expect(lastSourceTimestamp()).toBe(observedAt);

      now += 10_000;
      const held = createTestSnapshot([
        { ...rpm, value: 1600, timestamp: 2, quality: "bad", observedAtMs: observedAt },
      ]);
      emitter.emit("tick:complete", {
        graph: held,
        delta: {
          memberChanged: [
            {
              assetId,
              memberName: "rpm",
              value: 1600,
              quality: "bad",
              timestamp: 2,
              observedAtMs: observedAt,
            },
          ],
        },
      });
      await adapter.onTick(held);
      expect(lastSourceTimestamp()).toBe(observedAt);
      expect(
        setValueFromSourceCalls.filter((call) => call.browseName === "rpm").at(-1)?.statusCode,
      ).toBe(StatusCodes.Bad);
    } finally {
      await adapter.stop();
    }
  });

  test("seeded member quality maps to OPC UA StatusCode (fault/stuck degradation reaches clients)", async () => {
    const adapter = new OPCUAAdapter(createTestBus().bus);
    await adapter.start(createTestConfig());
    try {
      await adapter.onTick(
        createTestSnapshot([
          {
            path: "site/pump-950/rpm",
            value: 0,
            quality: "bad",
            metadata: { assetId: "pump-950" },
          },
          {
            path: "site/pump-950/flow",
            value: 5,
            quality: "uncertain",
            metadata: { assetId: "pump-950" },
          },
          { path: "site/pump-950/temp", value: 5, metadata: { assetId: "pump-950" } },
        ]),
      );

      const statusOf = (name: string): unknown =>
        setValueFromSourceCalls.find((call) => call.browseName === name)?.statusCode;
      expect(statusOf("rpm")).toBe(StatusCodes.Bad);
      expect(statusOf("flow")).toBe(StatusCodes.Uncertain);
      expect(statusOf("temp")).toBe(StatusCodes.Good);
    } finally {
      await adapter.stop();
    }
  });

  test("deferred asset writes stay queued without missing-node errors", async () => {
    addVariableDelayMs = 1;
    const testBus = createTestBus();
    const adapter = new OPCUAAdapter(testBus.bus);
    await adapter.start(createTestConfig());

    try {
      const entries = Array.from({ length: 600 }, (_, i) => ({
        path: `budget-race/area/device-${String(i).padStart(4, "0")}/engine_state`,
        value: i,
        metadata: { assetId: `device-${String(i).padStart(4, "0")}` },
      }));
      const snapshot = createTestSnapshot(entries);

      await adapter.onTick(snapshot);

      const lastAssetId = `device-${String(entries.length - 1).padStart(4, "0")}`;
      testBus.emitter.emit("tick:complete", {
        graph: createTestSnapshot([
          {
            path: `budget-race/area/${lastAssetId}/engine_state`,
            value: 9999,
            metadata: { assetId: lastAssetId },
          },
        ]),
        delta: {
          memberChanged: [
            {
              assetId: lastAssetId,
              memberName: "engine_state",
              value: 9999,
              quality: "good",
            },
          ],
        },
      });

      const errorsBefore = testBus.errors.filter((e) => e.context === "opcua:missing-node").length;

      await adapter.onTick(snapshot);
      const errorsAfterDeferredTick = testBus.errors.filter(
        (e) => e.context === "opcua:missing-node",
      ).length;
      expect(errorsAfterDeferredTick).toBe(errorsBefore);

      for (let i = 0; i < 20; i++) {
        await adapter.onTick(snapshot);
        const writes = setValueFromSourceCalls.filter((call) => call.browseName === "engine_state");
        if (
          writes.some((call) => (call.variant as { value?: unknown } | undefined)?.value === 9999)
        ) {
          break;
        }
      }

      const finalWrites = setValueFromSourceCalls.filter(
        (call) => call.browseName === "engine_state",
      );
      expect(
        finalWrites.some(
          (call) => (call.variant as { value?: unknown } | undefined)?.value === 9999,
        ),
      ).toBe(true);
      const errorsAfterRecovery = testBus.errors.filter(
        (e) => e.context === "opcua:missing-node",
      ).length;
      expect(errorsAfterRecovery).toBe(errorsBefore);
    } finally {
      addVariableDelayMs = 0;
      await adapter.stop();
    }
  }, 30_000);
});
