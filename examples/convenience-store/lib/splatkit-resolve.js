// 风格化合成：把低分辨率的泼溅颜色量化到一张固定调色板上，再最近邻放大到屏幕。
//
// 三步：
//   1. 中值（低分辨率 → 低分辨率）：条件 3×3 中值滤波。泼溅是硬边圆盘，边缘会漏出单像素的杂色，
//      中值滤波只吃掉这种孤立噪点，不动成片的形状——「干净」主要是这一步和抖动强度一起决定的。
//      默认一遍；setMedian(n) 可以跑 n 遍（0 关掉）。连成片的针孔（一格 3 个以上）一遍吃不掉，第二遍能再吃掉一些
//   2. 量化（低分辨率 → 低分辨率）：在最近两色之间按 8×8 有序抖动取舍，
//      抖动坐标用的是**低分辨率像素**的整数坐标，所以每个像素块内部完全一致；
//      第二近的色离得太远时就不抖，否则会在两种不相干的色相之间打出棋盘格
//   3. 放大（低分辨率 → 屏幕）：最近邻取样，边缘是硬的像素块，不做任何插值
import * as THREE from 'three';

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

// 条件去噪：3×3 邻域里，与中心像素颜色接近的邻居不超过 1 个时，才把它换成中值。
// 孤立的杂色点和轮廓上 1–2 像素的毛刺会被吃掉；1 像素宽的细线（两侧各有同色邻居）和尖角原样保留。
const FRAG_MEDIAN = /* glsl */ `
uniform sampler2D tColor;
uniform vec2 uLowSize;
varying vec2 vUv;

float med9(float v[9]) {
  for (int i = 1; i < 9; i++) {
    float k = v[i];
    int j = i - 1;
    for (int jj = j; jj >= 0; jj--) {
      if (v[jj] <= k) break;
      v[jj + 1] = v[jj];
      v[jj] = k;
    }
  }
  return v[4];
}

void main() {
  vec2 lp = floor(vUv * uLowSize);
  vec2 px = 1.0 / uLowSize;
  float r[9], g[9], b[9];
  vec3 c0 = texture(tColor, (lp + 0.5) * px).rgb;
  int same = 0;
  for (int j = 0; j < 3; j++) for (int i = 0; i < 3; i++) {
    vec3 c = texture(tColor, (lp + vec2(float(i) - 1.0, float(j) - 1.0) + 0.5) * px).rgb;
    int k = j * 3 + i;
    r[k] = c.r; g[k] = c.g; b[k] = c.b;
    if (k != 4 && distance(c, c0) < 0.05) same++;
  }
  vec3 m = vec3(med9(r), med9(g), med9(b));
  gl_FragColor = vec4(same <= 1 ? m : c0, 1.0);
}
`;

