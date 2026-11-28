import { readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { exists, log } from "./util.js"

export interface Area {
  shape: "circle" | "square"
  center: [number, number]
  radius: number
  /** 预生成实测的区块包围盒（Chebyshev）；有它就按包围盒过滤，最贴近 Chunky 实际生成范围 */
  chunkBounds?: { minX: number, maxX: number, minZ: number, maxZ: number }
}

/** 一个维度的预生成目标 */
export interface PregenTarget {
  dimension: string
  shape: "circle" | "square"
  center: [number, number]
  radius: number
}

/**
 * java 可执行文件：
 * - 字符串：所有版本共用一个；
 * - 对象：按 Minecraft 版本取（键是版本号，`default` 兜底）——1.18.2 要 Java 17、
 *   26.x 要 Java 25，切版本时不必改配置。
 */
export type JavaPathConfig = string | Record<string, string> | null

export interface Config {
  minecraft: {
    /** Minecraft 版本，例如 "26.3"；null 表示用 installer 的 latest */
    version: string
    /** Fabric loader 版本；null 表示用 installer 的 latest */
    loader: string | null
  }
  server: {
    dir: string
    memoryMB: number
    /** java 路径，见 JavaPathConfig；null 表示用 PATH 里的 java */
    javaPath: JavaPathConfig
    /** 建世界前放进 `<world>/datapacks/` 的数据包（相对项目根或绝对路径）；世界生成类的包只在建世界时生效 */
    datapacks: string[]
    levelName: string
    /** 世界种子；空字符串 = 未指定，setup 时生成一个并写回 */
    seed: string
    /** seed 的来源：random = 本工具生成，explicit/null = 用户指定 */
    seedSource: "explicit" | "random" | null
    levelType: string
    viewDistance: number
    simulationDistance: number
    javaArgs: string[]
  }
  mods: {
    chunky: boolean
    c2me: boolean
    fabricApi: boolean
    /** c2me 线程数覆盖；null 表示沿用 mod 自动生成的值 */
    c2meThreads: number | null
    /** c2me threadPoolPriorityPreset（LOW / NORMAL / HIGH 等）；null 表示不干预 */
    c2mePriority: string | null
  }
  pregen: {
    /** 每个维度一个目标；空维度列表会报错 */
    dimensions: PregenTarget[]
    timeoutMinutes: number
    /** 任务完成后等几秒再 stop，让 c2me 把在途区块刷盘 */
    settleSeconds: number
  }
  analyze: {
    /** 统计范围：pregen = 用 pregen-last.json 记录的范围；all = 全量 */
    range: "pregen" | "all"
    /** 显式范围，覆盖 range */
    area: Area | null
    outDir: string
    dimensions: string[]
    /** 启用的分析器名，空数组 = 只跑生产分析器；all = 全部；examples = 示例 */
    analyzers: string[]
    /** 外部分析器目录（.js / .mjs，导出 create()） */
    pluginDir: string
    /**
     * 并行度：大于 1 时把分析器按代价分到这么多 worker 线程里跑。
     *
     * 默认 4。并行不改变任何产物内容，只缩短墙钟时间；代价是每个 worker 都要
     * 自己解码一遍区块，所以并非越多越好——实测 4 个是最划算的点：
     * r=4096 全量 1260s → 597s（2.11 倍），5 个开始回落。
     * 内存紧张或单核机器上设 0 / 1 退回串行。
     */
    parallel?: number
    /** 传给分析器的自由参数，原样透传 */
    params: Record<string, unknown>
  }
}

// 默认值按「小内存、多核」的机器取：堆 2G、c2me 4 线程；按实际机器改 memoryMB / c2meThreads。
export const DEFAULT_CONFIG: Config = {
  minecraft: { version: "26.3", loader: null },
  server: {
    dir: ".server/{version}",
    memoryMB: 2048,
    javaPath: null,
    datapacks: [],
    levelName: "world",
    seed: "",
    seedSource: null,
    levelType: "minecraft:normal",
    viewDistance: 10,
    simulationDistance: 6,
    javaArgs: ["-XX:+UseG1GC", "-XX:MaxGCPauseMillis=200", "-Dfile.encoding=UTF-8"],
  },
  mods: { chunky: true, c2me: true, fabricApi: true, c2meThreads: 4, c2mePriority: null },
  pregen: {
    dimensions: [{ dimension: "overworld", shape: "square", center: [0, 0], radius: 256 }],
    timeoutMinutes: 60,
    settleSeconds: 5,
  },
  analyze: {
    range: "pregen",
    area: null,
    outDir: "stats",
    dimensions: ["overworld"],
    analyzers: [],
    pluginDir: "analyzers",
    parallel: 4,
    params: {},
  },
}

export const configPath = (root: string) => resolve(root, "worldgen.config.json")

/** 服务端目录：展开 {version} 占位符，默认按版本隔离 */
export function serverDir(root: string, cfg: Config): string {
  return resolve(root, cfg.server.dir.replace(/\{version\}/g, cfg.minecraft.version))
}

/** 按当前 Minecraft 版本解析 java 可执行文件；null 表示用 PATH 里的 java */
export function resolveJavaPath(cfg: Config): string | null {
  const p = cfg.server.javaPath
  if (!p) return null
  if (typeof p === "string") return p
  return p[cfg.minecraft.version] ?? p.default ?? null
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

export function deepMerge<T>(base: T, patch: unknown): T {
  if (!isObj(base) || !isObj(patch)) return (patch === undefined ? base : patch as T)
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    out[k] = k in out ? deepMerge((base as Record<string, unknown>)[k], v) : v
  }
  return out as T
}

/**
 * 旧配置迁移：`pregen` 早期是单维度对象（dimension/shape/center/radius）。
 * deepMerge 会把旧字段原样并进来、dimensions 仍取默认值，用户实际的半径会静默丢失，
 * 所以在合并前先把旧形态转成 `dimensions: [ ... ]`。
 */
function migratePregen(raw: unknown): unknown {
  if (!isObj(raw)) return raw
  const pregen = raw.pregen
  if (!isObj(pregen) || Array.isArray(pregen.dimensions)) return raw
  const { dimension, shape, center, radius, ...rest } = pregen
  if (dimension === undefined) return raw
  const target = {
    dimension: String(dimension),
    shape: (shape as PregenTarget["shape"]) ?? "square",
    center: (center as [number, number]) ?? [0, 0],
    radius: Number(radius) || 256,
  }
  return { ...raw, pregen: { ...rest, dimensions: [target] } }
}

export async function loadConfig(root: string): Promise<Config> {
  const p = configPath(root)
  if (!(await exists(p))) {
    await writeFile(p, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n", "utf8")
    log.info(`已生成默认配置 ${p}`)
    return structuredClone(DEFAULT_CONFIG)
  }
  const raw = migratePregen(JSON.parse(await readFile(p, "utf8")))
  return deepMerge(structuredClone(DEFAULT_CONFIG), raw)
}

export async function saveConfig(root: string, cfg: Config) {
  await writeFile(configPath(root), JSON.stringify(cfg, null, 2) + "\n", "utf8")
}
