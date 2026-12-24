import {
  ALLOWANCE_METRES,
  EXCEPTION_INDEX,
  flightAt,
  type Horizontal,
  missionTrace,
  REFERENCE,
} from "@steed/mission";
import { GEOGRAPHY } from "./context";

export type Camera = "overview" | "follow" | "exception";
export interface Viewport {
  width: number;
  height: number;
  compact: boolean;
  camera: Camera;
  zoom: number;
}
export interface ScreenPoint {
  x: number;
  y: number;
}

export function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

export function framing(view: Viewport, progress: number, deviation: boolean) {
  const { width, height, compact, camera } = view;
  const mobile = width < 760;
  const reserved = compact ? 0 : Math.min(mobile ? 290 : 125, height * 0.48);
  const usable = height - reserved;
  const marginX = compact
    ? width * 0.115
    : mobile
      ? Math.min(width * 0.15, 72)
      : Math.max(122, width * 0.12);
  const marginY = compact ? usable * 0.2 : usable * (mobile ? 0.212 : 0.218);
  const spanX = width - 2 * marginX;
  const spanY = usable - 2 * marginY;
  const from = REFERENCE[0]!,
    to = REFERENCE[REFERENCE.length - 1]!;
  const dx = to.x - from.x,
    dy = to.y - from.y;
  const pitch = camera === "exception" ? 0.62 : mobile && !compact ? 1.008 : 1.3;
  const angle = clamp(Math.atan2(spanY / Math.cos(pitch), spanX) - Math.atan2(dy, dx), -0.69, 0.09);
  const c = Math.cos(angle),
    s = Math.sin(angle),
    k = Math.cos(pitch);
  const zoom = clamp(Number.isFinite(view.zoom) ? view.zoom : 1, 1, 4);
  const magnification = clamp(
    zoom * (camera === "follow" ? 1.85 : camera === "exception" ? 3.15 : 1),
    1,
    5,
  );
  const fit = Math.min(spanX / (dx * c - dy * s), spanY / ((dx * s + dy * c) * k));
  const distance = mobile || height > width * 0.7 ? 17500 : 7350;
  const depth = Math.sin(pitch) / distance;
  // Keep the endpoints framed symmetrically under perspective. Follow and
  // exception modes instead center the selected sample on the anchor.
  const shift = camera === "overview" ? ((dx * s + dy * c) / 2) * depth : 0;
  const scale = magnification * fit * (1 - shift * shift);
  const focus =
    camera === "follow"
      ? flightAt(progress, deviation)
      : camera === "exception"
        ? missionTrace(deviation)[EXCEPTION_INDEX - 1]!
        : { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  const halfHeight = ((dx * s + dy * c) / 2) * k * fit;
  let centerY = usable * (mobile ? 0.51 : 0.596);
  // Leave space for the elevated drone under the phone toolbar at arrival
  // and for the start caption above the sheet on short screens.
  if (mobile && !compact && camera === "overview") {
    centerY = Math.min(usable - halfHeight - 38, Math.max(centerY, halfHeight + 136));
  }
  const anchor = {
    x: width * (camera === "exception" && mobile ? 0.585 : 0.5) + ((dx * c - dy * s) / 2) * fit * shift,
    y: centerY - halfHeight * shift,
  };
  const homogeneous = (point: Horizontal) => {
    const x = point.x - focus.x,
      y = point.y - focus.y;
    const cross = x * c - y * s,
      away = x * s + y * c;
    const w = 1 + away * depth;
    return { x: anchor.x * w + cross * scale, y: anchor.y * w - away * k * scale, w };
  };
  const project = (point: Horizontal): ScreenPoint => {
    const { x, y, w } = homogeneous(point);
    return { x: x / w, y: y / w };
  };
  const { spanX: metresX, spanY: metresY } = GEOGRAPHY;
  // CSS matrix3d projects the same EPSG:4326 image without vertical relief.
  const topLeft = homogeneous({ x: -metresX / 2, y: metresY / 2 });
  const topRight = homogeneous({ x: metresX / 2, y: metresY / 2 });
  const lowerLeft = homogeneous({ x: -metresX / 2, y: -metresY / 2 });
  const mapMatrix = [
    (topRight.x - topLeft.x) / 3200,
    (topRight.y - topLeft.y) / 3200,
    0,
    (topRight.w - topLeft.w) / 3200,
    (lowerLeft.x - topLeft.x) / 2880,
    (lowerLeft.y - topLeft.y) / 2880,
    0,
    (lowerLeft.w - topLeft.w) / 2880,
    0,
    0,
    1,
    0,
    topLeft.x,
    topLeft.y,
    0,
    topLeft.w,
  ];
  return {
    width,
    height,
    compact,
    mobile,
    dockBelow: mobile && camera === "overview" && zoom === 1,
    usable,
    reserved,
    focus,
    anchor,
    distance,
    scale,
    angle,
    pitch,
    project,
    mapMatrix,
  };
}
export type Frame = ReturnType<typeof framing>;

/** A display guide through the edges of the 16 sampled test discs. */
export function edge(side: -1 | 1) {
  return REFERENCE.map(({ x, y }, i) => {
    const before = REFERENCE[Math.max(0, i - 1)]!;
    const after = REFERENCE[Math.min(i + 1, REFERENCE.length - 1)]!;
    const dx = after.x - before.x,
      dy = after.y - before.y;
    const factor = (side * ALLOWANCE_METRES) / Math.hypot(dx, dy);
    return { x: x + dy * factor, y: y - dx * factor };
  });
}

export function polyline(points: readonly ScreenPoint[]) {
  return points.map(({ x, y }) => `${x.toFixed(2)},${y.toFixed(2)}`).join(" ");
}

/** Select one fixed label position for the entire overview replay. The
 * exclusion boxes reserve clearance for all 16 aircraft positions, not only
 * the current one, so the label never jumps while the pilot scrubs. */
export function exceptionLabel(frame: Frame, points: readonly ScreenPoint[]) {
  const { width, usable, mobile } = frame;
  const sample = points[EXCEPTION_INDEX - 1]!;
  const short = width < 1110;
  const w = short ? 150 : 216,
    h = mobile ? 31 : 34;
  const left = mobile ? -w - 64 : 78;
  const options = [
    [left, mobile ? -94 : -145],
    [left, mobile ? -118 : -184],
    [-w - 88, -143],
    [-w / 2, -173],
    [left, -221],
    [left, 54],
    [-w - 60, -78],
    [48, 80],
  ] as const;
  const candidates = options.map(([dx, dy]) => {
    const x = clamp(sample.x + dx, 8, Math.max(8, width - w - (mobile ? 8 : 79)));
    const minY = mobile ? 59 : 12;
    const y = clamp(sample.y + dy, minY, Math.max(minY, usable - h - 18));
    const hits = (x0: number, y0: number, x1: number, y1: number) =>
      x0 < x + w && x1 > x && y0 < y + h && y1 > y;
    let score = !mobile && hits(0, 0, 363, 388) ? 100 : 0;
    const m = mobile ? 46 : Math.max(66, width * 0.049);
    for (const p of points) {
      if (hits(p.x - 13, p.y - 16, p.x + 13, p.y + 16)) score += 30;
      if (hits(p.x - m, p.y - (mobile ? 85 : 120), p.x + m, p.y - (mobile ? 24 : 37))) score += 10;
    }
    const end = points.at(-1)!;
    const dockCollision = frame.dockBelow
      ? hits(end.x - 40, end.y - 28, end.x + 44, end.y + 60)
      : hits(end.x - (mobile ? 100 : 16), end.y - 40, end.x + (mobile ? 16 : 115), end.y + 15);
    if (dockCollision) score += 30;
    const clearance = mobile && y + h < sample.y ? 64 * Math.sign(x + w / 2 - sample.x) : 0;
    const leaderX = clamp(sample.x + clearance, x + 4, x + w - 4);
    const leaderY = clamp(sample.y, y + 5, y + h - 5);
    return { x, y, leaderX, leaderY, short, width: w, height: h, score };
  });
  return candidates.reduce((best, entry) => (entry.score < best.score ? entry : best));
}
