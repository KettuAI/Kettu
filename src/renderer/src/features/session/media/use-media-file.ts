import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type RefObject,
} from 'react'
import { sameMediaGrant, type MediaGrant, type MediaOpenResult } from '@shared/media'
import { ProjectPathContext } from '@renderer/features/files/file-refs'
import { errorMessage } from '@renderer/lib/host'
import { openViewer } from '@renderer/stores/viewer'
import { EntryIdContext, openMedia, peekMedia, SessionIdContext, subscribeMedia } from './grants'
import { bareName, NamedMediaContext, rootFile } from './named'
import { useNearView } from './near-view'
import { fileKey, fileName } from './viewer-items'

export type Shown =
  | { kind: 'asking' }
  | { kind: 'granted'; grant: MediaGrant }
  | { kind: 'text' } // not allowed, not media, or no file where none had to show: as written
  | { kind: 'missing' }
  | { kind: 'unsupported'; grant: MediaGrant }
  | { kind: 'failed'; message: string }

/**
 * Where a reply names a media file: a Markdown image, which the agent wrote to show; its text,
 * inline code or a link, which may only name a file somewhere else; or a tool call, which touched
 * it.
 */
export type MediaOrigin = 'image' | 'text' | 'tool'

/**
 * What the host's answer for a file shows. A file it did not find is missing only for a Markdown
 * image or a tool call's path; one the text names stays as written, as does a tool call's bare
 * name or `/name`, which may name none, as a site's path does.
 */
function shownOf(result: MediaOpenResult, path: string, origin: MediaOrigin): Shown {
  if (result.kind === 'granted') return { kind: 'granted', grant: result.grant }
  if (result.kind !== 'not_found' || origin === 'text') return { kind: 'text' }
  return origin === 'image' || !(bareName(path) || rootFile(path))
    ? { kind: 'missing' }
    : { kind: 'text' }
}

/** Asks the host for a file the thread names, and what its answer shows. */
function askMedia(
  projectPath: string,
  path: string,
  sessionId: string,
  origin: MediaOrigin,
  fresh = false,
): Promise<Shown> {
  return openMedia(
    projectPath,
    path,
    sessionId,
    fresh ? { fresh: true, priority: 'high' } : false,
  ).then(
    (result) => shownOf(result, path, origin),
    (error: unknown): Shown => ({ kind: 'failed', message: errorMessage(error) }),
  )
}

/** Whether two `Shown` states display the same thing, avoiding redundant renders on revalidation. */
function sameShown(a: Shown | undefined, b: Shown, forced: boolean): boolean {
  if (!a || a.kind !== b.kind) return false
  if (a.kind === 'granted' && b.kind === 'granted') {
    return forced ? a.grant.url === b.grant.url : sameMediaGrant(a.grant, b.grant)
  }
  if (a.kind === 'failed' && b.kind === 'failed') return a.message === b.message
  if (a.kind === 'unsupported' && b.kind === 'unsupported') return a.grant.url === b.grant.url
  return true
}

/**
 * The host's answers for the media files a block's text names, asked for once the block is
 * `near` the view, by path, and updated when those files change on disk.
 */
export function useTextMedia(paths: readonly string[], near: boolean): ReadonlyMap<string, Shown> {
  const projectPath = useContext(ProjectPathContext)
  const sessionId = useContext(SessionIdContext)
  const [answers, setAnswers] = useState<ReadonlyMap<string, Shown>>(() => new Map())
  const asked = useRef(new Set<string>())
  const scope = useRef<string | null>(null)
  const key = paths.join('\0')
  useEffect(() => {
    if (!near || !projectPath || !sessionId || key === '') return
    const nextScope = `${sessionId}\0${projectPath}`
    if (scope.current !== nextScope) {
      scope.current = nextScope
      asked.current.clear()
    }
    let active = true
    const apply = (path: string, next: Shown, forced: boolean) => {
      if (!active) return
      setAnswers((old) => {
        const prev = old.get(path)
        // Keep an already-granted preview's URL stable when an external forced refresh
        // confirms the same unchanged file version on disk.
        if (
          prev?.kind === 'granted' &&
          next.kind === 'granted' &&
          sameMediaGrant(prev.grant, next.grant)
        ) {
          return old
        }
        if (sameShown(prev, next, forced)) return old
        return new Map(old).set(path, next)
      })
    }
    const cleanups: (() => void)[] = []
    for (const path of key.split('\0')) {
      cleanups.push(
        subscribeMedia(projectPath, path, sessionId, (result, { forced }) => {
          apply(path, shownOf(result, path, 'text'), forced)
        }),
      )
      if (!asked.current.has(path)) {
        asked.current.add(path)
        void askMedia(projectPath, path, sessionId, 'text').then((shown) =>
          apply(path, shown, false),
        )
      } else {
        const current = peekMedia(projectPath, path, sessionId)
        if (current) apply(path, shownOf(current, path, 'text'), false)
      }
    }
    return () => {
      active = false
      for (const unsubscribe of cleanups) unsubscribe()
    }
  }, [near, key, projectPath, sessionId])
  return answers
}

