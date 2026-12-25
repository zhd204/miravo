import type { CommandResult, EngineCommand } from "@miravo/shared";
import { MiravoError } from "@miravo/shared";
import type { AdapterManager } from "./adapter-manager.ts";
import type { AssetRuntime } from "./asset-runtime.ts";
import type { EventBus } from "./event-bus.ts";
import { invokeMethod } from "./method-invoker.ts";
import type { Scheduler } from "./scheduler.ts";
import type { StatePersistence } from "./state-persistence.ts";
import type { TemplateRegistry } from "./template-registry.ts";

export type EngineState = "idle" | "running" | "paused" | "stopped";

export interface CommandExecutorDeps {
  readonly runtime: AssetRuntime;
  readonly scheduler: Scheduler;
  readonly adapterManager: AdapterManager;
  readonly bus: EventBus;
  readonly templates: TemplateRegistry;
  readonly persistence: StatePersistence | null;
  readonly ensureModelRegistered?: ((modelName: string) => Promise<void> | void) | undefined;
  getEngineState(): EngineState;
  transitionState(to: EngineState): void;
}

function faultDurationSeconds(
  effects: Record<string, string | { readonly duration_s?: number | undefined }>,
): number | null {
  let longest: number | null = null;
  for (const effect of Object.values(effects)) {
    if (typeof effect === "string" || effect.duration_s === undefined) continue;
    longest = Math.max(longest ?? 0, effect.duration_s);
  }
  return longest;
}

/**
 * Execute a mutation command against the engine. Validates inputs and
 * delegates to the appropriate runtime/scheduler method. Never throws.
 */
