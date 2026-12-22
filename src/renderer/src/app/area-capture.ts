// A captured area of the screen, on its way into the composer in use. One that no composer can
// take waits on a toast until the user attaches or discards it, so none is lost without a word.

import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { layerOpen } from '@renderer/lib/overlay-layers'
import { sessionsShown, useViewStore } from '@renderer/stores/view'
import { newSession } from './actions'
import { emitAppEvent, type CaptureAnswer } from './events'

// A composer that is about to show, as New session or the first view after a launch, takes a moment.
const COMPOSER_WAIT_MS = 3_000
const LAUNCH_WAIT_MS = 20_000
const LOOK_EVERY_MS = 100

const pause = () => new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS))

/** Takes every capture main holds, one after another. */
export async function takeAreaCaptures(): Promise<void> {
  try {
    for (;;) {
      const result = await window.kettu.areaCapture.take()
      if (!result) return
      if (result.kind === 'captured') {
        const png = new Uint8Array(result.png)
        void attachCapture(new File([png], 'screenshot.png', { type: 'image/png' }))
      } else if (result.kind === 'no-permission') {
        explainPermission()
      } else {
        toast(i18n.t('composer:areaCapture.failed'), undefined, { tone: 'warning' })
      }
    }
  } catch (error) {
    toast(i18n.t('composer:areaCapture.failed'), undefined, {
      tone: 'warning',
      description: errorMessage(error),
    })
  }
}

async function attachCapture(file: File): Promise<void> {
  const launched = Date.now() + LAUNCH_WAIT_MS
  while (useViewStore.getState().main.kind === 'launch' && Date.now() < launched) await pause()
  const { main } = useViewStore.getState()
  // A page without a session, such as Usage: a new session takes the picture.
  if (!sessionsShown(main) && main.kind !== 'bot' && main.kind !== 'launch') newSession()
  const until = Date.now() + COMPOSER_WAIT_MS
  let answer = offer(file)
  while (answer === null && Date.now() < until) {
    await pause()
    answer = offer(file)
  }
  if (answer?.kind !== 'attached') {
    keepForLater(file, answer?.reason ?? i18n.t('composer:areaCapture.noComposer'))
  } else if (useViewStore.getState().settings.open || layerOpen()) {
    // The composer is covered, so its new tile does not show.
    toast(i18n.t('composer:areaCapture.attached'), undefined, { tone: 'success' })
  }
}

/** What the composer in use said to the picture; null when there is none. */
function offer(file: File): CaptureAnswer | null {
  let answer: CaptureAnswer | null = null
  emitAppEvent({
    kind: 'attach-capture',
    file,
    // The first composer to take the event has it.
    take: (decide) => {
      answer ??= decide()
    },
  })
  return answer
}

function keepForLater(file: File, reason: string): void {
  toast(
    reason,
    { label: i18n.t('composer:areaCapture.attach'), onClick: () => void attachCapture(file) },
    {
      tone: 'warning',
      description: i18n.t('composer:areaCapture.kept'),
      duration: Infinity,
      secondaryAction: { label: i18n.t('composer:areaCapture.discard'), onClick: () => {} },
    },
  )
}

let permissionNotice: ReturnType<typeof setTimeout> | null = null
const PERMISSION_NOTICE_MS = 12_000

/** Says where to allow it; while that shows, pressing the shortcut again adds no second one. */
function explainPermission(): void {
  if (permissionNotice !== null) return
  permissionNotice = setTimeout(() => {
    permissionNotice = null
  }, PERMISSION_NOTICE_MS)
  toast(
    i18n.t('composer:areaCapture.permissionTitle'),
    {
      label: i18n.t('composer:areaCapture.openSettings'),
      onClick: () =>
        void window.kettu.computer
          .requestPermission('screen-recording')
          .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' })),
    },
    {
      tone: 'warning',
      description: i18n.t('composer:areaCapture.permissionBody'),
      duration: PERMISSION_NOTICE_MS,
    },
  )
}
