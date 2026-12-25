// Going through a diff change by change, and on to the next file of the list it belongs to.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import { DIFFS_TAG_NAME } from '@pierre/diffs'
import type { ChangedFile } from '@shared/git'
import { matchesShortcutEvent, resolveShortcut } from '@shared/shortcuts'
import { conflictsFirst } from '@renderer/features/git/change-order'
import { openChangeDiff } from '@renderer/features/git/open-change-diff'
import { usePullRequestFilesByUrl } from '@renderer/features/git/pane/pr-data'
import { buildGitFileTree, flattenGitFileTree } from '@renderer/features/git/parts/file-tree-model'
import { useChanges, useCommit } from '@renderer/features/git/use-git-data'
import { host } from '@renderer/lib/host'
import { dialogOpen } from '@renderer/lib/overlay-layers'
import { platform } from '@renderer/lib/platform'
import { isShortcutRecordingActive } from '@renderer/lib/shortcuts'
import { diffId, diffKey, type DiffTarget } from '@renderer/stores/files'
import { useGitStore } from '@renderer/stores/git'
import { useSettingsStore } from '@renderer/stores/settings'
import { frameChange, rowsOfChange, type DiffChanges } from './diff-changes'
import type { SplitDiffHandle } from './split-diff'

export type StepDirection = 1 | -1

/** Room kept above the change gone to, so the lines before it show. */
const LEAD = 64

// The file just gone to and the end of it to start from; its diff takes it once it is drawn.
let landing: { key: string; from: 'first' | 'last' } | null = null

const keyOf = (
  projectPath: string,
  target: Pick<DiffTarget, 'path' | 'ref' | 'baseRef' | 'repoPath' | 'toWorkingTree'>,
) => diffKey(projectPath, diffId(target))

/** Forgets a landing its file has no change for, such as a renamed or a binary one. */
export function dropLanding(projectPath: string, diff: DiffTarget): void {
  if (landing?.key === keyOf(projectPath, diff)) landing = null
}

export interface DiffFiles {
  /** Whether the file is in its list still; null until that is known. */
  listed: boolean | null
  /** The commit's first parent, null for a root commit or while unknown. */
  parent: string | null
  /** The commit's subject line when viewing a commit diff, null otherwise. */
  subject: string | null
  previous: (() => void) | null
  next: (() => void) | null
}

/**
 * The files around a diff's own: of the working tree, or of the commit it shows. Without `steps`,
 * as in a dialog, which has no tab to show another file in, it names none to go to.
 */
