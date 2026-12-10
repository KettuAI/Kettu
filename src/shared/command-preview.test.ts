import { describe, expect, it } from 'vitest'
import {
  canExpandSshExecSettled,
  hasCommandText,
  singleLineCommandPreview,
} from './command-preview'

describe('singleLineCommandPreview', () => {
  it('keeps single-line commands intact while trimming surrounding whitespace', () => {
    expect(singleLineCommandPreview('  systemctl status nginx  ')).toBe('systemctl status nginx')
    expect(singleLineCommandPreview('ls -la /var/log')).toBe('ls -la /var/log')
  })

  it('collapses multiline brace blocks instead of leaving a lone opening brace', () => {
    const command = '{\n  echo "=== status ==="\n  systemctl is-active nginx\n} 2>&1'
    expect(singleLineCommandPreview(command)).toBe(
      '{ echo "=== status ===" systemctl is-active nginx } 2>&1',
    )
  })

  it('collapses CRLF, tabs, and leading blank lines into single spaces', () => {
    const command = '\r\n  \t(\r\n\t  cd /srv/app\r\n\t  docker compose ps\r\n  )\r\n'
    expect(singleLineCommandPreview(command)).toBe('( cd /srv/app docker compose ps )')
  })

  it('collapses multiline JSON fallback input into a readable single-line preview', () => {
    const raw = '{\n  "servers": ["prod-1"],\n  "command": "uname -a"\n}'
    expect(singleLineCommandPreview(raw)).toBe('{ "servers": ["prod-1"], "command": "uname -a" }')
  })

  it('returns an empty string for empty or whitespace-only input', () => {
    expect(singleLineCommandPreview('')).toBe('')
    expect(singleLineCommandPreview('   \n\t\r\n  ')).toBe('')
  })
})

describe('hasCommandText', () => {
  it('detects non-empty commands and rejects empty or whitespace-only values', () => {
    expect(hasCommandText('uptime')).toBe(true)
    expect(hasCommandText('\n  echo ok\n')).toBe(true)
    expect(hasCommandText('')).toBe(false)
    expect(hasCommandText('   \n\t  ')).toBe(false)
    expect(hasCommandText(null)).toBe(false)
    expect(hasCommandText(undefined)).toBe(false)
  })
})

describe('canExpandSshExecSettled', () => {
  it('allows expanding whenever command text exists, even with zero node outcomes', () => {
    expect(canExpandSshExecSettled('systemctl restart nginx', 0)).toBe(true)
    expect(canExpandSshExecSettled('{\n  echo a\n}', 0)).toBe(true)
    expect(canExpandSshExecSettled('uptime', 3)).toBe(true)
  })

  it('allows expanding when node outcomes exist even if command text is empty', () => {
    expect(canExpandSshExecSettled('', 1)).toBe(true)
    expect(canExpandSshExecSettled('   ', 2)).toBe(true)
  })

  it('disallows expanding only when both command text and node outcomes are absent', () => {
    expect(canExpandSshExecSettled('', 0)).toBe(false)
    expect(canExpandSshExecSettled('  \n\t ', 0)).toBe(false)
    expect(canExpandSshExecSettled(null, 0)).toBe(false)
    expect(canExpandSshExecSettled(undefined, 0)).toBe(false)
  })
})
