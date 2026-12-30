// The parts of the map's drawing: its shaders, a few matrices, and the shapes of the vehicles, the stops and the box.
// Plain WebGL 2. The world is WIDE by TALL, north up, and z is height above the sea, drawn RISE high for each metre.
export const WIDE = 10;
export const TALL = 9;
export const RISE = 0.0025;
export type Point = [number, number, number];
export type Flat = [number, number];
/** A pen line. run is how far along the line each point is, for dashes and for a line drawn in part. */
export type Pen = { pts: Point[]; loop?: boolean; run?: number[] };
/** seat is where the box stands on it. */
export type Shape = { faces: number[]; edges: Pen[]; seat?: Point };

export const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;

export const groundV = `#version 300 es
in vec2 at; uniform sampler2D bay; uniform mat4 mvp; out vec2 uv;
void main(){ uv=at; vec2 d=textureLod(bay,at,0.).rg; float h=d.r*smoothstep(0.,7.,d.g);
  gl_Position=mvp*vec4((at.x-.5)*${WIDE}.,(.5-at.y)*${TALL}.,h*${RISE},1.); }`;
export const groundF = `#version 300 es
precision highp float; in vec2 uv; uniform sampler2D bay; uniform vec4 clear; uniform vec4 keep[6]; uniform vec2 soft; uniform float tall; uniform vec3 low,high; uniform vec4 fine,bold,water,coast; out vec4 o;
const vec2 px=1./vec2(1200.,1080.);
float line(float v,float w){ float f=fwidth(v); float d=abs(fract(v-.5)-.5)/f; return (1.-smoothstep(w-.5,w+.5,d))*(1.-smoothstep(.28,.62,f)); }
void main(){
  vec2 d=texture(bay,uv).rg; float h=d.r,s=d.g;
  float e=texture(bay,uv+vec2(px.x*2.,0.)).r,w=texture(bay,uv-vec2(px.x*2.,0.)).r,n=texture(bay,uv-vec2(0.,px.y*2.)).r,so=texture(bay,uv+vec2(0.,px.y*2.)).r;
  vec3 nor=normalize(vec3(w-e,so-n,34.)); float lit=dot(nor,normalize(vec3(-.55,.5,.72)));
  float aa=max(fwidth(s),.001);
  float land=smoothstep(-aa*.5,aa*.5,s);
  vec3 col=mix(low,high,smoothstep(.12,.9,lit));
  float c=line(h/16.,.55)*fine.a; float big=line(h/80.,.7)*bold.a;
  col=mix(col,c>big?fine.rgb:bold.rgb,max(c,big));
  float a=land; vec3 pre=col*land;
  // Lines of water that follow the shore, each further from the last and fainter, as an engraver draws them.
  float far=max(0.,-s); float v=sqrt(far)*.92; float k=line(v,.5)*step(.6,v)*(1.-smoothstep(1.,6.6,v))*water.a;
  k*=1.-land; pre+=water.rgb*k; a+=k;
  // The shore itself.
  float shore=1.-smoothstep(.35,1.25,abs(s)/aa); shore*=coast.a; pre=mix(pre,coast.rgb,shore); a=mix(a,1.,shore);
  vec2 q=min(uv,1.-uv); float fade=smoothstep(0.,.09,q.x)*smoothstep(0.,.07,q.y);
  fade*=1.-smoothstep(clear.z,clear.w,distance(vec2(uv.x*${WIDE}.,(1.-uv.y)*${TALL}.),clear.xy));
  // The small island in the south-east has no part in this route.
  fade*=smoothstep(.055,.1,distance(uv,vec2(.87,.757)));
  // The drawing stops short of the words that stand beside it.
  vec2 at=vec2(gl_FragCoord.x,tall-gl_FragCoord.y);
  for(int i=0;i<6;i++) if(keep[i].z>keep[i].x) fade*=smoothstep(soft.x,soft.y,length(max(vec2(0.),max(keep[i].xy-at,at-keep[i].zw))));
  o=vec4(pre,a)*fade;
}`;
// A pen line is one joined path. Each point knows the one before and after it, so neighbours share an edge and no joint is inked twice.
export const lineV = `#version 300 es
in vec3 a,b,c; in vec2 k; uniform mat4 mvp; uniform vec2 size; uniform float width,lift; out float off,gone;
void main(){ vec4 A=mvp*vec4(a,1.),B=mvp*vec4(b,1.),C=mvp*vec4(c,1.);
  vec2 q=B.xy/B.w,u=(q-A.xy/A.w)*size,v=(C.xy/C.w-q)*size; float lu=length(u),lv=length(v);
  bool first=lu<1e-3,last=lv<1e-3; u=first?(last?vec2(1.,0.):v/lv):u/lu; v=last?u:v/lv;
  vec2 t=dot(u,v)<-.95?u:normalize(u+v),m=vec2(-t.y,t.x); float reach=1./max(dot(m,vec2(-u.y,u.x)),.6);
  float half_=width*.5+1.; off=k.x*half_; gone=k.y;
  vec2 move=m*k.x*half_*reach+(first?-u:last?u:vec2(0.))*min(width*.5,.6);
  vec4 P=B; P.xy+=move*2./size*P.w; P.z-=lift*P.w; gl_Position=P; }`;
