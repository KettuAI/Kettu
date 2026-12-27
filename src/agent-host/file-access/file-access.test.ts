import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ATTACHMENT_BYTES } from '@shared/attachments'
import {
  classifyProtectedPath,
  extractProtectedEpermFromTurn,
  FILE_ACCESS_POLL_MS,
  FILE_ACCESS_TOOL,
  FILE_ACCESS_WAIT_MS,
  isEpermText,
  type FileAccessStatus,
} from '@shared/file-access'
import type { ThreadEntry, ToolEntry } from '@shared/thread'
import type { Caller } from '../artifacts/tools'
import {
  copyFileToSessionAttachments,
  copyProtectedFileToDir,
  removeSessionAttachmentCopies,
  sanitizeCopyName,
  sessionAttachmentsDir,
} from './copy'
import { PRIMARY_FDA_PROBE_PATH, probeFullDiskAccess } from './probe'
import { consumeFileAccessReopen, saveFileAccessReopen } from './reopen'
import { FileAccessTools } from './service'
import { startAccessRecovery } from './start-recovery'

const CALLER: Caller = { sessionId: 'sess-1', project: '/Users/alice/dev/app' }
const HOME = '/Users/alice'

function makeToolEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    id: 'tool-1',
    kind: 'tool',
    toolKind: 'execute',
    title: 'Run cat',
    status: 'failed',
    content: [],
    locations: [],
    rawInput: undefined,
    permission: null,
    permissionResult: null,
    ...overrides,
  }
}

