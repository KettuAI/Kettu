// How Kettu looks, on Installed: the theme in use with its picture, the other themes to put on, the
// packs of Bot avatars, and parts borrowed from a theme that is not the one in use.

import { useEffect, useMemo, useState } from 'react'
import {
  Alert02Icon,
  CodeIcon,
  Folder01Icon,
  Image01Icon,
  VolumeHighIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { InstalledAvatarPack } from '@shared/avatar-packs'
import { isComponentPack, packInUse, readThemeMix } from '@shared/theme-mix'
import { resolveEffectiveTheme } from '@shared/theme-tweaks'
import {
  BUILTIN_THEME_ID,
  THEME_MIX_PARTS,
  themeHasMixPart,
  themeVariant,
  type InstalledTheme,
  type Theme,
  type ThemeInstallResult,
  type ThemeMarketplaceInstallResult,
  type ThemeMix,
  type ThemeMixPart,
  type ThemeMode,
} from '@shared/themes'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { toast } from '@renderer/components/ui/toast'
import { SettingSelect } from '@renderer/features/settings/controls'
import { themeColors } from '@renderer/features/settings/theme-colors'
import { useReason } from '@renderer/features/settings/theme-reason'
import { requestThemeReplace } from '@renderer/features/settings/theme-replace-store'
import { useMarketplaceCatalogOffHere } from '@renderer/features/settings/use-cloud-off-here'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  localThemesPushVersion,
  syncLocalThemesAfterMutation,
  useThemesStore,
} from '@renderer/stores/themes'
import { CardsBeside } from './installed-cards'
import { PackDialog } from './installed-pack-dialog'
import { openPack, useShownPack } from './installed-pack-shown'
import { usePackUsers, wearTheme } from './installed-parts'
import { HereRow, RowList } from './installed-rows'
import type { HereThing } from './installed-things'
import { UseHereButton } from './installed-use-here'
import type { InstalledWork } from './installed-work'
import { CardGrid, MarketCard, type CardNote } from './market-cards'
import { FacesPicture, ThemePicture } from './market-pictures'
import { CardButton, CardState, MarketButton, Shelf, Tray, TrayLine } from './market-ui'
import { opens } from './market-rows'
import { PackAvatarThumb } from './pack-faces'
import { ComponentPackPreview, ThemeComponentsMix } from './theme-components'
import { useFirstLoadable, useListingCover, useThemePreviewImages } from './theme-preview-image'

type ThemeThing = Extract<HereThing, { is: 'theme' }>
type PackThing = Extract<HereThing, { is: 'pack' }>

/** Faces shown of a pack, as many as its card has room for. */
const FACES = 5

export function LooksList({ things, work }: { things: readonly HereThing[]; work: InstalledWork }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const { chosen, failed, installed } = useThemesStore((s) => s.state)
  const themes = things.filter((thing) => thing.is === 'theme')
  const packs = things.filter((thing) => thing.is === 'pack')
  const cards = things.filter((thing) => thing.is === 'card')
  const here = hostId === null
  const inUse = here
    ? themes.find((thing) => (thing.theme?.id ?? BUILTIN_THEME_ID) === (failed ? null : chosen))
    : undefined
  const others = themes.filter((thing) => thing !== inUse)
  const shownPack = useShownPack((s) => s.id)
  // A pack asked for from a search is shown once, not again on the next visit.
  useEffect(() => () => useShownPack.setState({ id: null }), [])

  return (
    <>
      {here && <Recovery />}
      {inUse && <InUse thing={inUse} work={work} />}
      {others.length > 0 && (
        <Shelf title={t(inUse ? 'market.installed.others' : 'market.uses.theme')}>
          <CardGrid>
            {others.map((thing) => (
              <LookCard key={thing.key} thing={thing} work={work} here={here} />
            ))}
          </CardGrid>
        </Shelf>
      )}
      {packs.length > 0 && (
        <Shelf title={t('market.uses.avatarPack')}>
          <CardGrid>
            {packs.map((thing) => (
              <PackCard key={thing.key} thing={thing} />
            ))}
          </CardGrid>
        </Shelf>
      )}
      {cards.length > 0 && (
        <Shelf title={t('market.uses.card')}>
          <RowList>
            {cards.map((thing) => (
              <HereRow key={thing.key} thing={thing} work={work} />
            ))}
          </RowList>
        </Shelf>
      )}
      <CardsBeside things={things} />
      {here && <MixShelf installed={installed} />}
      {here && <ThemeComponentsMix installed={installed} />}
      {here && !failed && chosen !== BUILTIN_THEME_ID && <BackToKettu />}
      <PackDialog
        pack={packs.find((thing) => thing.pack.id === shownPack)?.pack ?? null}
        onClose={() => useShownPack.setState({ id: null })}
      />
    </>
  )
}