export function useDiffFiles(
  projectPath: string,
  diff: DiffTarget,
  steps: boolean,
  onNavigateFile?: (file: ChangedFile) => void,
): DiffFiles {
  const { path, ref, baseRef, prUrl, prBase, prHead, repoPath, toWorkingTree } = diff
  const repository = repoPath ?? projectPath
  const isPrDiff = !!prUrl && !!baseRef && ref !== null
  const status = useGitStore((s) => s.status[repository])
  const updatedAt = status?.updatedAt ?? 0
  const comparingWorkingTree = ref !== null && toWorkingTree === true
  const comparingCommits = ref !== null && !!baseRef && !isPrDiff && !comparingWorkingTree
  const changes = useChanges(repository, ref === null)
  const commit = useCommit(
    repository,
    ref ?? '',
    ref !== null && !isPrDiff && !comparingWorkingTree && !comparingCommits,
  )
  const prFiles = usePullRequestFilesByUrl(repository, prUrl ?? null, ref, isPrDiff)
  const compareKey = comparingWorkingTree
    ? `wt\0${repository}\0${ref}`
    : comparingCommits
      ? `range\0${repository}\0${baseRef}\0${ref}`
      : ''
  const [compareState, setCompareState] = useState<{
    key: string
    files: ChangedFile[] | null
  }>({ key: '', files: null })

  useEffect(() => {
    if (!ref || (!comparingWorkingTree && !comparingCommits)) return
    let live = true
    const load = comparingWorkingTree
      ? host('git.compareWorkingTree', { projectPath: repository, oid: ref })
      : host('git.compareCommits', { projectPath: repository, base: baseRef!, head: ref })
    load.then(
      (list) => live && setCompareState({ key: compareKey, files: list }),
      () =>
        live &&
        setCompareState((prev) =>
          prev.key === compareKey ? prev : { key: compareKey, files: [] },
        ),
    )
    return () => {
      live = false
    }
  }, [comparingWorkingTree, comparingCommits, compareKey, baseRef, ref, repository, updatedAt])

  const listed = isPrDiff
    ? (prFiles.data?.files ?? null)
    : ref === null
      ? changes.data
      : comparingWorkingTree || comparingCommits
        ? compareState.key === compareKey
          ? compareState.files
          : null
        : (commit.data?.files ?? null)
  const files = useMemo(() => {
    if (!listed) return null
    const byPath = new Map<string, ChangedFile>()
    // One path can be listed twice, taken out of the index and there untracked; its diff is one.
    const ordered = isPrDiff
      ? flattenGitFileTree(buildGitFileTree(listed))
      : ref === null
        ? conflictsFirst(listed)
        : listed
    for (const file of ordered) {
      if (!byPath.has(file.path)) byPath.set(file.path, file)
    }
    return [...byPath.values()]
  }, [listed, ref, isPrDiff])

  return useMemo(() => {
    const at = files?.findIndex((file) => file.path === path) ?? -1
    const to = (index: number, from: 'first' | 'last') => {
      const file = at < 0 ? undefined : files?.[index]
      if (!steps || !file || !status) return null
      return () => {
        landing = {
          key: keyOf(projectPath, {
            path: file.path,
            ref,
            baseRef,
            repoPath,
            ...(comparingWorkingTree && { toWorkingTree: true }),
          }),
          from,
        }
        if (onNavigateFile) {
          onNavigateFile(file)
          return
        }
        openChangeDiff(status, file, ref, {
          preview: true,
          fromPanel: true,
          ...(baseRef && { baseRef }),
          ...(prUrl && { prUrl }),
          ...(prBase && { prBase }),
          ...(prHead && { prHead }),
          ...(comparingWorkingTree && { toWorkingTree: true }),
          ...(repoPath && { panelProjectPath: projectPath }),
        })
      }
    }
    return {
      listed: files && at >= 0,
      parent: comparingWorkingTree
        ? null
        : isPrDiff || comparingCommits
          ? (baseRef ?? null)
          : (commit.data?.parents?.[0] ?? null),
      subject:
        comparingWorkingTree || isPrDiff || comparingCommits
          ? null
          : (commit.data?.subject ?? null),
      previous: to(at - 1, 'last'),
      next: to(at + 1, 'first'),
    }
  }, [
    files,
    status,
    steps,
    path,
    ref,
    baseRef,
    prUrl,
    prBase,
    prHead,
    isPrDiff,
    repoPath,
    projectPath,
    commit.data,
    onNavigateFile,
    comparingWorkingTree,
    comparingCommits,
  ])
}

export interface ChangeStepper {
  /** The change gone to last, from 0; null once the reader scrolled away from it. */
  current: number | null
  goTo: (index: number) => void
  /** Marks a change active without scrolling (e.g. clicking a change block in split view). */
  select: (index: number) => void
  /** Clears the active change outline without scrolling. */
  clear: () => void
  /** Notifies the stepper when the scroller moves so manual scrolling clears the active outline. */
  onScroll: (scrollTop: number) => void
  /** Goes to the change after or before; false where there is none left in this file. */
  step: (direction: StepDirection) => boolean
  /** For the diff's `onPostRender`: its rows may be new. */
  drawn: () => void
}

