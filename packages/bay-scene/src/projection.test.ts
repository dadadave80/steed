import { expect, test } from "bun:test";
import { EXCEPTION_PROGRESS, missionTrace, REFERENCE, sampleDistance } from "@steed/mission";
import { PerspectiveCamera, Vector3 } from "three";
import { GEOGRAPHY, SECTOR_LABELS } from "./context";
import { type Camera, edge, exceptionLabel, framing } from "./projection";

const sizes = [
  [1280, 720],
  [1440, 784],
  [1440, 832],
  [1920, 920],
  [1920, 1012],
  [1600, 927],
  [1536, 690],
  [1120, 630],
  [1030, 678],
  [920, 510],
  [930, 640],
  [390, 762],
  [390, 787],
  [412, 915],
  [375, 680],
  [375, 688],
  [360, 630],
  [320, 510],
  [320, 688],
  [760, 590],
  [2560, 1260],
  [1560, 1080],
  [988, 890],
] as const;

test("the overview keeps every position visible and leaves room for the exception label", () => {
  for (const [width, height] of sizes) {
    const frame = framing({ width, height, zoom: 1, camera: "overview", compact: false }, 0.7, true);
    const points = missionTrace(true).map(frame.project);
    expect(
      points.every((p) => p.x > 20 && p.x < width - 20 && p.y > 20 && p.y < frame.usable - 20),
    ).toBeTrue();
    const label = exceptionLabel(frame, points);
    expect(label.score).toBe(0);
    expect(label.x + label.width).toBeLessThan(width);
    expect(label.y + label.height).toBeLessThan(frame.usable);
    if (frame.mobile) {
      // On narrow screens the dock caption must clear the aircraft's path
      // and fit in the map below the pin, above the mission sheet.
      const dock = points.at(-1)!;
      expect(frame.dockBelow).toBeTrue();
      expect(dock.x + 40).toBeLessThan(width);
      expect(dock.y + 55).toBeLessThan(frame.usable);
      if (height >= 688) expect(dock.y - 56 - 24).toBeGreaterThan(48);
    }
  }
});

test("the corridor edges are 50 horizontal metres from each reference point", () => {
  for (const edgePoints of [edge(-1), edge(1)]) {
    for (const [i, point] of edgePoints.entries())
      expect(sampleDistance(point, REFERENCE[i]!)).toBeCloseTo(50, 7);
  }
});

test("3D, SVG and no-WebGL projection agree at every sample under all camera modes", () => {
  const modes: Camera[] = ["overview", "follow", "exception"];
  let worstError = 0;
  for (const [width, height] of sizes)
    for (const mode of modes) {
      const f = framing(
        { width, height, camera: mode, compact: false, zoom: 1 },
        EXCEPTION_PROGRESS,
        true,
      );
      const { anchor, distance: d, focus, scale, pitch, angle, mapMatrix: m } = f;
      const camera = new PerspectiveCamera(
        (Math.atan(height / (2 * d * scale)) * 360) / Math.PI,
        width / height,
        1,
        30000,
      );
      camera.up.set(0, 0, 1);
      camera.setViewOffset(width, height, width / 2 - anchor.x, height / 2 - anchor.y, width, height);
      camera.position.set(
        focus.x - d * Math.sin(angle) * Math.sin(pitch),
        focus.y - d * Math.cos(angle) * Math.sin(pitch),
        d * Math.cos(pitch),
      );
      camera.lookAt(focus.x, focus.y, 0);
      camera.updateMatrixWorld();
      for (const point of [...missionTrace(true), ...SECTOR_LABELS.map((s) => s.at)]) {
        const svg = f.project(point);
        const xyz = new Vector3(point.x, point.y, 0).project(camera);
        const gl = { x: ((xyz.x + 1) * width) / 2, y: ((1 - xyz.y) * height) / 2 };
        const x = (point.x / GEOGRAPHY.spanX + 0.5) * 3200,
          y = (0.5 - point.y / GEOGRAPHY.spanY) * 2880;
        const w = m[3]! * x + m[7]! * y + m[15]!;
        const flat = {
          x: (m[0]! * x + m[4]! * y + m[12]!) / w,
          y: (m[1]! * x + m[5]! * y + m[13]!) / w,
        };
        worstError = Math.max(worstError, sampleDistance(svg, gl), sampleDistance(svg, flat));
      }
    }
  expect(worstError).toBeLessThan(0.001);
});
