import type { NormalizedBox, Rect } from '@/guide/geometry'
import type { Mark } from '@/guide/marks'
import { NORMALIZED, screenToImage } from '@/guide/geometry'

// 在截图上画编号、裁出截图的一部分（只在浏览器中运行，测试中换成模拟的）

/** 标记的颜色：相邻的编号用不同的颜色，容易分辨 */
const COLORS = ['#ff2d55', '#007aff', '#ff9500', '#1fa855', '#af52de', '#00a3c4']
/** 裁出的局部截图太小时放大到这么大（长边），模型看得更清楚 */
const MIN_CROP_SIDE = 768

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('截图无法读取'))
    image.src = dataUrl
  })
}

function createCanvas(width: number, height: number) {
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width))
  canvas.height = Math.max(1, Math.round(height))
  const context = canvas.getContext('2d')
  if (!context) throw new Error('无法绘制截图')
  return { canvas, context }
}

/**
 * 在截图上画出编号的方框（Set-of-Mark），返回 JPEG 的 data URL（比 PNG 小，交给识图模型足够清楚）。
 * window 为截图覆盖的屏幕范围
 */
export async function drawMarks(dataUrl: string, marks: Mark[], window: Rect): Promise<string> {
  const image = await loadImage(dataUrl)
  const { canvas, context } = createCanvas(image.naturalWidth, image.naturalHeight)
  context.drawImage(image, 0, 0)
  const size = { width: canvas.width, height: canvas.height }
  // 编号的字号随截图的大小变化
  const fontSize = Math.max(11, Math.round(Math.min(size.width, size.height) / 70))
  context.font = `bold ${fontSize}px "Segoe UI", Arial, sans-serif`
  context.textBaseline = 'top'
  context.lineWidth = Math.max(1.5, fontSize / 8)

  for (const mark of marks) {
    const rect = screenToImage(mark.rect, window, size)
    const color = COLORS[mark.id % COLORS.length]!
    context.strokeStyle = color
    context.strokeRect(rect.x, rect.y, rect.width, rect.height)
    // 编号放在方框左上角的外面，放不下时放在里面
    const label = String(mark.id)
    const labelWidth = context.measureText(label).width + 6
    const labelHeight = fontSize + 4
    const x = Math.min(Math.max(0, rect.x), size.width - labelWidth)
    const y = rect.y - labelHeight >= 0 ? rect.y - labelHeight : rect.y
    context.fillStyle = color
    context.fillRect(x, y, labelWidth, labelHeight)
    context.fillStyle = '#fff'
    context.fillText(label, x + 3, y + 2)
  }
  return canvas.toDataURL('image/jpeg', 0.9)
}

/** 裁出截图中的一部分（相对坐标），较小时放大，返回 JPEG 的 data URL */
export async function cropImage(dataUrl: string, box: NormalizedBox): Promise<string> {
  const image = await loadImage(dataUrl)
  const [left, top, right, bottom] = box
  const source = {
    x: (left / NORMALIZED) * image.naturalWidth,
    y: (top / NORMALIZED) * image.naturalHeight,
    width: ((right - left) / NORMALIZED) * image.naturalWidth,
    height: ((bottom - top) / NORMALIZED) * image.naturalHeight,
  }
  const zoom = Math.max(1, MIN_CROP_SIDE / Math.max(source.width, source.height))
  const { canvas, context } = createCanvas(source.width * zoom, source.height * zoom)
  context.imageSmoothingQuality = 'high'
  context.drawImage(image, source.x, source.y, source.width, source.height, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/jpeg', 0.92)
}
