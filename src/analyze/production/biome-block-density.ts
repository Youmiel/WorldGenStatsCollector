import type { Analyzer, AnalyzerModule, ChunkHandle } from "../types.js"

/**
 * 按群系统计**全部非空气方块**的密度，并判断哪些方块的密度可以视为跨群系一致。
 *
 * 与 `section-block-histogram` 的区别：那边只有维度级（全局）密度，没有群系轴；
 * 下游按「先群系、后方块密度」取值时，只能拿全局密度套到所有群系。
 * 本分析器给每个群系各自的方块密度，并给出一个统一的容差判定。
 *
 * 主口径是**按 16 格区段分层**的三维密度：`该方块在该 (群系, 区段) 的数量 / 该群系该区段的可挖固体数`。
 * 分区段是必要的 —— 矿石只生成在局部层位，用全柱体积作分母会把「柱子有多高」
 * 混进密度：山峰地表在 y 120+，煤矿层紧贴地表；深海那根柱子大半是水。
 * 实测分段后 `end_stone` 跨群系极差从 123% 降到 1%，煤矿从 162% 降到中位 120%。
 *
 * 群系归属口径（`biomeBasis`，默认 `auto`）：
 * - 主世界 / 下界（默认 `in-situ`）：群系取方块自身所在位置的群系单元。主世界 1.18+
 *   的群系由 multi-noise 三维决定（洞穴群系与地表群系可在同一列共存），按列归属会把
 *   洞穴方块摊进地表群系、洞穴群系则没有自己的行；下界本来就是按 4³ 单元三维分布。
 * - 末地（默认 `surface`）：群系取该列地表（最高非空气方块）处的群系，方块按所在列
 *   的地表群系归属，保留 `areaFraction` 供到达成本使用。
 * - 显式 `surface` / `in-situ` 覆盖上面两条。`surface` 回答「站在这个群系的表面往下挖
 *   能挖到什么」，`in-situ` 回答「这个三维群系单元里有什么」。
 *
 * 密度分母：
 * - `surface`：`chunkEquivalent = 地表列数 / 256`，即该群系占的等效区块面积。
 * - `in-situ`：`chunkEquivalent = 该群系非空气方块数 / 每区块平均非空气方块数`，
 *   即等效满固体区块数。只数非空气方块，避免顶部空气与洞穴稀释密度。
 *
 * 一致容差（`tolerancePct`）：
 * 两级判据，优先级从高到低：
 * 1. 存在性：某些可靠群系有该方块（`count >= minExistenceCount`）、某些一个都没有，
 *    则直接记 `uniform: false` 并标 `biomeSpecific`。这一级专治稀有小矿 —— 绿宝石只在
 *    山地生成，分段后每格不足 500 个会被密度门槛滤光，但「山地有、其余全无」才是它的本质特征。
 * 2. 密度：逐区段比较各群系的三维密度，极差占比取所有区段的**中位数**与容差比。
 *    用中位数而非最差段：层位交界（深板岩与石头在 y=0 附近）的过渡高度因群系地形而异，
 *    那是单段局部效应，不该否定「其余各段都均匀」。
 * 无三维样本时退回二维（全柱）判定；二维样本也不足则记 `null`，避免把「没测到」伪装成「一致」。
 *
 * `excludeFluids`（默认开启）让三维分母不计水与岩浆：流体占的体积挖不到东西，
 * 算进去会按水深稀释密度，制造出与挖矿体验无关的差异。
 *
 * params:
 *   tolerancePct?: number  一致容差百分比（默认 30）
 *   minChunks?: number     群系面积阈值，等效区块数（默认 200）
 *   minCount?: number      二维判定时单群系所需的最少方块数（默认 5000）
 *   minBiomes?: number     至少多少个可靠群系才判是否一致（默认 5）
 *   minSectionCount?: number  三维判定时该方块在单区段所需的最少个数（默认 500）
 *   minSectionSolid?: number  区段参与三维判定的最少可挖固体数（默认 2000）
 *   minExistenceCount?: number  判「该群系确实有」的最少个数（默认 100）
 *   excludeFluids?: boolean  三维分母是否排除水与岩浆（默认 true）
 *   sections?: boolean     是否输出三维分解（默认 true）
 *   biomeBasis?: string    auto（默认：主世界/下界 in-situ、末地 surface）/ surface / in-situ
 *   yMin?, yMax?: number   只统计该高度范围内的方块
 *   diagnostics?: boolean  是否输出劈半噪声与跨群系波动分布（默认 false）
 *   top?: number           控制台摘要列出的群系数（默认 10）
 */

const KEY = "biome-block-density"

/**
 * 跨群系一致容差。
 *
 * 实测分界很清楚（分段后极差的中位数）：深板岩族 14%~29%、`lapis_ore` 29%、
 * `redstone_ore` 26%、基岩 3%；而确实按群系变化的方块远高于此 —— 黏土 565%、
 * 沙子 1181%、石头 196%、煤矿 120%。30% 落在两者之间。
 * `diagnostics: true` 与 `sectionStats` 会输出本次运行的实测分布，换版本或换地形包后
 * 可用它复核。
 */
export const DEFAULT_TOLERANCE_PCT = 30

const DEFAULT_MIN_CHUNKS = 200
/**
 * 单群系参与容差判定的最少方块数。
 *
 * 取 5000：泊松噪声 1/√5000 ≈ 1.4%，跨 30 多个群系的极差约 4σ ≈ 6%；
 * 实测深板岩族在 5000 档的极差 6%~17%，与噪声量级一致。门槛降到 200 时，
 * 小样本群系的极差会被采样噪声抬到 100% 以上，把真实同密度方块误判为不一致。
 */
