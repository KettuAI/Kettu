// A code block of a reply in a language a plugin draws: the plugin's view of it, with the code a
// click away. While the block is still written, and wherever no plugin draws it, it is code.

import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PLUGIN_CODE_CHARS } from '@shared/plugin-slot-content'
import type { PluginViewPlace } from '@shared/plugin-views'
import { useSessionHost } from '@renderer/features/session/entries/session-host'
import {
  BlockCopy,
  BlockFrame,
  BlockSpacer,
  PreviewSourceSwitch,
} from '@renderer/features/session/markdown/block-frame'
import { CodeBody } from '@renderer/features/session/markdown/code-body'
import { CodeFrame, type BlockProps } from '@renderer/features/session/markdown/code-frame'
import { EntryOwner, SlotView } from './slot-view'
import type { PluginEntry } from './entry'
import { usePluginEntries } from './use-entries'

export function FenceSlot({ sessionId, ...block }: BlockProps & { sessionId: string }) {
  const { hostId } = useSessionHost(sessionId)
  const { language, code, isIncomplete } = block
  const [entry] = usePluginEntries('code.fence', hostId, { languages: language })
  if (!entry || isIncomplete || code.length > PLUGIN_CODE_CHARS) return <CodeFrame {...block} />
  if (entry.plugin.surface.missing.length > 0) return <CodeFrame {...block} />
  return <Drawn entry={entry} sessionId={sessionId} {...block} />
}

function Drawn({
  entry,
  sessionId,
  code,
  language,
}: BlockProps & { entry: PluginEntry; sessionId: string }) {
  const { t } = useTranslation('session')
  const [source, setSource] = useState(false)
  const { id } = entry
  const place = useMemo<PluginViewPlace>(
    () => ({ sessionId, about: { kind: 'code', entry: id, language, code } }),
    [sessionId, id, language, code],
  )
  return (
    <BlockFrame
      header={
        <>
          <span className="block-frame-lang">{language}</span>
          <EntryOwner entry={entry} />
          <BlockSpacer />
          <PreviewSourceSwitch
            source={source}
            onChange={setSource}
            labels={{
              group: t('block.view'),
              preview: t('block.preview'),
              source: t('block.source'),
            }}
          />
          <div className="block-frame-tools">
            <BlockCopy text={code} label={t('block.copy')} />
          </div>
        </>
      }
    >
      {source ? (
        <CodeBody code={code} language={language} />
      ) : (
        <SlotView entry={entry} place={place} />
      )}
    </BlockFrame>
  )
}