describe('protected-location and EPERM classifier', () => {
  it('matches POSIX EPERM text only and rejects EACCES / Permission denied', () => {
    expect(isEpermText('cat: /Users/alice/Library/Mail/V10: Operation not permitted')).toBe(true)
    expect(isEpermText('Error: EPERM: operation not permitted, open ...')).toBe(true)
    expect(isEpermText('[EPERM] cannot open file')).toBe(true)
    expect(isEpermText('{"code":"EPERM"}')).toBe(true)
    expect(isEpermText('failed to read file (os error 1)')).toBe(true)
    expect(isEpermText('[Errno 1] Operation not permitted')).toBe(true)

    expect(isEpermText('cat: /etc/secret: Permission denied')).toBe(false)
    expect(isEpermText('Error: EACCES: permission denied, open /tmp/locked')).toBe(false)
    expect(isEpermText('failed to read file (os error 13)')).toBe(false)
    expect(isEpermText('[Errno 13] Permission denied')).toBe(false)
    expect(isEpermText('No such file or directory')).toBe(false)
    expect(isEpermText('/Volumes/Work/worktrees/app 6f0c6c199 [fix/1234-wsl-fchmod-eperm]')).toBe(
      false,
    )
    expect(isEpermText('handles EPERM errors in fallback tests')).toBe(false)
    expect(isEpermText('const EPERM_RE = /foo/')).toBe(false)
  })

  it('classifies other app containers and group containers with readable app names and breadcrumbs', () => {
    const wechatPath =
      `${HOME}/Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files/` +
      'wxid_abc123456/msg/file/2026-12/strategy-config.txt'
    const wechat = classifyProtectedPath(wechatPath, HOME)
    expect(wechat).toMatchObject({
      name: 'strategy-config.txt',
      category: 'other_app',
      appName: 'WeChat',
      crumbs: ['msg', 'file', '2026-12'],
      isDirectory: false,
    })

    const unknownApp = classifyProtectedPath(
      `${HOME}/Library/Containers/com.example.vault/Data/Documents/secrets/keys.txt`,
      HOME,
    )
    expect(unknownApp).toMatchObject({
      name: 'keys.txt',
      category: 'other_app',
      appName: null,
      crumbs: ['secrets'],
    })

    const groupContainer = classifyProtectedPath(
      `${HOME}/Library/Group Containers/group.com.tencent.xinWeChat/msg/report.pdf`,
      HOME,
    )
    expect(groupContainer).toMatchObject({
      name: 'report.pdf',
      category: 'other_app',
      appName: 'WeChat',
      crumbs: ['msg'],
    })

    // Kettu's own containers are never flagged as other apps' protected locations.
    expect(
      classifyProtectedPath(`${HOME}/Library/Containers/sh.kettu.app/Data/a.txt`, HOME),
    ).toBeNull()
    expect(
      classifyProtectedPath(`${HOME}/Library/Group Containers/group.sh.kettu.app/Data/a.txt`, HOME),
    ).toBeNull()
  })

  it('classifies Desktop, Documents, Downloads, iCloud Drive, Volumes, Mail, Messages, and Safari', () => {
    expect(classifyProtectedPath('~/Desktop/notes.txt', HOME)?.category).toBe('desktop')
    expect(classifyProtectedPath(`${HOME}/Documents/plan.md`, HOME)?.category).toBe('documents')
    expect(classifyProtectedPath(`${HOME}/Downloads/invoice.pdf`, HOME)?.category).toBe('downloads')
    expect(
      classifyProtectedPath(
        `${HOME}/Library/Mobile Documents/com~apple~CloudDocs/Work/spec.md`,
        HOME,
      ),
    ).toMatchObject({
      category: 'icloud',
      name: 'spec.md',
      crumbs: ['Work'],
    })
    expect(classifyProtectedPath('/Volumes/BackupDisk/archive/2026.tar', HOME)).toMatchObject({
      category: 'volumes',
      name: '2026.tar',
      crumbs: ['BackupDisk', 'archive'],
    })
    expect(
      classifyProtectedPath(`${HOME}/Library/Mail/V10/MailData/Envelope Index`, HOME)?.category,
    ).toBe('mail')
    expect(classifyProtectedPath(`${HOME}/Library/Messages/chat.db`, HOME)?.category).toBe(
      'messages',
    )
    expect(classifyProtectedPath(`${HOME}/Library/Safari/Bookmarks.plist`, HOME)?.category).toBe(
      'safari',
    )

    // Regular project or temp paths are not macOS privacy-protected locations.
    expect(classifyProtectedPath(`${HOME}/Projects/app/src/index.ts`, HOME)).toBeNull()
    expect(classifyProtectedPath('/tmp/scratch.txt', HOME)).toBeNull()
  })

  it('extracts protected EPERM paths from the latest turn only and ignores EACCES or handled turns', () => {
    const userEntry: ThreadEntry = {
      id: 'u-1',
      kind: 'user',
      content: [{ type: 'text', text: 'Read my Safari bookmarks' }],
    }
    const epermTool = makeToolEntry({
      id: 't-1',
      title: `Run cat "${HOME}/Library/Safari/Bookmarks.plist"`,
      rawInput: JSON.stringify({ command: `cat "${HOME}/Library/Safari/Bookmarks.plist"` }),
      content: [
        {
          type: 'markdown',
          markdown: `cat: ${HOME}/Library/Safari/Bookmarks.plist: Operation not permitted`,
        },
      ],
    })
    expect(extractProtectedEpermFromTurn([userEntry, epermTool], HOME)).toEqual({
      paths: [`${HOME}/Library/Safari/Bookmarks.plist`],
      access: 'read',
      hasDirectory: false,
    })

    // EACCES must never trigger the fallback card.
    const eaccesTool = makeToolEntry({
      id: 't-2',
      title: `Run cat "${HOME}/Library/Safari/Bookmarks.plist"`,
      content: [
        {
          type: 'markdown',
          markdown: `cat: ${HOME}/Library/Safari/Bookmarks.plist: Permission denied`,
        },
      ],
    })
    expect(extractProtectedEpermFromTurn([userEntry, eaccesTool], HOME)).toBeNull()

    // Directory listing commands mark hasDirectory = true.
    const dirTool = makeToolEntry({
      id: 't-3',
      title: `Run ls "${HOME}/Library/Mail"`,
      rawInput: JSON.stringify({ command: `ls "${HOME}/Library/Mail"` }),
      content: [
        { type: 'markdown', markdown: `ls: ${HOME}/Library/Mail: Operation not permitted` },
      ],
    })
    expect(extractProtectedEpermFromTurn([userEntry, dirTool], HOME)).toEqual({
      paths: [`${HOME}/Library/Mail`],
      access: 'read',
      hasDirectory: true,
    })

    // If the turn already called request_file_access, no fallback card is produced.
    const calledTool = makeToolEntry({
      id: 't-4',
      title: `kettu: ${FILE_ACCESS_TOOL}`,
      status: 'completed',
    })
    expect(extractProtectedEpermFromTurn([userEntry, epermTool, calledTool], HOME)).toBeNull()
  })

  it('ignores succeeded tools and unrelated output lines, while still catching non-zero ACP execute failures', () => {
    const userEntry: ThreadEntry = {
      id: 'u-1',
      kind: 'user',
      content: [{ type: 'text', text: 'Check worktrees' }],
    }

    // Succeeded ACP shell command (`Command exited with code 0.`) listing /Volumes paths and a
    // branch name containing `eperm` must never trigger a fallback card.
    const worktreeListTool = makeToolEntry({
      id: 't-worktree',
      status: 'completed',
      toolKind: 'execute',
      title: 'git worktree list',
      rawInput: JSON.stringify({
        CommandLine: 'git -C /Volumes/Work/repos/app worktree list',
      }),
      content: [
        {
          type: 'markdown',
          markdown:
            'Created At: 2026-12-17T23:23:30+08:00\n' +
            'Completed At: 2026-12-17T23:23:31+08:00\n' +
            'Command exited with code 0.\n\n' +
            'Command output:\n' +
            '/Volumes/Work/repos/app 5b4b44177 [dev]\n' +
            '/Volumes/Work/worktrees/w1/app 6f0c6c199 [fix/1234-wsl-fchmod-eperm]\n',
        },
      ],
    })
    expect(extractProtectedEpermFromTurn([userEntry, worktreeListTool], HOME)).toBeNull()

    // Succeeded read of a source file under /Volumes mentioning `Operation not permitted` must be ignored.
    const readSourceTool = makeToolEntry({
      id: 't-read-source',
      status: 'completed',
      toolKind: 'read',
      title: 'Read /Volumes/Work/repos/app/src/shared/file-access.ts',
      rawInput: JSON.stringify({
        Path: '/Volumes/Work/repos/app/src/shared/file-access.ts',
      }),
      content: [
        {
          type: 'markdown',
          markdown: `cat: ${HOME}/Library/Mail/V10: Operation not permitted`,
        },
      ],
    })
    expect(extractProtectedEpermFromTurn([userEntry, readSourceTool], HOME)).toBeNull()

    // Succeeded execute tool without a non-zero exit code header (e.g. rg matching error text) is ignored.
    const searchCmdTool = makeToolEntry({
      id: 't-rg',
      status: 'completed',
      toolKind: 'execute',
      title: 'Run rg "Operation not permitted" /Volumes/Work/repos/app/src',
      content: [
        {
          type: 'markdown',
          markdown: `/Volumes/Work/repos/app/src/file.ts:1:Operation not permitted`,
        },
      ],
    })
    expect(extractProtectedEpermFromTurn([userEntry, searchCmdTool], HOME)).toBeNull()

    // Completed ACP execute tool whose header reports a non-zero exit code IS inspected.
    const acpFailedCmd = makeToolEntry({
      id: 't-acp-fail',
      status: 'completed',
      toolKind: 'execute',
      title: `cat "${HOME}/Library/Safari/Bookmarks.plist"`,
      rawInput: JSON.stringify({
        CommandLine: `cat "${HOME}/Library/Safari/Bookmarks.plist"`,
      }),
      content: [
        {
          type: 'markdown',
          markdown:
            'Created At: 2026-12-17T23:23:30+08:00\n' +
            'Completed At: 2026-12-17T23:23:31+08:00\n' +
            'Command exited with code 1.\n\n' +
            'Command output:\n' +
            '/Volumes/Work/repos/app\n' +
            `cat: ${HOME}/Library/Safari/Bookmarks.plist: Operation not permitted\n`,
        },
      ],
    })
    expect(extractProtectedEpermFromTurn([userEntry, acpFailedCmd], HOME)).toEqual({
      paths: [`${HOME}/Library/Safari/Bookmarks.plist`],
      access: 'read',
      hasDirectory: false,
    })

    // When an EPERM line names a non-protected path, unrelated /Volumes paths in command inputs are not flagged.
    const nonProtectedEperm = makeToolEntry({
      id: 't-tmp-eperm',
      status: 'failed',
      toolKind: 'execute',
      title: 'Run node /Volumes/Work/repos/app/script.mjs',
      rawInput: JSON.stringify({
        command: 'node /Volumes/Work/repos/app/script.mjs',
      }),
      content: [
        {
          type: 'markdown',
          markdown: "Error: EPERM: operation not permitted, fchmod '/tmp/locked-file'",
        },
      ],
    })
    expect(extractProtectedEpermFromTurn([userEntry, nonProtectedEperm], HOME)).toBeNull()

    // When the EPERM line omits the path, fall back to tool input paths including uppercase `Path`.
    const pathlessReadEperm = makeToolEntry({
      id: 't-pathless',
      status: 'failed',
      toolKind: 'read',
      title: 'Read file',
      rawInput: JSON.stringify({ Path: `${HOME}/Documents/plan.md` }),
      content: [{ type: 'markdown', markdown: 'failed to read file (os error 1)' }],
    })
    expect(extractProtectedEpermFromTurn([userEntry, pathlessReadEperm], HOME)).toEqual({
      paths: [`${HOME}/Documents/plan.md`],
      access: 'read',
      hasDirectory: false,
    })

    // Paths containing spaces on an EPERM error line are extracted intact without truncated prefixes.
    const spacedPathEperm = makeToolEntry({
      id: 't-spaced',
      status: 'failed',
      toolKind: 'execute',
      title: 'Run cat',
      content: [
        {
          type: 'markdown',
          markdown: `cat: ${HOME}/Documents/My Folder/report.txt: Operation not permitted`,
        },
      ],
    })
    expect(extractProtectedEpermFromTurn([userEntry, spacedPathEperm], HOME)).toEqual({
      paths: [`${HOME}/Documents/My Folder/report.txt`],
      access: 'read',
      hasDirectory: false,
    })
  })

  it('classifies write-intent and ambiguous execute EPERM failures as write to suppress read-only copy offers (#11400)', () => {
    const userEntry: ThreadEntry = {
      id: 'u-1',
      kind: 'user',
      content: [{ type: 'text', text: 'Run tests' }],
    }
    const logFile = `${HOME}/Documents/demo/logs/app.log`

    // Ambiguous test runner (`pytest`) failing to append a log must NOT default to read-only.
    const pytestFail = makeToolEntry({
      id: 't-pytest',
      toolKind: 'execute',
      status: 'completed',
      title: 'Run pytest',
      rawInput: JSON.stringify({ CommandLine: 'pytest' }),
      content: [
        {
          type: 'markdown',
          markdown: [
            'Command exited with code 4.',
            'Command output:',
            `PermissionError: [Errno 1] Operation not permitted: '${logFile}'`,
          ].join('\n'),
        },
      ],
    })
    expect(extractProtectedEpermFromTurn([userEntry, pytestFail], HOME)).toEqual({
      paths: [logFile],
      access: 'write',
      hasDirectory: false,
    })

    // Explicit write shell commands and output redirections classify as write.
    const writeCommands = [
      `echo hello >> "${logFile}"`,
      `cat /tmp/in.txt > "${logFile}"`,
      `touch "${logFile}"`,
      `sed -i '' 's/a/b/' "${logFile}"`,
      `cat "${logFile}" | tee "${HOME}/Documents/demo/copy.log"`,
      `find "${HOME}/Documents/demo" -delete`,
      `python3 run.py`,
      `git -C "${HOME}/Documents/demo" checkout -- .`,
    ]
    for (const [idx, command] of writeCommands.entries()) {
      const entry = makeToolEntry({
        id: `t-write-${idx}`,
        toolKind: 'execute',
        status: 'failed',
        title: `Run ${command}`,
        rawInput: JSON.stringify({ command }),
        content: [
          {
            type: 'markdown',
            markdown: `Error: EPERM: operation not permitted, open '${logFile}'`,
          },
        ],
      })
      expect(extractProtectedEpermFromTurn([userEntry, entry], HOME)?.access, command).toBe('write')
    }

    // Missing rawInput with an ambiguous title defaults to write rather than read-only.
    const ambiguousExecute = makeToolEntry({
      id: 't-ambiguous',
      toolKind: 'execute',
      status: 'failed',
      title: 'Run command',
      content: [
        {
          type: 'markdown',
          markdown: `PermissionError: [Errno 1] Operation not permitted: '${logFile}'`,
        },
      ],
    })
    expect(extractProtectedEpermFromTurn([userEntry, ambiguousExecute], HOME)).toEqual({
      paths: [logFile],
      access: 'write',
      hasDirectory: false,
    })

    // Write syscall hint in output overrides even a read-like wrapper title.
    const writeSyscallHint = makeToolEntry({
      id: 't-syscall',
      toolKind: 'execute',
      status: 'failed',
      title: 'Run cat',
      content: [
        {
          type: 'markdown',
          markdown: `Error: EPERM: operation not permitted, unlink '${logFile}'`,
        },
      ],
    })
    expect(extractProtectedEpermFromTurn([userEntry, writeSyscallHint], HOME)?.access).toBe('write')

    // Confirmed read-only commands (including harmless stderr redirects, pipelines, and shell -lc wrappers)
    // still preserve read access so single-file read copy remains available where appropriate.
    const readCommands = [
      `cat "${logFile}" 2>/dev/null`,
      `cat "${logFile}" | head -n 20`,
      `/bin/zsh -lc 'cat "${logFile}"'`,
      `sed -n '1,10p' "${logFile}"`,
      `rg "a > b" "${logFile}"`,
      `git -C "${HOME}/Documents/My Repo" status`,
    ]
    for (const [idx, command] of readCommands.entries()) {
      const entry = makeToolEntry({
        id: `t-read-${idx}`,
        toolKind: 'execute',
        status: 'failed',
        title: `Run ${command}`,
        rawInput: JSON.stringify({ command }),
        content: [
          {
            type: 'markdown',
            markdown: `cat: ${logFile}: Operation not permitted`,
          },
        ],
      })
      expect(extractProtectedEpermFromTurn([userEntry, entry], HOME)?.access, command).toBe('read')
    }
  })
})

