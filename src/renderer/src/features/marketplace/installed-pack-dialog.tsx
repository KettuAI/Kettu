// A pack of Bot avatars that came from a folder or GitHub, so no listing has a page for it: each of
// its characters, how it looks while its Bot works, waits or is done, and a way to uninstall it.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AVATAR_PACK_STATES,
  resolveAvatarLocalizedName,
  type AvatarPackState,
  type InstalledAvatarPack,
} from '@shared/avatar-packs'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useAvatarPacksStore } from '@renderer/stores/avatar-packs'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostScope } from '@renderer/stores/host-scope'
import { MarketDialog, MarketDialogBody, MarketDialogFoot, MarketDialogHead } from './market-dialog'
import { PackTile } from './market-tiles'
import { MarketButton } from './market-ui'
import { PackAvatarThumb } from './pack-faces'
import { chooseBotAvatar } from './ready'
import { useInstalledText } from './use-item-text'

export function PackDialog({
  pack,
  onClose,
}: {
  pack: InstalledAvatarPack | null
  onClose: () => void
}) {
  // What it showed last stays while it closes.
  const [last, setLast] = useState(pack)
  if (pack && pack !== last) setLast(pack)
  const shown = pack ?? last
  return (
    <MarketDialog open={pack !== null} onOpenChange={(open) => !open && onClose()} width="wide">
      {shown && <Characters pack={shown} onClose={onClose} />}
    </MarketDialog>
  )
}

function Characters({ pack, onClose }: { pack: InstalledAvatarPack; onClose: () => void }) {
  const { t, i18n } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const { name, description } = useInstalledText().avatarPack(pack)
  // Without a Bot there is nobody to give one to; with several, which one is asked first.
  const hasBots = useBotsStore((s) => Object.keys(s.byId).length > 0)
  const remove = useAvatarPacksStore((s) => s.remove)
  const [state, setState] = useState<AvatarPackState>('working')
  const [busy, setBusy] = useState(false)

  const uninstall = async () => {
    setBusy(true)
    try {
      await remove(pack.id, hostId)
      toast(t('appearance.removedToast', { name }))
      onClose()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
      setBusy(false)
    }
  }

  return (
    <>
      <MarketDialogHead
        tile={<PackTile item={null} pack={pack} />}
        title={name}
        line={
          description ||
          t('appearance.packFacts', { avatars: pack.avatars.length, states: pack.states.length })
        }
      />
      <MarketDialogBody>
        <SegmentedControl
          aria-label={t('appearance.previewStates')}
          variant="tray"
          value={state}
          onChange={setState}
          options={AVATAR_PACK_STATES.map((value) => ({
            value,
            label: t(`appearance.states.${value}`),
          }))}
        />
        <div className="mkt-cast">
          {pack.avatars.map((avatar) => (
            <figure key={avatar.id}>
              <PackAvatarThumb
                pack={pack}
                avatar={avatar}
                state={state}
                size={56}
                hostId={hostId}
              />
              <figcaption>
                {resolveAvatarLocalizedName(avatar.name, avatar.locales, i18n.language)}
              </figcaption>
            </figure>
          ))}
        </div>
      </MarketDialogBody>
      <MarketDialogFoot
        start={
          <MarketButton look="quiet" busy={busy} onClick={() => void uninstall()}>
            {t('market.do.uninstall')}
          </MarketButton>
        }
      >
        {hasBots && (
          <MarketButton
            look="main"
            onClick={() => {
              onClose()
              chooseBotAvatar()
            }}
          >
            {t('market.do.giveToBot')}
          </MarketButton>
        )}
      </MarketDialogFoot>
    </>
  )
}
