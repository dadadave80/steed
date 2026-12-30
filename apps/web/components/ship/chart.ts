// The live map of the bay, drawn as fine lines. It draws the facts it is given and nothing else: real heights as contour
// lines, the shore as a pen line, the trips, and the box only where a record says it is. Colours come from tokens.css.
import {
  clamp,
  type Flat,
  groundF,
  groundV,
  lineF,
  lineV,
  mix,
  models,
  mul,
  type Pen,
  type Point,
  place,
  RISE,
  solidF,
  solidV,
  TALL,
  WIDE,
} from "./chart-parts";
import { BENDS, type MapFacts, type MapLeg, PLACES, type Way } from "./map-facts";

export type Handle = {
  set(facts: MapFacts): void;
  turn(around: number, over: number): void;
  zoom(by: number): void;
  reset(): void;
  dispose(): void;
};
/** Where the eye is. x, y is what it looks at, around and over are angles, and far is how far it stands back. */
export type View = {
  x: number;
  y: number;
  around: number;
  over: number;
  far: number;
  /** Moves the drawing in its picture, in halves of the picture. */
  shift?: Flat;
  /** The size of vehicles, stops and box, and the width of a trip's line. */
  scale?: number;
  track?: number;
  /** The width for its height this view was made for. In a narrower picture the eye steps back. */
  fits?: number;
  /** The land fades between these two distances from what the eye looks at. */
  clear?: Flat;
};
/** Where a name stands from the thing it names. side is the end of the words that is at the thing. */
export type Spot = { off: Flat; side?: "left" | "mid"; gap?: number; only?: "wide" | "phone" };
/** How one screen shows the map. Without a pose the eye finds the whole route, or the trip in focus, by itself. */
export type Pose = {
  view: View;
  /** What is different below the width wide, and in a tall picture there. */
  phone?: Partial<View>;
  tall?: Partial<View>;
  wide?: number;
  /** The view of the page before, to move in from. */
  from?: Partial<View>;
  /** What is written on the picture, by stop and by trip. A name that is left out is not written there. */
  names?: {
    stops?: { readonly [position: number]: Spot };
    legs?: { readonly [position: number]: Spot };
  };
  /** Where a finished trip's vehicle is drawn along its line. Only for an example that says it is one. */
  crafts?: { readonly [position: number]: number };
  /** The drawing keeps clear of these elements of the page. */
  words?: string;
  pad?: number;
  /** Once, when it opens: the box makes its whole journey. Only for an example that says it is one. */
  intro?: boolean;
};
export type Stage = {
  canvas: HTMLCanvasElement;
  tags: HTMLElement;
  facts: MapFacts;
  pose?: Pose;
  /** Reduced motion: every change still happens, at once. */
  calm: boolean;
  signal: AbortSignal;
  drawn(): void;
  lost(): void;
};

type Ink = readonly [number, number, number, number];
const TONES = {
  low: "--map-low",
  high: "--map-high",
  contour: "--map-contour",
  bold: "--map-contour-bold",
  water: "--map-water",
  shore: "--map-shore",
  pen: "--map-pen",
  body: "--map-body",
  shade: "--map-shade",
  hollow: "--map-hollow",
  none: "--map-none",
  case: "--map-case",
  lime: "--lime",
  orange: "--orange",
} as const;
type Tone = keyof typeof TONES;
/**
 * What fills a trip's line, and what goes round it. Lime and orange are the two proven results and nothing else, so a
 * trip that is late is a broken line and not an orange one. null: a thin line of dashes.
 */
export const LINES: Record<Way, { fill: Tone; round: Tone; broken?: true; runs?: true } | null> = {
  plan: null,
  open: { fill: "hollow", round: "pen" },
  moving: { fill: "hollow", round: "pen", runs: true },
  late: { fill: "hollow", round: "pen", broken: true },
  cold: { fill: "lime", round: "case" },
  warm: { fill: "orange", round: "case" },
  unproven: { fill: "none", round: "pen" },
  ended: { fill: "none", round: "none" },
};
/** No record says where on the way a vehicle is, so it stands at one of three places and never between them. */
const REST = { from: 0.1, way: 0.5, to: 0.9 } as const;
const spot = ([x, y]: readonly [number, number]): Flat => [
  (x / 1200 - 0.5) * WIDE,
  (0.5 - y / 1080) * TALL,
];

/** Heights in metres, and the distance to the shore in the relief's own pixels, below 0 on water. */
export function shoreOf(
  height: Float32Array,
  land: Uint8Array,
  wide: number,
  tall: number,
  unit: number,
) {
  const big = 1e9;
  // The distance from every point to the nearest one of a kind, exact, one row and one column at a time.
  const far = (kind: 0 | 1) => {
    const square = new Float32Array(wide * tall);
    for (let i = 0; i < square.length; i++) square[i] = land[i] === kind ? 0 : big;
    const longest = Math.max(wide, tall);
    const f = new Float32Array(longest);
    const v = new Int32Array(longest);
    const z = new Float32Array(longest + 1);
    const line = (from: number, step: number, n: number) => {
      for (let q = 0; q < n; q++) f[q] = square[from + q * step] as number;
      let k = 0;
      v[0] = 0;
      z[0] = -big;
      z[1] = big;
      for (let q = 1; q < n; q++) {
        let s = 0;
        for (;;) {
          const p = v[k] as number;
          s = ((f[q] as number) + q * q - ((f[p] as number) + p * p)) / (2 * q - 2 * p);
          if (s > (z[k] as number) || k === 0) break;
          k--;
        }
        if (s > (z[k] as number)) k++;
        else s = -big;
        v[k] = q;
        z[k] = s;
        z[k + 1] = big;
      }
      k = 0;
      for (let q = 0; q < n; q++) {
        while ((z[k + 1] as number) < q) k++;
        const p = v[k] as number;
        square[from + q * step] = (q - p) * (q - p) + (f[p] as number);
      }
    };
    for (let x = 0; x < wide; x++) line(x, wide, tall);
    for (let y = 0; y < tall; y++) line(y * wide, 1, wide);
    return square;
  };
  const toLand = far(1);
  const toWater = far(0);
  const shore = new Float32Array(wide * tall);
  for (let i = 0; i < shore.length; i++)
    shore[i] =
      (land[i] ? Math.sqrt(toWater[i] as number) - 0.5 : 0.5 - Math.sqrt(toLand[i] as number)) * unit;
  // Both are smoothed a little, so that a contour is a drawn line and not the edge of a grid.
  const smooth = (data: Float32Array, times: number) => {
    const out = new Float32Array(data.length);
    const pass = (
      from: Float32Array,
      to: Float32Array,
      step: number,
      n: number,
      rows: number,
      row: number,
    ) => {
      for (let r = 0; r < rows; r++)
        for (let q = 0; q < n; q++) {
          const at = (d: number) => from[r * row + clamp(q + d, 0, n - 1) * step] as number;
          to[r * row + q * step] = (at(-2) + at(2) + 4 * (at(-1) + at(1)) + 6 * at(0)) / 16;
        }
    };
    for (let i = 0; i < times; i++) {
      pass(data, out, 1, wide, tall, wide);
      pass(out, data, wide, tall, wide, 1);
    }
  };
  smooth(height, 2);
  smooth(shore, 1);
  return shore;
}

