import type { MemberChanged, MemberValue } from "@miravo/shared";
import { MiravoError } from "@miravo/shared";
import { evaluateAsset } from "./asset-evaluator.ts";
import type { AssetGraph } from "./asset-graph.ts";
import type { EventBus, MiravoEvents } from "./event-bus.ts";
import { NO_PORTS, resolveInputPorts, snapshotInputPorts } from "./input-ports.ts";
import type { CompiledModel } from "./model-compiler.ts";
import type {
  AssetEvaluationOptions,
  AssetEvaluationResult,
  SchedulerFaultEngine,
  SchedulerLifecycle,
  SchedulerOptions,
  SchedulerRuntime,
} from "./scheduler-helpers.ts";
import {
  collectFinalDelta,
  collectGeneratorTree,
  collectWrittenSincePublish,
  stampMembers,
  validateSchedulerOptions,
} from "./scheduler-helpers.ts";

export type { SchedulerFaultEngine, SchedulerLifecycle, SchedulerOptions, SchedulerRuntime };

const DEFAULT_OVERRUN_THRESHOLD_MULTIPLIER = 1.5;

/**
 * Drives the simulation loop at the configured tick interval.
 *
 * Newly created/restored assets also receive a one-time bootstrap evaluation
 * at the current simulation time before the first real tick. That bootstrap:
 * - evaluates generators/bindings and writes live `node.members`
 * - skips observation effects, so a healthy asset does not appear with sensor
 *   dropout / outlier quality before time has advanced
 * - does NOT advance lifecycle
 * - does NOT evaluate faults
 * - does NOT seed `previousMembers` / `previousProcessValues`
 *
 * This keeps public state (`running`, `availability_state`, gated members, etc.)
 * consistent immediately after spawn/restore while preserving first-tick delta
 * emission and the fault engine's "skip first real tick" guard.
 *
 * Each real tick executes in this exact order:
 *
 * 1. Advance clock (simulationTime += tickInterval × timeMultiplier / 1000)
 * 2. Snapshot every asset's input ports (previous substep), then for each asset:
 *    a. Advance lifecycle (stage transitions with 60-second ramp)
 *    b. Evaluate fault triggers (against previousProcessValues from prior tick;
 *       falls back to asset.members when a member is absent from the process
 *       map, e.g. passive members never written by generators)
 *    c. Seed inTickMemberValues with passive members — properties, command
 *       targets, and writable overrides that have no generator or binding.
 *       These values are visible to generators/bindings evaluated later.
 *    d. For each generator-backed or binding-backed member (declaration order):
 *       - Generate raw value (generator.generate or binding evaluation)
 *       - Apply lifecycle effects per-member (multiplier + offset with ramp)
 *       - Apply fault effects per-member (spike → mult → offset with ramp)
 *       - Store process value in inTickMemberValues (visible to later members)
 *       - Apply observation effects (noise, drift, outlier, gap, burst,
 *         quantize, deadband, stuck)
 *       - Fold quality (worst-of observation qualities and the
 *         active faults' `quality` effects; faults without `quality` do not degrade)
 *       - Clamp to eu_range (prevent physically impossible observed values)
 *       - Write observed value to UNS, track delta
 *    NOTE: lifecycle/fault effects run per-member inside the generator loop,
 *    not as separate global passes. Each member completes the full pipeline
 *    (generate → lifecycle → fault → process store → observe → clamp → write)
 *    before the next member begins.
 * 3. Store previousMembers (observed) and previousProcessValues (process truth)
 * 4. Read the UTC clock once and stamp every value that is new since the last tick
 * 5. Create graph snapshot and emit "tick:complete"
 *
 * A member's `timestamp` is simulationTime (deterministic). Its `observedAtMs`, present only on
 * published snapshots and deltas, is the UTC capture time.
 */
const CIRCUIT_BREAKER_THRESHOLD = 5;
const PAUSE_TARGET_EPSILON_S = 1e-9;

class Scheduler {
  #tickCount = 0;
  #simulationTime = 0;
  /** UTC epoch ms at simulation time 0. Set once, then never moved. */
  #simulationEpochMs: number | undefined;
  #timer: ReturnType<typeof setInterval> | null = null;
  #paused = false;
  #pauseAtSimulationSeconds: number | null = null;
  #pauseTargetReached = false;
  #onPauseTargetReached: (() => void) | null = null;
  #timeMultiplier: number;
  readonly #assetErrors = new Map<string, number>();
  #published: ReadonlyMap<string, ReadonlyMap<string, MemberValue>> | null = null;
  readonly #numericParamsCache = new WeakMap<
    Readonly<Record<string, number | string | boolean>>,
    Record<string, number>
  >();

