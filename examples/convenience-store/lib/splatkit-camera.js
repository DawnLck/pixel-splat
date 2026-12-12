// 环绕相机：默认自动缓慢摇摆（像一台慢推的摄影机），拖动即可接管。
// 机位本身来自场景的 camera（pos / target / fov / swing）：这里把「机位」拆成 方位 yaw0 / 俯仰 pitch0 / 距离 dist 三个环绕量，
// 自动摇摆和手动拖动都加在这三个量上。
import { clamp } from './splatkit-noise.js';

// 机位（pos / target）→ 环绕量：dist 距离、pitch0 俯仰、yaw0 方位
export function orbitOf(base) {
  const dx = base.pos[0] - base.target[0], dy = base.pos[1] - base.target[1], dz = base.pos[2] - base.target[2];
  const dist = Math.hypot(dx, dy, dz);
  return { dist, pitch0: Math.asin(dy / dist), yaw0: Math.atan2(dx, dz) };
}

// 环绕量 → 相机位置（写回 base.pos）。改机位的工具用它
export function setOrbit(base, yaw, pitch, dist) {
  const o = orbitOf(base), d = o.dist * dist, cp = Math.cos(pitch), sp = Math.sin(pitch);
  base.pos[0] = base.target[0] + Math.sin(o.yaw0 + yaw) * cp * d;
  base.pos[1] = base.target[1] + sp * d;
  base.pos[2] = base.target[2] + Math.cos(o.yaw0 + yaw) * cp * d;
  return base;
}

export class OrbitRig {
  // base: { pos: [x,y,z], target: [x,y,z], fov, swing }（swing = 自动摇摆幅度，0 就是机位不动）
  constructor(base) {
    this.base = base;
    this.mode = 'auto';           // auto = 自动摇摆；manual = 手动
    this.playing = true;
    this.time = 0;
    this.manual = { yaw: 0, pitch: orbitOf(base).pitch0, dist: 1 };
    this.target = { ...this.manual };
    this.pose = { ...this.manual };
  }

  // 自动：左右摆 ±0.24 弧度，俯仰微动，距离缓慢呼吸。三个频率互不成整数比，所以机位不会自己重复。
  autoPose(t) {
    const k = this.base.swing ?? 1;
    const ph = (w, off = 0) => w * t + off;
    return {
      yaw: Math.sin(ph(0.17)) * 0.24 * k,
      pitch: orbitOf(this.base).pitch0 + Math.sin(ph(0.12, 1.0)) * 0.05 * k,
      dist: 1 + Math.sin(ph(0.1)) * 0.07 * k,
    };
  }

  update(dt) {
    if (this.mode === 'auto' && this.playing) this.time += dt;
    Object.assign(this.target, this.mode === 'auto' ? this.autoPose(this.time) : this.manual);
    const k = 1 - Math.exp(-dt / 0.35);
    for (const key of ['yaw', 'pitch', 'dist']) this.pose[key] += (this.target[key] - this.pose[key]) * k;
  }

  snap() { Object.assign(this.pose, this.target); }

  toManual() {
    if (this.mode === 'manual') return;
    this.mode = 'manual';
    Object.assign(this.manual, this.pose);
  }

  toAuto() { this.mode = 'auto'; this.playing = true; }
}

export function applyPose(cam, pose, base) {
  const o = orbitOf(base), d = o.dist * pose.dist, cp = Math.cos(pose.pitch), sp = Math.sin(pose.pitch);
  cam.position.set(base.target[0] + Math.sin(o.yaw0 + pose.yaw) * cp * d, base.target[1] + sp * d, base.target[2] + Math.cos(o.yaw0 + pose.yaw) * cp * d);
  cam.fov = base.fov;
  cam.up.set(0, 1, 0);
  cam.lookAt(base.target[0], base.target[1], base.target[2]);
  cam.updateProjectionMatrix();
  cam.updateMatrixWorld(true);   // 顺带更新 matrixWorldInverse
}

export const clampPose = (p) => {
  p.yaw = clamp(p.yaw, -1.1, 1.1);
  p.pitch = clamp(p.pitch, -0.12, 0.75);
  p.dist = clamp(p.dist, 0.45, 1.6);
};
