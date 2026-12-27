// @ts-check
// 社区贡献者聚合、综合贡献值排序、README 头像墙渲染、关联 Issue 解析与双语平铺发布说明模板纯函数。

export const DEFAULT_ORG = 'KettuAI'
export const DEFAULT_REPO = 'KettuAI/Kettu'

/** Kettu 全部公开开源生态仓库基准清单（主仓库置顶，与 README 开源生态表保持一致）。 */
export const DEFAULT_ECOSYSTEM_REPOS = Object.freeze([
  'KettuAI/Kettu',
  'KettuAI/ios',
  'KettuAI/android',
  'KettuAI/harmonyos',
  'KettuAI/relay',
  'KettuAI/plugins',
  'KettuAI/workflows',
  'KettuAI/themes',
])

export const START_MARKER = '<!-- contributors:start -->'
export const END_MARKER = '<!-- contributors:end -->'

/** 项目维护者账号（小写）：README 贡献者墙纳入统计，单版本发布说明致谢中可选排除。 */
export const MAINTAINER_LOGINS = new Set(['amigoer'])

/** 排除的官方自动化账号、机器人与系统保留账号（小写）。 */
export const EXCLUDED_LOGINS = new Set([
  'kettu-builder',
  'kettu-planner',
  'kettu-reviewer',
  'kettu-ops',
  'kettu-community',
  'dependabot',
  'github-actions',
  'renovate',
  'copilot',
  'ghost',
])

/** Open issues with any of these labels are excluded from accepted contributions (lowercase). */
export const EXCLUDED_ISSUE_LABELS = new Set([
  'needs-info',
  'needs-decision',
  'needs-design',
  'invalid',
  'duplicate',
  'wontfix',
])

/** Weights used to compute each contributor's composite score for ranking. */
export const CONTRIBUTION_WEIGHTS = Object.freeze({
  /** Weight per commit. */
  commit: 1,
  /** Weight per merged pull request. */
  pr: 8,
  /** Weight per closed (completed) public issue. */
  completedIssue: 2,
  /** Open issues earn zero ranking weight until resolved or merged. */
  openIssue: 0,
})

/** 允许输出的 GitHub 头像 CDN 源。 */
const ALLOWED_AVATAR_ORIGIN = 'https://avatars.githubusercontent.com'

/**
 * @typedef {{ login?: string | null, type?: string | null, avatar_url?: string | null, avatarUrl?: string | null }} GitHubUser
 * @typedef {{ name?: string | null }} GitHubLabel
 * @typedef {{
 *   login?: string | null
 *   type?: string | null
 *   avatar_url?: string | null
 *   avatarUrl?: string | null
 *   contributions?: number | null
 * }} GitHubCommitContributor
 * @typedef {{
 *   number: number
 *   title?: string | null
 *   body?: string | null
 *   state?: string | null
 *   state_reason?: string | null
 *   user?: GitHubUser | null
 *   labels?: ReadonlyArray<string | GitHubLabel> | null
 *   pull_request?: { merged_at?: string | null } | null
 * }} GitHubIssueLike
 * @typedef {{
 *   login: string
 *   avatarUrl: string
 *   commits: number
 *   prs: number
 *   completedIssues: number
 *   openIssues: number
 *   issues: number
 *   total: number
 *   score: number
 * }} Contributor
 * @typedef {{
 *   number: number
 *   kind: 'pr' | 'issue'
 *   title: string
 *   credits: string[]
 *   linkedIssues: number[]
 * }} ReleaseEntry
 * @typedef {{ excludeMaintainers?: boolean }} ExcludeOptions
 * @typedef {{
 *   full_name?: string | null
 *   name?: string | null
 *   private?: boolean | null
 *   archived?: boolean | null
 *   disabled?: boolean | null
 *   fork?: boolean | null
 *   has_issues?: boolean | null
 * }} GitHubOrgRepoLike
 */

/**
 * 解析并去重逗号分隔的 `owner/repo` 仓库列表。
 *
 * @param {string} raw
 * @returns {string[]}
 */