async function readBay(signal: AbortSignal) {
  const [wide, tall] = [600, 540];
  const image = new Image();
  image.src = "/bay/relief.png";
  await image.decode();
  signal.throwIfAborted();
  const pen = Object.assign(document.createElement("canvas"), { width: wide, height: tall }).getContext(
    "2d",
    { willReadFrequently: true },
  );
  if (!pen) throw Error("The relief could not be read");
  pen.drawImage(image, 0, 0, wide, tall);
  const raw = pen.getImageData(0, 0, wide, tall).data;
  const height = new Float32Array(wide * tall);
  const land = new Uint8Array(wide * tall);
  for (let i = 0; i < land.length; i++) {
    if ((raw[i * 4 + 3] as number) < 128) continue;
    land[i] = 1;
    // The grey is the root of the height: see packages/bay-scene.
    height[i] = ((raw[i * 4] as number) / 12) ** 2;
  }
  const shore = shoreOf(height, land, wide, tall, 1200 / wide);
  const both = new Float32Array(wide * tall * 2);
  for (let i = 0; i < land.length; i++) {
    both[i * 2] = height[i] as number;
    both[i * 2 + 1] = shore[i] as number;
  }
  /** The ground's height in the world. It runs down to the water, so the shore has no step. */
  const highAt = (x: number, y: number) => {
    const u = clamp((x / WIDE + 0.5) * wide - 0.5, 0, wide - 1.001);
    const v = clamp((0.5 - y / TALL) * tall - 0.5, 0, tall - 1.001);
    const [i, j] = [Math.floor(u), Math.floor(v)];
    const at = (c: number, r: number) => {
      const s = clamp((shore[r * wide + c] as number) / 7, 0, 1);
      return (height[r * wide + c] as number) * s * s * (3 - 2 * s);
    };
    return (
      mix(mix(at(i, j), at(i + 1, j), u - i), mix(at(i, j + 1), at(i + 1, j + 1), u - i), v - j) * RISE
    );
  };
  return { wide, tall, both, highAt };
}

type Program = {
  p: WebGLProgram;
  u: Record<string, WebGLUniformLocation | null>;
  at(n: string): number;
};
type Mesh = { vao: WebGLVertexArrayObject; n: number };
type Leg = {
  facts: MapLeg;
  path: Point[];
  run: number[];
  long: number;
  line: Mesh;
  under: Mesh | null;
  /** Where the vehicle is along the line and where it goes. up: 0 on the ground beside a stop, 1 in the air. */
  t: number;
  goal: number;
  up: number;
  upGoal: number;
  shown: boolean;
};
type Tag = {
  el: HTMLElement;
  post: HTMLElement;
  stop?: number;
  leg?: number;
  spots: Spot[];
  now: number;
  w: number;
  h: number;
};
type Rect = readonly [number, number, number, number];
const apart = (a: Rect, b: Rect) => a[2] <= b[0] || b[2] <= a[0] || a[3] <= b[1] || b[3] <= a[1];

