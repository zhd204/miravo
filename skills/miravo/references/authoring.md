# Authoring models and templates

Write `.asset.yaml` models and `.miravo.yaml` templates that look like real equipment on a trend chart. Equipment does not respond instantly. Encode inertia, lag, coupling and wear. Schema docs: `https://miravo.litmus.io/docs/core/asset-models`, `https://miravo.litmus.io/docs/core/templates`, `https://miravo.litmus.io/docs/core/lifecycle-and-faults`. Generator syntax: [generator-catalog.md](generator-catalog.md).

## 1. Scaffold

Check built-ins first (`miravo templates list`, `miravo models list --json`, `miravo models inspect <model> --json`). Never write loose YAML into arbitrary folders.

| Goal | Command |
|---|---|
| Bundle in empty cwd (name = folder) | `miravo init` |
| Personal bundle (`$MIRAVO_HOME/templates/<name>`) | `miravo init <name>` (prints the absolute entry path and next commands) |
| Fork a built-in template | `miravo init <name> --from <builtin-id>` |
| Scaffold a custom machine + one assignment | `miravo models add <name> --in <bundle> --kind <rotating|thermal|packaging>` (edit/remove the assignment) |
| Fork a model | `miravo models add <name> --in <bundle> --from <src>` |

`init` fails on a non-empty target (no prompts). It writes a placeholder (area `area`, line `line`, 2x `ac-induction-motor`, no flow): replace it. `init --from` copies protocol ports: rewrite them. Bundle = `<name>.miravo.yaml` + sibling `<model>.asset.yaml`; model resolution is sibling first, then built-in. File name must equal `model.name`.

The scaffolded YAML carries a `# Powered by Miravo — https://miravo.litmus.io` header comment. Keep it.

Start custom machines from `--kind` with ~6 signals. Rename/tune the scaffold; add detail only when the user asks. `--kind` and `--from` are mutually exclusive.

Do targeted research for unfamiliar assets only: nameplate ratings, what drives what, time constants (electrical 0.1-5 s, mechanical 5-60 s, thermal 120-600 s, large mass 600-7200 s), control logic (deadbands, ramp rates), failure modes and wear. Familiar equipment needs no research; do not impose it.

## 2. Model skeleton

```yaml
schema_version: "2"
model: { name: my-pump, description: Short description }   # name: lowercase, hyphens, 1-64
members:
  run_command:    { kind: variable, data_type: Boolean, access: readwrite, default: true }
  speed_command:  { kind: variable, data_type: Double, access: readwrite, unit: rpm, eu_range: [0, 1850], default: 1500 }
  speed_reference:                       # gate: zero when not commanded to run
    kind: variable
    data_type: Double
    access: read
    unit: rpm
    eu_range: [0, 1850]
    generator: { type: gate, enabled_member: run_command, disabled_value: 0, input: { member: speed_command } }
  speed_feedback:                        # slew limiter = motor inertia
    kind: variable
    data_type: Double
    access: read
    unit: rpm
    eu_range: [0, 1850]
    generator: { type: slew-rate-limiter, rate_up: 220, rate_down: 320, initial_value: 1500, min: 0, max: 1850, input: { member: speed_reference } }
  running: { kind: variable, data_type: Boolean, access: read, binding: { type: threshold, member: speed_feedback, operator: ">", threshold: 50 } }
```

