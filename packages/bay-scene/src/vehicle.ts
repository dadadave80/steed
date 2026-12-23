import {
  BoxGeometry,
  type BufferGeometry,
  CircleGeometry,
  CylinderGeometry,
  DirectionalLight,
  DoubleSide,
  Group,
  HemisphereLight,
  type Material,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  RingGeometry,
  Scene,
  SphereGeometry,
  Vector3,
  type WebGLRenderer,
} from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";

// Model-space forward is +Y, up is +Z. The vehicle is a screen-scale map
// marker, with heading determined by the current measured segment.
export function vehicle(renderer: WebGLRenderer) {
  const world = new Scene();
  const camera = new OrthographicCamera(-2.32, 2.32, 1.93, -1.93, 0.1, 40);
  camera.up.set(0, 0, 1);
  const frame = new Group();
  world.add(frame);
  const sky = new HemisphereLight(0xd3ecff, 0x8c908d, 1.85);
  sky.position.set(0, 0, 3);
  const key = new DirectionalLight(0xffe6bc, 3.2);
  key.position.set(4, -5, 5);
  const rim = new DirectionalLight(0xf7fdff, 4.8);
  rim.position.set(-1, 3, 1.9);
  world.add(sky, key, rim);
  const rotors: { blade: Mesh; phase: number; direction: number }[] = [];
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const surface = (color: number, metalness = 0.25, roughness = 0.5) =>
    new MeshStandardMaterial({ color, metalness, roughness });
  const metal = surface(0xb5bdba, 0.64, 0.28),
    graphite = surface(0x272e31, 0.38),
    carbon = surface(0x0b1216, 0.24),
    armor = surface(0x889398, 0.52),
    gold = surface(0xf6a836, 0.15),
    strap = surface(0x382d22, 0.24),
    lime = surface(0xbcff21, 0.1),
    lens = surface(0x30859b, 0.8, 0.1);
  const lamp = new MeshBasicMaterial({ color: 0xff7936 }),
    tail = new MeshBasicMaterial({ color: 0xc6fb31 });
  const blur = new MeshBasicMaterial({
    color: 0x141c1d,
    opacity: 0.27,
    transparent: true,
    side: DoubleSide,
    depthWrite: false,
  });
  const bladeLight = new MeshBasicMaterial({
    color: 0xfeffff,
    opacity: 0.42,
    transparent: true,
    side: DoubleSide,
    depthWrite: false,
  });
  function part(geometry: BufferGeometry, mat: Material, x: number, y: number, z: number) {
    const item = new Mesh(geometry, mat);
    item.position.set(x, y, z);
    frame.add(item);
    geometries.add(geometry);
    materials.add(mat);
    return item;
  }
  function box(mat: Material, x: number, y: number, z: number, w: number, d: number, h: number, r = 0) {
    return part(r ? new RoundedBoxGeometry(w, d, h, 2, r) : new BoxGeometry(w, d, h), mat, x, y, z);
  }
  function cylinder(mat: Material, x: number, y: number, z: number, r: number, h: number) {
    const motor = part(new CylinderGeometry(r, r, h, 20), mat, x, y, z);
    motor.rotation.x = Math.PI / 2;
    return motor;
  }
  function strut(a: Vector3, b: Vector3, r: number, mat: Material) {
    const rod = part(new CylinderGeometry(r, r, a.distanceTo(b), 10), mat, 0, 0, 0);
    rod.position.lerpVectors(a, b, 0.5);
    rod.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), b.clone().sub(a).normalize());
  }
  box(carbon, 0, 0, 0.04, 0.98, 1.44, 0.38, 0.1);
  box(metal, 0, 0.07, 0.22, 0.92, 1.29, 0.25, 0.09);
  box(graphite, 0, -0.04, 0.34, 0.72, 1.04, 0.17, 0.055);
  box(armor, 0, 0.12, 0.435, 0.63, 0.6, 0.03);
  box(lime, 0, -0.08, 0.46, 0.42, 0.058, 0.026);
  for (let i = 0; i < 4; i++) box(carbon, 0, -0.23 - i * 0.07, 0.425, 0.5, 0.036, 0.034);
  // Suspended parcel, corner straps and supporting rail.
  box(graphite, 0, -0.02, -0.19, 1.04, 1.13, 0.13, 0.03);
  box(gold, 0, -0.02, -0.53, 0.92, 1.01, 0.62, 0.045);
  for (const side of [-1, 1]) {
    box(strap, 0.285 * side, -0.02, -0.53, 0.066, 1.04, 0.63);
    box(strap, 0, 0.29 * side, -0.53, 0.944, 0.065, 0.63);
    box(metal, side * 0.64, 0, -0.92, 0.075, 1.38, 0.083, 0.025);
    for (const end of [-1, 1]) {
      strut(
        new Vector3(side * 0.41, end * 0.4, -0.09),
        new Vector3(side * 0.64, end * 0.54, -0.91),
        0.046,
        graphite,
      );
      strut(
        new Vector3(side * 0.34, end * 0.46, 0.13),
        new Vector3(side * 1.29, end * 0.95, 0.21),
        0.088,
        graphite,
      );
      strut(
        new Vector3(side * 0.46, end * 0.35, 0.2),
        new Vector3(side * 1.27, end * 0.94, 0.26),
        0.028,
        metal,
      );
      const x = side * 1.29,
        y = end * 0.95;
      cylinder(carbon, x, y, 0.24, 0.138, 0.29);
      cylinder(metal, x, y, 0.32, 0.148, 0.063);
      cylinder(end === 1 ? lamp : tail, x, y, 0.185, 0.148, 0.045);
      cylinder(carbon, x, y, 0.46, 0.07, 0.125);
      part(new CircleGeometry(0.76, 50), blur, x, y, 0.48);
      part(new RingGeometry(0.747, 0.762, 52), bladeLight, x, y, 0.484);
      const blade = box(graphite, x, y, 0.48, 1.52, 0.066, 0.018);
      rotors.push({ blade, phase: side * Math.PI * 0.13 + end * 0.31, direction: side * end });
    }
  }
  part(new SphereGeometry(0.157, 16, 12), carbon, 0, 0.755, 0.015);
  part(new SphereGeometry(0.092, 16, 12), lens, 0, 0.86, 0.015);
  return {
    draw(heading: number, bearing: number, rotorAngle: number) {
      const pitch = 1.23;
      camera.position.set(
        -Math.sin(bearing) * Math.sin(pitch) * 10,
        -Math.cos(bearing) * Math.sin(pitch) * 10,
        Math.cos(pitch) * 10,
      );
      camera.lookAt(0, 0, -0.085);
      frame.rotation.z = (-heading * Math.PI) / 180;
      for (const { blade, phase, direction } of rotors)
        blade.rotation.z = phase + rotorAngle * direction;
      renderer.render(world, camera);
    },
    dispose() {
      for (const mesh of geometries) mesh.dispose();
      for (const material of materials) material.dispose();
    },
  };
}
