"use client";
import { type ReactNode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { BufferGeometry, Group, Material, Mesh, ShaderMaterial, Vector3 } from "three";
import { BENDS, type MapFacts, type MapLeg, PLACES, type Way } from "./map-facts";
import "./live-map.css";

type Handle = {
  set(facts: MapFacts): void;
  turn(around: number, over: number): void;
  zoom(by: number): void;
  reset(): void;
  dispose(): void;
};
type Stage = {
  canvas: HTMLCanvasElement;
  tags: HTMLElement;
  facts: MapFacts;
  /** Reduced motion: every change still happens, at once. */
  calm: boolean;
  signal: AbortSignal;
  drawn(): void;
  lost(): void;
};

// The relief is 1200 by 1080 pixels over 8.8 by 7.9 km. The world is 10 by 9, north up, and z is height.
const WIDE = 10;
const TALL = 9;
const RISE = 0.0026;
const spot = ([x, y]: readonly [number, number]): [number, number] => [
  (x / 1200 - 0.5) * WIDE,
  (0.5 - y / 1080) * TALL,
];
const LIME = [0.796, 1, 0.196] as const;
const ORANGE = [1, 0.561, 0.173] as const;
const PALE = [0.93, 0.94, 0.91] as const;
const GREY = [0.5, 0.53, 0.53] as const;
// colour, width, and the length of one dash. 0 is a whole line.
const LINES: Record<Way, readonly [readonly [number, number, number], number, number]> = {
  plan: [GREY, 0.045, 0.2],
  open: [PALE, 0.05, 0],
  moving: [LIME, 0.07, 0.26],
  late: [ORANGE, 0.07, 0],
  cold: [LIME, 0.06, 0],
  warm: [ORANGE, 0.06, 0],
  unproven: [GREY, 0.06, 0],
  ended: [GREY, 0.04, 0],
};
// A vehicle rests a little off its stop, so the stop's building and the box in front of it stay in view.
const REST = { from: 0.1, way: 0.5, to: 0.9 } as const;
// How high the box stands on each vehicle, so it is on top of it and not inside it.
const DECK = { boat: 0.165, truck: 0.17, drone: 0.075, other: 0.17 } as const;

const groundVertex = `
uniform sampler2D relief;
varying vec2 at;
void main(){
  at=uv;
  vec4 dem=texture2D(relief,uv);
  float root=dem.r*21.25;
  gl_Position=projectionMatrix*modelViewMatrix*vec4(position.xy,dem.a>.5?root*root*${RISE}:0.,1.);
}`;
// Land is lit from the west with a short shadow march. Water is flat and dark, paler over the shoals.
const groundFragment = `
uniform sampler2D relief;
varying vec2 at;
const vec2 px=1./vec2(1200.,1080.);
const vec3 sun=vec3(-.69,.35,.63);
float high(vec2 uv){ float root=texture2D(relief,uv).r*21.25; return root*root; }
void main(){
  vec4 dem=texture2D(relief,at);
  float h=high(at);
  float e=high(at+vec2(px.x,0.)),w=high(at-vec2(px.x,0.)),n=high(at+vec2(0.,px.y)),s=high(at-vec2(0.,px.y));
  vec3 normal=normalize(vec3(w-e,s-n,6.4));
  float direct=max(0.,dot(normal,sun));
  float shade=0.;
  for(int i=1;i<=5;i++){
    float far=float(i*i)*17.;
    shade=max(shade,smoothstep(.1,.24,(high(at+sun.xy*far/vec2(8800.,7920.))-h)*2.29/far));
  }
  direct*=1.-.82*shade;
  float ridge=clamp((4.*h-e-w-n-s)*.1,-.28,.3);
  vec3 base=mix(vec3(.2,.29,.23),vec3(.66,.64,.5),smoothstep(0.,300.,h));
  vec3 ground=mix(base*vec3(.3,.37,.46),base*vec3(1.5,1.38,1.12),clamp(direct*1.15,0.,1.))*(1.+ridge);
  float land=smoothstep(.35,.65,dem.a);
  float shoal=textureLod(relief,at,4.4).a;
  float shore=textureLod(relief,at,1.6).a;
  vec3 water=mix(vec3(.028,.092,.118),vec3(.07,.2,.22),smoothstep(0.,.62,shoal));
  water*=.86+.3*at.y;
  water+=vec3(.3,.42,.4)*smoothstep(.2,.5,shore)*.5;
  vec3 colour=mix(water,ground,land);
  vec2 edge=min(at,1.-at);
  float fade=smoothstep(0.,.08,min(edge.x,edge.y));
  gl_FragColor=vec4(colour*fade,fade);
}`;
const solidVertex = `
varying vec3 facing;
void main(){
  facing=normalize(mat3(modelMatrix)*normal);
  gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
}`;
const solidFragment = `
uniform vec3 colour;
varying vec3 facing;
void main(){
  float lit=.5+.5*max(0.,dot(normalize(facing),vec3(-.69,.35,.63)))+.12*facing.z;
  gl_FragColor=vec4(colour*lit,1.);
}`;
const lineVertex = `
attribute float along;
varying float run;
void main(){
  run=along;
  gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
}`;
const lineFragment = `
uniform vec3 colour;
uniform float dash;
uniform float flow;
varying float run;
void main(){
  if(dash>0.&&fract((run-flow)/dash)>.58) discard;
  gl_FragColor=vec4(colour,1.);
}`;

// Two maps are never alive at once. A new one tells the one before it to go back to the still picture.
let alive: (() => void) | null = null;

async function start(stage: Stage): Promise<Handle> {
  const { canvas, tags, calm, signal } = stage;
  const [T, image] = await Promise.all([
    import("three"),
    new Promise<HTMLImageElement>((done, fail) => {
      const picture = new Image();
      picture.onload = () => done(picture);
      picture.onerror = () => fail(Error("The relief did not load"));
      picture.src = "/bay/relief.png";
    }),
  ]);
  signal.throwIfAborted();

  // Heights for the lines and the marks, read once from a quarter-size copy.
  const small = document.createElement("canvas");
  small.width = 300;
  small.height = 270;
  const pen = small.getContext("2d", { willReadFrequently: true });
  if (!pen) throw Error("No 2D canvas");
  pen.drawImage(image, 0, 0, 300, 270);
  const dem = pen.getImageData(0, 0, 300, 270).data;
  const cell = (col: number, row: number) => {
    const n = (Math.min(269, Math.max(0, row)) * 300 + Math.min(299, Math.max(0, col))) * 4;
    if ((dem[n + 3] ?? 0) < 128) return 0;
    const root = ((dem[n] ?? 0) / 255) * 21.25;
    return root * root * RISE;
  };
  const highAt = (x: number, y: number) => {
    const col = (x / WIDE + 0.5) * 300 - 0.5;
    const row = (0.5 - y / TALL) * 270 - 0.5;
    const c = Math.floor(col);
    const r = Math.floor(row);
    const top = cell(c, r) + (cell(c + 1, r) - cell(c, r)) * (col - c);
    const low = cell(c, r + 1) + (cell(c + 1, r + 1) - cell(c, r + 1)) * (col - c);
    return top + (low - top) * (row - r);
  };

  const renderer = new T.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    powerPreference: "low-power",
    failIfMajorPerformanceCaveat: true,
  });
  renderer.outputColorSpace = T.LinearSRGBColorSpace;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(30, 2, 0.1, 80);
  camera.up.set(0, 0, 1);
  const waste: { dispose(): void }[] = [renderer];
  const keep = <G extends BufferGeometry | Material>(thing: G): G => {
    waste.push(thing);
    return thing;
  };

  const relief = new T.Texture(image);
  relief.colorSpace = T.NoColorSpace;
  relief.minFilter = T.LinearMipmapLinearFilter;
  relief.generateMipmaps = true;
  relief.needsUpdate = true;
  waste.push(relief);
  const fine = canvas.clientWidth < 520 ? 120 : 220;
  const ground = new T.Mesh(
    keep(new T.PlaneGeometry(WIDE, TALL, fine, Math.round(fine * 0.9))),
    keep(
      new T.ShaderMaterial({
        vertexShader: groundVertex,
        fragmentShader: groundFragment,
        uniforms: { relief: { value: relief } },
        transparent: true,
        premultipliedAlpha: true,
      }),
    ),
  );
  ground.frustumCulled = false;
  scene.add(ground);

  const solid = (colour: readonly [number, number, number]) =>
    keep(
      new T.ShaderMaterial({
        vertexShader: solidVertex,
        fragmentShader: solidFragment,
        uniforms: { colour: { value: new T.Vector3(...colour) } },
      }),
    );
  const pale = solid(PALE);
  const dark = solid([0.2, 0.23, 0.23]);
  const lime = solid(LIME);
  const block = (w: number, d: number, h: number, x: number, y: number, z: number, look: Material) => {
    const mesh = new T.Mesh(keep(new T.BoxGeometry(w, d, h)), look);
    mesh.position.set(x, y, z + h / 2);
    return mesh;
  };

  // The stops: a small building, a post, and a ring that is lit where the box is.
  const stops = new Map<number, { at: Vector3; ring: Mesh; tag: HTMLElement; said: HTMLElement }>();
  const ringShape = keep(new T.RingGeometry(0.17, 0.24, 40));
  const tag = (kind: string) => {
    const element = document.createElement("p");
    element.className = `live-map-tag ${kind}`;
    const name = document.createElement("b");
    const said = document.createElement("span");
    element.append(name, said);
    tags.append(element);
    return { element, name, said };
  };
  const names: [HTMLElement, MapFacts["stops"][number]][] = [];
  let narrow: boolean | null = null;
  for (const stop of stage.facts.stops) {
    const place = PLACES[stop.position];
    if (!place) continue;
    const [x, y] = spot(place);
    const z = highAt(x, y);
    const house = new T.Group();
    house.add(block(0.2, 0.15, 0.1, 0, 0, 0, pale), block(0.1, 0.15, 0.06, 0.03, 0, 0.1, dark));
    const post = new T.Mesh(keep(new T.CylinderGeometry(0.012, 0.012, 0.42, 6)), pale);
    post.rotation.x = Math.PI / 2;
    post.position.set(-0.16, 0, 0.21);
    const ring = new T.Mesh(ringShape, lime);
    ring.position.z = 0.02;
    house.add(post, ring);
    house.position.set(x, y, z);
    scene.add(house);
    const label = tag("stop");
    names.push([label.name, stop]);
    stops.set(stop.position, {
      at: new T.Vector3(x - 0.16, y, z + 0.46),
      ring,
      tag: label.element,
      said: label.said,
    });
  }

  // The trips: a line over the water, over the land or through the air, and a simple vehicle on it.
  type Leg = {
    path: Vector3[];
    line: Mesh;
    look: ShaderMaterial;
    craft: Group;
    mode: MapLeg["mode"];
    t: number;
    goal: number;
    moving: boolean;
    tag: HTMLElement;
    name: HTMLElement;
    said: HTMLElement;
  };
  const legs = new Map<number, Leg>();
  const craftOf = (mode: MapLeg["mode"]) => {
    const craft = new T.Group();
    if (mode === "drone") {
      craft.add(block(0.1, 0.1, 0.035, 0, 0, 0, pale));
      for (const turn of [Math.PI / 4, -Math.PI / 4]) {
        const arm = block(0.34, 0.022, 0.014, 0, 0, 0.012, dark);
        arm.rotation.z = turn;
        craft.add(arm);
      }
      for (const [x, y] of [
        [1, 1],
        [1, -1],
        [-1, 1],
        [-1, -1],
      ] as const) {
        const rotor = new T.Mesh(keep(new T.CylinderGeometry(0.07, 0.07, 0.008, 18)), pale);
        rotor.rotation.x = Math.PI / 2;
        rotor.position.set(x * 0.12, y * 0.12, 0.034);
        craft.add(rotor);
      }
    } else if (mode === "boat") {
      const bow = new T.Mesh(keep(new T.ConeGeometry(0.062, 0.14, 4)), pale);
      bow.rotation.z = -Math.PI / 2;
      bow.rotation.x = Math.PI / 4;
      bow.position.set(0.22, 0, 0.03);
      craft.add(
        block(0.32, 0.12, 0.06, 0, 0, 0, pale),
        bow,
        block(0.1, 0.09, 0.07, -0.08, 0, 0.06, dark),
      );
    } else {
      craft.add(
        block(0.22, 0.11, 0.11, -0.05, 0, 0.02, pale),
        block(0.08, 0.11, 0.085, 0.11, 0, 0.02, dark),
        block(0.3, 0.09, 0.02, 0, 0, 0, dark),
      );
    }
    craft.scale.setScalar(1.25);
    return craft;
  };
  for (const leg of stage.facts.legs) {
    const from = PLACES[leg.position - 1];
    const to = PLACES[leg.position];
    if (!from || !to) continue;
    const through = [from, ...(BENDS[leg.position] ?? []), to].map((p) => {
      const [x, y] = spot(p);
      return new T.Vector3(x, y, 0);
    });
    const curve = new T.CatmullRomCurve3(through, false, "centripetal");
    const path = curve.getSpacedPoints(96);
    const ends = [
      highAt(through[0]?.x ?? 0, through[0]?.y ?? 0),
      highAt(path[96]?.x ?? 0, path[96]?.y ?? 0),
    ];
    path.forEach((point, n) => {
      const t = n / 96;
      point.z =
        leg.mode === "drone"
          ? (ends[0] ?? 0) * (1 - t) + (ends[1] ?? 0) * t + 0.1 + Math.sin(Math.PI * t) * 0.62
          : highAt(point.x, point.y);
    });
    // A line on the ground is smoothed over its neighbours and kept clear of the slope under it.
    if (leg.mode !== "drone") {
      const rough = path.map((point) => point.z);
      path.forEach((point, n) => {
        const near = [-3, -2, -1, 0, 1, 2, 3].map((d) => rough[Math.min(96, Math.max(0, n + d))] ?? 0);
        point.z = Math.max(rough[n] ?? 0, near.reduce((sum, z) => sum + z, 0) / near.length) + 0.035;
      });
    }
    // A flat ribbon along the path. along is the way gone, for the dashes.
    const place: number[] = [];
    const along: number[] = [];
    const order: number[] = [];
    let gone = 0;
    path.forEach((point, n) => {
      const next = path[Math.min(96, n + 1)] ?? point;
      const last = path[Math.max(0, n - 1)] ?? point;
      const side = new T.Vector3(last.y - next.y, next.x - last.x, 0).normalize().multiplyScalar(0.5);
      gone += point.distanceTo(last);
      place.push(
        point.x + side.x,
        point.y + side.y,
        point.z,
        point.x - side.x,
        point.y - side.y,
        point.z,
      );
      along.push(gone, gone);
      if (n < 96) order.push(n * 2, n * 2 + 1, n * 2 + 2, n * 2 + 1, n * 2 + 3, n * 2 + 2);
    });
    const shape = keep(new T.BufferGeometry());
    shape.setAttribute("position", new T.Float32BufferAttribute(place, 3));
    shape.setAttribute("along", new T.Float32BufferAttribute(along, 1));
    shape.setIndex(order);
    const look = keep(
      new T.ShaderMaterial({
        vertexShader: lineVertex,
        fragmentShader: lineFragment,
        uniforms: { colour: { value: new T.Vector3() }, dash: { value: 0 }, flow: { value: 0 } },
        side: T.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -6,
        polygonOffsetUnits: -6,
      }),
    );
    const line = new T.Mesh(shape, look);
    line.frustumCulled = false;
    const craft = craftOf(leg.mode);
    scene.add(line, craft);
    const plate = tag("plate");
    legs.set(leg.position, {
      path,
      line,
      look,
      craft,
      mode: leg.mode,
      t: REST[leg.at],
      goal: REST[leg.at],
      moving: false,
      tag: plate.element,
      name: plate.name,
      said: plate.said,
    });
  }

  // The cold box. It stands at a stop or rides the vehicle of its trip.
  const cold = new T.Group();
  // Lime on every side and on top, so it reads from any angle. The dark band is its seal.
  cold.add(block(0.12, 0.12, 0.12, 0, 0, 0, lime), block(0.126, 0.126, 0.022, 0, 0, 0.066, dark));
  cold.scale.setScalar(1.8);
  cold.visible = false;
  scene.add(cold);
  const boxGoal = new T.Vector3();
  let boxSet = false;

  let facts = stage.facts;
  const pointOn = (leg: Leg, into: Vector3) => {
    const at = leg.t * 96;
    const n = Math.min(95, Math.floor(at));
    const a = leg.path[n];
    const b = leg.path[n + 1];
    if (a && b) into.lerpVectors(a, b, at - n);
    return into;
  };
  let rooms = new WeakMap<HTMLElement, [number, number]>();
  function apply(next: MapFacts, first: boolean) {
    facts = next;
    rooms = new WeakMap();
    for (const said of next.legs) {
      const leg = legs.get(said.position);
      if (!leg) continue;
      const [colour, width, dash] = LINES[said.way];
      const dim = next.focus !== null && next.focus !== said.position ? 0.62 : 1;
      leg.look.uniforms.colour?.value.set(colour[0] * dim, colour[1] * dim, colour[2] * dim);
      if (leg.look.uniforms.dash) leg.look.uniforms.dash.value = dash;
      // The ribbon is one unit wide in its own shape, so its width is a scale across the path.
      const spots = leg.line.geometry.getAttribute("position");
      leg.path.forEach((point, n) => {
        const nextPoint = leg.path[Math.min(96, n + 1)] ?? point;
        const last = leg.path[Math.max(0, n - 1)] ?? point;
        const length = Math.hypot(last.y - nextPoint.y, nextPoint.x - last.x) || 1;
        const sx = ((last.y - nextPoint.y) / length) * width * 0.5;
        const sy = ((nextPoint.x - last.x) / length) * width * 0.5;
        spots.setXYZ(n * 2, point.x + sx, point.y + sy, point.z);
        spots.setXYZ(n * 2 + 1, point.x - sx, point.y - sy, point.z);
      });
      spots.needsUpdate = true;
      leg.goal = REST[said.at];
      if (first || calm) leg.t = leg.goal;
      leg.moving = said.way === "moving";
      const shown = next.focus === said.position || said.at === "way";
      leg.tag.hidden = !shown;
      leg.tag.dataset.way = said.way;
      leg.name.textContent = said.plate;
      leg.said.textContent = said.tag;
    }
    for (const [position, stop] of stops) {
      // A narrow picture of one trip names that trip's two stops only.
      const apart = next.focus !== null && position !== next.focus && position !== next.focus - 1;
      stop.tag.hidden = !!narrow && apart;
      const here = !!next.box && "stop" in next.box && next.box.stop === position;
      stop.ring.visible = here;
      stop.tag.dataset.here = here ? "1" : "";
      stop.said.textContent = here
        ? "The box is here"
        : (next.stops.find((s) => s.position === position)?.place ?? "");
    }
    cold.visible = next.box !== null;
    wake();
  }

  // The view: a point to look at, an angle around it, an angle over it and a distance.
  const view = { x: 0, y: 0, around: -0.14, over: 0.95, far: 12 };
  const home = { ...view };
  const want = { ...view };
  const eye = new T.Vector3();
  function frame() {
    const shown = facts.focus !== null ? [facts.focus - 1, facts.focus] : [...stops.keys()];
    const points = shown.map((position) => stops.get(position)?.at).filter((p): p is Vector3 => !!p);
    const all = points.length > 1 ? points : [...stops.values()].map((s) => s.at);
    const xs = all.map((p) => p.x);
    const ys = all.map((p) => p.y);
    home.x = (Math.min(...xs) + Math.max(...xs)) / 2;
    home.y = (Math.min(...ys) + Math.max(...ys)) / 2;
    // A narrow picture keeps more room at its sides for the names.
    const span = Math.max(...all.map((p) => Math.hypot(p.x - home.x, p.y - home.y)));
    const reach = span + (canvas.clientWidth < 520 ? 0.6 + span * 0.2 : 0.9);
    const half = (camera.fov * Math.PI) / 360;
    // Seen from the side the ground is shorter than it is wide, so a wide picture may come closer.
    const fit = Math.min(Math.tan(half) * 1.5, Math.tan(half) * camera.aspect);
    home.far = Math.min(17, reach / fit);
  }
  const aim = () => {
    const flat = Math.sin(view.over) * view.far;
    eye.set(
      view.x - Math.sin(view.around) * flat,
      view.y - Math.cos(view.around) * flat,
      Math.cos(view.over) * view.far,
    );
    camera.position.copy(eye);
    camera.lookAt(view.x, view.y, 0.15);
  };
  const bound = () => {
    want.over = Math.min(1.32, Math.max(0.3, want.over));
    want.far = Math.min(home.far * 1.5, Math.max(home.far * 0.4, want.far));
  };

  let seen = false;
  let onScreen = true;
  let asked = 0;
  let last = 0;
  let gone = false;
  let first = true;
  const spare = new T.Vector3();
  const flat = new T.Vector3();
  let drawnAt = 0;
  function draw(now: number) {
    asked = 0;
    if (gone) return;
    // A line that only runs is drawn 30 times a second. A turning view and a gliding vehicle get every frame.
    const resting =
      !first &&
      [...legs.values()].every((leg) => leg.t === leg.goal) &&
      (["x", "y", "around", "over", "far"] as const).every((key) => want[key] === view[key]);
    if (resting && now - drawnAt < 30 && [...legs.values()].some((leg) => leg.moving) && !calm)
      return wake();
    drawnAt = now;
    const step = Math.min(0.05, last ? (now - last) / 1000 : 0);
    last = now;
    let busy = false;
    const ease = calm ? 1 : 1 - Math.exp(-step * 6);
    for (const key of ["x", "y", "around", "over", "far"] as const) {
      const gap = want[key] - view[key];
      if (Math.abs(gap) > 0.0005) {
        view[key] += gap * ease;
        busy = true;
      } else view[key] = want[key];
    }
    aim();
    for (const leg of legs.values()) {
      const gap = leg.goal - leg.t;
      if (Math.abs(gap) > 0.001) {
        leg.t += gap * (calm ? 1 : 1 - Math.exp(-step * 3.2));
        busy = true;
      } else leg.t = leg.goal;
      pointOn(leg, leg.craft.position);
      const ahead = leg.path[Math.min(96, Math.floor(leg.t * 96) + 1)];
      const behind = leg.path[Math.max(0, Math.floor(leg.t * 96) - 1)];
      if (ahead && behind) leg.craft.rotation.z = Math.atan2(ahead.y - behind.y, ahead.x - behind.x);
      // While a trip is under way its line runs and its vehicle rocks. Its place on the line does not change.
      if (leg.moving && !calm) {
        if (leg.look.uniforms.flow) leg.look.uniforms.flow.value = now / 2600;
        leg.craft.position.z += Math.sin(now / 620) * (leg.mode === "truck" ? 0 : 0.008);
        busy = true;
      }
    }
    if (facts.box) {
      if ("leg" in facts.box) {
        const leg = legs.get(facts.box.leg);
        if (leg) boxGoal.copy(leg.craft.position).setZ(leg.craft.position.z + DECK[leg.mode]);
      } else {
        const stop = stops.get(facts.box.stop);
        // In front of the building, clear of a vehicle that rests at the stop.
        if (stop) boxGoal.copy(stop.at).add(spare.set(0.16, -0.27, -0.46));
      }
      const riding = "leg" in facts.box && legs.get(facts.box.leg)?.t === legs.get(facts.box.leg)?.goal;
      if (!boxSet || calm || riding || cold.position.distanceTo(boxGoal) < 0.004)
        cold.position.copy(boxGoal);
      else {
        cold.position.lerp(boxGoal, 1 - Math.exp(-step * 3.2));
        busy = true;
      }
      boxSet = true;
    } else boxSet = false;

    renderer.render(scene, camera);
    const wide = canvas.clientWidth;
    const tall = canvas.clientHeight;
    // A name stays whole inside the picture, even when its place is at the edge.
    const pin = (element: HTMLElement, point: Vector3) => {
      flat.copy(point).project(camera);
      const off = flat.z > 1 || Math.abs(flat.x) > 1.05 || Math.abs(flat.y) > 1.05;
      element.style.visibility = off ? "hidden" : "";
      let room = rooms.get(element);
      if (!room) {
        room = [element.offsetWidth / 2 + 2, element.offsetHeight + 7];
        rooms.set(element, room);
      }
      const x = Math.min(wide - room[0], Math.max(room[0], ((flat.x + 1) / 2) * wide));
      const y = Math.max(element.classList.contains("plate") ? 0 : room[1], ((1 - flat.y) / 2) * tall);
      element.style.transform = `translate(${x}px, ${y}px)`;
      return [x, y, room[0], room[1]] as const;
    };
    type Spot = readonly [number, number, number, number];
    // Something's place on the screen, worked out from its foot and its lid.
    const spotOf = (at: Vector3): Spot => {
      flat.copy(at).project(camera);
      const foot = ((1 - flat.y) / 2) * tall;
      const x = ((flat.x + 1) / 2) * wide;
      flat
        .copy(at)
        .setZ(at.z + 0.22)
        .project(camera);
      const high = Math.max(12, foot - ((1 - flat.y) / 2) * tall);
      return [x, foot + 4, high * 0.7, high + 8];
    };
    // What no other stop's name may lie over: the box where it will rest, and the lit ring of the stop that has it.
    let kept: Spot | null = null;
    const boxStop = facts.box && "stop" in facts.box ? facts.box.stop : null;
    if (cold.visible && facts.box) {
      const leg = "leg" in facts.box ? legs.get(facts.box.leg) : undefined;
      const stop = boxStop === null ? undefined : stops.get(boxStop);
      if (leg) {
        pointOn({ ...leg, t: leg.goal }, spare);
        kept = spotOf(spare.setZ(spare.z + DECK[leg.mode]));
      } else if (stop) {
        const [x, y, half, high] = spotOf(boxGoal);
        let [left, right, top, low] = [x - half, x + half, y - high, y];
        for (let n = 0; n < 8; n++) {
          const turn = (n * Math.PI) / 4;
          flat
            .copy(stop.at)
            .add(spare.set(0.16 + Math.cos(turn) * 0.24, Math.sin(turn) * 0.24, -0.44))
            .project(camera);
          const rx = ((flat.x + 1) / 2) * wide;
          const ry = ((1 - flat.y) / 2) * tall;
          [left, right, top, low] = [
            Math.min(left, rx),
            Math.max(right, rx),
            Math.min(top, ry),
            Math.max(low, ry),
          ];
        }
        kept = [(left + right) / 2, low, (right - left) / 2, low - top];
      }
    }
    // Where a name would lie over the box, it stands beside its post, on the side away from the box. Where two
    // stops' names would lie over each other, the later one stands under its post.
    const taken: Spot[] = [];
    for (const [position, stop] of stops) {
      if (stop.tag.hidden) continue;
      const [x, y, half, high] = pin(stop.tag, stop.at);
      const hits = (ax: number, ay: number, things: readonly Spot[]) =>
        things.some(
          ([ox, oy, oHalf, oHigh]) =>
            Math.abs(ox - ax) < oHalf + half && ay - high < oy && oy - oHigh < ay,
        );
      const guard = kept && position !== boxStop ? [kept] : [];
      const free = (ax: number, ay: number) => !hits(ax, ay, guard) && !hits(ax, ay, taken);
      const under = y + high + 20;
      let at: readonly [number, number] = [x, y];
      const [box] = guard;
      if (box && hits(x, y, guard)) {
        const left = Math.max(half, box[0] - box[2] - half - 1);
        const right = Math.min(wide - half, box[0] + box[2] + half + 1);
        // Never further than the name's own half, so its post stays under it.
        const side = (box[0] >= x ? [left, right] : [right, left]).find(
          (sx) => Math.abs(sx - x) <= half && free(sx, y),
        );
        if (side !== undefined) at = [side, y];
        else if (under < tall && free(x, under)) at = [x, under];
      } else if (hits(x, y, taken) && under < tall && free(x, under)) at = [x, under];
      if (at[0] !== x || at[1] !== y) stop.tag.style.transform = `translate(${at[0]}px, ${at[1]}px)`;
      taken.push([at[0], at[1], half, high]);
    }
    // A plate keeps clear of the box too, where the box is now.
    let boxSpot: Spot | null = null;
    if (cold.visible && boxSet) {
      boxSpot = spotOf(cold.position);
      taken.push(boxSpot);
    }
    // A vehicle's plate hangs under it. Where that would cover a stop's name or the box, it hangs lower, under
    // what it would cover. Where the picture has no room for that and the vehicle rests at a stop, it hangs under
    // the trip's line instead, further from the stop, as far as the line's middle. Where a small picture has no
    // free place at all, the box is shown and not the plate: the page prints the plate's words beside the map.
    const over = ([x, y, half, room]: Spot, [ox, oy, oHalf, oHigh]: Spot) =>
      Math.abs(ox - x) < oHalf + half && y + 20 < oy && oy - oHigh < y + 13 + room;
    for (const leg of legs.values()) {
      if (leg.tag.hidden) continue;
      const under = pin(leg.tag, leg.craft.position);
      const covered = taken.filter((thing) => over(under, thing));
      if (!covered.length) continue;
      const [x, , half, room] = under;
      const lower = Math.max(...covered.map(([, oy]) => oy)) - 16;
      if (lower + 13 + room < tall && !taken.some((thing) => over([x, lower, half, room], thing))) {
        leg.tag.style.transform = `translate(${x}px, ${lower}px)`;
        continue;
      }
      const resting = leg.t === leg.goal && leg.goal !== REST.way;
      const free =
        resting &&
        [0.1, 0.2, 0.3, 0.4].some((step) => {
          const t = leg.goal + (leg.goal < REST.way ? step : -step);
          const along = pin(leg.tag, pointOn({ ...leg, t }, spare));
          return !taken.some((thing) => over(along, thing));
        });
      if (free) continue;
      if (resting) pin(leg.tag, leg.craft.position);
      if (boxSpot && covered.includes(boxSpot)) leg.tag.style.visibility = "hidden";
    }
    if (first) {
      first = false;
      performance.mark("steed-map-drawn");
      stage.drawn();
    }
    if (busy) wake();
  }
  function wake() {
    // The first frame is drawn while the map is only near the screen, so it is ready, and not given up as too slow.
    if (!asked && seen && (onScreen || first) && !gone) asked = requestAnimationFrame(draw);
  }
  function size() {
    const wide = canvas.clientWidth;
    const tall = canvas.clientHeight;
    if (!wide || !tall) return;
    if (narrow !== wide < 520) {
      narrow = wide < 520;
      for (const [element, stop] of names) element.textContent = narrow ? stop.short : stop.name;
      if (!first) apply(facts, false);
    }
    renderer.setSize(wide, tall, false);
    camera.aspect = wide / tall;
    camera.updateProjectionMatrix();
    const before = home.far;
    frame();
    if (first || want.far === before) Object.assign(want, { x: home.x, y: home.y, far: home.far });
    if (first) Object.assign(view, want);
    bound();
    if (!first) {
      cancelAnimationFrame(asked);
      draw(performance.now());
    }
  }

  // Mouse, finger and keys. A plain wheel and an up or down swipe still scroll the page.
  const held = new Map<number, { x: number; y: number }>();
  let spread = 0;
  const down = (event: PointerEvent) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    held.set(event.pointerId, { x: event.clientX, y: event.clientY });
    canvas.setPointerCapture(event.pointerId);
    spread = 0;
  };
  const move = (event: PointerEvent) => {
    const was = held.get(event.pointerId);
    if (!was) return;
    const dx = event.clientX - was.x;
    const dy = event.clientY - was.y;
    held.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (held.size === 1) {
      want.around += dx * 0.006;
      if (event.pointerType !== "touch") want.over -= dy * 0.005;
    } else if (held.size === 2) {
      const [a, b] = [...held.values()];
      const now = a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
      if (spread && now) want.far *= spread / now;
      spread = now;
    }
    bound();
    Object.assign(view, { around: want.around, over: want.over, far: want.far });
    wake();
  };
  const up = (event: PointerEvent) => {
    held.delete(event.pointerId);
    spread = 0;
  };
  const wheel = (event: WheelEvent) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    want.far *= Math.exp(event.deltaY * 0.01);
    bound();
    wake();
  };
  const lost = (event: Event) => {
    event.preventDefault();
    stage.lost();
  };
  const tab = () => {
    seen = document.visibilityState === "visible";
    last = 0;
    wake();
  };
  canvas.addEventListener("pointerdown", down);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
  canvas.addEventListener("pointercancel", up);
  canvas.addEventListener("wheel", wheel, { passive: false });
  canvas.addEventListener("webglcontextlost", lost);
  document.addEventListener("visibilitychange", tab);
  const sizes = new ResizeObserver(size);
  sizes.observe(canvas);
  const watch = new IntersectionObserver(([entry]) => {
    onScreen = !!entry?.isIntersecting;
    last = 0;
    wake();
  });
  watch.observe(canvas);

  size();
  apply(stage.facts, true);
  const handle: Handle = {
    set(next) {
      const focus = facts.focus;
      apply(next, false);
      if (focus !== next.focus) {
        frame();
        Object.assign(want, home);
      }
    },
    turn(around, over) {
      want.around += around;
      want.over += over;
      bound();
      wake();
    },
    zoom(by) {
      want.far *= by;
      bound();
      wake();
    },
    reset() {
      frame();
      Object.assign(want, home);
      wake();
    },
    dispose() {
      gone = true;
      cancelAnimationFrame(asked);
      sizes.disconnect();
      watch.disconnect();
      document.removeEventListener("visibilitychange", tab);
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", up);
      canvas.removeEventListener("pointercancel", up);
      canvas.removeEventListener("wheel", wheel);
      canvas.removeEventListener("webglcontextlost", lost);
      for (const thing of waste) thing.dispose();
      // The browser keeps a context until its canvas is collected, and allows only a few at once.
      renderer.forceContextLoss();
      tags.replaceChildren();
    },
  };
  // The shaders are made ready off the main thread where the browser can, so the first frame holds nothing up.
  await renderer.compileAsync(scene, camera).catch(() => {});
  if (signal.aborted) {
    handle.dispose();
    throw Error("The page was left before the map was ready");
  }
  tab();
  return handle;
}

