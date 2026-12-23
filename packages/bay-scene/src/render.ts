import { WebGLRenderer } from "three";
import type { Frame } from "./projection";
import { terrain } from "./terrain";
import { vehicle } from "./vehicle";

export type SceneState = "flat" | "relief";
export interface Renderer {
  draw(frame: Frame, heading: number, rotorAngle: number): void;
  destroy(): void;
}

function newRenderer() {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("webgl2", {
    alpha: true,
    antialias: true,
    premultipliedAlpha: true,
  });
  if (!context) return null;
  const renderer = new WebGLRenderer({ canvas, context, alpha: true, antialias: true });
  renderer.setClearColor(0, 0);
  return renderer;
}

/** Splitting the small moving vehicle from the map lets a normal replay
 * reuse the terrain frame. There is no second animation loop. */
export async function createRenderer(
  ground: HTMLElement,
  marker: HTMLElement,
  base: string,
  signal: AbortSignal,
  onLost: () => void,
): Promise<Renderer | null> {
  if (signal.aborted) return null;
  const board = newRenderer();
  if (!board) return null;
  const craft = newRenderer();
  let map: Awaited<ReturnType<typeof terrain>> | undefined;
  let model: ReturnType<typeof vehicle> | undefined;
  function lost(e: Event) {
    e.preventDefault();
    if (!signal.aborted) onLost();
  }
  function destroy() {
    map?.dispose();
    model?.dispose();
    for (const renderer of [board, craft]) {
      if (!renderer) continue;
      renderer.domElement.removeEventListener("webglcontextlost", lost);
      renderer.domElement.remove();
      renderer.dispose();
      renderer.forceContextLoss();
    }
  }
  if (!craft) {
    destroy();
    return null;
  }
  try {
    map = await terrain(board, base);
    if (signal.aborted) {
      destroy();
      return null;
    }
    model = vehicle(craft);
    for (const renderer of [board, craft])
      renderer.domElement.addEventListener("webglcontextlost", lost);
    ground.append(board.domElement);
    marker.append(craft.domElement);
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 1.75);
    board.setPixelRatio(pixelRatio);
    craft.setPixelRatio(2);
    craft.setSize(168, 140, false);
    let last: Frame | undefined;
    let lastHeading = Number.NaN;
    let lastPhase = Number.NaN;
    return {
      draw(frame, heading, rotorAngle) {
        const resize = !last || last.width !== frame.width || last.height !== frame.height;
        if (resize) board.setSize(frame.width, frame.height, false);
        if (
          resize ||
          !last ||
          last.angle !== frame.angle ||
          last.scale !== frame.scale ||
          last.focus.x !== frame.focus.x ||
          last.focus.y !== frame.focus.y ||
          last.anchor.y !== frame.anchor.y
        )
          map!.draw(frame);
        if (!last || lastHeading !== heading || last.angle !== frame.angle || lastPhase !== rotorAngle)
          model!.draw(heading, frame.angle, rotorAngle);
        lastPhase = rotorAngle;
        last = frame;
        lastHeading = heading;
      },
      destroy,
    };
  } catch (error) {
    destroy();
    throw error;
  }
}
