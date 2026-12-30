import type { Authority } from './client.mjs';

export type EntityCollection<Id extends string, State> = Readonly<{
  entities: readonly Readonly<{ id: Id; state: State }>[];
}>;

export interface EntityBinding<Entity extends object, Public, Private> {
  /** Build a replacement projection from the current visible entities. The viewer must come from this Room. */
  project<Id extends string>(entities: ReadonlyMap<Id, Entity>, authority: Authority | null): Readonly<{
    public: EntityCollection<Id, Public>;
    private: EntityCollection<Id, Private> | null;
  }>;
  /** Look up a currently controlled object. Recheck at point of use; the game still decides whether the action is legal. */
  controlled(entities: ReadonlyMap<string, Entity>, id: string, authority: Authority | null): Entity | undefined;
}

/** Bind projections to game-owned objects. This does not grant seats, change objects or persist game state. */
export function createEntityBinding<Entity extends object, Public, Private = never>(options: Readonly<{
  /** The game's current per-object grant, independent of Room seat claims. */
  controllerOf: (entity: Entity) => Authority | null;
  /** Only fields safe for every recipient of the supplied entity set. Return schema-valid JSON. */
  publicState: (entity: Entity) => Public;
  /** Called only for the object's current controller. Return schema-valid JSON. */
  privateState?: (entity: Entity) => Private;
}>): EntityBinding<Entity, Public, Private>;
