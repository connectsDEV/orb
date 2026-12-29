import { BoxGeometry, DirectionalLight, Mesh, MeshLambertMaterial, OrthographicCamera, Scene } from 'three';
import { SVGObject, SVGRenderer } from 'three/addons/renderers/SVGRenderer.js';

// Project real meshes to SVG so the same scene works without GPU acceleration.
export function three(parent) {
  const scene = new Scene();
  const camera = new OrthographicCamera(-4.5, 4.5, .8, -.8, .1, 20);
  camera.position.set(0, 6, 6);
  camera.lookAt(0, 0, 0);
  const renderer = new SVGRenderer();
  renderer.setSize(720, 128);
  renderer.setClearColor(0x172230);
  parent.append(renderer.domElement);
  const light = new DirectionalLight(0xffffff, 1.3);
  light.position.set(1, 3, 1);
  scene.add(light);
  const geometry = new BoxGeometry(.84, .35, .84);
  const material = new MeshLambertMaterial({ color: 0x729cc4 });
  for (let x = -4; x <= 4; x++) {
    const tile = new Mesh(geometry, material);
    tile.position.set(x, -.22, 0);
    scene.add(tile);
  }
  const disc = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  disc.setAttribute('r', '21');
  disc.setAttribute('fill', '#b9f990');
  const beacon = new SVGObject(disc);
  beacon.renderOrder = 1;
  scene.add(beacon);
  return {
    place(cell) {
      beacon.position.set(cell - 4, .36, 0);
      renderer.render(scene, camera);
    },
    read() {
      const tile = renderer.domElement.querySelector('path');
      if (!tile?.checkVisibility() || getComputedStyle(tile).stroke === 'none' ||
          getComputedStyle(tile).fill === getComputedStyle(disc).fill) {
        throw new Error('Three.js lane is not visible');
      }
      return Math.round(disc.transform.baseVal.getItem(0).matrix.e / 80) + 4;
    },
    destroy() {
      geometry.dispose();
      material.dispose();
      renderer.domElement.remove();
    },
  };
}