const FRAG_QUANT = /* glsl */ `
uniform sampler2D tColor;
uniform vec2 uLowSize;
uniform vec3 uPal[PALETTE_N];
uniform float uDither;
uniform float uGain;
uniform vec2 uGap;    // 两色色差门槛：x 以下不抖、y 以上照旧
uniform vec2 uFar;    // 第二近的色离中心多远就不抖：x 起、y 止
uniform vec2 uEdge;   // 邻域差多大就算一条边：x 起、y 止
varying vec2 vUv;

// 8×8 Bayer 矩阵（递归定义）
float bayer2(vec2 a) { a = floor(a); return fract(a.x * 0.5 + a.y * a.y * 0.75); }
float bayer4(vec2 a) { return bayer2(0.5 * a) * 0.25 + bayer2(a); }
float bayer8(vec2 a) { return bayer4(0.5 * a) * 0.25 + bayer2(a); }

void main() {
  vec2 lp = floor(vUv * uLowSize);
  vec2 px = 1.0 / uLowSize;
  vec3 col = clamp(texture(tColor, (lp + 0.5) / uLowSize).rgb * uGain, 0.0, 1.0);
  float b = bayer8(lp);
  // 交界处不抖：上下左右与中心的差只要有一处明显，就是一条边——边上打棋盘格会把轮廓弄毛
  vec3 cl = texture(tColor, (lp + vec2(-1.0, 0.0) + 0.5) * px).rgb;
  vec3 cr = texture(tColor, (lp + vec2(1.0, 0.0) + 0.5) * px).rgb;
  vec3 cu = texture(tColor, (lp + vec2(0.0, 1.0) + 0.5) * px).rgb;
  vec3 cd = texture(tColor, (lp + vec2(0.0, -1.0) + 0.5) * px).rgb;
  float edge = max(max(distance(col, cl), distance(col, cr)), max(distance(col, cu), distance(col, cd)));
  // 找最近的两色
  float d1 = 1e9, d2 = 1e9;
  vec3 c1 = uPal[0], c2 = uPal[0];
  for (int i = 0; i < PALETTE_N; i++) {
    vec3 e = col - uPal[i];
    float d = dot(e, e);
    if (d < d1) { d2 = d1; c2 = c1; d1 = d; c1 = uPal[i]; }
    else if (d < d2) { d2 = d; c2 = uPal[i]; }
  }
  float f = sqrt(d1) / (sqrt(d1) + sqrt(d2) + 1e-5);
  // 第二近的色离得太远就不抖：否则会在两种不相干的色相之间打出整片棋盘格
  float allow = (1.0 - smoothstep(uFar.x, uFar.y, sqrt(d2))) * (1.0 - smoothstep(uEdge.x, uEdge.y, edge));
  // 两色本身太接近也不抖：暗部相邻色抖出来不是渐变而是规则点阵——画面里「点阵图一样的纹理」就来自它们。
  // 门槛要落在调色板的空档里（见 splatkit-palette.js 的 pairGaps / gapHoles），否则会有一对色突然开始抖。
  allow *= smoothstep(uGap.x, uGap.y, distance(c1, c2));
  gl_FragColor = vec4((b < f * uDither * allow) ? c2 : c1, 1.0);
}
`;

const FRAG_BLIT = /* glsl */ `
uniform sampler2D tQuant;
uniform vec2 uLowSize;
varying vec2 vUv;
void main() {
  vec2 lp = floor(vUv * uLowSize);
  gl_FragColor = vec4(texture(tQuant, (lp + 0.5) / uLowSize).rgb, 1.0);
}
`;

// 抖动参数：四个量决定「哪里抖、抖多密」。默认值就写在这里，面板、查询参数和抓帧钩子都从这一份出发。
//   strength 强度：抖动强度。0 = 完全不抖（硬边像素画最干净）；0.2 左右开始有明显的过渡带
//   gap      门槛：两个候选色本身色差低于它就不抖。要落在调色板的空档里
//   edge     边缘：邻域差超过它就算一条边，边上不抖
//   far      远色：第二近的色离中心比它远就不抖
export const DITHER_DEFAULTS = { strength: 0, gap: 0.125, edge: 0.035, far: 0.07 };
// 三个门槛都是一段过渡带：低于 x 完全不抖，高于 y 照旧，中间按 smoothstep 渐入
export const DITHER_BAND = { gap: 0.012, edge: 0.055, far: 0.09 };
export const DITHER_MAX = { strength: 0.6, gap: 0.3, edge: 0.15, far: 0.3 };

