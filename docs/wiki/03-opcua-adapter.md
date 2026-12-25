# Miravo OPC UA Adapter

The OPC UA adapter projects the asset graph into a typed OPC UA information model: one ObjectType per asset model, Variable vs Property semantics, engineering units, typed method nodes (executable when the model declares runtime behavior), access levels from the model schema. Built on `node-opcua` (pinned in `packages/protocols/opcua/package.json`).

Diagrams: `docs/wiki/diagrams/07-opcua-adapter.md`. User docs: https://miravo.litmus.io/docs/core/protocols. Timestamps: `07-protocol-adapter-timestamps.md` (source timestamps follow the shared mode: `simSecondsToEpochMs()` by default, the engine's UTC stamp in `wall-clock`).

## Modules

Files are under `packages/protocols/opcua/src/` unless noted.

| File | Role |
| --- | --- |
| `server.ts` | `EmbeddedOPCUAServer`: lifecycle wrapper over `node-opcua-server` (idempotent `stop()` with 5 s timeout, refuses double start, `EADDRINUSE` mapped to an actionable `ProtocolAdapterError`). |
| `address-space.ts` | `AddressSpaceManager`: ObjectTypes, typed assets, Variable/Property/Method nodes, O(1) `updateMemberValue`, cached browse-path strings. |
| `address-space-members.ts` | Member variable creation (AnalogItemType, EURange, EngineeringUnits) and the client-write guard. |
| `adapter.ts` | `OPCUAAdapter` (`ProtocolAdapter`). `opcua-write-queue.ts` holds the pending-write queue. |
| `type-mapper.ts` | `dataTypeToOPCUA`, `memberValueToVariant`, `accessToAccessLevel`, `inferValueVariant`, `unitToEUInformation`. |
| `shared/src/schemas/template.ts` | `OPCUAProtocolConfigSchema`. |

## Config

`port` (4840), `host` (127.0.0.1), `security` (`none` only; anything else is a hard startup error), `buildInfo.productName`, `write_budget` (8192, range 512-65536, `MIRAVO_OPCUA_WRITE_BUDGET`). Enable with `--opcua`, or a template `protocols.opcua` section (CLI flags override). `--opcua-port/--opcua-host` without OPC UA enabled warn and are ignored; the matching env vars are parsed only when enabled.

Fixed server hardening in `server.ts` (not configurable): `MAX_SESSIONS` 500 (default 10 is exhausted by unclean disconnects lingering for the 30 s watchdog), hello timeout 20 s, secure-token lifetime 1 h, 100 connections per endpoint.

Identity: application URI is `urn:miravo:server` (namespace index 1), `softwareVersion = MIRAVO_VERSION`. NodeIds stay `ns=1;s=<browse path>/<member>`. The self-signed certificate regenerates once if its SAN does not match. A concrete bind host is advertised as the endpoint hostname (loopback also adds `localhost`/`127.0.0.1` aliases) so local clients avoid endpoint-URI mismatches.

## Address space mapping

- Path segments before the last become `FolderType` nodes; the last is the asset Object with `HasTypeDefinition` -> its ObjectType (one per model name, registered once).
- `variable` members: `componentOf` the asset, AccessLevel from `access` (`read`=1, `write`=2, `readwrite`=3). `property` members: `propertyOf`, always `CurrentRead`.
- Numeric members with `eu_range` use `addAnalogDataItem` (EURange, plus EngineeringUnits when a unit exists). Numeric members with only a unit get an `EngineeringUnits` property (unmapped units keep the text as display name, `unitId` 0). Boolean/String never carry units.
- DataType from `memberDef.dataType` (`Boolean`, `Int32`, `UInt16`, `UInt32`, `Float`, `Double`, `String`). Runtime `typeof` inference is only a fallback for members without a definition; unsupported values become strings without throwing.
- Methods: `componentOf` the asset with typed input/output arguments. Executable only when the model method has runtime metadata and the adapter has a method invoker; otherwise the node is browsable but not executable.
- Creation is idempotent at every level (folders, assets, variables). Empty folders are not pruned on removal. Namespace index comes from `getOwnNamespace().index`. Cached browse-path strings clear on removal so remove/recreate with the same `assetId` uses the new path.

## Write path (client -> engine)

Writable variables (`readwrite`/`write`, not properties) wrap `writeValue`: after a strict variant-type check, the write goes to `engine.runtime.writeMember()`. Engine rejections map to status codes: `type-mismatch` -> `BadTypeMismatch`, `out-of-range` -> `BadOutOfRange`, `not-writable` -> `BadNotWritable`, `not-found` -> `BadNodeIdUnknown`. Only accepted writes are stored by node-opcua. The wrapper is needed because node-opcua's own setter binding stores a value even when the setter returns Bad. Without an `engine.runtime`, writable variables answer `BadNotWritable`. The adapter wraps the runtime writer: every engine rejection increments `AdapterMetrics.rejectedWrites` and goes through `RejectedWriteLog` (shared): first rejection per `asset.member` warns via `engine:warn`, repeats fold into one summary line per 10 s. Rejections never emit `engine:error` and never touch `errorsCount`.

