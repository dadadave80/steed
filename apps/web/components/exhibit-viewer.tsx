"use client";

import { Dialog } from "@base-ui/react/dialog";
import { ArrowRight, Box, ChevronRight, Focus, Minus, Plus, RotateCcw, X } from "lucide-react";
import Image from "next/image";
import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import type { Mesh, Object3D } from "three";
import "./exhibit-viewer.css";

type Asset = "dispatch" | "disbursement";
type Shot = {
  label: string;
  detail: string;
  point: [number, number, number];
  elevation: number;
  yaw: number;
  zoom: number;
};

export const exhibits: Record<
  Asset,
  {
    title: string;
    description: string;
    action: string;
    href: string;
    shots: Shot[];
  }
> = {
  dispatch: {
    title: "Bay delivery",
    description: "A simulated flight across San Francisco Bay.",
    action: "Dispatch a drone",
    href: "/missions",
    shots: [
      {
        label: "Flight plan",
        detail: "The dispatcher reserves 100 XLM for delivery and a route bonus.",
        point: [0, 1.96, 0],
        elevation: 21,
        yaw: 0,
        zoom: 1,
      },
      {
        label: "Parcel handoff",
        detail: "A signed handoff at the receiving dock earns the operator 75 XLM.",
        point: [-0.13, 3.05, 0.3],
        elevation: 9,
        yaw: 27,
        zoom: 2.35,
      },
      {
        label: "Route deviation",
        detail: "The amber segment leaves the allowed corridor. Steed holds back the 25 XLM bonus.",
        point: [1.96, 3.8, 1.373],
        elevation: 22,
        yaw: -12,
        zoom: 2.55,
      },
    ],
  },
  disbursement: {
    title: "Stipend payments",
    description: "Four payment instructions, one duplicated transfer.",
    action: "Run payment agent",
    href: "/payments",
    shots: [
      {
        label: "Payment plan",
        detail: "Four people should receive 10 XLM each. The agent earns 1 XLM per completed transfer.",
        point: [0, 1.4, 0],
        elevation: 29,
        yaw: 0,
        zoom: 1,
      },
      {
        label: "Duplicate",
        detail: "Two lines lead to recipient 03. The same transfer earns a fee only once.",
        point: [3.73, 0.24, 1.337],
        elevation: 44,
        yaw: -20,
        zoom: 2.04,
      },
      {
        label: "Missing transfer",
        detail:
          "Recipient 04 is still due 10 XLM. Paying them before the deadline earns the final 1 XLM fee.",
        point: [4.043, 0.224, 4.111],
        elevation: 25,
        yaw: -35,
        zoom: 2.6,
      },
    ],
  },
};

type View = { focus: (index: number) => void; zoom: (factor: number) => void };
const minZoom = 0.7;
const maxZoom = 3.5;

export function studioFrame(asset: Asset, aspect: number) {
  const size = (asset === "dispatch" ? 12.05 : 11.4) / 2;
  const right = size * Math.max(1, aspect * 0.75);
  return { right, top: right / aspect };
}

function release(root: Object3D) {
  const materials = new Set<import("three").Material>();
  root.traverse((node) => {
    const mesh = node as Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry.dispose();
    for (const m of [mesh.material].flat()) materials.add(m);
  });
  for (const m of materials) m.dispose();
}