export function parseRepoList(raw) {
  /** @type {string[]} */
  const out = []
  /** @type {Set<string>} */
  const seen = new Set()
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) continue
    if (!/^[^/\s]+\/[^/\s]+$/.test(trimmed)) {
      throw new Error(`Invalid repository slug "${trimmed}" (expected "owner/name")`)
    }
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

/**
 * 从组织公开仓库 API 列表筛选应纳入贡献统计的开源项目仓库，并与基准清单合并去重：
 * - 始终保留主仓库在首位；
 * - 排除私有、已归档、已禁用、Fork、关闭 Issues 或组织简介仓库（`.github`）；
 * - 若动态发现新增了同组织公开业务仓库，自动追加到末尾。
 *
 * @param {ReadonlyArray<GitHubOrgRepoLike>} orgRepos
 * @param {{
 *   primaryRepo?: string
 *   fallbackRepos?: ReadonlyArray<string>
 * }} [options]
 * @returns {string[]}
 */
export function selectOrgPublicRepos(orgRepos, options = {}) {
  const primaryRepo = options.primaryRepo ?? DEFAULT_REPO
  const fallbackRepos = options.fallbackRepos ?? DEFAULT_ECOSYSTEM_REPOS
  const primaryOwner = primaryRepo.split('/')[0]?.toLowerCase() ?? ''

  /** @type {string[]} */
  const result = []
  /** @type {Set<string>} */
  const seen = new Set()

  /** @param {string | null | undefined} slug */
  const add = (slug) => {
    const clean = typeof slug === 'string' ? slug.trim() : ''
    if (!clean || !clean.includes('/')) return
    const key = clean.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    result.push(clean)
  }

  add(primaryRepo)
  for (const repo of fallbackRepos) {
    if (!primaryOwner || repo.split('/')[0]?.toLowerCase() === primaryOwner) {
      add(repo)
    }
  }

  const discovered = [...orgRepos]
    .filter((repo) => {
      if (!repo || typeof repo.full_name !== 'string') return false
      if (repo.private || repo.archived || repo.disabled || repo.fork) return false
      if (repo.has_issues === false) return false
      const name = (repo.name ?? repo.full_name.split('/')[1] ?? '').trim().toLowerCase()
      if (!name || name === '.github') return false
      return true
    })
    .map((repo) => String(repo.full_name).trim())
    .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))

  for (const repo of discovered) add(repo)
  return result
}

/**
 * 判断账号是否应排除：默认排除所有机器人、自动化与系统保留账号，传入 excludeMaintainers 时同时排除维护者。
 *
 * @param {GitHubUser | null | undefined} user
 * @param {ExcludeOptions} [options]
 * @returns {boolean}
 */
export function isExcludedUser(user, options = {}) {
  const login = typeof user?.login === 'string' ? user.login.trim() : ''
  if (!login) return true
  const lower = login.toLowerCase()
  if (EXCLUDED_LOGINS.has(lower)) return true
  if (options.excludeMaintainers && MAINTAINER_LOGINS.has(lower)) return true
  if (typeof user?.type === 'string' && user.type.toLowerCase() === 'bot') return true
  if (lower.endsWith('[bot]')) return true
  return false
}

/**
 * 构造直连 avatars.githubusercontent.com 的 GitHub 头像地址。
 *
 * @param {string} login
 * @param {number} [size]
 * @returns {string}
 */
export function githubAvatarUrl(login, size = 64) {
  return `${ALLOWED_AVATAR_ORIGIN}/${encodeURIComponent(login)}?s=${size}`
}

/**
 * 规范化 GitHub API 返回的头像地址：仅保留 avatars.githubusercontent.com 域名并统一设置尺寸参数。
 *
 * @param {string | null | undefined} rawUrl
 * @param {string} login
 * @param {number} [size]
 * @returns {string}
 */
