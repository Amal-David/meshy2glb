import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
export function eachMaterial(root, fn) {
  const seen = new Set(); root?.traverse(o => { if (o.material) for (const m of [].concat(o.material)) if (m && !seen.has(m)) { seen.add(m); fn(m); } });
}
export function copyModel(root) {
  const copy = clone(root), sources = [];
  // Clips can address nodes by uuid, which clone() renews.
  root.traverse(node => sources.push(node)); let at = 0; copy.traverse(node => { node.uuid = sources[at++].uuid; });
  return copy;
}
export function disposeObject(root) {
  const geometry = new Set(), textures = new Set(); root?.traverse(o => { if (o.geometry) geometry.add(o.geometry); });
  eachMaterial(root, m => { for (const v of Object.values(m)) if (v?.isTexture) textures.add(v); m.dispose(); });
  for (const g of geometry) g.dispose(); for (const t of textures) t.dispose();
}
export class Viewer {
  constructor({ container = document.body } = {}) {
    this.container = container; this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2)); this.renderer.outputColorSpace = THREE.SRGBColorSpace; this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    container.appendChild(this.renderer.domElement); this.scene = new THREE.Scene(); this.scene.background = new THREE.Color('#1a1a2e');
    const pmrem = new THREE.PMREMGenerator(this.renderer), room = new RoomEnvironment(); this.env = pmrem.fromScene(room, 0.04).texture; this.scene.environment = this.env; pmrem.dispose(); room.dispose?.();
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.01, 1000); this.camera.position.set(2, 1.5, 3);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement); this.controls.enableDamping = true;
    this.hemi = new THREE.HemisphereLight(0xffffff, 0x202030, 0.6); this.direct = new THREE.DirectionalLight(0xffffff, 1.2); this.direct.position.set(3, 5, 2); this.scene.add(this.hemi, this.direct);
    this.wireframe = false; this.envIntensity = 1; this.dirty = true; this.currentModel = null;
    this.controls.addEventListener('change', () => this.dirty = true);
    this.resizeObserver = new ResizeObserver(() => this.resize()); this.resizeObserver.observe(container); this.resize();
    let last = performance.now();
    this.renderer.setAnimationLoop(time => {
      const delta = Math.min(0.05, Math.max(0, (time - last) / 1000)); last = time;
      if (document.hidden) return;
      this.mixer?.update(delta); const moved = this.controls.update();
      if (moved || this.dirty || this.mixer) { this.renderer.render(this.scene, this.camera); this.dirty = false; }
    });
  }
  resize() {
    const w = Math.max(1, this.container.clientWidth), h = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(w, h); this.camera.aspect = w / h; this.camera.updateProjectionMatrix(); this.dirty = true;
  }
  loadObject(object) {
    const next = copyModel(object);
    this.play(null);
    if (this.currentModel) { this.scene.remove(this.currentModel); eachMaterial(this.currentModel, m => m.dispose()); }
    this.currentModel = next;
    const materials = new Map(); this.currentModel.traverse(o => {
      if (!o.material) return;
      const copy = m => { if (!materials.has(m)) { const n = m.clone(); n.wireframe = this.wireframe; n.envMapIntensity = this.envIntensity; materials.set(m, n); } return materials.get(m); };
      o.material = Array.isArray(o.material) ? o.material.map(copy) : copy(o.material);
    });
    this.scene.add(this.currentModel); this.resetCamera();
  }
  resetCamera() {
    if (!this.currentModel) return;
    const box = new THREE.Box3().setFromObject(this.currentModel), center = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3());
    const radius = Math.max(size.length() / 2, 0.001), fov = Math.min(this.camera.fov * Math.PI / 180, 2 * Math.atan(Math.tan(this.camera.fov * Math.PI / 360) * this.camera.aspect));
    const distance = radius / Math.sin(fov / 2) * 1.15;
    this.camera.position.copy(center).add(new THREE.Vector3(1, 0.65, 1).normalize().multiplyScalar(distance));
    this.camera.near = radius / 1000; this.camera.far = distance + radius * 100; this.camera.updateProjectionMatrix(); this.controls.target.copy(center); this.controls.update(); this.dirty = true;
  }
  // Draws findings over the model: [{ edges | faces, color, through, dots }], or null for none.
  // Coordinates are relative to origin. through: also show parts behind the model. dots: keep tiny faces visible at any zoom.
  highlight(layers, origin) {
    if (this.marks) { this.scene.remove(this.marks); disposeObject(this.marks); this.marks = null; }
    if (layers) {
      this.marks = new THREE.Group(); this.marks.position.fromArray(origin);
      layers.forEach(({ edges, faces, color, through, dots }, order) => {
        const add = object => { object.renderOrder = order + 1; object.frustumCulled = false; this.marks.add(object); }, style = { color, transparent: true, depthTest: !through, toneMapped: false };
        if (edges?.length) add(new LineSegments2(new LineSegmentsGeometry().setPositions(edges), new LineMaterial({ ...style, linewidth: 3 })));
        if (!faces?.length) return;
        const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(faces, 3));
        add(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ ...style, side: THREE.DoubleSide, polygonOffset: !through, polygonOffsetFactor: -2, polygonOffsetUnits: -2 })));
        if (dots) add(new THREE.Points(geometry, new THREE.PointsMaterial({ ...style, size: 6, sizeAttenuation: false })));
      });
      this.scene.add(this.marks);
    }
    this.dirty = true;
  }
  // The next click on the model calls onPick({ point, normal }) with the face it hit; null stops waiting.
  pick(onPick) {
    this.stopPicking?.(); this.stopPicking = null; const canvas = this.renderer.domElement; canvas.style.cursor = onPick ? 'crosshair' : '';
    if (!onPick) return;
    const listeners = new AbortController(), { signal } = listeners; let from = null; this.stopPicking = () => listeners.abort();
    canvas.addEventListener('pointerdown', event => { from = event.isPrimary && event.button === 0 ? event : null; }, { signal });
    canvas.addEventListener('pointerup', event => {
      // A drag turns the view.
      if (!from || Math.hypot(event.clientX - from.clientX, event.clientY - from.clientY) > 5) return;
      const area = canvas.getBoundingClientRect(), ray = new THREE.Raycaster();
      ray.setFromCamera(new THREE.Vector2((event.clientX - area.left) / area.width * 2 - 1, 1 - (event.clientY - area.top) / area.height * 2), this.camera);
      const hit = ray.intersectObject(this.currentModel).find(({ face }) => face); if (!hit) return;
      const world = hit.object.matrixWorld.clone(); if (hit.instanceId !== undefined) { const own = new THREE.Matrix4(); hit.object.getMatrixAt(hit.instanceId, own); world.multiply(own); }
      const normal = hit.face.normal.clone().applyNormalMatrix(new THREE.Matrix3().getNormalMatrix(world)); if (normal.dot(ray.ray.direction) > 0) normal.negate();
      this.pick(null); onPick({ point: hit.point.toArray(), normal: normal.toArray() });
    }, { signal });
  }
  setWireframe(on) { this.wireframe = on; eachMaterial(this.currentModel, m => m.wireframe = on); this.dirty = true; }
  setEnvIntensity(v) { this.envIntensity = v; eachMaterial(this.currentModel, m => m.envMapIntensity = v); this.dirty = true; }
  setExposure(v) { this.renderer.toneMappingExposure = v; this.dirty = true; }
  setDirectLight(v) { this.direct.intensity = v; this.dirty = true; }
  setAmbientLight(v) { this.hemi.intensity = v; this.dirty = true; }
  setBackground(v) { this.scene.background.set(v); this.dirty = true; }
  setAutoRotate(on) { this.controls.autoRotate = on; this.dirty = true; }
  play(clip) {
    if (this.mixer) { this.mixer.stopAllAction(); this.mixer.uncacheRoot(this.currentModel); this.mixer = null; }
    if (clip && this.currentModel) { this.mixer = new THREE.AnimationMixer(this.currentModel); this.mixer.clipAction(clip).play(); }
    this.dirty = true;
  }
  dispose() { this.renderer.setAnimationLoop(null); this.play(null); this.resizeObserver.disconnect(); this.controls.dispose(); eachMaterial(this.currentModel, m => m.dispose()); this.env.dispose(); this.renderer.dispose(); }
}
