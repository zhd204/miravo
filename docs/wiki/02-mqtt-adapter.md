# Miravo MQTT Adapter

The MQTT adapter publishes every asset member as its own MQTT topic derived from `node.browsePath`, with a custom JSON payload (not Sparkplug B). The separate `sparkplug` adapter implements Sparkplug B sessions (see [Sparkplug](11-sparkplug-adapter.md)). Embedded mode publishes straight into an in-process aedes broker; external mode uses mqtt.js over TCP/WebSocket. QoS 0, optional report-by-exception (RBE) filtering, single-flight tick draining with latest-value coalescing, batched publish pacing for large graphs.

Diagrams: `docs/wiki/diagrams/02-mqtt-adapter.md`. User docs: https://miravo.litmus.io/docs/core/protocols. Config reference: https://miravo.litmus.io/docs/cli/reference; schema `MQTTProtocolConfigSchema` in `shared/src/schemas/template.ts`.

## Modules

Paths are relative to `packages/protocols/mqtt/src/`.

| File | Role |
| --- | --- |
| `adapter.ts` | `MQTTAdapter`: start with rollback, single-flight `onTick()` drain, embedded direct publish, control transport, external backpressure, bounded teardown, reconnect. `mqtt-utils.ts` has connect options and snapshot capture. |
| `uns-projection.ts` | `UNSProjection`: graph -> topic/value. `project()` for full snapshots, `projectMember()` for deltas, `pruneAsset()` for cache cleanup. Topic = `browsePath` + member name joined with `/`. Caches prefixes, topics and metadata per `(assetId, member)`. |
| `embedded.ts` | `EmbeddedBroker`: aedes + `net.createServer`, ephemeral port with port 0, server-first shutdown, direct `publish()`. |
| `payload.ts` | `serializePayload()` to a flat JSON `Buffer`. Base fields: `value`, `timestamp`, `quality`, `unit`, `assetId`, `model`, `dataType`; `metadata: full` adds `access`, `euRange`, `kind`. `serializePlainPayload()` (`payload: plain`) emits `String(value)` as UTF-8 only. |
| `control-transport.ts` | `ControlPlaneTransport` (publish-only) over the adapter's publish target. No-op when disconnected. |

## Behavior contracts

- **Retain and tombstones.** `retain` defaults to true so late subscribers get the last value of every tag, static members included. Removing an asset tombstones its retained topics (empty retained payload).
- **Timestamps.** Wire `timestamp` follows the shared mode: sim-anchored epoch ms (`simSecondsToEpochMs()`) by default, or the engine's UTC stamp (`observedAtMs`) in `wall-clock` mode, which is never a publish or reconnect time; see `07-protocol-adapter-timestamps.md`.
- **Delta-driven publish.** With a full bus (`on`/`off`, checked by `isFullBus()`), the first tick seeds `#pendingPublishes` from a full projection (cold start), then `tick:complete` deltas are mapped with `projectMember()` using the graph from that same event and upserted latest-value-wins. The drain looks up each queued topic's latest value at dispatch, so a delayed batch skips removed topics and superseded values. Without `on`/`off` (bus emits errors only), every tick does a full projection that clears the queue first.
- **Asset removal.** `asset:removed` clears pending publishes, RBE cache, topic mapping and projection caches for that asset. In no-bus mode the same pruning runs per snapshot. The RBE cache stores only `{ value, quality }`.
- **Single flight.** `onTick()` never overlaps; concurrent ticks coalesce to the latest graph.
- **Embedded drain.** Batches of `batch_size` (default 2048) up to `drain_budget` (16 384) per cycle, each batch awaited under one shared timeout (`embeddedPublishTimeoutMs`, default 5 s) rather than per-publish timers. The remainder stays queued; coalescing keeps the latest value.
- **External drain.** Yields every `batch_size` messages, checks backpressure mid-tick and defers the rest by cursor rotation; deferred topics stay queued.
- **Control transport** is publish-only in both modes (aedes direct publish, or mqtt.js). There is no inbound command topic: it would bypass admin auth. Method invocations go through admin HTTP and `engine.execute`, so failures report `accepted=false`.
- **Startup** is all-or-nothing (`#rollbackStart()`), checks `#stopped` after every await, assigns broker fields only after listen. `stop()` nulls `#client` before `client.end()`. The adapter owns reconnect (`reconnectPeriod: 0`), enabled only for external brokers via `reconnect`. On successful reconnect with `retain` enabled, it clears pending work and the RBE cache. The next tick projects the current graph, including unchanged tags. This restores retained state without replaying missed samples.
- **Bind host** defaults to `127.0.0.1`; override with template `protocols.mqtt.host`, `--mqtt-host` or `MIRAVO_MQTT_HOST`.
- **UNS projection is the only graph-to-topic converter.** Remove/recreate with the same `assetId` must pick up the new `browsePath`, hence `pruneAsset()`.

