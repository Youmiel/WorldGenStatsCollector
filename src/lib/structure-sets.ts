import { readdir, readFile } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { listPacks } from "./datapacks.js"
import { listZipEntries, readJarJsonEntry, readZipEntry } from "./jar.js"
import { log } from "./util.js"

/** 结构集合（data/<ns>/worldgen/structure_set/*.json） */
export interface StructureSet {
  /** 集合 id，如 minecraft:villages */
  id: string
  /** 集合里的结构 id（同一集合的变体共用一个 placement） */
  structures: string[]
  /** placement.spacing，单位区块 */
  spacing: number | null
  /** placement.separation，单位区块 */
  separation: number | null
  salt: number | null
}

/** 同一结构被多个集合声明时的一条冲突记录 */
export interface StructureConflict {
  structure: string
  /** 涉及的集合；首个是生效的那个（先读到的） */
  sets: string[]
}

export interface StructureSetIndex {
  sets: StructureSet[]
  /** 结构 id → 所属集合 */
  byStructure: Map<string, StructureSet>
  /**
   * 各层实际读到了多少集合（`jar 24` / `datagen 12` / `<包名> 2`），按应用顺序。
   * 空数组 = 一层都没读到（调用方退回按结构 id 归组）。
   */
  origin: string[]
  /**
   * 同一结构被多个集合声明。按先读到的归组，冲突不丢但会列出——
   * 数据包写错（同一结构塞进两个集合）时，否则只会表现为「归组与间距悄悄错一半」。
   */
  conflicts: StructureConflict[]
  /**
   * 读不到数据包格式（jar 的 `version.json` 缺 `pack_version`，或没有 jar）。
   * 此时数据包的 overlay **全部不生效**，`configured.spacing` 退回基础包的值，
   * 产物看起来完全正常——所以必须单独标记。
   */
  formatUnknown: boolean
}

/** 服务端目录下缓存 datagen 报告的子目录 */
export const DATAGEN_DIRNAME = ".wgs-datagen"

const EMPTY: StructureSetIndex = {
  sets: [],
  byStructure: new Map(),
  origin: [],
  conflicts: [],
  formatUnknown: false,
}

/** 可序列化的诊断视图（产物用，不含 Map） */
export function describeStructureSets(index: StructureSetIndex): {
  origin: string[]
  setCount: number
  coveredStructures: number
  conflicts: StructureConflict[]
  formatUnknown: boolean
  sets: StructureSet[]
} {
  return {
    origin: index.origin,
    setCount: index.sets.length,
    coveredStructures: index.byStructure.size,
    conflicts: index.conflicts,
    formatUnknown: index.formatUnknown,
    sets: [...index.sets].sort((a, b) => a.id.localeCompare(b.id)),
  }
}
const cache = new Map<string, Promise<StructureSetIndex>>()

/** jar / 数据包内的结构集合路径 */
const SET_PATH = /^data\/([^/]+)\/worldgen\/structure_set\/(.+)\.json$/
/** datagen 报告内的结构集合路径（报告根下少了 `data/` 这一层） */
const REPORT_SET_PATH = /^([^/]+)\/worldgen\/structure_set\/(.+)\.json$/

/** 数据包格式：`[主版本, 次版本]` */
type Format = [number, number]

const cmpFormat = (a: Format, b: Format) => a[0] - b[0] || a[1] - b[1]

/**
 * 格式字段归一化。`min_format` 的单整数按「主版本 + 次版本 0」算；
 * `max_format` 的单整数表示「该主版本的任意次版本」，所以上限取无穷。
 */
function asFormat(v: unknown, side: "min" | "max"): Format | null {
  if (typeof v === "number") return [v, side === "max" ? Number.POSITIVE_INFINITY : 0]
  if (Array.isArray(v) && typeof v[0] === "number") {
    return [v[0], typeof v[1] === "number" ? v[1] : (side === "max" ? Number.POSITIVE_INFINITY : 0)]
  }
  return null
}

const nums = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null)

function parseSet(id: string, json: unknown): StructureSet {
  const doc = json as {
    structures?: { structure?: unknown, weight?: unknown }[]
    placement?: { spacing?: unknown, separation?: unknown, salt?: unknown }
  }
  return {
    id,
    structures: (doc.structures ?? []).map(s => String(s.structure)).filter(Boolean),
    spacing: nums(doc.placement?.spacing),
    separation: nums(doc.placement?.separation),
    salt: nums(doc.placement?.salt),
  }
}

async function walkJson(root: string): Promise<string[]> {
  const out: string[] = []
  const visit = async (dir: string) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const abs = join(dir, e.name)
      if (e.isDirectory()) await visit(abs)
      else if (e.name.endsWith(".json")) out.push(abs)
    }
  }
  await visit(root)
  return out.sort()
}

