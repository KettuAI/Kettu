// Listing page for a Marketplace Bot template (`bot-template`): shows avatar preview, full
// ROLE.md instructions, delivery-rule badge, recommended grants/skills/MCP/routines, created Bots,
// and diff-gated version updates.

import { useEffect, useState } from 'react'
import {
  ArrowUp02Icon,
  BotIcon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Delete02Icon,
  File02Icon,
  PlugSocketIcon,
  Shield01Icon,
  SparklesIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { BotTemplatePreview } from '@shared/bot-templates'
import { templateStarters } from '@shared/template-view'
import { Icon } from '@renderer/components/affect/app-shell'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { useHostScope } from '@renderer/stores/host-scope'
import { botTemplatePreview, loadBotTemplates } from '@renderer/stores/market-templates'
import { openBot } from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { ItemNotice } from './item-frame'
import { listingLinks } from './item-page-facts'
import { NeedsKettuNotice, PreviewButton, UpdateKettu } from './listed-parts'
import type { ListedPageProps } from './listed-page'
import { installsFact, licenseFact, linkFact, versionFact } from './market-facts'
import { ItemButton, ItemPage, MoreMenu } from './market-item'
import { ReadmeShelf, ShotsShelf } from './market-item-parts'
import { BotTemplateTile } from './market-tiles'
import { MarketButton, MarketStatus, Shelf, Tray, TrayLine } from './market-ui'
import { itemKey } from './model'
import {
  useBotsFromTemplate,
  useGetBotTemplate,
  useListingBotTemplate,
  useRemoveBotTemplate,
} from './template-get'
import { TemplateDiffDialog } from './template-diff-dialog'
import { listingAbout, useListedItem } from './use-listed-item'

export function ListedBotTemplatePage({
  listing,
  botTemplateAvatar = null,
  screenshots = [],
  tab,
  back,
  preview = false,
}: ListedPageProps) {
  const { t, i18n } = useTranslation('marketplace')
  const scope = useHostScope()
  const { hostId } = scope
  const offline = useHostAway(hostId) !== null
  const item = useListedItem(listing, { preview })
  const { name } = item
  const cached = useListingBotTemplate(listing.id)
  const installed = preview ? undefined : cached
  const createdBots = useBotsFromTemplate(installed?.id ?? listing.id, listing.id)
  const { busy, get, startFromTemplate } = useGetBotTemplate()
  const remove = useRemoveBotTemplate()
  const [bundlePreview, setBundlePreview] = useState<BotTemplatePreview | null>(null)
  const [diffOpen, setDiffOpen] = useState(false)

  useEffect(() => {
    void loadBotTemplates(hostId)
  }, [hostId])

  useEffect(() => {
    if (preview || offline) return
    let alive = true
    void botTemplatePreview(hostId, listing.id, listing.version)
      .then((res) => {
        if (alive) setBundlePreview(res)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [hostId, listing.id, listing.version, offline, preview])

  const newer = installed !== undefined && installed.version !== listing.version
  const needs = installed && !newer ? null : item.needs
  const summary = listing.botTemplate
  const manifest = bundlePreview?.manifest ?? installed?.manifest ?? null
  const starters = manifest ? templateStarters(manifest, i18n.language) : []
  const roleMarkdown = bundlePreview?.roleMarkdown ?? installed?.roleMarkdown ?? null
  const hasDelivery =
    bundlePreview?.hasDeliveryRule ??
    installed?.hasDeliveryRule ??
    summary?.hasDeliveryRule ??
    false
  const staticAvatar =
    bundlePreview?.staticAvatarDataUrl ?? installed?.staticAvatarDataUrl ?? botTemplateAvatar

  const installedSkills = scope.useSettingsStore((s) => s.settings.marketplace.skills)
  const installedMcp = scope.useSettingsStore((s) => s.settings.marketplace.mcp)
  const hasSkill = (ref: string) =>
    installedSkills.some((s) => s.name === ref || s.id === ref || s.id.endsWith(`:${ref}`))
  const hasMcp = (ref: string) =>
    installedMcp.some((m) => m.name === ref || m.id === ref || m.id.endsWith(`:${ref}`))

  const removeCache = async () => {
    if (installed && (await remove(installed)) && tab === 'installed') back.onBack()
  }

  const tile = (
    <BotTemplateTile
      name={name}
      avatar={summary?.avatar ?? null}
      staticDataUrl={staticAvatar}
      size="big"
    />
  )

  return (
    <>
      <ItemPage
        item={itemKey({ kind: 'community', id: listing.id })}
        back={back}
        tile={tile}
        name={name}
        kindLabel={t('market.one.botTemplate')}
        line={item.line}
        about={listingAbout(listing, {
          name,
          kind: 'botTemplate',
          tile: (
            <BotTemplateTile
              name={name}
              avatar={summary?.avatar ?? null}
              staticDataUrl={staticAvatar}
            />
          ),
          installed: installed !== undefined,
          version: installed?.version,
        })}
        action={
          preview ? (
            <PreviewButton>{t('templates.useBotTemplate')}</PreviewButton>
          ) : needs ? (
            <UpdateKettu />
          ) : (
            <ItemButton
              deed="get"
              busy={busy}
              disabled={offline}
              onClick={() => void startFromTemplate(listing.id, installed)}
            >
              {t(
                busy
                  ? 'market.is.installing'
                  : createdBots.length > 0
                    ? 'templates.createAnotherBot'
                    : 'templates.useBotTemplate',
              )}
            </ItemButton>
          )
        }
        menu={
          <MoreMenu
            name={name}
            actions={[
              item.share,
              item.report,
              installed && {
                label: t('templates.removeCache'),
                icon: Delete02Icon,
                danger: true,
                divider: true,
                disabled: offline,
                onSelect: () => void removeCache(),
              },
            ]}
          />
        }
        state={
          installed && (
            <MarketStatus tone="ok">
              {createdBots.length > 0
                ? t('templates.usedByBots', { count: createdBots.length })
                : t('templates.downloaded')}
            </MarketStatus>
          )
        }
        facts={[
          installsFact(t, listing.visibility === 'private' ? null : listing.installs),
          { label: t('market.facts.worksWith'), value: t('market.facts.allAgents') },
          versionFact(t, installed?.version ?? listing.version),
          licenseFact(t, listing.license),
          linkFact(t, listingLinks(listing)),
        ]}
        notice={
          needs ? (
            <NeedsKettuNotice needs={needs} />
          ) : newer ? (
            <ItemNotice
              icon={ArrowUp02Icon}
              title={t('market.is.updateReady', { version: listing.version })}
              line={t('templates.botUpdateNote')}
            >
              <MarketButton deed="new" disabled={offline} onClick={() => setDiffOpen(true)}>
                {t('market.do.review')}
              </MarketButton>
            </ItemNotice>
          ) : null
        }
      >
        {createdBots.length > 0 && (
          <Shelf title={t('templates.createdBots')}>
            <Tray>
              {createdBots.map((bot) => (
                <TrayLine
                  key={bot.id}
                  icon={BotIcon}
                  title={
                    <button
                      type="button"
                      className="mkt-tpl-bot-link"
                      onClick={() => openBot(bot.id)}
                    >
                      <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={20} />
                      <span>{bot.name}</span>
                      <code>@{bot.handle}</code>
                    </button>
                  }
                  line={
                    bot.fromTemplate?.version
                      ? t('templates.createdFromVersion', { version: bot.fromTemplate.version })
                      : undefined
                  }
                />
              ))}
            </Tray>
          </Shelf>
        )}

        <Shelf title={t('templates.roleInstructions')}>
          <div className="mkt-tpl-badges">
            {hasDelivery && (
              <span className="mkt-tpl-badge" data-tone="ok">
                <Icon icon={CheckmarkCircle02Icon} size={13} />
                {t('templates.hasDeliveryRule')}
              </span>
            )}
            {manifest?.defaults?.agent && (
              <span className="mkt-tpl-badge">
                {t('templates.defaultAgent', { agent: manifest.defaults.agent })}
              </span>
            )}
          </div>
          <pre className="mkt-tpl-role" data-selectable="">
            {roleMarkdown ?? summary?.rolePreview ?? t('templates.loadingRole')}
          </pre>
        </Shelf>

        {manifest &&
          (manifest.grants.length > 0 ||
            manifest.tools.skills.length > 0 ||
            manifest.tools.mcp.length > 0 ||
            manifest.suggestedEntries.routines.length > 0) && (
            <Shelf title={t('templates.includedSetup')}>
              <Tray>
                {manifest.grants.map((grant, idx) => (
                  <TrayLine
                    key={`grant-${idx}`}
                    icon={Shield01Icon}
                    title={`${grant.label ?? grant.kind} (${grant.level})`}
                    line={grant.reason ?? t('templates.grantHint')}
                  />
                ))}
                {manifest.tools.skills.map((skill) => (
                  <TrayLine
                    key={`skill-${skill.ref}`}
                    icon={SparklesIcon}
                    title={skill.ref}
                    line={
                      hasSkill(skill.ref)
                        ? t('templates.toolInstalled')
                        : (skill.reason ?? t('templates.skillRecommended'))
                    }
                  />
                ))}
                {manifest.tools.mcp.map((mcp) => (
                  <TrayLine
                    key={`mcp-${mcp.ref}`}
                    icon={PlugSocketIcon}
                    title={mcp.ref}
                    line={
                      hasMcp(mcp.ref)
                        ? t('templates.toolInstalled')
                        : (mcp.reason ?? t('templates.mcpRecommended'))
                    }
                  />
                ))}
                {manifest.suggestedEntries.routines.map((routine, idx) => (
                  <TrayLine
                    key={`routine-${idx}`}
                    icon={Clock01Icon}
                    title={routine.name}
                    line={
                      routine.schedule
                        ? `${routine.schedule} · ${t('templates.routineOffByDefault')}`
                        : t('templates.routineOffByDefault')
                    }
                  />
                ))}
              </Tray>
            </Shelf>
          )}

        {starters.length > 0 && (
          <Shelf title={t('templates.starters')}>
            <Tray>
              {starters.map((starter, idx) => (
                <TrayLine key={idx} icon={File02Icon} title={starter} />
              ))}
            </Tray>
          </Shelf>
        )}

        {screenshots.length > 0 && (
          <ShotsShelf
            images={screenshots.map((src, index) => ({
              src,
              alt: t('itemPage.v5.screenshotAlt', { name, count: index + 1 }),
            }))}
          />
        )}
        {item.readme && (
          <ReadmeShelf original={item.readme.original} versions={item.readme.versions} />
        )}
      </ItemPage>
      {installed && newer && (
        <TemplateDiffDialog
          open={diffOpen}
          onOpenChange={setDiffOpen}
          name={name}
          fromVersion={installed.version}
          toVersion={listing.version}
          beforeText={installed.roleMarkdown}
          afterText={bundlePreview?.roleMarkdown ?? ''}
          loading={bundlePreview === null}
          busy={busy}
          note={t('templates.botUpdateNote')}
          onConfirm={() => {
            void get(listing.id).then((updated) => {
              if (updated) setDiffOpen(false)
            })
          }}
        />
      )}
      {item.dialogs}
    </>
  )
}
