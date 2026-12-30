function advanceObject({ object, from, target, start, end }, now) {
  if (start === end || object.position.equals(target)) return false;
  if (now >= end) {
    object.position.copy(target);
    return false;
  }
  object.position.lerpVectors(from, target, (now - start) / (end - start));
  return true;
}

/**
 * Reconcile a viewer-filtered Map of stable IDs to Three.Vector3 positions in an
 * Object3D parent. Use a monotonic clock (milliseconds) for update and advance;
 * both return whether another animation frame is needed. New IDs snap to their
 * first position and absent IDs are removed immediately, without a fade.
 * create(id) returns a new Object3D; dispose(object) releases its owned resources
 * after removal. The binding owns only the children it creates, not the parent.
 */
export function bindObjects(parent, { create, dispose, interpolationMs = 250 }) {
  const objects = new Map();
  let disposed = false;

  function remove(object) {
    parent.remove(object);
    dispose(object);
  }

  return {
    update(snapshot, now) {
      if (disposed) return false;
      for (const [id, { object }] of objects) {
        if (snapshot.has(id)) continue;
        objects.delete(id);
        remove(object);
      }
      let moving = false;
      for (const [id, position] of snapshot) {
        const entry = objects.get(id);
        if (!entry) {
          const object = create(id);
          object.position.copy(position);
          objects.set(id, { object, from: position.clone(), target: position.clone(), start: now, end: now });
          parent.add(object);
        } else {
          const inMotion = advanceObject(entry, now);
          if (entry.target.equals(position)) {
            moving ||= inMotion;
            continue;
          }
          entry.from.copy(entry.object.position);
          entry.target.copy(position);
          entry.start = now;
          entry.end = now + interpolationMs;
          if (interpolationMs === 0) entry.object.position.copy(position);
          moving ||= !entry.object.position.equals(position);
        }
      }
      return moving;
    },
    advance(now) {
      let moving = false;
      for (const entry of objects.values()) if (advanceObject(entry, now)) moving = true;
      return moving;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const { object } of objects.values()) remove(object);
      objects.clear();
    },
  };
}