export function normalizeGitHubAvatarUrl(rawUrl, login, size = 64) {
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl)
      if (parsed.origin === ALLOWED_AVATAR_ORIGIN) {
        parsed.searchParams.set('s', String(size))
        parsed.searchParams.delete('size')
        return parsed.toString()
      }
    } catch {
      // 非法 URL 时回退到按登录名生成的直链
    }
  }
  return githubAvatarUrl(login, size)
}

/**
 * 判断头像地址是否已是带用户数字 ID 的永久 CDN 地址（/u/<id>）。
 *
 * @param {string} url
 * @returns {boolean}
 */
function isCanonicalAvatarUrl(url) {
  try {
    const parsed = new URL(url)
    return parsed.origin === ALLOWED_AVATAR_ORIGIN && parsed.pathname.startsWith('/u/')
  } catch {
    return false
  }
}

/**
 * 提取并归一化 Issue 标签名称（小写）。
 *
 * @param {ReadonlyArray<string | GitHubLabel> | null | undefined} labels
 * @returns {string[]}
 */
function labelNames(labels) {
  if (!Array.isArray(labels)) return []
  /** @type {string[]} */
  const out = []
  for (const label of labels) {
    const name = typeof label === 'string' ? label : label?.name
    if (typeof name === 'string' && name.trim()) out.push(name.trim().toLowerCase())
  }
  return out
}

/**
 * 对单条 GitHub Issue 或 PR 进行贡献类型判定：
 * - 已合并 PR 返回 'pr'
 * - 已解决关闭（completed）Issue 返回 'completed_issue'
 * - 未带排除标签的开启中 Issue 返回 'open_issue'
 * - 其余返回 null
 *
 * @param {GitHubIssueLike} item
 * @param {ExcludeOptions} [options]
 * @returns {'pr' | 'completed_issue' | 'open_issue' | null}
 */
export function classifyContribution(item, options = {}) {
  if (!item || isExcludedUser(item.user, options)) return null
  if (item.pull_request != null) {
    return item.pull_request.merged_at != null ? 'pr' : null
  }
  const state = typeof item.state === 'string' ? item.state.toLowerCase() : ''
  if (state === 'closed') {
    const reason = typeof item.state_reason === 'string' ? item.state_reason.toLowerCase() : ''
    return reason === 'completed' ? 'completed_issue' : null
  }
  if (state === 'open') {
    const names = labelNames(item.labels)
    if (names.some((name) => EXCLUDED_ISSUE_LABELS.has(name))) return null
    return 'open_issue'
  }
  return null
}

/**
 * 按统一权重计算单个贡献者的综合贡献值。
 *
 * @param {{ commits: number, prs: number, completedIssues: number, openIssues: number }} counts
 * @returns {number}
 */
export function calculateContributionScore(counts) {
  return (
    counts.commits * CONTRIBUTION_WEIGHTS.commit +
    counts.prs * CONTRIBUTION_WEIGHTS.pr +
    counts.completedIssues * CONTRIBUTION_WEIGHTS.completedIssue +
    counts.openIssues * CONTRIBUTION_WEIGHTS.openIssue
  )
}

/**
 * Deterministic comparator: score desc -> merged PRs desc -> commits desc -> completed issues desc -> login asc.
 *
 * @param {Contributor} a
 * @param {Contributor} b
 * @returns {number}
 */
export function compareContributors(a, b) {
  if (b.score !== a.score) return b.score - a.score
  if (b.prs !== a.prs) return b.prs - a.prs
  if (b.commits !== a.commits) return b.commits - a.commits
  if (b.completedIssues !== a.completedIssues) return b.completedIssues - a.completedIssues
  const aLower = a.login.toLowerCase()
  const bLower = b.login.toLowerCase()
  if (aLower !== bLower) return aLower < bLower ? -1 : 1
  return a.login < b.login ? -1 : a.login > b.login ? 1 : 0
}

/**
 * 聚合仓库代码提交、已合并 PR 与有效公开 Issue 贡献者，按综合贡献值降序稳定排序。
 *
 * @param {Iterable<GitHubIssueLike>} items
 * @param {{
 *   commitContributors?: Iterable<GitHubCommitContributor>
 *   excludeMaintainers?: boolean
 * }} [options]
 * @returns {Contributor[]}
 */