## Config highlights

`embedded` (default true, exclusive with `external`), `port` (1883; 0 ephemeral), `external` URL, `username`/`password`, `retain`, `reconnect {maxAttempts, initialDelayMs, maxDelayMs}`, `rbe {enabled, deadband}`, `metadata` (`base`|`full`), `payload` (`envelope` default | `plain`: bare value text, drops timestamp/quality/metadata; template or Console advanced settings; no CLI flag), tuning knobs `drain_budget` (512-65536, `MIRAVO_MQTT_DRAIN_BUDGET`), `batch_size` (64-16384, `MIRAVO_MQTT_BATCH_SIZE`), `broker_concurrency` (10-5000, `MIRAVO_MQTT_BROKER_CONCURRENCY`).

## Observability

Console **Control → Monitor** exposes MQTT broker configuration independently of Sparkplug: embedded bind address/port or external URL and credentials. Advanced settings expose retain, payload, metadata, RBE/deadband, optional reconnect and performance knobs. Applying settings to an enabled adapter stops its current connection and reconnects; publication is interrupted during that operation. The shared adapter manager validates edits before stopping the adapter. Connection credentials stay in server memory and must be supplied again after process restart. See [admin API behavior](06-admin-http-server.md) for the reconfiguration command and secret handling.

- Metrics: `messagesPublished`, `messagesAttempted`, `messagesFiltered` (RBE), `errorsCount`, `lastPublishMs`, optional `health`.
- `clients` (embedded broker only): `active` = `aedes.connectedClients`, `subscriptions` = topic filters held by connected clients, tracked from aedes `subscribe`/`unsubscribe`/`clientDisconnect` (`EmbeddedBroker`). External mode omits `clients`; `connected` there is Miravo's own client connection. In every adapter `connected` means server/broker up, not that a client is reading.
- Health (`HealthTracker`): `healthy` (nothing pending after drain), `busy` (pending, under 5 consecutive pressured ticks), `saturated` (5+). Transitions emit `engine:warn` contexts `mqtt:saturated` / `mqtt:recovered`.
- Error contexts: `mqtt:start|client|publish|stop|reconnect|reconnect-exhausted|backpressure|disconnected|backlog`. `backlog` fires when `attempted - published > snapshot.size * 2`.

## Where to change things

| Task | Touch |
| --- | --- |
| Payload format | `payload.ts` |
| Topic projection | `uns-projection.ts` |
| Broker behavior | `embedded.ts` |
| Config field | `shared/schemas/template.ts` -> `adapter.ts` `#parseConfig` |
| Publish, backpressure, coalescing, RBE | `adapter.ts` `onTick()` / `#drainPendingSnapshots()` / `#processTick()` |
| Delta handling | `adapter.ts` `#handleTickComplete()` / `#handleAssetRemoved()` / `#populateFromProjection()` |
| Start/stop | `adapter.ts` `start()` / `stop()` / `#rollbackStart()` |
| Control transport | `control-transport.ts` + `adapter.ts` + `embedded.ts` |
| Timestamp mapping | `adapter.ts` `#computeExternalTs()` |
