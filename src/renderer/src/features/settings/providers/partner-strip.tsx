import { ArrowRight01Icon } from '@hugeicons/core-free-icons'
import type { ProviderPreset, ProviderPresetBanner } from '@shared/providers'
import { Icon } from '@renderer/components/affect/app-shell'
import { ProviderMark } from '@renderer/components/providers/provider-mark'
import packycodeLockup from '@renderer/assets/providers/packycode-lockup.svg'
import { isZhLocale, presetDisplayName } from './helpers'

/** Partners whose own lettering ships with the app; any other gets its icon and its name. */
const LOCKUPS: Readonly<Record<string, string>> = { packycode: packycodeLockup }

/** One partner across the whole width of the partner cards. */
export function PartnerStrip({
  preset,
  banner,
  added,
  onPick,
}: {
  preset: ProviderPreset
  banner: ProviderPresetBanner
  /** Says how many of it were added, once there are any. */
  added?: string
  onPick: (preset: ProviderPreset) => void
}) {
  const zh = isZhLocale()
  const name = presetDisplayName(preset)
  const note = (zh && banner.zhNote) || banner.note
  const offer = (zh && banner.zhOffer) || banner.offer
  const lockup = LOCKUPS[preset.icon]
  return (
    <div className="kmp-strip-fit">
      <button type="button" className="kmp-strip" onClick={() => onPick(preset)}>
        {lockup ? (
          <img className="kmp-strip__lockup" src={lockup} alt={name} draggable={false} />
        ) : (
          <span className="kmp-strip__who">
            <ProviderMark
              id={preset.icon || preset.id}
              name={preset.name}
              iconSvg={preset.iconSvg}
              size={24}
              boxSize={24}
            />
            <b>{name}</b>
          </span>
        )}
        <span className="kmp-strip__t">
          <span>{(zh && banner.zhText) || banner.text}</span>
          {note && <small>{note}</small>}
        </span>
        {banner.facts?.map((fact) => (
          <span key={fact.label} className="kmp-strip__fact">
            <b>{fact.value}</b>
            {(zh && fact.zhLabel) || fact.label}
          </span>
        ))}
        {added && <span className="kmp-strip__added">{added}</span>}
        {offer && (
          <span className="kmp-strip__offer">
            {/* The figure of an offer is set larger than the words around it. */}
            {offer
              .split(/(\d[\d.,]*%?)/)
              .map((part, index) => (index % 2 ? <b key={index}>{part}</b> : part))}
          </span>
        )}
        <Icon icon={ArrowRight01Icon} size={14} />
      </button>
    </div>
  )
}
