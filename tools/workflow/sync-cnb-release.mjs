// @ts-check
// 将 GitHub 已发布的正式 Release 原子镜像到 CNB（cnb.cool）：
//   1. 从 GitHub Release 下载全部资产并校验字节数与 SHA-256 摘要；
//   2. 以 draft: true 在 CNB 创建（或幂等复用）对应 Tag 的 Release；
//   3. 按 CNB OpenAPI 三步预签名流程并发上传全部资产（先大文件、后清单与签名）；
//   4. 校验 CNB 侧资产数量与字节数 100% 匹配后，再 PATCH 转正并按真值更新 make_latest；
//   5. 使用匿名请求验收公网直链与 HTTP 206 Range 支持；
//   6. 滚动清理超出保留窗口（默认 30 版）的旧版本附件，长期稳控在免费对象存储额度内。

import { createHash } from 'node:crypto'
import { createWriteStream, openAsBlob } from 'node:fs'
import { mkdtemp, open, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

const SEMVER_TAG = /^v(\d+)\.(\d+)\.(\d+)$/
const VERSION_RE = /^\d+\.\d+\.\d+$/
const DEFAULT_GH_API_BASE = 'https://api.github.com'
const DEFAULT_CNB_API_BASE = 'https://api.cnb.cool'
const DEFAULT_CNB_WEB_BASE = 'https://cnb.cool'
const DEFAULT_KEEP_RELEASES = 30
const DEFAULT_CONCURRENCY = 3

/**
 * @typedef {{
 *   name: string
 *   size: number
 *   browser_download_url?: string
 *   url?: string
 *   digest?: string | null
 * }} GitHubReleaseAsset
 *
 * @typedef {{
 *   tag_name: string
 *   target_commitish?: string
 *   name?: string | null
 *   body?: string | null
 *   draft?: boolean
 *   prerelease?: boolean
 *   assets: GitHubReleaseAsset[]
 * }} GitHubRelease
 *
 * @typedef {{
 *   id: string | number
 *   name: string
 *   size?: number
 *   size_in_byte?: number
 * }} CnbReleaseAsset
 *
 * @typedef {{
 *   id: string
 *   tag_name: string
 *   name?: string
 *   body?: string
 *   draft?: boolean
 *   prerelease?: boolean
 *   is_latest?: boolean
 *   assets?: CnbReleaseAsset[]
 * }} CnbRelease
 *
 * @typedef {{
 *   version: string
 *   githubRepo: string
 *   githubToken?: string
 *   cnbRepo: string
 *   cnbToken: string
 *   keepReleases?: number
 *   concurrency?: number
 *   verifyPublic?: boolean
 *   githubApiBase?: string
 *   cnbApiBase?: string
 *   cnbWebBase?: string
 *   workDir?: string
 *   fetchImpl?: typeof fetch
 *   wait?: (ms: number) => Promise<unknown>
 * }} SyncOptions
 */

/**
 * 解析形如 vX.Y.Z 的语义版本号，非法标签返回 null。
 *
 * @param {string} tag
 * @returns {[number, number, number] | null}
 */
export function parseSemverTag(tag) {
  const m = SEMVER_TAG.exec(tag)
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

/**
 * 比较两个 vX.Y.Z 标签（升序：a < b 返回负值）。
 *
 * @param {string} a
 * @param {string} b
 */
export function compareSemverTags(a, b) {
  const pa = parseSemverTag(a)
  const pb = parseSemverTag(b)
  if (!pa || !pb) return a.localeCompare(b)
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i]
  }
  return 0
}

/**
 * 筛选超出保留窗口的旧正式版本（永不清理草稿、当前同步版本、latest 标记版本以及非 vX.Y.Z 标签）。
 *
 * @param {readonly CnbRelease[]} releases
 * @param {number} keepCount
 * @param {string} protectedTag
 * @returns {CnbRelease[]}
 */
export function selectReleasesToPrune(releases, keepCount, protectedTag) {
  if (!Number.isInteger(keepCount) || keepCount < 1) return []
  const candidates = releases
    .filter((r) => !r.draft && !r.prerelease && parseSemverTag(r.tag_name) !== null)
    .sort((a, b) => compareSemverTags(b.tag_name, a.tag_name))

  const kept = new Set(candidates.slice(0, keepCount).map((r) => r.id))
  return candidates.filter((r) => !kept.has(r.id) && r.tag_name !== protectedTag && !r.is_latest)
}