export function aggregateContributors(items, options = {}) {
  const excludeOptions = { excludeMaintainers: Boolean(options.excludeMaintainers) }
  /** @type {Map<string, Contributor>} */
  const byLogin = new Map()

  /**
   * @param {GitHubUser} user
   * @returns {Contributor}
   */
  const ensure = (user) => {
    const login = String(user.login).trim()
    const key = login.toLowerCase()
    const rawAvatar = user.avatarUrl ?? user.avatar_url ?? null
    const candidateAvatar = normalizeGitHubAvatarUrl(rawAvatar, login, 64)
    let entry = byLogin.get(key)
    if (!entry) {
      entry = {
        login,
        avatarUrl: candidateAvatar,
        commits: 0,
        prs: 0,
        completedIssues: 0,
        openIssues: 0,
        issues: 0,
        total: 0,
        score: 0,
      }
      byLogin.set(key, entry)
    } else if (!isCanonicalAvatarUrl(entry.avatarUrl) && isCanonicalAvatarUrl(candidateAvatar)) {
      entry.avatarUrl = candidateAvatar
    }
    return entry
  }

  for (const record of options.commitContributors ?? []) {
    if (!record || typeof record.contributions !== 'number' || record.contributions <= 0) continue
    if (isExcludedUser(record, excludeOptions)) continue
    const entry = ensure(record)
    entry.commits += Math.floor(record.contributions)
  }

  for (const item of items) {
    const kind = classifyContribution(item, excludeOptions)
    if (!kind || !item.user?.login) continue
    const entry = ensure(item.user)
    if (kind === 'pr') entry.prs += 1
    else if (kind === 'completed_issue') entry.completedIssues += 1
    else entry.openIssues += 1
  }

  /** @type {Contributor[]} */
  const list = []
  for (const entry of byLogin.values()) {
    entry.issues = entry.completedIssues + entry.openIssues
    entry.total = entry.commits + entry.prs + entry.issues
    entry.score = calculateContributionScore(entry)
    if (entry.score > 0) list.push(entry)
  }

  return list.sort(compareContributors)
}

/**
 * 转义双引号 HTML 属性值。
 *
 * @param {string} value
 * @returns {string}
 */
