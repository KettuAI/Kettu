// The page of a skill, wherever it comes from: before it is here, what it is for and what happens
// once it is installed; after, who has it. Both say how to use it and show its text.

import { useState, type ReactNode } from 'react'
import {
  ArrowReloadHorizontalIcon,
  ArrowUp02Icon,
  BotIcon,
  BubbleChatIcon,
  CommandLineIcon,
  Delete02Icon,
  Download04Icon,
  File02Icon,
  FolderSyncIcon,
  Robot01Icon,
  Shield01Icon,
  Upload04Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { skillTitle, type MarketSkill, type SkillFilesResult } from '@shared/marketplace'
import { SettingSwitch } from '@renderer/features/settings/controls'
import {
  useCloudOffHere,
  useMarketplaceCatalogOffHere,
} from '@renderer/features/settings/use-cloud-off-here'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { busyKey } from '@renderer/stores/marketplace'
import { useHostAway } from '@renderer/stores/window-host'
import { cancelSkillInstall, reloadKeptSkill, removeSkill, setSkillOn } from './actions'
import { useBotRow } from './bots-here'
import { checkInstalledSkillUpdate } from './detail-update-check'
import { useGiveFeedback } from './use-feedback'
import { useBusy, useSkillProgress } from './hooks'
import { ItemNotice, type ItemBack } from './item-frame'
import type { TalkAbout } from './item-social'
import { LeaveDialog } from './leave-dialog'
import { syncLocalSkills } from './local-skill-sync'
import { LocalSkillSyncDialog } from './local-skill-sync-dialog'
import { openPublishFolder } from './publish-flow'
import { ItemButton, ItemPage, MoreMenu, type ItemAction } from './market-item'
import { AskShelf } from './market-item-parts'
import type { Maker } from './makers'
import { MarketButton, MarketStatus, Shelf, Tray, TrayLine, type MarketFact } from './market-ui'
import { useHereWord } from './market-numbers'
import { useNamedCount } from './people-data'
import { openPlugin, usePluginItemOff, usePluginOfItem } from './plugin-hooks'
import { isPluginItem, pluginTitle } from './plugin-model'
import { tryInNewSession } from './ready'
import { SkillTextShelf, SkillUseShelf } from './skill-text'
import { bringsScripts } from './skill-files'
import { WhoShelf } from './who-shelf'

/** What a page knows of a skill, whether it comes from the catalog, a listing or the user. */
export interface SkillThing {
  /** The page's own key, which its open tab is remembered by. */
  item: string
  id: string
  name: string
  /** What agents call it. */
  slug: string
  line: string | null
  tile: (size: 'big' | 'row') => ReactNode
  maker: Maker | null
  /** Said after the kind, where there is no maker to name. */
  origin?: string
  kept: MarketSkill | null
  files: SkillFilesResult | null
  examples: readonly string[]
  /** The tools it lets agents use without asking. */
  tools: readonly string[]
  repository?: string | null
  website?: string | null
  /** What only a listing of the Kettu Marketplace has. */
  listed?: Pick<TalkAbout, 'listing' | 'mine' | 'version' | 'issues' | 'tips'>
  /** How many got it, for a listing; the others are counted by their name. */
  got?: number
  facts: readonly (MarketFact | null)[]
  /** Installs it; null where that is not to be had, as while something is in the way. */
  get: (() => void) | null
  /** In place of the main button of one that is not here, such as for a preview. */
  instead?: ReactNode
  /** How long a large one takes to come. */
  size?: string | null
  /** Its newer version, by name where it has one. */
  update?: { version: string | null; busy: boolean; run: () => void } | null
  notice?: ReactNode
  menu?: readonly (ItemAction | null)[]
  /** Its publisher's pictures and text. */
  shelves?: ReactNode
  /** The computers that have it. */
  computers?: ReactNode
  dialogs?: ReactNode
}

function useAbout(thing: SkillThing): TalkAbout {
  return {
    listing: null,
    mine: false,
    version: thing.kept?.version ?? null,
    ...thing.listed,
    name: thing.name,
    kind: 'skill',
    tile: thing.tile('row'),
    maker: thing.maker,
    installed: thing.kept !== null,
    repository: thing.repository ?? null,
    website: thing.website ?? null,
  }
}

function useSkillFacts(
  thing: SkillThing,
  about: TalkAbout,
): { facts: (MarketFact | null)[]; dialog: ReactNode } {
  const { t } = useTranslation('marketplace')
  const named = useNamedCount('skill', thing.listed ? null : thing.id)
  const count = thing.got ?? named
  const feedback = useGiveFeedback(about)
  const from = usePluginOfItem(thing.id)
  const has = bringsScripts(thing.files)
    ? t('market.facts.scripts')
    : thing.tools.length > 0
      ? t('redesign.skill.usesToolsCount', { count: thing.tools.length })
      : t('market.facts.textOnly')
  return {
    facts: [
      count
        ? { label: t('market.facts.installs'), value: count.toLocaleString(currentLocale()) }
        : null,
      { label: t('market.facts.contains'), value: has },
      ...thing.facts,
      from?.plugin
        ? {
            label: t('market.facts.partOf'),
            value: pluginTitle(from.plugin.contents, currentLocale()),
            onClick: () => openPlugin(from.plugin!.id, 'installed'),
          }
        : null,
      !thing.listed && thing.repository
        ? {
            label: t('market.facts.trouble'),
            value: t('market.facts.tellMaker'),
            onClick: feedback.open,
          }
        : null,
    ],
    dialog: feedback.dialog,
  }
}

/** What happens once it is here. */
function AfterSkillShelf({ thing }: { thing: SkillThing }) {
  const { t } = useTranslation('marketplace')
  const here = useHereWord()
  return (
    <Shelf title={t('market.item.afterInstall')}>
      <Tray>
        {bringsScripts(thing.files) ? (
          <TrayLine
            icon={CommandLineIcon}
            title={t('market.next.scripts')}
            line={t('market.next.scriptsLine')}
          />
        ) : (
          <TrayLine
            icon={File02Icon}
            title={t('market.next.text')}
            line={t('market.next.textLine')}
          />
        )}
        {thing.tools.length > 0 && (
          <TrayLine
            icon={Shield01Icon}
            title={t('get.skillSheet.toolsTitle')}
            line={<code>{thing.tools.join(', ')}</code>}
          />
        )}
        {thing.size && <TrayLine icon={Download04Icon} title={thing.size} />}
        <TrayLine
          icon={BotIcon}
          title={t('market.next.everyAgent', { computer: here })}
          line={t('market.next.everyAgentLine')}
        />
        <TrayLine
          icon={BubbleChatIcon}
          title={t('market.next.newSessions')}
          line={t('market.next.newSessionsLine')}
        />
      </Tray>
    </Shelf>
  )
}

export function SkillView({ thing, back }: { thing: SkillThing; back: ItemBack }) {
  return (
    <>
      {thing.kept ? (
        <SkillHere thing={thing} skill={thing.kept} back={back} />
      ) : (
        <SkillNew thing={thing} back={back} />
      )}
      {thing.dialogs}
    </>
  )
}

/** How far a skill read file by file has come, with the way to stop it. */
function useReading(id: string, busy: boolean): ReactNode {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const progress = useSkillProgress(id)
  if (!busy || !progress) return undefined
  return (
    <ItemNotice icon={Download04Icon} title={t('skill.filesRead', progress)}>
      <MarketButton onClick={() => cancelSkillInstall(scope, id)}>
        {t('market.do.cancel')}
      </MarketButton>
    </ItemNotice>
  )
}

/** Before it is here. */
function SkillNew({ thing, back }: { thing: SkillThing; back: ItemBack }) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const busy = useBusy(busyKey('skill', thing.id))
  const reading = useReading(thing.id, busy)
  const about = useAbout(thing)
  const { facts, dialog } = useSkillFacts(thing, about)
  return (
    <ItemPage
      item={thing.item}
      back={back}
      tile={thing.tile('big')}
      name={thing.name}
      kindLabel={t('kind.skill')}
      line={thing.line}
      about={about}
      action={
        thing.instead ?? (
          <ItemButton
            deed="get"
            busy={busy}
            disabled={offline || !thing.get}
            onClick={() => thing.get?.()}
          >
            {t(busy ? 'market.is.installing' : 'market.do.install')}
          </ItemButton>
        )
      }
      menu={<MoreMenu name={thing.name} actions={thing.menu ?? []} />}
      facts={facts}
      notice={reading ?? thing.notice}
    >
      <AskShelf prompts={thing.examples} />
      <AfterSkillShelf thing={thing} />
      <SkillUseShelf name={thing.slug} />
      {thing.shelves}
      <SkillTextShelf files={thing.files} />
      {thing.computers}
      {dialog}
    </ItemPage>
  )
}