Method calls: the bound handler decodes input arguments to Miravo scalars, calls the shared invoker (`engine.invokeMethod`) with `assetId`, method and args, and maps `outputs` back to Variants. Behavior lives in the engine; the adapter only translates.

## Adapter lifecycle and tick flow

- `start()` is all-or-nothing: parse config, start server, create an empty address space, subscribe to `tick:complete` and `asset:removed`; any failure rolls back and stops the server. `stop()` is idempotent, safe during `start()` (the in-flight start detects it and tears down), and clears pending writes/seeds. `onTick()` is a no-op when stopped and never throws.
- State is one `AdapterState` enum (`stopped|starting|running|stopping`), no parallel booleans.
- **Structural** work happens in `onTick(graph)`: register ObjectTypes, create typed assets under a 400 ms time budget (leftovers defer to the next tick; per-node try/catch isolates failures), then seed initial values for new assets (`#pendingSeeds`). If a newer pending delta exists for a seeded member, seed with that value; consume only the pending writes actually used.
- **Steady state** is delta-driven: `tick:complete` upserts changed members into `#pendingWrites` (per-asset, per-member Map, latest wins). The drain applies up to `write_budget` writes per cycle with fair cursor rotation across assets; writes for assets not yet created stay queued silently.
- `onTick` coalesces to the latest snapshot (earlier pending graphs are dropped), which matters at 10k+ assets.
- `asset:removed` removes the nodes and clears pending writes/seeds for that asset.
- Health: `HealthTracker` (5-tick saturation) with `pendingWorkCount` = pending writes after drain; emits `opcua:saturated` / `opcua:recovered`. Missing-node warnings (`opcua:missing-node`) are rate-limited to once per path per 60 s, map bounded to 10 000 entries.

## CLI and admin integration

- `commands/start/` builds the adapter with `engine.bus` and the method invoker, registers it via the adapter factory registry, and `EADDRINUSE` fixes suggest `--opcua-port`.
- `/api/readyz` returns 503 (`opcua disconnected`) when OPC UA is enabled but not connected; `/api/healthz` reports `opcuaEnabled`/`opcuaConnected`.
- `miravo status`, the periodic summary and the banner show OPC UA state; `adapter inspect opcua` renders the NodeId map from `/api/manifest`.

## Client metrics

`getMetrics().clients` = `{ active, subscriptions }` from `server.engine.currentSessionCount` / `currentSubscriptionCount` via `EmbeddedOPCUAServer.sessionCount` / `subscriptionCount`. Monitored items are not counted. `connected` only means the server is up; `clients.active` is what shows a client is attached.

## Invariants

1. Config types derive from Zod; mapping is deterministic and side-effect free.
2. Server state never reads as running during the async start window (fields assigned after success).
3. Folder hierarchy is shared across assets with the same path prefix.
4. Empty or undefined unit metadata emits no `EUInformation`.
5. Method execution is adapter-agnostic.
6. Dynamic removal needs only the asset `id`; the manager tracks `basePath` and member names.

## Hostname discovery

`node-opcua-hostname` starts resolving the local hostname when the server or client SDK loads, even with an explicit advertised hostname. Load `hostname-compat.ts` first. If Bun throws on a scoped IPv6 address during the port-zero reverse lookup, the guard delivers the error through the DNS callback so the SDK falls back to `os.hostname()`. This leaves the configured bind address and advertised hostname overrides unchanged.

## SDK upgrades

Update the `node-opcua` packages in the adapter and CLI together. The server pins its address-space and variant packages, and mixed versions can fail during type checking or module loading. Run the installed-runtime smoke test as well as the source integration tests. `node-opcua-server@2.187.27` reads its `package.json` at import time, but Bun's standalone binary does not contain a manifest at that path.

## Test isolation

`__tests__/adapter.test.ts` installs its `EmbeddedOPCUAServer` mock in `beforeAll` and restores the real export in `afterAll`. A top-level `mock.module()` call can leak into other files in the same Bun run. The CLI probe tests need the real server for its bound port and published NodeIds.

## Where to change things

| Task | Touch |
| --- | --- |
| Config fields | `shared/src/schemas/template.ts` -> `shared/src/types.ts` -> `shared/src/index.ts` |
| Type, unit, access mapping | `type-mapper.ts` (+ `__tests__/type-mapper.test.ts`) |
| Server lifecycle | `server.ts` |
| Typed asset creation, ObjectTypes | `address-space.ts`, `address-space-members.ts` |
| Adapter lifecycle, onTick, deltas | `adapter.ts`, `opcua-write-queue.ts` (+ `__tests__/adapter.test.ts`) |
| CLI wiring | `cli/src/commands/start/`, `lib/admin-server.ts`, `lib/admin-responses.ts`, `commands/status.ts`, `logger.ts` |
