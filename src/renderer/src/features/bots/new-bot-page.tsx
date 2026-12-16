// New Bot: a page in the main area, as New session is. Identity, role and resources; entries
// and webhooks are added in its settings once the Bot exists.

import { useState, type ReactNode } from 'react'
import {
  ArrowDown01Icon,
  ComputerIcon,
  Edit02Icon,
  FolderOpenIcon,
  LaptopIcon,
  MagicWand01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import {
  BOT_EXAMPLES,
  BOT_HANDLE_RE,
  BOT_NAME_CHARS,
  BOT_ROLE_CHARS,
  DEFAULT_BOT_LIMITS,
  DEFAULT_BOT_SYNC_MODE,
  isBotPlaceGrant,
  slugifyBotHandle,
  type BotAvatar as BotAvatarSpec,
  type BotExampleId,
  type BotGrant,
  type BotGrantLevel,
  type BotLimits,
  type BotSyncMode,
} from '@shared/bots'
import { Dropdown, Icon, Popover } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { toast } from '@renderer/components/ui/toast'
import { GroupNote } from '@renderer/features/settings/rows'
import { TopBar } from '@renderer/features/shell/top-bar'
import { resolveHostDefaultAgent } from '@renderer/features/session/new-session/default-agent'
import { back } from '@renderer/app/history'
import { DEFAULT_BOT_AVATAR, resolveExampleIdentity } from '@renderer/lib/bot-ui-state'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { useAgentsStore } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostDefaultAgent } from '@renderer/stores/host-scope'
import { isAway, otherHosts, useHostsStore, useResolvedHostLabel } from '@renderer/stores/hosts'
import {
  openBot,
  openBotEditor,
  openNewSession,
  useViewStore,
  type BotPrefillDraft,
} from '@renderer/stores/view'
import { AgentModelPicker, type AgentChoice } from './agent-model-picker'
import { AvatarPicker, type PendingAvatarUpload } from './avatar-picker'
import { BotAvatar } from './bot-avatar'
import { BotSettingsStyles } from './bot-settings-styles'
import {
  mergeGrants,
  summaryOf,
  useBotAgentChoices,
  useBotTargets,
  useSshServers,
} from './bot-page-model'
import { AddGrantRow, GrantRow, GrantsCard } from './grant-rows'
import './bot-pages.css'

const DEFAULT_AVATAR: BotAvatarSpec = DEFAULT_BOT_AVATAR

/** The level an example suggests for the resources added after it. */
function exampleLevel(id: BotExampleId | null | undefined): BotGrantLevel {
  const level = BOT_EXAMPLES.find((e) => e.id === id)?.scope.level
  return level === 'read' ? 'read' : level === 'edit' ? 'write' : 'commands'
}

