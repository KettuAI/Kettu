// @ts-check
// 从 GitHub API 拉取 Kettu 全开源生态仓库（主仓库、iOS、Android、鸿蒙、中继、插件、工作流、主题等）
// 的代码提交者、已合并 PR 与有效公开 Issue，按综合贡献值排序后幂等更新 README.md 与 README.zh-CN.md 中的贡献者墙。
//
// 用法：
//   node tools/contributors/update-readme.mjs
//   node tools/contributors/update-readme.mjs --primary KettuAI/Kettu
//   node tools/contributors/update-readme.mjs --repos KettuAI/Kettu,KettuAI/ios,KettuAI/android
//   node tools/contributors/update-readme.mjs --repo KettuAI/Kettu
//   node tools/contributors/update-readme.mjs --check
//   node tools/contributors/update-readme.mjs --dry-run
//   node tools/contributors/update-readme.mjs --json

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  aggregateContributors,
  assertSafeContributorUpdate,
  countApiItemKinds,
  DEFAULT_ECOSYSTEM_REPOS,
  DEFAULT_REPO,
  extractExistingContributorLogins,
  parseRepoList,
  selectOrgPublicRepos,
  updateReadmeContent,
} from './core.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const README_EN = resolve(REPO_ROOT, 'README.md')
const README_ZH = resolve(REPO_ROOT, 'README.zh-CN.md')

/** 并发扫描仓库上限，避免短时间突发请求触发 GitHub 二次限流。 */
const MAX_REPO_CONCURRENCY = 4

/**
 * 依次从环境变量（优先跨仓库只读 CONTRIBUTORS_TOKEN）或本地已登录的 `gh` CLI 读取 GitHub 令牌。
 *
 * @returns {string}
 */
export function resolveGitHubToken() {
  const fromEnv = (
    process.env.CONTRIBUTORS_TOKEN ||
    process.env.GITHUB_TOKEN ||
    process.env.GH_TOKEN ||
    ''
  ).trim()
  if (fromEnv) return fromEnv
  try {
    return execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return ''
  }
}

/**
 * 从 HTTP Link 响应头解析下一页 URL。
 *
 * @param {string | null} header
 * @returns {string | null}
 */
function nextLink(header) {
  if (!header) return null
  for (const part of header.split(',')) {
    const match = /<([^>]+)>;\s*rel="next"/i.exec(part.trim())
    if (match) return match[1]
  }
  return null
}

/**
 * 构造 GitHub REST 请求头。
 *
 * @param {string} token
 * @returns {Record<string, string>}
 */
function buildHeaders(token) {
  /** @type {Record<string, string>} */
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'kettu-contributors',
  }
  if (token) headers.authorization = `Bearer ${token}`
  return headers
}

/**
 * 判断携带令牌的请求失败是否属于单仓库 GitHub Actions Token 越权访问其他公开仓库的情况。
 * 此类 403/404 并非速率耗尽，去掉 Authorization 头后可直接以公开只读 REST 接口访问。
 *
 * @param {Response} response
 * @returns {boolean}
 */
function shouldFallbackToAnonymous(response) {
  if (response.status === 404) return true
  if (response.status !== 403) return false
  const remaining = response.headers.get('x-ratelimit-remaining')
  return remaining !== '0'
}

/**
 * 拉取 GitHub REST 列表接口的全部页面（兼容 204 空内容响应，并可选在单仓令牌跨仓 403 时降级公开访问）。
 *
 * @param {string} startUrl
 * @param {string} token
 * @param {{ allowAnonymousFallback?: boolean }} [options]
 * @returns {Promise<any[]>}
 */
export async function fetchAllPages(startUrl, token, options = {}) {
  const { allowAnonymousFallback = false } = options
  /** @type {any[]} */
  const all = []
  /** @type {string | null} */
  let url = startUrl
  let activeToken = token

  while (url) {
    let response = await fetch(url, { headers: buildHeaders(activeToken) })

    // GitHub Actions 默认 GITHUB_TOKEN 仅授权给当前仓库；访问同组织其他公开仓库遇 403/404 时自动降级公开 REST
    if (allowAnonymousFallback && activeToken && shouldFallbackToAnonymous(response)) {
      const anonymousResponse = await fetch(url, { headers: buildHeaders('') })
      if (anonymousResponse.ok || anonymousResponse.status === 204) {
        activeToken = ''
        response = anonymousResponse
      }
    }

    if (response.status === 204) break
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(
        `GitHub API request failed (${response.status}) for ${url}: ${detail.slice(0, 200)}`,
      )
    }
    const page = await response.json()
    if (!Array.isArray(page)) {
      throw new Error(`Unexpected non-array response from ${url}`)
    }
    all.push(...page)
    url = nextLink(response.headers.get('link'))
  }
  return all
}

/**
 * 解析命令行参数。
 *
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let primaryRepo = DEFAULT_REPO
  let singleRepo = ''
  /** @type {string[]} */
  let explicitRepos = []
  let discover = true
  let check = false
  let dryRun = false
  let json = false
  let allowShrink = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check') check = true
    else if (arg === '--dry-run') dryRun = true
    else if (arg === '--json') json = true
    else if (arg === '--allow-shrink') allowShrink = true
    else if (arg === '--no-discover') discover = false
    else if (arg === '--primary' && argv[i + 1]) {
      primaryRepo = argv[i + 1].trim()
      i += 1
    } else if (arg === '--repo' && argv[i + 1]) {
      singleRepo = argv[i + 1].trim()
      i += 1
    } else if (arg === '--repos' && argv[i + 1]) {
      explicitRepos = parseRepoList(argv[i + 1])
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node tools/contributors/update-readme.mjs [--primary owner/name] [--repos owner/a,owner/b] [--repo owner/name] [--no-discover] [--check] [--dry-run] [--json] [--allow-shrink]',
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return { primaryRepo, singleRepo, explicitRepos, discover, check, dryRun, json, allowShrink }
}

