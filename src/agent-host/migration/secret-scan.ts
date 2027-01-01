// Secret scanning and credential path guards for external workbench migration (#3451)
// and future Unified Import Bot (#6809). Combines Kettu's memory secret detector with
// migration-specific token patterns and credential path rules.

import type { MigrationPlanV1, SkippedItem } from '@shared/migration-contract'
import { secretKind } from '@shared/secret-shapes'

interface MigrationSecretPattern {
  name: string
  regex: RegExp
}

const EXTRA_SECRET_PATTERNS: readonly MigrationSecretPattern[] = [
  { name: 'private-key-block', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: 'anthropic-api-key', regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'openai-api-key', regex: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{24,}\b/ },
  { name: 'github-pat', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: 'github-fine-grained-pat', regex: /\bgithub_pat_[A-Za-z0-9_]{24,}\b/ },
  { name: 'slack-token', regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/ },
  { name: 'aws-access-key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'google-api-key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'linear-api-key', regex: /\blin_api_[A-Za-z0-9]{24,}\b/ },
  { name: 'bearer-token', regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}\b/ },
  {
    name: 'generic-secret-assignment',
    regex:
      /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret)\s*[:=]\s*['"]?[A-Za-z0-9._~+/-]{16,}['"]?/i,
  },
]

const CREDENTIAL_SEGMENTS = new Set([
  'codex-accounts',
  'claude-accounts',
  'auth.json',
  'credentials.json',
  'tokens.json',
  'cookies',
  'keychain',
  '.env',
  '.npmrc',
  '.netrc',
])

/**
 * Returns a descriptive secret category when `text` appears to hold a credential, API key,
 * private key, or token; returns null when the text is clean.
 */
export function scanMigrationTextForSecrets(text: string): string | null {
  if (!text) return null
  const memoryMatch = secretKind(text)
  if (memoryMatch) return memoryMatch
  for (const pattern of EXTRA_SECRET_PATTERNS) {
    if (pattern.regex.test(text)) return pattern.name
  }
  return null
}

const BINARY_SAMPLE_BYTES = 8 * 1024

/**
 * Scans a file's bytes, whatever its name: anything not clearly binary is read as text. The caller
 * bounds the size. A NUL byte marks a file as binary, except in UTF-16 text, which starts with a
 * byte order mark.
 */
export function scanMigrationFileForSecrets(data: Buffer): string | null {
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    return scanMigrationTextForSecrets(data.toString('utf16le'))
  }
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    const even = Buffer.from(data.subarray(0, data.length - (data.length % 2)))
    return scanMigrationTextForSecrets(even.swap16().toString('utf16le'))
  }
  if (data.subarray(0, BINARY_SAMPLE_BYTES).includes(0)) return null
  return scanMigrationTextForSecrets(data.toString('utf8'))
}

/**
 * Returns true if `filePath` refers to an isolated auth directory, credential file, or key file
 * that must never be read or migrated.
 */
export function isMigrationCredentialPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase()
  const parts = normalized.split('/').filter(Boolean)
  for (const part of parts) {
    if (CREDENTIAL_SEGMENTS.has(part)) return true
    if (part.endsWith('.pem') || part.endsWith('.key') || part.endsWith('.p12')) return true
    if (part.startsWith('.env.')) return true
  }
  return false
}

/**
 * Defense-in-depth sanitizer run by Kettu over any validated `MigrationPlanV1` (from either
 * `kettu-migrate.mjs` or an offline folder): strips secret-flagged bot memories, redacts
 * secret-bearing role/transcript snippets, drops credential paths, and records every skipped item.
 */
export function sanitizeMigrationPlanSecrets(plan: MigrationPlanV1): MigrationPlanV1 {
  const skipped: SkippedItem[] = [...plan.skipped]
  const seenSkipKeys = new Set(
    skipped.map((item) => `${item.source}\0${item.category}\0${item.label}\0${item.path ?? ''}`),
  )
  const recordSkip = (item: SkippedItem): void => {
    const key = `${item.source}\0${item.category}\0${item.label}\0${item.path ?? ''}`
    if (seenSkipKeys.has(key)) return
    seenSkipKeys.add(key)
    skipped.push(item)
  }

  const bots = plan.bots.flatMap((bot) => {
    if (isMigrationCredentialPath(bot.sourcePath)) {
      recordSkip({
        source: bot.source,
        category: 'credential',
        label: bot.name,
        reason: 'Bot source path falls inside a restricted credential directory',
        path: bot.sourcePath,
      })
      return []
    }

    let roleMarkdown = bot.roleMarkdown
    const roleSecret = scanMigrationTextForSecrets(roleMarkdown)
    if (roleSecret) {
      recordSkip({
        source: bot.source,
        category: 'secret-memory',
        label: `${bot.name} (ROLE.md)`,
        reason: `Skipped role text containing suspected secret (${roleSecret})`,
        path: bot.sourcePath,
      })
      roleMarkdown = ''
    }

    const cleanMemories = bot.memories.filter((mem) => {
      if (isMigrationCredentialPath(mem.filename)) {
        recordSkip({
          source: bot.source,
          category: 'credential',
          label: `${bot.name}/${mem.filename}`,
          reason: 'Credential file excluded from migration',
          path: mem.filename,
        })
        return false
      }
      const match = scanMigrationTextForSecrets(mem.content)
      if (match) {
        recordSkip({
          source: bot.source,
          category: 'secret-memory',
          label: `${bot.name}/${mem.filename}`,
          reason: `Memory skipped because it contains suspected secret (${match})`,
          path: mem.filename,
        })
        return false
      }
      return true
    })

    return [
      {
        ...bot,
        roleMarkdown,
        memories: cleanMemories,
        // Always keep migrated routines paused.
        routines: bot.routines.map((routine) => ({ ...routine, enabled: false as const })),
      },
    ]
  })

  const sessions = plan.sessions.flatMap((session) => {
    if (isMigrationCredentialPath(session.cwd) || isMigrationCredentialPath(session.projectRoot)) {
      recordSkip({
        source: session.source,
        category: 'auth-home',
        label: session.title || session.dedupeKey,
        reason: 'Session references a restricted credential path',
        path: session.cwd,
      })
      return []
    }
    if (!session.transcript) return [session]
    let droppedTurn = false
    const cleanTranscript = session.transcript.filter((turn) => {
      const match = scanMigrationTextForSecrets(turn.text)
      if (match) {
        droppedTurn = true
        return false
      }
      return true
    })
    if (droppedTurn) {
      recordSkip({
        source: session.source,
        category: 'secret-memory',
        label: session.title || session.dedupeKey,
        reason: 'Removed transcript turn(s) containing suspected credentials',
      })
    }
    return [{ ...session, transcript: cleanTranscript }]
  })

  const repoInitScripts = plan.repoInitScripts
    .filter((script) => {
      if (isMigrationCredentialPath(script.filePath)) {
        recordSkip({
          source: script.source,
          category: 'credential',
          label: script.filename,
          reason: 'Credential file excluded from repo init scripts',
          path: script.filePath,
        })
        return false
      }
      const match = scanMigrationTextForSecrets(script.preview)
      if (match) {
        recordSkip({
          source: script.source,
          category: 'credential',
          label: script.filename,
          reason: `Init script preview skipped because it contains suspected secret (${match})`,
          path: script.filePath,
        })
        return false
      }
      return true
    })
    .map((script) => ({ ...script, defaultSelected: false as const }))

  return {
    ...plan,
    bots,
    sessions,
    repoInitScripts,
    skipped,
  }
}
