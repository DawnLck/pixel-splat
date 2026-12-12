// 调色板：把一张 hex 表变成着色器要的 uniform 数组。颜色数学在 splatkit-color.js（那个文件不依赖 three）。
import * as THREE from 'three';
import { hex, luma } from './splatkit-color.js';

export * from './splatkit-color.js';

// 返回 { arr: Vector3[]（给着色器的 uniform）, n, hex }。
// 顺序：按亮度从暗到亮排（arr[0] 最暗、arr[n-1] 最亮），色板条和自检报告里都按这个顺序看。
export function makePalette(hexList) {
  const sorted = [...hexList].sort((a, b) => luma(hex(a)) - luma(hex(b)));
  return { arr: sorted.map((h) => new THREE.Vector3(...hex(h))), n: sorted.length, hex: sorted };
}