describe('request_file_access MCP tool protocol', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('returns not_applicable on non-macOS platforms and on the macOS daemon', async () => {
    const asked = vi.fn(() => 'entry-1')
    const linuxTools = new FileAccessTools({
      platform: 'linux',
      isDesktopApp: true,
      homeDir: HOME,
      probeFullDiskAccess: vi.fn(async () => 'denied' as FileAccessStatus),
      asked,
      settled: vi.fn(),
    })
    const linuxRes = await linuxTools.call(CALLER, FILE_ACCESS_TOOL, {
      paths: [`${HOME}/Documents/a.txt`],
      access: 'read',
      reason: 'Read file',
    })
    expect(linuxRes.structuredContent).toMatchObject({
      status: 'not_applicable',
      reason: 'not_macos',
    })
    expect(asked).not.toHaveBeenCalled()

    const daemonTools = new FileAccessTools({
      platform: 'darwin',
      isDesktopApp: false,
      homeDir: HOME,
      probeFullDiskAccess: vi.fn(async () => 'denied' as FileAccessStatus),
      asked,
      settled: vi.fn(),
    })
    const daemonRes = await daemonTools.call(CALLER, FILE_ACCESS_TOOL, {
      paths: [`${HOME}/Documents/a.txt`],
      access: 'read',
      reason: 'Read file',
    })
    expect(daemonRes.structuredContent).toMatchObject({
      status: 'not_applicable',
      reason: 'daemon',
    })
    expect(asked).not.toHaveBeenCalled()
  })

  it('returns granted immediately without a card when Full Disk Access is already active', async () => {
    const asked = vi.fn(() => 'entry-1')
    const tools = new FileAccessTools({
      platform: 'darwin',
      isDesktopApp: true,
      homeDir: HOME,
      probeFullDiskAccess: vi.fn(async () => 'granted' as FileAccessStatus),
      asked,
      settled: vi.fn(),
    })
    const res = await tools.call(CALLER, FILE_ACCESS_TOOL, {
      paths: [`${HOME}/Library/Safari/Bookmarks.plist`],
      access: 'read',
      reason: 'Read bookmarks',
    })
    expect(res.structuredContent).toMatchObject({ status: 'granted' })
    expect(asked).not.toHaveBeenCalled()
  })

  it('polls every 1.5s and resolves granted once the fresh-child probe passes', async () => {
    let status: FileAccessStatus = 'denied'
    const probe = vi.fn(async () => status)
    const asked = vi.fn(() => 'fa-1')
    const settled = vi.fn()
    const tools = new FileAccessTools({
      platform: 'darwin',
      isDesktopApp: true,
      homeDir: HOME,
      probeFullDiskAccess: probe,
      isDirectory: async () => false,
      asked,
      settled,
    })

    const promise = tools.call(CALLER, FILE_ACCESS_TOOL, {
      paths: [`${HOME}/Library/Safari/Bookmarks.plist`],
      access: 'read',
      reason: 'Read bookmarks',
    })
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_POLL_MS)
    expect(probe).toHaveBeenCalledTimes(2)
    expect(settled).not.toHaveBeenCalled()

    status = 'granted'
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_POLL_MS)
    const result = await promise
    expect(result.structuredContent).toMatchObject({ status: 'granted' })
    expect(settled).toHaveBeenCalledWith(1, { outcome: 'granted' })

    // Polling stops once all pending requests settle.
    const countAfterSettle = probe.mock.calls.length
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_POLL_MS * 3)
    expect(probe).toHaveBeenCalledTimes(countAfterSettle)
  })

  it('resolves copied with the read-only copy path when the user picks a single file', async () => {
    let capturedRequestId = 0
    const settled = vi.fn()
    const tools = new FileAccessTools({
      platform: 'darwin',
      isDesktopApp: true,
      homeDir: HOME,
      probeFullDiskAccess: vi.fn(async () => 'denied' as FileAccessStatus),
      isDirectory: async () => false,
      asked: (_sessionId, requestId) => {
        capturedRequestId = requestId
        return 'fa-copy'
      },
      settled,
    })

    const promise = tools.call(CALLER, FILE_ACCESS_TOOL, {
      paths: [`${HOME}/Documents/config.txt`],
      access: 'read',
      reason: 'Read config',
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(capturedRequestId).toBe(1)

    const copied = [
      {
        originalPath: `${HOME}/Documents/config.txt`,
        copiedPath: '/tmp/kettu/attachments/sent/sessions/sess-1/abc123/config.txt',
        name: 'config.txt',
      },
    ]
    expect(tools.completeCopied(capturedRequestId, copied)).toBe(true)
    const result = await promise
    expect(result.structuredContent).toMatchObject({
      status: 'copied',
      path: copied[0]!.copiedPath,
      readOnly: true,
      copied,
    })
    expect(settled).toHaveBeenCalledWith(1, { outcome: 'copied', copied })
  })

  it('returns declined on timeout (5 min) and suppresses duplicate cards for the same path in the same turn', async () => {
    const asked = vi.fn(() => 'fa-timeout')
    const settled = vi.fn()
    const tools = new FileAccessTools({
      platform: 'darwin',
      isDesktopApp: true,
      homeDir: HOME,
      probeFullDiskAccess: vi.fn(async () => 'denied' as FileAccessStatus),
      isDirectory: async () => false,
      asked,
      settled,
    })

    const first = tools.call(CALLER, FILE_ACCESS_TOOL, {
      paths: [`${HOME}/Desktop/secret.txt`],
      access: 'read',
      reason: 'Read secret',
    })
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_WAIT_MS)
    const firstResult = await first
    expect(firstResult.structuredContent).toMatchObject({ status: 'declined' })
    expect(asked).toHaveBeenCalledTimes(1)

    // Same path again in the same turn returns declined immediately without posting a card.
    const secondResult = await tools.call(CALLER, FILE_ACCESS_TOOL, {
      paths: ['~/Desktop/secret.txt'],
      access: 'read',
      reason: 'Try again',
    })
    expect(secondResult.structuredContent).toMatchObject({
      status: 'declined',
      reason: 'previously_declined',
    })
    expect(asked).toHaveBeenCalledTimes(1)

    // Next turn clears per-turn declined memory so the agent can ask again if the user asks.
    tools.turnEnded(CALLER.sessionId)
    const third = tools.call(CALLER, FILE_ACCESS_TOOL, {
      paths: [`${HOME}/Desktop/secret.txt`],
      access: 'read',
      reason: 'User asked again in new turn',
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(asked).toHaveBeenCalledTimes(2)
    tools.decline(2)
    await third
  })

  it('treats stop, turn end, and abort signal as declined and tracks pending reopen items', async () => {
    const settled = vi.fn()
    const tools = new FileAccessTools({
      platform: 'darwin',
      isDesktopApp: true,
      homeDir: HOME,
      probeFullDiskAccess: vi.fn(async () => 'denied' as FileAccessStatus),
      isDirectory: async () => false,
      asked: (_sessionId, reqId) => `fa-${reqId}`,
      settled,
    })

    // 1) stopped()
    const p1 = tools.call(CALLER, FILE_ACCESS_TOOL, {
      paths: [`${HOME}/Library/Mail/a.eml`],
      access: 'read',
      reason: 'Read mail',
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(tools.pendingReopenItems()).toEqual([
      {
        sessionId: CALLER.sessionId,
        entryId: 'fa-1',
        paths: [`${HOME}/Library/Mail/a.eml`],
        access: 'read',
        source: 'tool',
      },
    ])
    tools.stopped(CALLER.sessionId)
    expect((await p1).structuredContent).toMatchObject({ status: 'declined' })
    expect(tools.pendingReopenItems()).toEqual([])

    // 2) turnEnded()
    const p2 = tools.call(CALLER, FILE_ACCESS_TOOL, {
      paths: [`${HOME}/Library/Mail/b.eml`],
      access: 'read',
      reason: 'Read mail 2',
    })
    await vi.advanceTimersByTimeAsync(0)
    tools.turnEnded(CALLER.sessionId)
    expect((await p2).structuredContent).toMatchObject({ status: 'declined' })

    // 3) AbortSignal
    const controller = new AbortController()
    const p3 = tools.call(
      CALLER,
      FILE_ACCESS_TOOL,
      {
        paths: [`${HOME}/Library/Mail/c.eml`],
        access: 'read',
        reason: 'Read mail 3',
      },
      controller.signal,
    )
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    expect((await p3).structuredContent).toMatchObject({ status: 'declined' })
  })

  it('returns declined immediately when signal aborts while isDirectory() is pending', async () => {
    let resolveDir!: (isDir: boolean) => void
    const isDirectory = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveDir = resolve
        }),
    )
    const probe = vi.fn(async () => 'denied' as FileAccessStatus)
    const asked = vi.fn(() => 'fa-1')
    const settled = vi.fn()
    const tools = new FileAccessTools({
      platform: 'darwin',
      isDesktopApp: true,
      homeDir: HOME,
      probeFullDiskAccess: probe,
      isDirectory,
      asked,
      settled,
    })

    const controller = new AbortController()
    const promise = tools.call(
      CALLER,
      FILE_ACCESS_TOOL,
      {
        paths: [`${HOME}/Library/Mail/pending.eml`],
        access: 'read',
        reason: 'Read mail',
      },
      controller.signal,
    )

    // Let initial FDA probe complete so call() is awaiting isDirectory().
    await vi.advanceTimersByTimeAsync(0)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(isDirectory).toHaveBeenCalledTimes(1)
    expect(asked).not.toHaveBeenCalled()

    // Abort while isDirectory() is still pending: must settle immediately without hanging.
    controller.abort()
    const result = await promise
    expect(result.structuredContent).toMatchObject({ status: 'declined' })
    expect(asked).not.toHaveBeenCalled()
    expect(settled).not.toHaveBeenCalled()
    expect(tools.pendingReopenItems()).toEqual([])
    expect(tools.decline(1)).toBe(false)

    // Even after isDirectory() eventually resolves and the 5-minute wait window elapses,
    // no card is posted, no wait is registered, and no TCC polling runs.
    resolveDir(false)
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_WAIT_MS + FILE_ACCESS_POLL_MS * 2)
    expect(asked).not.toHaveBeenCalled()
    expect(settled).not.toHaveBeenCalled()
    expect(probe).toHaveBeenCalledTimes(1)

    // Same when isDirectory() resolves right after signal.abort() in the same turn.
    let resolveDir2!: (isDir: boolean) => void
    const controller2 = new AbortController()
    const isDirectory2 = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveDir2 = resolve
        }),
    )
    const tools2 = new FileAccessTools({
      platform: 'darwin',
      isDesktopApp: true,
      homeDir: HOME,
      probeFullDiskAccess: probe,
      isDirectory: isDirectory2,
      asked,
      settled,
    })
    const promise2 = tools2.call(
      CALLER,
      FILE_ACCESS_TOOL,
      {
        paths: [`${HOME}/Library/Mail/resolving.eml`],
        access: 'read',
        reason: 'Read mail',
      },
      controller2.signal,
    )
    await vi.advanceTimersByTimeAsync(0)
    controller2.abort()
    resolveDir2(true)
    const result2 = await promise2
    expect(result2.structuredContent).toMatchObject({ status: 'declined' })
    expect(asked).not.toHaveBeenCalled()
    expect(settled).not.toHaveBeenCalled()
    expect(tools2.pendingReopenItems()).toEqual([])
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_WAIT_MS)
    expect(probe).toHaveBeenCalledTimes(2)
  })

  it('aborts cleanly before probe, during probe, during turn end, and on synchronous ask abort', async () => {
    // 1) Already aborted before call() starts: skips probe and isDirectory entirely.
    const probe1 = vi.fn(async () => 'denied' as FileAccessStatus)
    const isDir1 = vi.fn(async () => false)
    const asked1 = vi.fn(() => 'fa-1')
    const tools1 = new FileAccessTools({
      platform: 'darwin',
      isDesktopApp: true,
      homeDir: HOME,
      probeFullDiskAccess: probe1,
      isDirectory: isDir1,
      asked: asked1,
      settled: vi.fn(),
    })
    const alreadyAborted = new AbortController()
    alreadyAborted.abort()
    const r1 = await tools1.call(
      CALLER,
      FILE_ACCESS_TOOL,
      {
        paths: [`${HOME}/Documents/a.txt`],
        access: 'read',
        reason: 'Read file',
      },
      alreadyAborted.signal,
    )
    expect(r1.structuredContent).toMatchObject({ status: 'declined' })
    expect(probe1).not.toHaveBeenCalled()
    expect(isDir1).not.toHaveBeenCalled()
    expect(asked1).not.toHaveBeenCalled()

    // 2) Signal aborts while probeFullDiskAccess() is pending.
    let resolveProbe!: (status: FileAccessStatus) => void
    const probe2 = vi.fn(
      () =>
        new Promise<FileAccessStatus>((resolve) => {
          resolveProbe = resolve
        }),
    )
    const isDir2 = vi.fn(async () => false)
    const asked2 = vi.fn(() => 'fa-2')
    const tools2 = new FileAccessTools({
      platform: 'darwin',
      isDesktopApp: true,
      homeDir: HOME,
      probeFullDiskAccess: probe2,
      isDirectory: isDir2,
      asked: asked2,
      settled: vi.fn(),
    })
    const probeAbort = new AbortController()
    const p2 = tools2.call(
      CALLER,
      FILE_ACCESS_TOOL,
      {
        paths: [`${HOME}/Documents/b.txt`],
        access: 'read',
        reason: 'Read file',
      },
      probeAbort.signal,
    )
    expect(probe2).toHaveBeenCalledTimes(1)
    probeAbort.abort()
    const r2 = await p2
    expect(r2.structuredContent).toMatchObject({ status: 'declined' })
    resolveProbe('granted')
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_WAIT_MS)
    expect(isDir2).not.toHaveBeenCalled()
    expect(asked2).not.toHaveBeenCalled()
    expect(probe2).toHaveBeenCalledTimes(1)

    // 3) turnEnded() while isDirectory() is pending cancels without polluting next turn.
    let resolveDir3!: (isDir: boolean) => void
    const isDir3 = vi
      .fn<() => Promise<boolean>>()
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveDir3 = resolve
          }),
      )
      .mockResolvedValue(false)
    const asked3 = vi.fn((_sessionId, reqId: number) => `fa-${reqId}`)
    const tools3 = new FileAccessTools({
      platform: 'darwin',
      isDesktopApp: true,
      homeDir: HOME,
      probeFullDiskAccess: vi.fn(async () => 'denied' as FileAccessStatus),
      isDirectory: isDir3,
      asked: asked3,
      settled: vi.fn(),
    })
    const p3 = tools3.call(CALLER, FILE_ACCESS_TOOL, {
      paths: [`${HOME}/Documents/c.txt`],
      access: 'read',
      reason: 'Read file',
    })
    await vi.advanceTimersByTimeAsync(0)
    tools3.turnEnded(CALLER.sessionId)
    expect((await p3).structuredContent).toMatchObject({ status: 'declined' })
    resolveDir3(false)
    expect(asked3).not.toHaveBeenCalled()

    // Next turn for the same path must not be suppressed as previously_declined.
    const p3Next = tools3.call(CALLER, FILE_ACCESS_TOOL, {
      paths: [`${HOME}/Documents/c.txt`],
      access: 'read',
      reason: 'Read file next turn',
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(asked3).toHaveBeenCalledTimes(1)
    tools3.decline(1)
    await p3Next

    // 4) asked() synchronously aborting signal settles the card and starts no wait or polling.
    const askAbort = new AbortController()
    const probe4 = vi.fn(async () => 'denied' as FileAccessStatus)
    const settled4 = vi.fn()
    const tools4 = new FileAccessTools({
      platform: 'darwin',
      isDesktopApp: true,
      homeDir: HOME,
      probeFullDiskAccess: probe4,
      isDirectory: async () => false,
      asked: () => {
        askAbort.abort()
        return 'fa-sync-abort'
      },
      settled: settled4,
    })
    const r4 = await tools4.call(
      CALLER,
      FILE_ACCESS_TOOL,
      {
        paths: [`${HOME}/Documents/d.txt`],
        access: 'read',
        reason: 'Read file',
      },
      askAbort.signal,
    )
    expect(r4.structuredContent).toMatchObject({ status: 'declined' })
    expect(settled4).toHaveBeenCalledWith(1, { outcome: 'declined' })
    expect(tools4.pendingReopenItems()).toEqual([])
    await vi.advanceTimersByTimeAsync(FILE_ACCESS_WAIT_MS)
    expect(probe4).toHaveBeenCalledTimes(1)
  })
})

