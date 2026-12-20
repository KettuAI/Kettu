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
  const shown = useRef(false)
  const stayRef = useRef(stay)
  const showing = Boolean(install.dialogs)

  useEffect(() => {
    stayRef.current = stay
  }, [stay])

  useEffect(() => {
    if (started.current) return
    started.current = true
    void install
      .start(source, {
        scope: scopeOfHost(hostId),
        meta,
        stay: () => !shouldLandAfterPluginInstall(stayRef.current),
      })
      .then((ok) => {
        if (!ok) onDone()
      })
    // The install starts once, when the card is first asked for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (showing) shown.current = true
    else if (shown.current) onDone()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showing])

  return <>{install.dialogs}</>
}
