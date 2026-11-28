import { createHash } from "node:crypto"
import { createReadStream, type Dirent } from "node:fs"
import { cp, copyFile, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { exists, log } from "./util.js"

/** 数据包条目：目录或 `.zip`；`.disabled` 后缀表示未启用（游戏对目录和 zip 都认这种写法） */
export interface PackEntry {
  /** 包名，已去掉 `.disabled` 后缀 */
  id: string
  /** 包路径（目录或 zip） */
  path: string
  enabled: boolean
}

const DISABLED = /\.disabled$/i

/**
 * 列出目录下的数据包，按名字排序。
 * 只做目录项判断，不读内容、不算哈希——需要哈希的地方自己算（很贵）。
 */
export async function listPacks(dir: string): Promise<PackEntry[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: PackEntry[] = []
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const enabled = !DISABLED.test(e.name)
    const id = enabled ? e.name : e.name.replace(DISABLED, "")
    if (e.isDirectory()) out.push({ id, path: join(dir, e.name), enabled })
    else if (e.isFile() && /\.zip(\.disabled)?$/i.test(e.name)) out.push({ id, path: join(dir, e.name), enabled })
  }
  return out
}

/**
 * 建世界用的包来源：显式路径 + 暂存区（`<serverDir>/datapacks`）里启用的包。
 *
 * 暂存区是为了省事：不用一层层翻到 `<world>/datapacks/` 里放包，直接丢进服务端目录即可；
 * 原版服务端不读这个位置，`setup` 会复制进世界目录。同名（按文件名）时显式路径优先。
 */
export async function collectPackSources(explicit: string[], stagingDir: string): Promise<string[]> {
  const sources = new Map<string, string>()
  for (const p of explicit) {
    const name = basename(p)
    const prev = sources.get(name)
    if (prev && prev !== p) log.warn(`配置里有两个同名数据包 ${name}，只保留后一个（${p}）`)
    sources.set(name, p)
  }
  for (const pack of await listPacks(stagingDir)) {
    if (!pack.enabled) continue
    if (sources.has(pack.id)) {
      log.warn(`服务端目录暂存区里的 ${pack.id} 与配置里的同名，以配置为准`)
      continue
    }
    sources.set(pack.id, pack.path)
  }
  return [...sources.values()]
}

/** 单文件 sha256；读不到返回 null */
export async function sha256File(path: string): Promise<string | null> {
  try {
    const h = createHash("sha256")
    for await (const chunk of createReadStream(path)) h.update(chunk as Uint8Array)
    return h.digest("hex")
  } catch {
    return null
  }
}

/**
 * 目录树哈希：按名字排序后逐条喂「类型 + 相对路径 + 内容」，
 * 这样重命名文件和改内容都会变，且与文件系统遍历顺序无关。
 */
export async function hashPath(path: string): Promise<string | null> {
  try {
    const st = await stat(path)
    if (st.isFile()) return await sha256File(path)
    if (!st.isDirectory()) return null
    const h = createHash("sha256")
    const walk = async (dir: string, rel: string) => {
      const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
      for (const e of entries) {
        const abs = join(dir, e.name)
        const r = rel ? `${rel}/${e.name}` : e.name
        if (e.isDirectory()) {
          h.update(`dir\0${r}\0`)
          await walk(abs, r)
        } else if (e.isFile()) {
          h.update(`file\0${r}\0`)
          h.update(await readFile(abs))
        }
      }
    }
    await walk(path, "")
    return h.digest("hex")
  } catch {
    return null
  }
}

/**
 * 本工具放进世界目录的数据包清单（`<world>/.wgs-datapacks.json`）。
 * 世界生成类数据包只在建世界时生效，之后换包不会重建已有区块，
 * 所以必须记下当时用的是哪几个包、内容哈希是多少，才能在后续步骤里发现「配置改了但世界没重建」。
 */
export const DATAPACK_RECORD = ".wgs-datapacks.json"

export interface DatapackRecord {
  /** 包名 → 目录树哈希 */
  packs: Record<string, string | null>
}

export async function readDatapackRecord(worldDir: string): Promise<DatapackRecord | null> {
  const p = join(worldDir, DATAPACK_RECORD)
  if (!(await exists(p))) return null
  try {
    return JSON.parse(await readFile(p, "utf8")) as DatapackRecord
  } catch {
    return null
  }
}

