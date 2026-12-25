# End-to-End Data Flow

## Config to Protocol Adapters

```mermaid
flowchart TD
    YAML[".asset.yaml + .miravo.yaml\n(cwd > local > @miravo/content)"] --> LOADER["Config Loader: YAML parse + Zod validate"]
    LOADER --> MODELS["Model schema → compileModel → CompiledModel"]
    LOADER --> TEMPLATE["MiravoTemplate"]

    TEMPLATE --> RUNTIME["AssetRuntime: register + spawn"]
    MODELS --> RUNTIME

    RUNTIME --> INST["AssetNode: id, browsePath, forked RNG, generators, memberDefs, methodDefs"]

    INST --> SCHED["Scheduler.tick at tickIntervalMs"]
    SCHED --> PORTS["Per substep, before any asset runs:\nresolve single or summed input bindings\nfrom the previous completed substep"]
    PORTS --> TICK["Per asset per simulated substep:\nlifecycle → faults → passive seed →\nfor each gen/binding member:\nraw → lifecycle fx → fault fx →\nprocess map → observation → clamp → write"]
    TICK --> WMV["writeMemberValue: skip-on-unchanged\n(no alloc when value+quality stable)"]
    WMV -->|"Changed"| AG["AssetGraph: node.members.set(name, MemberValue)"]
    WMV -->|"Changed"| DELTA["AssetGraphDelta: MemberChanged[]"]
    WMV -->|"Unchanged"| SKIP["Skip: reuse existing MemberValue object"]
    AG --> SNAP["Immutable AssetGraphSnapshot"]
    SNAP --> BUS["Event Bus: tick:complete { graph, delta }"]
    DELTA --> BUS

    BUS --> ADAPTER["MQTTAdapter"]
    ADAPTER --> MQTT_MODE{"Has full bus?"}
    MQTT_MODE -->|"No bus"| MQTT_PROJ["onTick: full UNSProjection every tick"]
    MQTT_MODE -->|"Bus available"| MQTT_COLD{"Cold start?"}
    MQTT_COLD -->|"First tick"| MQTT_SEED["onTick: full projection to seed pendingPublishes"]
    MQTT_COLD -->|"Steady-state"| MQTT_DELTA["Bus handler: delta → upsert pendingPublishes"]
    MQTT_PROJ --> RBE
    MQTT_SEED --> RBE
    MQTT_DELTA --> RBE
    RBE{"RBE: changed beyond deadband?"} -->|Skip| FILTERED["messagesFiltered++"]
    RBE -->|Publish| SERIAL["serializePayload(entry, externalTs) to Buffer"]
    SERIAL --> PUB["client.publish QoS 0"]
    PUB --> BROKER["MQTT Broker"]
    BROKER --> SUB["MQTT Subscribers"]

    BUS --> OPCUA["OPCUAAdapter"]
    OPCUA --> OPCUA_STRUCT["onTick(graph): create assets + seed initial values"]
    OPCUA --> OPCUA_DELTA["Bus handler: delta → upsert pendingWrites queue"]
    OPCUA_STRUCT --> TYPE["Ensure ObjectTypes + typed executable methods from methodDefs"]
    OPCUA_DELTA --> WDRAIN["Drain loop: apply writes within budget"]
    TYPE --> LOOKUP{"getVariable by browsePath + member"}
    WDRAIN --> LOOKUP
    LOOKUP -->|Found| SETVAL["setValueFromSource(variant)"]
    SETVAL --> OPCUA_SUB["OPC UA Subscribers"]
    LOOKUP -->|Missing| WARN["errorsCount++ & rate-limited warning"]

    BUS --> SPARKPLUG["SparkplugAdapter: serialized graph snapshots"]
    SPARKPLUG --> SPB["Real MQTT 3.1.1 clean session<br/>NDEATH Last Will; NCMD/DCMD subscriptions"]
    SPB --> BIRTH["NBIRTH seq0 then every DBIRTH<br/>before changed NDATA/DDATA"]
    BIRTH --> SPBROKER["Dedicated embedded or external broker"]
    SPBROKER --> SPHOST["Sparkplug Host Application"]
    SPBROKER --> SPCMD["NCMD rebirth or typed writable DCMD"]
    SPCMD --> INVOKE

    BUS --> S7["S7Adapter: scoped graph snapshot"]
    S7 --> S7_MAP["Durable per-factory DB/member ledger"]
    S7_MAP --> S7_BUFFER["Big-endian scalar buffers"]
    S7_BUFFER --> S7_NATIVE["Native Snap7 queue: classic DB reads"]
    S7_CLIENT["Classic S7 client"] --> S7_NATIVE
    S7_NATIVE --> S7_WRITE["Bun thread: decode complete scalars"]
    S7_WRITE --> S7_VALIDATE["runtime.setMembersAtomic: type/range/access"]
    S7_VALIDATE -->|"Applied before acknowledgement"| AG
    BUS --> MODBUS["ModbusAdapter"]
    MODBUS --> MB_TICK["onTick(graph): coalesce snapshot"]
    MB_TICK --> MB_MAP{"Register map dirty?"}
    MB_MAP -->|"yes"| MB_REBUILD["Update retained blocks\n(assets in first-seen order, members in declaration order)"]
    MB_MAP -->|"no"| MB_WRITE["Write values to 128KB holding register buffer"]
    MB_REBUILD --> MB_WRITE
    MB_WRITE --> MB_BUF["In-memory buffer\n(65536 regs x 2 bytes)"]
    MB_BUF --> MB_CLIENT["Modbus TCP Clients\n(FC 03 Read Holding Registers)"]

    MB_CLIENT_W["Modbus TCP Client write\n(FC 06/16)"] --> MB_POST["postWrite hook"]
    MB_POST --> MB_REVERSE["Reverse map lookup → asset + member"]
    MB_REVERSE --> INVOKE

    BUS --> CP["Control Plane: periodic metrics + state"]
    CP --> CTRL_TOPICS["$miravo/name/metrics + state"]
    CTRL_TOPICS --> BROKER

    ADMIN_CLIENT["Admin HTTP client"] --> ADMIN_CMD["POST /commands: invokeMethod"]
    ADMIN_CMD --> INVOKE["Engine execute or invokeMethod"]

    OPCUA_CLIENT["OPC UA client"] --> OPCUA_CALL["OPC UA Method call"]
    OPCUA_CALL --> OPCUA_METHOD["Bound method handler"]
    OPCUA_METHOD --> INVOKE

    INVOKE --> APPLY["AssetRuntime: setMemberValue, setParameter, clearFaults"]
    APPLY --> INST
```

