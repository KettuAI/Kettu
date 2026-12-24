// Asking about the artifact beside a session: it goes to the composer that shows for that session,
// and to a box over the artifact when none does, so a press is never lost.
import { useRef } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MotionGlobalConfig } from 'motion/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ArtifactSummary } from '@shared/artifacts'
import type { AgentId } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import type { EditorState } from '@renderer/features/artifacts/editor'
import type { ShownVersion } from '@renderer/features/artifacts/use-artifact'
import { useViewerTools } from '@renderer/features/artifacts/viewer-tools'
import { Composer } from '@renderer/features/session/composer/composer'
import { onHost } from '@renderer/lib/host-paths'
import { applyLanguage } from '@renderer/lib/i18n'
import type { ViewerMode } from '@renderer/stores/artifact-viewer'
import { setPaneSelection } from '@renderer/stores/artifacts'
import { useThreadsStore } from '@renderer/stores/threads'
import { useViewStore } from '@renderer/stores/view'
import { seedStores, settle } from './fixtures'

// happy-dom tells of a selection change at once, in the middle of the editor's own update.
document.addEventListener('selectionchange', (event) => event.stopImmediatePropagation())
MotionGlobalConfig.skipAnimations = true

const SESSION = 'finished'
const HOST = '0123456789abcdef0123456789abcdef'
const PROJECT = '/code/harbor'
const WORKTREE = '/code/.worktrees/harbor-1'
const TITLE = 'Harbor plan'

const SHOWN: ShownVersion = {
  version: 1,
  title: TITLE,
  files: 1,
  canvas: null,
  doc: null,
  paths: new Set(['index.html']),
  sums: null,
  loadFrom: new Map(),
}
const EDITING: EditorState = {
  mode: null,
  picked: null,
  pickedGroup: null,
  pin: null,
  hoverPin: null,
  typing: false,
}

function Viewer({
  id,
  mode,
  panel,
  folder,
}: {
  id: string
  mode: ViewerMode
  panel: string
  folder: string
}) {
  const area = useRef<HTMLDivElement>(null)
  const tools = useViewerTools({
    id,
    title: TITLE,
    summary: {
      id,
      title: TITLE,
      project: folder,
      version: 1,
      sessionId: SESSION,
    } as ArtifactSummary,
    shown: SHOWN,
    head: 1,
    latest: true,
    editable: 'yes',
    mode,
    right: null,
    picked: null,
    editor: null,
    editing: EDITING,
    threads: [],
    commentsError: null,
    versions: [],
    versionsError: null,
    walk: null,
    onStep: () => {},
    presence: null,
    doc: null,
    page: null,
    beside: { panel, projectPath: folder },
    content: { reveal: () => null },
    area,
    root: area,
  })
  return (
    <div ref={area}>
      <button type="button" onClick={() => tools.askWhole()}>
        Ask about it
      </button>
      {tools.overlay}
    </div>
  )
}

interface Scene {
  id?: string
  mode?: ViewerMode
  panel?: string
  project?: string
  folder?: string
  /** How the session's composer is: in sight, under the maximized panel, or not there. */
  composer?: 'shown' | 'covered' | 'none'
}

async function ask({
  id = 'art-1',
  mode = 'view',
  panel = SESSION,
  project = PROJECT,
  folder = project,
  composer = 'shown',
}: Scene): Promise<void> {
  useThreadsStore.setState({
    replicas: {
      [SESSION]: {
        state: {
          order: [],
          byId: {},
          session: {
            id: SESSION,
            agentId: 'codex' as AgentId,
            projectPath: project,
            status: 'ready',
            origin: 'user',
            parentId: null,
            title: SESSION,
            commands: [],
            config: [],
            queue: [],
          },
        },
      },
    } as never,
  })
  useViewStore.setState({
    sidePane: { [panel]: 'artifact' },
    sideDoc: { [panel]: `artifact:${id}` },
  } as never)
  render(
    <TooltipProvider>
      {composer !== 'none' && (
        <div inert={composer === 'covered'}>
          <Composer
            sessionId={SESSION}
            agentName="Codex"
            trayAgentId={'codex' as AgentId}
            trayHostId={null}
          />
        </div>
      )}
      <Viewer id={id} mode={mode} panel={panel} folder={folder} />
    </TooltipProvider>,
  )
  await settle()
  fireEvent.click(screen.getByRole('button', { name: 'Ask about it' }))
  await settle()
}

const inComposer = () => screen.queryByRole('button', { name: `Remove ${TITLE}` }) !== null
const askBox = () => screen.queryByRole('dialog', { name: 'Ask an agent' })

beforeEach(async () => {
  await applyLanguage('en')
  seedStores()
})

afterEach(() => {
  cleanup()
  setPaneSelection(null)
})

describe('Ask about an artifact beside a session', () => {
  for (const mode of ['view', 'comment'] as const) {
    it(`goes to the composer in ${mode}`, async () => {
      await ask({ mode })
      expect(inComposer()).toBe(true)
      expect(askBox()).toBeNull()
    })

    it(`goes to the composer of a session in a worktree in ${mode}`, async () => {
      await ask({ mode, folder: WORKTREE })
      expect(inComposer()).toBe(true)
    })

    it(`goes to the composer for another computer's in ${mode}`, async () => {
      await ask({ mode, project: onHost(HOST, PROJECT), folder: onHost(HOST, WORKTREE) })
      expect(inComposer()).toBe(true)
    })

    for (const composer of ['covered', 'none'] as const) {
      it(`opens the ask box when the composer is ${composer} in ${mode}`, async () => {
        await ask({ mode, composer })
        expect(askBox()?.textContent).toContain(TITLE)
      })
    }

    it(`opens the ask box in Overview's drawer in ${mode}`, async () => {
      await ask({ mode, panel: `overview:${SESSION}`, composer: 'none' })
      expect(askBox()?.textContent).toContain(TITLE)
    })
  }
})