const DEFAULT_MIN_COUNT = 5000
const DEFAULT_MIN_BIOMES = 5
const DEFAULT_TOP = 10
/**
 * 三维（逐区段）判定的两个门槛。
 *
 * 分段后每个 (群系, 区段) 的样本远小于全柱，所以不能用全柱的 5000。
 * 取 500：泊松噪声 1/√500 ≈ 4.5%，跨 50 个群系的极差约 4σ ≈ 18%，
 * 仍在 20% 容差内；再低就会被噪声撑破阈值。
 */
const DEFAULT_MIN_SECTION_COUNT = 500
/** 该群系该区段的可挖固体数下限，太小则该段密度不可信 */
const DEFAULT_MIN_SECTION_SOLID = 2000
/**
 * 判「这个群系确实有该方块」的最少个数。
 *
 * 存在性判定要比密度判定宽松得多：绿宝石在山地群系全区只有几千个（分段后不足 500），
 * 但「山地有、其余全无」才是它最重要的特征。取 100 是为了排除「恰好掉了一个」的偶然。
 */
const DEFAULT_MIN_EXISTENCE_COUNT = 100

/** 一列 = 1 方块²，一个区块 16×16 = 256 列 */
const COLUMNS_PER_CHUNK = 256

/**
 * 不算「可挖固体」的方块。
 *
 * 体积分母只统计实心方块时，水与岩浆必须排除：深海的柱子里一半以上是海水，
 * 把它们算进分母会把深海矿石密度稀释到山峰的三分之一，制造出与挖矿体验无关的
 * 差异。排除后密度才表示「每立方实心方块里含多少该方块」，与水深无关。
 */
const FLUID = new Set([
  "minecraft:water", "minecraft:bubble_column",
  "minecraft:lava",
])

/**
 * 群系累计。计数放在一个 `slots × width` 的扁平矩阵里，主循环只需
 * `counts[slot * width + blockId]++`。若改成「每群系一个计数数组」，每方块要做
 * 两层查找（先取该群系的数组、再取方块下标）——主世界 5.3 亿次写入下相差数倍。
 */
interface Tally {
  /** slot → 群系 id */
  ids: string[]
  /** 群系内部编号 → slot */
  slotOf: Map<number, number>
  /** 计数矩阵，行主序 `slots × width` */
  counts: Float64Array
  /** 方块编号宽度（矩阵列数） */
  width: number
  /** slot → 该群系的列数（surface） */
  columns: number[]
  /** slot → 该群系的非空气方块数（in-situ） */
  solid: number[]
  /** slot → 出现区块数 */
  chunks: number[]
  /** 区段起点（全局统一，同维度内各区块一致） */
  secYs: number[]
  /** 区段起点 → 行号 */
  secOrd: Map<number, number>
  /**
   * 三维计数矩阵，行主序 `slots × secRows × width`。
   * 逐方块多一次写入，换来「同群系内按 Y 分层」的密度 —— 这是消除
   * 山地/深海差异的关键：矿石只在局部层位，用全柱体积作分母会把柱子高度混进来。
   */
  secCounts: Float64Array
  /** 该群系该区段的方块总数（三维密度的分母），`slots × secRows` */
  secTotals: Float64Array
  /** 三维矩阵已分配的行数（= secYs.length） */
  secRows: number
}

const makeTally = (): Tally => ({
  ids: [], slotOf: new Map(), counts: new Float64Array(0), width: 0,
  columns: [], solid: [], chunks: [],
  secYs: [], secOrd: new Map(), secCounts: new Float64Array(0), secTotals: new Float64Array(0), secRows: 0,
})

/** 区块坐标 → 0/1，用于 diagnostics 的两半划分 */
const chunkHalf = (cx: number, cz: number): number => {
  let h = Math.imul(cx, 0x9e3779b1) ^ Math.imul(cz, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h & 1
}

const percentile = (sorted: number[], p: number): number => {
  if (!sorted.length) return 0
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)))
  return sorted[i]
}

interface BlockRow {
  id: string
  count: number
  avgPerChunk: number
  share: number
  biomeCount: number
  samples: number
  mean: number
  min: number
  max: number
  rangePct: number
  cvPct: number
  /** 参与三维判定的区段数 */
  sectionSamples: number
  /** 三维密度在单区段内的最差跨群系极差（%） */
  sectionRangePct: number
  /** 三维极差的中位数（%），uniform 的判定依据 */
  sectionRangeMedianPct: number
  /** 最差极差所在的区段起点；无三维样本时为 null */
  worstSection: number | null
  /** 某些可靠群系有、某些一个都没有（与密度大小无关的群系特异性） */
  biomeSpecific: boolean
  /** 达到 minExistenceCount 的可靠群系数 */
  presentIn: number
  /** 完全为 0 的可靠群系数 */
  absentIn: number
  minBiome: string | null
  maxBiome: string | null
  uniform: boolean | null
}

