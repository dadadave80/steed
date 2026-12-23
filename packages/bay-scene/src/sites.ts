import { REFERENCE } from "@steed/mission";
import {
  BoxGeometry,
  Color,
  DirectionalLight,
  HemisphereLight,
  InstancedMesh,
  Matrix4,
  MeshStandardMaterial,
  type Scene,
} from "three";

/** The two simulated depots are an explicit overlay on the dated terrain.
 * Meter-scale parts share one geometry, material and draw call. */
export function installSites(scene: Scene) {
  const parts: { matrix: Matrix4; color: Color }[] = [];
  const steel = 0x39474b,
    slate = 0x647373,
    aluminium = 0xc0cbc6,
    glass = 0x164452,
    timber = 0x968774,
    warning = 0xeca440,
    rust = 0xac5936,
    concrete = 0x757e78;

  for (const terminal of [false, true]) {
    const anchor = terminal ? REFERENCE.at(-1)! : REFERENCE[0]!;
    const platform = new Matrix4().makeRotationZ(terminal ? 0.23 : -0.08);
    platform.setPosition(anchor.x + (terminal ? -60 : -81), anchor.y + (terminal ? 65 : -33), 0);
    const box = (
      x: number,
      y: number,
      z: number,
      w: number,
      d: number,
      h: number,
      c: number,
      yaw = 0,
    ) => {
      const local = new Matrix4().makeRotationZ(yaw).multiply(new Matrix4().makeScale(w, d, h));
      local.setPosition(x, y, z);
      parts.push({ matrix: platform.clone().multiply(local), color: new Color(c) });
    };
    // Berth and breakwater.
    box(0, 0, 5, 158, 72, 10, steel);
    box(0, 0, 11, 158, 72, 2, concrete);
    box(0, -35, 12.3, 158, 2, 0.6, timber);
    for (let k = -6; k <= 6; k++) {
      box(k * 12, -37, 5, 3, 3, 11, steel);
      if (k % 2 === 0) box(k * 12, -34, 13, 2, 2, 2, warning);
    }
    // Service deck to the fictional hub coordinate.
    box(62, terminal ? -43 : 26, 9, 26, 46, 7, slate);
    for (const x of [-43, -4]) {
      box(x, 10, 24, 32, 32, 24, slate);
      box(x, 10, 37, 34, 34, 2, aluminium);
      box(x - 9, 14, 39, 11, 9, 3, slate);
      box(x, -6, 27, 31, 1, 4, glass);
      for (const bay of [-8, 7]) {
        box(x + bay, -6, 18, 11, 1, 12, steel);
        box(x + bay, -7, 24, 12, 2, 1.4, warning);
      }
    }
    // Stacked freight and a gantry crane above the water.
    for (let i = 0; i < 5; i++) {
      const color = [steel, aluminium, rust, glass, warning][i]!;
      box(i * 16 - 56, -23, 15, 14, 7, 6, color);
      if (i % 2 === 0) box(i * 16 - 56, -23, 21, 14, 7, 6, aluminium);
    }
    for (const x of [30, 48]) {
      box(x, -8, 33, 3, 3, 42, warning);
      box(x, -8, 56, 4, 45, 4, warning);
      box(x, -26, 33, 3, 3, 42, warning);
    }
    box(39, -8, 57, 22, 4, 4, warning);
    box(39, -24, 56, 22, 4, 3, warning);
    box(39, -16, 52, 7, 9, 7, steel);
    box(39, -21, 52, 6, 2, 5, glass);
    box(65, 18, 28, 2, 2, 32, aluminium);
    box(65, 18, 45, 4, 4, 2, warning);
  }
  const geometry = new BoxGeometry();
  const material = new MeshStandardMaterial({ metalness: 0.12, roughness: 0.67 });
  const sites = new InstancedMesh(geometry, material, parts.length);
  for (const [index, entry] of parts.entries()) {
    sites.setMatrixAt(index, entry.matrix);
    sites.setColorAt(index, entry.color);
  }
  const ambient = new HemisphereLight(0xc2d2de, 0x627379, 1.4);
  ambient.position.set(0, 0, 1);
  const sun = new DirectionalLight(0xffedbf, 2.3);
  sun.position.set(5, -1, 4);
  scene.add(ambient, sun, sites);
  return () => {
    sites.dispose();
    material.dispose();
    geometry.dispose();
  };
}
