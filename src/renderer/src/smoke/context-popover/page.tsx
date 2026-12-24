// The page context-popover.test.ts opens in a real Chromium: the context button of a session, whose
// host answers what the test names.
import '../setup'
import './page.css'
import { createRoot, type Root } from 'react-dom/client'
import type { ContextBreakdown, ContextEstimates, ContextReport } from '@shared/context'
import type { SessionUsage } from '@shared/thread'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { ContextButton } from '@renderer/features/session/composer/usage'
import { applyLanguage } from '@renderer/lib/i18n'

export interface ContextButtonState {
  agentId: string
  agentName: string
  idle: boolean
  /** Reads through its connection, and has the host push each report. */
  direct: boolean
  live: boolean
  estimates: boolean
  usage: { used: number; size: number }
  context?: ContextReport
}

/** What a frame shows of the open popover. */
export interface PopoverFrame {
  height: number
  bottom: number
  skeletons: number
}

const breakdowns: (ContextBreakdown | null)[] = []
const requests: { method: string; at: number }[] = []
let estimates: ContextEstimates = { skills: [], mcpServers: [] }
let root: Root | null = null
let frames: PopoverFrame[] | null = null

const page = {
  /** `answers` are given to `sessions.context` in turn, the last one again and again. */
  host(answers: (ContextBreakdown | null)[], definitions: ContextEstimates) {
    breakdowns.splice(0, breakdowns.length, ...answers)
    estimates = definitions
    Object.assign(window.kettu, {
      agents: {
        request: (method: string) => {
          requests.push({ method, at: performance.now() })
          if (method === 'sessions.contextEstimates') return Promise.resolve(estimates)
          if (method === 'sessions.mcpServers') return Promise.resolve([])
          if (method !== 'sessions.context') return Promise.resolve(undefined)
          const answer = breakdowns.length > 1 ? breakdowns.shift()! : (breakdowns[0] ?? null)
          return new Promise((resolve) => setTimeout(() => resolve(answer), 30))
        },
      },
    })
  },
  show(state: ContextButtonState) {
    root ??= createRoot(document.getElementById('root')!)
    root.render(
      <TooltipProvider>
        <div style={{ position: 'fixed', right: 40, bottom: 24 }}>
          <ContextButton
            sessionId="context-popover"
            agentId={state.agentId as never}
            agentName={state.agentName}
            limitAgentId={null}
            idle={state.idle}
            closed={false}
            reports
            direct={state.direct}
            live={state.live}
            estimates={state.estimates}
            usage={{ ...state.usage, cost: null, tokens: null } as SessionUsage}
            context={state.context}
            limits={[]}
            holding={[]}
            account={null}
            model="Fake model"
          />
        </div>
      </TooltipProvider>,
    )
  },
  requests: (method: string) => requests.filter((request) => request.method === method).length,
  /** Notes the popover on every frame until `recorded`. */
  record() {
    const mine: PopoverFrame[] = (frames = [])
    const note = () => {
      if (frames !== mine) return
      const popup = document.querySelector('[data-slot="popover-content"]')
      const box = popup?.getBoundingClientRect()
      mine.push({
        height: box?.height ?? 0,
        bottom: box?.bottom ?? 0,
        skeletons: popup?.querySelectorAll('[data-kettu-slot="skeleton"]').length ?? 0,
      })
      requestAnimationFrame(note)
    }
    requestAnimationFrame(note)
  },
  recorded(): PopoverFrame[] {
    const mine = frames ?? []
    frames = null
    return mine
  },
  setTheme: (theme: 'light' | 'dark') => {
    document.documentElement.dataset.theme = theme
  },
}

export type ContextPopoverPage = typeof page

applyLanguage('en')
Object.assign(window, { contextPopover: page })
