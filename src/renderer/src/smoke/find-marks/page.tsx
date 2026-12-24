// The page find-marks.test.ts opens in a real Chromium: a session's thread with its find bar, whose
// host answers with the messages the test names.
import '../setup'
import '@renderer/styles/globals.css'
import { createRoot } from 'react-dom/client'
import type { SessionFindMatch } from '@shared/agent-host'
import { threadFromSnapshot, type SessionView, type ThreadEntry } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { Thread } from '@renderer/features/session/thread'
import { applyLanguage } from '@renderer/lib/i18n'
import { setDiffStyle } from '@renderer/stores/diff-style'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThreadsStore } from '@renderer/stores/threads'

export interface FindMarksThread {
  entries: ThreadEntry[]
  matches: SessionFindMatch[]
  /** Folds the steps of a finished turn. */
  fold: boolean
}

/** What a name paints: each range's text, its place in the document and the color it has there. */
export interface PaintedMark {
  text: string
  line: string
  inDiff: boolean
  shown: boolean
  color: string
}

const SESSION = 'find-marks'
const session: SessionView = {
  id: SESSION,
  agentId: 'claude-code',
  projectPath: '/project',
  acpSessionId: null,
  status: 'ready',
  title: null,
  config: [],
  commands: [],
  usage: null,
  error: null,
  turnStartedAt: null,
  turnStartUsed: null,
  createdAt: 1,
  updatedAt: 1,
  parentId: null,
  origin: 'user',
  subagent: null,
  routine: null,
  queue: [],
  queuePaused: false,
}

function paintedMarks(name: string): PaintedMark[] {
  return [...(CSS.highlights.get(name) ?? [])].map((range) => {
    const at = range.startContainer.parentElement!
    const box = (range as Range).getBoundingClientRect()
    return {
      text: String(range),
      line: at.closest('[data-line], p')?.textContent?.trim() ?? '',
      inDiff: at.getRootNode() instanceof ShadowRoot,
      shown: at.isConnected && box.height > 0 && box.top >= 0 && box.bottom <= window.innerHeight,
      color: getComputedStyle(at, `::highlight(${name})`).backgroundColor,
    }
  })
}

const page = {
  show({ entries, matches, fold }: FindMarksThread): void {
    Object.assign(window.kettu, {
      agents: {
        request: (method: string) =>
          method === 'sessions.find'
            ? Promise.resolve({ matches, capped: false, indexing: null })
            : new Promise(() => {}),
      },
    })
    const { settings } = useSettingsStore.getState()
    useSettingsStore.setState({
      loaded: true,
      settings: { ...settings, thread: { ...settings.thread, autoCollapseAfterTurn: fold } },
    })
    useThreadsStore.setState({
      replicas: {
        [SESSION]: {
          seq: 1,
          status: 'ready',
          error: null,
          older: null,
          gap: null,
          state: threadFromSnapshot({ session, entries, seq: 1 }),
        },
      },
    } as never)
    createRoot(document.getElementById('root')!).render(
      <TooltipProvider>
        <div className="ks-session relative flex h-screen min-h-0 flex-col">
          <Thread
            sessionId={SESSION}
            projectPath="/project"
            agentName="Agent"
            working={false}
            commenting={false}
          />
        </div>
      </TooltipProvider>,
    )
  },
  openFind: () => emitAppEvent({ kind: 'find-in-session' }),
  setDiffStyle,
  setTheme: (theme: 'light' | 'dark') => {
    document.documentElement.dataset.theme = theme
  },
  painted: () => ({ others: paintedMarks('find-match'), current: paintedMarks('find-current') }),
}

export type FindMarksPage = typeof page

applyLanguage('en')
Object.assign(window, { findMarks: page })
