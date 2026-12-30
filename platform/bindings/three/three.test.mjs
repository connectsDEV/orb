import assert from 'node:assert/strict';
import test from 'node:test';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Vector3 } from 'three';
import { bindObjects } from '@bagle/three';

const point = x => new Vector3(x, 0, 0);

test('an object joins at its current position and interrupted motion keeps its identity', () => {
  const group = new Group();
  const binding = bindObjects(group, { create: () => new Group(), dispose() {}, interpolationMs: 100 });
  const snapshot = new Map([['light', point(4)]]);
  binding.update(snapshot, 0);
  const light = group.children[0];
  assert.equal(light.position.x, 4);

  snapshot.set('light', point(8));
  binding.update(snapshot, 10);
  binding.update(snapshot, 35); // A repeated room view must not restart the animation.
  binding.advance(60);
  assert.equal(light.position.x, 6);

  snapshot.set('light', point(2));
  binding.update(snapshot, 60);
  assert.equal(light.position.x, 6);
  binding.advance(110);
  assert.equal(light.position.x, 4);
  assert.equal(binding.advance(160), false);
  assert.equal(light.position.x, 2);
  assert.equal(group.children[0], light);
});

test('a withdrawn viewer mesh is disposed immediately and a retired binding cannot recreate it', () => {
  const group = new Group();
  const unrelated = new Group();
  group.add(unrelated);
  const disposed = [];
  const binding = bindObjects(group, {
    create(id) {
      const mesh = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
      mesh.geometry.addEventListener('dispose', () => disposed.push(`${id}:geometry`));
      mesh.material.addEventListener('dispose', () => disposed.push(`${id}:material`));
      return mesh;
    },
    dispose(mesh) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    },
  });
  const initial = new Map([['public', point(0)], ['own-move', point(1)]]);
  binding.update(initial, 0);
  const [, light, move] = group.children;

  binding.update(new Map([['public', point(2)]]), 1);
  assert.deepEqual(group.children, [unrelated, light]);
  assert.equal(move.parent, null);
  assert.deepEqual(disposed, ['own-move:geometry', 'own-move:material']);

  binding.dispose();
  binding.dispose();
  binding.update(initial, 2);
  assert.equal(binding.advance(3), false);
  assert.deepEqual(group.children, [unrelated]);
  assert.deepEqual(disposed, ['own-move:geometry', 'own-move:material', 'public:geometry', 'public:material']);
});