/**
 * 判断资产是否为更新清单或签名文件（排在最后上传，降低覆盖已有版本时的瞬态风险）。
 *
 * @param {string} name
 */
function isManifestOrSig(name) {
  return /^(latest.*\.yml|install\.sh|kettu-.*sha256sums\.txt)(\.sig)?$/.test(name)
}

/**
 * 通用带退避重试执行器。
 *
 * @template T
 * @param {string} label
 * @param {() => Promise<T>} task
 * @param {(ms: number) => Promise<unknown>} wait
 * @param {number} [attempts]
 * @returns {Promise<T>}
 */
async function withRetry(label, task, wait, attempts = 3) {
  let lastError
  for (let i = 1; i <= attempts; i++) {
    try {
      return await task()
    } catch (error) {
      lastError = error
      if (i === attempts) break
      const ms = i * 3000
      console.warn(
        `${label} 第 ${i} 次失败（${error instanceof Error ? error.message : String(error)}），${ms / 1000}s 后重试...`,
      )
      await wait(ms)
    }
  }
  throw lastError
}

/**
 * 固定并发池执行异步任务。
 *
 * @template T
 * @param {readonly T[]} items
 * @param {number} concurrency
 * @param {(item: T) => Promise<void>} worker
 */
async function runPool(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1))
  let cursor = 0
  const runners = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const idx = cursor++
      await worker(items[idx])
    }
  })
  await Promise.all(runners)
}

/**
 * 解析 JSON API 响应，非 2xx 抛出带状态码和详情的错误。
 *
 * @param {Response} res
 * @param {string} context
 */
async function expectJson(res, context) {
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`${context} 失败 (HTTP ${res.status}): ${text.slice(0, 400)}`)
  }
  return text ? JSON.parse(text) : null
}

/**
 * 读取 CNB 附件的字节数（兼容 size / size_in_byte 两种字段名）。
 *
 * @param {CnbReleaseAsset} asset
 * @returns {number | null}
 */
function cnbAssetSize(asset) {
  if (typeof asset.size === 'number' && Number.isFinite(asset.size)) return asset.size
  if (typeof asset.size_in_byte === 'number' && Number.isFinite(asset.size_in_byte)) {
    return asset.size_in_byte
  }
  return null
}

/**
 * 流式下载 GitHub 资产并边写磁盘边校验字节数与 SHA-256 摘要。
 *
 * @param {GitHubReleaseAsset} asset
 * @param {string} destPath
 * @param {Record<string, string>} headers
 * @param {typeof fetch} fetchImpl
 */
async function downloadAndVerifyAsset(asset, destPath, headers, fetchImpl) {
  const url = asset.url || asset.browser_download_url
  if (!url) throw new Error(`GitHub 资产 ${asset.name} 缺少下载地址`)

  const reqHeaders = { ...headers }
  if (asset.url) {
    reqHeaders.Accept = 'application/octet-stream'
  }
  const res = await fetchImpl(url, { headers: reqHeaders, redirect: 'follow' })
  if (!res.ok || !res.body) {
    throw new Error(`下载 ${asset.name} 失败 (HTTP ${res.status})`)
  }

  const hash = createHash('sha256')
  let bytes = 0
  const out = createWriteStream(destPath)
  try {
    const reader = Readable.fromWeb(/** @type {any} */ (res.body))
    for await (const chunk of reader) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      hash.update(buf)
      bytes += buf.length
      if (!out.write(buf)) {
        await new Promise((resolve, reject) => {
          out.once('drain', () => resolve(undefined))
          out.once('error', reject)
        })
      }
    }
    await new Promise((resolve, reject) => {
      out.once('error', reject)
      out.end(resolve)
    })
  } catch (error) {
    out.destroy()
    throw error
  }

  if (bytes !== asset.size) {
    throw new Error(`下载 ${asset.name} 字节数不匹配: 实际 ${bytes} != 期望 ${asset.size}`)
  }
  if (asset.digest && asset.digest.startsWith('sha256:')) {
    const expected = asset.digest.slice('sha256:'.length).toLowerCase()
    const actual = hash.digest('hex').toLowerCase()
    if (actual !== expected) {
      throw new Error(`下载 ${asset.name} SHA-256 校验失败: 实际 ${actual} != 期望 ${expected}`)
    }
  }
}

