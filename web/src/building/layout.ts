/**
 * 大樓的版面（世界座標，單位 = 素材像素）。純函式：給每層有幾扇窗，算出每層的位置、招牌、窗戶與標示的位置。
 *
 *   天空（雲、天線）
 *   屋頂
 *   N 樓 … 1 樓（一層一家公司；由下往上）
 *   一樓大廳（大門）
 *   人行道
 *   馬路
 *
 * 每層由左到右：左柱子｜招牌（plateCells 格，寫公司名）｜窗戶（一個 agent 一扇）｜右柱子｜標示區（驚嘆號、暫停、排隊）
 */
export interface BuildingMetrics {
  cellWidth: number
  floorHeight: number
  roofHeight: number
  groundHeight: number
}

export interface LayoutOptions {
  /** 招牌佔幾格 */
  plateCells?: number
  /** 每層至少幾格窗（公司 agent 很少時大樓不會太窄） */
  minWindows?: number
  /** 大樓左邊留白（放盆栽）；右邊標示區寬度 */
  marginLeft?: number
  indicatorWidth?: number
  skyHeight?: number
}

export interface FloorRect {
  companyId: string
  /** 由下往上第幾層（1 起算） */
  level: number
  x: number
  y: number
  w: number
  h: number
  plateX: number
  plateW: number
  /** 每扇窗的左上角 x（窗數 = 這家公司的 agent 數） */
  windowXs: number[]
  /** 右邊標示區的左上角 x */
  indicatorX: number
}

export interface BuildingLayout {
  width: number
  height: number
  cell: number
  floorHeight: number
  /** 大樓本體（柱子到柱子） */
  buildingX: number
  buildingW: number
  /** 每層有幾格可放窗（取最多 agent 的那層，至少 minWindows） */
  windowCells: number
  plateCells: number
  roofY: number
  floorsTop: number
  lobbyY: number
  sidewalkY: number
  streetY: number
  indicatorWidth: number
  /** 由下（1 樓）往上 */
  floors: FloorRect[]
}

export const DEFAULT_LAYOUT_OPTIONS: Required<LayoutOptions> = {
  plateCells: 4,
  minWindows: 6,
  marginLeft: 16,
  indicatorWidth: 40,
  skyHeight: 24,
}

export function computeBuildingLayout(
  floors: Array<{ companyId: string; windows: number }>,
  m: BuildingMetrics,
  options: LayoutOptions = {},
): BuildingLayout {
  const o = { ...DEFAULT_LAYOUT_OPTIONS, ...options }
  const cell = m.cellWidth
  const windowCells = Math.max(o.minWindows, ...floors.map((f) => Math.max(0, f.windows)))
  const buildingX = o.marginLeft
  const buildingW = (1 + o.plateCells + windowCells + 1) * cell
  const width = buildingX + buildingW + o.indicatorWidth
  const roofY = o.skyHeight
  const floorsTop = roofY + m.roofHeight
  const n = floors.length
  const lobbyY = floorsTop + n * m.floorHeight
  const sidewalkY = lobbyY + m.floorHeight
  const streetY = sidewalkY + m.groundHeight
  const height = streetY + m.groundHeight
  const plateX = buildingX + cell
  const plateW = o.plateCells * cell
  const firstWindowX = plateX + plateW
  const rects: FloorRect[] = floors.map((f, i) => {
    const level = i + 1
    const y = floorsTop + (n - level) * m.floorHeight
    return {
      companyId: f.companyId,
      level,
      x: buildingX,
      y,
      w: buildingW,
      h: m.floorHeight,
      plateX,
      plateW,
      windowXs: Array.from({ length: Math.max(0, f.windows) }, (_, k) => firstWindowX + k * cell),
      indicatorX: buildingX + buildingW,
    }
  })
  return {
    width,
    height,
    cell,
    floorHeight: m.floorHeight,
    buildingX,
    buildingW,
    windowCells,
    plateCells: o.plateCells,
    roofY,
    floorsTop,
    lobbyY,
    sidewalkY,
    streetY,
    indicatorWidth: o.indicatorWidth,
    floors: rects,
  }
}

/** 世界座標落在哪一層（含右邊標示區）；沒有回 null */
export function hitTestFloor(layout: BuildingLayout, wx: number, wy: number): FloorRect | null {
  for (const f of layout.floors) {
    if (wy >= f.y && wy < f.y + f.h && wx >= f.x && wx < f.indicatorX + layout.indicatorWidth) {
      return f
    }
  }
  return null
}

/**
 * 放大倍數（整數，裝置像素）：先試著把整棟放進可用的寬高；樓層太多放不下時，
 * 不小於 minCssZoom 倍（字才看得清楚），改成在容器裡上下捲動。寬度永遠優先放得下。
 */
export function buildingZoom(
  availCssWidth: number,
  availCssHeight: number,
  dpr: number,
  layout: Pick<BuildingLayout, 'width' | 'height'>,
  minCssZoom = 2,
  maxCssZoom = 4,
): number {
  const ratio = Math.max(1, dpr || 1)
  const fitW = Math.floor((Math.max(1, availCssWidth) * ratio) / layout.width)
  const fitH = Math.floor((Math.max(1, availCssHeight) * ratio) / layout.height)
  const minZ = Math.max(1, Math.round(ratio), Math.min(fitW, Math.round(minCssZoom * ratio)))
  const maxZ = Math.max(1, Math.round(maxCssZoom * ratio))
  return Math.max(minZ, Math.min(fitW, fitH, maxZ))
}
