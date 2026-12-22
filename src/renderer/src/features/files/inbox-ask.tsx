// Another device offers this computer a file while "Ask before receiving files" is on.

import { useEffect, useRef, useState } from 'react'
import { Cancel01Icon, File01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { InboxAsk } from '@shared/remote/inbox'
import { Icon } from '@renderer/components/affect/app-shell'
import { PermissionRequest } from '@renderer/components/affect/permission-request'
import { Trans } from '@renderer/components/trans'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { formatStorageBytes } from '@renderer/stores/remote-data-services'
import { useOverlayPresence } from '@renderer/stores/overlays'

// The next offer takes the answered one's place, under a pointer that may still be clicking.
const UNSEEN_MS = 500

/** Mounted once for the window: the first offer that waits, and how many wait behind it. */
export function InboxAskPrompt() {
  const [asks, setAsks] = useState<InboxAsk[]>([])

  useEffect(() => {
    let current = true
    const off = window.kettu.remote.onInboxAsks((next) => {
      current = false
      setAsks(next)
    })
    window.kettu.remote
      .pendingInboxAsks()
      .then((pending) => {
        if (current) setAsks(pending)
      })
      .catch((error: unknown) => console.error('Could not read the inbox requests', error))
    return () => {
      current = false
      off()
    }
  }, [])

  const first = asks[0]
  return first ? <Ask key={first.askId} ask={first} waiting={asks.length - 1} /> : null
}

function Ask({ ask, waiting }: { ask: InboxAsk; waiting: number }) {
  const { t } = useTranslation('files')
  const shownAt = useRef(0)
  useEffect(() => {
    shownAt.current = performance.now()
  }, [])
  useOverlayPresence(true, { passive: true })

  const answer = (receive: boolean): void => {
    if (performance.now() - shownAt.current < UNSEEN_MS) return
    window.kettu.remote
      .answerInboxAsk(ask.askId, receive)
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  return (
    // A press on the card leaves the focus where it is, such as in the composer.
    <div className="ks-inbox-ask-slot" onMouseDown={(event) => event.preventDefault()}>
      <ProtectedSurface surface="permission" scope="thread" elevated>
        <PermissionRequest
          className="ks-permission ks-inbox-ask"
          agent={{ name: ask.deviceName }}
          action=""
          risk="safe"
          scopes={['once']}
          previewTitle={t('inboxAsk.file')}
          preview={[
            {
              id: ask.askId,
              label: ask.filename,
              meta: formatStorageBytes(ask.sizeBytes),
              icon: <Icon icon={File01Icon} size={14} />,
            },
          ]}
          reason={waiting > 0 ? t('inboxAsk.waiting', { count: waiting }) : undefined}
          decision={null}
          onDecisionChange={(decision) => {
            if (decision) answer(decision.allow)
          }}
          labels={{
            title: (device) => (
              <Trans
                t={t}
                i18nKey="inboxAsk.title"
                values={{ device }}
                components={{ b: <b dir="auto" /> }}
              />
            ),
            allow: () => (
              <>
                <Icon icon={Tick02Icon} size={14} />
                {t('inboxAsk.receive')}
              </>
            ),
            deny: (
              <>
                <Icon icon={Cancel01Icon} size={14} />
                {t('inboxAsk.decline')}
              </>
            ),
          }}
        />
      </ProtectedSurface>
    </div>
  )
}