function escapeAttr(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * 渲染紧凑、GitHub 原生支持的头像墙 HTML（直连 avatars.githubusercontent.com，不使用第三方代理或内联样式）。
 *
 * @param {ReadonlyArray<{ login: string, avatarUrl?: string | null }>} contributors
 * @param {{ size?: number }} [options]
 * @returns {string}
 */
export function renderAvatarWall(contributors, options = {}) {
  const size = options.size ?? 32
  if (contributors.length === 0) return ''
  const fetchSize = size * 2
  const items = contributors.map((contributor) => {
    const { login } = contributor
    const encoded = encodeURIComponent(login)
    const label = escapeAttr(`@${login}`)
    const avatarSrc = escapeAttr(normalizeGitHubAvatarUrl(contributor.avatarUrl, login, fetchSize))
    return `  <a href="https://github.com/${encoded}" title="${label}"><img src="${avatarSrc}" width="${size}" height="${size}" alt="${label}"></a>`
  })
  return ['<p>', ...items, '</p>'].join('\n')
}

/**
 * 渲染插入在 README 标记区间内的完整贡献者区块。
 *
 * @param {ReadonlyArray<{ login: string, avatarUrl?: string | null }>} contributors
 * @param {'en' | 'zh-CN'} locale
 * @returns {string}
 */
export function renderContributorsBlock(contributors, locale) {
  const intro =
    locale === 'zh-CN'
      ? '感谢每一位帮助打磨 Kettu 的社区协作者——无论你在桌面端、iOS、Android、鸿蒙、自建中继，还是插件、工作流与主题等开源仓库提交 PR、Issue 或建议，都在共同塑造这款产品。'
      : 'Thank you to everyone helping shape Kettu — whether through merged pull requests or accepted bug reports, ideas, and feedback across Desktop, iOS, Android, HarmonyOS, Relay, Plugins, Workflows, and Themes.'
  const wall = renderAvatarWall(contributors, { size: 32 })
  const inner = wall ? `${intro}\n\n${wall}` : intro
  return `${START_MARKER}\n\n${inner}\n\n${END_MARKER}`
}

/**
 * 仅从 START_MARKER 与 END_MARKER 区间内提取已有贡献者登录名列表。
 *
 * @param {string} content
 * @returns {string[]}
 */
export function extractExistingContributorLogins(content) {
  const startIndex = content.indexOf(START_MARKER)
  const endIndex = content.indexOf(END_MARKER)
  if (startIndex === -1 || endIndex === -1 || endIndex <= startIndex) return []

  const section = content.slice(startIndex + START_MARKER.length, endIndex)
  /** @type {string[]} */
  const logins = []
  /** @type {Set<string>} */
  const seen = new Set()

  for (const match of section.matchAll(/<a\s+href="https:\/\/github\.com\/([^/"?#]+)"/gi)) {
    const raw = match[1]
    if (!raw) continue
    let decoded
    try {
      decoded = decodeURIComponent(raw)
    } catch {
      decoded = raw
    }
    const login = decoded.trim()
    if (!login) continue
    const key = login.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    logins.push(login)
  }

  return logins
}

/**
 * 统计 GitHub `/issues` 响应中的标准 Issue 与 PR 数量。
 *
 * @param {Iterable<GitHubIssueLike>} items
 * @returns {{ total: number, issues: number, pullRequests: number }}
 */
export function countApiItemKinds(items) {
  let total = 0
  let issues = 0
  let pullRequests = 0
  for (const item of items) {
    if (!item) continue
    total += 1
    if (item.pull_request != null) pullRequests += 1
    else issues += 1
  }
  return { total, issues, pullRequests }
}

/**
 * 防止 GitHub API 权限不足或返回空数据时误清空/大幅截断已有 README 贡献者墙。
 *
 * @param {{
 *   existingLogins: ReadonlyArray<string>
 *   nextContributors: ReadonlyArray<{ login: string }>
 *   items: Iterable<GitHubIssueLike>
 *   allowShrink?: boolean
 * }} input
 */
export function assertSafeContributorUpdate({
  existingLogins,
  nextContributors,
  items,
  allowShrink = false,
}) {
  if (existingLogins.length === 0) return

  const counts = countApiItemKinds(items)
  const nextKeys = new Set(nextContributors.map((c) => c.login.trim().toLowerCase()))
  const dropped = existingLogins.filter((login) => !nextKeys.has(login.trim().toLowerCase()))

  if (nextContributors.length === 0) {
    if (counts.total === 0) {
      throw new Error(
        `Refusing to clear ${existingLogins.length} existing contributors: GitHub API returned 0 items. Check authentication and repository access.`,
      )
    }
    if (counts.pullRequests > 0 && counts.issues === 0) {
      throw new Error(
        `Refusing to clear ${existingLogins.length} existing contributors: GitHub API returned ${counts.pullRequests} pull requests and 0 issues. Ensure GITHUB_TOKEN has "issues: read" permission.`,
      )
    }
    if (counts.issues > 0 && counts.pullRequests === 0) {
      throw new Error(
        `Refusing to clear ${existingLogins.length} existing contributors: GitHub API returned ${counts.issues} issues and 0 pull requests. Ensure GITHUB_TOKEN has "pull-requests: read" permission.`,
      )
    }
    throw new Error(
      `Refusing to clear ${existingLogins.length} existing contributors: aggregation produced 0 contributors from ${counts.total} API items.`,
    )
  }

  if (!allowShrink && dropped.length > 0) {
    if (counts.pullRequests > 0 && counts.issues === 0) {
      throw new Error(
        `Refusing to drop ${dropped.length} of ${existingLogins.length} existing contributors: GitHub API returned ${counts.pullRequests} pull requests and 0 issues. Ensure GITHUB_TOKEN has "issues: read" permission.`,
      )
    }
    if (counts.issues > 0 && counts.pullRequests === 0) {
      throw new Error(
        `Refusing to drop ${dropped.length} of ${existingLogins.length} existing contributors: GitHub API returned ${counts.issues} issues and 0 pull requests. Ensure GITHUB_TOKEN has "pull-requests: read" permission.`,
      )
    }
    if (existingLogins.length >= 4 && dropped.length >= Math.ceil(existingLogins.length / 2)) {
      throw new Error(
        `Refusing to drop ${dropped.length} of ${existingLogins.length} existing contributors (${nextContributors.length} remaining). Pass --allow-shrink if this removal is intentional.`,
      )
    }
  }
}

/**
 * 幂等插入或更新 README.md / README.zh-CN.md 中的贡献者墙区块。
 *
 * @param {string} content
 * @param {ReadonlyArray<{ login: string, avatarUrl?: string | null }>} contributors
 * @param {'en' | 'zh-CN'} locale
 * @returns {string}
 */
export function updateReadmeContent(content, contributors, locale) {
  const block = renderContributorsBlock(contributors, locale)
  const startIndex = content.indexOf(START_MARKER)
  const endIndex = content.indexOf(END_MARKER)

  if (startIndex !== -1 && endIndex !== -1 && endIndex > startIndex) {
    const before = content.slice(0, startIndex)
    const after = content.slice(endIndex + END_MARKER.length)
    return `${before}${block}${after}`
  }

  const heading = locale === 'zh-CN' ? '## 贡献者' : '## Contributors'
  const anchors =
    locale === 'zh-CN'
      ? ['\n## 社区与参与贡献\n', '\n## 反馈\n']
      : ['\n## Community & Contributing\n', '\n## Feedback\n']

  for (const anchor of anchors) {
    const index = content.indexOf(anchor)
    if (index !== -1) {
      const before = content.slice(0, index)
      const after = content.slice(index)
      return `${before}\n${heading}\n\n${block}\n${after}`
    }
  }

  throw new Error(
    `Could not locate Contributors markers or target anchor heading for locale "${locale}"`,
  )
}

/**
 * 从 git 提交标题中提取 PR 编号（例如 "(#2679)" 或 "Merge pull request #2679"）。
 *
 * @param {string} subject
 * @returns {number[]}
 */
export function extractPrNumbersFromSubject(subject) {
  /** @type {Set<number>} */
  const numbers = new Set()
  for (const match of subject.matchAll(/\(#(\d+)\)|Merge pull request #(\d+)\b/gi)) {
    const raw = match[1] ?? match[2]
    const num = Number(raw)
    if (Number.isSafeInteger(num) && num > 0) numbers.add(num)
  }
  return [...numbers]
}

/**
 * 从 PR 或提交正文中提取关闭/修复关联的 Issue 编号（如 "Closes #2675"）。
 *
 * @param {string} text
 * @param {string} [repo]
 * @returns {number[]}
 */
export function extractClosingIssueNumbers(text, repo = DEFAULT_REPO) {
  if (!text) return []
  const escapedRepo = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // 匹配 GitHub 关闭关键词后跟一个或多个同仓库 Issue 编号
  const clause = new RegExp(
    `\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\b\\s*:?\\s*((?:(?:${escapedRepo})?#\\d+(?:\\s*(?:,|and)\\s*)?)+)`,
    'gi',
  )
  const ref = new RegExp(`(?:${escapedRepo})?#(\\d+)`, 'gi')
  /** @type {Set<number>} */
  const numbers = new Set()
  for (const match of text.matchAll(clause)) {
    const group = match[1] ?? ''
    for (const item of group.matchAll(ref)) {
      const num = Number(item[1])
      if (Number.isSafeInteger(num) && num > 0) numbers.add(num)
    }
  }
  return [...numbers].sort((a, b) => a - b)
}

/**
 * 去掉常规提交前缀与末尾 PR 编号，生成干净的发布条目文案。
 *
 * @param {string} title
 * @returns {string}
 */
function cleanTitle(title) {
  return title
    .replace(/^[a-z]+(?:\([^)]+\))?!?:\s*/i, '')
    .replace(/\s*\(#\d+\)\s*$/, '')
    .trim()
}

/**
 * 格式化发布说明条目末尾的致谢后缀。
 *
 * @param {number[]} refs
 * @param {string[]} credits
 * @param {'en' | 'zh-CN'} locale
 * @returns {string}
 */
export function formatAttribution(refs, credits, locale) {
  const uniqueRefs = [...new Set(refs)].sort((a, b) => a - b)
  const refPart = uniqueRefs.map((n) => `#${n}`).join(', ')
  const mentionPart = credits.map((login) => `@${login}`).join(locale === 'zh-CN' ? '、' : ', ')
  if (refPart && mentionPart) {
    return locale === 'zh-CN'
      ? `(${refPart}，感谢 ${mentionPart})`
      : `(${refPart}, thanks ${mentionPart})`
  }
  if (refPart) return `(${refPart})`
  if (mentionPart) {
    return locale === 'zh-CN' ? `(感谢 ${mentionPart})` : `(thanks ${mentionPart})`
  }
  return ''
}

/**
 * Classifies a Conventional Commit PR/issue title into New, Improved, or Fixed.
 *
 * @param {string} title
 * @returns {'new' | 'improved' | 'fixed'}
 */
function classifyReleaseEntry(title) {
  const match = /^([a-z]+)(?:\([^)]+\))?!?:\s*/i.exec(title.trim())
  const type = match?.[1]?.toLowerCase() ?? ''
  if (type === 'feat') return 'new'
  if (type === 'fix' || type === 'bugfix' || type === 'hotfix') return 'fixed'
  return 'improved'
}

/**
 * Infers the product area label in EN and ZH from a Conventional Commit scope.
 *
 * @param {string} title
 * @returns {{ en: string, zh: string }}
 */
function inferReleaseArea(title) {
  const match = /^[a-z]+\(([^)]+)\)!?:\s*/i.exec(title.trim())
  const scopes = (match?.[1] ?? '')
    .split(/[,/\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)

  for (const scope of scopes) {
    if (
      scope === 'provider' ||
      scope === 'providers' ||
      scope === 'model-api' ||
      scope === 'bridge'
    ) {
      return { en: 'Model providers', zh: '模型服务商' }
    }
    if (
      scope === 'agent' ||
      scope === 'agents' ||
      scope === 'composer' ||
      scope === 'model-picker' ||
      scope === 'claude' ||
      scope === 'codex' ||
      scope === 'gemini' ||
      scope === 'opencode' ||
      scope === 'pi'
    ) {
      return { en: 'Agents', zh: '智能体' }
    }
    if (scope === 'settings' || scope === 'config' || scope === 'sync') {
      return { en: 'Settings', zh: '设置' }
    }
    if (
      scope === 'remote' ||
      scope === 'relay' ||
      scope === 'ssh' ||
      scope === 'daemon' ||
      scope === 'host' ||
      scope === 'hosts'
    ) {
      return { en: 'Remote', zh: '远程' }
    }
    if (scope === 'update' || scope === 'updates' || scope === 'updater' || scope === 'release') {
      return { en: 'Updates', zh: '更新' }
    }
    if (scope === 'harness' || scope === 'harnesses') {
      return { en: 'Harness', zh: 'Harness' }
    }
    if (
      scope === 'theme' ||
      scope === 'themes' ||
      scope === 'appearance' ||
      scope === 'onboarding' ||
      scope === 'tray'
    ) {
      return { en: 'Appearance', zh: '外观' }
    }
  }
  return { en: 'Area', zh: '区域' }
}

/**
 * Formats a structured release note bullet for one entry.
 *
 * @param {ReleaseEntry} entry
 * @param {'new' | 'improved' | 'fixed'} bucket
 * @param {'en' | 'zh-CN'} locale
 * @returns {string}
 */
function formatStructuredBullet(entry, bucket, locale) {
  const refs = entry.linkedIssues.length > 0 ? entry.linkedIssues : [entry.number]
  const suffix = formatAttribution(refs, entry.credits, locale)
  const area = inferReleaseArea(entry.title)
  const areaLabel = locale === 'zh-CN' ? area.zh : area.en
  const summary =
    cleanTitle(entry.title) ||
    (locale === 'zh-CN' ? `变更 #${entry.number}` : `Change #${entry.number}`)
  const body =
    bucket === 'fixed'
      ? summary
      : locale === 'zh-CN'
        ? `${summary}：<!-- 一句话说明 -->`
        : `${summary}: <!-- one sentence -->`
  return suffix ? `- **${areaLabel}** ${body} ${suffix}` : `- **${areaLabel}** ${body}`
}

/**
 * Renders a structured bilingual GitHub Release Notes draft matching the desktop release notes
 * dialog parser (`### Highlight` / `### New` / `### Improved` / `### Fixed` and Chinese
 * equivalents). Keeps `@login` credits inline so GitHub's native Contributors rail picks them up.
 *
 * @param {{
 *   entries: ReadonlyArray<ReleaseEntry>
 *   contributors?: ReadonlyArray<Contributor>
 * }} input
 * @returns {string}
 */
export function renderReleaseNotesTemplate({ entries }) {
  /** @type {{ new: ReleaseEntry[], improved: ReleaseEntry[], fixed: ReleaseEntry[] }} */
  const buckets = { new: [], improved: [], fixed: [] }
  for (const entry of entries) {
    buckets[classifyReleaseEntry(entry.title)].push(entry)
  }

  /** @param {'en' | 'zh-CN'} locale */
  const renderBlock = (locale) => {
    const zh = locale === 'zh-CN'
    /** @type {string[]} */
    const lines = [zh ? '## 中文' : '## What changed', '']

    if (buckets.new.length > 0 || entries.length === 0) {
      lines.push(
        zh ? '### 本次重点' : '### Highlight',
        zh
          ? '<!-- 可选：有值得单拎出来的重点时保留，小版本可删去此节；如有附图请同时上传 highlight-{zh,en}-{light,dark}.{png,webp} -->'
          : '<!-- Optional: keep for headline releases or remove for patch releases; upload highlight-{zh,en}-{light,dark}.{png,webp} if illustrated. -->',
        zh ? '**一句话标题**' : '**One-sentence title**',
        zh ? '一句话说明。' : 'One line of text.',
        '',
      )
    }

    /** @type {Array<['new' | 'improved' | 'fixed', string, string]>} */
    const specs = zh
      ? [
          ['new', '### 新功能', '- **模型服务商** 功能名称：一句话说明 (#123)'],
          ['improved', '### 改进', '- **智能体** 改进名称：一句话说明 (#124)'],
          ['fixed', '### 修复', '- **模型服务商** 一句话说明修好了什么 (#125)'],
        ]
      : [
          ['new', '### New', '- **Model API** Entry name: one sentence (#123)'],
          ['improved', '### Improved', '- **Agents** Entry name: one sentence (#124)'],
          [
            'fixed',
            '### Fixed',
            '- **Model API** One sentence describing what no longer goes wrong (#125)',
          ],
        ]

    for (const [bucket, heading, placeholder] of specs) {
      const list = buckets[bucket]
      if (entries.length > 0 && list.length === 0) continue
      lines.push(heading)
      if (list.length > 0) {
        for (const entry of list) {
          lines.push(formatStructuredBullet(entry, bucket, locale))
        }
      } else {
        lines.push(placeholder)
      }
      lines.push('')
    }

    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    return lines.join('\n')
  }

  return `${renderBlock('en')}\n\n${renderBlock('zh-CN')}\n`
}