export default function NewBotPage({
  example,
  prefill = null,
  hostId: home = null,
}: {
  example?: BotExampleId | null
  /** Draft fields filled in when opened from "Edit first" on a create_bot proposal card. */
  prefill?: BotPrefillDraft | null
  /** The host a new Bot is made on, null being this computer. */
  hostId?: string | null
}) {
  const { t } = useTranslation('bots')
  const createBot = useBotsStore((s) => s.create)
  const uploadAvatar = useBotsStore((s) => s.uploadAvatar)
  const targets = useBotTargets(home)
  const servers = useSshServers(home)
  const agents = useBotAgentChoices(home)
  const selfName = useHostsStore((s) => s.status?.self.name?.trim() || null)
  const others = useHostsStore(
    useShallow((s) => otherHosts(s).filter((h) => !isAway(h.connection))),
  )

  const start = example ? BOT_EXAMPLES.find((e) => e.id === example) : undefined
  const [name, setName] = useState(
    prefill ? prefill.name : start ? t(`examples.${start.id}.name`) : '',
  )
  const [nameTouched, setNameTouched] = useState(Boolean(prefill))
  const [handle, setHandle] = useState(prefill ? prefill.handle : (start?.defaultHandle ?? ''))
  const [handleTouched, setHandleTouched] = useState(Boolean(prefill))
  const [avatar, setAvatar] = useState<BotAvatarSpec>(
    prefill?.avatar ?? start?.avatar ?? DEFAULT_AVATAR,
  )
  const [avatarTouched, setAvatarTouched] = useState(Boolean(prefill?.avatar))
  const [upload, setUpload] = useState<PendingAvatarUpload | null>(null)
  const [role, setRole] = useState(
    prefill ? prefill.roleMarkdown : start ? t(`examples.${start.id}.role`) : '',
  )
  const [limits, setLimits] = useState<BotLimits>(
    prefill?.limits ?? start?.limits ?? DEFAULT_BOT_LIMITS,
  )
  const [grants, setGrants] = useState<BotGrant[]>(prefill?.grants ?? [])
  const [syncMode, setSyncMode] = useState<BotSyncMode>(DEFAULT_BOT_SYNC_MODE)
  const [newLevel, setNewLevel] = useState<BotGrantLevel>(() => exampleLevel(start?.id))
  const [avatarOpen, setAvatarOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  // New session's default agent on the home host, on its own model, until the user picks another.
  const hostDefault = useHostDefaultAgent(home)
  const defaultAgent = useAgentsStore((s) => resolveHostDefaultAgent(home, s, hostDefault))
  const [picked, setPicked] = useState<AgentChoice | null>(
    prefill ? { agentId: prefill.agentId, model: prefill.model, effort: prefill.effort } : null,
  )
  const startAgent = agents.find((a) => a.id === defaultAgent) ?? agents[0]
  const choice: AgentChoice | null =
    picked ?? (startAgent ? { agentId: startAgent.id, model: null, effort: null } : null)

  const shownHandle = (handle.trim() || slugifyBotHandle(name)).toLowerCase()
  const handleOk = BOT_HANDLE_RE.test(shownHandle)
  const homeName = useResolvedHostLabel(
    null,
    targets.find((h) => h.hostId === null)?.name ??
      (home === null
        ? (selfName ?? t('thisComputer'))
        : (others.find((h) => h.id === home)?.name ?? '')),
    home,
  )
  const displayName = name.trim() || t('create.namePlaceholder')
  const places = grants.flatMap((grant, index) =>
    isBotPlaceGrant(grant) ? [{ grant, index }] : [],
  )
  const sshGrants = grants.flatMap((grant, index) =>
    grant.kind === 'ssh' ? [{ grant, index }] : [],
  )
  const problem = !name.trim()
    ? t('create.missingName')
    : !handleOk
      ? t('create.badHandle')
      : !choice
        ? t('create.noAgent')
        : null

  // An example fills the role, suggested limits and any untouched name, handle or avatar.
  const applyExample = (id: BotExampleId | null) => {
    const spec = id ? BOT_EXAMPLES.find((e) => e.id === id) : undefined
    const nextIdentity = resolveExampleIdentity(
      {
        name,
        handle,
        avatar,
        nameTouched,
        handleTouched,
        avatarTouched,
        hasUpload: Boolean(upload),
      },
      spec
        ? {
            name: t(`examples.${spec.id}.name`),
            defaultHandle: spec.defaultHandle,
            avatar: spec.avatar,
          }
        : null,
    )
    setName(nextIdentity.name)
    setHandle(nextIdentity.handle)
    setAvatar(nextIdentity.avatar)
    setRole(spec ? t(`examples.${spec.id}.role`) : '')
    setLimits(spec?.limits ?? DEFAULT_BOT_LIMITS)
    setNewLevel(exampleLevel(spec?.id))
  }

  const grantRow = ({ grant, index }: { grant: BotGrant; index: number }) => (
    <GrantRow
      key={index}
      home={home}
      grant={grant}
      targets={targets}
      servers={servers}
      onChange={(next) => setGrants((all) => all.map((g, j) => (j === index ? next : g)))}
      onRemove={() => setGrants((all) => all.filter((_, j) => j !== index))}
    />
  )

  const leave = () => {
    if (prefill?.proposal && useViewStore.getState().history.back.length > 0) {
      back()
      return
    }
    openNewSession(null, null)
  }

  const create = async () => {
    if (problem || saving || !choice) return
    setSaving(true)
    try {
      let bot = await createBot(
        {
          name: name.trim(),
          handle: shownHandle,
          description: summaryOf(role),
          // An uploaded image is sent once the Bot exists; it starts on the default preset.
          avatar: avatar.kind === 'image' ? DEFAULT_AVATAR : avatar,
          agentId: choice.agentId,
          model: choice.model,
          effort: choice.effort,
          grants,
          limits,
          roleMarkdown: role,
          ...(syncMode === 'replica' ? { syncMode } : {}),
          ...(prefill?.createdBy ? { createdBy: prefill.createdBy } : {}),
        },
        home,
      )
      if (upload) bot = await uploadAvatar(bot.id, upload.mimeType, upload.dataBase64)
      if (prefill?.proposal && prefill.proposal.hostId === home) {
        await hostAt(prefill.proposal.hostId, 'bots.answerChange', {
          sessionId: prefill.proposal.sessionId,
          entryId: prefill.proposal.entryId,
          decision: 'confirm',
          createdBotId: bot.id,
        }).catch(() => undefined)
      }
      openBot(bot.id)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setSaving(false)
    }
  }

  const homes: { id: string | null; name: string; platform?: string }[] = [
    { id: null, name: home === null ? homeName : (selfName ?? t('thisComputer')) },
    ...others.map((h) => ({ id: h.id, name: h.name, platform: h.platform })),
  ]

  return (
    <div className="kbn-page">
      <BotSettingsStyles />
      <TopBar>{null}</TopBar>
      <div className="kbn-scroll">
        <form
          className="kbn kettu-sd"
          onSubmit={(e) => {
            e.preventDefault()
            void create()
          }}
        >
          <div className="kbn__eyebrow">{t('create.eyebrow')}</div>

          <div className="kbn-ident">
            <span className="ui-as-anchor">
              <button
                type="button"
                className="kbn-ident__avatar"
                aria-label={t('create.changeAvatar')}
                aria-haspopup="dialog"
                aria-expanded={avatarOpen}
                onClick={() => setAvatarOpen((o) => !o)}
              >
                <BotAvatar
                  avatar={avatar}
                  name={displayName}
                  imageDataUrl={upload?.previewUrl ?? null}
                  size={56}
                />
                <span className="kbn-ident__edit" aria-hidden>
                  <Icon icon={Edit02Icon} size={11} />
                </span>
              </button>
              <Popover
                open={avatarOpen}
                onClose={() => setAvatarOpen(false)}
                className="ui-as-menu kbn-avatar-pop"
              >
                <div className="kbn-avatar-pop__body">
                  <AvatarPicker
                    value={avatar}
                    name={name}
                    pendingUpload={upload}
                    onChange={(next) => {
                      setAvatar(next)
                      setAvatarTouched(true)
                    }}
                    onUploadReady={(next) => {
                      setUpload(next)
                      if (next) setAvatarTouched(true)
                    }}
                  />
                </div>
              </Popover>
            </span>
            <div className="kbn-ident__names">
              <input
                className="kbn-ident__name"
                value={name}
                maxLength={BOT_NAME_CHARS}
                spellCheck={false}
                autoComplete="off"
                placeholder={t('create.namePlaceholder')}
                aria-label={t('create.nameLabel')}
                onChange={(e) => {
                  const next = e.target.value
                  setName(next)
                  setNameTouched(next.trim().length > 0)
                  if (!handleTouched) setHandle(slugifyBotHandle(next))
                }}
              />
              <div className="kbn-ident__meta">
                <label className="kbn-ident__handle" data-bad={!handleOk || undefined}>
                  @
                  <input
                    value={handleTouched ? handle : handle || shownHandle}
                    maxLength={32}
                    spellCheck={false}
                    autoComplete="off"
                    aria-label={t('create.handleLabel')}
                    onChange={(e) => {
                      setHandle(e.target.value.toLowerCase())
                      setHandleTouched(true)
                    }}
                  />
                </label>
                <span className="kbn-ident__dot" aria-hidden>
                  ·
                </span>
                <Dropdown
                  items={homes.map((h) => ({
                    label: h.name,
                    icon: h.id === null ? LaptopIcon : ComputerIcon,
                    checked: h.id === home,
                    onSelect: () => {
                      if (h.id !== home) openBotEditor(null, { replace: true, hostId: h.id })
                    },
                  }))}
                  title={t('create.chooseHome')}
                  trigger={({ open, toggle }) => (
                    <button
                      type="button"
                      className="kbn-ident__home"
                      aria-haspopup="menu"
                      aria-expanded={open}
                      onClick={toggle}
                    >
                      <Icon icon={home === null ? LaptopIcon : ComputerIcon} size={14} />
                      {t('create.livesOn', { host: homeName })}
                      <Icon icon={ArrowDown01Icon} size={12} />
                    </button>
                  )}
                />
                <span className="kbn-ident__dot" aria-hidden>
                  ·
                </span>
                <Dropdown
                  className="kbn-sync-menu"
                  items={[
                    {
                      label: t('syncMode.singleHost'),
                      description: t('syncMode.singleHostHint'),
                      checked: syncMode === 'single_host',
                      onSelect: () => setSyncMode('single_host'),
                    },
                    {
                      label: t('syncMode.replica'),
                      description: t('syncMode.replicaHint'),
                      checked: syncMode === 'replica',
                      onSelect: () => setSyncMode('replica'),
                    },
                  ]}
                  title={t('syncMode.title')}
                  trigger={({ open, toggle }) => (
                    <button
                      type="button"
                      className="kbn-ident__home"
                      aria-haspopup="menu"
                      aria-expanded={open}
                      onClick={toggle}
                    >
                      {syncMode === 'replica'
                        ? t('syncMode.replicaShort')
                        : t('syncMode.singleHostShort')}
                      <Icon icon={ArrowDown01Icon} size={12} />
                    </button>
                  )}
                />
                {choice && (
                  <>
                    <span className="kbn-ident__dot" aria-hidden>
                      ·
                    </span>
                    <AgentModelPicker
                      hostId={home}
                      owner={name.trim() || t('create.namePlaceholder')}
                      value={choice}
                      onChange={setPicked}
                      side="bottom"
                      align="start"
                      className="kbn-ident__agent"
                    />
                  </>
                )}
              </div>
            </div>
          </div>

          <section className="k-group kbn-group">
            <header className="ui-sg-head ui-ss-head">
              <span>
                <h2>
                  {t('create.role')} <span className="kbn-file">ROLE.md</span>
                </h2>
              </span>
              <span className="k-head-actions">
                <Dropdown
                  align="end"
                  items={[
                    ...BOT_EXAMPLES.map((spec) => ({
                      label: t(`examples.${spec.id}.name`),
                      description: t(`examples.${spec.id}.description`),
                      onSelect: () => applyExample(spec.id),
                    })),
                    { label: t('create.blank'), divider: true, onSelect: () => applyExample(null) },
                  ]}
                  footer={<p className="kbn-menu-note">{t('create.exampleNote')}</p>}
                  trigger={({ open, toggle }) => (
                    <button
                      type="button"
                      className="kbn-quiet"
                      aria-haspopup="menu"
                      aria-expanded={open}
                      onClick={toggle}
                    >
                      <Icon icon={MagicWand01Icon} size={14} />
                      {t('create.fromExample')}
                      <Icon icon={ArrowDown01Icon} size={12} />
                    </button>
                  )}
                />
              </span>
            </header>
            <RoleEditor
              value={role}
              onChange={setRole}
              foot={[t('create.roleSummary'), t('create.roleEvery')]}
            />
          </section>

          <header className="ui-sg-head kbn-res-head">
            <h2>{t('create.resources')}</h2>
            <p>{t('create.resourcesNote')}</p>
          </header>
          <div className="k-groups">
            <ResourceGroup label={t('create.space')}>
              <div className="k-row">
                <div className="ui-sg-row kbg-row">
                  <span className="kbg-row__lead" aria-hidden>
                    <Icon icon={FolderOpenIcon} size={16} />
                  </span>
                  <span className="ui-sg-label">
                    <b>
                      {name.trim()
                        ? t('create.spaceNamed', { name: name.trim() })
                        : t('create.spaceOwn')}
                    </b>
                    <small>{t('create.spaceAuto', { host: homeName })}</small>
                  </span>
                  <span className="ui-sg-control">
                    <span className="k-fact">{t('create.auto')}</span>
                  </span>
                </div>
              </div>
            </ResourceGroup>
            <ResourceGroup label={t('create.places')} count={places.length}>
              {places.map(grantRow)}
              <AddGrantRow
                home={home}
                grants={grants}
                targets={targets}
                servers={servers}
                tabs={['projects']}
                level={newLevel}
                label={t('grants.addProjects')}
                onAdd={(added) => setGrants((all) => mergeGrants(all, added, targets))}
              />
            </ResourceGroup>
            <ResourceGroup
              label={t('create.ssh')}
              count={sshGrants.length}
              note={sshGrants.length === 0 ? t('create.sshNote') : undefined}
            >
              {sshGrants.map(grantRow)}
              <AddGrantRow
                home={home}
                grants={grants}
                targets={targets}
                servers={servers}
                tabs={['ssh']}
                label={t('grants.addSsh')}
                onAdd={(added) => setGrants((all) => mergeGrants(all, added, targets))}
              />
            </ResourceGroup>
          </div>

          <footer className="kbn__foot">
            <span className="kbn__note">{problem ?? t('create.footNote')}</span>
            <Button type="button" variant="secondary" onClick={leave}>
              {t('create.cancel')}
            </Button>
            <Button
              type="submit"
              disabled={problem !== null}
              loading={saving}
              title={problem ?? undefined}
            >
              {t('create.create')}
            </Button>
          </footer>
        </form>
      </div>
    </div>
  )
}

/** One group of the resources: its head with a count, its card and a note under it. */
function ResourceGroup({
  label,
  count = 0,
  note,
  children,
}: {
  label: string
  count?: number
  note?: string
  children: ReactNode
}) {
  return (
    <section aria-label={label} className="k-group">
      <header className="ui-sg-head">
        <h2>
          {label}
          {count > 0 && <span className="k-num">· {count}</span>}
        </h2>
      </header>
      <GrantsCard>{children}</GrantsCard>
      {note && <GroupNote>{note}</GroupNote>}
    </section>
  )
}

/** A role's text on a card, with what it is for along its foot. */
export function RoleEditor({
  value,
  onChange,
  onBlur,
  foot,
}: {
  value: string
  onChange: (value: string) => void
  onBlur?: () => void
  foot: [string, string]
}) {
  const { t } = useTranslation('bots')
  return (
    <div className="ui-sg-card kbn-role">
      <textarea
        className="kbn-role__text"
        value={value}
        rows={6}
        maxLength={BOT_ROLE_CHARS}
        spellCheck={false}
        placeholder={t('create.rolePlaceholder')}
        aria-label={t('create.role')}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
      />
      <div className="kbn-role__foot">
        <span>{foot[0]}</span>
        <span>{foot[1]}</span>
      </div>
    </div>
  )
}
