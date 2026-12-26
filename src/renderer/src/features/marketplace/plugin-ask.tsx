// A plugin's consent card for one computer, shown while installing it from another computer's list.

import { useEffect, useRef } from 'react'
import { shouldLandAfterPluginInstall, type PluginInstallStay } from '@shared/marketplace-computers'
import type { PluginSource } from '@shared/plugins'
import { scopeOfHost } from '@renderer/stores/host-scope'
import { usePluginInstall } from './plugin-hooks'
import type { PluginMeta } from './plugin-install'

/** Reads the package on the computer and shows its consent card; calls `onDone` once it is closed. */
export function PluginAsk({
  source,
  hostId,
  meta,
  stay,
  onDone,
}: {
  source: PluginSource
  hostId: string | null
  meta: PluginMeta
  stay?: PluginInstallStay
  onDone: () => void
}) {
  const install = usePluginInstall()
  const started = useRef(false)
  const stayRef = useRef(stay)
  const onDoneRef = useRef(onDone)

  useEffect(() => {
    stayRef.current = stay
    onDoneRef.current = onDone
  }, [stay, onDone])

  useEffect(() => {
    if (started.current) return
    started.current = true
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      onDoneRef.current()
    }
    void install
      .start(source, {
        scope: scopeOfHost(hostId),
        meta,
        stay: () => !shouldLandAfterPluginInstall(stayRef.current),
        onClose: finish,
      })
      .then((ok) => {
        if (!ok) finish()
      })
    // The install starts once, when the card is first asked for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return <>{install.dialogs}</>
}
