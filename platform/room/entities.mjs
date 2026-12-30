function controls(controller, authority) {
  return controller !== null && controller.seatId === authority.seatId && controller.generation === authority.generation;
}

export function createEntityBinding({ controllerOf, publicState, privateState }) {
  return {
    project(entities, authority) {
      const visible = [];
      let owned;
      for (const [id, entity] of entities) {
        visible.push({ id, state: publicState(entity) });
        if (authority !== null && privateState && controls(controllerOf(entity), authority)) {
          (owned ??= []).push({ id, state: privateState(entity) });
        }
      }
      return { public: { entities: visible }, private: owned ? { entities: owned } : null };
    },
    controlled(entities, id, authority) {
      if (authority === null) return undefined;
      const entity = entities.get(id);
      return entity !== undefined && controls(controllerOf(entity), authority) ? entity : undefined;
    },
  };
}