## Browse Path Construction

```mermaid
flowchart LR
    NS{"Namespace type"} --> ISA["ISA-95: enterprise/site/area/line/asset"]
    NS --> FLAT["Flat: prefix/area/line/asset"]
    NS --> NONE["None: area/line/asset"]

    ISA --> BP1["browsePath: ['acme', 'plant-north', 'packaging', 'line-1', 'pump-001']"]
    FLAT --> BP2["browsePath: ['factory', 'packaging', 'line-1', 'pump-001']"]
    NONE --> BP3["browsePath: ['packaging', 'line-1', 'pump-001']"]

    BP1 --> TOPIC1["MQTT topic: acme/plant-north/packaging/line-1/pump-001/rpm"]
    BP2 --> TOPIC2["MQTT topic: factory/packaging/line-1/pump-001/rpm"]
    BP3 --> TOPIC3["MQTT topic: packaging/line-1/pump-001/rpm"]
```

## Payload on the Wire

```mermaid
flowchart LR
    MV["MemberValue: value, timestamp, quality"] --> SERIAL["serializePayload"]
    MD["MemberDefinition: kind, dataType, unit, access, binding?"] --> SERIAL
    SERIAL --> MQTTMSG["MQTT payload"]
    MQTTMSG --> FLAT["Flat JSON: value, timestamp, quality, unit, assetId, assetType"]

    SERIAL --> TS["Timestamp: engineStartEpochMs + simSeconds * 1000 (simulation) or the engine UTC stamp (wall-clock)"]
```

Sparkplug payload and metric timestamps use UTC wall-clock milliseconds. MQTT JSON and OPC UA timestamps share the mode shown above. See [Sparkplug adapter](../11-sparkplug-adapter.md).

## Asset Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Spawned : runtime.spawn (creates AssetNode)
    Spawned --> Ticking : scheduler picks up
    Ticking --> Ticking : each tick processes evaluable members
    Ticking --> Errored : member throws or NaN
    Errored --> Ticking : next clean tick resets streak
    Errored --> Quarantined : 5 consecutive errors
    Quarantined --> Ticking : unquarantine command
    Ticking --> Removed : removeAsset command
    Quarantined --> Removed : removeAsset command
    Removed --> [*]
```
