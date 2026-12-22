# Protocol adapter timestamps

## Rule

- **UNS** `timestamp` = simulation time in **seconds** (internal only).
- **MQTT JSON / default OPC UA wire timestamps** = **sim-anchored Unix epoch ms** (integer ms since `1970-01-01T00:00:00.000Z`).

```text
epochMs = engineStartedAtMs + simSeconds * 1000
```

Use **`simSecondsToEpochMs(engineStartedAtMs, simTimestampSeconds)`** from `@miravo/shared`. Do not copy the formula into each adapter.

## Meaning

**Sim-anchored:** `engineStartedAtMs` is captured at adapter `start()` (`Date.now()`, or injectable `nowEpochMs` in tests). Values track **simulation time** from that anchor, not live NTP time and not “time of publish.” Paused or scaled simulation time does not track a wall clock. Each **new run** gets a new anchor. Do not compare raw `epochMs` across restarts unless you also persist the anchor.

## Adapters

| Adapter | Exposes time? |
| --- | --- |
| MQTT | Yes: JSON `timestamp` |
| OPC UA | Sim-anchored source timestamps by default. Wall-clock UTC capture is optional. |
| Modbus | No: register image only |
| Sparkplug | UTC wall-clock ms: payload publish time and metric capture time; never simulation time |

## OPC UA wall-clock mode

Set `protocols.opcua.source_timestamp_mode: wall-clock` in the template for live freshness and latency measurements. The adapter captures UTC when it receives a tick and keeps that timestamp through deferred writes. Existing values keep their source timestamp when read again. A held value that changes only in quality keeps the timestamp of the prior sample. Initial values are stamped when the adapter first observes them. Simulation time still drives plant behavior and remains the default timestamp mode.

## New adapters

Sparkplug follows the released specification’s UTC clock requirements. Its message timestamps reflect publication time; metric timestamps reflect the wall-clock capture of runtime values. Pausing or accelerating the engine changes values, never Sparkplug clock rate.

For adapters whose protocol allows simulation-anchored timestamps:

1. Set `engineStartedAtMs` in `start()`.
2. Encode with `simSecondsToEpochMs` only (not publish/receive time).
3. Add `precision` (`s` / `ns`) only if a sink requires it; otherwise convert at ingest.
