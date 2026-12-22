# OPC UA Adapter Diagrams

## Architecture Overview

```mermaid
flowchart LR
    A["CLI --opcua flag"] --> B["OPCUAAdapterConfigSchema"]
    B --> C["Validated OPC UA config"]
    C --> D["new OPCUAAdapter(engine.bus, engine)"]
    D --> E["OPCUAAdapter.start()"]
    E --> F["EmbeddedOPCUAServer"]
    F --> SDK["Load server SDK after installing hostname guard"]
    SDK --> G["Empty AddressSpace"]
    G --> H["AddressSpaceManager + method invoker"]

    TICK["Engine tick loop"] --> I["OPCUAAdapter.onTick(graph): record initial value capture time in wall-clock mode"]
    I --> J["registerObjectType(assetType)"]
    I --> K["createTypedAsset + seed initial values"]

    O["EventBus"] -->|"tick:complete { delta }"| TC["#handleTickComplete: upsert delta → pendingWrites"]
    TC --> DL["Drain loop: apply pending values and their captured source times within write budget"]
    DL --> L["updateMemberValue(id, memberName, variant, quality, sourceTimestamp)"]

    CALL["OPC UA client method call"] --> M["Bound method handler"]
    M --> N["engine.invokeMethod(assetId, methodName, args)"]

    O -->|"asset:removed"| P["removeAssetById + clear pendingWrites"]
```

## Server Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Stopped
    Stopped --> Initializing: start(config)
    Initializing --> Running: initialize + start success
    Initializing --> Stopped: error (cleanup)
    Running --> Stopping: stop()
    Stopping --> Stopped: shutdown complete / timeout
    Running --> Running: start() rejected (already running)
    Stopped --> Stopped: stop() no-op (idempotent)
```

## Adapter Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Stopped
    Stopped --> Starting: start(config)
    Starting --> Running: server + address space + bus subscriptions (tick:complete, asset:removed) ready
    Starting --> Stopped: error (rollback server + bus)
    Running --> Stopping: stop()
    Stopping --> Stopped: detach bus handlers, stop server, clear pendingWrites
    Running --> Running: start() rejected (already running)
    Running --> Running: onTick(graph) → asset creation + initial seeding
    Running --> Running: bus tick:complete → delta upsert pendingWrites → drain loop
    Stopped --> Stopped: stop() no-op (idempotent)
    Stopped --> Stopped: onTick() no-op
```

## Adapter onTick Flow (Structural: Asset Creation + Initial Seeding)

```mermaid
flowchart TD
    TICK["onTick(graph: AssetGraphSnapshot)"] --> GUARD{"Adapter running?"}
    GUARD -->|"no"| NOOP["Return (no-op)"]
    GUARD -->|"yes"| LOOP["For each AssetNode in graph.assets"]
    LOOP --> OTYPE{"ObjectType registered for assetType?"}
    OTYPE -->|"no"| REGISTER["registerObjectType(assetType)"]
    OTYPE -->|"yes"| ICHECK{"Asset exists?"}
    REGISTER --> ICHECK
    ICHECK -->|"no"| BUDGET{"Budget exhausted?"}
    BUDGET -->|"yes"| SKIP["Skip entire node (defer to next tick)"]
    BUDGET -->|"no"| CREATE["createTypedAsset(id, browsePath, assetType, memberDefs, methodDefs)"]
    CREATE --> BCHECK["Check time budget (400ms)"]
    BCHECK --> SEED["Seed initial member values from snapshot\n+ clear pendingWrites for asset"]
    SEED --> NEXT
    ICHECK -->|"yes"| NEXT["Next node"]
    SKIP --> NEXT
    NEXT --> LOOP
```

## Delta-Driven Value Updates (Bus Handler + Drain Loop)

```mermaid
flowchart TD
    BUS["Bus: tick:complete { delta }"] --> HTC["#handleTickComplete(delta)"]
    HTC --> LOOP["For each MemberChanged in delta.memberChanged"]
    LOOP --> UPSERT["#upsertPendingWrite(mc)\nCoalesces to latest value per asset+member"]
    UPSERT --> QUEUE["pendingWrites: Map<assetId, Map<memberName, PendingWrite>>"]
    QUEUE --> SEED["New-asset seed prefers newer queued member values\nand only clears consumed entries"]

    DRAIN["Drain loop (called from onTick)"] --> CHECK{"pendingWrites.size > 0?"}
    CHECK -->|"no"| DONE["Return"]
    CHECK -->|"yes"| CURSOR["Rotate fair cursor across asset IDs"]
    CURSOR --> WBUDGET{"Write budget exhausted?"}
    WBUDGET -->|"yes"| DONE
    WBUDGET -->|"no"| APPLY["For each pending member in asset"]
    APPLY --> DEF{"memberDef exists?"}
    DEF -->|"yes"| TYPED["memberValueToVariant(value, def.dataType)"]
    DEF -->|"no"| FALLBACK["inferValueVariant(value) — typeof fallback"]
    TYPED --> UPDATE["updateMemberValue(id, memberName, variant)"]
    FALLBACK --> UPDATE
    UPDATE --> OK{"Updated?"}
    OK -->|"yes"| PUB["messagesPublished++"]
    OK -->|"no"| ERR["errorsCount++ & rate-limited warning"]
    PUB --> CURSOR
    ERR --> CURSOR
```

