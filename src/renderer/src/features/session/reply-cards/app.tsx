import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { validateGenUiHtml, type GenUiState } from '@shared/genui'
import type { ReplyCard } from '@shared/reply-cards'
import { GenUiHtmlFrame } from '../genui/genui-html-frame'
import { TurnDots } from '../turn-dots'
import { useCard } from './card-context'

const nothing = () => {}

/** A page the agent wrote for this reply, in the sandbox other pages of agents run in. */
export function AppCard({ card }: { card: ReplyCard }) {
  const { t } = useTranslation('session')
  const { sessionId, memory, remember, send } = useCard()
  const [state, setState] = useState<GenUiState>({})
  const box = useRef<HTMLDivElement>(null)
  const submit = useCallback(
    ({ label, summary, action }: { label?: string; summary?: string; action: string }) => {
      // Only a press inside the page speaks for the user: one that sends by itself, as it loads or
      // on a timer, could keep a conversation going without them.
      const pressed =
        navigator.userActivation.isActive && box.current?.contains(document.activeElement)
      if (!pressed) return
      const said = summary ?? label ?? action
      send(said, said)
    },
    [send],
  )
  if (!card.done) {
    return (
      <div className="rc-app-wait">
        <TurnDots phase="working" />
        <span>{t('cards.app.drawing')}</span>
      </div>
    )
  }
  const html = (card.raw ?? '').trim()
  const checked = validateGenUiHtml(html)
  if (!checked.ok) return <p className="rc-text">{t('cards.app.failed')}</p>
  return (
    <div ref={box} className="rc-app">
      <GenUiHtmlFrame
        title={card.set.title ?? t('cards.app.name')}
        html={checked.value}
        initialHeight={memory.height ?? (Number(card.set.height) || undefined)}
        onHeightChange={(height) => remember({ height })}
        state={state}
        readOnly={sessionId === null}
        onStateChange={setState}
        onSubmit={submit}
        onDismiss={nothing}
      />
    </div>
  )
}
