#!/usr/bin/env node
// @ts-check
// Offline performance diagnostic analyzer for Kettu problem report zips or local log folders.
// Usage:
//   node tools/perf/analyze-report.mjs <report.zip | logs-dir> [--since 1h|24h|30m] [--json]

import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import JSZip from 'jszip'

/**
 * @typedef {{
 *   summarizePerfLogs: (
 *     lines: Iterable<string>,
 *     options?: { from?: number; to?: number },
 *   ) => unknown
 *   formatPerfSummaryText: (summary: unknown) => string
 * }} PerfSummaryModule
 */

/** @type {PerfSummaryModule} */
const { formatPerfSummaryText, summarizePerfLogs } = await import(
  new URL('../../src/shared/log/perf-summary.ts', import.meta.url).href
)

const PERF_LOG_RE = /^perf-.+\.log$/

/** @param {string} raw */
function parseDurationMs(raw) {
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i.exec(raw.trim())
  if (!match) return null
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount < 0) return null
  const unit = match[2].toLowerCase()
  const scale =
    unit === 'ms'
      ? 1
      : unit === 's'
        ? 1_000
        : unit === 'm'
          ? 60_000
          : unit === 'h'
            ? 3_600_000
            : 86_400_000
  return Math.round(amount * scale)
}

/**
 * @param {string} zipPath
 * @returns {Promise<string[]>}
 */
async function readPerfLinesFromZip(zipPath) {
  const bytes = await readFile(zipPath)
  const zip = await JSZip.loadAsync(bytes)
  /** @type {string[]} */
  const lines = []
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue
    const base = path.basename(entry.name)
    if (!PERF_LOG_RE.test(base)) continue
    const text = await entry.async('string')
    for (const line of text.split('\n')) {
      if (line.trim().length > 0) lines.push(line)
    }
  }
  return lines
}

/**
 * @param {string} dirPath
 * @returns {Promise<string[]>}
 */
async function readPerfLinesFromDir(dirPath) {
  const names = await readdir(dirPath)
  const perfFiles = names.filter((name) => PERF_LOG_RE.test(name)).sort()
  /** @type {string[]} */
  const lines = []
  for (const name of perfFiles) {
    const text = await readFile(path.join(dirPath, name), 'utf8').catch(() => '')
    for (const line of text.split('\n')) {
      if (line.trim().length > 0) lines.push(line)
    }
  }
  return lines
}

function usage() {
  console.error(
    'Usage: node tools/perf/analyze-report.mjs <report.zip | logs-dir> [--since 30m|1h|24h] [--json]',
  )
}

async function main() {
  const args = process.argv.slice(2)
  /** @type {string | null} */
  let target = null
  /** @type {number | undefined} */
  let from
  let asJson = false

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--json') {
      asJson = true
    } else if (arg === '--since') {
      const value = args[++i]
      const duration = value ? parseDurationMs(value) : null
      if (duration === null) {
        console.error(`Invalid --since duration: ${String(value)}`)
        process.exit(2)
      }
      from = Date.now() - duration
    } else if (arg === '-h' || arg === '--help') {
      usage()
      process.exit(0)
    } else if (!arg.startsWith('-') && target === null) {
      target = arg
    } else {
      console.error(`Unknown argument: ${arg}`)
      usage()
      process.exit(2)
    }
  }

  if (!target) {
    usage()
    process.exit(2)
  }

  const info = await stat(target).catch(() => null)
  if (!info) {
    console.error(`Path not found: ${target}`)
    process.exit(1)
  }

  const lines = info.isDirectory()
    ? await readPerfLinesFromDir(target)
    : await readPerfLinesFromZip(target)

  const summary = summarizePerfLogs(lines, from !== undefined ? { from } : undefined)
  if (!summary) {
    console.error('No performance diagnostic records found in target.')
    process.exit(1)
  }

  if (asJson) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
  } else {
    process.stdout.write(formatPerfSummaryText(summary))
  }
}

void main()