/** 原版 jar 自带的数据包格式（`version.json` 的 `pack_version.data_major`） */
async function dataFormat(jarPath: string): Promise<Format | null> {
  const version = await readJarJsonEntry("version.json", jarPath) as { pack_version?: unknown } | null
  const pv = version?.pack_version
  if (typeof pv === "number") return [pv, 0]
  if (pv && typeof pv === "object") {
    const o = pv as Record<string, unknown>
    if (typeof o.data_major === "number") {
      return [o.data_major, typeof o.data_minor === "number" ? o.data_minor : 0]
    }
    if (typeof o.data === "number") return [o.data, 0]
  }
  return null
}

/**
 * 当前数据包格式下生效的 overlay 目录，按**应用顺序**返回（靠后的覆盖靠前的）。
 *
 * 依据 pack.mcmeta 规范：overlays 是叠加在基础包之上的子包，`entries` 里靠前的先应用。
 * 所以调用方必须先读基础包、再按这个顺序依次读 overlay。
 */
function overlayDirs(meta: unknown, format: Format | null): string[] {
  const entries = (meta as { overlays?: { entries?: unknown[] } } | null)?.overlays?.entries
  if (!format || !Array.isArray(entries)) return []
  const out: string[] = []
  for (const raw of entries) {
    const e = raw as Record<string, unknown>
    if (typeof e.directory !== "string") continue
    let low = asFormat(e.min_format, "min")
    let high = asFormat(e.max_format, "max")
    const formats = e.formats
    // 支持旧版的 formats：数字 / [低, 高] / { min_inclusive, max_inclusive }
    if (!low && !high && formats !== undefined) {
      if (typeof formats === "number") {
        low = [formats, 0]
        high = [formats, Number.POSITIVE_INFINITY]
      } else if (Array.isArray(formats)) {
        low = asFormat(formats[0], "min")
        high = asFormat(formats[1], "max")
      } else if (formats && typeof formats === "object") {
        const f = formats as Record<string, unknown>
        low = asFormat(f.min_inclusive, "min")
        high = asFormat(f.max_inclusive, "max")
      }
    }
    if (!low || !high) continue
    if (cmpFormat(format, low) < 0 || cmpFormat(format, high) > 0) continue
    out.push(e.directory)
  }
  return out
}

/**
 * 读一个数据包（zip 或目录）里的结构集合。
 *
 * 覆盖顺序与游戏一致：基础包 → overlay（按 entries 声明顺序），后者覆盖前者；
 * 同一集合 id 在包里被多次定义时，最后读到的生效。
 */
async function datapackSets(path: string, format: Format | null): Promise<Map<string, StructureSet>> {
  /** 包内相对路径 → 惰性 JSON 读取；同名文件被 overlay 覆盖时直接替换 */
  const files = new Map<string, () => Promise<unknown>>()

  if (/\.zip$/i.test(path)) {
    const bytes = new Uint8Array(await readFile(path))
    const entries = listZipEntries(bytes)
    const dec = new TextDecoder()
    const read = (name: string) => {
      const e = entries.find(x => x.name === name)
      if (!e) throw new Error(`zip 里没有 ${name}`)
      return JSON.parse(dec.decode(readZipEntry(bytes, e))) as unknown
    }
    const meta = entries.some(e => e.name === "pack.mcmeta") ? read("pack.mcmeta") : null
    for (const prefix of ["", ...overlayDirs(meta, format).map(d => `${d}/`)]) {
      for (const e of entries) {
        if (!e.name.startsWith(prefix) || !e.name.endsWith(".json")) continue
        const rel = e.name.slice(prefix.length)
        if (!SET_PATH.test(rel)) continue
        files.set(rel, async () => read(e.name))
      }
    }
  } else {
    let meta: unknown = null
    try {
      meta = JSON.parse(await readFile(join(path, "pack.mcmeta"), "utf8"))
    } catch { /* 没有 pack.mcmeta：只读基础包 */ }
    for (const dir of ["", ...overlayDirs(meta, format)]) {
      const root = dir ? join(path, dir) : path
      for (const file of await walkJson(join(root, "data"))) {
        const rel = relative(root, file).split("\\").join("/")
        if (!SET_PATH.test(rel)) continue
        files.set(rel, () => readFile(file, "utf8").then(t => JSON.parse(t) as unknown))
      }
    }
  }

  const out = new Map<string, StructureSet>()
  for (const [rel, load] of files) {
    const m = rel.match(SET_PATH)!
    const id = `${m[1]}:${m[2]}`
    try {
      out.set(id, parseSet(id, await load()))
    } catch (e) {
      log.warn(`数据包 ${path} 里的 ${rel} 解析失败：${(e as Error).message}`)
    }
  }
  return out
}

/** 原版 jar 自带的结构集合：直接挑出 `structure_set` 条目解析，不碰其它 JSON */
async function jarSets(jarPath: string): Promise<Map<string, StructureSet>> {
  const bytes = new Uint8Array(await readFile(jarPath))
  const entries = listZipEntries(bytes)
  const dec = new TextDecoder()
  const out = new Map<string, StructureSet>()
  for (const e of entries) {
    const m = e.name.match(SET_PATH)
    if (!m) continue
    const id = `${m[1]}:${m[2]}`
    out.set(id, parseSet(id, JSON.parse(dec.decode(readZipEntry(bytes, e)))))
  }
  return out
}