- **Parameters:** use `float` or `int` for numeric generator inputs such as a rated speed referenced as `$param.rated_rpm`. Models may also declare `string` and `bool` parameters, which cannot be used for generator math. Template overrides must be defined numeric parameters within `min`/`max` (a built-in's ranges: `model.parameters` in `miravo models inspect <model> --json`; read them before sizing, e.g. `industrial-chiller` takes 5-200 kW and a 5-25 degC setpoint). They scale only the generators that reference them. Use `kind: property` for identity strings (`serial_number`, `manufacturer`); never mirror numeric nameplate data as properties.
- **Order:** members evaluate in declaration order. `input.member`, `correlated.source`, `gate.enabled_member`, `expression` names must point to members declared BEFORE. `previous_member` / `$prev.x` may point anywhere, including a station member's own previous value. Initialize every input to a valid first-tick value, including port defaults and lag/slew state; guard denominators and respect ranges. Later evaluations read prior-step process truth. Typical order: identity, commands, gated references, dynamic feedback, state bindings, process variables, condition monitoring, accumulations, health/fault bindings.
- **Every member:** `kind`, `data_type`, `access`; optional `unit`, `eu_range`, `generator` or `binding`.
- **`unit` is a closed enum** (also for parameters and method args): `%`, `ACH`, `A`, `Hz`, `L`, `L/h`, `L/min`, `L/s`, `N`, `Pa`, `V`, `bar`, `cfm`, `count`, `count/m3`, `degC`, `h`, `kN`, `kVA`, `kW`, `kWh`, `m`, `m/s`, `m3`, `m3/h`, `min`, `mm`, `mm/min`, `mm/s`, `ppm`, `pu`, `rpm`, `s`, `K`, `degF`, `g`, `kg`, `kg/h`, `t`, `t/h`, `kPa`, `mbar`, `psi`, `m/min`, `um`, `uS/cm`, `mS/cm`, `mg/L`, `W`, `MW`, `MWh`, `Nm`. Nothing lists them in the CLI. If none fits (degrees Plato, NTU) omit `unit`.
- **Boot already running:** set the command/schedule to a live value at t=0 AND the lag/slew `initial_value` to a matching operating point; `run_command: true` alone still looks stopped.
- **Initial wear.** For a new healthy machine, set `starting_hours: 0` or a value inside its healthy stage. For an aged machine account for preceding stages and fix the seed. Check the actual `lifecycleStage` in `/api/state`. Keep intentional wear when reusing an existing scenario.

## 3. Generator chains and realism

Keep the scaffold lean. When the requested behavior needs more dynamics, use these patterns:

- **Speed:** setpoint (`weighted-sum` of `timetable` + MRN) -> `gate` on `run_command` -> `slew-rate-limiter` -> `running` threshold binding.
- **Thermal:** always `first-order-lag` (`tau` 60-7200 s for equipment, 10-7200 s for air/exhaust/flue gas; lint flags `tau` outside that range in either direction, so a genuinely fast process response such as a holding tube takes the 60 s floor), never an instant response. Don't hard-gate inertial tags (temperature, pressure, level) to ambient: gate an upstream reference and let the lag decay.
- **Level:** `integrator` on net flow + `hysteresis-relay` (falling mode) for the fill pump.
- **Zero when off:** gate flow, current, vibration on `running` (`disabled_value: 0`).
- **Closed loops / coastdown:** read `previous_member`.
- **Affinity laws:** Q ~ N, H ~ N^2 (`correlated power: 2`), P ~ N^3; head from differential pressure (1 bar ~ 10.2 m).

For bounded stock, constrain realized transfer after any lag, slew or delay: each evaluation step must move no more than the source holds or destination can accept. Declare stock and totalizer integrators after the final flow members and feed them those same current flows with consistent time and unit conversions; mixing current and previous flow breaks the balance. Clamping stock alone does not conserve material. Verify empty and full boundaries over several time constants: empty sources supply nothing, full destinations accept no excess, and stock changes agree with cumulative inflow minus outflow.

The realism failures operators spot at once (all caught partly by `lint`):

| Wrong | Right |
|---|---|
| Vibration = bare `health-dependent`/MRN, same at any speed | `weighted-sum` of the health baseline + `0.00015 * speed_feedback` + `0.02 * motor_current` (never standalone), clamp `min: 0` |
| Bare `timetable`/`step` repeats identically every cycle | `weighted-sum` of the schedule + MRN overlay (sigma 3-8% of range, tau 600-3600 s) |
| Flat MRN load around one mean | shift-based `timetable` (`interpolation: step`) + MRN; same for demand, heat load, return temps; HVAC zones need occupancy-driven internal gain |
| `sine` for a discrete process (CNC, press, batch) | stepped `timetable` program (roughing, finishing, idle) |
| Press/cyclic force identical every cycle | add MRN +/-3-10% (`tau` ~20 s) |
| Noise inlined to fake sensor noise | `observation_effects: white_noise` |
| Observation effects on slew-limited feedback | none: they must read exact 0 at rest |

### Discrete-cycle machine (press, molder, batch)

One phase signal drives everything; a single machine needs no `flow`. Integer types for phase and state codes (`UInt16`), never Double.

```yaml
members:
  phase:                                   # 0 clamp+eject, 1 inject, 2 hold+cool
    kind: variable
    data_type: UInt16
    access: read
    generator:
      type: timetable
      interpolation: step
      repeat: true
      points: [{ time: 0, value: 0 }, { time: 8, value: 1 }, { time: 14, value: 2 }, { time: 34, value: 0 }, { time: 40, value: 0 }]
  injection_target:                        # 900 only while phase == 1
    kind: variable
    data_type: Double
    access: read
    generator: { type: expression, expression: "900 * max(0, 1 - (phase - 1) * (phase - 1))" }
  injection_pressure:                      # lag = hydraulics, MRN overlay = cycle-to-cycle variation
    kind: variable
    data_type: Double
    access: read
    unit: bar
    eu_range: [0, 1100]
    generator:
      type: weighted-sum
      min: 0
      terms:
        - { weight: 1, input: { generator: { type: first-order-lag, tau: 1.5, input: { member: injection_target } } } }
        - { weight: 1, input: { generator: { type: mean-reverting-noise, mean: 0, tau: 20, sigma: 25 } } }
```

Validated, lint clean, run live (pressure rises in phase 1, decays in phase 2, 0 in phase 0). Add temperatures as slow lags (`tau` 600 s+) on the phase, wear in `lifecycle`, stop faults in `faults`. For a part count, use a line (production-lines.md), not a hand-written counter.

## 4. Lifecycle

Every machine that wears needs a lifecycle and `Maintain` (`runtime: { type: reset-lifecycle }`) in the first build. Use five stages, healthy -> critical, in operating hours (healthy thousands; early_wear/degraded hundreds; advanced_wear/critical tens-hundreds). Effects blend over 60 simulated seconds; first detectable `multiplier >= 1.25` (1.1 drowns in noise).

```yaml
lifecycle:
  running_member: running           # optional Boolean: hours advance only while true; set it on any machine with an on/off or running signal
  hours_member: runtime_hours       # optional integrator member counting operating hours (numeric initial_value); starts at the template's starting_hours
  maintenance: { interval_hours: 2000, restores_to: healthy }   # optional auto-service; an assignment's `maintenance:` overrides it per asset
  stages:
    - { name: healthy, duration_hours: [3000, 5500], effects: {} }
    - { name: early_wear, duration_hours: [1000, 1500], effects: { vibration_baseline: { multiplier: 1.25 }, bearing_temperature: { offset: 4 } } }
    - { name: degraded, duration_hours: [600, 1200], effects: { vibration_baseline: { multiplier: 1.4 }, bearing_temperature: { offset: 8 } } }
    - { name: advanced_wear, duration_hours: [300, 500], effects: { vibration_baseline: { multiplier: 1.7 }, flow_rate: { multiplier: 0.92 } } }
    - { name: critical, duration_hours: [100, 300], effects: { vibration_baseline: { multiplier: 2.0 }, flow_rate: { multiplier: 0.85 } } }
```

- Operating hours never rewind, but wear resets. Preventive maintenance restores `restores_to` (default first stage) and clears faults and precursors. Use positive `interval_hours` since spawn or service, `after_stage_hours: { advanced_wear: 2 }` since stage entry, or both (first due wins). Use operating hours for both.
- For stopped equipment use `repair_after_s: { spindle_seizure: 7200 }` with a declared fault. Set `production_effect: stop` separately. The timer starts at activation, not during the precursor, and counts simulated seconds even while stopped. Preventive service waits. At the next boundary after the delay, service restores the stage and clears only that fault if still active. Require at least one trigger, positive delays, nonempty maps and declared names.
- Manual service: a method `Maintain: { runtime: { type: reset-lifecycle, stage?: <stage>, clear_faults?: false } }` (needs a lifecycle block); call it via OPC UA or `/api/commands` `invokeMethod`. Manual and scheduled service emit `asset:maintenance`. Built-in pump, motor, compressor, conveyor expose `Maintain`.
- `health-dependent` stages: keep MRN means within 2x across adjacent stages (0.5 -> 0.8 -> 1.2 -> 2.0 -> 2.8), else non-monotonic during the blend.
- A station model may add `scrap_rate_add` per stage (see production-lines.md).

## 5. Faults

```yaml
faults:
  - name: bearing_wear                  # stage-conditional
    trigger: { lifecycle_stage: degraded, rate_per_hour: 14.4 }
    precursor:                          # slow onset for the main wear failure
      duration_s: 1800
      effects: { vibration_axial: { multiplier: 1.15 }, bearing_temperature: { offset: 2 } }
    effects:
      vibration_axial: { multiplier: 1.4, duration_s: 600 }
      bearing_temperature: { offset: 6, onset_s: 180, recovery_s: 300, duration_s: 600 }
  - name: cavitation                    # process-conditional
    trigger: { condition: "speed_feedback > 500 AND discharge_pressure < 2.5", rate_per_hour: 36 }
    effects: { flow_rate: { multiplier: 0.75, duration_s: 180 } }
  - name: transmitter_failure           # sensor failure, quality bad
    trigger: { rate_per_hour: 0.05 }
    effects: { liquid_temperature: { multiplier: 0, quality: bad, duration_s: 900 } }
```

- **Keys:** a fault takes only `name`, `trigger`, `effects`, `precursor` and `production_effect`; put any description in a YAML comment.
- **Rates:** built-in fault rates are nonzero. For a quiet or inject-only demo set `settings: { random_faults: false }` in the template (default true): triggers without a `condition` (random rate, lifecycle) never fire on their own; condition-triggered faults (physics cascades, upstream upsets) still fire; `inject` always works. Do not fork a built-in to zero its rates. Triggers are Poisson: per-step probability `1 - exp(-rate*dt/3600)`.
- **`lifecycle_stage` is an exact match, not "this stage and later":** the fault can trigger only while the asset is in that stage (checked every step), so `early_wear` faults stop firing once the asset reaches `degraded`. An already active fault runs out its duration. Cover several stages with one fault per stage, or omit it and use a `condition`.
- **End-of-life failure:** `lifecycle_stage: critical`, no `duration_s` (holds until maintenance, `ResetFault` or `inject --clear`), effects that zero the speed/load signal that drives `running`, `production_effect: stop`, and a rate that fires within the stage's minimum `duration_hours` (e.g. `-ln(0.01)/min_hours` for ~99 %). Built-in rotating models ship one (`bearing_seizure`, `winding_burnout`, `spindle_seizure`, `pump_failure`, `compressor_seizure`, `gearbox_failure`, `drive_failure`; the robot's `collision_stop`).
- **Tripping a machine outside a line** ("trip the compressor"; `production_effect` is for line stations only): use the end-of-life shape without the stage: `rate_per_hour: 0`, a `multiplier: 0` effect with no `duration_s` on the command or speed member that gates `running`, so it holds until cleared or serviced. Fault effects apply as each member is evaluated, so members declared after it see the tripped value in the same tick.
- **Duration (simulated s):** a fault lasts the max `duration_s` across its numeric `effects`, whether triggered by rate, condition or `inject`. A fault-level `duration_s` is rejected. Without `duration_s` (even `effects: {}`), there is no effect timeout. A configured `maintenance.repair_after_s`, fault-clearing service, `ResetFault` or `miravo inject <asset> <fault> --clear` can still clear the fault. `rate_per_hour: 0` only disables random triggering.
- **Effects** per tick: spike (multiply) -> multiplier -> offset. `onset_s`/`recovery_s` (default 1) ramp in/out.
- **Conditions:** numeric `<`/`>` comparisons joined by `AND`; bare Boolean names are invalid; guard on running state (`speed_feedback > 500 AND ...`). A condition cannot read an input port: mirror it into a member. Cascades work tick-to-tick (fault A's effect feeds fault B's condition). Condition-only faults must be operational upsets, not common failures.
- **Precursor:** declare a slow-onset precursor for every machine's main wear failure in the first build. `multiplier`/`offset` effects ramp 0 to 1 over `duration_s`, then the fault (and its event) activates. No event or `fault_active` change during the drift. Keep magnitudes below the fault's; list each member in `effects` too. `inject` skips it by default; `inject --gradual` runs it and requires a declared `precursor`. Repeating `--gradual` leaves a running precursor unchanged. `inject --clear`, `ResetFault` and fault-clearing maintenance cancel it. Default verification uses instant `inject` without `--gradual`. For a user-requested “slowly”, “gradually”, “starts to fail” or “wear out” demo, inject the declared precursor with `--gradual`. Raise `miravo speed` so the drift lasts a few minutes on screen; report time until the stop as `precursor.duration_s / speed` wall-clock seconds.
- **Quality:** faults change values, not quality, unless the effect sets `quality: uncertain|bad`.
- **Line stations** also use `production_effect` (production-lines.md).