  readonly #overrunThreshold: number;
  readonly #nowEpochMs: () => number;
  #bootstrapAssetCreatedHandler: ((evt: MiravoEvents["asset:created"]) => void) | null = null;
  #assetCreatedHandler: ((evt: MiravoEvents["asset:created"]) => void) | null = null;

  constructor(
    private readonly options: SchedulerOptions,
    private readonly runtime: SchedulerRuntime,
    private readonly graph: AssetGraph,
    private readonly lifecycleEngine: SchedulerLifecycle,
    private readonly faultEngine: SchedulerFaultEngine,
    private readonly bus: EventBus,
  ) {
    validateSchedulerOptions(options);
    this.#timeMultiplier = options.timeMultiplier;
    this.#nowEpochMs = options.nowEpochMs ?? Date.now;
    this.#overrunThreshold =
      options.tickIntervalMs *
      (options.overrunThresholdMultiplier ?? DEFAULT_OVERRUN_THRESHOLD_MULTIPLIER);
    this.#ensureBootstrapHandler();
    this.#bootstrapExistingAssets();
  }

  /** Start the tick loop at the configured interval. No-op if already running. */
  start(): void {
    if (this.#timer) return;
    this.#simulationEpochMs ??= this.#nowEpochMs();
    this.#ensureBootstrapHandler();
    this.#validatePeriodicFrequencies();
    const handler = (evt: MiravoEvents["asset:created"]): void => {
      const model = this.runtime.getModel(evt.assetType);
      if (model) this.#validateModelFrequencies(evt.id, model);
    };
    this.#assetCreatedHandler = handler;
    this.bus.on("asset:created", handler);
    this.#timer = setInterval(() => {
      if (this.#paused) return;
      const wallStart = performance.now();
      try {
        this.tick();
      } catch (err) {
        this.bus.emit("engine:error", {
          error: err instanceof Error ? err : new Error(String(err)),
          context: `timer tick=${this.#tickCount + 1}`,
        });
      }
      const wallElapsed = performance.now() - wallStart;
      if (wallElapsed > this.#overrunThreshold) {
        this.bus.emit("engine:warn", {
          message: `Tick ${this.#tickCount} took ${wallElapsed.toFixed(1)}ms, exceeding the ${this.#overrunThreshold.toFixed(1)}ms overrun threshold (tickIntervalMs=${this.options.tickIntervalMs}ms). One-off overruns (GC pause, busy host) are harmless; if they repeat, reduce assets, increase --tick, or lower --speed.`,
          context: "tick-overrun",
        });
      }
    }, this.options.tickIntervalMs);
  }