describe('session attachment copy confinement and size limits', () => {
  let tmpRoot = ''

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'kettu-fa-copy-'))
  })

  afterEach(async () => {
    if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true })
  })

  it('copies a file into the confined session attachment directory with read-only permissions', async () => {
    const userData = path.join(tmpRoot, 'userdata')
    const src = path.join(tmpRoot, 'strategy-config.txt')
    await writeFile(src, 'max_position = 0.20\n', 'utf8')

    const copied = await copyFileToSessionAttachments({
      sourcePath: src,
      userDataPath: userData,
      sessionId: 'sess-42',
      token: 'tok1234',
    })
    const expectedDir = sessionAttachmentsDir(userData, 'sess-42')
    expect(copied.name).toBe('strategy-config.txt')
    expect(
      copied.copiedPath.startsWith(
        `${await import('node:fs/promises').then((m) => m.realpath(expectedDir))}${path.sep}`,
      ),
    ).toBe(true)
    expect(await readFile(copied.copiedPath, 'utf8')).toBe('max_position = 0.20\n')
    const mode = (await lstat(copied.copiedPath)).mode & 0o777
    expect(mode).toBe(0o400)

    await removeSessionAttachmentCopies(userData, 'sess-42')
    await expect(lstat(copied.copiedPath)).rejects.toThrow()
  })

  it('rejects path-traversal session ids, directories, symlink destinations, and oversized files', async () => {
    const userData = path.join(tmpRoot, 'userdata')
    const src = path.join(tmpRoot, 'sample.bin')
    await writeFile(src, Buffer.alloc(1024, 0x41))

    // Traversal session id
    await expect(
      copyFileToSessionAttachments({
        sourcePath: src,
        userDataPath: userData,
        sessionId: '../escape',
      }),
    ).rejects.toThrow(/Invalid session id/i)

    // Directory instead of regular file
    await expect(
      copyFileToSessionAttachments({
        sourcePath: tmpRoot,
        userDataPath: userData,
        sessionId: 'sess-ok',
      }),
    ).rejects.toThrow(/regular file/i)

    // Oversized file (uses ATTACHMENT_BYTES by default; test with a small maxBytes boundary)
    expect(ATTACHMENT_BYTES).toBe(20 * 1024 * 1024)
    await expect(
      copyFileToSessionAttachments({
        sourcePath: src,
        userDataPath: userData,
        sessionId: 'sess-ok',
        maxBytes: 512,
      }),
    ).rejects.toThrow(/size limit/i)

    // Symlink at destination path is refused
    const first = await copyFileToSessionAttachments({
      sourcePath: src,
      userDataPath: userData,
      sessionId: 'sess-sym',
      token: 'fixedtok',
    })
    await rm(first.copiedPath, { force: true })
    const outside = path.join(tmpRoot, 'outside.txt')
    await writeFile(outside, 'keep', 'utf8')
    await symlink(outside, first.copiedPath)
    await expect(
      copyFileToSessionAttachments({
        sourcePath: src,
        userDataPath: userData,
        sessionId: 'sess-sym',
        token: 'fixedtok',
      }),
    ).rejects.toThrow(/symbolic link/i)
    expect(await readFile(outside, 'utf8')).toBe('keep')
  })

  it('sanitizes filenames and bounds copyProtectedFileToDir', async () => {
    expect(sanitizeCopyName('../../evil\u0000name.txt')).toBe('evilname.txt')
    expect(sanitizeCopyName('..')).toBe('file')

    const src = path.join(tmpRoot, 'note.txt')
    const dest = path.join(tmpRoot, 'sent')
    await writeFile(src, 'hello', 'utf8')
    const copied = await copyProtectedFileToDir({ sourcePath: src, destDir: dest, maxBytes: 16 })
    expect(copied.size).toBe(5)
    expect(await readFile(copied.copiedPath, 'utf8')).toBe('hello')
  })
})