## Typed Information Model

```mermaid
flowchart TD
    subgraph "ObjectType Registration"
        REG["registerObjectType(assetType)"]
        REG --> EXISTS{"Already registered?"}
        EXISTS -->|"yes"| CACHED["Return cached UAObjectType"]
        EXISTS -->|"no"| ADD_TYPE["namespace.addObjectType(browseName: assetType)"]
        ADD_TYPE --> CACHE["Cache in objectTypes map"]
    end

    subgraph "Typed Asset Creation"
        INST["createTypedAsset(id, browsePath, assetType, memberDefs, methodDefs)"]
        INST --> FOLDERS["Build FolderType hierarchy from browsePath[0..n-1]"]
        FOLDERS --> OBJ["addObject(browseName: id, typeDefinition: ObjectType)"]
        OBJ --> MEMBERS["For each memberDef"]
        MEMBERS --> KIND{"kind?"}
        KIND -->|"variable"| VAR["addVariable(componentOf: asset)"]
        KIND -->|"property"| PROP["addVariable(propertyOf: asset)"]
        VAR --> DT["dataType: dataTypeToOPCUA(def.dataType)"]
        PROP --> DT
        DT --> AL["accessLevel: accessToAccessLevel(def.access)"]
        AL --> METHODS["For each methodDef"]
        METHODS --> METHOD["addMethod(componentOf: asset)"]
        METHOD --> EXEC{"Runtime metadata + method invoker?"}
        EXEC -->|"yes"| BIND["bindMethod -> engine.invokeMethod"]
        EXEC -->|"no"| META["Expose browse-only method node"]
        BIND --> TRACK["Track in memberVariables + memberMethods maps"]
        META --> TRACK
    end
```

## Method Invocation Flow

```mermaid
sequenceDiagram
    participant CLIENT as OPC UA Client
    participant METHOD as Method Node
    participant HANDLER as Bound Handler
    participant ENGINE as Engine
    participant RUNTIME as AssetRuntime
    participant TICK as Next Tick

    CLIENT->>METHOD: Call Start or Stop
    METHOD->>HANDLER: Decode input arguments
    HANDLER->>ENGINE: invokeMethod(assetId, methodName, args)
    ENGINE->>RUNTIME: setMemberValue, setParameter, or clear faults
    RUNTIME-->>ENGINE: MethodInvocationResult
    ENGINE-->>HANDLER: outputs
    HANDLER-->>CLIENT: OPC UA output arguments
    TICK->>METHOD: Updated member values are visible via subscriptions
```

**Argument order:** The server decodes OPC UA input Variants by position: Variant[i] maps to the i-th key in the model’s `input_arguments` (the YAML declaration order). Clients must send arguments in that order.

## Dynamic Asset Tracking

```mermaid
flowchart TD
    subgraph "Creation (onTick)"
        TICK["onTick: new asset node encountered"] --> REG_T["Register ObjectType if needed"]
        REG_T --> CREATE_T["createTypedAsset"]
        CREATE_T --> HIER["Create folder hierarchy"]
        HIER --> TYPED_OBJ["Create typed Object (HasTypeDefinition)"]
        TYPED_OBJ --> VARS["Create Variable/Property nodes"]
        VARS --> TRACK_V["Track in memberVariables + instanceInfo"]
    end

    subgraph "Update (Delta-Driven via Bus)"
        UPDATE_T["Bus: tick:complete delta → pendingWrites"] --> DRAIN_T["Drain loop applies within write budget"]
        DRAIN_T --> LOOKUP["updateMemberValue(id, name, variant)"]
        LOOKUP --> O1["O(1) Map lookup: assetId → memberName → UAVariable"]
        O1 --> SET["setValueFromSource(variant)"]
    end

    subgraph "Removal (Bus Event)"
        REMOVE["Bus: asset:removed"] --> LOOKUP_T{"instanceInfo has ID?"}
        LOOKUP_T -->|"no"| SKIP_R["Skip (unknown asset)"]
        LOOKUP_T -->|"yes"| RM["removeAssetById(id)"]
        RM --> DEL["Delete Variable + Asset nodes"]
        DEL --> CLEAN["Clean memberVariables + instanceInfo + pendingWrites"]
    end
```

## Browse Path to Address Space Mapping