/** What a theme looks like with the changes the user made to it: its own picture, or it drawn. */
function LookPicture({ thing }: { thing: ThemeThing }) {
  const { hostId } = useHostScope()
  const state = useThemesStore((s) => s.state)
  const { theme: item } = thing
  const theme: Theme | null =
    hostId === null
      ? resolveEffectiveTheme(state, item?.id ?? BUILTIN_THEME_ID)
      : (item?.theme ?? null)
  const cover = useListingCover(item?.marketplace?.listingId)
  const { image } = useFirstLoadable(
    useThemePreviewImages(hostId === null ? (item?.id ?? null) : null, theme, cover),
  )
  if (item && isComponentPack(item)) return <ComponentPackPreview item={item} />
  const colors = (mode: ThemeMode) =>
    // Kettu's own look is no theme file, and has both modes.
    theme === null || themeVariant(theme, mode) ? themeColors(theme, mode) : undefined
  return <ThemePicture light={colors('light')} dark={colors('dark')} image={image} />
}

function InUse({ thing, work }: { thing: ThemeThing; work: InstalledWork }) {
  const { t } = useTranslation('marketplace')
  const update = work.updates.get(thing.key)
  return (
    <div className="mkt-use" data-kettu-slot="marketplace-card" {...opens(thing.open)}>
      <LookPicture thing={thing} />
      <div>
        <span className="mkt-tag">{t('market.is.inUse')}</span>
        <h3>{thing.name}</h3>
        <p>{thing.line}</p>
        <div className="mkt-use__a">
          <MarketButton look="main" onClick={thing.open}>
            {t('market.do.customize')}
          </MarketButton>
          {update && (
            <MarketButton
              deed="new"
              busy={work.busy.has(thing.key)}
              disabled={work.offline}
              onClick={() => void update.run()}
            >
              {t('market.do.update')} {update.to}
            </MarketButton>
          )}
        </div>
      </div>
    </div>
  )
}

function LookCard({
  thing,
  work,
  here,
}: {
  thing: ThemeThing
  work: InstalledWork
  here: boolean
}) {
  const { t } = useTranslation('marketplace')
  const { theme, name } = thing
  const picks = useSettingsStore((s) => s.settings.appearance.themeComponents)
  const update = work.themeUpdates.get(thing.key) ?? work.updates.get(thing.key)
  const note: CardNote = update
    ? {
        tone: 'new',
        text: update.to ? t('market.is.updateReady', { version: update.to }) : t('market.is.newer'),
      }
    : {
        tone: 'dim',
        text: t(theme ? 'market.is.installed' : 'market.installed.builtIn'),
      }
  const drawn = here && theme && isComponentPack(theme) && packInUse(theme, picks)
  return (
    <MarketCard
      kind="theme"
      name={name}
      description={thing.line}
      maker={null}
      tile={null}
      picture={<LookPicture thing={thing} />}
      note={note}
      onOpen={thing.open}
      action={
        here && update ? (
          <CardButton
            deed="new"
            busy={work.busy.has(thing.key)}
            disabled={work.offline}
            label={t('market.do.update')}
            ariaLabel={t('row.action', { action: t('market.do.update'), name })}
            onClick={() => void update.run()}
          />
        ) : drawn ? (
          <CardState>{t('market.is.inUse')}</CardState>
        ) : here ? (
          <CardButton
            deed="own"
            label={t('market.do.use')}
            ariaLabel={t('row.action', { action: t('market.do.use'), name })}
            onClick={() => wearTheme(theme?.id ?? BUILTIN_THEME_ID)}
          />
        ) : (
          theme?.marketplace && <UseHereButton theme={theme} name={name} card />
        )
      }
    />
  )
}