describe('Full Disk Access probe and reopen manifest', () => {
  let tmpRoot = ''

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'kettu-fa-reopen-'))
  })

  afterEach(async () => {
    if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true })
  })

  it('probes TCC.db without ever touching ~/Library/Containers', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = []
    const granted = await probeFullDiskAccess({
      platform: 'darwin',
      homeDir: HOME,
      execFile: async (file, args) => {
        calls.push({ file, args })
        return { stdout: 'S', stderr: '' }
      },
    })
    expect(granted).toBe('granted')
    expect(calls).toEqual([{ file: '/usr/bin/head', args: ['-c', '1', PRIMARY_FDA_PROBE_PATH] }])

    // When primary TCC.db is missing, falls back to Mail/Safari — never ~/Library/Containers.
    const fallbackCalls: string[] = []
    const denied = await probeFullDiskAccess({
      platform: 'darwin',
      homeDir: HOME,
      execFile: async (_file, args) => {
        const target = args.at(-1) ?? ''
        fallbackCalls.push(target)
        if (target === PRIMARY_FDA_PROBE_PATH) {
          throw Object.assign(new Error('No such file or directory'), {
            stderr: 'No such file or directory',
          })
        }
        throw Object.assign(new Error('Operation not permitted'), {
          stderr: 'Operation not permitted',
        })
      },
    })
    expect(denied).toBe('denied')
    expect(fallbackCalls.some((p) => p.includes('/Containers'))).toBe(false)
    expect(fallbackCalls).toContain(`${HOME}/Library/Mail`)
  })

  it('atomically saves, consumes once, and rejects expired reopen records', async () => {
    const now = 1_700_000_000_000
    await saveFileAccessReopen(
      tmpRoot,
      [
        {
          sessionId: 'sess-1',
          entryId: 'fa-1',
          paths: [`${HOME}/Library/Mail/a.eml`],
          access: 'read',
          source: 'tool',
        },
      ],
      now,
    )
    const first = await consumeFileAccessReopen(tmpRoot, { now: now + 5_000 })
    expect(first?.items).toHaveLength(1)
    expect(first?.items[0]?.sessionId).toBe('sess-1')

    // One-shot: second consume returns null.
    expect(await consumeFileAccessReopen(tmpRoot, { now: now + 6_000 })).toBeNull()

    // Expired record (> 30 min) is discarded.
    await saveFileAccessReopen(
      tmpRoot,
      [
        {
          sessionId: 'sess-2',
          entryId: 'fa-2',
          paths: [`${HOME}/Library/Mail/b.eml`],
          access: 'read',
          source: 'tool',
        },
      ],
      now,
    )
    expect(await consumeFileAccessReopen(tmpRoot, { now: now + 31 * 60_000 })).toBeNull()
  })
})

