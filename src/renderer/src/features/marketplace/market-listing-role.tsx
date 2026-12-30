// Listing page for a Marketplace Role template (`role`): shows full ROLE.md instructions,
// suggested harness/model/effort, required skills/MCP readiness, install / try-in-new-session /
// copy-to-customize / toggle / uninstall, and diff-gated updates.

import { useEffect, useState } from 'react'
import {
  ArrowUp02Icon,
  Copy01Icon,
  CpuIcon,
  Delete02Icon,
  PlugSocketIcon,
  SparklesIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { RoleTemplatePreview } from '@shared/role-templates'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { roleCopyItem } from '@renderer/features/settings/roles/role-templates'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import {
  loadMarketRoles,
  roleTemplatePreview,
  setMarketRoleEnabled,
} from '@renderer/stores/market-templates'
import { openSettingsItem } from '@renderer/stores/view'
import { useHostAway } from '@renderer/stores/window-host'
import { ItemNotice } from './item-frame'
import { listingLinks } from './item-page-facts'
import { NeedsKettuNotice, PreviewButton, UpdateKettu } from './listed-parts'
import type { ListedPageProps } from './listed-page'
import { installsFact, licenseFact, linkFact, versionFact } from './market-facts'
import { ItemButton, ItemPage, MoreMenu } from './market-item'
import { ReadmeShelf, ShotsShelf } from './market-item-parts'
import { MarketButton, MarketStatus, Shelf, Tray, TrayLine } from './market-ui'
import { itemKey } from './model'
import { tryInNewSession } from './ready'
import { useGetMarketRole, useListingMarketRole, useRemoveMarketRole } from './template-get'
import { TemplateDiffDialog } from './template-diff-dialog'
import { roleSubject } from './tile-art'
import { ItemTile } from './tiles'
import { listingAbout, useListedItem } from './use-listed-item'

export function ListedRolePage({
  listing,
  screenshots = [],
  tab,
  back,
  preview = false,
}: ListedPageProps) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const { hostId } = scope
  const offline = useHostAway(hostId) !== null
  const item = useListedItem(listing, { preview })
  const { name } = item
  const here = useListingMarketRole(listing.id)
  const role = preview ? undefined : here
  const { busy, get } = useGetMarketRole()
  const remove = useRemoveMarketRole()
  const [rolePreview, setRolePreview] = useState<RoleTemplatePreview | null>(null)
  const [diffOpen, setDiffOpen] = useState(false)

  useEffect(() => {
    void loadMarketRoles(hostId)
  }, [hostId])

  useEffect(() => {
    if (preview || offline) return
    let alive = true
    void roleTemplatePreview(hostId, listing.id, listing.version)
      .then((res) => {
        if (alive) setRolePreview(res)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [hostId, listing.id, listing.version, offline, preview])

  const newer = role !== undefined && role.version !== listing.version
  const needs = role && !newer ? null : item.needs
  const summary = listing.role
  const suggests = rolePreview?.manifest.suggests ?? role?.suggests ?? summary?.suggests
  const skills = rolePreview?.manifest.skills ?? role?.needs.skills ?? summary?.skills ?? []
  const mcp = rolePreview?.manifest.mcp ?? role?.needs.mcp ?? summary?.mcp ?? []
  const body = rolePreview?.manifest.body ?? role?.body ?? null

  const installedSkills = scope.useSettingsStore((s) => s.settings.marketplace.skills)
  const installedMcp = scope.useSettingsStore((s) => s.settings.marketplace.mcp)
  const hasSkill = (ref: string) =>
    installedSkills.some((s) => s.name === ref || s.id === ref || s.id.endsWith(`:${ref}`))
  const hasMcp = (ref: string) =>
    installedMcp.some((m) => m.name === ref || m.id === ref || m.id.endsWith(`:${ref}`))

  const subject = roleSubject(listing.slug)
  const uninstall = async () => {
    if (role && (await remove(role)) && tab === 'installed') back.onBack()
  }
  const turn = (on: boolean) =>
    role &&
    void setMarketRoleEnabled(hostId, role.id, on).catch((error: unknown) =>
      toast(errorMessage(error), undefined, { tone: 'warning' }),
    )

  const suggestLine = suggests
    ? [suggests.agent, suggests.model, suggests.effort].filter(Boolean).join(' · ')
    : ''

  return (
    <>
      <ItemPage
        item={itemKey({ kind: 'community', id: listing.id })}
        back={back}
        tile={<ItemTile subject={subject} size="big" />}
        name={name}
        kindLabel={t('market.one.role')}
        line={item.line}
        about={listingAbout(listing, {
          name,
          kind: 'role',
          tile: <ItemTile subject={subject} />,
          installed: role !== undefined,
          version: role?.version,
        })}
        action={
          preview ? (
            <PreviewButton>{t('market.do.install')}</PreviewButton>
          ) : needs ? (
            <UpdateKettu />
          ) : role ? (
            <ItemButton deed="own" onClick={() => tryInNewSession(hostId)}>
              {t('market.do.tryNew')}
            </ItemButton>
          ) : (
            <ItemButton
              deed="get"
              busy={busy}
              disabled={offline}
              onClick={() => void get(listing.id)}
            >
              {t(busy ? 'market.is.installing' : 'market.do.install')}
            </ItemButton>
          )
        }
        menu={
          <MoreMenu
            name={name}
            actions={[
              item.share,
              item.report,
              role && {
                label: t('templates.copyToCustomize'),
                icon: Copy01Icon,
                divider: true,
                onSelect: () => {
                  const qualifier =
                    role.source.kind === 'marketplace' ? `@${role.source.handle}` : '@local'
                  openSettingsItem('roles', roleCopyItem(`${qualifier}:${role.slug}`))
                },
              },
              role && {
                label: t('market.do.uninstall'),
                icon: Delete02Icon,
                danger: true,
                disabled: offline,
                onSelect: () => void uninstall(),
              },
            ]}
          />
        }
        state={
          role && (
            <MarketStatus tone={role.enabled ? 'ok' : 'off'}>
              {t(role.enabled ? 'market.is.on' : 'market.is.off')}
            </MarketStatus>
          )
        }
        toggle={
          role && (
            <SettingSwitch
              label={t('listing.switch', { name })}
              checked={role.enabled}
              disabled={offline}
              onChange={turn}
            />
          )
        }
        facts={[
          installsFact(t, listing.visibility === 'private' ? null : listing.installs),
          { label: t('market.facts.worksWith'), value: t('market.facts.allAgents') },
          versionFact(t, role?.version ?? listing.version),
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
              line={t('templates.roleUpdateNote')}
            >
              <MarketButton deed="new" disabled={offline} onClick={() => setDiffOpen(true)}>
                {t('market.do.review')}
              </MarketButton>
            </ItemNotice>
          ) : null
        }
      >
        <Shelf title={t('templates.roleInstructions')}>
          <pre className="mkt-tpl-role" data-selectable="">
            {body ?? summary?.bodyPreview ?? t('templates.loadingRole')}
          </pre>
        </Shelf>

        {(suggestLine || skills.length > 0 || mcp.length > 0) && (
          <Shelf title={t('templates.includedSetup')}>
            <Tray>
              {suggestLine && (
                <TrayLine
                  icon={CpuIcon}
                  title={t('templates.suggestedConfig')}
                  line={suggestLine}
                />
              )}
              {skills.map((skill) => (
                <TrayLine
                  key={`skill-${skill}`}
                  icon={SparklesIcon}
                  title={skill}
                  line={
                    hasSkill(skill) ? t('templates.toolInstalled') : t('templates.skillRecommended')
                  }
                />
              ))}
              {mcp.map((server) => (
                <TrayLine
                  key={`mcp-${server}`}
                  icon={PlugSocketIcon}
                  title={server}
                  line={
                    hasMcp(server) ? t('templates.toolInstalled') : t('templates.mcpRecommended')
                  }
                />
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
      {role && newer && (
        <TemplateDiffDialog
          open={diffOpen}
          onOpenChange={setDiffOpen}
          name={name}
          fromVersion={role.version}
          toVersion={listing.version}
          beforeText={role.body}
          afterText={rolePreview?.manifest.body ?? ''}
          loading={rolePreview === null}
          busy={busy}
          note={t('templates.roleUpdateNote')}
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
