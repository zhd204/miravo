import type {
  AssetDisplay,
  AssetGraphSnapshot,
  AssetNodeSnapshot,
  InputBindings,
  MemberDefinition,
  MemberScalar,
  MemberValue,
  MethodDefinition,
  ResolvedInputBinding,
} from "@miravo/shared";
import { MiravoError } from "@miravo/shared";

export type { MemberValue };

interface AssetNode {
  readonly id: string;
  readonly assetType: string;
  readonly modelNamespace: string | undefined;
  readonly displayName: string;
  /** Decomposed path segments (e.g., ["enterprise", "site", "area", "line", "assetId"]). */
  readonly browsePath: readonly string[];
  /** Protocols this asset should be exposed through. Undefined means all enabled adapters. */
  readonly protocolScope?: AssetNodeSnapshot["protocolScope"];
  readonly memberDefs: ReadonlyMap<string, MemberDefinition>;
  readonly methodDefs: ReadonlyMap<string, MethodDefinition>;
  /** Template that spawned this asset. Undefined for standalone spawns. */
  readonly templateId?: string | undefined;
  /** False when the owning template disabled random faults (`settings.random_faults: false`). */
  readonly randomFaults?: boolean | undefined;
  /** Input-port bindings (port name to source asset member). Undefined when the asset has none. */
  readonly inputBindings?: Readonly<Record<string, readonly ResolvedInputBinding[]>> | undefined;
  /** Resolved drawing kind and headline members. */
  readonly display: AssetDisplay;
  readonly templateBindings?: Readonly<Record<string, InputBindings>> | undefined;
  /** A resumed asset cannot supply other assets until it has evaluated again. */
  quarantine?: "quarantined" | "recovering" | undefined;
  members: Map<string, MemberValue>;
  parameters: Readonly<Record<string, number | string | boolean>>;
  operatingHours: number;
  lifecycleStage: string;
  activeFaults: Set<string>;
  /** Previous tick's observed member values (for delta detection and GeneratorContext.currentValue). */
  previousMembers: Map<string, MemberScalar>;
  /** Previous tick's process values before observation effects (for fault trigger evaluation). */
  previousProcessValues: Map<string, MemberScalar>;
}

const EMPTY_FAULTS: ReadonlySet<string> = Object.freeze(new Set<string>());

class AssetGraph {
  readonly #nodes = new Map<string, AssetNode>();

  get size(): number {
    return this.#nodes.size;
  }

  addNode(node: AssetNode): void {
    if (this.#nodes.has(node.id)) {
      throw new MiravoError(
        `AssetGraph: node "${node.id}" already exists.`,
        `Remove the existing asset first with removeNode("${node.id}"), or use a unique asset ID.`,
      );
    }
    this.#nodes.set(node.id, node);
  }

  getNode(id: string): AssetNode | undefined {
    return this.#nodes.get(id);
  }

  hasNode(id: string): boolean {
    return this.#nodes.has(id);
  }

  removeNode(id: string): boolean {
    return this.#nodes.delete(id);
  }

  getNodes(): ReadonlyMap<string, AssetNode> {
    return this.#nodes;
  }

  /**
   * Create an immutable snapshot of the current graph state.
   * Shallow-copy pattern for immutable-by-contract snapshots.
   *
   * Each node's `members` map is shallow-copied so post-snapshot mutations
   * to the live graph don't leak into the snapshot. `previousMembers` is
   * internal scheduler state and NOT included in snapshots.
   *
   * Parameters are shared by reference because TwinRuntime uses copy-on-write
   * semantics — `setParameter` replaces the entire object, never mutates in place.
   *
   * @param published Stamped member values per asset, used in place of the live ones.
   */
  snapshot(published?: ReadonlyMap<string, ReadonlyMap<string, MemberValue>>): AssetGraphSnapshot {
    const assets = new Map<string, AssetNodeSnapshot>();

    for (const [id, node] of this.#nodes) {
      const membersCopy = published?.get(id) ?? new Map(node.members);
      const faultsCopy = node.activeFaults.size === 0 ? EMPTY_FAULTS : new Set(node.activeFaults);
      const snap: AssetNodeSnapshot = {
        id: node.id,
        assetType: node.assetType,
        modelNamespace: node.modelNamespace,
        displayName: node.displayName,
        browsePath: node.browsePath,
        protocolScope: node.protocolScope,
        memberDefs: node.memberDefs,
        methodDefs: node.methodDefs,
        templateId: node.templateId,
        inputBindings: node.inputBindings,
        display: node.display,
        members: membersCopy,
        parameters: node.parameters,
        operatingHours: node.operatingHours,
        lifecycleStage: node.lifecycleStage,
        activeFaults: faultsCopy,
      };

      assets.set(id, snap);
    }

    return { assets };
  }
}

export type { AssetNode };
export { AssetGraph };
