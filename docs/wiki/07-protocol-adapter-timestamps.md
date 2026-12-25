# Protocol adapter timestamps

## Rule

- **UNS** `timestamp` = simulation time in **seconds** (internal only).
- **MQTT JSON and OPC UA wire timestamps** = Unix epoch ms from one shared mode: `simulation` (default) is **sim-anchored**, `wall-clock` is the engine's UTC stamp.

Sim-anchored:

```text
epochMs = engineStartedAtMs + simSeconds * 1000
```

Use **`simSecondsToEpochMs(engineStartedAtMs, simTimestampSeconds)`** from `@miravo/shared`. Do not copy the formula into each adapter.

## Meaning

**Sim-anchored:** the engine holds one anchor, the UTC time its scheduler started at simulation time 0 (`EngineOptions.nowEpochMs` injects the clock in tests), and sends it as `simulationEpochMs` on every `tick:complete`. OPC UA and MQTT both use it as `engineStartedAtMs`, so an adapter enabled, restarted or reconfigured mid-run continues the same timeline. An adapter uses its own start time only when an event carries no anchor. Above 1x, simulation timestamps run ahead of UTC; that is what the mode means. Values track **simulation time** from that anchor, not live NTP time and not “time of publish.” Paused or scaled simulation time does not track a wall clock. Each **new run** gets a new anchor. Do not compare raw `epochMs` across restarts unless you also persist the anchor.

## Adapters

| Adapter | Exposes time? |
| --- | --- |
| MQTT | JSON `timestamp`, in the shared mode. `payload: plain` carries none. |
| OPC UA | `SourceTimestamp`, in the shared mode |
| Modbus | No: register image only |
| Sparkplug | UTC wall-clock ms: payload publish time and metric capture time; never simulation time |

## Shared timestamp mode

`settings.timestamp_mode: simulation | wall-clock` applies to OPC UA and MQTT together. `protocols.opcua.source_timestamp_mode` is an alias that sets the same mode for both; different values in the two keys fail validation. The setting has no Zod default, so "not set" stays distinct from `simulation`. `timestampModeConfig()` in the CLI's `adapter-config.ts` resolves it and passes `source_timestamp_mode` to both adapters only when the template sets it. On restore, a mode set by the template beats the saved one; otherwise the saved mode stays. Removing the key from a template therefore does not switch a saved factory back: set `simulation` or use `--fresh`.

## Wall-clock mode

Use it for live freshness and latency measurements at 1x. The engine reads UTC once per tick, after all substeps, and stamps every value that is new since the last tick (`observedAtMs` on published snapshots and deltas). Both adapters publish that stamp, so the same value carries an identical time on each: through deferred writes, first-time seeds, held publication, retained messages and reconnects. An adapter uses its own clock only for a value with no stamp.

- An unchanged value keeps its original time, including one that changes and returns within a tick.
- A change in value or quality, a member reset that changes the value, and a client write get a new time.
- A sensor gap keeps the time it started; recovery gets a new one.

Limits:

- The mode corrects timestamps, not pace: late ticks still run the plant slower than real time. Compare engine uptime with simulation time to see it.
- At any speed other than 1x, rates and durations look wrong. The engine emits one `engine:warn` (context `timestamp-mode`) at start, when speed changes to another value, and when a wall-clock adapter is enabled; it never blocks the speed or switches mode.
- If the host clock steps backwards, so do the timestamps. Consumers that reject older samples drop data until it catches up.
- Sparkplug stamps UTC when it builds each message, so it is close to these times but not identical.

Simulation time still drives plant behavior and remains the default timestamp mode.

## New adapters

Sparkplug follows the released specification’s UTC clock requirements. Its message timestamps reflect publication time; metric timestamps reflect the wall-clock capture of runtime values. Pausing or accelerating the engine changes values, never Sparkplug clock rate.

For adapters whose protocol allows simulation-anchored timestamps:

1. Take `engineStartedAtMs` from `simulationEpochMs` on `tick:complete`, never from the adapter's own start time.
2. Encode with `simSecondsToEpochMs` only (not publish/receive time).
3. Add `precision` (`s` / `ns`) only if a sink requires it; otherwise convert at ingest.
