import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentId } from '@shared/agents'
import type { ConfigOption, StopReason, UserContent } from '@shared/thread'
import type { AgentManager } from '../agents'
import { Attachments } from '../attachments'
import type { OwnTitles, SessionOptions, SessionTarget } from '../connection'
import { Diagnostics } from '../diagnostics'
import type { Projects } from '../projects'
import type { ScratchFolders } from '../scratch'
import { SessionManager } from '../sessions'
import type { SessionEvents } from './deps'
import { returnedFile, sessionsFile } from '../storage'

const INLINE_IMAGE_PROMPT: UserContent[] = [
  { type: 'ref', ref: { kind: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
]

function makeBot(id: string, agentId: AgentId = 'codex') {
  return {
    id,
    name: 'Dev Bot',
    handle: 'devbot',
    description: '',
    avatar: { kind: 'preset' as const, preset: 'fox' as const, palette: 'fox' as const },
    agentId,
    model: null,
    effort: null,
    grants: [],
    limits: {
      maxConcurrent: 3,
      maxDaily: 50,
      timeLimitMinutes: 60 as const,
      maxUnattendedRounds: 10,
    },
    paused: false,
    mainSessionId: null,
    createdAt: 1,
    updatedAt: 1,
  }
}

describe('image-only first message session auto-titling (#7728)', () => {
  let tmpDir: string
  let projectDir: string
  const managers: SessionManager[] = []
  const attachmentStores: Attachments[] = []

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'kettu-image-only-title-'))
    projectDir = path.join(tmpDir, 'project')
    await mkdir(projectDir, { recursive: true })
  })

  afterEach(async () => {
    for (const manager of managers.splice(0)) {
      manager.shutdown()
      await manager.flush()
    }
    // Their records are written half a second after an attachment is added.
    await Promise.all(attachmentStores.splice(0).map((store) => store.flush()))
    await rm(tmpDir, { recursive: true, force: true })
  })

  function createHarness(
    options: {
      agentId?: AgentId
      ownTitles?: OwnTitles | null
      ownTitlesFor?: (sessionId: string) => OwnTitles | null | undefined
      sessionTitles?: boolean
      locale?: string
      sessionTitleConstraints?: string
      writtenTitle?: string
      holdWrite?: () => Promise<string>
      onPrompt?: (
        acpId: string,
        target: SessionTarget,
        turnIndex: number,
      ) => Promise<StopReason | void> | StopReason | void
      botChatAutoTitleEligible?: () => boolean
      onBotChatTitleChanged?: (
        sessionId: string,
        title: string,
        source: 'auto' | 'regenerate',
      ) => void
      attachments?: Attachments
    } = {},
  ) {
    const agentId = options.agentId ?? 'codex'
    let seq = 0
    let turnIndex = 0
    const targets = new Map<string, SessionTarget>()
    const configState: ConfigOption[] = [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'default',
        choices: [{ value: 'default', name: 'Default' }],
      },
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gpt-5-mini',
        choices: [{ value: 'gpt-5-mini', name: 'GPT-5 Mini' }],
      },
    ]
    const collect = vi.fn<(sessionId: string, prompt: string) => Promise<string[]>>(async () => {
      const title = options.holdWrite
        ? await options.holdWrite()
        : (options.writtenTitle ?? 'Auto Image Title')
      return [JSON.stringify({ '0': title })]
    })
    const prompt = vi.fn(async (acpId: string) => {
      const target = targets.get(acpId)
      const currentTurn = ++turnIndex
      const stopReason =
        (target && options.onPrompt ? await options.onPrompt(acpId, target, currentTurn) : null) ??
        'end_turn'
      return { stopReason, tokens: null, models: [] }
    })
    const connection = {
      isClosed: false,
      closed: new Promise<void>(() => {}),
      hiddenSessions: true,
      register: (id: string, target: SessionTarget) => {
        targets.set(id, target)
      },
      unregister: (id: string) => {
        targets.delete(id)
      },
      newSession: vi.fn(async (_cwd: string, sessionOptions?: SessionOptions) => ({
        sessionId: `${sessionOptions?.hidden ? 'hidden' : 'acp'}-${++seq}`,
        config: configState.map((option) => ({ ...option })),
        commands: [],
      })),
      setConfigOption: async (_sid: string, optionId: string, value: string | boolean) =>
        configState.map((option) =>
          option.id === optionId ? { ...option, value: String(value) } : { ...option },
        ),
      loadSession: async () => ({ config: configState.map((option) => ({ ...option })) }),
      resumeSession: async () => ({ config: configState.map((option) => ({ ...option })) }),
      prompt,
      collect,
      cancel: async () => {},
      closeSession: async () => {},
      removeHidden: async () => {},
      ...(options.ownTitlesFor ? { ownTitlesFor: options.ownTitlesFor } : {}),
    }
    const runtime = {
      agentId,
      kettu: false,
      init: {
        name: 'Test Agent',
        version: '1.0.0',
        capabilities: {
          loadSession: true,
          listSessions: false,
          resumeSession: true,
          closeSession: true,
          deleteSession: false,
          forkSession: false,
          forkAtMessage: false,
          ownTitles: options.ownTitles ?? null,
          logout: false,
          steering: false,
          mcpHttp: true,
          mcpSse: false,
          mcpStdio: true,
          prompt: { image: true, audio: false, embeddedContext: false },
        },
        authMethods: [],
        raw: null,
      },
      connection,
    }
    const file = sessionsFile(tmpDir, () => {})
    const sessions = new SessionManager({
      platform: 'win32',
      agents: {
        has: (id: AgentId) => id === agentId,
        ids: () => [agentId],
        isDisabled: () => false,
        assertEnabled: () => {},
        runningConfig: () => null,
        sessionsChanged: () => {},
        restoreConfig: (_agentId: string, config: unknown[]) => config,
        status: () => ({
          installed: true,
          enabled: true,
          capabilities: runtime.init.capabilities,
          limits: [],
        }),
        whileOpening: (_agentId: string, start: Promise<unknown>) => start,
        runtime: () => runtime,
        ensureReady: async () => runtime,
        name: () => 'Test Agent',
        signedIn: () => {},
        authRequired: () => {},
        hasContext: () => false,
        refreshLimits: async () => {},
      } as unknown as AgentManager,
      projects: {
        list: () => [],
        resolveDirectory: async (folder: string) => folder,
        add: async () => {},
      } as unknown as Projects,
      scratch: { contains: () => false } as unknown as ScratchFolders,
      file,
      returned: returnedFile(tmpDir, () => {}),
      portOpen: () => false,
      threads: null,
      reportsDir: path.join(tmpDir, 'reports'),
      diagnostics: new Diagnostics(),
      git: () => null,
      events: new Proxy({} as SessionEvents, { get: () => () => {} }),
      settings: () =>
        ({
          defaultAgent: agentId,
          sessionTitles: options.sessionTitles ?? true,
          lightModel: { mode: 'small' },
          locale: options.locale ?? 'en',
          sessionTitleConstraints: options.sessionTitleConstraints ?? '',
          startModes: {},
        }) as never,
      ...(options.botChatAutoTitleEligible
        ? { botChatAutoTitleEligible: options.botChatAutoTitleEligible }
        : {}),
      ...(options.onBotChatTitleChanged
        ? { onBotChatTitleChanged: options.onBotChatTitleChanged }
        : {}),
      ...(options.attachments ? { attachments: options.attachments } : {}),
    })
    managers.push(sessions)
    return { sessions, file, collect, prompt, targets }
  }

  it('defers auto-titling for an image-only first message until turn end and titles from assistant reply context', async () => {
    let finishFirstTurn!: () => void
    const constraint = '始终使用简体中文，12字以内'
    const h = createHarness({
      locale: 'en',
      sessionTitleConstraints: constraint,
      writtenTitle: '排查 Windows 更新错误',
      onPrompt: async (_acpId, target, turnIndex) => {
        if (turnIndex === 1) {
          await new Promise<void>((resolve) => {
            finishFirstTurn = resolve
          })
          target.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: 'a:1',
                  at: 10,
                  markdown:
                    'This screenshot shows Windows Update failing with error code 0x80070005 due to missing permissions.',
                  attachments: [],
                  streaming: false,
                },
              },
            ],
            effects: [],
          })
        } else {
          target.apply({
            patches: [
              {
                op: 'entry.add',
                entry: {
                  kind: 'agent',
                  id: 'a:2',
                  at: 20,
                  markdown: 'Follow-up steps applied.',
                  attachments: [],
                  streaming: false,
                },
              },
            ],
            effects: [],
          })
        }
      },
    })
    await h.sessions.load()

    const created = await h.sessions.create({
      agentId: 'codex',
      projectPath: projectDir,
      prompt: INLINE_IMAGE_PROMPT,
      language: 'zh-CN',
    })
    await vi.waitFor(() => expect(h.prompt).toHaveBeenCalledTimes(1))

    // Before the assistant answers the image, do not invoke the lightweight title model.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.collect).not.toHaveBeenCalled()
    expect(h.sessions.summary(created.id).title).toBeNull()

    finishFirstTurn()
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    await vi.waitFor(() =>
      expect(h.sessions.summary(created.id).title).toBe('排查 Windows 更新错误'),
    )
    expect(h.collect).toHaveBeenCalledTimes(1)
    const promptSent = h.collect.mock.calls[0]![1]
    expect(promptSent).toContain('User: [image]')
    expect(promptSent).toContain('0x80070005')
    expect(promptSent).toContain('Simplified Chinese (BCP 47 tag zh-CN)')
    expect(promptSent).toContain(JSON.stringify(constraint))

    await h.sessions.flush()
    const saved = (await h.file.load()).sessions.find((record) => record.id === created.id)
    expect(saved?.title).toBe('排查 Windows 更新错误')
    expect(saved?.titleSource).toBe('written')

    // Subsequent turns do not overwrite or re-trigger automatic titling.
    await h.sessions.queue(created.id, [{ type: 'text', text: 'Thanks, also check the logs' }])
    await vi.waitFor(() => expect(h.prompt).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    expect(h.collect).toHaveBeenCalledTimes(1)
    expect(h.sessions.summary(created.id).title).toBe('排查 Windows 更新错误')
  })

  it('skips auto-titling when the first image-only turn is cancelled or yields no reply, then titles on a later turn', async () => {
    const h = createHarness({
      writtenTitle: 'Diagnose screenshot error',
      onPrompt: (_acpId, target, turnIndex) => {
        if (turnIndex === 1) return 'cancelled'
        if (turnIndex === 2) {
          // Completed turn without any assistant text reply must not lock in a placeholder title.
          return 'end_turn'
        }
        target.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: 'a:3',
                at: 30,
                markdown: 'The screenshot shows a broken Vite import path in main.tsx.',
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
        return 'end_turn'
      },
    })
    await h.sessions.load()

    const created = await h.sessions.create({
      agentId: 'codex',
      projectPath: projectDir,
      prompt: INLINE_IMAGE_PROMPT,
    })
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.collect).not.toHaveBeenCalled()
    expect(h.sessions.summary(created.id).title).toBeNull()

    await h.sessions.queue(created.id, INLINE_IMAGE_PROMPT)
    await vi.waitFor(() => expect(h.prompt).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.collect).not.toHaveBeenCalled()
    expect(h.sessions.summary(created.id).title).toBeNull()

    await h.sessions.queue(created.id, INLINE_IMAGE_PROMPT)
    await vi.waitFor(() => expect(h.prompt).toHaveBeenCalledTimes(3))
    await vi.waitFor(() =>
      expect(h.sessions.summary(created.id).title).toBe('Diagnose screenshot error'),
    )
    expect(h.collect).toHaveBeenCalledTimes(1)
  })

  it('never overrides user-renamed titles before turn end or while post-turn titling is in flight, and respects sessionTitles=false', async () => {
    // 1. Renamed before turn 1 ends: never calls the lightweight model.
    let finishFirst!: () => void
    const hBefore = createHarness({
      writtenTitle: 'Should Not Run',
      onPrompt: async (_acpId, target) => {
        await new Promise<void>((resolve) => {
          finishFirst = resolve
        })
        target.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: 'a:1',
                at: 10,
                markdown: 'This image shows a stack trace in router.ts.',
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
      },
    })
    await hBefore.sessions.load()
    const sBefore = await hBefore.sessions.create({
      agentId: 'codex',
      projectPath: projectDir,
      prompt: INLINE_IMAGE_PROMPT,
    })
    await vi.waitFor(() => expect(hBefore.prompt).toHaveBeenCalledTimes(1))
    hBefore.sessions.rename(sBefore.id, 'User Named Before End')
    finishFirst()
    await vi.waitFor(() => expect(hBefore.sessions.summary(sBefore.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(hBefore.collect).not.toHaveBeenCalled()
    expect(hBefore.sessions.summary(sBefore.id).title).toBe('User Named Before End')

    // 2. Renamed while post-turn title generation is in flight: late title is discarded.
    let releaseTitle!: (title: string) => void
    const hFlight = createHarness({
      holdWrite: () => new Promise<string>((resolve) => (releaseTitle = resolve)),
      onPrompt: (_acpId, target) => {
        target.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: 'a:1',
                at: 10,
                markdown: 'This screenshot shows a CSS flex overflow bug.',
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
      },
    })
    await hFlight.sessions.load()
    const sFlight = await hFlight.sessions.create({
      agentId: 'codex',
      projectPath: projectDir,
      prompt: INLINE_IMAGE_PROMPT,
    })
    await vi.waitFor(() => expect(hFlight.collect).toHaveBeenCalledTimes(1))
    hFlight.sessions.rename(sFlight.id, 'User Named In Flight')
    releaseTitle('Late Auto Title')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(hFlight.sessions.summary(sFlight.id).title).toBe('User Named In Flight')
    hFlight.sessions.rename(sFlight.id, null)
    expect(hFlight.sessions.summary(sFlight.id).title).toBeNull()

    // 3. sessionTitles: false skips auto-titling altogether.
    const hOff = createHarness({
      sessionTitles: false,
      writtenTitle: 'Disabled Title',
      onPrompt: (_acpId, target) => {
        target.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: 'a:1',
                at: 10,
                markdown: 'This image shows a database schema.',
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
      },
    })
    await hOff.sessions.load()
    const sOff = await hOff.sessions.create({
      agentId: 'codex',
      projectPath: projectDir,
      prompt: INLINE_IMAGE_PROMPT,
    })
    await vi.waitFor(() => expect(hOff.sessions.summary(sOff.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(hOff.collect).not.toHaveBeenCalled()
    expect(hOff.sessions.summary(sOff.id).title).toBeNull()
  })

  it('handles per-session ownTitlesFor fallback and runtime titleFallback for image-only first messages', async () => {
    let nativeMode: OwnTitles | null = 'sent'
    const h = createHarness({
      agentId: 'claude-code',
      ownTitles: 'sent',
      ownTitlesFor: () => nativeMode,
      writtenTitle: 'Runtime Fallback Image Title',
      onPrompt: (_acpId, target) => {
        target.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: 'a:1',
                at: 10,
                markdown: 'This screenshot shows a custom gateway 400 unrecognized_model error.',
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
      },
    })
    await h.sessions.load()

    const created = await h.sessions.create({
      agentId: 'claude-code',
      projectPath: projectDir,
      prompt: INLINE_IMAGE_PROMPT,
    })
    await vi.waitFor(() => expect(h.sessions.summary(created.id).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    // While native ownTitlesFor reports 'sent', Kettu waits instead of racing native titling.
    expect(h.collect).not.toHaveBeenCalled()

    // When native titling fails at runtime and emits titleFallback, Kettu titles from turn context.
    nativeMode = null
    const target = [...h.targets.values()][0]!
    target.apply({ patches: [], effects: [{ kind: 'titleFallback' }] })
    await vi.waitFor(() =>
      expect(h.sessions.summary(created.id).title).toBe('Runtime Fallback Image Title'),
    )
    expect(h.collect).toHaveBeenCalledTimes(1)
    expect(h.collect.mock.calls[0]![1]).toContain('unrecognized_model')
  })

  it('auto-titles eligible bot_main personal chats for image-only first messages and ignores prior kettu turns', async () => {
    const synced: { sessionId: string; title: string; source: 'auto' | 'regenerate' }[] = []
    const h = createHarness({
      locale: 'zh-CN',
      writtenTitle: '分析部署拓扑截图',
      botChatAutoTitleEligible: () => true,
      onBotChatTitleChanged: (sessionId, title, source) => {
        synced.push({ sessionId, title, source })
      },
      onPrompt: (_acpId, target, turnIndex) => {
        target.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: `a:${turnIndex}`,
                at: turnIndex * 10,
                markdown:
                  turnIndex === 1
                    ? 'Acknowledged system report.'
                    : '这张架构图展示了多区域负载均衡与数据库主从拓扑。',
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
      },
    })
    await h.sessions.load()

    const { sessionId } = await h.sessions.createBotMainSession({
      bot: makeBot('bot-img', 'codex'),
      workspaceDir: projectDir,
      workspaceScoped: false,
      title: 'Dev Bot',
      mode: 'default',
      autoTitle: true,
    })

    // Prior internal kettu turn does not trigger auto-titling or pollute later context.
    await h.sessions.queue(
      sessionId,
      [{ type: 'text', text: '[System] Work report delivered' }],
      undefined,
      undefined,
      undefined,
      { kettu: true },
    )
    await vi.waitFor(() => expect(h.sessions.summary(sessionId).status).toBe('ready'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.collect).not.toHaveBeenCalled()
    expect(synced).toEqual([])

    // First real user image-only prompt triggers post-turn auto-titling and syncs back to Bot chat.
    await h.sessions.queue(sessionId, INLINE_IMAGE_PROMPT)
    await vi.waitFor(() => expect(h.sessions.summary(sessionId).title).toBe('分析部署拓扑截图'))
    expect(h.collect).toHaveBeenCalledTimes(1)
    expect(h.collect.mock.calls[0]![1]).toContain('多区域负载均衡')
    expect(h.collect.mock.calls[0]![1]).not.toContain('Work report delivered')
    expect(h.collect.mock.calls[0]![1]).not.toContain('Acknowledged system report')
    expect(synced).toEqual([{ sessionId, title: '分析部署拓扑截图', source: 'auto' }])
  })

  it('auto-titles an image attachment first message hydrated through the Attachments store', async () => {
    const attachments = new Attachments({
      userDataPath: path.join(tmpDir, 'user-data'),
      log: () => {},
    })
    attachmentStores.push(attachments)
    await attachments.load()
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
      'base64',
    )
    const attachment = await attachments.add(
      {
        name: 'Image 1',
        mimeType: 'image/png',
        bytes: pngBytes.buffer.slice(
          pngBytes.byteOffset,
          pngBytes.byteOffset + pngBytes.byteLength,
        ),
      },
      null,
    )

    const h = createHarness({
      attachments,
      writtenTitle: 'Resolve SQLite busy lock',
      onPrompt: (_acpId, target) => {
        target.apply({
          patches: [
            {
              op: 'entry.add',
              entry: {
                kind: 'agent',
                id: 'a:att',
                at: 15,
                markdown:
                  'The attached screenshot shows SQLITE_BUSY errors during concurrent migrations.',
                attachments: [],
                streaming: false,
              },
            },
          ],
          effects: [],
        })
      },
    })
    await h.sessions.load()

    const created = await h.sessions.create({
      agentId: 'codex',
      projectPath: projectDir,
      prompt: [{ type: 'ref', ref: { kind: 'attachment', attachment } }],
    })
    await vi.waitFor(() =>
      expect(h.sessions.summary(created.id).title).toBe('Resolve SQLite busy lock'),
    )
    expect(h.collect).toHaveBeenCalledTimes(1)
    expect(h.collect.mock.calls[0]![1]).toContain('User: [attached Image 1]')
    expect(h.collect.mock.calls[0]![1]).toContain('SQLITE_BUSY')
  })
})