/** True when this browser should not be given the map: no WebGL 2, or the visitor asked to save data. */
function spared() {
  const link = (navigator as { connection?: { saveData?: boolean } }).connection;
  return typeof WebGL2RenderingContext === "undefined" || link?.saveData === true;
}
const keys: { [key: string]: (map: Handle) => void } = {
  ArrowLeft: (map) => map.turn(-0.2, 0),
  ArrowRight: (map) => map.turn(0.2, 0),
  ArrowUp: (map) => map.turn(0, -0.12),
  ArrowDown: (map) => map.turn(0, 0.12),
  "+": (map) => map.zoom(0.82),
  "=": (map) => map.zoom(0.82),
  "-": (map) => map.zoom(1.22),
  "0": (map) => map.reset(),
};

/**
 * Whether the window fits a media query. null on the server and at the first paint, so both draw the same page.
 * A page uses it to give the map one place, because two maps are never alive at once.
 */
export function useFits(query: string): boolean | null {
  const watch = useCallback(
    (changed: () => void) => {
      const list = matchMedia(query);
      list.addEventListener("change", changed);
      return () => list.removeEventListener("change", changed);
    },
    [query],
  );
  return useSyncExternalStore(
    watch,
    () => matchMedia(query).matches,
    () => null,
  );
}

