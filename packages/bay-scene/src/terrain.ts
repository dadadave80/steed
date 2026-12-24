import {
  DataTexture,
  DoubleSide,
  LinearFilter,
  LinearMipmapLinearFilter,
  Mesh,
  PerspectiveCamera,
  PlaneGeometry,
  RedFormat,
  RepeatWrapping,
  Scene,
  ShaderMaterial,
  TextureLoader,
  type WebGLRenderer,
} from "three";
import { GEOGRAPHY } from "./context";
import type { Frame } from "./projection";
import { installSites } from "./sites";

// The DEM and photo cover the same EPSG:4326 extent. A negative sample,
// constant ocean tile or value below 0.65 m is treated as sea level for display.
const vertexShader = `
uniform sampler2D relief;
varying vec2 localUv;
varying vec3 ground;
void main(){
  localUv=uv;
  float root=texture2D(relief,uv).r*21.25;
  ground=vec3(position.xy,root*root*${GEOGRAPHY.heightFactor.toFixed(3)});
  gl_Position=projectionMatrix*modelViewMatrix*vec4(ground,1.);
}`;

const fragmentShader = `
uniform sampler2D relief;
uniform sampler2D aerial;
uniform sampler2D noiseField;
varying vec2 localUv;
varying vec3 ground;
const vec2 sizeM=vec2(${GEOGRAPHY.spanX.toFixed(3)}, ${GEOGRAPHY.spanY.toFixed(3)});
const vec2 px=1./vec2(1200.,1080.);
float heightAt(vec2 uv){
  float h=texture2D(relief,uv).r*21.25;
  return h*h;
}
float noiseAt(vec2 p){ return texture2D(noiseField,p/256.).r; }

// The alpha mip levels are successive footprints of the measured coastline.
// They keep the wash on the water side and fixed to the land as the camera moves.
vec3 bay(vec2 p){
  vec2 a=mat2(.986,-.167,.167,.986)*p;
  float wind=noiseAt(a*vec2(.0014,.0021));
  float swell=.55*wind+.3*noiseAt(a*.0046)+.15*noiseAt(a*.012);
  vec2 q=a*vec2(.047,.125)+vec2(1.,4.)*swell;
  float wave=.49*noiseAt(q)+.32*noiseAt(q*1.73)+.19*noiseAt(q*3.8);
  float ripple=noiseAt(mat2(.985,.17,-.17,.985)*a*vec2(.10,.22)+swell);
  vec3 eye=normalize(cameraPosition-ground);
  float reflected=pow(max(0.,dot(eye,normalize(vec3(-.14,-1.,.34)))),22.);
  float sky=clamp(.27+.42*reflected+.32*(swell-.5)+.42*(.42-eye.z),0.,1.);
  vec3 water=mix(vec3(.008,.077,.088),vec3(.25,.396,.47),sky*sky);
  water+=vec3(.01,.105,.098)*(swell-.36);
  // Small grazing reflections sit on larger, darker bands of wind.
  float crest=smoothstep(.62,.85,.79*wave+.21*ripple);
  water+=vec3(.49,.71,.76)*((wave-.5)*.17+(ripple-.5)*.12+crest*crest*(.18+.46*reflected));
  float shoal=textureLod(relief,localUv,4.15).a;
  float shore=textureLod(relief,localUv,2.05).a;
  float wash=smoothstep(.02,.42,shore);
  water+=vec3(.025,.102,.066)*smoothstep(.01,.4,shoal)*(.28+swell);
  water+=vec3(.76,.82,.74)*wash*smoothstep(.48,.86,wave+.1*ripple)*(.25+.86*ripple);
  return water;
}

vec3 land(vec2 uv,float h){
  vec2 dx=vec2(px.x,0.),dy=vec2(0.,px.y);
  float east=heightAt(uv+dx),west=heightAt(uv-dx);
  float north=heightAt(uv+dy),south=heightAt(uv-dy);
  vec2 slope=vec2(west-east,south-north)/(2.*px*sizeM);
  vec3 normal=normalize(vec3(slope,1./${GEOGRAPHY.heightFactor.toFixed(3)}));
  vec3 sun=normalize(vec3(.85,-.18,.42));
  float direct=max(0.,dot(normal,sun));
  float shade=0.;
  for(int i=1;i<=5;i++){
    float dist=float(i*i)*17.;
    float nearby=heightAt(uv+(sun.xy*dist)/sizeM);
    shade=max(shade,smoothstep(.12,.26,(nearby-h)/dist));
  }
  direct*=1.-shade*.89;
  float ridge=clamp((4.*h-east-west-north-south)*.18,-.36,.36);
  vec3 rgb=texture2D(aerial,uv,-.68).rgb;
  // Retain fine features from the photograph on oblique faces.
  rgb=max(vec3(0.),rgb+.56*(rgb-texture2D(aerial,uv,1.4).rgb));
  float gray=dot(rgb,vec3(.27,.62,.11));
  float foliage=smoothstep(.013,.138,rgb.g-rgb.b);
  float rock=1.-smoothstep(.18,.68,normal.z);
  vec3 base=mix(rgb,vec3(gray),.32);
  base=mix(base,base*vec3(1.12,1.14,.51),foliage);
  base=mix(base,gray*vec3(.87,.87,.84),rock*.66);
  float grain=noiseAt(ground.xy*.246)-.5;
  vec3 shadow=vec3(.017,.043,.065)+base*vec3(.225,.273,.35);
  vec3 daylight=base*vec3(1.43,1.21,.74)+vec3(.109,.073,.031);
  vec3 shaded=mix(shadow,daylight,clamp(direct*1.04,0.,1.));
  return shaded*(1.+ridge+.23*grain);
}

void main(){
  vec4 dem=texture2D(relief,localUv);
  float root=dem.r*21.25;
  vec3 color=dem.a>.5 ? land(localUv,root*root) : bay(ground.xy);
  vec2 p=ground.xy;
  // A stationary layer of low marine mist. Higher ridges stand above it.
  float distanceFade=smoothstep(.5,.87,localUv.y+.042*localUv.x);
  float foreground=1.-smoothstep(.18,.36,localUv.y);
  vec2 drift=p*vec2(.004,.0038);
  float cloud=.43*noiseAt(drift)+.26*noiseAt(drift*2.19)+.16*noiseAt(drift*5.14);
  #ifdef COMPACT_TERRAIN
    cloud+=.075;
  #else
    cloud+=.1*noiseAt(drift*12.1)+.05*noiseAt(drift*26.);
  #endif
  float mist=smoothstep(.48,.84,cloud)*(1.-smoothstep(100.,530.,ground.z));
  color=mix(color,vec3(.52,.64,.70),.13*distanceFade);
  color=mix(color,vec3(.82,.802,.748),mist*(.58*distanceFade+.32*foreground));
  // Fade the finite extract into the canvas at the edge of wide views.
  vec2 border=min(localUv,1.-localUv);
  float opacity=smoothstep(0.,.044,min(border.x,border.y));
  gl_FragColor=vec4(color*opacity,opacity);
}`;

