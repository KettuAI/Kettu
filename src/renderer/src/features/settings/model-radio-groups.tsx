import {
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioItem,
} from '@renderer/components/ui/dropdown-menu'
import { UpstreamWord } from '@renderer/features/agents/model-words'
import type { SettingsModelChoice, SettingsModelGroup } from './model-picker-options'

/** An agent's models as the radio items of a menu, under a heading for each source. */
export function ModelRadioGroups({
  groups,
  valueOf,
  onPick,
}: {
  groups: readonly SettingsModelGroup[]
  valueOf: (model: SettingsModelChoice) => string
  /** Closes the menu too; left out where the radio group itself takes the choice. */
  onPick?: (model: SettingsModelChoice) => void
}) {
  return groups.map(({ key, group, showHeader, models }) => (
    <DropdownMenuGroup key={key}>
      {showHeader && <DropdownMenuLabel>{group}</DropdownMenuLabel>}
      {models.map((model) => (
        <DropdownMenuRadioItem
          key={model.value}
          value={valueOf(model)}
          title={
            model.rawModelId && model.rawModelId !== model.label
              ? `${model.label} · ${model.rawModelId}`
              : model.label
          }
          {...(onPick ? { closeOnClick: true, onClick: () => onPick(model) } : {})}
        >
          <span className="min-w-0 flex-1 truncate">{model.label}</span>
          <UpstreamWord upstream={model.upstream} />
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuGroup>
  ))
}