/**
 * 读取本地文件前 N 字节，用于与公网 Range 206 响应比对。
 *
 * @param {string} filePath
 * @param {number} length
 */
async function readPrefix(filePath, length) {
  const fh = await open(filePath, 'r')
  try {
    const buf = Buffer.alloc(length)
    const { bytesRead } = await fh.read(buf, 0, length, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }
}

/**
 * 执行一次完整的 GitHub Release → CNB Release 原子镜像同步。
 *
 * @param {SyncOptions} options
 */
export async function syncReleaseToCnb(options) {
  const {
    version,
    githubRepo,
    githubToken = '',
    cnbRepo,
    cnbToken,
    keepReleases = DEFAULT_KEEP_RELEASES,
    concurrency = DEFAULT_CONCURRENCY,
    verifyPublic = true,
    githubApiBase = DEFAULT_GH_API_BASE,
    cnbApiBase = DEFAULT_CNB_API_BASE,
    cnbWebBase = DEFAULT_CNB_WEB_BASE,
    workDir,
    fetchImpl = fetch,
    wait = delay,
  } = options

  if (!VERSION_RE.test(version)) throw new Error(`非法版本号: ${version}（需为 X.Y.Z）`)
  if (!githubRepo || !githubRepo.includes('/')) throw new Error(`非法 githubRepo: ${githubRepo}`)
  if (!cnbRepo || !cnbRepo.includes('/')) throw new Error(`非法 cnbRepo: ${cnbRepo}`)
  if (!cnbToken) throw new Error('缺少 CNB_TOKEN')

  const tag = `v${version}`
  const ghHeaders = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'kettu-cnb-mirror',
    ...(githubToken ? { Authorization: `Bearer ${githubToken}` } : {}),
  }
  const cnbHeaders = {
    Accept: 'application/json',
    Authorization: `Bearer ${cnbToken}`,
    'User-Agent': 'kettu-cnb-mirror',
  }

  // 1. 拉取 GitHub Release 元数据并判断是否为最新正式版
  /** @type {GitHubRelease} */
  const ghRelease = await expectJson(
    await fetchImpl(`${githubApiBase}/repos/${githubRepo}/releases/tags/${tag}`, {
      headers: ghHeaders,
    }),
    `读取 GitHub Release ${tag}`,
  )
  if (ghRelease.draft || ghRelease.prerelease) {
    throw new Error(
      `拒绝同步非正式版本 ${tag} (draft=${ghRelease.draft}, prerelease=${ghRelease.prerelease})`,
    )
  }
  if (!Array.isArray(ghRelease.assets) || ghRelease.assets.length === 0) {
    throw new Error(`GitHub Release ${tag} 没有任何资产文件`)
  }

  let isLatest = false
  const latestRes = await fetchImpl(`${githubApiBase}/repos/${githubRepo}/releases/latest`, {
    headers: ghHeaders,
  })
  if (latestRes.ok) {
    const latestData = /** @type {{ tag_name?: string }} */ (await latestRes.json())
    isLatest = latestData?.tag_name === tag
  }
  console.log(
    `[cnb-mirror] 目标版本 ${tag}（${ghRelease.assets.length} 个资产，GitHub latest=${isLatest}）`,
  )

  const tempDir = workDir || (await mkdtemp(join(tmpdir(), `kettu-cnb-${version}-`)))
  const ownTempDir = !workDir

  try {
    // 2. 并发下载并本地校验全部 GitHub 资产
    /** @type {Map<string, string>} */
    const localPaths = new Map()
    await runPool(ghRelease.assets, concurrency, async (asset) => {
      const dest = join(tempDir, asset.name)
      await withRetry(
        `下载 ${asset.name}`,
        () => downloadAndVerifyAsset(asset, dest, ghHeaders, fetchImpl),
        wait,
      )
      localPaths.set(asset.name, dest)
    })
    console.log(`[cnb-mirror] 已完成 ${ghRelease.assets.length} 个资产下载与本地校验`)

    // 3. 查找或创建 CNB Draft Release（支持幂等重跑）
    /** @type {CnbRelease | null} */
    let cnbRelease = null
    const byTagRes = await fetchImpl(
      `${cnbApiBase}/${cnbRepo}/-/releases/tags/${encodeURIComponent(tag)}`,
      { headers: cnbHeaders },
    )
    if (byTagRes.ok) {
      cnbRelease = /** @type {CnbRelease} */ (await byTagRes.json())
    } else if (byTagRes.status !== 404) {
      await expectJson(byTagRes, `查询 CNB Release ${tag}`)
    }

    if (!cnbRelease) {
      // tags/{tag} 可能不返回草稿版本，额外翻查最新一页列表避免重复创建
      /** @type {CnbRelease[]} */
      const recent =
        (await expectJson(
          await fetchImpl(`${cnbApiBase}/${cnbRepo}/-/releases?page=1&page_size=50`, {
            headers: cnbHeaders,
          }),
          '列出 CNB 最近 Release',
        )) || []
      cnbRelease = recent.find((r) => r.tag_name === tag) ?? null
    }

    if (!cnbRelease) {
      cnbRelease = await expectJson(
        await fetchImpl(`${cnbApiBase}/${cnbRepo}/-/releases`, {
          method: 'POST',
          headers: { ...cnbHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tag_name: tag,
            target_commitish: ghRelease.target_commitish || 'main',
            name: ghRelease.name || `Kettu ${version}`,
            body: ghRelease.body || '',
            draft: true,
            prerelease: false,
            make_latest: 'false',
          }),
        }),
        `创建 CNB Draft Release ${tag}`,
      )
      console.log(`[cnb-mirror] 已创建 CNB Draft Release: id=${cnbRelease?.id}`)
    } else {
      console.log(
        `[cnb-mirror] 复用已有 CNB Release: id=${cnbRelease.id} (draft=${Boolean(cnbRelease.draft)})`,
      )
    }

    if (!cnbRelease?.id) {
      throw new Error(`CNB Release ${tag} 未返回有效 id`)
    }
    const releaseId = cnbRelease.id

    // 4. 分两阶段并发上传：先上传全部大安装包，最后再上传 latest*.yml / .sig / checksums
    const primaryAssets = ghRelease.assets.filter((a) => !isManifestOrSig(a.name))
    const manifestAssets = ghRelease.assets.filter((a) => isManifestOrSig(a.name))

    /** @param {GitHubReleaseAsset} asset */
    const uploadOne = async (asset) => {
      const localFile = localPaths.get(asset.name)
      if (!localFile) throw new Error(`找不到本地文件: ${asset.name}`)
      const fileStat = await stat(localFile)

      await withRetry(
        `上传 ${asset.name}`,
        async () => {
          // 4a. 申请预签名上传地址与确认地址
          /** @type {{ upload_url?: string, verify_url?: string }} */
          const ticket = await expectJson(
            await fetchImpl(`${cnbApiBase}/${cnbRepo}/-/releases/${releaseId}/asset-upload-url`, {
              method: 'POST',
              headers: { ...cnbHeaders, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                asset_name: asset.name,
                size: fileStat.size,
                overwrite: true,
              }),
            }),
            `获取 ${asset.name} 上传地址`,
          )
          if (!ticket?.upload_url || !ticket?.verify_url) {
            throw new Error(`CNB 未返回 ${asset.name} 的 upload_url 或 verify_url`)
          }

          // 4b. 流式 PUT 上传文件至对象存储预签名 URL（绝不附带 CNB Bearer Token）
          const blob = await openAsBlob(localFile, { type: 'application/octet-stream' })
          const putRes = await fetchImpl(ticket.upload_url, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/octet-stream',
            },
            body: blob,
          })
          if (!putRes.ok) {
            const detail = await putRes.text().catch(() => '')
            throw new Error(
              `PUT ${asset.name} 失败 (HTTP ${putRes.status}): ${detail.slice(0, 300)}`,
            )
          }

          // 4c. 调用确认接口将已上传附件正式挂载到 Release
          const verifyUrl = new URL(ticket.verify_url, cnbApiBase).toString()
          const confirmRes = await fetchImpl(verifyUrl, {
            method: 'POST',
            headers: cnbHeaders,
          })
          if (!confirmRes.ok) {
            const detail = await confirmRes.text().catch(() => '')
            throw new Error(
              `确认 ${asset.name} 上传失败 (HTTP ${confirmRes.status}): ${detail.slice(0, 300)}`,
            )
          }
        },
        wait,
      )
      console.log(`[cnb-mirror] ✓ 已上传 ${asset.name} (${fileStat.size} B)`)
    }

    await runPool(primaryAssets, concurrency, uploadOne)
    await runPool(manifestAssets, concurrency, uploadOne)

    // 5. 转正前强校验 CNB 侧资产数量与字节大小，任一不匹配阻断发布
    /** @type {CnbRelease} */
    const verifiedRelease = await expectJson(
      await fetchImpl(`${cnbApiBase}/${cnbRepo}/-/releases/${releaseId}`, { headers: cnbHeaders }),
      `读取 CNB Release ${releaseId} 校验资产`,
    )
    const cnbAssetMap = new Map((verifiedRelease.assets || []).map((a) => [a.name, a]))
    for (const ghAsset of ghRelease.assets) {
      const matched = cnbAssetMap.get(ghAsset.name)
      if (!matched) {
        throw new Error(`CNB 校验失败：缺少资产 ${ghAsset.name}，已阻止 Draft 转正`)
      }
      const remoteSize = cnbAssetSize(matched)
      if (remoteSize !== null && remoteSize !== ghAsset.size) {
        throw new Error(
          `CNB 校验失败：${ghAsset.name} 字节数不一致 (CNB ${remoteSize} != GitHub ${ghAsset.size})，已阻止转正`,
        )
      }
    }
    console.log(
      `[cnb-mirror] ✓ 转正前核对通过（${ghRelease.assets.length}/${ghRelease.assets.length} 资产匹配）`,
    )

    // 6. 原子转正发布
    await expectJson(
      await fetchImpl(`${cnbApiBase}/${cnbRepo}/-/releases/${releaseId}`, {
        method: 'PATCH',
        headers: { ...cnbHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: ghRelease.name || `Kettu ${version}`,
          body: ghRelease.body || '',
          draft: false,
          prerelease: false,
          make_latest: isLatest ? 'true' : 'false',
        }),
      }),
      `发布 CNB Release ${tag}`,
    )
    console.log(`[cnb-mirror] ✓ 已原子发布 CNB Release ${tag} (make_latest=${isLatest})`)

    // 7. 匿名公网直链验收（清单、签名、latest 路径与 HTTP 206 Range）
    if (verifyPublic) {
      const ua = `Kettu/${version} (darwin; arm64)`
      const base = `${cnbWebBase}/${cnbRepo}/-/releases`
      const probeNames = ['latest-mac.yml', 'latest-mac.yml.sig'].filter((n) => localPaths.has(n))
      for (const name of probeNames) {
        await withRetry(
          `匿名验收 ${name}`,
          async () => {
            const expectedBytes = Buffer.from(
              await (await openAsBlob(localPaths.get(name) ?? '')).arrayBuffer(),
            )
            const res = await fetchImpl(
              `${base}/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`,
              {
                headers: { 'User-Agent': ua },
                redirect: 'follow',
              },
            )
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            const actualBytes = Buffer.from(await res.arrayBuffer())
            if (!actualBytes.equals(expectedBytes)) {
              throw new Error(
                `字节内容与源文件不一致 (${actualBytes.length} vs ${expectedBytes.length})`,
              )
            }
          },
          wait,
        )
      }

      if (isLatest && probeNames.length > 0) {
        const name = probeNames[0]
        await withRetry(
          `匿名验收 latest/${name}`,
          async () => {
            const expectedBytes = Buffer.from(
              await (await openAsBlob(localPaths.get(name) ?? '')).arrayBuffer(),
            )
            const res = await fetchImpl(`${base}/latest/download/${encodeURIComponent(name)}`, {
              headers: { 'User-Agent': ua },
              redirect: 'follow',
            })
            if (!res.ok) throw new Error(`HTTP ${res.status}`)
            const actualBytes = Buffer.from(await res.arrayBuffer())
            if (!actualBytes.equals(expectedBytes)) {
              throw new Error('latest 路径返回内容与当前版本不一致')
            }
          },
          wait,
        )
      }

      const largestAsset = [...ghRelease.assets].sort((a, b) => b.size - a.size)[0]
      if (largestAsset && largestAsset.size >= 64) {
        const expectedPrefix = await readPrefix(localPaths.get(largestAsset.name) ?? '', 64)
        await withRetry(
          `匿名 Range 206 验收 ${largestAsset.name}`,
          async () => {
            const res = await fetchImpl(
              `${base}/download/${encodeURIComponent(tag)}/${encodeURIComponent(largestAsset.name)}`,
              {
                headers: { 'User-Agent': ua, Range: 'bytes=0-63' },
                redirect: 'follow',
              },
            )
            if (res.status !== 206) throw new Error(`期望 HTTP 206，实际 HTTP ${res.status}`)
            const actualPrefix = Buffer.from(await res.arrayBuffer())
            if (!actualPrefix.equals(expectedPrefix)) {
              throw new Error('Range 206 返回前 64 字节与源文件不一致')
            }
          },
          wait,
        )
      }
      console.log('[cnb-mirror] ✓ 匿名直链与 HTTP 206 Range 验收全部通过')
    }

    // 8. 滚动清理超出保留窗口的旧 Release（清理告警不阻断发布结果）
    /** @type {string[]} */
    const prunedTags = []
    if (keepReleases > 0) {
      try {
        /** @type {CnbRelease[]} */
        const allReleases = []
        for (let page = 1; page <= 20; page++) {
          /** @type {CnbRelease[]} */
          const batch =
            (await expectJson(
              await fetchImpl(`${cnbApiBase}/${cnbRepo}/-/releases?page=${page}&page_size=100`, {
                headers: cnbHeaders,
              }),
              `分页查询 CNB Releases (page=${page})`,
            )) || []
          allReleases.push(...batch)
          if (batch.length < 100) break
        }
        const toPrune = selectReleasesToPrune(allReleases, keepReleases, tag)
        for (const old of toPrune) {
          try {
            // 先逐个删除大附件释放对象存储，再删除 Release 记录
            /** @type {CnbRelease} */
            const detail = await expectJson(
              await fetchImpl(`${cnbApiBase}/${cnbRepo}/-/releases/${old.id}`, {
                headers: cnbHeaders,
              }),
              `读取待清理版本 ${old.tag_name}`,
            )
            for (const asset of detail.assets || []) {
              const delAssetRes = await fetchImpl(
                `${cnbApiBase}/${cnbRepo}/-/releases/${old.id}/assets/${asset.id}`,
                { method: 'DELETE', headers: cnbHeaders },
              )
              if (!delAssetRes.ok && delAssetRes.status !== 404) {
                console.warn(
                  `[cnb-mirror] 清理旧附件 ${old.tag_name}/${asset.name} 失败 (HTTP ${delAssetRes.status})`,
                )
              }
            }
            const delRelRes = await fetchImpl(`${cnbApiBase}/${cnbRepo}/-/releases/${old.id}`, {
              method: 'DELETE',
              headers: cnbHeaders,
            })
            if (!delRelRes.ok && delRelRes.status !== 404) {
              console.warn(
                `[cnb-mirror] 删除旧 Release ${old.tag_name} 失败 (HTTP ${delRelRes.status})`,
              )
            } else {
              prunedTags.push(old.tag_name)
            }
          } catch (error) {
            console.warn(
              `[cnb-mirror] 清理旧版本 ${old.tag_name} 异常: ${error instanceof Error ? error.message : String(error)}`,
            )
          }
        }
        if (prunedTags.length > 0) {
          console.log(
            `[cnb-mirror] 已滚动清理 ${prunedTags.length} 个旧版本: ${prunedTags.join(', ')}`,
          )
        }
      } catch (error) {
        console.warn(
          `[cnb-mirror] 滚动清理跳过: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    return {
      tag,
      releaseId,
      isLatest,
      assetCount: ghRelease.assets.length,
      prunedTags,
    }
  } finally {
    if (ownTempDir) {
      await rm(tempDir, { recursive: true, force: true })
    }
  }
}

if (import.meta.main) {
  const version = (process.env.RELEASE_VERSION || process.argv[2] || '').replace(/^v/, '')
  const githubRepo = process.env.GITHUB_REPOSITORY || 'KettuAI/Kettu'
  const githubToken = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || ''
  const cnbRepo = process.env.CNB_REPO || ''
  const cnbToken = process.env.CNB_TOKEN || ''
  const keepRaw = Number(process.env.CNB_KEEP_RELEASES || String(DEFAULT_KEEP_RELEASES))
  const keepReleases = Number.isInteger(keepRaw) && keepRaw >= 1 ? keepRaw : DEFAULT_KEEP_RELEASES

  try {
    const result = await syncReleaseToCnb({
      version,
      githubRepo,
      githubToken,
      cnbRepo,
      cnbToken,
      keepReleases,
    })
    console.log('[cnb-mirror] 完成:', JSON.stringify(result))
  } catch (error) {
    console.error('[cnb-mirror] 失败:', error)
    process.exitCode = 1
  }
}
