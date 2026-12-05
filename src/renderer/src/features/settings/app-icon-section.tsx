import { Toggle } from '@base-ui/react/toggle'
import { ToggleGroup } from '@base-ui/react/toggle-group'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  CLASSIC_APP_ICONS,
  normalizeAppIcon,
  ORIGAMI_APP_ICONS,
  type AppIcon,
} from '@shared/settings'
import { Icon } from '@renderer/components/affect/app-shell'
import { appIconUrl } from '@renderer/lib/app-icons'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError } from './controls'
import { useApply } from './use-apply'

const ICON_GROUPS: readonly { key: 'classic' | 'origami'; icons: readonly AppIcon[] }[] = [
  { key: 'classic', icons: CLASSIC_APP_ICONS },
  { key: 'origami', icons: ORIGAMI_APP_ICONS },
]

/** Selectable classic and origami app icon tiles for Settings > Appearance; hidden on web. */
export function AppIconTiles() {
  const { t } = useTranslation('settings')
  const stored = useHostScope().useSettingsStore((s) => s.settings.appearance.appIcon)
  const [apply, applyError] = useApply()
  if (isWeb) return null
  const chosen: AppIcon = normalizeAppIcon(stored) ?? 'kettu'

  return (
    <div className="k-app-icons-wrap">
      <ToggleGroup
        aria-label={t('appearance.appIcon.name')}
        value={[chosen]}
        onValueChange={(next) => {
          const picked = normalizeAppIcon(next[0])
          if (picked && picked !== chosen) apply({ appearance: { appIcon: picked } })
        }}
        className="k-app-icons-groups"
      >
        {ICON_GROUPS.map(({ key, icons }) => (
          <div key={key} className="k-app-icons-group">
            <span className="k-app-icons-group__label">
              {t(`appearance.appIcon.groups.${key}`)}
            </span>
            <div className="k-app-icons">
              {icons.map((id) => {
                const selected = id === chosen
                const label = t(`appearance.appIcon.options.${id}`)
                return (
                  <Toggle key={id} value={id} data-app-icon={id} className="k-app-icon">
                    <span className="k-app-icon__preview" aria-hidden>
                      <img src={appIconUrl(id)} alt="" width={56} height={56} draggable={false} />
                    </span>
                    <span className="k-app-icon__name">
                      {selected && (
                        <span className="k-app-icon__check" aria-hidden>
                          <Icon icon={Tick02Icon} size={13} />
                        </span>
                      )}
                      <b>{label}</b>
                    </span>
                  </Toggle>
                )
              })}
            </div>
          </div>
        ))}
      </ToggleGroup>
      <ControlError error={applyError} />
    </div>
  )
}
