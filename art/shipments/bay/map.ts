import { WebGLRenderer } from "../../../packages/bay-scene/node_modules/three";
import { framing } from "../../../packages/bay-scene/src/projection";
import { terrain } from "../../../packages/bay-scene/src/terrain";
import { REFERENCE } from "../../../packages/mission/src/index";

type Size = {
  w: number;
  h: number;
  view: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  dpr: number;
};

// Same camera as the app's bay, drawn on a larger canvas so a wide, short stage still has sea at its edges.
async function draw(o: Size) {
  const canvas = document.createElement("canvas");
  document.body.append(canvas);
  const context = canvas.getContext("webgl2", {
    alpha: true,
    antialias: true,
    preserveDrawingBuffer: true,
  }) as WebGL2RenderingContext;
  const renderer = new WebGLRenderer({ canvas, context, alpha: true, antialias: true });
  renderer.setClearColor(0, 0);
  renderer.setPixelRatio(o.dpr);
  const width = o.w + o.left + o.right;
  const height = o.h + o.top + o.bottom;
  renderer.setSize(width, height, false);
  const frame = framing(
    { width: o.w, height: o.view, compact: false, camera: "overview", zoom: 1 },
    0,
    false,
  );
  const map = await terrain(renderer, "/");
  map.draw({
    ...frame,
    width,
    height,
    anchor: { x: frame.anchor.x + o.left, y: frame.anchor.y + o.top },
  });
  const points = REFERENCE.map((point) => frame.project(point)).map((p) => [p.x + o.left, p.y + o.top]);
  return { url: canvas.toDataURL("image/png"), points };
}

Object.assign(window, { draw });