export const lineF = `#version 300 es
precision highp float; in float off,gone; uniform vec4 ink; uniform float width,fine; uniform vec2 dash; uniform vec2 part; uniform float flow; out vec4 o;
void main(){ if(gone<part.x||gone>part.y) discard; if(dash.x>0.&&fract((gone-flow)/dash.x)>dash.y) discard; float a=clamp((width*.5-abs(off))*fine+.5,0.,1.)*ink.a; o=vec4(ink.rgb*a,a); }`;
export const solidV = `#version 300 es
in vec3 p,n; uniform mat4 mvp; uniform vec4 turn; out vec3 f;
void main(){ f=vec3(n.x*turn.x-n.y*turn.y,n.x*turn.y+n.y*turn.x,n.z); gl_Position=mvp*vec4(p,1.); }`;
export const solidF = `#version 300 es
precision highp float; in vec3 f; uniform vec4 ink; uniform vec4 shade; out vec4 o;
void main(){ float l=dot(normalize(f),normalize(vec3(-.55,-.35,.8))); vec3 c=mix(ink.rgb,shade.rgb,shade.a*(1.-smoothstep(-.35,.7,l))); o=vec4(c*ink.a,ink.a); }`;

// ---- matrices, column major
export const mul = (a: Float32Array, b: Float32Array) => {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) {
      let sum = 0;
      for (let i = 0; i < 4; i++) sum += (a[i * 4 + r] as number) * (b[c * 4 + i] as number);
      out[c * 4 + r] = sum;
    }
  return out;
};
export const place = ([x, y, z]: Point, turn: number, size: number) => {
  const c = Math.cos(turn) * size;
  const q = Math.sin(turn) * size;
  return new Float32Array([c, q, 0, 0, -q, c, 0, 0, 0, 0, size, 0, x, y, z, 1]);
};

// ---- shapes: flat faces, and the pen lines along their edges
function shape() {
  const faces: number[] = [];
  const edges: Pen[] = [];
  const poly = (points: Point[]) => {
    const [a, b, c] = points as [Point, Point, Point];
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]] as const;
    const w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]] as const;
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    for (let i = 1; i < points.length - 1; i++)
      for (const p of [a, points[i] as Point, points[i + 1] as Point]) faces.push(...p, ...n);
  };
  /** The sides between one outline and the next, and a pen line along every edge. */
  const between = (low: Point[], high: Point[], pen = true) => {
    low.forEach((p, i) => {
      const j = (i + 1) % low.length;
      poly([p, low[j] as Point, high[j] as Point, high[i] as Point]);
      if (pen) edges.push({ pts: [p, high[i] as Point] });
    });
  };
  const loft = (low: Flat[], z0: number, high: Flat[], z1: number, pen = true) => {
    const foot = low.map(([x, y]): Point => [x, y, z0]);
    const lid = high.map(([x, y]): Point => [x, y, z1]);
    poly(lid);
    poly([...foot].reverse());
    between(foot, lid, pen);
    if (pen) edges.push({ pts: foot, loop: true }, { pts: lid, loop: true });
  };
  const ring = (x: number, y: number, r: number, n = 28): Flat[] =>
    Array.from({ length: n }, (_, i) => [
      x + Math.cos((i / n) * Math.PI * 2) * r,
      y + Math.sin((i / n) * Math.PI * 2) * r,
    ]);
  const block = (x: number, y: number, z: number, w: number, d: number, h: number) => {
    const foot: Flat[] = [
      [x - w / 2, y - d / 2],
      [x + w / 2, y - d / 2],
      [x + w / 2, y + d / 2],
      [x - w / 2, y + d / 2],
    ];
    loft(foot, z, foot, z + h);
  };
  const disc = (x: number, y: number, z: number, r: number, h: number, n = 28) => {
    const c = ring(x, y, r, n);
    loft(c, z, c, z + h, false);
    edges.push({ pts: c.map(([u, v]): Point => [u, v, z + h]), loop: true });
    if (h > 0.012) edges.push({ pts: c.map(([u, v]): Point => [u, v, z]), loop: true });
  };
  /** An outline seen from the side, w wide. */
  const slab = (side: Flat[], y: number, w: number, pen = true) => {
    const near = side.map(([x, z]): Point => [x, y - w / 2, z]);
    const far = side.map(([x, z]): Point => [x, y + w / 2, z]);
    poly(near);
    poly([...far].reverse());
    near.forEach((p, i) => {
      const j = (i + 1) % near.length;
      poly([p, far[i] as Point, far[j] as Point, near[j] as Point]);
      if (pen) edges.push({ pts: [p, far[i] as Point] });
    });
    edges.push({ pts: near, loop: true }, { pts: far, loop: true });
  };
  return { faces, edges, loft, ring, block, disc, slab };
}
const four = [
  [1, 1],
  [1, -1],
  [-1, 1],
  [-1, -1],
] as const;