## 6. Sensor realism (observation layer)

Process truth (generators, lifecycle, faults) vs sensor reading (`observation_effects`, table in [generator-catalog.md](generator-catalog.md#observation-effects)). Typical `white_noise` strength: flow 0.001, pressure 0.0005, RTD 0.001, accelerometer 0.005, current transformer 0.002 (default scale = `eu_range` span; use `scale` for wide ranges). Field-instrument chain:

```yaml
observation_effects:
  - { type: white_noise, strength: 0.001 }
  - { type: quantize, bits: 14 }                       # needs eu_range
  - { type: deadband, absolute: 0.2 }
  - { type: stuck, probability: 2.0e-5, duration_s: [300, 1800] }
```

## 7. Bindings (declare last)

```yaml
fault_active: { kind: variable, data_type: Boolean, access: read, binding: { type: fault-active } }
health_state:  { kind: variable, data_type: String, access: read, enum_values: [healthy, early_wear, degraded, advanced_wear, critical, faulted], binding: { type: health-state } }
lifecycle_stage: { kind: variable, data_type: String, access: read, enum_values: [healthy, early_wear, degraded, advanced_wear, critical], binding: { type: lifecycle-stage } }
availability_state: { kind: variable, data_type: String, access: read, enum_values: [stopped, running, faulted], binding: { type: availability-state, member: speed_feedback, operator: ">", threshold: 50 } }
```

Others: `fault-count` (Int/UInt), `active-fault-code` (`fallback: none`), `threshold` (Boolean). Binding type must match `data_type`. Do NOT add `availability_state`, `part_count`, `cycle_time`, `cycle_count` to a line station model: the line layer injects production signals.

Methods: `set-members` (`writes: [{ member, value | argument }]`), `clear-faults` (`ResetFault`), `reset-lifecycle` (`Maintain`). Argument `input_arguments: { speed_rpm: { data_type: Double, unit: rpm } }`.

## 8. Templates

```yaml
kind: MiravoTemplate
version: "1"
name: Coupled Plant
description: "Compressed-air supply feeding a hydraulic press; low header pressure reduces clamping force."
namespace: { prefix: demo }          # or { enterprise: Acme, site: detroit } (ISA-95)
protocols:                           # optional; presence enables the adapter
  mqtt:   { port: 43183 }            # also: embedded, host, retain (default true), payload: envelope|plain (plain = bare value text)
  opcua:  { port: 43184 }            # also: host
  modbus: { port: 43185 }
areas:
  - name: shop
    lines:
      - name: air
        assets:
          - { model: air-compressor, id: comp-001, starting_hours: 1200, variation: 0.05, parameters: { rated_cfm: 400 } }
      - name: press
        assets:
          - model: hydraulic-press
            id: press-001
            inputs: { supply_air_pressure: { asset: comp-001, member: header_pressure } }
settings: { seed: 42, time_multiplier: 1, tick_interval_ms: 100 }
```

- **`protocols:` block.** Built-in templates declare MQTT, OPC UA and Modbus (1883/4840/1502); a template with the block starts those adapters by itself even without `--opcua`/`--modbus`. With anything else running, set every port (`-p`, `--opcua-port`, `--modbus-port`). `protocol_scope: [opcua]` on an area, line or assignment restricts protocols (nearest scope wins). Keys must validate: run `miravo validate`.
- **Timestamps.** `settings.timestamp_mode: wall-clock` stamps OPC UA and MQTT values with the same UTC time; use it at 1x for live freshness and latency checks (any other speed logs a warning, because rates and durations then look wrong). The default `simulation` follows the simulation clock; keep it for accelerated runs. `protocols.opcua.source_timestamp_mode` is an alias for the same shared mode; if both are set they must match.
- **Topics** resolve to `enterprise/site/area/line/asset/member` or `prefix/area/line/asset/member`. Assignments take `id` (needs `count: 1`), `count`, `variation`, `starting_hours`, `maintenance` (interval, stage or repair plan, overrides the model's `lifecycle.maintenance` for those assets; unknown `restores_to` or a model with no lifecycle is refused), `parameters`, `inputs`, `protocol_scope`. Without `id`, names are generated (`<templateId>-<model>-001`); with `id`, the running id is `<templateId>-<id>` and the topic keeps `<id>`.
- **Coupling machines (input ports).** Assets share no networks except line flow and ports: bind every physical coupling the plant has (a chiller feeding jackets, a boiler feeding a kettle, compressed air to machines) so the data shows the dependency; mark the port with `flow` (below) so it is listed as a physical connection.
  - **Declare and read:** a model declares `inputs: { name: { default, unit? } }` (port names must differ from member and parameter names: suffix `_in`) and reads it with `input: { port: name }` (`$port.name` in `expression`); `miravo models inspect <model> --json` shows `model.inputs`.
  - **Bind** per assignment as above: `inputs: { <port>: { asset: <assignment id>, member: <numeric member> } }`. The source is an explicit assignment `id` in the same template, possibly the asset itself (then `$prev.<member>` is simpler). Sources are numeric: validate rejects a Boolean ("input ports read numbers"), so publish a 0/1 Double next to it and bind that (`online_pu: { kind: variable, data_type: Double, access: read, eu_range: [0, 1], generator: { type: expression, expression: "running" } }`).
  - **Units:** match the port's unit to the source member's unit: `miravo models inspect <model> --json` gives `model.inputs.<port>.unit` and `model.members.<m>.unit`. `lint` warns when a binding joins different units; fix each by choosing the port in the right unit (pump flow demand: `flow_demand_m3h`, `flow_demand_lps`, `flow_demand_lpm`).
  - **Summing port:** bind a list of 2-64 bindings and the port reads their sum (a main meter over sub-meters). Elements are checked individually (`inputs.<port>[n]`); a missing, member-less or non-numeric source adds nothing; no readable element reads `default`. A list of one is an error: write a single binding. In `GET /api/assets/{id}`, `inputs[].sources` lists every configured source and `inputs[].binding` holds the first one.
    ```yaml
    - model: utility-meter
      id: main-meter-001
      inputs:
        load_kw:
          - { asset: hvac-001, member: power_draw }
          - { asset: chiller-001, member: power_draw }
    ```
  - **Timing:** a bound port reads the source's process value from the previous substep, so asset order is irrelevant and cycles are valid. Unbound ports and removed sources read `default`; `count > 1` shares one binding; `miravo spawn` leaves ports unbound. Validation errors name the path `areas[i].lines[j].assets[k].inputs.<port>`.
  - **Built-in ports:** `hydraulic-press.supply_air_pressure` and `industrial-robot.supply_air_pressure` <- `air-compressor.header_pressure`; `heat-substation.network_supply_temp` <- `hot-water-boiler.supply_temperature`; `cleanroom-zone.makeup_air_temp` <- `hvac-rtu.supply_air_temp`; `cold-room.refrigeration_available` <- a plant head's `coverage_pu`, `cold-room.ambient_temp` <- a dock or `hvac-rtu` zone temperature; `dry-room.makeup_dewpoint`, `occupancy_pu`, `door_activity_pu`, `cooling_available`; `industrial-chiller.duty_compressor_stage`; `cooling-tower.load_a..d_kw` <- `industrial-chiller.cooling_load_kw` / `power_draw` (with `demand_follow: 1`), `cooling-tower.weather_wet_bulb_temp` <- another tower's `wet_bulb_temp` (with `shared_weather: 1`). For metered storage set `metered: 1`. Bind pump `flow_rate` to `supply_a_m3h` or `draw_a_m3h` and tank `inventory_percent` to pump `destination_level_pct` or `source_level_pct`. Bind upstream `available_lps` to the consumer's `source_available_lps`. For a gravity transfer set `inlet_control: 1` on the receiving tank and feed its `transfer_lps` back to the upstream `draw_lps`. Using total `inflow_rate` would double-count other supplies. `standby_unit: 1` on a pump plus `duty_speed_rpm` / `duty_fault_count` bound to the duty pump makes a real standby (see `water-treatment`); `flow_follow: 1` with `flow_setpoint_m3h` and the `flow_demand_m3h` (m3/h), `flow_demand_lps` (L/s) or `flow_demand_lpm` (L/min) port, whichever matches the source's unit, makes a pump hold or follow a flow (see `district-heating`, `pharma-cleanroom`; `smart-factory` binds `flow_demand_lpm` to the chiller's `flow_demand_lpm` and returns pump `flow_rate` to chiller `flow_m3h`); `hot-water-boiler` `demand_follow: 1` + `stage` + `load_a..d_kw` make a lead/lag boiler group. Drive-driven machine: `variable-frequency-drive.load_current_a` <- motor `current_phase_a` / pump `motor_current`, and the motor's or pump's `drive_speed_rpm` <- the drive's `output_speed_rpm` with `drive_follow: 1` (still gated by its own `run_command`; it coasts down on a drive trip). Valve: `flow-control-valve.inlet_pressure_bar` <- pump `discharge_pressure`, `destination_pressure_bar` <- downstream pressure (optional), `position_command_pct` <- a controller output with `position_follow: 1`; unbound pressures read -1 and fall back to the nominal params. A diversion valve is the same model with `three_way: 1`: bind a downstream asset to `forward_flow_m3h` or `divert_flow_m3h`.
- **Line flow** (stations, buffers, shifts): [production-lines.md](production-lines.md).
- **Limits:** `settings.limits.max_members_per_model` / `max_asset_count` raise validation caps for large templates.
- **Simulated time:** `max_step_s` (default 1, > 0) and `max_substeps` (default 60) bound evaluation: a tick of `dt` uses `min(ceil(dt/max_step_s), max_substeps)` equal substeps. Only final values publish per tick. Fault durations and ramps are simulated seconds.
- **Names, headlines and pipes (what every view reads).** The console and any visual you build take labels, the values shown first and the plant's connections from these declarations. Pipes are declared, never guessed from names.
  - **Model:** `display: { headline }`: 1 to 3 numeric variable members a view shows first (discharge pressure, spindle load).
  - **Physical ports:** an input with `flow: in` (bound asset to this asset) or `flow: out` (this asset to the bound asset) is a pipe; `flow` is the physical direction, whatever way the data is read. `medium` is the port's default: `water`, `coolant`, `air`, `steam`, `heat`, `power`, `fuel` or `hydraulic`. An input with no `flow` is a signal (a demand, a command, a state) and is never drawn. Mark `flow` only when the two assets are physically joined; a port whose direction depends on what it is bound to stays a signal.
  - **Template:** an assignment takes `display: { name }`: the label the console and your visuals show instead of the id (`Process tank 1`; needs an explicit `id`). Name every asset; a binding takes `medium` to override the port's, and `pipe: false` to stay data only where a physical port reads an asset it is not joined to. A physical port needs a medium on the binding or the model input. Top-level `pipes: [{ from, to, medium }]` lists pipework the simulation does not bind (a coolant leg to a machine whose model reads nothing from the chiller); `from` and `to` are explicit assignment ids, so an assignment with `count > 1` cannot be named. One pipe per pair of assets, medium and direction; a loop is two.
  - **Check:** `miravo validate` and `miravo lint` name the fix for each mistake (unknown kind or medium, headline not numeric, `medium` without `flow`, unknown id in `pipes`).

```yaml
# model coolant-pump.asset.yaml
display: { headline: [flow_rate, discharge_pressure] }
inputs:
  suction_in: { default: 0, unit: m3/h, flow: in, medium: coolant }
# template
areas:
  - name: plant
    lines:
      - name: cooling
        assets:
          - { model: industrial-chiller, id: chiller-001, display: { name: Coolant chiller } }
          - { model: coolant-pump, id: pump-001, display: { name: Coolant pump }, inputs: { suction_in: { asset: chiller-001, member: flow_rate } } }
          - { model: cnc-spindle, id: cnc-001, display: { name: Machining centre 1 } }
pipes:
  - { from: pump-001, to: cnc-001, medium: coolant }
```

### Mode-dependent controls

On a writable variable, `read_only_when: { parameter: metered, equals: 1, fix: "Control the supplying equipment instead." }` blocks writes and methods targeting it when the declared numeric parameter matches. On metered `storage-tank` assets, leave `fill_command` and `outlet_valve_position` alone. On `belt-conveyor` with `station_mode: 1`, use `run_command` instead of `speed_setpoint`, `Start`, `Stop` or `SetSpeed`. A pump with `flow_follow: 1` follows demand, not `speed_command`.

### Plant flows (lots across machines)

For parallel machines, splits, merges, timed holds and lab release, add a top-level `flows:` list instead of a line `flow`. A flow lists `products` (`code`, numeric `id`, `lot_prefix`), a `schedule` (product rotation, optional `clean_min`) and `stages`. Each stage names explicit `count: 1` station ids and a `mode`: `batch` (`cycle_s`), `rate` (`rate_per_min`, one station) or `hold` (`dwell_s`, `capacity`, one station). For parallel rate machines, use sibling stages with the same `from`. Stages join by `from`; every non-source stage needs `buffer.capacity`. Full rules and members: [production-lines.md](production-lines.md#plant-flows-lots-pools-holds).

```yaml
flows:
  - name: tablets
    products: [{ code: std, id: 1, name: Standard, lot_prefix: TB }]
    schedule: [{ product: std, lots: 3 }]
    stages:
      - { id: press, mode: batch, stations: [press-001], unit: tray, cycle_s: 600, emit: 1 }
      - { id: age, mode: hold, stations: [room-001], from: [press], unit: tray, dwell_s: 14400, capacity: 8, buffer: { capacity: 8 } }
      - { id: pack, mode: batch, stations: [pack-001, pack-002], from: [age], unit: box, cycle_s: 30, take: 1, emit: 20, buffer: { capacity: 8 } }
```

Station models declare only their own members (and a writable Boolean `run_command` for gating); production, lot and mode-specific members are injected and a clash fails validation. Run `miravo validate`, then `start` and read `lot_id` along the stages to confirm one id follows the material.

### Plant patterns

These patterns need actual asset IDs, compatible units and model-specific tuning. Validate each completed bundle.

- **Plant serving zones** (a refrigeration rack or chilled water plant for `cold-room` and `dry-room` assets, a boiler group to buildings, a dry-room unit to cells). `cold-room` and `dry-room` are built in and already publish `cooling_load_kw` and read `refrigeration_available` / `cooling_available`: write only the plant head and bind them. For other zones, each publishes its demand (`cooling_load_kw`: an `expression` of its heat gains, door openings and setpoint error). The plant head (condenser, header, lead boiler) sums them through `load_a..d` ports and publishes `capacity_kw` from its units and `coverage_pu: "min(1, capacity_kw / max(total_load_kw, 0.001))"`. Each zone binds `coverage_pu` back and lags (`first-order-lag`, room tau 300-3600 s) toward `setpoint + (ambient - setpoint) * (1 - coverage)` plus its gains. The loop is a cycle, which is valid: each port reads the previous substep. Size capacity 1.2-1.3x the design load so coverage holds at 1 in normal running and drops below 1 when one unit trips (see Faults, "tripping a machine outside a line").
- **Heat or cooling source to a consumer**: the consumer binds the source's supply temperature (`hot-water-boiler.supply_temperature`, `industrial-chiller.supply_temp`) into a port and lags its own temperature (`tau` 60-600 s) toward `supply - approach_k`. Load the source with a design figure: bind `load_a_kw` to a member that is constant or follows the consumer's setpoint or throughput, never to a temperature the source itself drives. A load computed from the consumer's process temperature collapses when the source trips (temperature falls, load falls, firing drops below the running threshold) and the plant stays down after `inject --clear`.
- **Bursty events on a schedule** (batch dumps, shift peaks, doors on a model you write; `cold-room` has its dock doors built in, `door_openings_per_hour`): `activity_pct` is a `weighted-sum` (`min: 0`, `max: 100`) of a `timetable` busy profile (`interpolation: step`, `repeat: true`) and a `mean-reverting-noise` term (`mean: 0`, `tau: 20`, `sigma: 25`); `door_open_pu` is a `hysteresis-relay` on it (`on_threshold: 60`, `off_threshold: 40`, `output_on: 1`, `output_off: 0`), so doors open in bursts through the peak; a `threshold` binding on it gives the Boolean `door_open`. Bind `door_open_pu` into the zone's gains. Put the timetable inside the `weighted-sum`, not in its own member (lint wants noise on a repeating schedule). Timetable times are simulated seconds: at `--speed N` a peak at `t` comes `t / N` wall seconds after start, so place it a few wall minutes in.
- **One model, different time constants or schedules:** `tau`, slew rates and timetable points take plain numbers only, so give each variant its own model (several near-identical models are normal; generate them with a short script) (`miravo models add freezer-room-large --in <bundle> --from freezer-room`, then change `tau`); keep sizes that only scale a value in `parameters` (`gain: "$param.area_m2 / 100"`).

## Design checklist

- Schema: `schema_version: "2"`; current-step references only to earlier members, explicit prior-step references for feedback, no generator+binding on one member; `eu_range` on numeric generated members with clamps aligned; unsigned types never negative; generator output type matches `data_type` (a Boolean comes from a `threshold` binding or a `default`, never a generator).
- Physics: lags and slew limiters, correct correlations, tag-to-noise ratio > 0.5, gated zeros when off, formulas checked (`gain * rated_input + bias` gives the expected value).
- Lifecycle + faults: healthy → critical stages, a condition-monitoring tag, a wear fault with `precursor` and the corresponding effect on production, plus `Maintain` (`reset-lifecycle`). Add health bindings, runtime-hours tags and cascades only when requested.
- `validate` compiles referenced models and rejects unsupported conditions before startup. Then `lint`, run and check samples — constant values are valid evidence when the process is steady; do not require change.

## Lint codes and categories

Every diagnostic has `code` (stable) and `category` (`correctness` or `realism`). `correctness` blocks delivery and must be fixed (`--strict` also fails on any warning). `realism` is advice: retain a warning only with verified behavioral evidence (measured values that show the dynamics you meant), never distort a valid model to silence lint. Use ordinary `miravo lint --json` during authoring and keep the justified warning in the final answer; `--strict` is for CI gates.

| Code | Category | Severity | Fix |
|---|---|---|---|
| `VIBRATION_NOT_COUPLED` | `realism` | warning | `weighted-sum` with speed and current terms |
| `THERMAL_MISSING_INERTIA` / `THERMAL_TAU_RANGE` | `realism` | warning | lag with tau in range (`[60, 7200]`; `[10, 7200]` for air/exhaust/flue gas; derived members, port inputs, outdoor/ambient and `*_reference`/`*_target`/`*_baseline` are exempt). Hint explains assumptions: if the process truly has faster or slower dynamics than the range, retain with measured evidence — never distort verified dynamics to silence lint |
| `SCHEDULE_NO_VARIATION` | `realism` | warning | wrap timetable/step in `weighted-sum` + MRN (setpoint/demand/phase/presence names exempt) |
| `OBSERVATION_ON_READWRITE` | `correctness` | error | observation effects belong only on read-only sensors |
| `LIFECYCLE_STAGE_JUMP` | `realism` | warning | keep adjacent health-dependent means within 2x |
| `OBSERVATION_OUTLIER_LARGE` / `OBSERVATION_QUANTIZE_COARSE` / `OBSERVATION_DEADBAND_WIDE` / `OBSERVATION_MISSING_SCALE` | `realism` | warning | reduce outlier <= 0.5, quantize <= 1% of span, deadband <= 5% of span; add `scale` on wide `eu_range` |
| `FAULT_NO_OPERATING_GUARD` | `realism` | warning | add `<speed\|rpm\|running\|load\|current\|power\|firing\|stage\|demand\|*flow>_x > n AND ...` |
| `INPUT_UNIT_MISMATCH` | `correctness` | warning | bind a port declared in the source unit or convert |
| `BUNDLE_LAYOUT_NAMING` | `realism` | warning | rename folder to match entry file |
| `TEMPLATE_VALIDATION` / `MODEL_FILENAME_MISMATCH` / `MODEL_VALIDATION` / `UNKNOWN_KEY` / `INVALID_TYPE` / `BOUND_EXCEEDED` / `INVALID_ENUM` / `INVALID_LITERAL` / `INVALID_DISCRIMINATOR` / `INVALID_UNION` / `INVALID_STRING` / `INVALID_CUSTOM` / `SCHEMA_VALIDATION` | `correctness` | error | fix schema/reference/type/unit incompatibility, invalid write/observation contracts and structurally invalid bundle rules |
