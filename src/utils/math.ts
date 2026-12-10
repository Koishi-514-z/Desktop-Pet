// 线性插值：返回 a 到 b 之间，按比例 t（0~1）插值后的结果
export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

// 返回 [min, max) 区间内的随机浮点数
export function randFloat(min: number, max: number): number {
  return min + Math.random() * (max - min)
}

// 返回 [min, max] 区间内的随机整数
export function randInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min
}

// 将一个值限制在 [min, max] 区间内
export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max))
}

// 正弦缓入缓出：t 为 0~1 的进度，两端变化慢、中间变化快，返回值同样在 0~1 之间
export function easeInOutSine(t: number): number {
  return (1 - Math.cos(Math.PI * t)) / 2
}

// 二次缓入：开始慢、越来越快（如下落）
export function easeInQuad(t: number): number {
  return t * t
}

// 三次缓出：开始快、越来越慢（如突然的动作）
export function easeOutCubic(t: number): number {
  return 1 - (1 - t) ** 3
}

// 快起慢停：开始很快、之后逐渐放慢，在 half 处完成一半（half 取 0～0.5，越小起得越快；0.5 即缓入缓出）。
// 先把时间扭曲成前快后慢，再套缓入缓出：两端的速度仍为 0、加速度有限，起止不会顿挫
export function easeFastSlow(t: number, half = 0.3): number {
  const power = Math.log(0.5) / Math.log(1 - half)
  return easeInOutSine(1 - (1 - t) ** power)
}

// 有概率 p 返回 true
export function randBool(p: number): boolean {
  return Math.random() < p
}