/** 单个媒体预览实例的纯状态机状态，用于区分自身失败重申与外部刷新并阻断死循环。 */
export interface MediaFileState {
  shown: Shown
  /** 主动发起 `fresh: true` 重申/重试的次数。 */
  asked: number
  /** 当前磁盘版本是否已因加载或解码失败自动重申过一次。 */
  renewed: boolean
  /** 正在等待自身 `failed()` 触发重申的旧 grant；非自身重申期间为 null。 */
  renewingGrant: MediaGrant | null
  /** 已落入 `unsupported`/`failed` 终态时对应的 grant，用于防止同版本外部 forced 广播将其拉回。 */
  terminalGrant: MediaGrant | null
}

export type MediaFileAction =
  | { type: 'peek'; result: MediaOpenResult; path: string; origin: MediaOrigin }
  | {
      type: 'subscribed'
      result: MediaOpenResult
      forced: boolean
      path: string
      origin: MediaOrigin
    }
  | { type: 'ask_resolved'; next: Shown; fresh: boolean; asked: number }
  | { type: 'retry' }
  | { type: 'failed'; grant: MediaGrant; message: string | null }

/** 构造媒体预览状态机的初始状态。 */
export function createMediaFileState(known?: Shown): MediaFileState {
  return {
    shown: known ?? { kind: 'asking' },
    asked: 0,
    renewed: false,
    renewingGrant: null,
    terminalGrant: null,
  }
}

/**
 * 媒体预览状态机转移函数：
 * 1. 自身 `failed()` 发起的 `fresh: true` 重申回调若仍返回同一磁盘版本，保留 `renewed = true`，
 *    确保持续解码/读取失败最多自动重申 1 次即稳定落入 `unsupported`/`failed` 终态；
 * 2. 已落入终态的实例忽略来自其他实例的同磁盘版本 `forced: true` 广播，避免联动闪烁；
 * 3. 外部非 `forced` 刷新或磁盘版本真正变化时自动重置 `renewed` 并恢复展示。
 */
export function reduceMediaFileState(
  state: MediaFileState,
  action: MediaFileAction,
): MediaFileState {
  switch (action.type) {
    case 'peek': {
      if (state.asked !== 0) return state
      return reduceMediaFileState(state, {
        type: 'subscribed',
        result: action.result,
        forced: false,
        path: action.path,
        origin: action.origin,
      })
    }
    case 'subscribed': {
      const next = shownOf(action.result, action.path, action.origin)
      if (next.kind !== 'granted') {
        const shown = sameShown(state.shown, next, action.forced) ? state.shown : next
        if (
          shown === state.shown &&
          !state.renewed &&
          state.renewingGrant === null &&
          state.terminalGrant === null
        ) {
          return state
        }
        return {
          ...state,
          shown,
          renewed: false,
          renewingGrant: null,
          terminalGrant: null,
        }
      }

      // 自身 failed() 发起的续期回调：若磁盘版本未变，不清空 renewed，防止进入死循环。
      if (state.renewingGrant !== null) {
        const sameVersion = sameMediaGrant(state.renewingGrant, next.grant)
        const shown = sameShown(state.shown, next, action.forced) ? state.shown : next
        return {
          ...state,
          shown,
          renewed: sameVersion ? state.renewed : false,
          renewingGrant: null,
          terminalGrant: null,
        }
      }

      // 已落入终态且磁盘版本未变化：忽略同版本广播，避免多实例联动拉回闪烁。
      if (state.terminalGrant !== null && sameMediaGrant(state.terminalGrant, next.grant)) {
        return state
      }

      if (action.forced) {
        // Keep renewed and the active URL intact when an external forced refresh reports the same
        // unchanged file version, so healthy video previews do not reload metadata or flicker.
        const sameAsShown =
          state.shown.kind === 'granted' && sameMediaGrant(state.shown.grant, next.grant)
        const shown = sameAsShown
          ? state.shown
          : sameShown(state.shown, next, true)
            ? state.shown
            : next
        const nextRenewed = sameAsShown ? state.renewed : false
        if (
          shown === state.shown &&
          nextRenewed === state.renewed &&
          state.terminalGrant === null
        ) {
          return state
        }
        return {
          ...state,
          shown,
          renewed: nextRenewed,
          terminalGrant: null,
        }
      }

      const shown = sameShown(state.shown, next, false) ? state.shown : next

      // 外部常规刷新（文件变更或首次获取）：重置 renewed 并清除终态。
      if (shown === state.shown && !state.renewed && state.terminalGrant === null) {
        return state
      }
      return {
        ...state,
        shown,
        renewed: false,
        terminalGrant: null,
      }
    }
    case 'ask_resolved': {
      if (action.asked !== state.asked) return state
      if (
        action.next.kind === 'granted' &&
        state.terminalGrant !== null &&
        sameMediaGrant(state.terminalGrant, action.next.grant)
      ) {
        return state.renewingGrant === null ? state : { ...state, renewingGrant: null }
      }
      if (
        action.next.kind === 'granted' &&
        state.renewingGrant === null &&
        state.shown.kind === 'granted' &&
        sameMediaGrant(state.shown.grant, action.next.grant)
      ) {
        return state
      }
      const shown = sameShown(state.shown, action.next, action.fresh) ? state.shown : action.next
      if (shown === state.shown && state.renewingGrant === null) return state
      return {
        ...state,
        shown,
        renewingGrant: null,
      }
    }
    case 'retry': {
      return {
        shown: { kind: 'asking' },
        asked: state.asked + 1,
        renewed: false,
        renewingGrant: null,
        terminalGrant: null,
      }
    }
    case 'failed': {
      // 同一旧 URL 正在等待自身重申返回期间，忽略重复触发的错误回调。
      if (state.renewingGrant !== null && state.renewingGrant.url === action.grant.url) {
        return state
      }
      if (!state.renewed) {
        return {
          shown: { kind: 'asking' },
          asked: state.asked + 1,
          renewed: true,
          renewingGrant: action.grant,
          terminalGrant: null,
        }
      }
      const nextShown: Shown = action.message
        ? { kind: 'failed', message: action.message }
        : { kind: 'unsupported', grant: action.grant }
      return {
        ...state,
        shown: nextShown,
        renewingGrant: null,
        terminalGrant: action.grant,
      }
    }
  }
}