function PackCard({ thing }: { thing: PackThing }) {
  const { t } = useTranslation('marketplace')
  const { hostId } = useHostScope()
  const { pack } = thing
  const bots = usePackUsers(pack)
  const characters = pack.avatars.length
  return (
    <MarketCard
      kind="avatarPack"
      name={thing.name}
      description={thing.line}
      maker={null}
      tile={null}
      picture={
        <FacesPicture packKey={packKey(pack)}>
          {pack.avatars.slice(0, FACES).map((avatar) => (
            <PackAvatarThumb
              key={avatar.id}
              pack={pack}
              avatar={avatar}
              state="idle"
              bare
              size={40}
              hostId={hostId}
            />
          ))}
        </FacesPicture>
      }
      note={{
        tone: 'dim',
        text:
          bots > 0
            ? t('market.installed.packUsed', { count: bots, value: bots, characters })
            : t('market.installed.packUnused', { characters }),
      }}
      onOpen={() => openPack(pack)}
      action={null}
    />
  )
}

/** A pack stands on the same ground here as on its card in the Marketplace. */
const packKey = ({ id, source }: InstalledAvatarPack): string =>
  source.kind === 'marketplace' ? source.listingId : id

const MIX_ICONS: Record<ThemeMixPart, IconSvgElement> = {
  backgrounds: Image01Icon,
  fileIcons: Folder01Icon,
  sounds: VolumeHighIcon,
  code: CodeIcon,
}

/** Parts a theme can lend without being the one in use; there only once an installed one can. */
function MixShelf({ installed }: { installed: readonly InstalledTheme[] }) {
  const { t } = useTranslation('marketplace')
  const appearance = useSettingsStore((s) => s.settings.appearance)
  const mix = useMemo(() => readThemeMix(appearance), [appearance])
  const parts = THEME_MIX_PARTS.map((part) => ({
    part,
    current: mix[part],
    lenders: installed.filter((item) => themeHasMixPart(item.theme, part)),
  })).filter(({ current, lenders }) => lenders.length > 0 || current !== 'theme')
  if (parts.length === 0) return null

  const choose = (part: ThemeMixPart, from: string) => {
    const next: ThemeMix = { ...appearance.themeMix }
    if (from === 'theme') delete next[part]
    else next[part] = from
    useSettingsStore
      .getState()
      .update({ appearance: { themeMix: next } })
      .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
  }

  return (
    <Shelf title={t('themes.mix.title')} note={t('themes.mix.description')}>
      <Tray>
        {parts.map(({ part, current, lenders }) => {
          const options = [
            { value: 'theme', label: t('themes.mix.followTheme') },
            { value: 'builtin', label: 'Kettu' },
            ...lenders.map((item) => ({ value: item.id, label: item.theme.name })),
          ]
          // One that lends it no more is still named while it is the one chosen.
          if (!options.some((option) => option.value === current)) {
            const name = installed.find((item) => item.id === current)?.theme.name ?? current
            options.push({ value: current, label: name })
          }
          const title = t(`themes.mix.parts.${part}.title`)
          return (
            <TrayLine
              key={part}
              icon={MIX_ICONS[part]}
              title={title}
              line={t(`themes.mix.parts.${part}.description`)}
            >
              <SettingSelect
                label={title}
                value={current}
                options={options}
                onChange={(from) => choose(part, from)}
              />
            </TrayLine>
          )
        })}
      </Tray>
    </Shelf>
  )
}

