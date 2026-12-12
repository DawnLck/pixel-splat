// 天空 / 背景渐变：一个全屏四边形，按视线仰角在几档颜色之间平滑过渡（地平线 → 可选的中间档 → 天顶）。
// 它的输出会被量化器接手——平滑渐变会被抖成像素画里那种「两色交错的过渡带」。
// 没有它，背景是一整块纯色，画面会像一张贴在棚里的白模照片。
// 另外可以挂几团「光晕」（月亮、太阳周围被照亮的那圈天空）：在着色器里按视线夹角加到天空色上，
// 过渡带用同一个 Bayer 抖动打散。不用泼溅铺——发光泼溅的半径有像素上限，铺不出很宽的晕。
import * as THREE from 'three';
import { hex } from './splatkit-color.js';

const NGLOW = 4;

const VERT = /* glsl */ `
varying vec2 vNdc;
void main() {
  vNdc = position.xy;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const FRAG = /* glsl */ `
uniform vec3 uZenith, uMid, uHorizon, uGround;   // 天顶 / 中间档 / 地平线 / 地面（地平线以下）
uniform float uMidT;                       // 中间档在渐变里的位置（0..1，和 uHorizonY 同一把尺；0 = 没有这一档）
uniform vec3 uCamRight, uCamUp, uCamFwd;   // 相机的三个轴（世界空间）
uniform vec2 uTan;                         // tan(fov/2)·宽高比, tan(fov/2)
uniform float uHorizonY, uSharp, uGroundSharp, uDither;
uniform vec4 uGlowDir[NGLOW];              // xyz = 光晕中心的方向（世界空间）· w = 半径（弧度）
uniform vec4 uGlowCol[NGLOW];              // rgb = 中心处加多少颜色 · w = 过渡带的宽度（占半径的比例，0 = 硬边色带）
varying vec2 vNdc;

// 8×8 Bayer 矩阵（和 resolve 里的同一个）
float bayer2(vec2 a) { a = floor(a); return fract(a.x * 0.5 + a.y * a.y * 0.75); }
float bayer4(vec2 a) { return bayer2(0.5 * a) * 0.25 + bayer2(a); }
float bayer8(vec2 a) { return bayer4(0.5 * a) * 0.25 + bayer2(a); }