export class Resolve {
  constructor(palette) {
    this.palette = palette;
    this.medianPasses = 1;         // 中值滤波跑几遍（默认 1）
    this.srcTex = null;            // 泼溅颜色通道的纹理（中值滤波的输入）
    this.uMed = {
      tColor: { value: null },
      uLowSize: { value: new THREE.Vector2(1, 1) },
    };
    this.uQuant = {
      tColor: { value: null },
      uLowSize: { value: new THREE.Vector2(1, 1) },
      uPal: { value: palette.arr },
      uDither: { value: DITHER_DEFAULTS.strength },
      uGain: { value: 1.0 },
      uGap: { value: new THREE.Vector2(DITHER_DEFAULTS.gap, DITHER_DEFAULTS.gap + DITHER_BAND.gap) },
      uFar: { value: new THREE.Vector2(DITHER_DEFAULTS.far, DITHER_DEFAULTS.far + DITHER_BAND.far) },
      uEdge: { value: new THREE.Vector2(DITHER_DEFAULTS.edge, DITHER_DEFAULTS.edge + DITHER_BAND.edge) },
    };
    this.uBlit = { tQuant: { value: null }, uLowSize: { value: new THREE.Vector2(1, 1) } };
    const mk = (frag, uniforms) => {
      const m = new THREE.ShaderMaterial({ uniforms, defines: { PALETTE_N: palette.n }, vertexShader: VERT, fragmentShader: frag, depthTest: false, depthWrite: false });
      const s = new THREE.Scene();
      const q = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), m);
      q.frustumCulled = false;
      s.add(q);
      return s;
    };
    this.sceneMed = mk(FRAG_MEDIAN, this.uMed);
    this.sceneQuant = mk(FRAG_QUANT, this.uQuant);
    this.sceneBlit = mk(FRAG_BLIT, this.uBlit);
    this.camera = new THREE.Camera();
    this.rt = null;
    this.rtMed = null;
    this.rtMed2 = null;            // 第二遍中值的输出（两遍之间来回倒）
  }

  // 泼溅颜色通道换了尺寸就重建量化目标
  resize(lowW, lowH) {
    if (this.rt) this.rt.dispose();
    if (this.rtMed) this.rtMed.dispose();
    if (this.rtMed2) this.rtMed2.dispose();
    const opt = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false, depthBuffer: false };
    this.rt = new THREE.WebGLRenderTarget(lowW, lowH, opt);
    this.rtMed = new THREE.WebGLRenderTarget(lowW, lowH, opt);
    this.rtMed2 = new THREE.WebGLRenderTarget(lowW, lowH, opt);
    this.uMed.uLowSize.value.set(lowW, lowH);
    this.uQuant.uLowSize.value.set(lowW, lowH);
    this.uBlit.uLowSize.value.set(lowW, lowH);
  }

  // 泼溅颜色通道的纹理
  setSource(tex) { this.srcTex = tex; this.uMed.tColor.value = tex; }

  // 中值滤波跑几遍：0 = 关掉，1 = 默认，2–3 = 针孔多的时候多跑几遍（每遍一个低分辨率全屏通道，很便宜）
  setMedian(n) { this.medianPasses = Math.max(0, Math.min(3, Math.round(+n) || 0)); }

  // 量化前的曝光：整幅画面太暗 / 太亮时调它（不要去改场景里的灯）
  setGain(g) { this.uQuant.uGain.value = g; }

  setDither(d) {
    const u = this.uQuant;
    u.uDither.value = d.strength;
    u.uGap.value.set(d.gap, d.gap + DITHER_BAND.gap);
    u.uEdge.value.set(d.edge, d.edge + DITHER_BAND.edge);
    u.uFar.value.set(d.far, d.far + DITHER_BAND.far);
  }

  render(renderer) {
    let src = this.srcTex;
    if (this.medianPasses > 0) {
      // 1. 中值：泼溅颜色 → rtMed（→ rtMed2 → rtMed …，两遍之间来回倒）
      const targets = [this.rtMed, this.rtMed2];
      for (let i = 0; i < this.medianPasses; i++) {
        this.uMed.tColor.value = src;
        renderer.setRenderTarget(targets[i % 2]);
        renderer.render(this.sceneMed, this.camera);
        src = targets[i % 2].texture;
      }
      this.uMed.tColor.value = this.srcTex;
    }
    this.uQuant.tColor.value = src;
    // 2. 量化：→ rt
    renderer.setRenderTarget(this.rt);
    renderer.render(this.sceneQuant, this.camera);
    // 3. 放大：rt → 屏幕
    this.uBlit.tQuant.value = this.rt.texture;
    renderer.setRenderTarget(null);
    renderer.render(this.sceneBlit, this.camera);
  }

  dispose() {
    if (this.rt) this.rt.dispose();
    if (this.rtMed) this.rtMed.dispose();
    if (this.rtMed2) this.rtMed2.dispose();
    for (const s of [this.sceneMed, this.sceneQuant, this.sceneBlit]) { s.children[0].geometry.dispose(); s.children[0].material.dispose(); }
  }
}