const analyzer: AnalyzerModule = {
  name: KEY,
  description: "按群系统计全部非空气方块的密度，并判断哪些方块可视为跨群系一致",
  // 主世界内容量最大（55 群系 × 数百种方块），按维度拆文件便于下游只读需要的维度
  splitByDimension: true,
  // 全量耗时约为 section-block-histogram（1.0）的 4.6 倍：主循环要按列查群系行首，
  // 且计数矩阵是 55 行 × 数百列，不如单行直方图缓存友好
  parallelCost: 4.6,
  units: { density: "per_chunk", share: "percent", tolerance: "percent" },
  create(params): Analyzer {
    const p = (params[KEY] ?? {}) as Record<string, unknown>
    const tolerancePct = Math.max(0, Number(p.tolerancePct ?? DEFAULT_TOLERANCE_PCT) || 0)
    const minChunks = Math.max(1, Math.trunc(Number(p.minChunks) || DEFAULT_MIN_CHUNKS))
    const minCount = Math.max(1, Math.trunc(Number(p.minCount) || DEFAULT_MIN_COUNT))
    const minBiomes = Math.max(2, Math.trunc(Number(p.minBiomes) || DEFAULT_MIN_BIOMES))
    const yMin = p.yMin as number | undefined
    const yMax = p.yMax as number | undefined
    const diagnostics = Boolean(p.diagnostics ?? false)
    const wantTop = Math.max(1, Math.trunc(Number(p.top) || DEFAULT_TOP))
    const basisParam = String(p.biomeBasis ?? "auto")
    /**
     * 体积分母是否排除流体。默认 `true`。
     *
     * 不排除时深海的柱子里一半以上是海水，矿石密度会被稀释到山峰的三分之一，
     * 制造出与挖矿体验无关的差异 —— 这正是「三维密度」需要流体排除的原因。
     */
    const excludeFluids = p.excludeFluids !== false
    /** 是否输出按 Y 分层的三维密度（默认开启） */
    const wantSections = p.sections !== false
    const minSectionCount = Math.max(1, Math.trunc(Number(p.minSectionCount) || DEFAULT_MIN_SECTION_COUNT))
    const minSectionSolid = Math.max(1, Math.trunc(Number(p.minSectionSolid) || DEFAULT_MIN_SECTION_SOLID))
    const minExistenceCount = Math.max(1, Math.trunc(Number(p.minExistenceCount) || DEFAULT_MIN_EXISTENCE_COUNT))

    /** 群系 id ↔ 内部编号（0 保留给「无群系数据」） */
    const biomePalette = new Map<string, number>()
    const biomeIds: string[] = [""]
    const idOfBiome = (id: string): number => {
      let i = biomePalette.get(id)
      if (i === undefined) {
        biomeIds.push(id)
        i = biomeIds.length - 1
        biomePalette.set(id, i)
      }
      return i
    }

    /** 方块 id ↔ 全局编号，矩阵的列号 */
    const blockPalette = new Map<string, number>()
    const blockIds: string[] = []
    const idOfBlock = (id: string): number => {
      let i = blockPalette.get(id)
      if (i === undefined) {
        i = blockIds.length
        blockIds.push(id)
        blockPalette.set(id, i)
      }
      return i
    }

    const tally = makeTally()
    /** diagnostics 的两半计数，与 tally.counts 同形 */
    let halfA: Float64Array | null = null
    let halfB: Float64Array | null = null
    /** diagnostics 的两半面积：[列数, 固体数] × 两半 */
    const columnHalf: [number, number] = [0, 0]
    const solidHalf: [number, number] = [0, 0]

    /**
     * 按需扩张矩阵。方块种类与新群系都在最初几个区块内定型，之后不再触发。
     * 旧数据按行搬到新的宽度，列顺序（方块编号）不变。
     */
    const resize = (needSlots: number, needWidth: number) => {
      // 矩阵当前行数只能从长度推：slotFor 会先往 ids 里 push，再调本函数
      const oldSlots = tally.width > 0 ? tally.counts.length / tally.width : 0
      const slots = Math.max(needSlots, oldSlots)
      const width = Math.max(needWidth, tally.width)
      const secRows = tally.secYs.length
      const oldSecRows = tally.secRows
      if (slots === oldSlots && width === tally.width && secRows === oldSecRows) return
      const oldWidth = tally.width
      // 二维：全柱计数
      const next = new Float64Array(slots * width)
      for (let s = 0; s < oldSlots; s++) {
        next.set(tally.counts.subarray(s * oldWidth, s * oldWidth + oldWidth), s * width)
      }
      tally.counts = next
      // 三维：群系 × 区段 × 方块。两个维度都可能变（新方块、新区段），逐块搬
      if (secRows > 0) {
        const nSec = new Float64Array(slots * secRows * width)
        const nTot = new Float64Array(slots * secRows)
        for (let s = 0; s < oldSlots; s++) {
          for (let o = 0; o < oldSecRows && o < secRows; o++) {
            const from = (s * oldSecRows + o) * oldWidth
            const to = (s * secRows + o) * width
            nSec.set(tally.secCounts.subarray(from, from + oldWidth), to)
            nTot[s * secRows + o] = tally.secTotals[s * oldSecRows + o] ?? 0
          }
        }
        tally.secCounts = nSec
        tally.secTotals = nTot
      }
      tally.width = width
      tally.secRows = secRows
      if (halfA && halfB) {
        const nA = new Float64Array(slots * width)
        const nB = new Float64Array(slots * width)
        for (let s = 0; s < oldSlots; s++) {
          nA.set(halfA.subarray(s * oldWidth, s * oldWidth + oldWidth), s * width)
          nB.set(halfB.subarray(s * oldWidth, s * oldWidth + oldWidth), s * width)
        }
        halfA = nA
        halfB = nB
      }
    }

    /** 取群系对应的 slot，没有就新建 */
    const slotFor = (b: number, blockWidth: number): number => {
      let slot = tally.slotOf.get(b)
      if (slot === undefined) {
        slot = tally.ids.length
        tally.ids.push(biomeIds[b])
        tally.slotOf.set(b, slot)
        tally.columns.push(0)
        tally.solid.push(0)
        tally.chunks.push(0)
        resize(tally.ids.length, blockWidth)
        if (diagnostics && !halfA) {
          halfA = new Float64Array(tally.ids.length * tally.width)
          halfB = new Float64Array(tally.ids.length * tally.width)
        }
      }
      return slot
    }

    let dimension = ""
    let basis: "surface" | "in-situ" = "surface"
    let chunks = 0
    let totalColumns = 0
    let scannedSolid = 0
    let blocksWithoutBiome = 0
    let countedBlocks = 0

    return {
      name: KEY,
      onRegion(session) {
        const dim = session.dimension.replace(/^minecraft:/, "")
        if (dim === dimension) return
        dimension = dim
        // 主世界 1.18+ 的群系是三维 multi-noise（洞穴群系与地表群系同列共存），
        // 下界群系按 4³ 单元三维分布 → 默认 in-situ。
        // 末地群系主要由 x/z 决定，默认 surface（保留 areaFraction 供到达成本用）。
        // 显式参数优先。
        basis = basisParam === "surface" || basisParam === "in-situ"
          ? basisParam
          : dim === "the_end" ? "surface" : "in-situ"
      },
      async onChunk(c: ChunkHandle) {
        const ext = await c.extent()
        if (!ext) return
        const h = ext.top - ext.bottom + 1
        if (h <= 0) return
        const g = await c.grid({ yMin: ext.bottom, yMax: ext.top })
        const total = h * COLUMNS_PER_CHUNK
        if (!g || g.grid.length !== total || g.biomes.grid.length !== total) return
        chunks++

        const bottom = ext.bottom
        const src = g.grid
        const inRange = yMin !== undefined || yMax !== undefined
        const half = diagnostics ? chunkHalf(c.x, c.z) : 0

        // 本区块色板 → 方块编号；`pal` 的 0 位不使用（grid 的 0 表示空气）
        const pal = new Uint32Array(g.palette.length + 1)
        for (let i = 0; i < g.palette.length; i++) pal[i + 1] = idOfBlock(g.palette[i].id)
        resize(tally.ids.length, blockIds.length)

        // 体积分母要跳过流体时，先把流体在色板里的位标出来
        // （in-situ 的二维分母与三维分母都用它）
        let fluidPal: Uint8Array | null = null
        if (excludeFluids && (basis === "in-situ" || wantSections)) {
          fluidPal = new Uint8Array(g.palette.length + 1)
          for (let i = 0; i < g.palette.length; i++) {
            if (FLUID.has(g.palette[i].id)) fluidPal[i + 1] = 1
          }
        }

        const seen = new Set<number>()

        /* ---------------- 群系归属 ---------------- */

        /** 列 → slot（surface） */
        let colSlot: Uint16Array | null = null
        /** 每格 → slot（in-situ） */
        let voxSlot: Uint16Array | null = null

        if (basis === "surface") {
          colSlot = new Uint16Array(COLUMNS_PER_CHUNK)
          const colBiome = new Uint16Array(COLUMNS_PER_CHUNK)
          for (let col = 0; col < COLUMNS_PER_CHUNK; col++) {
            // 从高往低找第一个非空气方块（水算方块）
            let topOff = -1
            for (let yi = h - 1; yi >= 0; yi--) {
              if (src[yi * COLUMNS_PER_CHUNK + col] !== 0) { topOff = yi; break }
            }
            if (topOff < 0) continue
            const bIdx = g.biomes.grid[topOff * COLUMNS_PER_CHUNK + col]
            if (!bIdx) continue
            const bId = g.biomes.palette[bIdx - 1]
            if (!bId) continue
            colBiome[col] = idOfBiome(bId)
          }
          for (let col = 0; col < COLUMNS_PER_CHUNK; col++) {
            const b = colBiome[col]
            if (!b) continue
            const slot = slotFor(b, blockIds.length)
            colSlot[col] = slot + 1
            seen.add(slot)
            tally.columns[slot]++
            totalColumns++
            if (diagnostics) columnHalf[half]++
          }
        } else {
          voxSlot = new Uint16Array(total)
          const bPal = g.biomes.palette
          // 区块内群系编号 → slot，避免逐格查 Map
          const slotOfBiome = new Uint16Array(bPal.length + 1)
          for (let i = 0; i < total; i++) {
            const bIdx = g.biomes.grid[i]
            const v = src[i]
            // 分母只算「可挖固体」：流体占的体积挖不到东西，算进去会按水深稀释密度
            const solid = v !== 0 && !(fluidPal && fluidPal[v])
            let slot = slotOfBiome[bIdx]
            if (!slot) {
              const b = bIdx ? idOfBiome(bPal[bIdx - 1] ?? "") : 0
              if (!b) {
                if (solid) blocksWithoutBiome++
                continue
              }
              slot = slotFor(b, blockIds.length) + 1
              slotOfBiome[bIdx] = slot
              seen.add(slot - 1)
            }
            voxSlot[i] = slot
            if (solid) {
              tally.solid[slot - 1]++
              scannedSolid++
              if (diagnostics) solidHalf[half]++
            }
          }
        }

        // 新区块可能带来新方块编号或新群系，矩阵要重新对齐后主循环才安全
        resize(tally.ids.length, blockIds.length)

        /* ---------------- 区段行号 ---------------- */

        let secOrdOfLayer: Int32Array | null = null
        if (wantSections) {
          secOrdOfLayer = new Int32Array(h)
          let grew = false
          for (let yi = 0; yi < h; yi++) {
            const sy = Math.floor((bottom + yi) / 16) * 16
            let ord = tally.secOrd.get(sy)
            if (ord === undefined) {
              ord = tally.secYs.length
              tally.secYs.push(sy)
              tally.secOrd.set(sy, ord)
              grew = true
            }
            secOrdOfLayer[yi] = ord
          }
          // 出现新区段 → 三维矩阵要扩行，扩完再取引用
          if (grew) resize(tally.ids.length, blockIds.length)
        }

        const width = tally.width
        const counts = tally.counts
        const secRows = tally.secRows
        const secCounts = tally.secCounts
        const secTotals = tally.secTotals
        for (const slot of seen) tally.chunks[slot]++

        /* ---------------- 计数 ---------------- */

        let counted = 0
        if (colSlot) {
          // 预计算每列的行首地址：内层只剩一次加法索引
          const colBase = new Int32Array(COLUMNS_PER_CHUNK)
          for (let col = 0; col < COLUMNS_PER_CHUNK; col++) {
            const slot = colSlot[col]
            if (slot) colBase[col] = (slot - 1) * width
          }
          for (let i = 0; i < total; i++) {
            const v = src[i]
            if (v === 0) continue
            if (inRange) {
              const y = bottom + (i >> 8)
              if (yMin !== undefined && y < yMin) continue
              if (yMax !== undefined && y > yMax) continue
            }
            const slot = colSlot[i & 255]
            if (!slot) continue
            const b = pal[v]
            counts[colBase[i & 255] + b]++
            if (secOrdOfLayer) {
              const row = (slot - 1) * secRows + secOrdOfLayer[i >> 8]
              secCounts[row * width + b]++
              // 三维密度的分母：只数可挖固体，水与岩浆占的体积挖不到东西
              if (!fluidPal || !fluidPal[v]) secTotals[row]++
            }
            counted++
          }
          if (diagnostics) {
            const target = half === 0 ? halfA! : halfB!
            for (let i = 0; i < total; i++) {
              const v = src[i]
              if (v === 0) continue
              const base = colBase[i & 255]
              if (!colSlot[i & 255]) continue
              target[base + pal[v]]++
            }
          }
        } else {
          const vs = voxSlot!
          for (let i = 0; i < total; i++) {
            const v = src[i]
            if (v === 0) continue
            if (inRange) {
              const y = bottom + (i >> 8)
              if (yMin !== undefined && y < yMin) continue
              if (yMax !== undefined && y > yMax) continue
            }
            const slot = vs[i]
            if (!slot) continue
            const s = slot - 1
            const b = pal[v]
            counts[s * width + b]++
            if (secOrdOfLayer) {
              const row = s * secRows + secOrdOfLayer[i >> 8]
              secCounts[row * width + b]++
              if (!fluidPal || !fluidPal[v]) secTotals[row]++
            }
            counted++
          }
          if (diagnostics) {
            const target = half === 0 ? halfA! : halfB!
            for (let i = 0; i < total; i++) {
              const v = src[i]
              if (v === 0) continue
              const slot = vs[i]
              if (!slot) continue
              target[(slot - 1) * width + pal[v]]++
            }
          }
        }
        countedBlocks += counted
      },
      finalize() {
        // in-situ 口径：每区块平均非空气方块数，把「该群系占多少固体」折成等效区块
        const solidPerChunk = chunks > 0 ? scannedSolid / chunks : 0
        /** 全局密度的分母 */
        const totalEquivalent = basis === "surface"
          ? totalColumns / COLUMNS_PER_CHUNK
          : chunks

        const eqOf = (slot: number): number => basis === "surface"
          ? tally.columns[slot] / COLUMNS_PER_CHUNK
          : solidPerChunk > 0 ? tally.solid[slot] / solidPerChunk : 0

        const order = tally.ids
          .map((_, slot) => slot)
          .sort((a, b) => (tally.columns[b] + tally.solid[b]) - (tally.columns[a] + tally.solid[a]))

        /**
         * 方块编号的输出顺序：按 id 字典序。
         *
         * 内部编号是扫描时自然产生的，换一个统计范围就会变；产物里的映射按名字重排后，
         * 同一范围重跑才能逐字节一致，下游也不必关心读取顺序。
         */
        const emitOrder = blockIds
          .map((_, i) => i)
          .sort((a, b) => (blockIds[a] < blockIds[b] ? -1 : blockIds[a] > blockIds[b] ? 1 : 0))

        /* ---------------- 每群系明细 ---------------- */

        const biomes = order.map(slot => {
          const eq = eqOf(slot)
          const base = slot * tally.width
          let biomeTotal = 0
          for (let i = 0; i < tally.width; i++) biomeTotal += tally.counts[base + i]
          // 只写原始计数：avgPerChunk / share 都能从 count、chunkEquivalent、blocksTotal 算出来，
          // 同一个数写两遍只会让产物大几倍、还会在改动口径时不同步
          const blocks: Record<string, number> = {}
          for (const i of emitOrder) {
            const n = tally.counts[base + i]
            if (n) blocks[blockIds[i]] = n
          }

          // 三维：群系 × 区段。density = count / 该段可挖固体数，即「每立方实心方块里含多少」
          let sections: {
            y: number
            yRange: [number, number]
            blocks: number
            items: Record<string, number>
          }[] | undefined
          if (wantSections && tally.secRows > 0) {
            sections = []
            for (let ord = 0; ord < tally.secRows; ord++) {
              const row = slot * tally.secRows + ord
              const denom = tally.secTotals[row]
              const rowBase = row * tally.width
              let any = 0
              for (let i = 0; i < tally.width; i++) if (tally.secCounts[rowBase + i]) { any = 1; break }
              if (!any) continue
              const items: Record<string, number> = {}
              for (const i of emitOrder) {
                const n = tally.secCounts[rowBase + i]
                if (n) items[blockIds[i]] = n
              }
              const sy = tally.secYs[ord]
              sections.push({ y: sy, yRange: [sy, sy + 15], blocks: denom, items })
            }
          }

          return {
            id: tally.ids[slot],
            chunkEquivalent: eq,
            chunks: tally.chunks[slot],
            reliable: eq >= minChunks,
            /** 本群系方块总数（share 的分母） */
            blocksTotal: biomeTotal,
            ...(basis === "surface"
              ? { columns: tally.columns[slot], areaFraction: totalColumns > 0 ? tally.columns[slot] / totalColumns : 0 }
              : { solidBlocks: tally.solid[slot], volumeFraction: scannedSolid > 0 ? tally.solid[slot] / scannedSolid : 0 }),
            blocks,
            ...(sections ? { sections } : {}),
          }
        })

        /* ---------------- 跨群系一致判定 ---------------- */

        const rows: BlockRow[] = []
        let uniformCount = 0
        let totalCount = 0
        for (let i = 0; i < tally.width; i++) {
          let count = 0
          for (const slot of order) count += tally.counts[slot * tally.width + i]
          if (!count) continue
          totalCount += count

          let biomeCount = 0
          let sum = 0
          let min = Infinity
          let max = -Infinity
          let minBiome: string | null = null
          let maxBiome: string | null = null
          const dens: number[] = []
          for (const slot of order) {
            const n = tally.counts[slot * tally.width + i]
            if (n) biomeCount++
            const eq = eqOf(slot)
            // 面积不足的群系密度不可信，不参与比较
            if (eq < minChunks || eq <= 0) continue
            // 该方块在群系里很少见时，单群系的小样本会把极差抬成噪声。
            // 但 0 不是小样本，是「这个群系确实没有」，必须计入：
            // 否则沙漠有沙子、海洋没有时，沙子会被误判成一致。
            if (n > 0 && n < minCount) continue
            const d = n / eq
            dens.push(d)
            sum += d
            if (d < min) { min = d; minBiome = tally.ids[slot] }
            if (d > max) { max = d; maxBiome = tally.ids[slot] }
          }

          const samples = dens.length
          const mean = samples ? sum / samples : 0
          const rangePct = samples && mean > 0 ? (max - min) / mean * 100 : 0
          let cvPct = 0
          if (samples && mean > 0) {
            let sq = 0
            for (const d of dens) sq += (d - mean) * (d - mean)
            cvPct = Math.sqrt(sq / samples) / mean * 100
          }

          /* ---- 三维一致判定：逐区段比较各群系，取最差的段 ---- */
          // 矿石只在局部层位生成，用全柱体积作分母会把「柱子多高」混进密度。
          // 同一区段内各群系的固体量相近，剩下的差异才是真群系差异（溶洞铜、恶地金、山地绿宝石）。
          let sectionRangePct = 0
          let worstSection: number | null = null
          const sectionPcts: number[] = []
          if (wantSections && tally.secRows > 0) {
            for (let ord = 0; ord < tally.secRows; ord++) {
              const ds: number[] = []
              for (const slot of order) {
                const row = slot * tally.secRows + ord
                const denom = tally.secTotals[row]
                if (denom < minSectionSolid) continue
                const n = tally.secCounts[row * tally.width + i]
                if (n > 0 && n < minSectionCount) continue
                ds.push(n / denom)
              }
              if (ds.length < minBiomes) continue
              let s = 0
              let lo = Infinity
              let hi = -Infinity
              for (const d of ds) { s += d; if (d < lo) lo = d; if (d > hi) hi = d }
              const sm = s / ds.length
              if (sm <= 0) continue
              const rp = (hi - lo) / sm * 100
              sectionPcts.push(rp)
              if (rp > sectionRangePct) { sectionRangePct = rp; worstSection = tally.secYs[ord] }
            }
          }
          // 用中位数而不是最差段：层位交界处（如深板岩与石头在 y=0 附近）的过渡高度
          // 因群系地形而异，那是单个段的局部效应，不该否定「这个方块在其余各段都均匀」。
          const sectionRangeMedianPct = sectionPcts.length ? percentile([...sectionPcts].sort((a, b) => a - b), 0.5) : 0

          /* ---- 存在性判定：某些可靠群系有、某些一个都没有 ---- */
          // 密度判据对稀有小矿失效：绿宝石只在山地生成，分段后每格不足 500 个，
          // 被样本门槛滤光；而山地以外全是 0，那才是它最本质的特征。
          // 「有 / 没有」比「多少」更根本，不该被样本量挡住。
          let presentIn = 0
          let absentIn = 0
          for (const slot of order) {
            const eq = eqOf(slot)
            if (eq < minChunks || eq <= 0) continue
            const n = tally.counts[slot * tally.width + i]
            if (n >= minExistenceCount) presentIn++
            else if (n === 0) absentIn++
          }
          const biomeSpecific = presentIn > 0 && absentIn > 0

          // 全零不是「一致」，是没有样本（扫描范围没遇到，或该方块只由结构生成）
          const uniform: boolean | null = biomeSpecific
            ? false
            : sectionPcts.length > 0
              ? sectionRangeMedianPct <= tolerancePct
              : samples >= minBiomes && max > 0 ? rangePct <= tolerancePct : null
          if (uniform === true) uniformCount++

          rows.push({
            id: blockIds[i],
            count,
            avgPerChunk: totalEquivalent > 0 ? count / totalEquivalent : 0,
            share: 0,
            biomeCount,
            samples,
            mean,
            min: samples ? min : 0,
            max: samples ? max : 0,
            rangePct,
            cvPct,
            sectionSamples: sectionPcts.length,
            sectionRangePct,
            sectionRangeMedianPct,
            worstSection,
            biomeSpecific,
            presentIn,
            absentIn,
            minBiome,
            maxBiome,
            uniform,
          })
        }
        for (const r of rows) r.share = totalCount > 0 ? r.count / totalCount * 100 : 0
        // 主序按数量降序（便于人看），同量时按 id 字典序 —— 只靠 count 排序在量大时会因
        // 读取顺序不同而得到不同顺序，破坏逐字节可重复性
        rows.sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

        /* ---------------- diagnostics：劈半噪声 ---------------- */

        let noise: Record<string, unknown> | undefined
        if (diagnostics && halfA && halfB) {
          const limits = [...new Set([minCount, 500, 1000, 2000, 5000])].sort((a, b) => a - b)
          const buckets = new Map<number, number[]>()
          const colsA = basis === "surface" ? columnHalf[0] : solidHalf[0]
          const colsB = basis === "surface" ? columnHalf[1] : solidHalf[1]
          if (colsA > 0 && colsB > 0) {
            for (let i = 0; i < tally.width; i++) {
              let a = 0
              let b = 0
              for (const slot of order) {
                a += halfA[slot * tally.width + i]
                b += halfB[slot * tally.width + i]
              }
              const n = a + b
              if (n < limits[0]) continue
              const dA = a / colsA
              const dB = b / colsB
              const mean = (dA + dB) / 2
              if (mean <= 0) continue
              const diff = Math.abs(dA - dB) / mean * 100
              for (const lim of limits) {
                if (n < lim) break
                let list = buckets.get(lim)
                if (!list) { list = []; buckets.set(lim, list) }
                list.push(diff)
              }
            }
          }
          const pct = (list: number[], q: number) => Number(percentile(list, q).toFixed(2))
          const byMinCount: Record<string, unknown> = {}
          for (const [lim, list] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
            list.sort((a, b) => a - b)
            byMinCount[String(lim)] = {
              pairs: list.length,
              percentile: { p50: pct(list, 0.5), p75: pct(list, 0.75), p90: pct(list, 0.9), p95: pct(list, 0.95), p99: pct(list, 0.99) },
            }
          }
          noise = {
            /** 当前 minCount 档（判一致的样本门槛）下的噪声 */
            atMinCount: byMinCount[String(minCount)],
            byMinCount,
            note: "同一群系按区块坐标哈希劈成两半后的密度相对差；同密度方块的噪声上限。按两半合计样本量分档",
          }
        }

        const rangePcts = rows
          .filter(r => r.samples >= minBiomes && r.max > 0)
          .map(r => r.rangePct)
          .sort((a, b) => a - b)
        const crossBiome = {
          /** 二维（全柱）极差的分布，仅供参考 */
          samples: rangePcts.length,
          percentile: {
            p10: Number(percentile(rangePcts, 0.1).toFixed(2)),
            p25: Number(percentile(rangePcts, 0.25).toFixed(2)),
            p50: Number(percentile(rangePcts, 0.5).toFixed(2)),
            p75: Number(percentile(rangePcts, 0.75).toFixed(2)),
            p90: Number(percentile(rangePcts, 0.9).toFixed(2)),
          },
          uniformBlocks: uniformCount,
          variableBlocks: rows.filter(r => r.uniform === false).length,
          undeterminedBlocks: rows.filter(r => r.uniform === null).length,
        }

        const sectionPcts = rows
          .filter(r => r.sectionSamples > 0)
          .map(r => r.sectionRangeMedianPct)
          .sort((a, b) => a - b)
        const sectionStats = {
          judgedBlocks: sectionPcts.length,
          percentile: {
            p10: Number(percentile(sectionPcts, 0.1).toFixed(2)),
            p50: Number(percentile(sectionPcts, 0.5).toFixed(2)),
            p90: Number(percentile(sectionPcts, 0.9).toFixed(2)),
          },
          note: "各方块「分段跨群系极差的中位数」的分布；uniform 就是拿 p50 逐个与 tolerancePct 比",
        }

        return {
          biomeBasis: basis,
          excludeFluids,
          sections: wantSections,
          tolerancePct,
          minChunks,
          minCount,
          minBiomes,
          minSectionCount,
          minSectionSolid,
          minExistenceCount,
          top: wantTop,
          chunks,
          totalEquivalent,
          totalColumns: basis === "surface" ? totalColumns : undefined,
          scannedSolid: basis === "in-situ" ? scannedSolid : undefined,
          blocksWithoutBiome: basis === "in-situ" ? blocksWithoutBiome : undefined,
          countedBlocks,
          /**
           * 本维度出现过的全部方块 id，字典序排列。
           *
           * 排序是关键：`blockIds` 内部的编号靠扫描顺序自然生成，换个统计范围就变；
           * 落盘时按名字重排，同一范围重跑才能逐字节一致，下游也不必依赖读取顺序。
           */
          blockIds: [...blockIds].sort(),
          blockKinds: blockIds.length,
          uniformBlocks: uniformCount,
          variableBlocks: crossBiome.variableBlocks,
          undeterminedBlocks: crossBiome.undeterminedBlocks,
          /** 每方块一行：全局密度 + 跨可靠群系的波动与一致判定 */
          blocks: rows,
          /** 每群系一行：该群系的方块密度明细 */
          biomes,
          /** 跨群系波动的分布（二维全柱口径） */
          crossBiome,
          /** 三维（逐区段）最差极差的分布 */
          sectionStats,
          ...(noise ? { noise } : {}),
          note: wantSections
            ? "计数口径：biomes[].blocks 与 biomes[].sections[].items 都是 **方块 id → 数量** 的原值映射（只列非零项，未列出即 0），不再重复写密度。下游推导：该群系平均密度 = count / biomes[].chunkEquivalent；占该群系方块比例 = count / biomes[].blocksTotal；三维（主口径）密度 = items[id] / sections[].blocks，即该方块在该 16 格区段的可挖固体方块中的占比（每立方实心方块含多少）；该方块的每区块贡献 = items[id] / biomes[].chunkEquivalent。群系归属：surface 取该列地表（最高非空气方块）处的群系，in-situ 取方块自身的群系单元。chunkEquivalent：surface = 地表列数/256，in-situ = 该群系可挖固体数 / 每区块平均可挖固体数（excludeFluids 时水与岩浆不计入分母）。分层的意义：矿石只生成在局部层位，用全柱体积作分母会混入地形高度差异（山峰地表高、深海柱子里多半是水），产生与挖矿体验无关的偏差。blocks[].uniform 基于三维：逐区段比较各群系密度，按各段极差的中位数与 tolerancePct 比；要求该区段可挖固体 >= minSectionSolid、该方块 count >= minSectionCount，且至少 minBiomes 个群系可比较，否则该段不参与判定。若某方块在部分可靠群系存在、部分为 0，直接判 false 并标 biomeSpecific（存在性优先于密度）。所有参与区段全零时退回二维判定；二维也不足则为 null。顶层 blockIds 是本维度出现的全部方块 id（字典序），用于枚举与校验。"
            : "计数口径：biomes[].blocks 是 **方块 id → 数量** 的原值映射（只列非零项）。下游推导：平均密度 = count / biomes[].chunkEquivalent；占比 = count / biomes[].blocksTotal。群系归属：surface 取该列地表群系，in-situ 取方块自身群系单元。chunkEquivalent：surface = 地表列数/256，in-situ = 该群系可挖固体数 / 每区块平均可挖固体数。未启用 sections 时 uniform 退回二维：在至少 minBiomes 个可靠群系之间比 (max-min)/mean；方块数为 0 的可靠群系计入比较（那是真实的 0）；样本不足为 null。顶层 blockIds 是本维度出现的全部方块 id（字典序）。",
        }
      },
    }
  },
  format(result) {
    const r = result as {
      biomeBasis: string
      excludeFluids: boolean
      sections: boolean
      tolerancePct: number
      chunks: number
      totalEquivalent: number
      uniformBlocks: number
      variableBlocks: number
      undeterminedBlocks: number
      top?: number
      blocks: { id: string, avgPerChunk: number, samples: number, rangePct: number, uniform: boolean | null }[]
      biomes: { id: string, chunkEquivalent: number, chunks: number, reliable: boolean, blocks: Record<string, number> }[]
      noise?: { atMinCount?: { pairs: number, percentile: { p95: number, p99: number } } }
    }
    if (!r.biomes?.length) return ["没有可统计的区块"]
    const top = r.top ?? DEFAULT_TOP
    const basisLabel = r.biomeBasis === "surface" ? "地表群系" : "原地群系单元"
    return [
      `区块 ${r.chunks}，群系 ${r.biomes.length} 个（${basisLabel}），方块 ${r.blocks.length} 种`,
      `三维密度${r.sections ? "已启用" : "已关闭"}${r.excludeFluids ? "，分母排除流体" : ""}`,
      `一致容差 ${r.tolerancePct}%：一致 ${r.uniformBlocks} 种，不一致 ${r.variableBlocks} 种，样本不足 ${r.undeterminedBlocks} 种`,
      ...(r.noise?.atMinCount
        ? [`劈半噪声（样本 >= minCount）p95 ${r.noise.atMinCount.percentile.p95}% / p99 ${r.noise.atMinCount.percentile.p99}%（${r.noise.atMinCount.pairs} 个群系-方块对）`]
        : []),
      "按面积排前的群系：",
      ...r.biomes.slice(0, top).map(b => {
        // 取数量最多的那种方块作为该群系的代表
        let bestId = ""
        let bestCount = 0
        for (const [id, n] of Object.entries(b.blocks)) if (n > bestCount) { bestCount = n; bestId = id }
        const detail = bestId && b.chunkEquivalent > 0
          ? `${bestId.replace("minecraft:", "")} ${(bestCount / b.chunkEquivalent).toFixed(2)}/区块`
          : "(无方块)"
        return `  ${b.id.padEnd(34)} ${b.chunkEquivalent.toFixed(1).padStart(9)} 等效区块  ${String(b.chunks).padStart(6)} 区块${b.reliable ? "" : "  [面积不足]"}  ${detail}`
      }),
    ]
  },
}

export default analyzer