  /** Stop the tick loop. Clears pause state and per-asset tracking. No-op if not running. */
  stop(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    if (this.#bootstrapAssetCreatedHandler) {
      this.bus.off("asset:created", this.#bootstrapAssetCreatedHandler);
      this.#bootstrapAssetCreatedHandler = null;
    }
    if (this.#assetCreatedHandler) {
      this.bus.off("asset:created", this.#assetCreatedHandler);
      this.#assetCreatedHandler = null;
    }
    this.#paused = false;
    this.#assetErrors.clear();
    for (const node of this.runtime.getAssets().values()) {
      if (node.quarantine) node.quarantine = "recovering";
    }
  }

  /**
   * Execute a single simulation tick. Can be called manually for testing
   * or by the internal timer. See class-level docs for execution order.
   */
  tick(): void {
    this.#simulationEpochMs ??= this.#nowEpochMs();
    this.#tickCount++;
    let elapsedSeconds = (this.options.tickIntervalMs * this.#timeMultiplier) / 1000;
    const pauseAt = this.#pauseTargetReached ? null : this.#pauseAtSimulationSeconds;
    const remaining = pauseAt === null ? Infinity : pauseAt - this.#simulationTime;
    const landingTime =
      pauseAt !== null && elapsedSeconds >= remaining - PAUSE_TARGET_EPSILON_S ? pauseAt : null;
    if (landingTime !== null) elapsedSeconds = Math.max(remaining, 0);
    const substeps = this.#substepCount(elapsedSeconds);
    const stepSeconds = elapsedSeconds / substeps;
    const baseline = this.#published ?? new Map();
    const written = this.#published
      ? collectWrittenSincePublish(this.runtime.getAssets(), this.#published)
      : undefined;
    const delta: MemberChanged[] = [];
    const results = substeps > 1 ? new Map<string, AssetEvaluationResult>() : undefined;
    const startTime = this.#simulationTime;
    for (let step = 1; step <= substeps; step++) {
      this.#simulationTime =
        landingTime !== null && step === substeps ? landingTime : startTime + step * stepSeconds;
      delta.length = 0;
      this.#evaluateStep(stepSeconds, delta, results);
    }
    if (results) {
      for (const [assetId, result] of results) this.#recordEvaluationResult(assetId, result);
    }
    delta.length = 0;
    const published = stampMembers(
      this.runtime.getAssets(),
      this.#published,
      written,
      this.#nowEpochMs(),
    );
    this.#published = published;
    const graphSnapshot = this.graph.snapshot(published);
    collectFinalDelta(graphSnapshot.assets, baseline, delta, written);
    this.bus.emit("tick:complete", {
      tick: this.#tickCount,
      simulationTime: this.#simulationTime,
      simulationEpochMs: this.#simulationEpochMs,
      graph: graphSnapshot,
      delta: { memberChanged: delta },
    });
    if (landingTime !== null) {
      this.#pauseTargetReached = true;
      this.#onPauseTargetReached?.();
    }
  }

  #substepCount(elapsedSeconds: number): number {
    const maxStepS = this.options.maxStepS ?? 1;
    if (elapsedSeconds <= maxStepS) return 1;
    return Math.min(Math.ceil(elapsedSeconds / maxStepS), this.options.maxSubsteps ?? 60);
  }

  #evaluateStep(
    elapsedSeconds: number,
    delta: MemberChanged[],
    results?: Map<string, AssetEvaluationResult>,
  ): void {
    const elapsedHours = elapsedSeconds / 3600;
    const assets = this.runtime.getAssets();
    const ports = snapshotInputPorts(this.runtime);
    for (const [assetId, node] of assets) {
      if (!this.runtime.hasAsset(assetId)) continue;
      if (node.quarantine === "quarantined") continue;
      const opts: AssetEvaluationOptions = {
        tick: this.#tickCount,
        simulationTime: this.#simulationTime,
        elapsedSeconds,
        elapsedHours,
        advanceLifecycle: true,
        evaluateFaults: true,
        applyObservationEffects: true,
        persistPreviousValues: true,
        inputPorts: ports.get(assetId) ?? NO_PORTS,
        delta,
      };
      const result = evaluateAsset(
        assetId,
        node,
        opts,
        this.runtime,
        this.lifecycleEngine,
        this.faultEngine,
        this.bus,
        this.#numericParamsCache,
      );

      if (node.quarantine === "recovering" && result === "ok") node.quarantine = undefined;
      if (results) {
        if (results.get(assetId) !== "errored") results.set(assetId, result);
      } else {
        this.#recordEvaluationResult(assetId, result);
      }
    }
    this.runtime.lines?.step(elapsedSeconds, this.#simulationTime, delta);
  }

  #recordEvaluationResult(assetId: string, result: AssetEvaluationResult): void {
    if (result === "errored") {
      this.#recordAssetError(assetId);
    } else if (result === "ok") {
      this.#assetErrors.delete(assetId);
    }
  }

  /**
   * Pause the tick loop. The interval timer keeps firing but ticks are skipped.
   * Simulation time does not advance while paused. No-op if already paused.
   */
  pause(): void {
    this.#paused = true;
  }

  /**
   * Resume a paused tick loop. The next interval fire will execute a tick.
   * No-op if not paused.
   */
  resume(): void {
    this.#paused = false;
    if (this.#pauseTargetReached) this.clearPauseTarget();
  }

  /**
   * Pause the engine when simulated time reaches exactly `seconds`. The final
   * tick is shortened so the clock does not overshoot.
   *
   * @throws MiravoError if `seconds` is not finite and greater than the current simulation time.
   */
  setPauseTarget(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds <= this.#simulationTime) {
      throw new MiravoError(
        `Invalid pause target: ${seconds}s (simulation time is ${this.#simulationTime}s).`,
        "Use a finite number of seconds greater than the current simulation time.",
      );
    }
    const changed = this.#pauseAtSimulationSeconds !== seconds;
    this.#pauseAtSimulationSeconds = seconds;
    this.#pauseTargetReached = false;
    if (changed) this.bus.emit("runtime:changed", {});
  }

  /** Remove the pause target, whether pending or already reached. */
  clearPauseTarget(): void {
    const changed = this.#pauseAtSimulationSeconds !== null;
    this.#pauseAtSimulationSeconds = null;
    this.#pauseTargetReached = false;
    if (changed) this.bus.emit("runtime:changed", {});
  }

  /** Simulated seconds at which the engine pauses itself, or null when unset. */
  getPauseTarget(): number | null {
    return this.#pauseAtSimulationSeconds;
  }

  /** True once the pause target has been reached and not yet cleared. */
  hasReachedPauseTarget(): boolean {
    return this.#pauseTargetReached;
  }

  /** Register the callback invoked after the tick that reaches the pause target. */
  onPauseTargetReached(handler: () => void): void {
    this.#onPauseTargetReached = handler;
  }

  /** Returns true if the scheduler is currently paused. */
  isPaused(): boolean {
    return this.#paused;
  }

  /**
   * Change the time multiplier at runtime. Affects how much simulation time
   * elapses per tick. Takes effect on the next tick.
   *
   * @param multiplier - Must be a finite number in (0, 1000].
   * @throws MiravoError if multiplier is not positive, finite, or exceeds 1000.
   */
  setTimeMultiplier(multiplier: number): void {
    if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier > 1000) {
      throw new MiravoError(
        `Invalid timeMultiplier: ${multiplier}.`,
        "Set timeMultiplier to a finite number between 0 (exclusive) and 1000 (inclusive).",
      );
    }
    const previous = this.#timeMultiplier;
    this.#timeMultiplier = multiplier;
    try {
      this.#validatePeriodicFrequencies();
    } catch (error) {
      this.#timeMultiplier = previous;
      throw error;
    }
    if (previous !== multiplier) this.bus.emit("runtime:changed", {});
  }

  /** Returns the current time multiplier (may differ from the initial config value). */
  getTimeMultiplier(): number {
    return this.#timeMultiplier;
  }

  /**
   * Validate Nyquist constraints for all generators on a single model asset.
   * Called both at startup (for all boot-time assets) and via the
   * asset:created listener for assets spawned while the scheduler is running.
   * Hard-fails on period < 2 × simulated step; warns below 5 × simulated step.
   */
  #validateModelFrequencies(assetId: string, model: CompiledModel): void {
    const elapsedSeconds = (this.options.tickIntervalMs * this.#timeMultiplier) / 1000;
    const tickSeconds = elapsedSeconds / this.#substepCount(elapsedSeconds);
    const nyquistPeriod = 2 * tickSeconds;
    const warnPeriod = 5 * tickSeconds;
    const nyquistFreq = 0.5 / tickSeconds;
    const warnFreq = 0.2 / tickSeconds;

    for (const member of model.members) {
      const gen = member.generator;
      if (!gen) continue;

      for (const g of collectGeneratorTree(gen)) {
        if ((g.type === "sine" || g.type === "waveform") && typeof g.period === "number") {
          if (g.period < nyquistPeriod) {
            throw new MiravoError(
              `Generator "${member.name}" on model "${model.name}" has period ${g.period}s, below Nyquist limit ${nyquistPeriod}s at ${tickSeconds}s simulated step.`,
              `Increase period to at least ${nyquistPeriod}s, or reduce maxStepS / increase maxSubsteps. Minimum representable period is ${nyquistPeriod}s.`,
            );
          }
          if (g.period < warnPeriod) {
            this.bus.emit("engine:warn", {
              message: `Generator "${member.name}" on "${model.name}" has period ${g.period}s (< ${warnPeriod}s). Fewer than 5 samples/cycle — waveform may appear aliased.`,
              context: `frequency-validation asset="${assetId}"`,
            });
          }
        }

        if (g.type === "chirp") {
          const peakFreq = Math.max(g.start_freq_hz, g.end_freq_hz);
          if (peakFreq >= nyquistFreq) {
            throw new MiravoError(
              `Chirp generator "${member.name}" on model "${model.name}" has peak frequency ${peakFreq}Hz (start=${g.start_freq_hz}, end=${g.end_freq_hz}), at or above Nyquist limit ${nyquistFreq}Hz at ${tickSeconds}s simulated step.`,
              `Reduce both start_freq_hz and end_freq_hz below ${nyquistFreq}Hz, or reduce maxStepS / increase maxSubsteps.`,
            );
          }
          if (peakFreq > warnFreq) {
            this.bus.emit("engine:warn", {
              message: `Chirp generator "${member.name}" on "${model.name}" has peak frequency ${peakFreq}Hz (> ${warnFreq}Hz). Fewer than 5 samples/cycle at peak frequency.`,
              context: `frequency-validation asset="${assetId}"`,
            });
          }
        }
      }
    }
  }

  #validatePeriodicFrequencies(): void {
    for (const [assetId, node] of this.runtime.getAssets()) {
      const model = this.runtime.getModel(node.assetType);
      if (!model) continue;
      this.#validateModelFrequencies(assetId, model);
    }
  }