/**
 * 确定本次需要聚合的公开仓库列表：
 * - 显式传入 `--repos` 时按指定列表扫描；
 * - 显式传入 `--repo` 时仅扫描该单仓库（向后兼容）；
 * - 默认以主仓库为首位，自动发现所属组织下的全部公开项目仓库并与基准生态仓库清单合并去重。
 *
 * @param {{
 *   primaryRepo: string
 *   singleRepo: string
 *   explicitRepos: string[]
 *   discover: boolean
 *   token: string
 * }} input
 * @returns {Promise<string[]>}
 */
async function resolveTargetRepos({ primaryRepo, singleRepo, explicitRepos, discover, token }) {
  if (explicitRepos.length > 0) return explicitRepos
  if (singleRepo) return [singleRepo]

  const org = primaryRepo.split('/')[0]
  if (!discover || !org) {
    return selectOrgPublicRepos([], {
      primaryRepo,
      fallbackRepos: DEFAULT_ECOSYSTEM_REPOS,
    })
  }

  try {
    const orgRepos = await fetchAllPages(
      `https://api.github.com/orgs/${encodeURIComponent(org)}/repos?type=public&per_page=100`,
      token,
      { allowAnonymousFallback: true },
    )
    return selectOrgPublicRepos(orgRepos, {
      primaryRepo,
      fallbackRepos: DEFAULT_ECOSYSTEM_REPOS,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`[contributors] 组织公开仓库自动发现失败，回退至基准生态仓库清单：${message}`)
    return selectOrgPublicRepos([], {
      primaryRepo,
      fallbackRepos: DEFAULT_ECOSYSTEM_REPOS,
    })
  }
}

/**
 * 按固定并发上限抓取多个公开仓库的提交者与 Issue/PR 列表。
 *
 * @param {readonly string[]} repos
 * @param {string} primaryRepo
 * @param {string} token
 */
async function fetchReposData(repos, primaryRepo, token) {
  /** @type {Array<{ repo: string, commitContributors: any[], items: any[] }>} */
  const results = new Array(repos.length)
  let cursor = 0

  const worker = async () => {
    while (cursor < repos.length) {
      const index = cursor
      cursor += 1
      const repo = repos[index]
      const isPrimary = repo.toLowerCase() === primaryRepo.toLowerCase()
      const opts = { allowAnonymousFallback: !isPrimary }
      const [commitContributors, items] = await Promise.all([
        fetchAllPages(
          `https://api.github.com/repos/${repo}/contributors?per_page=100`,
          token,
          opts,
        ),
        fetchAllPages(
          `https://api.github.com/repos/${repo}/issues?state=all&per_page=100`,
          token,
          opts,
        ),
      ])
      results[index] = { repo, commitContributors, items }
    }
  }

  const workerCount = Math.min(MAX_REPO_CONCURRENCY, repos.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const token = resolveGitHubToken()
  const repos = await resolveTargetRepos({
    primaryRepo: args.primaryRepo,
    singleRepo: args.singleRepo,
    explicitRepos: args.explicitRepos,
    discover: args.discover,
    token,
  })
  const effectivePrimary = args.singleRepo || args.primaryRepo
  const repoBundles = await fetchReposData(repos, effectivePrimary, token)

  /** @type {any[]} */
  const commitContributors = []
  /** @type {any[]} */
  const items = []
  for (const bundle of repoBundles) {
    commitContributors.push(...bundle.commitContributors)
    items.push(...bundle.items)
  }

  const counts = countApiItemKinds(items)
  const contributors = aggregateContributors(items, { commitContributors })

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          repo: effectivePrimary,
          repos,
          count: contributors.length,
          contributors,
        },
        null,
        2,
      ),
    )
    return
  }

  /** @type {Array<{ path: string, locale: 'en' | 'zh-CN' }>} */
  const targets = [
    { path: README_EN, locale: 'en' },
    { path: README_ZH, locale: 'zh-CN' },
  ]

  // 写入前先校验所有目标，避免权限缺失或异常响应误清空 README 贡献者墙
  /** @type {Array<{ path: string, current: string, next: string }>} */
  const planned = targets.map((target) => {
    const current = readFileSync(target.path, 'utf8')
    const existingLogins = extractExistingContributorLogins(current)
    assertSafeContributorUpdate({
      existingLogins,
      nextContributors: contributors,
      items,
      allowShrink: args.allowShrink,
    })
    const next = updateReadmeContent(current, contributors, target.locale)
    return { path: target.path, current, next }
  })

  let changed = false
  for (const plan of planned) {
    if (plan.next !== plan.current) {
      changed = true
      if (!args.check && !args.dryRun) {
        writeFileSync(plan.path, plan.next)
      }
    }
  }

  const summary = `${contributors.length} contributors across ${repos.length} repos (${commitContributors.length} commit records, ${counts.issues} issues, and ${counts.pullRequests} pull requests)`

  if (args.check) {
    if (changed) {
      console.error(
        `Contributors wall is out of date (${summary}). Run: node tools/contributors/update-readme.mjs`,
      )
      process.exit(1)
    }
    console.log(`Contributors wall is up to date (${summary})`)
    return
  }

  if (args.dryRun) {
    console.log(`Dry run: ${summary} (${changed ? 'README files would change' : 'no changes'})`)
    return
  }

  console.log(`${changed ? 'Updated' : 'Verified'} README files with ${summary}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
