import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { listZipEntries } from "./jar.js"
import { DATAGEN_DIRNAME } from "./structure-sets.js"
import { ensureDir, exists, log, run } from "./util.js"

/** jar / 数据包里的结构集合路径 */
const SET_ENTRY = /^data\/[^/]+\/worldgen\/structure_set\/.+\.json$/

/** jar 里是否自带世界生成 JSON（26.x 起结构集合是数据驱动的，直接读 jar 即可） */
async function jarHasStructureSets(jarPath: string): Promise<boolean> {
  const bytes = new Uint8Array(await readFile(jarPath))
  return listZipEntries(bytes).some(e => SET_ENTRY.test(e.name))
}

/**
 * 老版本（1.18.2 等）的结构集合定义在代码里，jar 里没有 worldgen JSON，
 * 只能跑一次官方 datagen（`--reports`）把导出结果缓存到 `<服务端目录>/.wgs-datagen/`。
 *
 * 缓存命中就不再跑。任何失败都只 warn：结构集合只影响「按集合归组」和
 * `configured` 间距，读不到就退化成按结构 id 归组，不该让整轮统计失败。
 */
export async function ensureWorldgenReports(
  serverDir: string,
  vanillaJar: string | null,
  javaPath: string | null,
): Promise<void> {
  if (!vanillaJar) return
  try {
    if (await jarHasStructureSets(vanillaJar)) return
  } catch (e) {
    log.warn(`读取 jar 目录失败（${vanillaJar}）：${(e as Error).message}`)
    return
  }

  const out = resolve(serverDir, DATAGEN_DIRNAME)
  if (await exists(join(out, "reports", "worldgen"))) {
    log.debug(`datagen 报告已缓存：${join(out, "reports", "worldgen")}`)
    return
  }

  // 子进程的 cwd 是 out，所以 -jar 和 --output 都必须用绝对路径
  const launcher = resolve(serverDir, "server.jar")
  if (!(await exists(launcher))) {
    log.warn(`jar 里没有结构集合，且 ${launcher} 不存在；跳过 datagen 导出（结构按 id 归组）`)
    return
  }

  await ensureDir(out)
  log.info("jar 里没有世界生成 JSON，导出 datagen 报告（只跑一次）…")
  try {
    // bundler 会往 cwd 解压 libraries/、versions/，所以 cwd 必须是缓存目录，别污染服务端目录
    const res = await run(
      javaPath ?? "java",
      ["-DbundlerMainClass=net.minecraft.data.Main", "-jar", launcher, "--reports", "--output", out],
      { cwd: out },
    )
    if (res.code !== 0 || !(await exists(join(out, "reports", "worldgen")))) {
      const tail = res.stderr.split("\n").filter(Boolean).slice(-3).join(" ")
      log.warn(`datagen 导出失败（code=${res.code}）：${tail || "没有输出"}；结构按 id 归组`)
      return
    }
    log.info(`datagen 报告：${join(out, "reports", "worldgen")}`)
  } catch (e) {
    log.warn(`datagen 启动失败：${(e as Error).message}；结构按 id 归组`)
  }
}