  #ensureBootstrapHandler(): void {
    if (this.#bootstrapAssetCreatedHandler) return;

    const handler = (evt: MiravoEvents["asset:created"]): void => {
      this.#bootstrapAsset(evt.id);
    };

    this.#bootstrapAssetCreatedHandler = handler;
    this.bus.on("asset:created", handler);
  }

  #bootstrapExistingAssets(): void {
    for (const [assetId] of this.runtime.getAssets()) {
      this.#bootstrapAsset(assetId);
    }
  }

  #bootstrapAsset(assetId: string): void {
    const node = this.runtime.getAssets().get(assetId);
    if (!node || !this.runtime.hasAsset(assetId)) return;

    const opts: AssetEvaluationOptions = {
      tick: this.#tickCount,
      simulationTime: this.#simulationTime,
      elapsedSeconds: 0,
      elapsedHours: 0,
      advanceLifecycle: false,
      evaluateFaults: false,
      applyObservationEffects: false,
      persistPreviousValues: false,
      inputPorts: resolveInputPorts(node, this.runtime),
      delta: [],
    };
    const result = evaluateAsset(
      assetId,
      node,
      opts,
      this.runtime,
      this.lifecycleEngine,
      this.faultEngine,
      this.bus,
      this.#numericParamsCache,
    );

    if (result === "errored") {
      this.bus.emit("engine:warn", {
        message: `Bootstrap evaluation for asset "${assetId}" was incomplete; live state will reconcile on the next tick.`,
        context: `asset-bootstrap asset="${assetId}"`,
      });
    }
  }

  #recordAssetError(assetId: string): void {
    const streak = (this.#assetErrors.get(assetId) ?? 0) + 1;
    this.#assetErrors.set(assetId, streak);
    if (streak >= CIRCUIT_BREAKER_THRESHOLD) {
      this.#assetErrors.delete(assetId);
      const node = this.runtime.getAssets().get(assetId);
      if (!node) return;
      node.quarantine = "quarantined";
      this.bus.emit("engine:error", {
        error: new MiravoError(
          `Asset "${assetId}" quarantined after ${CIRCUIT_BREAKER_THRESHOLD} consecutive tick errors.`,
          `Remove it with 'miravo remove ${assetId}', or send an "unquarantine" command to the admin API to resume ticking.`,
        ),
        context: `circuit-breaker asset="${assetId}"`,
      });
      this.bus.emit("runtime:changed", { assetId });
    }
  }

  /**
   * Resume ticking a quarantined asset. Call this after fixing the root
   * cause of the consecutive errors that triggered the circuit breaker.
   * No-op if the asset is not quarantined.
   */
  unquarantineAsset(assetId: string): void {
    this.#assetErrors.delete(assetId);
    const node = this.runtime.getAssets().get(assetId);
    if (node?.quarantine !== "quarantined") return;
    node.quarantine = "recovering";
    this.bus.emit("runtime:changed", { assetId });
  }

  removeAsset(assetId: string): void {
    this.#assetErrors.delete(assetId);
  }

  /**
   * Re-evaluate one asset immediately without advancing time.
   * Used after runtime writes so derived members (gate/binding outputs, availability, etc.)
   * reflect the accepted command before the next real tick.
   */
  reconcileAsset(assetId: string): void {
    this.#bootstrapAsset(assetId);
  }

  /** Returns true if the asset is currently quarantined. */
  isQuarantined(assetId: string): boolean {
    return this.runtime.getAssets().get(assetId)?.quarantine === "quarantined";
  }

  getTickCount(): number {
    return this.#tickCount;
  }

  getSimulationTime(): number {
    return this.#simulationTime;
  }

  isRunning(): boolean {
    return this.#timer !== null;
  }
}

export { Scheduler };