export async function executeCommand(
  input: EngineCommand,
  deps: CommandExecutorDeps,
): Promise<CommandResult> {
  const {
    runtime,
    scheduler,
    adapterManager,
    bus,
    templates,
    persistence,
    ensureModelRegistered,
    getEngineState,
    transitionState,
  } = deps;

  const ok = (message: string, data?: unknown): CommandResult => ({
    success: true,
    command: input.type,
    message,
    data,
  });

  const fail = (message: string, error: string, data?: unknown): CommandResult => ({
    success: false,
    command: input.type,
    message,
    data,
    error,
  });

  let command = input;
  if ("assetId" in input) {
    const candidates = runtime.assetIdCandidates(input.assetId);
    if (candidates.length > 1)
      return fail(
        `Asset "${input.assetId}" is in more than one loaded template: ${candidates.join(", ")}.`,
        `Use the full id, for example "${candidates[0]}".`,
      );
    command = { ...input, assetId: candidates[0] ?? input.assetId };
  }

  switch (command.type) {
    case "spawn": {
      const selectedProtocols = [...new Set(command.protocolScope ?? [])];
      if (!runtime.getModel(command.model) && ensureModelRegistered) {
        try {
          await ensureModelRegistered(command.model);
        } catch {}
      }
      const model = runtime.getModel(command.model);
      if (!model) {
        return fail(
          `Model "${command.model}" not registered.`,
          `Register the model before spawning. Available models: ${[...runtime.getModels().keys()].join(", ") || "(none)"}`,
        );
      }
      const availableAdapters = adapterManager.getAvailableAdapters();
      const availableAdapterNames =
        availableAdapters.map((candidate) => candidate.name).join(", ") || "(none)";
      for (const protocol of selectedProtocols) {
        const adapter = availableAdapters.find((candidate) => candidate.name === protocol);
        if (!adapter) {
          return fail(
            `Failed to spawn "${command.model}".`,
            `Adapter "${protocol}" is not registered. Available adapters: ${availableAdapterNames}`,
          );
        }
        if (adapter.enabled || command.dryRun) continue;

        const enableResult = await adapterManager.enableAdapter(protocol);
        if (!enableResult.success) {
          return fail(
            `Failed to spawn "${command.model}".`,
            `Could not enable selected protocol "${protocol}": ${enableResult.message}${
              enableResult.error ? ` ${enableResult.error}` : ""
            }`,
          );
        }
      }
      try {
        if (command.dryRun) {
          const ids = runtime.previewSpawnIds(command.model, command.count, {
            assetName: command.assetName,
            assetPrefix: command.assetPrefix,
          });
          return ok(`Would spawn ${ids.length} asset(s) of "${command.model}".`, ids);
        }
        const spawned = runtime.spawn(command.model, command.count, {
          assetName: command.assetName,
          assetPrefix: command.assetPrefix,
          protocolScope: selectedProtocols.length > 0 ? selectedProtocols : undefined,
        });
        return ok(
          `Spawned ${spawned.length} asset(s) of "${command.model}"${
            selectedProtocols.length > 0 ? ` on ${selectedProtocols.join(", ")}` : ""
          }.`,
          spawned.map((n) => n.id),
        );
      } catch (err) {
        return fail(
          `Failed to spawn "${command.model}".`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    case "removeAsset": {
      if (!runtime.hasAsset(command.assetId)) {
        return fail(
          `Asset "${command.assetId}" not found.`,
          "Check the asset ID. Run 'miravo status' to list active assets.",
        );
      }
      const stationLine = runtime.lines.stationLine(command.assetId);
      if (stationLine) {
        const error = new MiravoError(
          `Asset '${command.assetId}' is a station on line '${stationLine}'.`,
          "Unload its template to remove the line.",
        );
        return fail(error.message, error.fix);
      }
      try {
        runtime.remove(command.assetId);
      } catch (error) {
        if (error instanceof MiravoError) return fail(error.message, error.fix);
        throw error;
      }
      scheduler.removeAsset(command.assetId);
      return ok(`Removed asset "${command.assetId}".`);
    }

    case "setParameter": {
      const result = runtime.setParameter(command.assetId, command.parameter, command.value);
      if (!result.success) return fail(result.message, result.fix, { reason: result.reason });
      scheduler.reconcileAsset(command.assetId);
      persistence?.save();
      return ok(`Set "${command.parameter}" to ${command.value} on asset "${command.assetId}".`);
    }

    case "setMember": {
      const result = runtime.writeMember(command.assetId, command.member, command.value);
      if (!result.success) return fail(result.message, result.fix, { reason: result.reason });
      scheduler.reconcileAsset(command.assetId);
      persistence?.save();
      return ok(
        `Set member "${command.member}" to ${JSON.stringify(command.value)} on asset "${command.assetId}".`,
      );
    }

    case "triggerFault": {
      const asset = runtime.getAsset(command.assetId);
      if (!asset) {
        return fail(
          `Asset "${command.assetId}" not found.`,
          "Check the asset ID. Run 'miravo status' to list active assets.",
        );
      }
      const model = runtime.getModel(asset.assetType);
      const fault = model?.faults?.find((f) => f.name === command.fault);
      if (!fault) {
        const available = model?.faults?.map((f) => f.name) ?? [];
        return fail(
          `Fault "${command.fault}" not defined in model "${asset.assetType}".`,
          `Available faults: ${available.length > 0 ? available.join(", ") : "(none)"}`,
        );
      }
      let outcome: ReturnType<typeof runtime.triggerFault>;
      try {
        outcome = runtime.triggerFault(command.assetId, command.fault, command.gradual);
      } catch (error) {
        return fail(
          error instanceof Error ? error.message : String(error),
          error instanceof MiravoError
            ? error.fix
            : "Check the fault definition in its .asset.yaml model.",
        );
      }
      scheduler.reconcileAsset(command.assetId);
      persistence?.save();
      let message = `Triggered fault "${command.fault}" on asset "${command.assetId}".`;
      if (outcome === "unchanged") {
        const state = command.gradual ? "already active or recovering" : "already active";
        message = `Fault "${command.fault}" on asset "${command.assetId}" is ${state}; unchanged.`;
      } else if (command.gradual) {
        if (outcome === "precursor_running") {
          message = `Precursor for fault "${command.fault}" on asset "${command.assetId}" is already running; unchanged.`;
        } else {
          const seconds = fault.precursor?.duration_s ?? 0;
          const speed = scheduler.getTimeMultiplier();
          const wallTime =
            speed === 1 ? "" : ` (~${Number((seconds / speed).toFixed(1))} s at ${speed}x)`;
          message = `Started precursor for fault "${command.fault}" on asset "${command.assetId}": activates in ${seconds} s simulated${wallTime}.`;
        }
      }
      return ok(message, {
        fault: command.fault,
        durationSeconds: faultDurationSeconds(fault.effects),
        timeMultiplier: scheduler.getTimeMultiplier(),
        ...(command.gradual ? { precursorDurationSeconds: fault.precursor?.duration_s } : {}),
      });
    }

    case "clearFault": {
      const asset = runtime.getAsset(command.assetId);
      if (!asset) {
        return fail(
          `Asset "${command.assetId}" not found.`,
          "Check the asset ID. Run 'miravo status' to list active assets.",
        );
      }
      if (!runtime.clearFault(command.assetId, command.fault)) {
        return fail(
          `Fault "${command.fault}" is not active on asset "${command.assetId}" (it may have already ended).`,
          `Active faults: ${asset.activeFaults.size > 0 ? [...asset.activeFaults].join(", ") : "(none)"}`,
          { reason: "not_active" },
        );
      }
      scheduler.reconcileAsset(command.assetId);
      persistence?.save();
      return ok(`Cleared fault "${command.fault}" on asset "${command.assetId}".`);
    }

    case "pause": {
      if (getEngineState() !== "running") {
        return fail(
          `Cannot pause: engine is "${getEngineState()}".`,
          'Engine must be in "running" state to pause.',
        );
      }
      scheduler.pause();
      transitionState("paused");
      return ok("Engine paused.");
    }

    case "resume": {
      if (getEngineState() !== "paused") {
        return fail(
          `Cannot resume: engine is "${getEngineState()}".`,
          'Engine must be in "paused" state to resume.',
        );
      }
      scheduler.resume();
      transitionState("running");
      return ok("Engine resumed.");
    }

    case "setSpeed": {
      const previous = scheduler.getTimeMultiplier();
      try {
        scheduler.setTimeMultiplier(command.multiplier);
      } catch (err) {
        return fail(
          `Invalid speed multiplier: ${command.multiplier}.`,
          err instanceof Error ? err.message : String(err),
        );
      }
      if (command.multiplier !== previous) adapterManager.warnDistortedTimestamps();
      return ok(`Time multiplier set to ${command.multiplier}x.`);
    }

    case "unquarantine": {
      if (!runtime.hasAsset(command.assetId)) {
        return fail(
          `Asset "${command.assetId}" not found.`,
          "Check the asset ID. Run 'miravo status' to list active assets.",
        );
      }
      if (!scheduler.isQuarantined(command.assetId)) {
        return fail(
          `Asset "${command.assetId}" is not quarantined.`,
          "Only quarantined assets can be unquarantined.",
        );
      }
      scheduler.unquarantineAsset(command.assetId);
      return ok(`Unquarantined asset "${command.assetId}".`);
    }

    case "invokeMethod": {
      const result = invokeMethod(command.assetId, command.method, command.arguments, runtime);
      if (!result.success) {
        return fail(result.message, result.error ?? "Method invocation failed.", {
          outputs: result.outputs,
        });
      }
      scheduler.reconcileAsset(command.assetId);
      persistence?.save();
      return ok(result.message, { outputs: result.outputs });
    }

    case "loadTemplate": {
      if (!templates.hasLoader) {
        return fail(
          "Template loading not available.",
          "The engine was not configured with a template loader. This command requires the CLI runtime.",
        );
      }
      try {
        const loaded = templates.load(command.templatePath);
        return ok(
          `Loaded template "${loaded.templateName}" (${loaded.templateId}) with ${loaded.assetIds.length} assets.`,
          { templateId: loaded.templateId, assetIds: loaded.assetIds },
        );
      } catch (err) {
        return fail(
          `Failed to load template "${command.templatePath}".`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    case "unloadTemplate": {
      const unloaded = templates.unload(command.templateId);
      if (!unloaded) {
        return fail(
          `Template '${command.templateId}' is not loaded.`,
          `Loaded templates: ${[...templates.loaded.keys()].join(", ") || "(none)"}`,
        );
      }
      return ok(`Unloaded template "${unloaded.templateName}" (${unloaded.templateId}).`);
    }

    case "resetFactory": {
      const assetCount = runtime.getAssetCount();
      const templateCount = templates.size;
      templates.clear();
      bus.emit("engine:reset", { assetCount, templateCount });
      bus.emit("runtime:changed", {});
      try {
        await persistence?.flushIfEnabled();
      } catch (err) {
        return fail(
          `Factory reset in memory, but the empty state could not be saved to ${persistence?.getStateFilePath()}: ${err instanceof Error ? err.message : String(err)}. The old snapshot returns on the next start.`,
          `Fix: check that ${persistence?.getStateFilePath()} and its directory are writable and the disk has space, then reset again.`,
        );
      }
      return ok("Factory reset. Running assets and loaded templates cleared.");
    }

    case "enableAdapter":
      return adapterManager.enableAdapter(command.adapter, command.config, command.reconfigure);

    case "disableAdapter":
      return adapterManager.disableAdapter(command.adapter);

    default: {
      const _exhaustive: never = command;
      return fail("Unknown command type.", `Received: ${JSON.stringify(_exhaustive)}`);
    }
  }
}
