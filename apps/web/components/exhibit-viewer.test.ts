import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as T from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { ExhibitViewer, exhibits, studioFrame } from "./exhibit-viewer";

const features = {
  dispatch: ["Parcel tape", "Route deviation"],
  disbursement: ["Fault guide", "Dark gasket"],
};

for (const asset of ["dispatch", "disbursement"] as const) {
  test(`${asset} initially serves just the accessible inspection trigger`, () => {
    const html = renderToStaticMarkup(createElement(ExhibitViewer, { asset }));
    expect(html).toContain(`aria-label="Inspect 3D model of ${exhibits[asset].title}"`);
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("<canvas");
    expect(html).not.toContain(".glb");
  });

  test(`${asset} fits on narrow and wide screens and each close-up centers the actual feature`, async () => {
    const bytes = await Bun.file(
      new URL(`../public/exhibits/${asset}.glb`, import.meta.url),
    ).arrayBuffer();
    const { scene } = await new GLTFLoader().parseAsync(bytes, "");
    scene.updateMatrixWorld(true);
    for (const [index, shot] of exhibits[asset].shots.entries()) {
      const target = new T.Vector3(...shot.point);
      for (const aspect of [0.8, 4 / 3, 1.8]) {
        const { right, top } = studioFrame(asset, aspect);
        const camera = new T.OrthographicCamera(-right, right, top, -top, 0.1, 80);
        camera.position
          .setFromSphericalCoords(
            24,
            T.MathUtils.degToRad(90 - shot.elevation),
            T.MathUtils.degToRad(shot.yaw),
          )
          .add(target);
        camera.lookAt(target);
        camera.zoom = shot.zoom;
        camera.updateProjectionMatrix();
        camera.updateMatrixWorld();
        if (index === 0) {
          const box = new T.Box3();
          const point = new T.Vector3();
          scene.traverse((node) => {
            if (!(node instanceof T.Mesh)) return;
            const positions = node.geometry.getAttribute("position");
            for (let i = 0; i < positions.count; i++) {
              box.expandByPoint(
                point.fromBufferAttribute(positions, i).applyMatrix4(node.matrixWorld).project(camera),
              );
            }
          });
          expect(box.isEmpty()).toBe(false);
          for (const edge of [box.min.x, box.max.x, box.min.y, box.max.y]) {
            expect(Math.abs(edge)).toBeLessThan(0.95);
          }
        } else {
          const ray = new T.Raycaster();
          ray.setFromCamera(new T.Vector2(), camera);
          const hit = ray.intersectObject(scene, true)[0]?.object as T.Mesh<
            T.BufferGeometry,
            T.Material
          >;
          expect(hit?.material.name).toBe(features[asset][index - 1]!);
        }
      }
    }
  });
}