describe('failed start recovery', () => {
  const LINKED =
    'Failed to start Antigravity: language server failed to start: open ' +
    '/Users/alice/.gemini/antigravity-cli/installation_id: operation not permitted'
  const links: Record<string, string> = {
    '/Users/alice/.gemini/antigravity-cli': '/Volumes/disk2/AntigravityCLI/data',
  }
  const recover = (
    error: string,
    status: FileAccessStatus,
    { grantedBefore = false, platform = 'darwin' as NodeJS.Platform } = {},
  ) => {
    const read = vi.fn(async (link: string) => {
      const target = links[link]
      if (target === undefined) throw new Error('EINVAL')
      return target
    })
    return startAccessRecovery(error, {
      platform,
      homeDir: HOME,
      readlink: read,
      status: async () => status,
      grantedBefore: () => grantedBefore,
    }).then((recovery) => ({ recovery, read }))
  }

  it('offers a restart when access is granted, or was earlier in this run', async () => {
    expect((await recover(LINKED, 'granted')).recovery).toBe('restart')
    expect((await recover(LINKED, 'denied', { grantedBefore: true })).recovery).toBe('restart')
    expect((await recover(LINKED, 'unknown', { grantedBefore: true })).recovery).toBe('restart')
  })

  it('offers the privacy settings only when access was never granted', async () => {
    const node = "EPERM: operation not permitted, scandir '/Users/alice/Documents/app'"
    expect((await recover(LINKED, 'denied')).recovery).toBe('settings')
    expect((await recover(node, 'denied')).recovery).toBe('settings')
    expect((await recover(LINKED, 'unknown')).recovery).toBeNull()
  })

  it('reads links on the way without touching the protected place', async () => {
    const { read } = await recover(LINKED, 'denied')
    expect(read.mock.calls.flat().some((link) => link.startsWith('/Volumes'))).toBe(false)
  })

  it('leaves other failures and platforms alone', async () => {
    const plain = 'open /Users/alice/.gemini/other/id: operation not permitted'
    const denied = 'open /Volumes/disk2/id: permission denied'
    expect((await recover(plain, 'granted')).recovery).toBeNull()
    expect((await recover(denied, 'granted')).recovery).toBeNull()
    expect((await recover('spawn EPERM', 'granted')).recovery).toBeNull()
    expect((await recover(LINKED, 'granted', { platform: 'linux' })).recovery).toBeNull()
  })

  it('finds an unquoted path with spaces', async () => {
    const spaced = 'open /Users/alice/Library/Mobile Documents/x/id: operation not permitted'
    expect((await recover(spaced, 'granted')).recovery).toBe('restart')
  })
})