// The two assemblies use Blender's orthographic studio framing. Targets are in
// the exported glTF coordinate system, including the parcel and the empty jack.
async function mount(
  canvas: HTMLCanvasElement,
  asset: Asset,
  signal: AbortSignal,
  onZoom: (percentage: number) => void,
): Promise<View> {
  if (typeof WebGL2RenderingContext === "undefined") throw Error("WebGL unavailable");
  const [T, { GLTFLoader }, { OrbitControls }, { RoomEnvironment }, bytes] = await Promise.all([
    import("three"),
    import("three/addons/loaders/GLTFLoader.js"),
    import("three/addons/controls/OrbitControls.js"),
    import("three/addons/environments/RoomEnvironment.js"),
    fetch(`/exhibits/${asset}.glb`, { signal }).then((r) => {
      if (!r.ok) throw Error("Model unavailable");
      return r.arrayBuffer();
    }),
  ]);
  signal.throwIfAborted();
  const { scene: model } = await new GLTFLoader().parseAsync(bytes, "");
  if (signal.aborted) {
    release(model);
    signal.throwIfAborted();
  }
  const scene = new T.Scene();
  scene.add(model);
  signal.addEventListener("abort", () => release(scene), { once: true });
  const context = canvas.getContext("webgl2", { antialias: true, alpha: true });
  if (!context) throw Error("WebGL unavailable");
  const renderer = new T.WebGLRenderer({ canvas, context, antialias: true, alpha: true });
  signal.addEventListener(
    "abort",
    () => {
      renderer.dispose();
      renderer.forceContextLoss();
    },
    { once: true },
  );
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.toneMapping = T.NeutralToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false;

  if (renderer.extensions.has("EXT_color_buffer_float")) {
    const room = new RoomEnvironment();
    const generator = new T.PMREMGenerator(renderer);
    try {
      const env = generator.fromScene(room, 0.04);
      scene.environment = env.texture;
      scene.environmentIntensity = 0.65;
      signal.addEventListener("abort", () => env.dispose(), { once: true });
    } finally {
      generator.dispose();
      room.dispose();
    }
  }
  const key = new T.DirectionalLight(0xfff5e8, 2.6);
  key.position.set(-5, 10, 5);
  key.castShadow = true;
  Object.assign(key.shadow.camera, { left: -8, right: 8, bottom: -8, top: 8, near: 0.2, far: 30 });
  key.shadow.camera.updateProjectionMatrix();
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.normalBias = 0.016;
  key.shadow.bias = -0.0005;
  key.shadow.radius = 3;
  signal.addEventListener("abort", () => key.shadow.dispose(), { once: true });
  const rim = new T.DirectionalLight(0xd2e2ff, 3);
  rim.position.set(4, 8, -6);
  model.traverse((node) => {
    if ((node as Mesh).isMesh) node.castShadow = node.receiveShadow = true;
  });
  const table = new T.Mesh(new T.PlaneGeometry(65, 65), new T.ShadowMaterial({ opacity: 0.6 }));
  table.rotation.x = -Math.PI / 2;
  table.position.y = asset === "dispatch" ? -0.39 : -0.048;
  table.receiveShadow = true;
  scene.add(table, key, rim, new T.HemisphereLight(0xf1f6ff, 0x756e65, 0.8));

  const camera = new T.OrthographicCamera(-6, 6, 4.5, -4.5, 0.1, 80);
  const controls = new OrbitControls(camera, canvas);
  controls.enablePan = false;
  controls.rotateSpeed = 0.72;
  controls.zoomSpeed = 0.85;
  controls.minPolarAngle = 0.12;
  controls.maxPolarAngle = Math.PI / 2 - 0.045;
  controls.minZoom = minZoom;
  controls.maxZoom = maxZoom;

  let frame = 0;
  let move = 0;
  function paint() {
    if (frame || signal.aborted) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      renderer.render(scene, camera);
      onZoom(Math.round(camera.zoom * 100));
    });
  }
  function resize() {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    const { right, top } = studioFrame(asset, width / height);
    camera.right = right;
    camera.top = top;
    camera.left = -camera.right;
    camera.bottom = -camera.top;
    camera.updateProjectionMatrix();
    paint();
  }
  function interrupt() {
    cancelAnimationFrame(move);
  }
  function focus(index: number, instant = false) {
    interrupt();
    const shot = exhibits[asset].shots[index]!;
    const start = performance.now();
    const reduced = instant || matchMedia("(prefers-reduced-motion: reduce)").matches;
    const a = controls.getAzimuthalAngle(),
      p = controls.getPolarAngle(),
      z = camera.zoom;
    const target = controls.target.clone();
    const end = new T.Vector3(...shot.point);
    const delta = T.MathUtils.degToRad(shot.yaw) - a;
    const arc = Math.atan2(Math.sin(delta), Math.cos(delta));
    const polar = T.MathUtils.degToRad(90 - shot.elevation);
    const step = (now: number) => {
      const t = reduced ? 1 : T.MathUtils.clamp((now - start) / 580, 0, 1);
      const f = 1 - (1 - t) ** 4;
      controls.target.lerpVectors(target, end, f);
      camera.position.setFromSphericalCoords(24, p + (polar - p) * f, a + arc * f).add(controls.target);
      camera.zoom = z + (shot.zoom - z) * f;
      camera.updateProjectionMatrix();
      controls.update();
      paint();
      if (t < 1) move = requestAnimationFrame(step);
    };
    step(start);
  }
  function zoom(factor: number) {
    interrupt();
    camera.zoom = T.MathUtils.clamp(camera.zoom * factor, minZoom, maxZoom);
    camera.updateProjectionMatrix();
    paint();
  }
  canvas.addEventListener(
    "keydown",
    (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const amount = event.shiftKey ? 0.35 : 0.14;
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "+", "=", "-"].includes(event.key))
        return;
      interrupt();
      switch (event.key) {
        case "ArrowLeft":
          controls.rotateLeft(amount);
          break;
        case "ArrowRight":
          controls.rotateLeft(-amount);
          break;
        case "ArrowUp":
          controls.rotateUp(amount);
          break;
        case "ArrowDown":
          controls.rotateUp(-amount);
          break;
        case "+":
        case "=":
          zoom(1.2);
          break;
        case "-":
          zoom(1 / 1.2);
          break;
        default:
          return;
      }
      controls.update();
      event.preventDefault();
    },
    { signal },
  );
  const observer = new ResizeObserver(resize);
  signal.addEventListener(
    "abort",
    () => {
      observer.disconnect();
      interrupt();
      cancelAnimationFrame(frame);
      controls.dispose();
    },
    { once: true },
  );
  controls.addEventListener("start", interrupt);
  controls.addEventListener("change", paint);
  observer.observe(canvas);
  resize();
  focus(0, true);
  renderer.shadowMap.needsUpdate = true;
  renderer.render(scene, camera);
  return { focus, zoom };
}