/**
 * The bay in 3D, drawing the facts it is given and nothing else. children is the still picture or the strip map
 * that stands until the first frame is drawn, and again whenever the map cannot run. With facts null it is all there is.
 */
export function LiveMap({
  facts,
  note,
  credit = false,
  place = false,
  className = "",
  children,
}: {
  facts: MapFacts | null;
  /** Said before the caption, like "Trip 1 of 3." */
  note?: string;
  /** Print the map's source under it. A screen that already prints it leaves this out. */
  credit?: boolean;
  /** Keep the map's whole place from the first paint, with children in it, so nothing under it ever moves. */
  place?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  // still: not tried yet. off: it cannot run here, or it stopped. Both show what the page had before the map.
  const [state, setState] = useState<"still" | "trying" | "on" | "off">("still");
  const canvas = useRef<HTMLCanvasElement>(null);
  const tags = useRef<HTMLDivElement>(null);
  const map = useRef<Handle | null>(null);
  const mine = useRef<(() => void) | null>(null);
  const ending = useRef<AbortController | null>(null);
  const latest = useRef(facts);
  latest.current = facts;
  const can = facts !== null;
  const said = facts ? JSON.stringify(facts) : "";

  // Try only after the page can be used, and only where the map can run.
  useEffect(() => {
    if (!can) return;
    setState(spared() ? "off" : "trying");
    return () => {
      // The page was left, or its stops are no longer the sample's. A map that is still loading must not finish.
      ending.current?.abort();
      setState("still");
    };
  }, [can]);

  useEffect(() => {
    if (state !== "trying") return;
    const stop = new AbortController();
    ending.current = stop;
    const back = () => {
      stop.abort();
      if (alive === back) alive = null;
      // A try that was ended for a newer one must not switch the newer one off.
      if (ending.current === stop) setState("off");
    };
    let slow = 0;
    let idle = 0;
    const begin = () => {
      const facts = latest.current;
      if (!canvas.current || !tags.current || !facts || stop.signal.aborted) return;
      // A tab that is not looked at draws nothing, so the map waits for it.
      if (document.visibilityState !== "visible") {
        document.addEventListener("visibilitychange", begin, { once: true, signal: stop.signal });
        return;
      }
      // Where WebGL cannot start, or would be drawn by the processor alone, the still picture stays and nothing
      // more is loaded. A map that is slow would hold up the page's own buttons.
      const probe = document
        .createElement("canvas")
        .getContext("webgl2", { failIfMajorPerformanceCaveat: true });
      const names = probe?.getExtension("WEBGL_debug_renderer_info");
      const drawer = probe && names ? String(probe.getParameter(names.UNMASKED_RENDERER_WEBGL)) : "";
      if (!probe || /swiftshader|llvmpipe|softpipe|software|basic render/i.test(drawer)) return back();
      probe.getExtension("WEBGL_lose_context")?.loseContext();
      if (alive !== back) alive?.();
      alive = back;
      mine.current = back;
      slow = window.setTimeout(back, 8000);
      start({
        canvas: canvas.current,
        tags: tags.current,
        facts,
        calm: matchMedia("(prefers-reduced-motion: reduce)").matches,
        signal: stop.signal,
        drawn: () => {
          clearTimeout(slow);
          setState("on");
        },
        lost: back,
      }).then(
        (handle) => {
          if (stop.signal.aborted) return handle.dispose();
          map.current = handle;
          if (latest.current) handle.set(latest.current);
        },
        () => back(),
      );
    };
    // The map waits until its place is near the screen, and then for a quiet moment.
    const near = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        near.disconnect();
        idle = window.setTimeout(begin, 120);
      },
      { rootMargin: "200px" },
    );
    if (canvas.current) near.observe(canvas.current);
    return () => {
      near.disconnect();
      clearTimeout(idle);
      clearTimeout(slow);
    };
  }, [state]);

  // Free everything when the map goes back to the still picture or the page is left.
  useEffect(() => {
    if (state !== "still" && state !== "off") return;
    map.current?.dispose();
    map.current = null;
  }, [state]);
  useEffect(
    () => () => {
      ending.current?.abort();
      if (alive === mine.current) alive = null;
      map.current?.dispose();
      map.current = null;
    },
    [],
  );
  // The picture follows the page's facts.
  // biome-ignore lint/correctness/useExhaustiveDependencies: said is the facts as text, so the same facts do not redraw.
  useEffect(() => {
    if (latest.current) map.current?.set(latest.current);
  }, [said]);

  const running = state === "trying" || state === "on";
  const act = (does: (map: Handle) => void) => () => map.current && does(map.current);
  return (
    <div className={`live-map ${className}`} data-state={state} data-place={place || undefined}>
      {state !== "on" && !place && children}
      {(running || place) && facts && (
        <figure
          className="live-map-scene"
          onKeyDown={(event) => {
            const does = keys[event.key];
            if (!does || !map.current || event.altKey || event.ctrlKey || event.metaKey) return;
            event.preventDefault();
            does(map.current);
          }}
        >
          <div className="live-map-view">
            {state !== "on" && place && children}
            {running && (
              <div aria-hidden="true">
                <canvas ref={canvas} />
                <div className="live-map-tags" ref={tags} />
              </div>
            )}
          </div>
          <fieldset className="live-map-keys" disabled={place && state !== "on"}>
            <legend className="live-map-said">
              Turn and zoom the map. The arrow keys, plus and minus work here too.
            </legend>
            <button
              type="button"
              className="live-map-turn"
              aria-label="Turn left"
              onClick={act((m) => m.turn(-0.35, 0))}
            >
              <span aria-hidden="true">‹</span>
            </button>
            <button
              type="button"
              className="live-map-turn"
              aria-label="Turn right"
              onClick={act((m) => m.turn(0.35, 0))}
            >
              <span aria-hidden="true">›</span>
            </button>
            <button
              type="button"
              className="live-map-zoom"
              aria-label="Zoom in"
              onClick={act((m) => m.zoom(0.8))}
            >
              <span aria-hidden="true">+</span>
            </button>
            <button
              type="button"
              className="live-map-zoom"
              aria-label="Zoom out"
              onClick={act((m) => m.zoom(1.25))}
            >
              <span aria-hidden="true">−</span>
            </button>
            <button type="button" className="live-map-back" onClick={act((m) => m.reset())}>
              Reset view
            </button>
          </fieldset>
          <figcaption>
            {note && `${note} `}The places are invented names on a real bay. The picture is illustrative.
            {credit &&
              " Map services and data available from U.S. Geological Survey, National Geospatial Program."}
          </figcaption>
          <ul className="live-map-said">
            {facts.summary.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </figure>
      )}
    </div>
  );
}