/**
 * A media file a reply names by its path, from the media scheme: what the host answers for it once
 * `near`, the element shown while it asks, comes near the view, and the viewer it opens in. A
 * Markdown image is one the blocks of its message then leave out. `known` is the answer its block
 * already has, which it starts from without asking. The caller keys it by path, so a different
 * path starts over.
 */
export function useMediaFile(
  path: string,
  origin: MediaOrigin,
  near: RefObject<Element | null>,
  known?: Shown,
) {
  const projectPath = useContext(ProjectPathContext)
  const sessionId = useContext(SessionIdContext)
  const entryId = useContext(EntryIdContext)
  const named = useContext(NamedMediaContext)
  const enabled = !!projectPath && !!sessionId
  const image = origin === 'image'
  // A known answer was asked for near the view, so asking again needs no wait.
  const isNear = useNearView(near, enabled && !known) || !!known
  const [state, dispatch] = useReducer(reduceMediaFileState, known, createMediaFileState)
  const { shown, asked } = state
  const name = fileName(path)
  const viewerKey = fileKey(entryId ?? '', path, projectPath)

  // 与 MediaUnder 的 named.claim 同处 layout 阶段，确保显式 ![]() 在首帧绘制及请求前压制正文自动预览。
  useLayoutEffect(
    () => (image && enabled && named ? named.image(path) : undefined),
    [image, enabled, named, path],
  )

  const startsKnown = useRef(!!known)
  // 仅随目标文件与可见性订阅 grant 更新，避免 asked 递增导致无谓退订重订。
  useEffect(() => {
    if (!projectPath || !sessionId || !isNear) return
    let current = true
    const unsubscribe = subscribeMedia(projectPath, path, sessionId, (result, { forced }) => {
      if (!current) return
      dispatch({ type: 'subscribed', result, forced, path, origin })
    })
    const cached = peekMedia(projectPath, path, sessionId)
    if (cached) dispatch({ type: 'peek', result: cached, path, origin })
    return () => {
      current = false
      unsubscribe()
    }
  }, [projectPath, sessionId, path, origin, isNear])

  useEffect(() => {
    if (!projectPath || !sessionId || !isNear) return
    if (asked === 0 && startsKnown.current) return
    let current = true
    const fresh = asked > 0
    void askMedia(projectPath, path, sessionId, origin, fresh).then((next) => {
      if (!current) return
      dispatch({ type: 'ask_resolved', next, fresh, asked })
    })
    return () => {
      current = false
    }
  }, [projectPath, sessionId, path, origin, asked, isNear])

  const retry = useCallback(() => {
    dispatch({ type: 'retry' })
  }, [])
  // A grant main dropped answers 404; a fresh one tells that apart from a bad file.
  const failed = useCallback((grant: MediaGrant, message: string | null) => {
    dispatch({ type: 'failed', grant, message })
  }, [])
  const open = useCallback(
    (from: HTMLElement, alt = '') =>
      openViewer({
        sessionId,
        projectPath,
        draft: sessionId,
        item: { key: viewerKey, source: { kind: 'file', path }, name, alt },
        from,
      }),
    [sessionId, projectPath, viewerKey, path, name],
  )

  return { enabled, shown, name, viewerKey, retry, failed, open }
}