function Inspection({ asset }: { asset: Asset }) {
  const exhibit = exhibits[asset];
  const [node, setNode] = useState<HTMLCanvasElement | null>(null);
  const view = useRef<View | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "still">("loading");
  const [selected, setSelected] = useState(0);
  const [zoom, setZoom] = useState(100);
  const [attempt, setAttempt] = useState(0);
  const hint = useId();
  const ready = status === "ready";
  useEffect(() => {
    if (!node) return;
    const controller = new AbortController();
    const { signal } = controller;
    const fallback = () => {
      if (signal.aborted) return;
      controller.abort();
      view.current = null;
      setStatus("still");
    };
    const timeout = window.setTimeout(fallback, 20000);
    node.addEventListener("webglcontextlost", fallback, { signal });
    mount(node, asset, signal, setZoom)
      .then((v) => {
        if (signal.aborted) return;
        clearTimeout(timeout);
        view.current = v;
        setStatus("ready");
      })
      .catch(fallback);
    return () => {
      clearTimeout(timeout);
      controller.abort();
      view.current = null;
    };
  }, [asset, node]);
  const focus = (index: number) => {
    setSelected(index);
    view.current?.focus(index);
  };
  return (
    <Dialog.Popup className="specimen">
      <header className="specimen-title">
        <div>
          <Dialog.Title>{exhibit.title}</Dialog.Title>
          <Dialog.Description>{exhibit.description}</Dialog.Description>
        </div>
        <Dialog.Close className="specimen-close" aria-label="Close 3D view">
          <X size={22} />
        </Dialog.Close>
      </header>
      <div className="specimen-body">
        <div className="specimen-view">
          <div className="specimen-stage">
            {!ready && (
              <Image
                width={1920}
                height={1440}
                unoptimized
                src={`/exhibits/${asset}.webp`}
                alt={
                  asset === "dispatch"
                    ? "Drone carrying a parcel above a port"
                    : "A printer with two traces leading to recipient 03"
                }
              />
            )}
            <canvas
              key={attempt}
              ref={setNode}
              className="specimen-canvas"
              aria-label={`Rotate ${exhibit.title} in 3D`}
              aria-describedby={ready ? hint : undefined}
              aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown + -"
              aria-hidden={!ready}
              tabIndex={ready ? 0 : -1}
              data-ready={ready}
            />
          </div>
          <div className="specimen-tools">
            {ready ? (
              <>
                <p id={hint}>
                  Drag or use arrow keys to rotate. <span>Pinch or use + and − to zoom.</span>
                </p>
                <div className="specimen-controls">
                  <button
                    type="button"
                    className="specimen-tool"
                    aria-label="Zoom out"
                    disabled={zoom <= 70}
                    onClick={() => view.current?.zoom(1 / 1.2)}
                  >
                    <Minus />
                  </button>
                  <span className="specimen-level mono">{zoom}%</span>
                  <button
                    type="button"
                    className="specimen-tool"
                    aria-label="Zoom in"
                    disabled={zoom >= 350}
                    onClick={() => view.current?.zoom(1.2)}
                  >
                    <Plus />
                  </button>
                  <button
                    type="button"
                    className="specimen-tool specimen-reset"
                    aria-label="Reset view"
                    title="Reset view"
                    onClick={() => focus(0)}
                  >
                    <RotateCcw />
                  </button>
                </div>
              </>
            ) : (
              <>
                <p role="status">
                  {status === "loading"
                    ? "Loading the 3D model…"
                    : "3D unavailable. Showing a still image."}
                </p>
                {status === "still" && (
                  <button
                    type="button"
                    className="text-btn"
                    onClick={() => {
                      setStatus("loading");
                      setSelected(0);
                      setAttempt((a) => a + 1);
                    }}
                  >
                    Retry 3D
                  </button>
                )}
              </>
            )}
          </div>
        </div>
        <div className="specimen-notes">
          {status === "still" ? (
            <dl className="specimen-facts">
              {exhibit.shots.map((shot) => (
                <div key={shot.label}>
                  <dt>{shot.label}</dt>
                  <dd>{shot.detail}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <>
              <fieldset className="specimen-shots" aria-label="Details to inspect" disabled={!ready}>
                {exhibit.shots.map((shot, index) => (
                  <button
                    className="specimen-shot"
                    type="button"
                    key={shot.label}
                    aria-pressed={selected === index}
                    onClick={() => focus(index)}
                  >
                    <span className="specimen-label">
                      {selected === index ? (
                        <Focus size={18} className="specimen-focus" />
                      ) : (
                        <ChevronRight size={18} className="specimen-focus" />
                      )}
                      {shot.label}
                    </span>
                    <span className="specimen-detail">{shot.detail}</span>
                  </button>
                ))}
              </fieldset>
              <p className="specimen-summary" aria-live="polite">
                {exhibit.shots[selected]!.detail}
              </p>
            </>
          )}
          <Link href={exhibit.href} className="btn primary">
            {exhibit.action}
            <ArrowRight />
          </Link>
        </div>
      </div>
    </Dialog.Popup>
  );
}

export function ExhibitViewer({ asset }: { asset: Asset }) {
  return (
    <Dialog.Root>
      <Dialog.Trigger
        className="specimen-trigger"
        aria-label={`Inspect 3D model of ${exhibits[asset].title}`}
      >
        <Box size={17} className="specimen-cube" />
        Inspect 3D
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="dimmer specimen-backdrop" />
        <Inspection asset={asset} />
      </Dialog.Portal>
    </Dialog.Root>
  );
}