void main() {
  vec3 dir = normalize(uCamFwd + uCamRight * (vNdc.x * uTan.x) + uCamUp * (vNdc.y * uTan.y));
  // 在仰角上先加一点有序抖动：平滑渐变落到调色板上时，两档颜色之间会打出像素画那种交错的过渡带，
  // 而不是一条条硬边的色带。gl_FragCoord 是低分辨率像素的坐标，所以抖动图案跟着像素块走。
  float b8 = bayer8(gl_FragCoord.xy);
  float e = dir.y + (b8 - 0.5) * uDither;   // 视线仰角的正弦：0 = 水平，1 = 正上方
  float t = clamp((e - uHorizonY) / max(1.0 - uHorizonY, 1e-3), 0.0, 1.0);
  vec3 col = e > uHorizonY
    ? (t < uMidT
        ? mix(uHorizon, uMid, smoothstep(0.0, uMidT, t))                                   // 地平线 → 中间档：两头缓、中间快
        : mix(uMid, uZenith, pow(clamp((t - uMidT) / max(1.0 - uMidT, 1e-3), 0.0, 1.0), uSharp)))
    : mix(uHorizon, uGround, clamp((uHorizonY - e) * uGroundSharp, 0.0, 1.0));
  for (int i = 0; i < NGLOW; i++) {
    float a = acos(clamp(dot(dir, uGlowDir[i].xyz), -1.0, 1.0)) / max(uGlowDir[i].w, 1e-4) + (b8 - 0.5) * uGlowCol[i].w;
    float k = max(0.0, 1.0 - a * a);
    col += uGlowCol[i].rgb * k * k;         // 中心最亮，到边缘平滑地落到 0
  }
  gl_FragColor = vec4(col, 1.0);
}
`;

export class Sky {
  // o: { zenith, horizon, ground }（hex）· horizonY 地平线抬多高（仰角正弦，默认 0）
  //    · mid / midY 可选的中间档：颜色（hex）和它所在的仰角（正弦，和 horizonY 同一把尺）。
  //      天空从地平线到天顶要过三档颜色时用它（地平线 → mid → 天顶）；不给就是原来的两档。
  //    · sharp 天顶方向的过渡曲线（越小越快到天顶色，默认 0.6）· groundSharp 地平线以下多快变成地面色（默认 6）
  //    · dither 仰角上的抖动幅度（默认 0.02；0 = 硬边色带，越大过渡带越宽）
  //    · glows 最多 4 团光晕：[{ dir: [x, y, z] 中心方向（世界空间，不必归一化）, color: [r, g, b] 中心处加的颜色,
  //      radius 半径（弧度）, dither 过渡带宽度（占半径的比例，默认 0.1） }]
  constructor(o = {}) {
    const glows = (o.glows || []).slice(0, NGLOW), d = new THREE.Vector3();
    this.dither = o.dither ?? 0.02;
    this.u = {
      uZenith: { value: new THREE.Vector3(...hex(o.zenith ?? 0x04060e)) },
      uHorizon: { value: new THREE.Vector3(...hex(o.horizon ?? 0x1c3d6c)) },
      uMid: { value: new THREE.Vector3(...hex(o.mid ?? o.horizon ?? 0x1c3d6c)) },
      uMidT: { value: o.midY !== undefined ? (o.midY - (o.horizonY ?? 0)) / Math.max(1 - (o.horizonY ?? 0), 1e-3) : 0 },
      uGround: { value: new THREE.Vector3(...hex(o.ground ?? o.horizon ?? 0x04060e)) },
      uCamRight: { value: new THREE.Vector3(1, 0, 0) },
      uCamUp: { value: new THREE.Vector3(0, 1, 0) },
      uCamFwd: { value: new THREE.Vector3(0, 0, -1) },
      uTan: { value: new THREE.Vector2(1, 1) },
      uHorizonY: { value: o.horizonY ?? 0 },
      uSharp: { value: o.sharp ?? 0.6 },
      uGroundSharp: { value: o.groundSharp ?? 6 },
      uDither: { value: o.dither ?? 0.02 },
      uGlowDir: { value: Array.from({ length: NGLOW }, (_, i) => { const g = glows[i]; return g ? new THREE.Vector4(...d.set(...g.dir).normalize().toArray(), g.radius ?? 0.2) : new THREE.Vector4(0, 0, 1, 1); }) },
      uGlowCol: { value: Array.from({ length: NGLOW }, (_, i) => { const g = glows[i]; return g ? new THREE.Vector4(g.color[0], g.color[1], g.color[2], g.dither ?? 0.1) : new THREE.Vector4(0, 0, 0, 0); }) },
    };
    this.material = new THREE.ShaderMaterial({ uniforms: this.u, defines: { NGLOW }, vertexShader: VERT, fragmentShader: FRAG, depthTest: false, depthWrite: false });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
    quad.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(quad);
    this.camera = new THREE.Camera();
  }

  // 每帧（或相机动了之后）更新一次。
  // mirror = true：按「关于水平面镜像后的方向」取色——画倒影那一遍时用（水面里看到的天空是上下颠倒的，月晕也跟着倒过来）。
  // 只翻相机的三个轴就够了：整幅天空连同光晕一起上下颠倒，光晕方向本身不用再动。
  // 镜像那一遍不加仰角抖动：倒影还会被波纹推开、再量化一次，天空里那层 Bayer 图案会变成水面上的一层噪点。
  setCamera(cam, mirror = false) {
    const e = cam.matrixWorld.elements, k = mirror ? -1 : 1;
    this.u.uCamRight.value.set(e[0], e[1] * k, e[2]);
    this.u.uCamUp.value.set(e[4], e[5] * k, e[6]);
    this.u.uCamFwd.value.set(-e[8], -e[9] * k, -e[10]);
    this.u.uDither.value = mirror ? 0 : this.dither;
    const t = Math.tan((cam.fov * Math.PI) / 360);
    this.u.uTan.value.set(t * cam.aspect, t);
  }

  // 画进指定的渲染目标（不写深度，所以之后的泼溅照常盖住它）
  render(renderer, target) {
    renderer.setRenderTarget(target);
    renderer.render(this.scene, this.camera);
  }

  dispose() {
    this.scene.children[0].geometry.dispose();
    this.material.dispose();
  }
}