export async function start(stage: Stage): Promise<Handle> {
  const { canvas, tags, pose, calm, signal } = stage;
  const bay = await readBay(signal);
  const context = canvas.getContext("webgl2", {
    antialias: true,
    alpha: true,
    premultipliedAlpha: true,
  });
  if (!context) throw Error("WebGL 2 did not start");
  const gl = context;
  let facts = stage.facts;
  let gone = false;

  const program = (v: string, f: string): Program => {
    const p = gl.createProgram();
    for (const [type, text] of [
      [gl.VERTEX_SHADER, v],
      [gl.FRAGMENT_SHADER, f],
    ] as const) {
      const s = gl.createShader(type);
      if (!s) throw Error("WebGL 2 stopped");
      gl.shaderSource(s, text);
      gl.compileShader(s);
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw Error("The map's drawing did not start");
    const u: Program["u"] = {};
    for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
      const name = gl.getActiveUniform(p, i)?.name;
      if (name) u[name] = gl.getUniformLocation(p, name);
    }
    return { p, u, at: (n) => gl.getAttribLocation(p, n) };
  };
  const P = {
    ground: program(groundV, groundF),
    line: program(lineV, lineF),
    solid: program(solidV, solidF),
  };

  // ---- the colours, as the page has them now
  const tone = {} as Record<Tone, Ink>;
  const probe = document.createElement("i");
  probe.hidden = true;
  tags.append(probe);
  const dot = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  function mixInk() {
    for (const [key, name] of Object.entries(TONES) as [Tone, string][]) {
      probe.style.color = `var(${name})`;
      const said = getComputedStyle(probe).color;
      const rgb = /^rgba?\(/.test(said) ? said.match(/[\d.]+/g)?.map(Number) : undefined;
      if (rgb && rgb.length >= 3) {
        const [r = 0, g = 0, b = 0, a = 1] = rgb;
        tone[key] = [r / 255, g / 255, b / 255, a];
      } else if (dot) {
        // A browser may answer in another way of writing colours. One painted point says what it is.
        dot.clearRect(0, 0, 1, 1);
        dot.fillStyle = said;
        dot.fillRect(0, 0, 1, 1);
        const [r = 0, g = 0, b = 0, a = 255] = dot.getImageData(0, 0, 1, 1).data;
        tone[key] = [r / 255, g / 255, b / 255, a / 255];
      }
    }
  }
  mixInk();

  // ---- the ground
  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG16F, bay.wide, bay.tall, 0, gl.RG, gl.FLOAT, bay.both);
  for (const [k, v] of [
    [gl.TEXTURE_MIN_FILTER, gl.LINEAR],
    [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
    [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
    [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
  ] as const)
    gl.texParameteri(gl.TEXTURE_2D, k, v);
  const { highAt } = bay;
  const store = (data: Float32Array | Uint32Array, kind: number = gl.ARRAY_BUFFER) => {
    gl.bindBuffer(kind, gl.createBuffer());
    gl.bufferData(kind, data, gl.STATIC_DRAW);
  };
  const choose = ({ p }: Program) => {
    // biome-ignore lint/correctness/useHookAtTopLevel: this is WebGL's own call, and not a hook of React
    gl.useProgram(p);
  };
  const layout = (prog: Program, stride: number, parts: readonly (readonly [string, number])[]) => {
    let at = 0;
    for (const [name, n] of parts) {
      const l = prog.at(name);
      if (l >= 0) {
        gl.enableVertexAttribArray(l);
        gl.vertexAttribPointer(l, n, gl.FLOAT, false, stride * 4, at * 4);
      }
      at += n;
    }
  };
  const [nx, ny] = [420, 378];
  const grid = new Float32Array((nx + 1) * (ny + 1) * 2);
  const cells = new Uint32Array(nx * ny * 6);
  for (let y = 0, i = 0; y <= ny; y++) for (let x = 0; x <= nx; x++) grid.set([x / nx, y / ny], i++ * 2);
  for (let y = 0, i = 0; y < ny; y++)
    for (let x = 0; x < nx; x++, i += 6) {
      const a = y * (nx + 1) + x;
      cells.set([a, a + nx + 1, a + 1, a + 1, a + nx + 1, a + nx + 2], i);
    }
  const ground = gl.createVertexArray();
  gl.bindVertexArray(ground);
  store(grid);
  layout(P.ground, 2, [["at", 2]]);
  store(cells, gl.ELEMENT_ARRAY_BUFFER);

  const penLines = (lines: Pen[]): Mesh => {
    const out: number[] = [];
    for (const { pts, loop, run } of lines) {
      const n = pts.length;
      const at = (i: number) => pts[loop ? (i + n) % n : clamp(i, 0, n - 1)] as Point;
      const point = (i: number, side: number) =>
        out.push(...at(i - 1), ...at(i), ...at(i + 1), side, run?.[clamp(i, 0, n - 1)] ?? 0);
      for (let i = 0; i < (loop ? n : n - 1); i++)
        for (const [j, side] of [
          [i, -1],
          [i + 1, -1],
          [i + 1, 1],
          [i, -1],
          [i + 1, 1],
          [i, 1],
        ] as const)
          point(j, side);
    }
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    store(new Float32Array(out));
    layout(P.line, 11, [
      ["a", 3],
      ["b", 3],
      ["c", 3],
      ["k", 2],
    ]);
    return { vao, n: out.length / 11 };
  };
  type Model = keyof typeof models;
  const solids = Object.fromEntries(
    Object.entries(models).map(([name, make]) => {
      const m = make();
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      store(new Float32Array(m.faces));
      layout(P.solid, 6, [
        ["p", 3],
        ["n", 3],
      ]);
      return [name, { vao, n: m.faces.length / 6, edges: penLines(m.edges), seat: m.seat }];
    }),
  ) as Record<Model, Mesh & { edges: Mesh; seat?: Point }>;
  const modelOf = (leg: MapLeg): Model => (leg.mode === "other" ? "truck" : leg.mode);

  // ---- the stops and the trips
  const stops = new Map<number, Point>();
  const legs = new Map<number, Leg>();
  /** Level with the highest ground under it, so no slope cuts through it. */
  const level = (x: number, y: number, r: number) => {
    let z = highAt(x, y);
    for (let k = 0; k < 12; k++)
      z = Math.max(z, highAt(x + Math.cos(k / 1.91) * r, y + Math.sin(k / 1.91) * r));
    return z;
  };
  function lay(leg: MapLeg): Leg {
    const n = leg.position;
    const ends = [PLACES[n - 1], ...(BENDS[n] ?? []), PLACES[n]]
      .filter((p) => p !== undefined)
      .map(spot);
    const [first, last] = [ends[0], ends.at(-1)] as [Flat, Flat];
    const through = [first, ...ends, last];
    const flat: Flat[] = [];
    // One smooth curve through every point.
    for (let i = 1; i < through.length - 2; i++)
      for (let s = 0; s < 40; s++) {
        const t = s / 40;
        const on = (k: 0 | 1) => {
          const [a, b, c, d] = [0, 1, 2, 3].map((m) => (through[i - 1 + m] as Flat)[k]) as [
            number,
            number,
            number,
            number,
          ];
          return (
            0.5 *
            (2 * b +
              (c - a) * t +
              (2 * a - 5 * b + 4 * c - d) * t * t +
              (3 * b - a - 3 * c + d) * t * t * t)
          );
        };
        flat.push([on(0), on(1)]);
      }
    flat.push(last);
    const low = flat.map(([x, y]) => highAt(x, y));
    const [h0, h1] = [stops.get(n - 1)?.[2] ?? 0, stops.get(n)?.[2] ?? 0];
    const flies = leg.mode === "drone";
    const path = flat.map(([x, y], i): Point => {
      const t = i / (flat.length - 1);
      if (flies) return [x, y, mix(h0, h1, t) + 0.02 + Math.sin(Math.PI * t) * 0.78];
      let sum = 0;
      for (let d = -5; d <= 5; d++) sum += low[clamp(i + d, 0, low.length - 1)] as number;
      const least = Math.max(low[i] as number, sum / 11) + 0.02;
      // It climbs onto the stop at each end, so the line and the stop always meet.
      const near = Math.min(...[first, last].map(([p, q]) => Math.hypot(x - p, y - q)));
      const k = clamp((near - 0.12) / (n === 1 ? 1.5 : 0.34), 0, 1);
      const edge = (i < flat.length / 2 ? h0 : h1) + 0.01;
      return [x, y, Math.max(least, mix(edge, least, k * k * (3 - 2 * k)))];
    });
    let long = 0;
    const run = path.map((p, i) => {
      const was = path[i - 1];
      if (was) long += Math.hypot(p[0] - was[0], p[1] - was[1], p[2] - was[2]);
      return long;
    });
    const under = flat.map(([x, y]): Point => [x, y, highAt(x, y) + 0.012]);
    return {
      facts: leg,
      path,
      run,
      long,
      line: penLines([{ pts: path, run }]),
      under: flies ? penLines([{ pts: under, run }]) : null,
      t: 0,
      goal: 0,
      up: 0,
      upGoal: 0,
      shown: false,
    };
  }
  const onLeg = ({ path, run, long }: Leg, t: number): { at: Point; turn: number } => {
    const want = clamp(t, 0, 1) * long;
    let i = 1;
    while (i < run.length - 1 && (run[i] as number) < want) i++;
    const [r0, r1] = [run[i - 1] as number, run[i] as number];
    const f = (want - r0) / (r1 - r0 || 1);
    const [a, b] = [path[i - 1] as Point, path[i] as Point];
    return {
      at: [mix(a[0], b[0], f), mix(a[1], b[1], f), mix(a[2], b[2], f)],
      turn: Math.atan2(b[1] - a[1], b[0] - a[0]),
    };
  };

  // ---- the example's one journey, when the page opens
  const SECS = [0, 1.7, 1.3, 1.5];
  let journey: { leg: number; t: number } | null = pose?.intro && !calm ? { leg: 1, t: 0 } : null;
  const eased = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);

  // ---- the view
  const wide = matchMedia(`(min-width: ${pose?.wide ?? 760}px)`);
  let W = canvas.clientWidth || 1;
  let H = canvas.clientHeight || 1;
  type Full = Required<Omit<View, "shift" | "fits" | "clear">> & { sx: number; sy: number };
  let fits = 0;
  let clear: Flat = [4.3, 5.8];
  const LENS = 0.42;
  let dpr = 1;
  let vp = place([0, 0, 0], 0, 1);
  let pxWorld = 1;
  let deep = 1;
  function camera(v: Full) {
    const far = v.far * Math.max(1, fits / (W / H));
    const f = Math.sin(v.over) * far;
    const eye: Point = [
      v.x - Math.sin(v.around) * f,
      v.y - Math.cos(v.around) * f,
      Math.cos(v.over) * far,
    ];
    const z = [eye[0] - v.x, eye[1] - v.y, eye[2] - 0.1] as Point;
    const zl = Math.hypot(...z);
    for (const i of [0, 1, 2] as const) z[i] /= zl;
    const xl = Math.hypot(z[1], z[0]);
    const x: Point = [-z[1] / xl, z[0] / xl, 0];
    const y: Point = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
    const d = (a: Point) => -(a[0] * eye[0] + a[1] * eye[1] + a[2] * eye[2]);
    const look = new Float32Array([
      ...[x[0], y[0], z[0], 0],
      ...[x[1], y[1], z[1], 0],
      ...[x[2], y[2], z[2], 0],
      ...[d(x), d(y), d(z), 1],
    ]);
    const lens = 1 / Math.tan(LENS / 2);
    const [n, r] = [far * 0.25, far * 4];
    const proj = new Float32Array([
      ...[(lens * H) / W, 0, 0, 0],
      ...[0, lens, 0, 0],
      ...[-v.sx, -v.sy, (r + n) / (n - r), -1],
      ...[0, 0, (2 * r * n) / (n - r), 0],
    ]);
    vp = mul(proj, look);
    pxWorld = (2 * far) / lens / H;
    // One world unit towards the eye, in depth-buffer units, at the middle of the picture.
    deep = (2 * n * r) / (r - n) / far / far;
  }
  const project = ([x, y, z]: Point): Flat => {
    const c = (i: number) =>
      (vp[i] as number) * x +
      (vp[4 + i] as number) * y +
      (vp[8 + i] as number) * z +
      (vp[12 + i] as number);
    const w = c(3);
    return [((c(0) / w + 1) / 2) * W, ((1 - c(1) / w) / 2) * H];
  };
  /** The view that shows these points and leaves room for their names. */
  function find(points: Point[], scale: number): Full {
    const v: Full = {
      x: 1.4,
      y: 1.4,
      around: 0.4,
      over: 0.98,
      far: 14,
      scale,
      track: 5 * scale,
      sx: 0,
      sy: 0,
    };
    const [side, top, foot] = [Math.min(74, W * 0.13), Math.min(62, H * 0.2), Math.min(58, H * 0.17)];
    fits = 0;
    for (let i = 0; i < 14; i++) {
      camera(v);
      const at = points.map(project);
      const [l, r] = [Math.min(...at.map((p) => p[0])), Math.max(...at.map((p) => p[0]))];
      const [t, b] = [Math.min(...at.map((p) => p[1])), Math.max(...at.map((p) => p[1]))];
      const dx = ((l + r) / 2 - W / 2) * pxWorld;
      const dy = (((t + b) / 2 - (top + (H - top - foot) / 2)) * pxWorld) / Math.cos(v.over);
      v.x += Math.cos(v.around) * dx - Math.sin(v.around) * dy;
      v.y += -Math.sin(v.around) * dx - Math.cos(v.around) * dy;
      v.far *= clamp(Math.max((r - l) / (W - 2 * side), (b - t) / (H - top - foot)), 0.6, 1.6);
      v.far = clamp(v.far, 5, 24);
    }
    return v;
  }
  function chosen(): Full {
    if (!pose) {
      const focus = facts.focus === null ? undefined : legs.get(facts.focus);
      const points = focus
        ? focus.path.filter((_, i) => i % 10 === 0 || i === focus.path.length - 1)
        : [
            ...stops.values(),
            ...[...legs.values()].flatMap((leg) => leg.path.filter((_, i) => i % 20 === 0)),
          ];
      clear = [4.3, 5.8];
      return find(points, clamp(Math.min(H / 560, W / 760), 0.55, focus ? 1.2 : 1));
    }
    const small = wide.matches ? {} : { ...pose.phone, ...(W / H < 1.3 ? pose.tall : {}) };
    const {
      shift = [0, 0],
      scale = 1,
      track = 5,
      fits: made = 1.6,
      clear: far,
      ...rest
    } = {
      ...pose.view,
      ...small,
    };
    fits = made;
    clear = far ?? [4.3, 5.8];
    return { ...rest, scale, track, sx: shift[0], sy: shift[1] };
  }
  let want: Full = { x: 1.4, y: 1.4, around: 0.4, over: 1, far: 15, scale: 1, track: 5, sx: 0, sy: 0 };
  let view: Full = want;
  let base = want.far;

  // ---- drawing
  type How = { lift?: number; dash?: Flat; part?: Flat; flow?: number };
  const stroke = (what: Mesh, m: Float32Array, width: number, ink: Ink, how: How = {}) => {
    const { u } = P.line;
    const [d0, d1] = how.dash ?? [0, 1];
    const [p0, p1] = how.part ?? [-1, 1e6];
    choose(P.line);
    gl.uniformMatrix4fv(u.mvp ?? null, false, m);
    gl.uniform2f(u.size ?? null, W, H);
    gl.uniform1f(u.fine ?? null, dpr);
    gl.uniform1f(u.width ?? null, width);
    gl.uniform1f(u.lift ?? null, (how.lift ?? 0.02) * deep);
    gl.uniform4f(u.ink ?? null, ...ink);
    gl.uniform2f(u.dash ?? null, d0, d1);
    gl.uniform2f(u.part ?? null, p0, p1);
    gl.uniform1f(u.flow ?? null, how.flow ?? 0);
    gl.depthMask(false);
    gl.bindVertexArray(what.vao);
    gl.drawArrays(gl.TRIANGLES, 0, what.n);
    gl.depthMask(true);
  };
  const fill = (what: Mesh, m: Float32Array, ink: Ink, turn = 0, shade = 1) => {
    const { u } = P.solid;
    choose(P.solid);
    gl.uniformMatrix4fv(u.mvp ?? null, false, m);
    gl.uniform4f(u.ink ?? null, ...ink);
    gl.uniform4f(u.turn ?? null, Math.cos(turn), Math.sin(turn), 0, 0);
    const [r, g, b, a] = tone.shade;
    gl.uniform4f(u.shade ?? null, r, g, b, a * shade);
    gl.bindVertexArray(what.vao);
    gl.drawArrays(gl.TRIANGLES, 0, what.n);
  };
  const pen = (key: Tone, a = 1): Ink => [tone[key][0], tone[key][1], tone[key][2], a];
  const thing = (
    name: Model,
    at: Point,
    turn: number,
    size: number,
    ink: Tone,
    width = 1.15,
    edge: Tone = "pen",
  ) => {
    const m = mul(vp, place(at, turn, size));
    fill(solids[name], m, pen(ink), turn);
    stroke(solids[name].edges, m, width, pen(edge), { lift: size * 0.02 });
  };
  const size = (what: "stop" | "craft") => pxWorld * (what === "stop" ? 30 : 86) * view.scale;

  type Craft = { leg: Leg; at: Point; turn: number; down: boolean; pad: Point | null };
  let crafts: Craft[] = [];
  function seats(time: number): Craft[] {
    const s = size("craft");
    const bob = calm ? 0 : Math.sin(time / 760) * 0.035;
    return [...legs.values()]
      .filter((leg) => leg.shown)
      .map((leg) => {
        const { at, turn } = onLeg(leg, leg.t);
        if (leg.facts.mode !== "drone")
          return { leg, at: [at[0], at[1], at[2] + 0.05], turn, down: false, pad: null };
        const air: Point = [at[0], at[1], at[2] + (0.42 + bob) * s];
        if (leg.up >= 1) return { leg, at: air, turn, down: false, pad: null };
        // Landed: it stands on its own pad beside the stop, so that the stop and the box stay in view.
        const to = leg.t > 0.5;
        const stop = stops.get(to ? leg.facts.position : leg.facts.position - 1) ?? at;
        const [x, y] = [stop[0] + (to ? -1.1 : 1) * s, stop[1] - 0.5 * s];
        const z = level(x, y, s * 0.28) + 0.01;
        const stood: Point = [x, y, z + (0.2 + 0.62 * 0.12) * s];
        return {
          leg,
          at: [
            mix(stood[0], air[0], leg.up),
            mix(stood[1], air[1], leg.up),
            mix(stood[2], air[2], leg.up),
          ],
          turn: mix(0.42, turn, leg.up),
          down: leg.up === 0,
          pad: [x, y, z],
        };
      });
  }
  /** Where the box is drawn, and how far it is turned. null: no record says where it is. */
  function boxGoal(): { at: Point; turn: number } | null {
    if (journey) {
      const leg = legs.get(journey.leg);
      if (!leg) return null;
      const { at, turn } = onLeg(leg, eased(Math.min(1, journey.t)));
      return { at: [at[0], at[1], at[2] + 0.03], turn };
    }
    const { box } = facts;
    if (!box) return null;
    if ("stop" in box) {
      const stop = stops.get(box.stop);
      return stop
        ? { at: [stop[0], stop[1], stop[2] + 0.115 * size("stop")], turn: 0.5 - view.around }
        : null;
    }
    const craft = crafts.find((c) => c.leg.facts.position === box.leg);
    if (!craft) return null;
    const s = size("craft");
    const seat = solids[modelOf(craft.leg.facts)].seat ?? [0, 0, 0.1];
    const [c, q] = [Math.cos(craft.turn), Math.sin(craft.turn)];
    return {
      at: [
        craft.at[0] + (seat[0] * c - seat[1] * q) * s,
        craft.at[1] + (seat[0] * q + seat[1] * c) * s,
        craft.at[2] + seat[2] * s,
      ],
      turn: craft.turn,
    };
  }
  let boxNow: { at: Point; turn: number } | null = null;
  let keep = new Float32Array(24);

  function draw(time: number) {
    camera(view);
    crafts = seats(time);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const { u } = P.ground;
    choose(P.ground);
    gl.uniformMatrix4fv(u.mvp ?? null, false, vp);
    gl.uniform4f(u.clear ?? null, view.x + 5, view.y + 4.5, clear[0], clear[1]);
    gl.uniform4fv(u["keep[0]"] ?? null, keep);
    gl.uniform2f(u.soft ?? null, 36 * dpr, 120 * dpr);
    gl.uniform1f(u.tall ?? null, canvas.height);
    gl.uniform3f(u.low ?? null, tone.low[0], tone.low[1], tone.low[2]);
    gl.uniform3f(u.high ?? null, tone.high[0], tone.high[1], tone.high[2]);
    gl.uniform4f(u.fine ?? null, ...tone.contour);
    gl.uniform4f(u.bold ?? null, ...tone.bold);
    gl.uniform4f(u.water ?? null, ...tone.water);
    gl.uniform4f(u.coast ?? null, ...tone.shore);
    gl.bindVertexArray(ground);
    gl.drawElements(gl.TRIANGLES, cells.length, gl.UNSIGNED_INT, 0);

    const { track } = view;
    const dashes: How = { dash: [0.11, 0.55], lift: 0.05 };
    for (const [n, leg] of legs) {
      const way = LINES[leg.facts.way];
      if (leg.under) stroke(leg.under, vp, 1, pen("pen", 0.38), { dash: [0.09, 0.42] });
      if (!way) {
        stroke(leg.line, vp, 1.6, pen("pen", 0.85), dashes);
        continue;
      }
      // The line runs from the edge of one stop to the edge of the next.
      const rim = size("stop") * (leg.facts.mode === "drone" ? 0.12 : 0.47);
      const end = leg.long - rim;
      const made = !journey || n < journey.leg ? 1 : n > journey.leg ? 0 : eased(Math.min(1, journey.t));
      const part: Flat = [rim, Math.min(made * leg.long, end)];
      if (made < 1)
        stroke(leg.line, vp, 1.6, pen("pen", 0.85), {
          ...dashes,
          part: [Math.max(rim, made * leg.long), end],
        });
      if (made <= 0) continue;
      const broken: Flat | undefined = way.broken && [0.34, 0.62];
      stroke(leg.line, vp, track + 2.4, pen(way.round), { lift: 0.06, part, dash: broken });
      stroke(leg.line, vp, track, pen(way.fill), { lift: 0.07, part, dash: broken });
      if (way.runs)
        stroke(leg.line, vp, Math.max(1.5, track * 0.34), pen("pen"), {
          lift: 0.08,
          part,
          dash: [0.2, 0.42],
          flow: calm ? 0 : (time / 1000) * 0.12,
        });
    }
    for (const at of stops.values()) thing("stop", at, 0, size("stop"), "body", 1.3);
    const c = size("craft");
    for (const { leg, at, turn, down, pad } of crafts) {
      if (pad) thing("stop", pad, 0, c * 0.62, "body", 1.3);
      thing(modelOf(leg.facts), at, turn, c, "body");
      if (down)
        stroke(
          solids.legs.edges,
          mul(vp, place([at[0], at[1], at[2] - 0.2 * c], turn, c)),
          1.3,
          pen("pen"),
          {
            lift: c * 0.02,
          },
        );
    }
    if (boxNow) {
      const grow = c * (facts.box && "stop" in facts.box && !journey ? 1.12 : 1);
      thing("box", boxNow.at, boxNow.turn, grow, "lime", 1.4, "case");
      fill(solids.seal, mul(vp, place(boxNow.at, boxNow.turn, grow)), pen("case"), boxNow.turn, 0);
    }
    write();
  }

  // ---- names, set in the page's own type and pinned to the drawing
  let written: Tag[] = [];
  let shut: Rect[] = [];
  /** What is written, and where it may stand. A name is always the page's own fact, and never the pose's. */
  function dress() {
    for (const { el, post } of written) {
      el.remove();
      post.remove();
    }
    written = [];
    const narrow = W < 520;
    const fit = (given?: Spot) => !given?.only || (given.only === "wide") === wide.matches;
    const add = (
      at: { stop: number } | { leg: number },
      bold: string,
      line: string,
      spots: Spot[],
      kind = "",
    ) => {
      const el = document.createElement("p");
      el.className = `live-map-tag ${kind}`;
      const strong = document.createElement("b");
      strong.textContent = bold;
      const said = document.createElement("span");
      said.textContent = line;
      el.append(strong, said);
      const post = document.createElement("i");
      tags.append(post, el);
      written.push({ el, post, ...at, spots, now: 0, w: el.offsetWidth, h: el.offsetHeight });
    };
    const box = facts.box && "stop" in facts.box ? facts.box.stop : null;
    const around: Spot[] = [
      { off: [0, -40], side: "mid" },
      { off: [0, -40] },
      { off: [0, -40], side: "left" },
      { off: [0, 40], side: "mid", gap: 14 },
      { off: [0, 40], gap: 14 },
      { off: [0, 40], side: "left", gap: 14 },
      { off: [0, -74], side: "mid" },
      { off: [0, 70], side: "mid", gap: 14 },
    ];
    // The stop that has the box is written first, so that it has the best place.
    for (const stop of [...facts.stops].sort(
      (a, b) => Number(b.position === box) - Number(a.position === box),
    )) {
      const { position, name, short } = stop;
      const given = pose?.names?.stops?.[position];
      const known = pose?.names ? given && fit(given) : true;
      if (!known && position !== box) continue;
      add(
        { stop: position },
        narrow && !given ? short : name,
        position === box && !pose?.intro ? "The box is here" : "",
        // On a low map a shorter post keeps the name at its place.
        given ? [given, { ...given, off: [given.off[0], given.off[1] / 3] }, ...around] : around,
        position === box && !pose?.intro ? "stop box" : "stop",
      );
    }
    const under: Spot[] = [
      { off: [0, 46], side: "mid", gap: 24 },
      { off: [0, 46], gap: 24 },
      { off: [0, 46], side: "left", gap: 24 },
      { off: [0, -46], side: "mid" },
      { off: [0, -46] },
      { off: [0, -46], side: "left" },
    ];
    const over = [...under.slice(3), ...under.slice(0, 3)];
    const small = W < 560 || H < 300;
    const main = [...legs.values()].find(
      ({ facts: { position, way } }) =>
        position === facts.focus || (facts.focus === null && (way === "moving" || way === "warm")),
    );
    for (const leg of legs.values()) {
      const { position, carrier, end, tag, mode, way } = leg.facts;
      const given = pose?.names?.legs?.[position];
      // A screen about one trip names that one. The others stand in the words beside the map.
      if (pose?.names ? !given || !fit(given) : (small || facts.focus !== null) && leg !== main)
        continue;
      const spots = mode === "drone" ? over : under;
      // On Home the trip that failed is the answer to the headline, so its name is the largest.
      const kind = pose?.intro && way === "warm" ? "answer" : "";
      add({ leg: position }, carrier, end || tag, given ? [given, ...spots] : spots, kind);
    }
    write();
  }
  /** The point a name's post ends on: the top of the thing it names. */
  function tip(tag: Tag, up: boolean): Point | null {
    const c = size("craft");
    if (tag.stop !== undefined) {
      const at = stops.get(tag.stop);
      if (!at) return null;
      const box = facts.box && "stop" in facts.box && facts.box.stop === tag.stop && !journey;
      return [at[0], at[1], at[2] + 0.12 * size("stop") + (box && up ? 0.29 * c : 0)];
    }
    const leg = tag.leg === undefined ? undefined : legs.get(tag.leg);
    if (!leg) return null;
    const craft = crafts.find((one) => one.leg === leg);
    if (!craft) return onLeg(leg, 0.5).at;
    return [craft.at[0], craft.at[1], craft.at[2] + (up && leg.facts.mode === "drone" ? 0.09 * c : 0)];
  }
  function write() {
    const pad = pose?.pad ?? 8;
    const taken: Rect[] = [...shut];
    const around = (at: Point, half: number, high: number): Rect => {
      const [x, y] = project(at);
      return [x - half, y - high, x + half, y + 6];
    };
    const c = 86 * view.scale;
    if (boxNow) taken.push(around(boxNow.at, c * 0.22, c * 0.36));
    // A name may lie over a vehicle where there is no other place, but never over the box or another name.
    const rides = crafts.map(({ at }) => around(at, c * 0.36, c * 0.3));
    for (const tag of written) {
      const spotted = tag.spots.map((given): { box: Rect; x: number; y: number; given: Spot } | null => {
        const at = tip(tag, given.off[1] < 0);
        if (!at) return null;
        const [x, y] = project(at);
        const [dx, dy] = given.off;
        const left = clamp(
          x + dx - (given.side === "left" ? tag.w : given.side === "mid" ? tag.w / 2 : 0),
          pad,
          Math.max(pad, W - tag.w - pad),
        );
        const top = dy < 0 ? y + dy - tag.h : y + dy;
        return { box: [left, top, left + tag.w, top + tag.h], x, y, given };
      });
      const inside = (r: Rect) => r[1] >= 0 && r[3] <= H;
      const free = (n: number, all: Rect[]) => {
        const on = spotted[n];
        return !!on && inside(on.box) && all.every((r) => apart(on.box, r));
      };
      // It stays where it is as long as it can, so that names do not jump while the map is turned.
      const order = [tag.now, ...tag.spots.keys()];
      const waits = journey && tag.leg !== undefined && tag.leg >= journey.leg;
      const best = waits
        ? undefined
        : (order.find((n) => free(n, [...taken, ...rides])) ?? order.find((n) => free(n, taken)));
      const on = best === undefined ? null : spotted[best];
      if (!on || best === undefined) {
        tag.el.style.visibility = tag.post.style.visibility = "hidden";
        continue;
      }
      tag.now = best;
      taken.push(on.box);
      const { box, x, y, given } = on;
      tag.el.style.transform = `translate(${box[0].toFixed(1)}px, ${box[1].toFixed(1)}px)`;
      tag.el.style.visibility = "visible";
      // The words stand on a thin post. One too short to read as one is left out.
      const [dx, dy] = given.off;
      const gap = given.gap ?? 0;
      const long = Math.abs(dy) - gap - 5;
      const seen = !dx && long >= 12 && x >= box[0] && x <= box[2];
      tag.post.style.visibility = seen ? "visible" : "hidden";
      tag.post.style.height = `${Math.max(0, long).toFixed(1)}px`;
      tag.post.style.transform = `translate(${(x - 0.5).toFixed(1)}px, ${(dy < 0 ? y + dy + 5 : y + gap).toFixed(1)}px)`;
    }
  }

  // ---- the clock
  let asked = 0;
  let last = 0;
  let drew = 0;
  let onScreen = false;
  let seen = document.visibilityState === "visible";
  let first = true;
  const wake = () => {
    // The first frame is drawn while the map is only near the screen, so it is ready when it is seen.
    if (!asked && seen && (onScreen || first) && !gone) asked = requestAnimationFrame(tick);
  };
  function tick(time: number) {
    asked = 0;
    const step = Math.min(0.05, last ? (time - last) / 1000 : 0.016);
    last = time;
    let busy = false;
    const ease = calm ? 1 : 1 - Math.exp(-step * (pose?.from ? 3 : 5));
    for (const key of Object.keys(want) as (keyof Full)[]) {
      const gap = want[key] - view[key];
      if (Math.abs(gap) > 0.0004) {
        view[key] += gap * ease;
        busy = true;
      } else view[key] = want[key];
    }
    const slide = calm ? 1 : 1 - Math.exp(-step * 3.2);
    for (const leg of legs.values()) {
      for (const [now, goal] of [
        ["t", "goal"],
        ["up", "upGoal"],
      ] as const) {
        const gap = leg[goal] - leg[now];
        if (Math.abs(gap) > 0.002) {
          leg[now] += gap * slide;
          busy = true;
        } else leg[now] = leg[goal];
      }
    }
    if (journey) {
      busy = true;
      journey.t += step / (SECS[journey.leg] ?? 1.5);
      if (journey.t >= 1) {
        journey = legs.has(journey.leg + 1) ? { leg: journey.leg + 1, t: 0 } : null;
        // The box rests now, so every name goes to its best place.
        if (!journey) for (const tag of written) tag.now = 0;
      }
    }
    // Nothing but a rotor or a running dash moves: half the frames are enough.
    const ambient =
      !calm &&
      [...legs.values()].some(
        ({ facts: f, up, shown }) => (shown && f.mode === "drone" && up > 0) || LINES[f.way]?.runs,
      );
    if (busy || first || !ambient || time - drew > 30) {
      drew = time;
      camera(view);
      crafts = seats(time);
      const goal = boxGoal();
      if (goal && boxNow && !calm && !journey) {
        const far = Math.hypot(...goal.at.map((v, i) => v - (boxNow?.at[i] ?? v)));
        // On its vehicle it goes with it. To a stop it is carried over.
        const rides =
          facts.box &&
          "leg" in facts.box &&
          legs.get(facts.box.leg)?.t === legs.get(facts.box.leg)?.goal;
        if (far > 0.004 && !rides) {
          const k = 1 - Math.exp(-step * 4);
          boxNow = {
            at: goal.at.map((v, i) => mix(boxNow?.at[i] ?? v, v, k)) as Point,
            turn: goal.turn,
          };
          busy = true;
        } else boxNow = goal;
      } else boxNow = goal;
      draw(time);
    }
    if (first) {
      first = false;
      performance.mark("steed-map-drawn");
      stage.drawn();
    }
    if (busy || ambient) wake();
    else last = 0;
  }
  const now = () => {
    if (first || gone) return;
    cancelAnimationFrame(asked);
    asked = 0;
    tick(performance.now());
  };

  function apply(next: MapFacts) {
    const route = (f: MapFacts) =>
      JSON.stringify([f.stops.map((s) => s.position), f.legs.map((l) => [l.position, l.mode])]);
    const fresh = legs.size === 0 || route(next) !== route(facts);
    facts = next;
    if (fresh) {
      stops.clear();
      legs.clear();
      for (const { position } of facts.stops) {
        const at = PLACES[position];
        if (!at) continue;
        const [x, y] = spot(at);
        stops.set(position, [x, y, level(x, y, 0.14) + 0.02]);
      }
      for (const leg of facts.legs) legs.set(leg.position, lay(leg));
      boxNow = null;
    }
    for (const given of facts.legs) {
      const leg = legs.get(given.position);
      if (!leg) continue;
      leg.facts = given;
      const example = pose?.crafts?.[given.position];
      // A vehicle is on the map while its trip is under way. A finished trip is its line and its result.
      leg.shown =
        example !== undefined || given.way === "open" || given.way === "moving" || given.way === "late";
      leg.goal = example ?? REST[given.at];
      leg.upGoal = example !== undefined || given.at === "way" ? 1 : 0;
      if (fresh || calm) {
        leg.t = leg.goal;
        leg.up = leg.upGoal;
      }
    }
  }
  const home = () => {
    want = chosen();
    base = want.far;
  };
  function fit() {
    const was = [W, H];
    W = canvas.clientWidth;
    H = canvas.clientHeight;
    if (!W || !H) return;
    // Drawn at twice the size or more and scaled down, so fine lines stay clean on every screen.
    dpr = clamp(devicePixelRatio || 1, 2, W * H > 7e5 ? 2 : 3);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    if (first || was[0] !== W || was[1] !== H) {
      home();
      view = { ...want, ...(first && !calm && wide.matches ? pose?.from : {}) };
    }
    const own = canvas.getBoundingClientRect();
    keep = new Float32Array(24);
    shut = [];
    if (pose?.words)
      [...document.querySelectorAll(pose.words)].slice(0, 6).forEach((words, i) => {
        const range = document.createRange();
        range.selectNodeContents(words);
        const q = range.getBoundingClientRect();
        if (!q.width) return;
        const at: Rect = [q.left - own.left, q.top - own.top, q.right - own.left, q.bottom - own.top];
        shut.push(at);
        keep.set(
          at.map((v) => v * dpr),
          i * 4,
        );
      });
    camera(view);
    dress();
    now();
    wake();
  }

  // ---- mouse, finger and keys. A plain wheel and a swipe up or down still scroll the page.
  const limit = () => {
    want.over = clamp(want.over, 0.25, 1.3);
    want.far = clamp(want.far, base * 0.5, base * 1.4);
  };
  const held = new Map<number, Flat>();
  let spread = 0;
  const until = new AbortController();
  const on = <K extends keyof HTMLElementEventMap>(
    name: K,
    does: (event: HTMLElementEventMap[K]) => void,
    passive = true,
  ) => canvas.addEventListener(name, does, { signal: until.signal, passive });
  on("pointerdown", (event) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    held.set(event.pointerId, [event.clientX, event.clientY]);
    canvas.setPointerCapture(event.pointerId);
    spread = 0;
  });
  on("pointermove", (event) => {
    const was = held.get(event.pointerId);
    if (!was) return;
    held.set(event.pointerId, [event.clientX, event.clientY]);
    if (held.size === 1) {
      want.around += (event.clientX - was[0]) * 0.005;
      if (event.pointerType !== "touch") want.over -= (event.clientY - was[1]) * 0.004;
    } else {
      const [a, b] = [...held.values()] as [Flat, Flat];
      const between = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (spread && between) want.far *= spread / between;
      spread = between;
    }
    limit();
    wake();
  });
  const up = (event: PointerEvent) => {
    held.delete(event.pointerId);
    spread = 0;
  };
  on("pointerup", up);
  on("pointercancel", up);
  on(
    "wheel",
    (event) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      want.far *= Math.exp(event.deltaY * 0.01);
      limit();
      wake();
    },
    false,
  );
  canvas.addEventListener(
    "webglcontextlost",
    (event) => {
      event.preventDefault();
      stage.lost();
    },
    { signal: until.signal },
  );
  const tab = () => {
    seen = document.visibilityState === "visible";
    last = 0;
    wake();
  };
  document.addEventListener("visibilitychange", tab, { signal: until.signal });
  // Another theme: the same drawing with the other inks.
  const inks = () => {
    mixInk();
    now();
  };
  const themes = new MutationObserver(inks);
  themes.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", inks, { signal: until.signal });
  const sizes = new ResizeObserver(fit);
  const watch = new IntersectionObserver(([entry]) => {
    onScreen = !!entry?.isIntersecting;
    last = 0;
    wake();
  });
  const dispose = () => {
    gone = true;
    cancelAnimationFrame(asked);
    until.abort();
    themes.disconnect();
    sizes.disconnect();
    watch.disconnect();
    tags.replaceChildren();
    // The browser keeps a context until its canvas is collected, and allows only a few at once.
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  };

  apply(facts);
  await document.fonts.ready;
  if (signal.aborted) {
    dispose();
    throw Error("The page was left before the map was ready");
  }
  fit();
  sizes.observe(canvas);
  watch.observe(canvas);
  wake();
  const after = (does: () => void) => {
    does();
    limit();
    wake();
  };
  return {
    set(next) {
      const { focus } = facts;
      apply(next);
      if (focus !== next.focus) home();
      dress();
      wake();
    },
    turn: (around, over) =>
      after(() => {
        want.around += around;
        want.over += over;
      }),
    zoom: (by) =>
      after(() => {
        want.far *= by;
      }),
    reset() {
      home();
      wake();
    },
    dispose,
  };
}
