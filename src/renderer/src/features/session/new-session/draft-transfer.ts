// 新建会话在同一个输入框内切换电脑、项目、「不属于项目」或源码目录时的草稿迁移逻辑：
// - 当前输入框为空时直接切换到目标草稿，不覆盖目标已有内容；
// - 当前输入框非空且目标为空时，将草稿完整迁移到新目标并清空原目标；
// - 目标已有不同草稿时，保留当前输入留在输入框继续编辑，同时将目标原有草稿自动存入
//   Prompt Stash（草稿箱）并支持一键互换；若用户只是连续切换顺路经过该目标，离开时自动
//   将原草稿归位，做到零覆盖、零丢失、零残留。

import {
  rebaseSessionMentions,
  referencedSessionMentions,
  restoreWithheldSessionMentions,
  toClientHostId,
  withholdSessionMentions,
  type SessionMentionRef,
  type WithheldSessionMentions,
} from '@shared/bot-session-mentions'
import { browserAnnotationKey } from '@shared/browser'
import type { Project } from '@shared/agent-host'
import { resolveBotHomeHost } from '@shared/new-session-targets'
import type { ToastId } from '@renderer/components/affect/toaster'
import { dismissToast, toast } from '@renderer/components/ui/toast'
import { newSessionPane, newSessionView, type PaneView } from '@renderer/features/split/layout'
import { newSessionFolder, newSessionProject } from '@renderer/features/split/new-session-project'
import { attachmentHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import {
  setDraftAttachments,
  useAttachmentsStore,
  type DraftAttachment,
} from '@renderer/stores/attachments'
import { useBotsStore } from '@renderer/stores/bots'
import { useProjectsStore } from '@renderer/stores/projects'
import {
  partitionAttachmentsForHost,
  stashPrompt,
  takeStashedPrompt,
  type StashedPrompt,
  type StashedPromptInput,
} from '@renderer/stores/prompt-stash'
import { chooseNewSessionHost, sessionsShown, useViewStore } from '@renderer/stores/view'
import {
  setDraftArtifactAttachments,
  type AttachedArtifact,
} from '../composer/artifact-attachments'
import {
  releaseUnusedSavedAttachments,
  restoreSavedAttachments,
  savedAttachmentsOf,
} from '../composer/attachments'
import { setDraftBrowserAnnotations } from '../composer/browser-annotations'
import { setDraftDelegateTarget } from '../composer/delegation'
import {
  rebaseHostMentions,
  referencedHostMentions,
  type HostMentionRef,
} from '@shared/host-mentions'
import {
  rebaseModelMentions,
  referencedModelMentions,
  type ModelMentionRef,
} from '@shared/model-mentions'
import { referencedDraftQuotes, setDraftQuotes } from '../composer/draft-quotes'
import { setDraftHostMentions } from '../composer/host-mentions'
import { setDraftModelMentions } from '../composer/model-mentions'
import {
  clearDraft,
  flushDraft,
  hasMessage,
  NEW_SESSION_DRAFT,
  newSessionDraftId,
  readDraft,
  readDraftArtifacts,
  readDraftAttachments,
  readDraftBrowserAnnotations,
  readDraftHostMentions,
  readDraftMentions,
  readDraftModelMentions,
  readDraftQuotes,
  readDraftSessionMentions,
  writeDraft,
  writeDraftAttachments,
  type DraftQuote,
  type SavedAttachment,
} from '../composer/drafts'
import { normalizeLineBreaks } from '../composer/editor-selection'
import { setDraftMentions } from '../composer/plugin-mentions'
import { moveReturnedMessages } from '../composer/returned-messages'
import {
  composerHostPerspective,
  setDraftSessionMentions,
  ungrantedSessionMentionIds,
} from '../composer/session-mentions'

/**
 * References taken out of a draft when it moved to a Bot that is not granted them, by that draft's
 * key. They go back in when the draft leaves the Bot, and are checked again if it goes to another.
 */
const withheldByDraft = new Map<string, WithheldSessionMentions>()

/** 记录一次因目标冲突被临时移入草稿箱的原目标草稿，用于连续切换顺路离开时自动归位。 */
export interface DisplacedTargetDraft {
  targetDraftKey: string
  targetHostId: string | null
  stashEntryId: string
  toastId: ToastId | null
}

/** 预测的新建会话草稿目标标识与归属主机。 */
export interface NewSessionDraftTargetInfo {
  draftKey: string
  hostId: string | null
}

/** 对应 `chooseNewSessionProject` / `chooseNewSessionHost` / `chooseNewSessionBot` 的目标变更描述。 */
export interface NewSessionTargetChange {
  hostId: string | null
  noProject: boolean
  projectPath: string | null
  botId?: string | null
}

export interface TransferNewSessionDraftParams {
  fromDraftKey: string
  fromHostId: string | null
  toDraftKey: string
  toHostId: string | null
  /** The Bot the draft moves to: session references it is not granted stay behind. */
  toBotId?: string | null
  /** 编辑器中尚未防抖落盘的实时文本；省略时从草稿存储读取。 */
  liveText?: string
  /** 上一次切换顺路暂存的目标草稿记录，用于在当前目标腾空后自动归位。 */
  displaced?: DisplacedTargetDraft | null
}

export interface TransferNewSessionDraftResult {
  /** 是否执行了草稿向新目标的迁移。 */
  transferred: boolean
  /** 迁移后需要继续跟踪的顺路暂存记录（若无则为 null）。 */
  displaced: DisplacedTargetDraft | null
  /** 若目标已有不同草稿并已自动暂存，记录新生成的草稿箱条目 ID。 */
  stashedTargetEntryId: string | null
  /** 目标草稿是否已成功写入本地持久化存储（false 表示仅暂存于本次会话内存）。 */
  stashedTargetPersisted: boolean
  /** 跨电脑切换时因主机不兼容而未能带入目标的附件/产物数量。 */
  skippedOtherHostCount: number
  /** 为 true 时表示原草稿仅有跨电脑不兼容项、无可迁移内容，因此已完整保留在原草稿。 */
  keptInOriginForOtherHost: boolean
  /** The session references removed because the target Bot is not granted them. */
  withheldMentions: WithheldSessionMentions | null
}

interface FullDraftSnapshot {
  text: string
  /** 若该草稿已载入内存附件 store，保留含 adding/failed 状态在内的完整列表；否则为 null。 */
  liveAttachments: DraftAttachment[] | null
  savedAttachments: SavedAttachment[]
  artifacts: AttachedArtifact[]
  mentions: ReturnType<typeof readDraftMentions>
  quotes: DraftQuote[]
  sessionMentions: SessionMentionRef[]
  modelMentions: ModelMentionRef[]
  hostMentions: HostMentionRef[]
  browserAnnotations: ReturnType<typeof readDraftBrowserAnnotations>
  hasContent: boolean
}

function visibleArtifacts(items: readonly AttachedArtifact[]): AttachedArtifact[] {
  const { hidden } = useArtifactsStore.getState()
  if (hidden.size === 0) return [...items]
  return items.filter((item) => !hidden.has(item.id))
}

/** 读取某个草稿 key 的完整快照（兼顾内存 store 与 localStorage 持久化内容）。 */
function readFullDraftSnapshot(draftKey: string, liveText?: string): FullDraftSnapshot {
  const text = normalizeLineBreaks(liveText !== undefined ? liveText : readDraft(draftKey))
  const { byDraft } = useAttachmentsStore.getState()
  const hasLiveAttachments = draftKey in byDraft
  const liveAttachments = hasLiveAttachments ? [...byDraft[draftKey]!] : null
  const savedAttachments = liveAttachments
    ? savedAttachmentsOf(liveAttachments)
    : readDraftAttachments(draftKey)
  const artifacts = visibleArtifacts(readDraftArtifacts(draftKey))
  const mentions = readDraftMentions(draftKey)
  const quotes = referencedDraftQuotes(text, readDraftQuotes(draftKey))
  const sessionMentions = referencedSessionMentions(text, readDraftSessionMentions(draftKey))
  const modelMentions = referencedModelMentions(text, readDraftModelMentions(draftKey))
  const hostMentions = referencedHostMentions(text, readDraftHostMentions(draftKey))
  const browserAnnotations = readDraftBrowserAnnotations(draftKey)
  const effectiveAttachments = liveAttachments ?? savedAttachments
  return {
    text,
    liveAttachments,
    savedAttachments,
    artifacts,
    mentions,
    quotes,
    sessionMentions,
    modelMentions,
    hostMentions,
    browserAnnotations,
    hasContent: hasMessage(text, effectiveAttachments, artifacts, browserAnnotations),
  }
}

function toStashInput(snapshot: {
  text: string
  savedAttachments: readonly SavedAttachment[]
  mentions: readonly ReturnType<typeof readDraftMentions>[number][]
  quotes: readonly DraftQuote[]
  sessionMentions?: readonly SessionMentionRef[]
  modelMentions?: readonly ModelMentionRef[]
  hostMentions?: readonly HostMentionRef[]
  artifacts: readonly AttachedArtifact[]
  browserAnnotations: readonly ReturnType<typeof readDraftBrowserAnnotations>[number][]
}): StashedPromptInput {
  return {
    text: snapshot.text,
    attachments: snapshot.savedAttachments,
    mentions: snapshot.mentions,
    quotes: referencedDraftQuotes(snapshot.text, snapshot.quotes),
    sessionMentions: referencedSessionMentions(snapshot.text, snapshot.sessionMentions ?? []),
    modelMentions: referencedModelMentions(snapshot.text, snapshot.modelMentions ?? []),
    hostMentions: referencedHostMentions(snapshot.text, snapshot.hostMentions ?? []),
    artifacts: snapshot.artifacts,
    browserAnnotations: snapshot.browserAnnotations,
  }
}

function isSameDraftContent(a: StashedPromptInput, b: StashedPromptInput): boolean {
  if (a.text.trim() !== b.text.trim()) return false
  if (a.attachments.length !== b.attachments.length) return false
  for (let i = 0; i < a.attachments.length; i++) {
    if (a.attachments[i]!.attachment.id !== b.attachments[i]!.attachment.id) return false
  }
  if (a.artifacts.length !== b.artifacts.length) return false
  for (let i = 0; i < a.artifacts.length; i++) {
    if (a.artifacts[i]!.id !== b.artifacts[i]!.id) return false
  }
  if (a.browserAnnotations.length !== b.browserAnnotations.length) return false
  for (let i = 0; i < a.browserAnnotations.length; i++) {
    if (
      browserAnnotationKey(a.browserAnnotations[i]!) !==
      browserAnnotationKey(b.browserAnnotations[i]!)
    ) {
      return false
    }
  }
  if (a.quotes.length !== b.quotes.length) return false
  for (let i = 0; i < a.quotes.length; i++) {
    if (a.quotes[i]!.id !== b.quotes[i]!.id || a.quotes[i]!.text !== b.quotes[i]!.text) {
      return false
    }
  }
  if (a.mentions.length !== b.mentions.length) return false
  for (let i = 0; i < a.mentions.length; i++) {
    const left = a.mentions[i]!
    const right = b.mentions[i]!
    if (
      left.pluginId !== right.pluginId ||
      left.source !== right.source ||
      left.item !== right.item ||
      left.word !== right.word
    ) {
      return false
    }
  }
  return true
}

/** 清除草稿及所有辅助 store，绝不删除主机端仍被迁移或暂存引用的附件记录。 */
export function clearNewSessionDraft(draftKey: string): void {
  withheldByDraft.delete(draftKey)
  // 须先清空所有辅助 store 再 clearDraft，防止 store 订阅回调写出尾部防抖定时任务。
  setDraftAttachments(draftKey, [])
  setDraftMentions(draftKey, [])
  setDraftQuotes(draftKey, [])
  setDraftSessionMentions(draftKey, [])
  setDraftModelMentions(draftKey, [])
  setDraftHostMentions(draftKey, [])
  setDraftArtifactAttachments(draftKey, [])
  setDraftBrowserAnnotations(draftKey, [])
  setDraftDelegateTarget(draftKey, null)
  clearDraft(draftKey)
}

/** 将完整草稿写入指定 draftKey 并立即落盘。 */
function writeFullDraftToKey(
  draftKey: string,
  hostId: string | null,
  payload: {
    text: string
    liveAttachments: DraftAttachment[] | null
    savedAttachments: readonly SavedAttachment[]
    artifacts: readonly AttachedArtifact[]
    mentions: readonly ReturnType<typeof readDraftMentions>[number][]
    quotes: readonly DraftQuote[]
    sessionMentions?: readonly SessionMentionRef[]
    modelMentions?: readonly ModelMentionRef[]
    hostMentions?: readonly HostMentionRef[]
    browserAnnotations: readonly ReturnType<typeof readDraftBrowserAnnotations>[number][]
  },
): void {
  setDraftQuotes(draftKey, payload.quotes)
  setDraftSessionMentions(draftKey, payload.sessionMentions ?? [])
  setDraftModelMentions(draftKey, payload.modelMentions ?? [])
  setDraftHostMentions(draftKey, payload.hostMentions ?? [])
  setDraftMentions(draftKey, payload.mentions)
  setDraftArtifactAttachments(draftKey, payload.artifacts)
  setDraftBrowserAnnotations(draftKey, payload.browserAnnotations)
  setDraftDelegateTarget(draftKey, null)
  if (payload.liveAttachments !== null) {
    setDraftAttachments(draftKey, payload.liveAttachments)
    writeDraftAttachments(draftKey, savedAttachmentsOf(payload.liveAttachments))
  } else if (payload.savedAttachments.length > 0) {
    restoreSavedAttachments(draftKey, payload.savedAttachments, hostId)
    writeDraftAttachments(draftKey, [...payload.savedAttachments])
  } else {
    setDraftAttachments(draftKey, [])
    writeDraftAttachments(draftKey, [])
  }
  writeDraft(draftKey, payload.text)
  flushDraft(draftKey)
}

function restoreStashedEntryToDraft(
  draftKey: string,
  hostId: string | null,
  entry: StashedPrompt,
): void {
  writeFullDraftToKey(draftKey, hostId, {
    text: entry.text,
    liveAttachments: null,
    savedAttachments: entry.attachments,
    artifacts: entry.artifacts,
    mentions: entry.mentions,
    quotes: entry.quotes,
    sessionMentions: entry.sessionMentions ?? [],
    modelMentions: entry.modelMentions ?? [],
    hostMentions: entry.hostMentions ?? [],
    browserAnnotations: entry.browserAnnotations,
  })
}

function targetFromNewSessionView(
  view: Extract<PaneView, { kind: 'new' }>,
  selected: string | null,
  projects: readonly Project[],
): NewSessionDraftTargetInfo | null {
  if (view.parentId) return null
  if (view.botId && useBotsStore.getState().byId[view.botId]) {
    return {
      draftKey: newSessionDraftId({ botId: view.botId }),
      hostId: resolveBotHomeHost(view.botId, useBotsStore.getState().homes),
    }
  }
  const project = newSessionProject(view, selected, projects)
  const folder = newSessionFolder(view, selected, project)
  const startPath = view.noProject ? null : (folder ?? project?.path ?? null)
  const hostId = startPath === null ? (view.hostId ?? null) : hostOfPath(startPath)
  const draftKey = newSessionDraftId({
    projectPath: startPath,
    noProject: view.noProject,
    scratchFolder: view.scratchFolder,
    hostId,
    parentId: null,
  })
  return { draftKey, hostId }
}

/** 读取当前展示中的顶层新建会话目标（与 `NewSessionView` 计算规则完全一致）。 */
export function currentActiveNewSessionTarget(): NewSessionDraftTargetInfo | null {
  const state = useViewStore.getState()
  const pane = newSessionPane(state.layout)
  if (!pane || pane.view.kind !== 'new') return null
  return targetFromNewSessionView(
    pane.view,
    state.projectPath,
    useProjectsStore.getState().projects,
  )
}

/** 预测执行 `chooseNewSessionProject` / `chooseNewSessionHost` 后的新目标草稿 key 与主机。 */
export function predictNextNewSessionTarget(
  change: NewSessionTargetChange,
): NewSessionDraftTargetInfo | null {
  const state = useViewStore.getState()
  const pane = newSessionPane(state.layout)
  if (!pane || pane.view.kind !== 'new' || pane.view.parentId) return null
  const nextView: Extract<PaneView, { kind: 'new' }> = {
    ...pane.view,
    ...change,
  }
  // Which project a folder was chosen in does not change the draft it has.
  delete nextView.projectOwner
  if (!change.botId) {
    delete nextView.botId
    delete nextView.scratchFolder
  }
  const focused = pane.id === state.layout.focus
  const nextSelected =
    focused && sessionsShown(state.main) && state.main.kind === 'new'
      ? (change.projectPath ?? state.projectPath)
      : state.projectPath
  return targetFromNewSessionView(nextView, nextSelected, useProjectsStore.getState().projects)
}

/** 根据项目选择参数构造与 `chooseNewSessionProject` 一致的变更对象。 */
export function buildProjectTargetChange(
  projectPath: string | null,
  hostId?: string | null,
): NewSessionTargetChange {
  const pane = newSessionPane(useViewStore.getState().layout)
  return {
    hostId: projectPath === null ? (hostId ?? null) : hostOfPath(projectPath),
    noProject: projectPath === null,
    projectPath: projectPath ?? (pane?.view.kind === 'new' ? pane.view.projectPath : null),
    botId: null,
  }
}

/** 根据电脑选择参数构造与 `chooseNewSessionHost` 一致的变更对象。 */
export function buildHostTargetChange(
  hostId: string | null,
  projectPath: string | null,
): NewSessionTargetChange {
  return { hostId, noProject: false, projectPath, botId: null }
}

/** 根据 Bot 选择参数构造与 `chooseNewSessionBot` 一致的变更对象。 */
export function buildBotTargetChange(botId: string): NewSessionTargetChange {
  const pane = newSessionPane(useViewStore.getState().layout)
  return {
    hostId: pane?.view.kind === 'new' ? (pane.view.hostId ?? null) : null,
    noProject: pane?.view.kind === 'new' ? pane.view.noProject : false,
    projectPath: pane?.view.kind === 'new' ? pane.view.projectPath : null,
    botId,
  }
}

/**
 * 在同一个新建会话输入框切换目标前执行草稿迁移与冲突保护。
 * 调用方应在完成迁移后立即切换 `useViewStore` 目标。
 */
export function transferNewSessionDraft(
  params: TransferNewSessionDraftParams,
): TransferNewSessionDraftResult {
  const { fromDraftKey, fromHostId, toDraftKey, toHostId, liveText, displaced = null } = params
  const toBotId = params.toBotId ?? null

  const noOp: TransferNewSessionDraftResult = {
    transferred: false,
    displaced,
    stashedTargetEntryId: null,
    stashedTargetPersisted: true,
    skippedOtherHostCount: 0,
    keptInOriginForOtherHost: false,
    withheldMentions: null,
  }

  if (fromDraftKey === toDraftKey) return noOp

  if (liveText === undefined) flushDraft(fromDraftKey)
  const from = readFullDraftSnapshot(fromDraftKey, liveText)
  const returning = withheldByDraft.get(fromDraftKey)
  if (returning) {
    const restored = restoreWithheldSessionMentions(from.text, from.sessionMentions, returning)
    from.text = restored.text
    from.sessionMentions = restored.refs
    from.hasContent ||= restored.text.trim().length > 0
  }
  if (!from.hasContent) return noOp

  // Checked before host ids are translated, which may turn a reference into its plain title.
  const ungranted =
    toBotId === null ? null : ungrantedSessionMentionIds(from.sessionMentions, toBotId)
  const allowed = withholdSessionMentions(
    from.text,
    from.sessionMentions,
    (ref) => ungranted?.has(ref.sessionId) ?? false,
  )
  if (allowed.withheld) {
    const perspective = composerHostPerspective(fromHostId)
    for (const token of allowed.withheld.tokens) {
      const { ref } = token
      if (ref.clientHostId === undefined) {
        token.ref = { ...ref, clientHostId: toClientHostId(ref.hostId, perspective) }
      }
    }
  }

  const sameHost = fromHostId === toHostId

  let moveLiveAttachments: DraftAttachment[] | null = null
  let moveSavedAttachments: SavedAttachment[]
  let moveArtifacts: AttachedArtifact[] = from.artifacts
  const keepAddingOnOrigin: DraftAttachment[] = []
  let incompatibleReadyAttachments: SavedAttachment[] = []
  let incompatibleArtifacts: AttachedArtifact[] = []
  let skippedOtherHostCount = 0

  if (sameHost) {
    moveLiveAttachments = from.liveAttachments
    moveSavedAttachments = from.savedAttachments
  } else {
    // 跨主机切换：仅带入属于目标主机的附件与产物，原主机的附件/产物单独保护不丢弃。
    if (from.liveAttachments !== null) {
      const compatibleLive: DraftAttachment[] = []
      const incompatibleLiveReady: DraftAttachment[] = []
      for (const item of from.liveAttachments) {
        if (item.status === 'adding') {
          keepAddingOnOrigin.push(item)
          skippedOtherHostCount++
          continue
        }
        if (item.status === 'ready' && item.attachment) {
          const itemHostId = attachmentHost(item.attachment.id)
          if (itemHostId === toHostId) {
            compatibleLive.push(item)
          } else {
            incompatibleLiveReady.push(item)
            skippedOtherHostCount++
          }
        }
      }
      moveLiveAttachments = compatibleLive
      moveSavedAttachments = savedAttachmentsOf(compatibleLive)
      incompatibleReadyAttachments = savedAttachmentsOf(incompatibleLiveReady)
    } else {
      const { compatible, otherHost } = partitionAttachmentsForHost(from.savedAttachments, toHostId)
      moveSavedAttachments = compatible
      incompatibleReadyAttachments = otherHost
      skippedOtherHostCount += otherHost.length
    }

    moveArtifacts = from.artifacts.filter((item) => (item.hostId ?? null) === toHostId)
    incompatibleArtifacts = from.artifacts.filter((item) => (item.hostId ?? null) !== toHostId)
    skippedOtherHostCount += incompatibleArtifacts.length

    const hasCompatibleToMove = hasMessage(
      from.text,
      moveLiveAttachments ?? moveSavedAttachments,
      moveArtifacts,
      from.browserAnnotations,
    )
    if (!hasCompatibleToMove) {
      // 当前草稿不含文本或可跨主机内容（例如只有一张原电脑图片）：完整留在原草稿，避免清空丢失。
      return {
        ...noOp,
        skippedOtherHostCount,
        keptInOriginForOtherHost: skippedOtherHostCount > 0,
      }
    }
  }

  // 引用里的主机 ID 以输入框所在主机为准，换主机时须重新换算。
  // Returning references were named for the host the draft had before it went to the Bot.
  const fromPerspective = composerHostPerspective(fromHostId)
  const toPerspective = composerHostPerspective(toHostId)
  const movedSessions =
    sameHost && !returning
      ? { text: allowed.text, refs: allowed.refs }
      : rebaseSessionMentions(allowed.text, allowed.refs, fromPerspective, toPerspective)
  const movedHosts = sameHost
    ? { text: movedSessions.text, refs: from.hostMentions }
    : rebaseHostMentions(movedSessions.text, from.hostMentions, fromPerspective, toPerspective)
  const movedModels = sameHost
    ? { text: movedHosts.text, refs: from.modelMentions }
    : rebaseModelMentions(movedHosts.text, from.modelMentions, fromPerspective, toPerspective)
  const moved = {
    text: movedModels.text,
    sessionMentions: movedSessions.refs,
    hostMentions: movedHosts.refs,
    modelMentions: movedModels.refs,
  }

  const incomingStashView = toStashInput({
    text: moved.text,
    savedAttachments: moveSavedAttachments,
    mentions: from.mentions,
    quotes: from.quotes,
    sessionMentions: moved.sessionMentions,
    modelMentions: moved.modelMentions,
    hostMentions: moved.hostMentions,
    artifacts: moveArtifacts,
    browserAnnotations: from.browserAnnotations,
  })

  const to = readFullDraftSnapshot(toDraftKey)
  const toStashView = toStashInput(to)
  const hasTargetConflict = to.hasContent && !isSameDraftContent(toStashView, incomingStashView)

  // Nothing is left to show in place of the target's own draft, so this one waits where it is.
  if (
    to.hasContent &&
    allowed.withheld &&
    !hasMessage(
      moved.text,
      moveLiveAttachments ?? moveSavedAttachments,
      moveArtifacts,
      from.browserAnnotations,
    )
  ) {
    return { ...noOp, withheldMentions: allowed.withheld }
  }

  // 目标草稿若正处于附件上传中，避免覆盖正在上传的目标草稿。
  if (hasTargetConflict && to.liveAttachments?.some((item) => item.status === 'adding')) {
    return noOp
  }

  // 跨主机且存在无法携带的已就绪附件或产物时，先保护性暂存一份原草稿完整快照，确保附件不丢。
  if (!sameHost && (incompatibleReadyAttachments.length > 0 || incompatibleArtifacts.length > 0)) {
    const originBackup = stashPrompt({ ...toStashInput(from), scopeKey: fromDraftKey })
    if (originBackup.evicted.length > 0) {
      releaseUnusedSavedAttachments(originBackup.evicted.flatMap((item) => item.attachments))
    }
  }

  let stashedTargetEntryId: string | null = null
  let stashedTargetPersisted = true
  let nextDisplaced: DisplacedTargetDraft | null = null

  if (hasTargetConflict) {
    const stashed = stashPrompt({ ...toStashView, scopeKey: toDraftKey })
    if (stashed.evicted.length > 0) {
      releaseUnusedSavedAttachments(stashed.evicted.flatMap((item) => item.attachments))
    }
    if (stashed.entry) {
      stashedTargetEntryId = stashed.entry.id
      stashedTargetPersisted = stashed.persisted
      nextDisplaced = {
        targetDraftKey: toDraftKey,
        targetHostId: toHostId,
        stashEntryId: stashed.entry.id,
        toastId: null,
      }
    }
  }

  moveReturnedMessages(fromDraftKey, toDraftKey)
  // 先写入新目标再清理旧目标，保证同主机进行中的附件始终可被 `findAttachmentDraft` 追踪。
  writeFullDraftToKey(toDraftKey, toHostId, {
    text: moved.text,
    liveAttachments: moveLiveAttachments,
    savedAttachments: moveSavedAttachments,
    artifacts: moveArtifacts,
    mentions: from.mentions,
    quotes: from.quotes,
    sessionMentions: moved.sessionMentions,
    modelMentions: moved.modelMentions,
    hostMentions: moved.hostMentions,
    browserAnnotations: from.browserAnnotations,
  })
  withheldByDraft.delete(fromDraftKey)
  if (allowed.withheld) withheldByDraft.set(toDraftKey, allowed.withheld)
  else withheldByDraft.delete(toDraftKey)

  if (keepAddingOnOrigin.length > 0) {
    // 跨主机时仍有正在传往原主机的附件，仅清空其他字段，保留上传中条目等待其安全落位。
    setDraftMentions(fromDraftKey, [])
    setDraftQuotes(fromDraftKey, [])
    setDraftSessionMentions(fromDraftKey, [])
    setDraftModelMentions(fromDraftKey, [])
    setDraftHostMentions(fromDraftKey, [])
    setDraftArtifactAttachments(fromDraftKey, [])
    setDraftBrowserAnnotations(fromDraftKey, [])
    setDraftDelegateTarget(fromDraftKey, null)
    setDraftAttachments(fromDraftKey, keepAddingOnOrigin)
    writeDraft(fromDraftKey, '')
    flushDraft(fromDraftKey)
  } else {
    clearNewSessionDraft(fromDraftKey)
  }

  // 若用户只是连续切换顺路经过上一次有冲突的目标，且刚刚已把该目标腾空，则自动将原草稿归位。
  if (displaced && displaced.targetDraftKey === fromDraftKey && keepAddingOnOrigin.length === 0) {
    const { entry: restored } = takeStashedPrompt(displaced.stashEntryId)
    if (restored) {
      restoreStashedEntryToDraft(fromDraftKey, displaced.targetHostId, restored)
      if (displaced.toastId !== null) dismissToast(displaced.toastId)
    }
  }

  return {
    transferred: true,
    displaced: nextDisplaced,
    stashedTargetEntryId,
    stashedTargetPersisted,
    skippedOtherHostCount,
    keptInOriginForOtherHost: false,
    withheldMentions: allowed.withheld,
  }
}

/** 供非输入框内部（如终端目录切换、编辑项目路径）在调用 `chooseNewSessionProject` 前同步迁草稿。 */
export function carryActiveNewSessionDraftToProject(
  projectPath: string | null,
  hostId?: string | null,
): void {
  const current = currentActiveNewSessionTarget()
  if (!current) return
  flushDraft(current.draftKey)
  const next = predictNextNewSessionTarget(buildProjectTargetChange(projectPath, hostId))
  if (!next || next.draftKey === current.draftKey) return
  transferNewSessionDraft({
    fromDraftKey: current.draftKey,
    fromHostId: current.hostId,
    toDraftKey: next.draftKey,
    toHostId: next.hostId,
  })
}

/** Moves the draft without a project to the first project, which New session chooses by itself. */
export function followFirstProject(): () => void {
  return useProjectsStore.subscribe((state, previous) => {
    // What a launch lists is not new, unless a failed read has let New session show before it.
    if ((!previous.loaded && !previous.error) || state.projects === previous.projects) return
    const { layout, main, newSessionDraft, projectPath } = useViewStore.getState()
    const view = newSessionPane(layout)?.view ?? newSessionDraft ?? newSessionView()
    if (main.kind === 'launch' || view.kind !== 'new') return
    const from = targetFromNewSessionView(view, projectPath, previous.projects)
    const to = targetFromNewSessionView(view, projectPath, state.projects)
    if (from?.draftKey !== NEW_SESSION_DRAFT || !to || to.draftKey === from.draftKey) return
    const { draftKey: fromDraftKey, hostId: fromHostId } = from
    const { draftKey: toDraftKey, hostId: toHostId } = to
    if (toHostId !== fromHostId && readFullDraftSnapshot(fromDraftKey).hasContent) {
      // That project is on a paired computer: the draft stays on this one, and on show.
      const cleared = { projectOwner: undefined, scratchFolder: undefined }
      const here = { ...view, ...buildHostTargetChange(fromHostId, null), ...cleared }
      useViewStore.setState({ newSessionDraft: here })
      chooseNewSessionHost(fromHostId, null)
      return
    }
    const moved = transferNewSessionDraft({ fromDraftKey, fromHostId, toDraftKey, toHostId })
    if (!moved.stashedTargetEntryId) return
    const notice = moved.stashedTargetPersisted
      ? 'composer:stash.targetDraftStashed'
      : 'composer:stash.targetDraftStashedMemoryOnly'
    toast(i18n.t(notice), undefined, { tone: 'info' })
  })
}