async function writeDatapackRecord(worldDir: string, record: DatapackRecord): Promise<void> {
  await writeFile(join(worldDir, DATAPACK_RECORD), JSON.stringify(record, null, 2) + "\n", "utf8")
}

/**
 * 把配置里的数据包源（目录或 zip，路径相对项目根）复制进 `<worldDir>/datapacks/`。
 * 同名旧包先删再复制，避免改包后残留过期文件。
 * 调用方负责保证「世界还不存在」——世界一旦建好，换包不会重建区块。
 */
export async function installDatapacks(sources: string[], worldDir: string): Promise<void> {
  if (!sources.length) return
  const dest = join(worldDir, "datapacks")
  const packs: Record<string, string | null> = {}
  for (const src of sources) {
    const name = basename(src)
    if (!(await exists(src))) throw new Error(`数据包不存在：${src}`)
    const target = join(dest, name)
    await rm(target, { recursive: true, force: true })
    const st = await stat(src)
    if (st.isDirectory()) await cp(src, target, { recursive: true })
    else await copyFile(src, target)
    packs[name] = await hashPath(target)
    log.info(`数据包 ${name} → ${target}`)
  }
  await writeDatapackRecord(worldDir, { packs })
}

/**
 * 校验世界目录里的数据包是否与配置一致。
 * 返回问题描述（空数组表示一致）。
 *
 * 没有记录文件（世界是手工建的）时，以配置里的源为基准与副本比对，全部一致就补记一份。
 */
export async function verifyDatapacks(sources: string[], worldDir: string): Promise<string[]> {
  if (!sources.length) return []
  const wanted = new Map(sources.map(s => [basename(s), s]))
  const problems: string[] = []
  const record = await readDatapackRecord(worldDir)

  if (!record) {
    const packs: Record<string, string | null> = {}
    for (const [name, src] of wanted) {
      const srcSha = await hashPath(src)
      const copySha = await hashPath(join(worldDir, "datapacks", name))
      if (copySha !== srcSha) {
        problems.push(`${name} 与配置里的包不一致（副本不存在或内容不同）`)
        continue
      }
      packs[name] = copySha
    }
    if (!problems.length) await writeDatapackRecord(worldDir, { packs })
    return problems
  }

  // 有记录：要比「配置的包列表」「配置源内容」「副本内容」——
  // 源改了说明要按新包重来，副本被手改说明世界里的包已经不是记录的那个了
  for (const [name, sha] of Object.entries(record.packs)) {
    const src = wanted.get(name)
    if (!src) {
      problems.push(`配置里已经没有 ${name}，但建世界时用了它`)
      continue
    }
    const now = await hashPath(join(worldDir, "datapacks", name))
    if (now !== sha) problems.push(`${name} 的副本内容与建世界时不同`)
    const srcSha = await hashPath(src)
    if (srcSha !== sha) problems.push(`${name} 的配置源内容与建世界时不同`)
  }
  for (const name of wanted.keys()) {
    if (!(name in record.packs)) problems.push(`配置里新增了 ${name}，但建世界时没有它`)
  }
  return problems
}

/**
 * 建世界是唯一能改变世界生成的机会，所以数据包必须在首次启动之前就位：
 * - 世界还不存在：复制并记录（`installDatapacks`）；
 * - 世界已存在：只校验。改了包也不会重建已有区块，`strict` 时直接报错，
 *   否则警告——继续跑出来的结构密度是错的。
 */
export async function prepareDatapacks(
  sources: string[],
  worldDir: string,
  opts: { strict: boolean },
): Promise<void> {
  if (!sources.length) return
  if (!(await exists(join(worldDir, "level.dat")))) {
    await installDatapacks(sources, worldDir)
    return
  }
  const problems = await verifyDatapacks(sources, worldDir)
  if (!problems.length) return
  const msg = [
    "世界已生成，但数据包与建世界时不一致：",
    ...problems.map(p => `  - ${p}`),
    `世界生成类的包只在建世界时生效；要按新包统计，请先删除 ${worldDir}`,
  ].join("\n")
  if (opts.strict) throw new Error(msg)
  log.warn(msg)
}