/**
 * 读结构集合表，用来把区块里的结构 id（village_plains、ocean_ruin_cold…）
 * 归并到集合（villages、ocean_ruins…）。三层叠加，后者覆盖前者：
 *
 * 1. 原版 jar 自带的数据包（26.x 起结构集合是数据驱动的）；
 * 2. jar 没有时，用 `analyze` 预先导出的 datagen 报告（1.18.2 等定义在代码里的版本）；
 * 3. 存档 `datapacks/` 里的数据包（含对当前格式生效的 overlay），按包名顺序应用。
 *
 * 每一层失败都只 warn、保留已读到的部分：结构集合只影响「按集合归组」和
 * `configured` 间距，读不到时调用方退化成按结构 id 归组，不该让整轮统计失败。
 */
export function loadStructureSets(jarPath: string | null | undefined, worldDir?: string | null): Promise<StructureSetIndex> {
  if (!jarPath && !worldDir) return Promise.resolve(EMPTY)
  const key = `${jarPath ?? ""}|${worldDir ?? ""}`
  const hit = cache.get(key)
  if (hit) return hit
  const task = (async () => {
    const byId = new Map<string, StructureSet>()
    const origin: string[] = []

    // 第 1 层：原版 jar
    if (jarPath) {
      try {
        const sets = await jarSets(jarPath)
        for (const [id, set] of sets) byId.set(id, set)
        if (sets.size) origin.push(`jar ${sets.size}`)
      } catch (e) {
        log.warn(`读取 jar 结构集合失败（${jarPath}）：${(e as Error).message}`)
      }
    }

    // 第 2 层：datagen 报告（仅老版本需要）
    if (!byId.size && worldDir) {
      const reports = join(dirname(worldDir), DATAGEN_DIRNAME, "reports", "worldgen")
      try {
        let added = 0
        for (const file of await walkJson(reports)) {
          const m = relative(reports, file).split("\\").join("/").match(REPORT_SET_PATH)
          if (!m) continue
          const id = `${m[1]}:${m[2]}`
          byId.set(id, parseSet(id, JSON.parse(await readFile(file, "utf8"))))
          added++
        }
        if (added) origin.push(`datagen ${added}`)
      } catch (e) {
        log.warn(`读取 datagen 报告失败（${reports}）：${(e as Error).message}`)
      }
    }

    // 第 3 层：存档数据包（只算启用的；`.disabled` 的包游戏不加载）
    let formatUnknown = false
    if (worldDir) {
      const packs = (await listPacks(join(worldDir, "datapacks"))).filter(p => p.enabled)
      if (packs.length) {
        const format = jarPath ? await dataFormat(jarPath) : null
        if (!format) {
          // 没格式就判不出 overlay 生效范围，`overlayDirs()` 会一个也不返回。
          // 这不会报错，只是 `configured.spacing` 悄悄退回基础包的值。
          formatUnknown = true
          log.warn(
            `读不到数据包格式（${jarPath ? "jar 的 version.json 缺 pack_version" : "没有原版 jar"}）：`
            + `${packs.length} 个数据包的 overlay 不会生效，configured 间距可能不是实际生效值`,
          )
        }
        for (const pack of packs) {
          try {
            const sets = await datapackSets(pack.path, format)
            for (const [id, set] of sets) byId.set(id, set)
            if (sets.size) origin.push(`${pack.id} ${sets.size}`)
          } catch (e) {
            log.warn(`读取数据包失败（${pack.path}）：${(e as Error).message}`)
          }
        }
      }
    }

    const sets = [...byId.values()]
    const byStructure = new Map<string, StructureSet>()
    // 同一结构理论上只属于一个集合；真撞车时保留先读到的，不重复计，但列进 conflicts
    const conflictSets = new Map<string, Set<string>>()
    for (const set of sets) {
      for (const s of set.structures) {
        const owner = byStructure.get(s)
        if (!owner) {
          byStructure.set(s, set)
          continue
        }
        if (owner.id === set.id) continue
        const bucket = conflictSets.get(s) ?? new Set([owner.id])
        bucket.add(set.id)
        conflictSets.set(s, bucket)
      }
    }
    const conflicts = [...conflictSets]
      .map(([structure, ids]) => ({ structure, sets: [...ids] }))
      .sort((a, b) => a.structure.localeCompare(b.structure))
    if (conflicts.length) {
      const sample = conflicts.slice(0, 5).map(c => `${c.structure}@${c.sets.join("/")}`).join("、")
      log.warn(`${conflicts.length} 个结构被多个集合声明（按先读到的归组）：${sample}`)
    }
    log.debug(`结构集合：${sets.length} 个，覆盖 ${byStructure.size} 种结构（${origin.join("；") || "无来源"}）`)
    return { sets, byStructure, origin, conflicts, formatUnknown }
  })()
  cache.set(key, task)
  return task
}
