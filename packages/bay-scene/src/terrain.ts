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
vec3 bay(vec2 p){
  vec2 a=mat2(.96,-.24,.24,.96)*p;
  float swell=.20+noiseAt(p*.0011)*.36+noiseAt(p*.0038)*.14+noiseAt(p*.013)*.10;
  vec2 q=a*vec2(.06,.21)+vec2(swell*3.);
  float waves=.37*noiseAt(q)+.29*noiseAt(q*1.63)+.34*noiseAt(q*3.8);
  float glints=pow(max(0.,(waves-.52)*2.8),3.);
  float glare=smoothstep(.41,.95,localUv.x*.6+localUv.y*.85);
  float rim=clamp((heightAt(localUv+px*6.)+heightAt(localUv-px*6.)
   +heightAt(localUv+vec2(-6.,6.)*px)+heightAt(localUv+vec2(6.,-6.)*px))*.035,0.,1.);
  vec3 water=mix(vec3(.003,.064,.068),vec3(.055,.231,.247),swell*.65+glare*.48);
  float crest=noiseAt(a*vec2(.17,.34))-.5;
  water+=vec3(.028,.065,.086)*(glare+swell-.58);
  water+=vec3(.04,.086,.077)*rim;
  water+=vec3(.58,.82,.85)*((waves-.5)*(.15+glare*.21)+glints*(.36+.55*glare)+crest*.12);
  water+=vec3(.074,.103,.128)*smoothstep(.51,1.03,swell+.45*glare)*glare;
  return water;
}
vec3 land(vec2 uv,float h){
  float east=heightAt(uv+vec2(px.x,0.))-heightAt(uv-vec2(px.x,0.));
  float north=heightAt(uv+vec2(0.,px.y))-heightAt(uv-vec2(0.,px.y));
  vec3 normal=normalize(vec3(-east/14.669,-north/18.499,1./${GEOGRAPHY.heightFactor.toFixed(3)}));
  vec3 sun=normalize(vec3(.82,-.36,.50));
  float direct=max(0.,dot(normal,sun));
  float shade=0.;
  for(int i=1;i<=5;i++){
    float dist=float(i*i)*14.;
    float nearby=heightAt(uv+(sun.xy*dist)/sizeM);
    shade=max(shade,smoothstep(.20,.38,(nearby-h)/dist));
  }
  direct*=1.-shade*.68;
  vec3 rgb=texture2D(aerial,uv).rgb;
  float gray=dot(rgb,vec3(.27,.62,.11));
  float vegetation=smoothstep(-.015,.10,rgb.g-rgb.b);
  vec3 albedo=mix(vec3(gray)*vec3(.88,.94,1.),rgb,clamp(.45+vegetation*.55,0.,1.));
  albedo=max(vec3(.0),(albedo-.34)*1.35+.30);
  albedo+=vegetation*vec3(.046,.038,-.038);
  vec3 shadows=vec3(.017,.038,.063)+albedo*vec3(.23,.27,.33);
  vec3 sunlight=albedo*vec3(1.35,1.17,.79)+vec3(.13,.09,.033);
  vec3 shaded=mix(shadows,sunlight,pow(direct,1.23));
  shaded += .027*(noiseAt(ground.xy*.29)-.5);
  return shaded;
}
void main(){
  vec2 uv=localUv;
  vec3 color;
  vec4 sampleHeight=texture2D(relief,uv);
  if(sampleHeight.a>.5){
    float h=heightAt(uv);
    color=land(uv,h);
  } else color=bay(ground.xy);
  float distanceFade=smoothstep(.54,.98,uv.y+.04*uv.x);
  float haze=(noiseAt(ground.xy*vec2(.002,.005))+.55*noiseAt(ground.xy*.009)+.30*noiseAt(ground.xy*.02))/1.85;
  color=mix(color,vec3(.61,.69,.73),distanceFade*(.16+.57*smoothstep(.53,.93,haze)));
  gl_FragColor=vec4(color,1.);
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
  const material = new ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms: {
      aerial: { value: aerial },
      relief: { value: relief },
      noiseField: { value: noiseField },
    },
    side: DoubleSide,
  });
  const subdivisions = window.innerWidth < 760 ? 30 : 60;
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