export function useChangeStepper(
  projectPath: string,
  diff: DiffTarget,
  scrollerRef: RefObject<HTMLDivElement | null>,
  changes: DiffChanges,
  splitRef?: RefObject<SplitDiffHandle | null>,
  isSplit = false,
): ChangeStepper {
  const key = keyOf(projectPath, diff)
  const [current, setCurrent] = useState<number | null>(null)
  // What was gone to and where the view came to rest, ahead of the render that shows it.
  const at = useRef<{ index: number; top: number } | null>(null)
  const { list } = changes

  const rootOf = useCallback(
    () => scrollerRef.current?.querySelector(DIFFS_TAG_NAME)?.shadowRoot ?? null,
    [scrollerRef],
  )
  /** How far below the top of the view the change starts. */
  const offsetOf = useCallback(
    (index: number): number | null => {
      const root = rootOf()
      const box = scrollerRef.current
      const change = list[index]
      if (!root || !box || !change) return null
      const tops = rowsOfChange(root, change).map(({ first }) => first.getBoundingClientRect().top)
      return tops.length > 0 ? Math.min(...tops) - box.getBoundingClientRect().top : null
    },
    [list, rootOf, scrollerRef],
  )

  const goTo = useCallback(
    (index: number) => {
      const box = scrollerRef.current
      if (!box || !list[index]) return
      const split = splitRef?.current
      if (isSplit && split) {
        split.scrollToChange(index)
        at.current = { index, top: box.scrollTop }
        setCurrent(index)
        return
      }
      const root = rootOf()
      const offset = offsetOf(index)
      if (!root || offset === null) return
      box.scrollTop += offset - LEAD
      at.current = { index, top: box.scrollTop }
      setCurrent(index)
      frameChange(root, list[index]!)
    },
    [isSplit, list, offsetOf, rootOf, scrollerRef, splitRef],
  )

  const select = useCallback(
    (index: number) => {
      const box = scrollerRef.current
      if (!box || !list[index]) return
      at.current = { index, top: box.scrollTop }
      setCurrent(index)
      if (!isSplit) {
        const root = rootOf()
        if (root) frameChange(root, list[index]!)
      }
    },
    [isSplit, list, rootOf, scrollerRef],
  )

  const clear = useCallback(() => {
    at.current = null
    setCurrent(null)
    if (!isSplit) {
      const root = rootOf()
      if (root) frameChange(root, null)
    }
  }, [isSplit, rootOf])

  const onScroll = useCallback(
    (scrollTop: number) => {
      if (!at.current || Math.abs(scrollTop - at.current.top) <= LEAD) return
      at.current = null
      setCurrent(null)
      if (!isSplit) {
        const root = rootOf()
        if (root) frameChange(root, null)
      }
    },
    [isSplit, rootOf],
  )

  // A reader who scrolls on goes from what they see, not from the change gone to before.
  useEffect(() => {
    if (isSplit) return
    const box = scrollerRef.current
    if (!box) return
    const handle = () => onScroll(box.scrollTop)
    box.addEventListener('scroll', handle, { passive: true })
    return () => box.removeEventListener('scroll', handle)
  }, [isSplit, onScroll, scrollerRef])

  const step = useCallback(
    (direction: StepDirection): boolean => {
      let index: number
      if (at.current) index = at.current.index + direction
      else if (isSplit && splitRef?.current) {
        index = splitRef.current.nextChangeFromScroll(direction)
      } else {
        const box = scrollerRef.current
        if (!box) return false
        // Nothing is above the top of the file, however close to it the first change is.
        const line = box.scrollTop <= 1 ? 0 : LEAD
        // The changes are in the order of the file, so the one at the view's top is searched for.
        let low = 0
        let high = list.length
        while (low < high) {
          const middle = (low + high) >> 1
          const offset = offsetOf(middle) ?? 0
          if (direction === 1 ? offset > line + 2 : offset >= line - 2) high = middle
          else low = middle + 1
        }
        index = direction === 1 ? (box.scrollTop <= 1 ? 0 : low) : low - 1
      }
      if (index < 0 || index >= list.length) return false
      goTo(index)
      return true
    },
    [goTo, isSplit, list, offsetOf, scrollerRef, splitRef],
  )

  const drawn = useCallback(() => {
    if (landing?.key === key && list.length > 0) {
      const index = landing.from === 'first' ? 0 : list.length - 1
      if (!isSplit && offsetOf(index) === null) return
      if (isSplit && !splitRef?.current) return
      landing = null
      goTo(index)
      // The view the keyboard was in went with the last file.
      if (document.activeElement === document.body) {
        scrollerRef.current?.focus({ preventScroll: true })
      }
      return
    }
    if (!isSplit) {
      const root = rootOf()
      if (root && at.current) frameChange(root, list[at.current.index] ?? null)
    }
  }, [goTo, isSplit, key, list, offsetOf, rootOf, scrollerRef, splitRef])

  // The first rows are drawn before the scroller's ref is set; the next draw waits for the highlighter.
  useLayoutEffect(drawn, [drawn])

  return useMemo(
    () => ({ current, goTo, select, clear, onScroll, step, drawn }),
    [current, goTo, select, clear, onScroll, step, drawn],
  )
}

const VIEW = '[data-diff-tab]'
const TERMINAL_SELECTOR = '.xterm, [data-terminal], [data-bottom-terminal]'

export interface ActiveDiffStepper {
  canPrevious: boolean
  canNext: boolean
  step: (direction: StepDirection) => void
}

interface RegisteredDiffStepper extends ActiveDiffStepper {
  view: RefObject<HTMLElement | null>
}

const registeredSteppers = new Set<RegisteredDiffStepper>()
const stepperListeners = new Set<() => void>()

