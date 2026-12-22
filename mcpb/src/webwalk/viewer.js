// Web walk viewer of SketchUp MCP: a first-person walk through model/scene.gltf, driven by model/walk.json.
// Desktop: click to look with the mouse, W A S D or the arrow keys to walk, Shift to run, F to fly. Touch: the left
// half of the screen is a joystick, the right half looks around. The visitor collides with everything except the
// objects the export marked as doors. Bundled by scripts/build-viewer.mjs with three.js and three-mesh-bvh (both MIT).
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { MeshBVH } from 'three-mesh-bvh';

const TEXT = {
  en: {
    loading: 'Loading the model', views: 'Views', fly: 'Fly', walk: 'Walk', full: 'Full screen',
    help: 'Click to look · W A S D walk · Shift run · Space jump · E opens the door you stand at · wheel or V: see yourself · F fly · Esc frees the mouse',
    open: 'E: open the door', close: 'E: close the door', openTouch: 'Open the door', closeTouch: 'Close the door',
    helpTouch: 'Left thumb to walk · drag on the right to look · tap a door to open it',
    noWebgl: 'This browser cannot show the 3D model (WebGL 2 is missing).',
    failed: 'The model could not be loaded.',
    served: 'Open this page through a web server (http://...), not as a file.',
  },
  vi: {
    loading: 'Đang tải mô hình', views: 'Góc nhìn', fly: 'Bay', walk: 'Đi bộ', full: 'Toàn màn hình',
    help: 'Bấm chuột để nhìn · W A S D đi · Shift chạy · Space nhảy · đứng gần cửa nhấn E để mở · lăn chuột hoặc V: nhìn từ sau lưng · F bay · Esc nhả chuột',
    open: 'Nhấn E để mở cửa', close: 'Nhấn E để đóng cửa', openTouch: 'Mở cửa', closeTouch: 'Đóng cửa',
    helpTouch: 'Ngón trái để đi · kéo bên phải để nhìn · chạm vào cửa để mở',
    noWebgl: 'Trình duyệt này không hiển thị được mô hình 3D (thiếu WebGL 2).',
    failed: 'Không tải được mô hình.',
    served: 'Hãy mở trang này qua máy chủ web (http://...), không mở trực tiếp từ tệp.',
  },
};

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const RADIUS = 0.25;      // the visitor is a capsule: this wide,
const HEIGHT = 1.7;       // this tall,
const GRAVITY = -18;
const WALK = 1.5;         // metres a second
const RUN = 3.6;

let L = TEXT.en;
function fail(message, error) {
  if (error) console.error(error);
  $('loader').hidden = true;
  $('error').textContent = message;
  $('error').hidden = false;
}