/** Each vehicle is about one unit long. */
export const models = {
  boat(): Shape {
    const s = shape();
    const hull = (k: number): Flat[] => [
      [-0.5, -0.17 * k],
      [0.18, -0.17 * k],
      [0.4, -0.09 * k],
      [0.54 * (k > 0.9 ? 1 : 0.9), 0],
      [0.4, 0.09 * k],
      [0.18, 0.17 * k],
      [-0.5, 0.17 * k],
    ];
    s.loft(hull(0.78), 0, hull(1), 0.15);
    s.block(-0.3, 0, 0.15, 0.2, 0.22, 0.2);
    s.block(-0.3, 0, 0.35, 0.12, 0.14, 0.05);
    return { ...s, seat: [0.08, 0, 0.15] };
  },
  truck(): Shape {
    const s = shape();
    s.block(-0.09, 0, 0.09, 0.74, 0.27, 0.05);
    s.slab(
      [
        [0.3, 0.09],
        [0.54, 0.09],
        [0.54, 0.24],
        [0.47, 0.38],
        [0.3, 0.38],
      ],
      0,
      0.27,
    );
    for (const x of [-0.32, 0.38])
      for (const y of [-0.13, 0.13]) s.slab(s.ring(x, 0.075, 0.075), y, 0.05, false);
    return { ...s, seat: [-0.1, 0, 0.14] };
  },
  drone(): Shape {
    const s = shape();
    s.loft(s.ring(0, 0, 0.13, 8), 0, s.ring(0, 0, 0.1, 8), 0.09);
    for (const [x, y] of four) {
      s.edges.push({
        pts: [
          [x * 0.08, y * 0.08, 0.05],
          [x * 0.32, y * 0.32, 0.07],
        ],
      });
      s.disc(x * 0.32, y * 0.32, 0.09, 0.185, 0.006, 56);
      s.disc(x * 0.32, y * 0.32, 0.096, 0.03, 0.03, 20);
      s.edges.push({
        pts: [
          [x * 0.32 - 0.13, y * 0.32 - 0.13 * x * y, 0.1],
          [x * 0.32 + 0.13, y * 0.32 + 0.13 * x * y, 0.1],
        ],
      });
      // What it holds the box with
      s.edges.push({
        pts: [
          [x * 0.07, y * 0.07, 0],
          [x * 0.1, y * 0.1, -0.1],
        ],
      });
    }
    return { ...s, seat: [0, 0, -0.36] };
  },
  /** What the drone stands on once it has landed. */
  legs(): Shape {
    const s = shape();
    for (const [x, y] of four)
      s.edges.push({
        pts: [
          [x * 0.08, y * 0.08, 0.2],
          [x * 0.13, y * 0.2, 0],
        ],
      });
    for (const y of [-1, 1])
      s.edges.push({
        pts: [
          [-0.22, y * 0.2, 0],
          [0.22, y * 0.2, 0],
        ],
      });
    return s;
  },
  stop(): Shape {
    const s = shape();
    s.disc(0, 0, 0, 0.5, 0.12, 72);
    return s;
  },
  box(): Shape {
    const s = shape();
    s.block(0, 0, 0, 0.27, 0.27, 0.26);
    return s;
  },
  /** The strap across the lid and the tag on the front: what breaks when somebody opens the box. */
  seal(): Shape {
    const s = shape();
    s.block(0, 0, 0.255, 0.05, 0.276, 0.01);
    s.block(0, -0.137, 0.14, 0.05, 0.006, 0.12);
    s.block(0, -0.142, 0.1, 0.09, 0.008, 0.075);
    return s;
  },
};