function notifyDiffSteppers(): void {
  for (const listener of stepperListeners) listener()
}

/** Subscribes to changes in mounted diff tabs and their next/previous change availability. */
export function subscribeDiffStepper(listener: () => void): () => void {
  stepperListeners.add(listener)
  return () => {
    stepperListeners.delete(listener)
  }
}

function hasBlockingDialog(ignoreSearch: boolean): boolean {
  if (!ignoreSearch) return dialogOpen()
  if (typeof document === 'undefined') return false
  for (const el of document.querySelectorAll<HTMLElement>(
    '[role="dialog"], [role="alertdialog"]',
  )) {
    if (el.closest('[data-kettu-region="search"]')) continue
    if (el.checkVisibility({ visibilityProperty: true })) return true
  }
  return false
}

/**
 * Returns the currently visible diff tab's stepper using the same focus and dialog rules as
 * `useStepKeys`, or null when no diff tab can be stepped right now.
 */
export function activeDiffStepper(options?: { ignoreSearch?: boolean }): ActiveDiffStepper | null {
  if (typeof document === 'undefined' || registeredSteppers.size === 0) return null
  const ignoreSearch = options?.ignoreSearch === true
  const blocking = hasBlockingDialog(ignoreSearch)
  const candidates: { entry: RegisteredDiffStepper; el: HTMLElement }[] = []
  for (const entry of registeredSteppers) {
    const el = entry.view.current
    if (!el || !el.isConnected || !el.checkVisibility()) continue
    const inDialog = el.closest('[role=dialog]') !== null
    if (blocking ? !inDialog : inDialog) continue
    candidates.push({ entry, el })
  }
  if (candidates.length === 0) return null
  const active = document.activeElement
  const chosen =
    (active ? candidates.find(({ el }) => el.contains(active)) : undefined) ?? candidates[0]!
  return {
    canPrevious: chosen.entry.canPrevious,
    canNext: chosen.entry.canNext,
    step: chosen.entry.step,
  }
}

/** Registers a mounted diff preview so the Git menu and command palette can step its changes. */
export function useRegisterDiffStepper(
  view: RefObject<HTMLElement | null>,
  canPrevious: boolean,
  canNext: boolean,
  step: (direction: StepDirection) => void,
): void {
  const entryRef = useRef<RegisteredDiffStepper | null>(null)
  useEffect(() => {
    const entry: RegisteredDiffStepper = { view, canPrevious, canNext, step }
    entryRef.current = entry
    registeredSteppers.add(entry)
    notifyDiffSteppers()
    return () => {
      registeredSteppers.delete(entry)
      if (entryRef.current === entry) entryRef.current = null
      notifyDiffSteppers()
    }
    // Register once per mounted view ref; capability and callback updates run below.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- view ref is stable across renders
  }, [view])

  useEffect(() => {
    const entry = entryRef.current
    if (!entry) return
    const changed = entry.canPrevious !== canPrevious || entry.canNext !== canNext
    entry.canPrevious = canPrevious
    entry.canNext = canNext
    entry.step = step
    if (changed) notifyDiffSteppers()
  }, [canPrevious, canNext, step])
}

/** Next/Previous change shortcuts (F7 / Shift+F7 by default) step through the active diff view. */
export function useStepKeys(
  view: RefObject<HTMLElement | null>,
  step: (direction: StepDirection) => void,
): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (isShortcutRecordingActive()) return
      const overrides = useSettingsStore.getState().settings.shortcuts?.overrides
      const nextBinding = resolveShortcut('gitNextChange', overrides)
      const prevBinding = resolveShortcut('gitPreviousChange', overrides)
      let direction: StepDirection | null = null
      if (matchesShortcutEvent(event, nextBinding, platform)) direction = 1
      else if (matchesShortcutEvent(event, prevBinding, platform)) direction = -1
      if (direction === null) return
      const own = view.current
      if (!own?.checkVisibility()) return
      // A program in a terminal has function keys of its own.
      if (event.target instanceof Element && event.target.closest(TERMINAL_SELECTOR)) return
      const dialog = own.closest('[role=dialog]')
      if (!dialog && dialogOpen()) return
      const shown = [...document.querySelectorAll<HTMLElement>(VIEW)].filter(
        (one) => one.checkVisibility() && one.closest('[role=dialog]') === dialog,
      )
      const chosen = shown.find((one) => one.contains(document.activeElement)) ?? shown[0]
      if (chosen !== own) return
      event.preventDefault()
      step(direction)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [view, step])
}