/** Kettu's own look in reach of a theme that draws over everything else. */
function BackToKettu() {
  const { t } = useTranslation('settings')
  return (
    <ProtectedSurface surface="theme-recovery" scope="settings" elevated>
      <div className="mkt-end">
        {t('appearance.theme.restoreDefaultDescription')}
        <MarketButton onClick={() => wearTheme(BUILTIN_THEME_ID)}>
          {t('appearance.theme.restoreDefault')}
        </MarketButton>
      </div>
    </ProtectedSurface>
  )
}

/**
 * The ways back from a theme that does not work, drawn so no theme can cover or restyle them: one
 * that could not be read, one a plugin brought that was left out, and Kettu's own look.
 */
function Recovery() {
  const { t } = useTranslation(['marketplace', 'settings'])
  const reason = useReason()
  const { useMarketplaceStore } = useHostScope()
  const catalogOff = useMarketplaceCatalogOffHere()
  const { failed, failedPlugins } = useThemesStore((s) => s.state)
  const [working, setWorking] = useState(false)
  const pluginThemes = (failedPlugins ?? []).filter((item) => item.id !== failed?.id)
  if (!failed && pluginThemes.length === 0) return null

  const warn = (message: string) => toast(message, undefined, { tone: 'warning' })
  const answered = async (
    result: ThemeInstallResult | ThemeMarketplaceInstallResult,
    push: number,
    file: string,
  ) => {
    if (result.status === 'conflict') {
      requestThemeReplace(result, (token) => {
        const version = localThemesPushVersion()
        window.kettu.themes
          .replace(token)
          .then((replaced) => answered(replaced, version, file))
          .catch((error: unknown) => warn(errorMessage(error)))
      })
    } else if (result.status === 'failed') {
      warn(
        t('settings:appearance.theme.installFailed', {
          file: 'file' in result ? result.file : file,
          reason: reason(result.error),
        }),
      )
    } else if (result.status === 'installed') {
      await syncLocalThemesAfterMutation(push)
      void useMarketplaceStore.getState().loadCommunityInstalled(true)
      toast(t('marketplace:themes.toast.reinstalled'), undefined, { tone: 'success' })
    }
  }
  const reinstall = async () => {
    if (!failed) return
    const listing = catalogOff ? null : failed.marketplace?.listingId
    const push = localThemesPushVersion()
    setWorking(true)
    try {
      await answered(
        listing
          ? await window.kettu.themes.installMarketplace(listing, { use: true })
          : await window.kettu.themes.install(),
        push,
        failed.id,
      )
    } catch (error) {
      warn(errorMessage(error))
    } finally {
      setWorking(false)
    }
  }

  return (
    <ProtectedSurface surface="theme-recovery" scope="settings" elevated>
      <Tray className="mkt-recovery">
        {failed && (
          <TrayLine
            icon={Alert02Icon}
            title={t('settings:appearance.theme.loadFailed', { id: failed.id })}
            line={t('settings:appearance.theme.loadFailedDescription', {
              reason: reason(
                failed.failure.code === 'invalid' ? failed.failure.error : failed.failure,
              ),
            })}
          >
            <MarketButton onClick={() => wearTheme(BUILTIN_THEME_ID)}>
              {t('settings:appearance.theme.useBuiltIn')}
            </MarketButton>
            <MarketButton deed="warn" busy={working} onClick={() => void reinstall()}>
              {!working && t('marketplace:themes.reinstall')}
            </MarketButton>
          </TrayLine>
        )}
        {pluginThemes.map((item) => (
          <TrayLine
            key={item.id}
            icon={Alert02Icon}
            title={t('settings:appearance.theme.pluginLoadFailed', {
              id: item.id,
              plugin: item.plugin.title,
            })}
            line={t('settings:appearance.theme.pluginLoadFailedDescription', {
              reason: reason(item.failure.code === 'invalid' ? item.failure.error : item.failure),
            })}
          />
        ))}
      </Tray>
    </ProtectedSurface>
  )
}