export async function terrain(renderer: WebGLRenderer, base: string) {
  const loader = new TextureLoader();
  const [relief, aerial] = await Promise.all([
    loader.loadAsync(`${base}relief.png`),
    loader.loadAsync(`${base}ortho.jpg`),
  ]);
  aerial.anisotropy = Math.min(renderer.capabilities.getMaxAnisotropy(), 4);
  relief.anisotropy = aerial.anisotropy;
  const noiseData = new Uint8Array(256 * 256);
  let state = 4711;
  for (let i = 0; i < noiseData.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    noiseData[i] = state >>> 24;
  }
  const noiseField = new DataTexture(noiseData, 256, 256, RedFormat);
  noiseField.wrapS = noiseField.wrapT = RepeatWrapping;
  noiseField.magFilter = LinearFilter;
  noiseField.minFilter = LinearMipmapLinearFilter;
  noiseField.generateMipmaps = true;
  noiseField.needsUpdate = true;
  const mobile = window.innerWidth < 760;
  const material = new ShaderMaterial({
    defines: mobile ? { COMPACT_TERRAIN: 1 } : {},
    vertexShader,
    fragmentShader,
    uniforms: {
      aerial: { value: aerial },
      relief: { value: relief },
      noiseField: { value: noiseField },
    },
    side: DoubleSide,
  });
  const subdivisions = mobile ? 30 : 60;
  const grid = new PlaneGeometry(GEOGRAPHY.spanX, GEOGRAPHY.spanY, 10 * subdivisions, 9 * subdivisions);
  const mesh = new Mesh(grid, material);
  mesh.frustumCulled = false;
  const world = new Scene();
  world.add(mesh);
  const removeSites = installSites(world);
  const camera = new PerspectiveCamera(24, 1, 1, 30000);
  camera.up.set(0, 0, 1);
  return {
    draw(frame: Frame) {
      const { width, height, angle, anchor, pitch, scale, focus } = frame;
      const d = frame.distance;
      camera.fov = (Math.atan(height / (2 * d * scale)) * 360) / Math.PI;
      camera.setViewOffset(width, height, width / 2 - anchor.x, height / 2 - anchor.y, width, height);
      camera.position.set(
        focus.x - d * Math.sin(angle) * Math.sin(pitch),
        focus.y - d * Math.cos(angle) * Math.sin(pitch),
        d * Math.cos(pitch),
      );
      camera.lookAt(focus.x, focus.y, 0);
      camera.updateProjectionMatrix();
      renderer.render(world, camera);
    },
    dispose() {
      removeSites();
      grid.dispose();
      material.dispose();
      relief.dispose();
      aerial.dispose();
      noiseField.dispose();
    },
  };
}