```mermaid
flowchart TD
    UNS["Browse Path: ['AcmeCorp','detroit','production','line-1','pump-001']"]
    UNS --> SPLIT["Split into segments"]
    SPLIT --> FOLDERS_M["Create FolderType hierarchy for segments[0..3]"]
    FOLDERS_M --> F1["AcmeCorp (Folder)"]
    F1 --> F2["detroit (Folder)"]
    F2 --> F3["production (Folder)"]
    F3 --> F4["line-1 (Folder)"]
    F4 --> INSTANCE["pump-001 (Object, typeDefinition: centrifugal-pump)"]
    INSTANCE --> VAR_M["rpm (Variable, Double, componentOf, AccessLevel: 3)"]
    INSTANCE --> PROP_M["serial (Property, String, propertyOf, AccessLevel: 1)"]
```

## Miravo Data Type Mapping

```mermaid
flowchart TD
    INPUT["MemberDefinition.dataType"] --> MAP{"dataTypeToOPCUA()"}
    MAP -->|"Boolean"| BOOL["DataType.Boolean (1)"]
    MAP -->|"Int32"| INT["DataType.Int32 (6)"]
    MAP -->|"UInt16"| UINT16["DataType.UInt16 (5)"]
    MAP -->|"UInt32"| UINT32["DataType.UInt32 (7)"]
    MAP -->|"Float"| FLOAT["DataType.Float (10)"]
    MAP -->|"Double"| DOUBLE["DataType.Double (11)"]
    MAP -->|"String"| STRING["DataType.String (12)"]
```

## AccessLevel Mapping

```mermaid
flowchart TD
    ACCESS["MemberDefinition.access"] --> KIND{"Member kind?"}
    KIND -->|"property"| READ_ONLY["CurrentRead (1) — always"]
    KIND -->|"variable"| VAR_ACC{"access value?"}
    VAR_ACC -->|"read"| CR["CurrentRead (1)"]
    VAR_ACC -->|"readwrite"| CRW["CurrentRead | CurrentWrite (3)"]
    VAR_ACC -->|"write"| CW["CurrentWrite (2)"]
```

## Unit Mapping

```mermaid
flowchart TD
    UNIT["Unit text"] --> EMPTY{"Unit present"}
    EMPTY -->|"no"| NONE["No EUInformation"]
    EMPTY -->|"yes"| LOOKUP["Normalize and lookup known units"]
    LOOKUP --> KNOWN{"Known unit"}
    KNOWN -->|"yes"| NORMALIZED["Use normalized display and description"]
    KNOWN -->|"no"| RAW["Preserve raw unit text"]
    NORMALIZED --> BUILD["Build EUInformation object"]
    RAW --> BUILD
```

## CLI Integration Flow

```mermaid
flowchart TD
    START["miravo start"] --> OPTS["Parse CLI options"]
    OPTS --> CHECK_FLAG{"--opcua flag set?"}
    CHECK_FLAG -->|"no"| SKIP_OPC["Skip OPC UA"]
    CHECK_FLAG -->|"yes"| ENV["Parse env vars: MIRAVO_OPCUA_PORT, MIRAVO_OPCUA_HOST"]
    ENV --> CREATE_A["new OPCUAAdapter(engine.bus, engine)"]
    CREATE_A --> BUILD_CFG["Build config (port, host, security, factoryName)"]
    BUILD_CFG --> ADAPTER_START["adapter.start(config) — empty address space"]
    ADAPTER_START --> REGISTER_A["engine.registerAdapter(adapter)"]
    REGISTER_A --> BANNER["Add endpoint to startup banner"]
    BANNER --> ADMIN["Pass opcuaEnabled to admin server"]
    ADMIN --> SUMMARY["Include in periodic summary"]

    ADAPTER_START -->|"EADDRINUSE"| ERR_A["Throw MiravoError: suggest --opcua-port"]

    SKIP_OPC --> WARN_CHECK{"--opcua-port or --opcua-host set?"}
    WARN_CHECK -->|"yes"| WARN["Log warning: flag ignored without --opcua"]
    WARN_CHECK -->|"no"| DONE["Continue without OPC UA"]
```

## Admin Server Readiness with OPC UA

```mermaid
flowchart TD
    READYZ["/api/readyz request"] --> ENGINE{"Engine running?"}
    ENGINE -->|"no"| FAIL_ENG["503: engine not running"]
    ENGINE -->|"yes"| STALL{"Tick stalled?"}
    STALL -->|"yes"| FAIL_STALL["503: tick loop stalled"]
    STALL -->|"no"| MQTT_CHK{"MQTT enabled & disconnected?"}
    MQTT_CHK -->|"yes"| FAIL_MQTT["503: mqtt disconnected"]
    MQTT_CHK -->|"no"| OPCUA_CHK{"OPC UA enabled & disconnected?"}
    OPCUA_CHK -->|"yes"| FAIL_OPCUA["503: opcua disconnected"]
    OPCUA_CHK -->|"no"| OK["200: ok"]
```