async function main() {
  L = TEXT[document.documentElement.lang] || TEXT.en;
  $('loaderText').textContent = L.loading;
  if (location.protocol === 'file:') return fail(L.served);
  const canvas = $('stage');
  let renderer;
  try {
    if (!document.createElement('canvas').getContext('webgl2')) throw new Error('no webgl2');
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  } catch (error) {
    return fail(L.noWebgl, error);
  }
  let cfg;
  try {
    cfg = await (await fetch('model/walk.json')).json();
  } catch (error) {
    return fail(L.failed, error);
  }
  let touch = matchMedia('(pointer: coarse)').matches;      // follows what is used: see setTouch
  const EYE = cfg.eye_height || 1.6;

  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;

  const scene = new THREE.Scene();
  const lo = new THREE.Vector3(...cfg.bounds.min);
  const hi = new THREE.Vector3(...cfg.bounds.max);
  const centre = lo.clone().add(hi).multiplyScalar(0.5);
  let radius = Math.max(5, lo.distanceTo(hi) / 2);
  const camera = new THREE.PerspectiveCamera(65, 1, 0.05, Math.max(600, radius * 6));
  camera.rotation.order = 'YXZ';

  // Sky: a gradient on a sphere that follows the camera. Reflections: a neutral room, so interiors are not lit blue.
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(1, 32, 16),
    new THREE.ShaderMaterial({
      side: THREE.BackSide, depthWrite: false, depthTest: false, toneMapped: false,
      vertexShader: 'varying vec3 vDir; void main(){ vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: `varying vec3 vDir; void main(){ float y = normalize(vDir).y;
        vec3 c = mix(vec3(0.93, 0.92, 0.88), vec3(0.42, 0.62, 0.86), pow(clamp(y * 1.4, 0.0, 1.0), 0.6));
        c = mix(vec3(0.80, 0.79, 0.76), c, smoothstep(-0.08, 0.02, y)); gl_FragColor = vec4(c, 1.0); }`,
    }),
  );
  sky.scale.setScalar(camera.far * 0.9);
  sky.renderOrder = -10;
  sky.frustumCulled = false;
  scene.add(sky);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.4;

  const sunDir = new THREE.Vector3(...(cfg.sun && cfg.sun.dir ? cfg.sun.dir : [0.45, 0.75, 0.35])).normalize();
  if (sunDir.y < 0.15) sunDir.set(sunDir.x, 0.15, sunDir.z).normalize();   // a sun under the horizon lights nothing
  const sun = new THREE.DirectionalLight(0xfff1dc, 2.2);
  let reach = Math.min(radius, 80);
  // The sun's shadow covers a square of 2 x reach around a point: the middle of the model, or (large sites) wherever
  // the visitor is, moved in steps so the shadow does not swim.
  function aimSun(at) {
    sun.position.copy(at).addScaledVector(sunDir, reach * 2);
    sun.target.position.copy(at);
    sun.target.updateMatrixWorld();
    Object.assign(sun.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 0.5, far: reach * 4 });
    sun.shadow.camera.updateProjectionMatrix();
    renderer.shadowMap.needsUpdate = true;
  }
  aimSun(centre);
  const sunAt = centre.clone();
  sun.castShadow = true;
  sun.shadow.mapSize.setScalar(touch ? 2048 : 4096);
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.03;
  const skyLight = new THREE.HemisphereLight(0xeef3f8, 0xd9d2c4, 0.7);
  scene.add(sun, sun.target, skyLight);

  // Light fittings (objects tagged LT): the four nearest ones shine, so a large model costs the same as a small one.
  const fittings = (cfg.lights || []).map((l) => new THREE.Vector3(...l.pos));
  const lamps = fittings.length ? Array.from({ length: Math.min(4, fittings.length) }, () => {
    const lamp = new THREE.PointLight(0xffe2c0, 0, 7, 2);
    scene.add(lamp);
    return lamp;
  }) : [];
  let lampsAt = new THREE.Vector3(1e9, 0, 0);
  let baked = false;
  function placeLamps(eye) {
    if (baked || !lamps.length || eye.distanceToSquared(lampsAt) < 0.25) return false;
    lampsAt.copy(eye);
    const near = fittings.map((p) => [p.distanceToSquared(eye), p]).sort((a, b) => a[0] - b[0]);
    lamps.forEach((lamp, i) => {
      lamp.position.copy(near[i][1]).y -= 0.05;
      lamp.intensity = near[i][0] < 144 ? 2.4 : 0;
    });
    return true;
  }

  // ---------- model ----------
  const manager = new THREE.LoadingManager();
  manager.onProgress = (_, done, total) => { $('loaderBar').style.transform = `scaleX(${(done / total).toFixed(3)})`; };
  let gltf;
  try {
    gltf = await new GLTFLoader(manager).loadAsync('model/scene.gltf');
  } catch (error) {
    return fail(L.failed, error);
  }
  const anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  const category = (node) => {
    for (let n = node; n; n = n.parent) if (n.userData && n.userData.cat) return n.userData.cat;
    return 'solid';
  };
  gltf.scene.traverse((node) => {
    if (!node.isMesh) return;
    const m = node.material;
    const clear = m.transparent || m.opacity < 1;
    if (clear) m.depthWrite = false;
    node.castShadow = !clear;
    node.receiveShadow = !clear;
    if (m.map) m.map.anisotropy = anisotropy;
  });
  scene.add(gltf.scene);
  gltf.scene.updateMatrixWorld(true);
  {
    // The real extent, with every placement of the repeated components (the figures in walk.json are a first guess).
    const box = new THREE.Box3().setFromObject(gltf.scene);
    if (!box.isEmpty()) {
      lo.copy(box.min);
      hi.copy(box.max);
      centre.copy(lo).add(hi).multiplyScalar(0.5);
      radius = Math.max(5, lo.distanceTo(hi) / 2);
      reach = Math.min(radius, 60);
      camera.far = Math.max(600, radius * 6);
      camera.updateProjectionMatrix();
      sky.scale.setScalar(camera.far * 0.9);
      aimSun(sunAt.copy(centre));
    }
  }

  // ---------- baked lighting (bake/bake_lighting.py wrote model/lightmap.jpg): it replaces the live sun, sky and lamps ----------
  try {
    // only an export made for baking (walk.json says so) can have one
    const response = cfg.lightmap ? await fetch('model/lightmap.json', { cache: 'no-store' }) : null;
    const info = response && response.ok ? await response.json() : null;
    if (info && info.file) {
      const map = await new THREE.TextureLoader().loadAsync(`model/${info.file}?v=${info.stamp || 0}`)   // a new bake must not show the old picture from the cache;
      map.flipY = false;
      map.channel = 1;
      map.colorSpace = info.encoding === 'srgb' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      map.generateMipmaps = false;      // smaller copies would mix neighbouring charts
      map.minFilter = THREE.LinearFilter;
      let count = 0;
      gltf.scene.traverse((node) => {
        if (!node.isMesh || !node.geometry.attributes.uv1) return;
        node.material.lightMap = map;
        // The file holds the baked light divided by its range; three.js wants irradiance, which is pi times that light.
        node.material.lightMapIntensity = Math.PI * (info.range || 1);
        node.material.needsUpdate = true;
        node.castShadow = false;
        node.receiveShadow = false;
        count += 1;
      });
      if (count) {
        baked = true;
        sun.intensity = 0;
        sun.castShadow = false;
        skyLight.intensity = 0;
        lamps.forEach((lamp) => { lamp.intensity = 0; });
        scene.environmentIntensity = 0.12;      // reflections only; the light is in the map
        renderer.toneMapping = THREE.AgXToneMapping;
        renderer.toneMappingExposure = info.exposure || 1;
      }
    }
  } catch (error) {
    console.warn('no baked lighting', error);
  }

  // ---------- doors: every leaf the export wrote as its own node; the visitor opens and closes it (click, tap or E) ----------
  // A leaf up to 1.3 m wide swings on one of its sides, away from the visitor; a wider one (gate, sliding door) slides.
  // A closed leaf stops the visitor like a wall; an open one lets them through.
  const doors = [];
  for (const node of [...gltf.scene.children]) {
    if (!(node.userData && node.userData.cat === 'door' && node.userData.leaf)) continue;
    // The leaf's own box (it may stand at any angle in plan); older exports have none: the box along the axes then.
    let origin;
    let axes;
    const obb = node.userData.obb;
    if (obb) {
      origin = new THREE.Vector3(...obb.o);
      axes = [obb.x, obb.y, obb.z].map((v) => new THREE.Vector3(...v));
    } else {
      const box = new THREE.Box3().setFromObject(node);
      if (box.isEmpty()) continue;
      const size = box.getSize(new THREE.Vector3());
      origin = box.min.clone();
      axes = [new THREE.Vector3(size.x, 0, 0), new THREE.Vector3(0, size.y, 0), new THREE.Vector3(0, 0, size.z)];
    }
    const lengths = axes.map((v) => v.length());
    if (lengths.some((l) => l < 1e-4)) continue;
    const up = [0, 1, 2].sort((i, k) => Math.abs(axes[k].y) / lengths[k] - Math.abs(axes[i].y) / lengths[i])[0];
    const flat = [0, 1, 2].filter((i) => i !== up).sort((i, k) => lengths[k] - lengths[i]);
    const height = lengths[up];
    const width = lengths[flat[0]];
    const thick = lengths[flat[1]];
    // Only a panel a person could walk through is a leaf; frames, sills, handles and tilted or lying pieces stay fixed and solid.
    const guess = !!node.userData.guess;      // no door tag: only its shape says "door" or "gate"
    if (height < (guess ? 0.9 : 1.8) || width < 0.55 || width > 4.6 || thick > 0.2 || Math.abs(axes[up].y) / height < 0.95) continue;
    const along = axes[flat[0]].clone().setY(0).normalize();
    const across = new THREE.Vector3(-along.z, 0, along.x);
    const mid = origin.clone().add(axes[0].clone().multiplyScalar(0.5)).add(axes[1].clone().multiplyScalar(0.5)).add(axes[2].clone().multiplyScalar(0.5));
    const pivot = new THREE.Object3D();
    pivot.position.copy(mid).addScaledVector(along, -width / 2);
    pivot.position.y = mid.y - height / 2;
    scene.add(pivot);
    pivot.attach(node);
    const swing = width <= 1.3;
    doors.push({
      node, pivot, mid, along, across, width, thick, height, swing, guess, fixed: false,
      home: pivot.position.clone(), open: 0, want: 0, turn: 1, shift: 0,
      // a single sliding leaf clears its opening; a wide set moves half its width, as its panels would stack
      travel: swing ? 0 : (width <= 2 ? width * 0.94 : width * 0.5),
    });
  }
  function toggleDoor(door, at) {
    if (door.open === 0) {
      // which way it swings is decided when it starts to open: away from the side the visitor stands on
      const visitorSide = Math.sign((at.x - door.mid.x) * door.across.x + (at.z - door.mid.z) * door.across.z) || 1;
      const quarter = door.along.z * door.across.x - door.along.x * door.across.z;      // where a +90 degree turn sends the free end
      door.turn = quarter * -visitorSide > 0 ? 1 : -1;
    }
    door.want = door.want ? 0 : 1;
  }
  function moveDoors(dt) {
    let moving = false;
    for (const door of doors) {
      if (door.open === door.want) continue;
      door.open = clamp(door.open + Math.sign(door.want - door.open) * dt * 1.8, 0, 1);
      const eased = door.open * door.open * (3 - 2 * door.open);
      if (door.swing) {
        door.pivot.rotation.y = door.turn * eased * Math.PI * 0.5;
      } else {
        door.shift = eased * door.travel;
        door.pivot.position.copy(door.home).addScaledVector(door.along, door.shift);
      }
      moving = true;
    }
    return moving;
  }
  // The door the visitor looks at, within reach and not behind a wall.
  const aim = new THREE.Raycaster();
  const REACH = 4;
  let aimed = null;
  function doorAt(ndc) {
    if (!doors.length) return null;
    aim.setFromCamera(ndc, camera);
    aim.far = REACH + view.distance;
    const hit = aim.intersectObjects(doors.filter((door) => !door.fixed).map((door) => door.node), true)[0];
    if (!hit) return null;
    const wall = bvh.raycastFirst(aim.ray, THREE.DoubleSide);
    if (wall && wall.distance < hit.distance - 0.15) return null;
    return doors.find((door) => {
      for (let n = hit.object; n; n = n.parent) if (n === door.node) return true;
      return false;
    }) || null;
  }
  const screenCentre = new THREE.Vector2(0, 0);
  // The door E would use when none is under the crosshair: the nearest one within arm's reach, on the visitor's
  // floor, in front of them and not behind a wall. So walking up to a door and pressing E is enough.
  const toDoor = new THREE.Vector3();
  function doorNear() {
    let best = null;
    let bestDistance = 1.7;
    const ex = player.pos.x;
    const ez = player.pos.z;
    const fx = -Math.sin(player.yaw);
    const fz = -Math.cos(player.yaw);
    for (const door of doors) {
      if (door.fixed || Math.abs(player.pos.y + 1 - door.mid.y) > door.height / 2 + 0.6) continue;
      const cx = door.mid.x + door.along.x * door.shift;
      const cz = door.mid.z + door.along.z * door.shift;
      const u = (ex - cx) * door.along.x + (ez - cz) * door.along.z;
      const v = (ex - cx) * door.across.x + (ez - cz) * door.across.z;
      const nu = clamp(u, -door.width / 2, door.width / 2);
      const nv = clamp(v, -door.thick / 2, door.thick / 2);
      const distance = Math.hypot(u - nu, v - nv);
      if (distance >= bestDistance) continue;
      // the nearest point of the leaf, seen from the visitor: in front (or right at their feet), with nothing solid between
      const px = cx + door.along.x * nu + door.across.x * nv;
      const pz = cz + door.along.z * nu + door.across.z * nv;
      if (distance > 0.4 && ((px - ex) * fx + (pz - ez) * fz) / distance < 0.2) continue;
      ray.origin.set(ex, player.pos.y + EYE * 0.75, ez);
      toDoor.set(px - ex, 0, pz - ez);
      if (toDoor.lengthSq() > 1e-6) {
        ray.direction.copy(toDoor).normalize();
        const wall = bvh.raycastFirst(ray, THREE.DoubleSide);
        if (wall && wall.distance < distance - 0.2) continue;
      }
      best = door;
      bestDistance = distance;
    }
    return best;
  }
  const doorText = (door) => (touch ? (door.want ? L.closeTouch : L.openTouch) : door.want ? L.close : L.open);
  function updateAim() {
    const door = doorAt(screenCentre) || doorNear();
    if (door === aimed) return;
    aimed = door;
    $('prompt').hidden = !door;
    if (door) $('prompt').textContent = doorText(door);
  }
  function useDoor(door) {
    if (!door) return false;
    toggleDoor(door, player.pos);
    $('prompt').textContent = doorText(door);
    return true;
  }

  // ---------- what the visitor bumps into: every solid surface as one triangle soup with a BVH ----------
  function buildCollider() {
    const parts = [];
    const matrix = new THREE.Matrix4();
    gltf.scene.traverse((node) => {
      if (!node.isMesh) return;      // the door leaves were moved out of this tree: they are handled as boxes
      const source = node.geometry;
      const add = (world) => {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', source.attributes.position.clone());
        if (source.index) g.setIndex(source.index.clone());
        g.applyMatrix4(world);
        parts.push(g.index ? g.toNonIndexed() : g);
      };
      if (node.isInstancedMesh) {
        if (!source.boundingSphere) source.computeBoundingSphere();
        if (source.boundingSphere.radius < 0.2) return;    // leaves, handles: nothing to walk into
        for (let i = 0; i < node.count; i++) {
          node.getMatrixAt(i, matrix);
          add(matrix.premultiply(node.matrixWorld));
        }
      } else {
        add(node.matrixWorld);
      }
    });
    const merged = mergeGeometries(parts, false);
    parts.forEach((g) => g.dispose());
    merged.boundsTree = new MeshBVH(merged);
    return merged;
  }
  const collider = buildCollider();
  const bvh = collider.boundsTree;
  const down = new THREE.Vector3(0, -1, 0);
  const ray = new THREE.Ray();
  function modelBelow(point) {
    ray.origin.copy(point);
    ray.direction.copy(down);
    const hit = bvh.raycastFirst(ray, THREE.DoubleSide);
    return hit ? { y: hit.point.y, distance: hit.distance } : null;
  }
  // Where the model has nothing underfoot (the street in front of a house that was drawn without one) the visitor
  // stands on a level, unseen ground at the height of the model's own ground: the low end of what rain would hit.
  let groundY = -Infinity;
  let floorY = -Infinity;       // the lowest of its large floors, where a visit without scenes starts
  {
    // The lowest level that holds a real share of the model's upward faces: its ground, not a roof and not a stray scrap.
    const p = collider.attributes.position.array;
    const bins = new Map();
    let most = 0;
    for (let i = 0; i < p.length; i += 9) {
      const ux = p[i + 3] - p[i];
      const uy = p[i + 4] - p[i + 1];
      const uz = p[i + 5] - p[i + 2];
      const vx = p[i + 6] - p[i];
      const vy = p[i + 7] - p[i + 1];
      const vz = p[i + 8] - p[i + 2];
      const ny = uz * vx - ux * vz;
      const twice = Math.hypot(uy * vz - uz * vy, ny, ux * vy - uy * vx);
      if (twice < 1e-9 || ny / twice < 0.95) continue;     // level faces that look up: the underside of a slab is not ground
      const key = Math.round(((p[i + 1] + p[i + 4] + p[i + 7]) / 3) * 5);      // 0.2 m bands
      const area = (bins.get(key) || 0) + twice / 2;
      bins.set(key, area);
      if (area > most) most = area;
    }
    const levels = [...bins].filter(([, area]) => area >= Math.max(4, most * 0.08)).map(([key]) => key / 5).sort((x, y) => x - y);
    if (levels.length) {
      groundY = levels[0];
      floorY = levels.find((y) => bins.get(Math.round(y * 5)) >= most * 0.5);
    }
  }
  function floorBelow(point) {
    const hit = modelBelow(point);
    if (!hit && point.y >= groundY) return { y: groundY, distance: point.y - groundY };
    return hit;
  }

  // A panel that only looks like a door is one when a person could walk through there: clear for 0.9 m on both
  // sides, at three places across it, with a floor at its foot on both sides. A wardrobe door, a wall panel or a
  // fixed screen in front of a wall fails and stays what it is: fixed and solid.
  {
    const at = new THREE.Vector3();
    for (const door of doors) {
      if (!door.guess) continue;
      const foot = door.mid.y - door.height / 2;
      const chest = foot + Math.min(1, door.height * 0.6);
      let passable = true;
      for (const side of [1, -1]) {
        for (const part of [-0.25, 0, 0.25]) {
          ray.origin.copy(door.mid).addScaledVector(door.along, door.width * part).addScaledVector(door.across, side * (door.thick / 2 + 0.06));
          ray.origin.y = chest;
          ray.direction.copy(door.across).multiplyScalar(side);
          const hit = bvh.raycastFirst(ray, THREE.DoubleSide);
          if (hit && hit.distance < 0.9) passable = false;
        }
        const floor = floorBelow(at.copy(door.mid).addScaledVector(door.across, side * 0.6).setY(chest));
        if (!floor || Math.abs(floor.y - foot) > 0.45) passable = false;
      }
      door.fixed = !passable;
    }
  }

  // ---------- the visitor ----------
  const player = { pos: new THREE.Vector3(), vy: 0, yaw: 0, pitch: 0, onGround: false, fly: false, pace: 0, heading: 0 };
  const eye = new THREE.Vector3();
  const stops = cfg.stops || [];
  function goTo(position, target) {
    eye.set(...position);
    const dir = new THREE.Vector3(...target).sub(eye);
    if (dir.lengthSq() > 1e-8) {
      dir.normalize();
      player.yaw = Math.atan2(-dir.x, -dir.z);
      player.pitch = clamp(Math.asin(clamp(dir.y, -1, 1)), -1.5, 1.5);
    }
    const floor = floorBelow(eye);
    // A view from the air stays in the air; a view at eye level puts the visitor on the floor under it.
    setFly(!floor || floor.distance > EYE + 3);
    player.pos.copy(eye);
    player.pos.y = player.fly ? eye.y - EYE : floor.y;
    player.vy = 0;
    dirty = true;
  }
  function setFly(on) {
    player.fly = on;
    player.vy = 0;
    $('flyButton').textContent = on ? L.walk : L.fly;
    $('flyButton').setAttribute('aria-pressed', String(on));
    dirty = true;
  }

  // ---------- the visitor seen from behind (wheel out, or V): a plain figure in flat colour, with a walking swing ----------
  const view = { distance: 0, want: 0 };      // metres from the eye back to the camera; 0 is through the visitor's eyes
  const figure = new THREE.Group();
  const limbs = {};
  {
    const flat = (color) => new THREE.MeshBasicMaterial({ color });
    const part = (geometry, material, x, y, z) => {
      const mesh = new THREE.Mesh(geometry, material);
      mesh.position.set(x, y, z);
      return mesh;
    };
    const coat = flat(0x3d5a73);
    const cloth = flat(0x2b2f36);
    const skin = flat(0xd9b99b);
    figure.add(part(new THREE.CapsuleGeometry(0.16, 0.42, 4, 12), coat, 0, 1.17, 0), part(new THREE.SphereGeometry(0.105, 16, 12), skin, 0, 1.6, 0));
    const limb = (name, material, radius, length, x, y) => {
      const joint = new THREE.Group();
      joint.position.set(x, y, 0);
      joint.add(part(new THREE.CapsuleGeometry(radius, length - radius * 2, 4, 8), material, 0, -length / 2, 0));
      figure.add(joint);
      limbs[name] = joint;
    };
    limb('legL', cloth, 0.075, 0.86, -0.09, 0.88);
    limb('legR', cloth, 0.075, 0.86, 0.09, 0.88);
    limb('armL', coat, 0.055, 0.62, -0.23, 1.43);
    limb('armR', coat, 0.055, 0.62, 0.23, 1.43);
    figure.visible = false;
    scene.add(figure);
  }
  let stride = 0;
  let facing = 0;
  function poseFigure(dt, moving) {
    figure.visible = view.distance > 0.45;
    if (!figure.visible) return;
    const pace = moving ? player.pace : 0;
    stride += dt * (4 + pace * 2.2) * (pace > 0 ? 1 : 0);
    const swing = Math.sin(stride) * Math.min(0.75, 0.28 * pace) * (player.onGround || player.fly ? 1 : 0.3);
    limbs.legL.rotation.x = swing;
    limbs.legR.rotation.x = -swing;
    limbs.armL.rotation.x = -swing * 0.8;
    limbs.armR.rotation.x = swing * 0.8;
    if (pace > 0) {
      let turn = player.heading - facing;
      turn = Math.atan2(Math.sin(turn), Math.cos(turn));
      facing += turn * Math.min(1, dt * 10);
    }
    figure.position.copy(player.pos);
    figure.rotation.y = facing + Math.PI;
  }
  const back = new THREE.Vector3();
  const eyeAt = new THREE.Vector3();
  function placeCamera(dt) {
    view.distance += (view.want - view.distance) * Math.min(1, dt * 10);
    if (Math.abs(view.want - view.distance) < 0.01) view.distance = view.want;
    eyeAt.set(player.pos.x, player.pos.y + EYE, player.pos.z);
    camera.rotation.set(player.pitch, player.yaw, 0);
    camera.position.copy(eyeAt);
    if (view.distance > 0) {
      // behind the visitor, but never behind a wall: the camera stops short of whatever is in the way
      back.set(Math.sin(player.yaw) * Math.cos(player.pitch), -Math.sin(player.pitch), Math.cos(player.yaw) * Math.cos(player.pitch));
      ray.origin.copy(eyeAt);
      ray.direction.copy(back);
      const hit = bvh.raycastFirst(ray, THREE.DoubleSide);
      const room = hit ? Math.max(0, hit.distance - 0.25) : Infinity;
      camera.position.addScaledVector(back, Math.min(view.distance, room));
      if (room < 0.45) figure.visible = false;
    }
  }

  const keys = new Set();
  const stick = { x: 0, y: 0 };
  const pad = { x: 0, y: 0, run: false, jump: false, use: false };
  function readPad(dt) {
    const g = navigator.getGamepads ? [...navigator.getGamepads()].find(Boolean) : null;
    pad.x = pad.y = 0;
    pad.run = pad.jump = false;
    if (!g) return false;
    const dead = (v) => (Math.abs(v) < 0.15 ? 0 : v);
    pad.x = dead(g.axes[0] || 0);
    pad.y = -dead(g.axes[1] || 0);
    const lx = dead(g.axes[2] || 0);
    const ly = dead(g.axes[3] || 0);
    if (lx || ly) look(lx * dt * 2.6, ly * dt * 2.0, 1);
    const down = (i) => !!(g.buttons[i] && g.buttons[i].pressed);
    pad.jump = down(0);
    pad.run = down(10) || down(5) || down(7);
    const use = down(2);
    if (use && !pad.use) {
      updateAim();
      useDoor(aimed);
    }
    pad.use = use;
    return !!(pad.x || pad.y || lx || ly);
  }
  const segment = new THREE.Line3();
  const box = new THREE.Box3();
  const onTriangle = new THREE.Vector3();
  const onCapsule = new THREE.Vector3();
  const before = new THREE.Vector3();
  const probeGround = new THREE.Vector3();
  const move = new THREE.Vector3();
  function collide(dt) {
    segment.start.set(player.pos.x, player.pos.y + RADIUS, player.pos.z);
    segment.end.set(player.pos.x, player.pos.y + HEIGHT - RADIUS, player.pos.z);
    before.copy(segment.start);
    box.makeEmpty().expandByPoint(segment.start).expandByPoint(segment.end);
    box.min.addScalar(-RADIUS);
    box.max.addScalar(RADIUS);
    bvh.shapecast({
      intersectsBounds: (bounds) => bounds.intersectsBox(box),
      intersectsTriangle: (triangle) => {
        const distance = triangle.closestPointToSegment(segment, onTriangle, onCapsule);
        if (distance >= RADIUS) return;
        const push = onCapsule.sub(onTriangle);
        if (push.lengthSq() < 1e-12) return;
        push.normalize().multiplyScalar(RADIUS - distance);
        segment.start.add(push);
        segment.end.add(push);
      },
    });
    // door leaves: a box each, wherever it stands now (a swung-open leaf is out of the way; a slid one has moved along)
    for (const door of doors) {
      if (door.swing && door.open > 0.6 && !door.fixed) continue;
      if (segment.end.y + RADIUS < door.mid.y - door.height / 2 || segment.start.y - RADIUS > door.mid.y + door.height / 2) continue;
      const rx = segment.start.x - (door.mid.x + door.along.x * door.shift);
      const rz = segment.start.z - (door.mid.z + door.along.z * door.shift);
      const u = rx * door.along.x + rz * door.along.z;
      const v = rx * door.across.x + rz * door.across.z;
      const du = u - clamp(u, -door.width / 2, door.width / 2);
      const dv = v - clamp(v, -door.thick / 2, door.thick / 2);
      const d = Math.hypot(du, dv);
      if (d >= RADIUS) continue;
      let pu = 0;
      let pv = 0;
      if (d < 1e-6) {      // inside the leaf: out through the face the visitor came from
        const cameFrom = (before.x - door.mid.x) * door.across.x + (before.z - door.mid.z) * door.across.z;
        pv = (Math.sign(cameFrom) || 1) * (door.thick / 2 + RADIUS) - v;
      } else {
        pu = (du / d) * (RADIUS - d);
        pv = (dv / d) * (RADIUS - d);
      }
      segment.start.x += door.along.x * pu + door.across.x * pv;
      segment.start.z += door.along.z * pu + door.across.z * pv;
      segment.end.x = segment.start.x;
      segment.end.z = segment.start.z;
    }
    if (segment.start.y - RADIUS < groundY && !modelBelow(probeGround.set(segment.start.x, groundY + 0.5, segment.start.z))) {
      const lift = groundY - (segment.start.y - RADIUS);       // on the unseen ground, where the model has no floor below
      segment.start.y += lift;
      segment.end.y += lift;
    }
    move.subVectors(segment.start, before);
    // Held up by anything counts as standing, also the edge of a tread: otherwise the fall speed keeps growing there
    // and pins the visitor under the next step.
    player.onGround = player.vy <= 0 && move.y > 1e-5;
    player.pos.add(move);
    if (player.onGround) player.vy = 0;
    else if (move.y < 0 && player.vy > 0) player.vy = 0;      // a ceiling
  }

  // Something low is in the way (a stair tread, a kerb, a threshold): lift the visitor by one step, move, and set them
  // down again. Kept only when that got them further and onto something; a wall stays a wall.
  const STEP = 0.32;
  const from = new THREE.Vector3();
  const tried = new THREE.Vector3();
  const probe = new THREE.Vector3();
  function nearFloor() {
    const floor = floorBelow(probe.set(player.pos.x, player.pos.y + 0.05, player.pos.z));
    return !!floor && floor.distance < STEP + 0.1;
  }
  function stepUp(mx, mz, want, got, h) {
    tried.copy(player.pos);
    const vy = player.vy;
    const ground = player.onGround;
    const undo = () => {
      player.pos.copy(tried);
      player.vy = vy;
      player.onGround = ground;
    };
    player.pos.copy(from);
    player.pos.y += STEP;
    collide(h);
    if (player.pos.y < from.y + STEP - 0.02) return undo();      // no headroom
    player.pos.x += mx;
    player.pos.z += mz;
    collide(h);
    const floor = floorBelow(probe.set(player.pos.x, player.pos.y + 0.05, player.pos.z));
    const drop = floor ? floor.distance - 0.05 : Infinity;
    if (drop > STEP + 0.02) return undo();
    player.pos.y -= Math.max(0, drop);
    const gain = ((player.pos.x - from.x) * mx + (player.pos.z - from.z) * mz) / want;
    if (gain < got + want * 0.3 || player.pos.y < from.y + 0.02) return undo();
    player.vy = 0;
    player.onGround = true;
    return true;
  }

  const forward = new THREE.Vector3();
  const side = new THREE.Vector3();
  const start = { pos: new THREE.Vector3(), target: new THREE.Vector3() };
  function step(dt) {
    let x = stick.x + pad.x;
    let z = stick.y + pad.y;
    if (keys.has('KeyW') || keys.has('ArrowUp')) z += 1;
    if (keys.has('KeyS') || keys.has('ArrowDown')) z -= 1;
    if (keys.has('KeyD') || keys.has('ArrowRight')) x += 1;
    if (keys.has('KeyA') || keys.has('ArrowLeft')) x -= 1;
    const length = Math.hypot(x, z);
    if (length > 1) { x /= length; z /= length; }
    const speed = (keys.has('ShiftLeft') || keys.has('ShiftRight') || pad.run ? RUN : WALK) * (player.fly ? 2 : 1);
    player.pace = length > 0.05 ? speed * Math.min(1, length) : 0;
    if (player.pace) player.heading = player.yaw + Math.atan2(-x, z);
    side.set(Math.cos(player.yaw), 0, -Math.sin(player.yaw));
    if (player.fly) {
      forward.set(-Math.sin(player.yaw) * Math.cos(player.pitch), Math.sin(player.pitch), -Math.cos(player.yaw) * Math.cos(player.pitch));
      const lift = (keys.has('Space') || keys.has('KeyE') ? 1 : 0) - (keys.has('KeyQ') || keys.has('KeyC') ? 1 : 0);
      if (!length && !lift) return false;
      // flying has no gravity, but walls, floors and closed doors still stop the visitor
      const parts = 4;
      const h = dt / parts;
      for (let i = 0; i < parts; i++) {
        player.pos.addScaledVector(forward, z * speed * h).addScaledVector(side, x * speed * h);
        player.pos.y += lift * speed * h;
        collide(h);
      }
      player.vy = 0;
      return true;
    }
    const jump = (keys.has('Space') || pad.jump) && player.onGround;
    const still = !length && player.onGround && !jump;
    forward.set(-Math.sin(player.yaw), 0, -Math.cos(player.yaw));
    if (jump) {
      player.vy = 5.4;       // about half a metre up: over a step, not over a balustrade
      player.onGround = false;
    }
    const parts = 4;      // small steps, so a fast visitor does not pass through a thin wall
    const h = dt / parts;
    const y0 = player.pos.y;
    for (let i = 0; i < parts; i++) {
      const grounded = player.onGround;
      player.vy = grounded ? GRAVITY * h : player.vy + GRAVITY * h;
      const mx = (forward.x * z + side.x * x) * speed * h;
      const mz = (forward.z * z + side.z * x) * speed * h;
      from.copy(player.pos);
      player.pos.x += mx;
      player.pos.z += mz;
      player.pos.y += player.vy * h;
      collide(h);
      const want = Math.hypot(mx, mz);
      if (want > 1e-6 && player.vy <= 0) {
        const got = ((player.pos.x - from.x) * mx + (player.pos.z - from.z) * mz) / want;
        // held back while standing, or while resting on the edge of a tread (which never counts as standing)
        if (got < want * 0.5 && (grounded || nearFloor())) stepUp(mx, mz, want, got, h);
      }
    }
    if (player.pos.y < lo.y - 30) goTo(start.pos.toArray(), start.target.toArray());   // fell out of the model
    return !still || Math.abs(player.pos.y - y0) > 1e-4;
  }

  // ---------- input ----------
  const look = (dx, dy, rate) => {
    player.yaw -= dx * rate;
    player.pitch = clamp(player.pitch - dy * rate, -1.5, 1.5);
    dirty = true;
  };
  addEventListener('keydown', (event) => {
    if (event.target instanceof HTMLButtonElement && (event.code === 'Space' || event.code === 'Enter')) return;
    if (event.code === 'KeyF') setFly(!player.fly);
    if (event.code === 'KeyE' && !event.repeat) {
      updateAim();
      if (useDoor(aimed)) {
        dirty = true;
        return;       // E on a door is not "fly up"
      }
    }
    if (event.code === 'KeyV' && !event.repeat) {
      view.want = view.want > 0 ? 0 : 3;
      dirty = true;
    }
    if (event.code.startsWith('Arrow') || event.code === 'Space') event.preventDefault();
    keys.add(event.code);
  });
  addEventListener('keyup', (event) => keys.delete(event.code));
  addEventListener('blur', () => keys.clear());
  // A click on a door opens or closes it: the one under the crosshair while the mouse is captured, else the one
  // under the pointer. Any other click captures the mouse for looking around.
  const pointerNdc = new THREE.Vector2();
  canvas.addEventListener('click', (event) => {
    const locked = document.pointerLockElement === canvas;
    if (dragged > 6) return;       // that was a look-around drag, not a click
    pointerNdc.set((event.clientX / innerWidth) * 2 - 1, -(event.clientY / innerHeight) * 2 + 1);
    if (useDoor(locked ? aimed : doorAt(pointerNdc))) {
      dirty = true;
      return;
    }
    if (!touch && !locked && canvas.requestPointerLock) canvas.requestPointerLock();
  });
  // On a touch screen the prompt is a button. A tablet gets a mouse, a laptop has both: what was used last counts.
  const setTouch = (on) => {
    touch = on;
    document.body.classList.toggle('touch', touch);
    $('help').textContent = touch ? L.helpTouch : L.help;
    if (aimed) $('prompt').textContent = doorText(aimed);
    dirty = true;
  };
  document.body.classList.toggle('touch', touch);
  for (const type of ['pointerdown', 'pointermove']) {
    addEventListener(type, (event) => {
      const on = event.pointerType === 'touch';
      if (on !== touch && (on || event.pointerType === 'mouse')) setTouch(on);
    }, { capture: true, passive: true });
  }
  $('prompt').addEventListener('click', () => { if (useDoor(aimed)) dirty = true; });
  document.addEventListener('pointerlockchange', () => {
    document.body.classList.toggle('locked', document.pointerLockElement === canvas);
  });
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    const next = clamp(view.want + Math.sign(event.deltaY) * 0.6, 0, 7);
    view.want = next < 0.9 ? (event.deltaY > 0 ? 1.2 : 0) : next;      // nothing between the eyes and just behind the head
    dirty = true;
  }, { passive: false });
  const pointers = new Map();     // pointer id -> { role: 'look' | 'stick', x, y, x0, y0 }
  let dragged = 0;
  canvas.addEventListener('pointerdown', (event) => {
    dragged = 0;
    const role = event.pointerType === 'touch' && event.clientX < innerWidth * 0.4 ? 'stick' : 'look';
    pointers.set(event.pointerId, { role, x: event.clientX, y: event.clientY, x0: event.clientX, y0: event.clientY });
    // (a captured mouse is let go over a button too; while the view holds the mouse there is nothing to capture)
    if (document.pointerLockElement !== canvas) canvas.setPointerCapture(event.pointerId);
    if (role === 'stick') {
      $('stick').hidden = false;
      $('stick').style.transform = `translate(${event.clientX}px, ${event.clientY}px)`;
      $('stickKnob').style.transform = '';
    }
  });
  canvas.addEventListener('pointermove', (event) => {
    if (document.pointerLockElement === canvas) return look(event.movementX, event.movementY, 0.0022);
    const p = pointers.get(event.pointerId);
    if (!p) return;
    dragged += Math.abs(event.clientX - p.x) + Math.abs(event.clientY - p.y);
    if (p.role === 'look') {
      look(event.clientX - p.x, event.clientY - p.y, event.pointerType === 'touch' ? 0.005 : 0.004);
    } else {
      const dx = clamp((event.clientX - p.x0) / 55, -1, 1);
      const dy = clamp((event.clientY - p.y0) / 55, -1, 1);
      stick.x = dx;
      stick.y = -dy;
      $('stickKnob').style.transform = `translate(${dx * 34}px, ${dy * 34}px)`;
    }
    p.x = event.clientX;
    p.y = event.clientY;
  });
  const release = (event) => {
    const p = pointers.get(event.pointerId);
    if (p && p.role === 'stick') {
      stick.x = 0;
      stick.y = 0;
      $('stick').hidden = true;
    }
    pointers.delete(event.pointerId);
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);

  // ---------- page ----------
  $('title').textContent = cfg.title || document.title;
  $('help').textContent = touch ? L.helpTouch : L.help;
  $('viewsButton').textContent = L.views;
  $('fullButton').textContent = L.full;
  // the keys belong to the walk again after a click on a button (Space would press it once more)
  for (const id of ['flyButton', 'fullButton', 'viewsButton', 'prompt']) $(id).addEventListener('click', () => $(id).blur());
  $('flyButton').addEventListener('click', () => setFly(!player.fly));
  $('fullButton').hidden = !document.documentElement.requestFullscreen;
  $('fullButton').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => {});
  });
  $('viewsButton').hidden = stops.length < 2;
  $('viewsButton').addEventListener('click', () => { $('views').hidden = !$('views').hidden; });
  stops.forEach((stop, i) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = stop.name;
    button.addEventListener('click', () => {
      goTo(stop.pos, stop.target);
      $('views').hidden = true;
      button.blur();
    });
    $('views').append(button);
    if (i === 0) {
      start.pos.set(...stop.pos);
      start.target.set(...stop.target);
    }
  });
  if (!stops.length) {
    // No scene: stand in the middle of the model, looking along its longer side.
    // (on the floor: the footings of a house reach below it)
    start.pos.set(centre.x, (Number.isFinite(floorY) ? floorY : lo.y) + EYE, centre.z);
    start.target.copy(start.pos).add(hi.x - lo.x > hi.z - lo.z ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 0, -1));
  }

  // ---------- drawing: only when something changed; a slow device gets fewer pixels ----------
  let dirty = true;
  let ratioCap = 2;
  let slowFrames = 0;
  function resize() {
    renderer.setPixelRatio(Math.min(devicePixelRatio, ratioCap));
    renderer.setSize(innerWidth, innerHeight, false);
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    dirty = true;
  }
  addEventListener('resize', resize);
  canvas.addEventListener('webglcontextrestored', () => {
    renderer.shadowMap.needsUpdate = true;
    dirty = true;
  });
  let last = performance.now();
  function frame(now) {
    requestAnimationFrame(frame);
    const gap = now - last;
    const dt = Math.min(0.05, gap / 1000);
    last = now;
    const padMoved = readPad(dt);
    const moved = step(dt) || padMoved || view.distance !== view.want;
    const doorsMoved = moveDoors(dt);
    if (doorsMoved && !baked) renderer.shadowMap.needsUpdate = true;
    if (!moved && !dirty && !doorsMoved) return;
    dirty = false;
    poseFigure(dt, player.pace > 0);
    placeCamera(dt);
    camera.updateMatrixWorld();
    sky.position.copy(camera.position);
    placeLamps(camera.position);
    if (!baked && radius > reach && sunAt.distanceTo(player.pos) > reach * 0.5) aimSun(sunAt.copy(player.pos));
    updateAim();
    const started = performance.now();
    renderer.render(scene, camera);
    if (moved && ratioCap > 0.75) {
      slowFrames = performance.now() - started > 30 || gap > 45 ? slowFrames + 1 : Math.max(0, slowFrames - 1);
      if (slowFrames > 40) {
        slowFrames = 0;
        ratioCap = ratioCap > 1 ? 1 : 0.75;
        resize();
      }
    }
  }

  goTo(start.pos.toArray(), start.target.toArray());
  resize();
  renderer.shadowMap.needsUpdate = true;
  renderer.compile(scene, camera);
  $('loader').hidden = true;
  document.body.classList.add('ready');
  requestAnimationFrame(frame);

  // For tests and recordings.
  window.__walk = {
    ready: true,
    info: () => ({ ...renderer.info.render, colliderTriangles: collider.attributes.position.count / 3, fly: player.fly, onGround: player.onGround, baked, doors: doors.filter((d) => !d.fixed).map((d) => +d.open.toFixed(2)), fixedPanels: doors.filter((d) => d.fixed).length }),
    where: () => ({ pos: player.pos.toArray(), yaw: player.yaw, pitch: player.pitch }),
    goTo: (i) => goTo(stops[i].pos, stops[i].target),
    place(pos, target) { goTo(pos, target); },
    third(distance) { view.want = distance; view.distance = distance; dirty = true; },
    doorList: () => doors.filter((d) => !d.fixed).map((d) => ({ guess: d.guess, mid: d.mid.toArray(), across: d.across.toArray(), width: d.width, height: d.height, swing: d.swing, open: d.open })),
    // What a click would do right now: the door under the crosshair, opened or closed. Returns its index, or -1.
    use() {
      placeCamera(1);
      camera.updateMatrixWorld();
      updateAim();
      return useDoor(aimed) ? doors.filter((d) => !d.fixed).indexOf(aimed) : -1;
    },
    // Walk for some seconds with these keys held, without waiting for the clock.
    simulate(codes, seconds) {
      codes.forEach((code) => keys.add(code));
      for (let t = 0; t < seconds; t += 1 / 60) { step(1 / 60); moveDoors(1 / 60); }
      codes.forEach((code) => keys.delete(code));
      dirty = true;
      return player.pos.toArray();
    },
  };
}

main().catch((error) => fail(L.failed, error));
