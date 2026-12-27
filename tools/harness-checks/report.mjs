// Opens one issue for each harness version, or version of a harness's preferred interface, whose
// check failed twice in a row, and optionally for lag/drift/advisory findings from
// `harness-drift.json`, unless an issue of the same title exists, open or closed. A run that
// could not open one tries again in the next run.
//
//   node tools/harness-checks/report.mjs <harness-checks.json> [--dry-run]
//   node tools/harness-checks/report.mjs --drift <harness-drift.json> [--dry-run]
//
// Needs GH_TOKEN and GH_REPO; with --dry-run it only says what it would open.

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { parseArgs, promisify } from 'node:util'
import { driftIssueSpecs, isDuplicateIssue } from './drift-logic.mjs'

const run = promisify(execFile)

const NAMES = {
  'claude-code': 'Claude Agent SDK',
  codex: 'Codex',
  deepseek: 'DeepSeek Harness',
  'qoder-cn': 'Qoder CN',
  muse: 'Muse Code',
}

/** The preferred interfaces, whose failures send a version back to the harness's other protocol. */
const INTERFACES = {
  'opencode-server': 'OpenCode server',
  'cline-sdk': 'Cline SDK',
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'dry-run': { type: 'boolean', default: false },
    drift: { type: 'string' },
    'min-advisory-failures': { type: 'string', default: '2' },
  },
})
const [file] = positionals
const driftFile = values.drift
if (!file && !driftFile) {
  throw new Error(
    'Usage: report.mjs [<harness-checks.json>] [--drift <harness-drift.json>] [--dry-run]',
  )
}
const minAdvisoryFailures = Number(values['min-advisory-failures'])
if (!Number.isInteger(minAdvisoryFailures) || minAdvisoryFailures < 1) {
  throw new Error(`Invalid --min-advisory-failures value: ${values['min-advisory-failures']}`)
}

const repo = process.env.GH_REPO
if (!values['dry-run'] && !repo) throw new Error('GH_REPO names no repository')

const runUrl =
  process.env.GITHUB_RUN_ID && process.env.GITHUB_REPOSITORY
    ? `${process.env.GITHUB_SERVER_URL ?? 'https://github.com'}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : null

const specs = []

if (file) {
  const data = JSON.parse(await readFile(file, 'utf8'))
  // A run from before the preferred interfaces were checked has none of theirs.
  const all = [...(data.results ?? []), ...(data.interfaces ?? [])]
  for (const result of all.filter((entry) => entry.status === 'fail' && entry.failures >= 2)) {
    specs.push({
      title: `Harness check fails: ${subjectOf(result)} ${result.version}`,
      openPrefix: null,
      type: 'Bug',
      body: bodyOf(result),
    })
  }
}

if (driftFile) {
  const driftData = JSON.parse(await readFile(driftFile, 'utf8'))
  for (const entry of driftData.advisory ?? []) {
    if (entry.status === 'fail' && (entry.failures ?? 0) < minAdvisoryFailures) {
      console.log(
        `Advisory waiting for ${minAdvisoryFailures} consecutive failures (${entry.failures}/${minAdvisoryFailures}): ${entry.name} (${entry.kind})`,
      )
    }
  }
  specs.push(...driftIssueSpecs(driftData, { runUrl, minAdvisoryFailures }))
}

let failed = 0
for (const spec of specs) {
  try {
    if (await exists(spec)) {
      console.log(`Already filed: ${spec.title}`)
      continue
    }
    if (values['dry-run']) {
      console.log(`Would open (${spec.type}): ${spec.title}\n${spec.body}`)
      continue
    }
    console.log(`Opened ${await open(spec.title, spec.body, spec.type)}`)
  } catch (error) {
    failed++
    console.error(`Could not file ${spec.title}: ${error.message}`)
  }
}
if (failed > 0) process.exitCode = 1

async function exists(spec) {
  if (!repo) return false
  const exact = await searchIssues(spec.title, 'all')
  if (isDuplicateIssue(spec, exact)) return true
  if (spec.openPrefix) {
    const openMatches = await searchIssues(spec.openPrefix, 'open')
    if (isDuplicateIssue(spec, openMatches)) return true
  }
  return false
}

async function searchIssues(phrase, state) {
  const { stdout } = await gh([
    'issue',
    'list',
    '--repo',
    repo,
    '--state',
    state,
    '--search',
    `"${phrase.replaceAll('"', '\\"')}" in:title`,
    '--limit',
    '20',
    '--json',
    'title,state',
  ])
  return JSON.parse(stdout)
}

function subjectOf(result) {
  if (result.protocol) return INTERFACES[result.protocol] ?? `${result.harness} ${result.protocol}`
  return NAMES[result.harness] ?? result.harness
}

function bodyOf(result) {
  const lines = [
    `The harness check failed for ${subjectOf(result)} ${result.version} ` +
      `${result.failures} times in a row, at the \`${result.step}\` step. ` +
      `It was published ${result.publishedAt} and last checked ${result.checkedAt}` +
      (runUrl ? ` in ${runUrl}.` : '.') +
      (result.protocol ? ' Its sessions go back to the harness’s other protocol.' : ''),
    '',
    'The end of its log:',
    '',
    '```text',
    result.log.replaceAll('```', "'''").trimEnd(),
    '```',
  ]
  return `${lines.join('\n')}\n`
}

async function open(title, body, type = 'Bug') {
  const fields = ['-f', `title=${title}`, '-f', `body=${body}`]
  const path = `repos/${repo}/issues`
  try {
    const { stdout } = await gh(['api', path, ...fields, '-f', `type=${type}`, '--jq', '.html_url'])
    return stdout.trim()
  } catch (error) {
    // A token that may not set issue types still files the issue, without one.
    if (!/type/i.test(error.stderr ?? '')) throw error
    console.error(`The issue type was refused (${error.stderr.trim()}); filing without it`)
    const { stdout } = await gh(['api', path, ...fields, '--jq', '.html_url'])
    return stdout.trim()
  }
}

function gh(args) {
  return run('gh', args, { maxBuffer: 16 * 1024 * 1024 })
}