/** Over a skill of the user's own folder: that the folder changed, or can not be read. */
function useSourceNotice(skill: MarketSkill, busy: boolean): ReactNode {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const source = scope.useMarketplaceStore((s) => s.localSkillSources[skill.id])
  if (skill.source !== 'local' || !source || source.state === 'same') return undefined
  const changed = source.state === 'changed'
  const state = changed && source.problem ? 'blocked' : source.state
  return (
    <ItemNotice
      icon={FolderSyncIcon}
      warn={!changed || Boolean(source.problem)}
      title={t(`skills.source.${state}`)}
      line={t(`skills.source.${state}Note`, { reason: source.problem })}
    >
      {changed && !source.problem && (
        <MarketButton deed="new" busy={busy} onClick={() => void syncLocalSkills(scope, [skill])}>
          {t('skills.source.sync')}
        </MarketButton>
      )}
    </ItemNotice>
  )
}

/** Once it is here. */
function SkillHere({
  thing,
  skill,
  back,
}: {
  thing: SkillThing
  skill: MarketSkill
  back: ItemBack
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const offline = useHostAway(scope.hostId) !== null
  const cloudOff = useCloudOffHere()
  const catalogOff = useMarketplaceCatalogOffHere()
  const busy = useBusy(busyKey('skill', skill.id))
  const reading = useReading(skill.id, busy)
  const source = useSourceNotice(skill, busy)
  const known = scope.useMarketplaceStore((s) => s.localSkillSources[skill.id])
  const botRow = useBotRow('skill', skill)
  const [removing, setRemoving] = useState(false)
  const about = useAbout(thing)
  const { facts, dialog } = useSkillFacts(thing, about)
  const fromPlugin = isPluginItem(skill.id)
  const pluginOff = usePluginItemOff(skill.id)
  const local = skill.source === 'local'
  const { update } = thing

  const notice =
    reading ??
    thing.notice ??
    source ??
    (update && (
      <ItemNotice
        icon={ArrowUp02Icon}
        title={
          update.version
            ? t('market.is.updateReady', { version: update.version })
            : t('market.is.newer')
        }
      >
        <MarketButton deed="new" busy={update.busy} disabled={offline} onClick={() => update.run()}>
          {t('market.do.update')}
        </MarketButton>
      </ItemNotice>
    ))
  const status = !skill.on
    ? { tone: 'off' as const, word: t('market.is.off') }
    : update
      ? {
          tone: 'new' as const,
          word: update.version
            ? t('market.is.updateReady', { version: update.version })
            : t('market.is.newer'),
        }
      : { tone: 'ok' as const, word: t('market.is.on') }
  return (
    <ItemPage
      item={thing.item}
      back={back}
      tile={thing.tile('big')}
      name={thing.name}
      kindLabel={[t('kind.skill'), thing.origin].filter(Boolean).join(' · ')}
      line={thing.line}
      about={about}
      action={
        skill.on ? (
          <ItemButton deed="own" onClick={() => tryInNewSession(scope.hostId)}>
            {t('market.do.tryNew')}
          </ItemButton>
        ) : (
          <ItemButton
            deed="own"
            disabled={pluginOff}
            onClick={() => void setSkillOn(scope, skill.id, true)}
          >
            {t('market.do.turnOn')}
          </ItemButton>
        )
      }
      menu={
        <MoreMenu
          name={thing.name}
          actions={[
            ...(thing.menu ?? []),
            fromPlugin || local
              ? null
              : {
                  label: t('updates.check'),
                  icon: ArrowReloadHorizontalIcon,
                  onSelect: () => {
                    void checkInstalledSkillUpdate({
                      scope,
                      skill,
                      name: skillTitle(skill),
                      cloudOff: catalogOff,
                    })
                  },
                },
            local
              ? {
                  label: t(known ? 'skills.source.sync' : 'skills.reload'),
                  icon: FolderSyncIcon,
                  disabled: busy || offline,
                  onSelect: () => {
                    void (known ? syncLocalSkills(scope, [skill]) : reloadKeptSkill(scope, skill))
                  },
                }
              : null,
            local && !isWeb && !cloudOff && skill.origin
              ? {
                  label: t('v2.publishHere'),
                  icon: Upload04Icon,
                  onSelect: () => openPublishFolder({ path: skill.origin, draftId: null }),
                }
              : null,
            // What came with a plugin leaves with it, so there is nothing to remove alone.
            fromPlugin
              ? null
              : {
                  label: t('market.do.uninstall'),
                  icon: Delete02Icon,
                  danger: true,
                  divider: true,
                  onSelect: () => setRemoving(true),
                },
          ]}
        />
      }
      state={
        <>
          <MarketStatus tone={status.tone}>{status.word}</MarketStatus>
          <SettingSwitch
            label={t('listing.switch', { name: thing.name })}
            checked={skill.on}
            disabled={pluginOff}
            onChange={(on) => void setSkillOn(scope, skill.id, on)}
          />
        </>
      }
      facts={facts}
      notice={notice || undefined}
      part={{
        kind: 'skill',
        kindName: t('kind.skill'),
        name: thing.name,
        publisher: thing.maker?.name ?? null,
        verified: thing.maker?.verified,
        description: thing.line,
        on: skill.on,
        status: status.word,
        tone: status.tone === 'new' ? 'update' : status.tone,
        parts: { icon: thing.tile('big') },
      }}
    >
      <WhoShelf kind="skill" item={skill} name={thing.name} />
      <AskShelf prompts={thing.examples} installed={skill.on} />
      <SkillUseShelf name={skill.name} />
      {thing.shelves}
      <SkillTextShelf files={thing.files} />
      {thing.computers}
      {dialog}
      {local && <LocalSkillSyncDialog />}
      <LeaveDialog
        open={removing}
        onOpenChange={setRemoving}
        tile={thing.tile('row')}
        name={thing.name}
        kindLabel={t('kind.skill')}
        rows={[
          {
            key: 'files',
            icon: File02Icon,
            title: t('market.leave.files'),
            note: t(local ? 'market.leave.filesCopyLine' : 'market.leave.filesLine'),
          },
          ...botRow.map((row) => ({ ...row, icon: Robot01Icon })),
        ]}
        action={async () => {
          await removeSkill(scope, skill.id)
          // One that is still listed shows how to get it again; any other has no page left.
          if (!thing.get && !thing.listed) back.onBack()
        }}
      />
    </ItemPage>
  )
}
