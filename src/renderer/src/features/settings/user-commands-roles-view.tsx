// UI controls for Settings > Agents > Commands & Roles (D4).

import { useEffect, useState } from 'react'
import { ComputerTerminal01Icon, Folder01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { MiddlePath, SetButton } from './controls'
import { PlaceAction } from './places'
import { ItemLine, Thing } from './rows'
import './user-commands-roles.css'

function shortPath(file: string): string {
  return file.replace(/^\/Users\/[^/]+|^\/home\/[^/]+|^[A-Za-z]:\\Users\\[^\\]+/, '~')
}

/** Compact single-row Custom commands card: icon tile, title, description, count, Open folder. */
export function CommandsFolderRow() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const data = scope.useMarketplaceStore((s) => s.commandsAndRoles)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    const store = scope.useMarketplaceStore.getState()
    if (!store.commandsAndRoles && !store.commandsAndRolesLoading) {
      store.visitAuxiliary({ installed: true })
    }
  }, [scope.useMarketplaceStore])

  const userCommands = (data?.commands ?? []).filter((item) => item.origin === 'user')
  return (
    <div className="k-user-cr-row">
      <div className="ui-sg-row">
        <Thing
          mark={
            <span className="k-user-cr__tile" aria-hidden>
              <Icon icon={ComputerTerminal01Icon} size={16} />
            </span>
          }
          name={t('agents.commandsAndRoles.commandsName')}
        >
          <ItemLine wrap>{t('agents.commandsAndRoles.commandsDescription')}</ItemLine>
        </Thing>
        <span className="ui-sg-control">
          <span className="k-fact">
            {userCommands.length > 0
              ? t('agents.commandsAndRoles.commandsCount', { count: userCommands.length })
              : t('agents.commandsAndRoles.none')}
          </span>
          {userCommands.length > 0 && (
            <SetButton variant="ghost" size="sm" onClick={() => setExpanded((prev) => !prev)}>
              {t(expanded ? 'agents.commandsAndRoles.hide' : 'agents.commandsAndRoles.show')}
            </SetButton>
          )}
          {data?.commandsDir && !isWeb && (
            <SetButton
              variant="secondary"
              size="sm"
              icon={<Icon icon={Folder01Icon} size={13} />}
              onClick={() => void scope.api.showItem(data.commandsDir)}
            >
              {t('agents.commandsAndRoles.openFolder')}
            </SetButton>
          )}
        </span>
      </div>
      {expanded && userCommands.length > 0 && (
        <div className="k-user-cr__expand">
          <div className="k-user-cr__list">
            {userCommands.map((cmd) => (
              <div key={cmd.name} className="k-user-cr__item">
                <div className="k-user-cr__text">
                  <code>/{cmd.name}</code>
                  {cmd.description ? (
                    <span>{cmd.description}</span>
                  ) : (
                    <MiddlePath path={shortPath(cmd.file)} title={cmd.file} />
                  )}
                </div>
                {!isWeb && <PlaceAction path={cmd.file} icon />}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

export function CommandsFolderControl() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const data = scope.useMarketplaceStore((s) => s.commandsAndRoles)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    const store = scope.useMarketplaceStore.getState()
    if (!store.commandsAndRoles && !store.commandsAndRolesLoading) {
      store.visitAuxiliary({ installed: true })
    }
  }, [scope.useMarketplaceStore])

  const userCommands = (data?.commands ?? []).filter((item) => item.origin === 'user')
  return (
    <div className="k-user-cr">
      <div className="k-user-cr__bar">
        <span className="k-fact">
          {userCommands.length > 0
            ? t('agents.commandsAndRoles.commandsCount', { count: userCommands.length })
            : t('agents.commandsAndRoles.none')}
        </span>
        {userCommands.length > 0 && (
          <SetButton variant="ghost" onClick={() => setExpanded((prev) => !prev)}>
            {t(expanded ? 'agents.commandsAndRoles.hide' : 'agents.commandsAndRoles.show')}
          </SetButton>
        )}
        {data?.commandsDir && !isWeb && (
          <SetButton
            variant="ghost"
            icon={<Icon icon={Folder01Icon} size={13} />}
            onClick={() => void scope.api.showItem(data.commandsDir)}
          >
            {t('agents.commandsAndRoles.openFolder')}
          </SetButton>
        )}
      </div>
      {expanded && userCommands.length > 0 && (
        <div className="k-user-cr__list">
          {userCommands.map((cmd) => (
            <div key={cmd.name} className="k-user-cr__item">
              <div className="k-user-cr__text">
                <code>/{cmd.name}</code>
                <span>{cmd.description || shortPath(cmd.file)}</span>
              </div>
              {!isWeb && <PlaceAction path={cmd.file} icon />}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function RolesFolderControl() {
  const { t } = useTranslation('settings')
  const scope = useHostScope()
  const data = scope.useMarketplaceStore((s) => s.commandsAndRoles)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    const store = scope.useMarketplaceStore.getState()
    if (!store.commandsAndRoles && !store.commandsAndRolesLoading) {
      store.visitAuxiliary({ installed: true })
    }
  }, [scope.useMarketplaceStore])

  const userRoles = (data?.roles ?? []).filter((item) => item.origin === 'user')
  return (
    <div className="k-user-cr">
      <div className="k-user-cr__bar">
        <span className="k-fact">
          {userRoles.length > 0
            ? t('agents.commandsAndRoles.rolesCount', { count: userRoles.length })
            : t('agents.commandsAndRoles.none')}
        </span>
        {userRoles.length > 0 && (
          <SetButton variant="ghost" onClick={() => setExpanded((prev) => !prev)}>
            {t(expanded ? 'agents.commandsAndRoles.hide' : 'agents.commandsAndRoles.show')}
          </SetButton>
        )}
        {data?.rolesDir && !isWeb && (
          <SetButton
            variant="ghost"
            icon={<Icon icon={Folder01Icon} size={13} />}
            onClick={() => void scope.api.showItem(data.rolesDir)}
          >
            {t('agents.commandsAndRoles.openFolder')}
          </SetButton>
        )}
      </div>
      {expanded && userRoles.length > 0 && (
        <div className="k-user-cr__list">
          {userRoles.map((role) => (
            <div key={role.name} className="k-user-cr__item">
              <div className="k-user-cr__text">
                <b>{role.title}</b>
                {role.description ? (
                  <span>{role.description}</span>
                ) : (
                  <MiddlePath path={shortPath(role.file)} title={role.file} />
                )}
              </div>
              {!isWeb && <PlaceAction path={role.file} icon />}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
