// How a publisher shows to others: the picture, the name, a line about them, where else to find
// them, and where they take feedback.

import { useRef, useState, type FormEvent, type ReactNode } from 'react'
import { UserIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  MARKET_PEOPLE_LIMITS,
  MARKET_PICTURE_TYPES,
  type MarketProfile,
  type MarketProfileChange,
} from '@shared/market-people'
import { DialogClose } from '@renderer/components/ui/dialog'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'
import { useMyMaker } from './use-my-account'
import {
  DialogPart,
  GlyphTile,
  MarketDialog,
  MarketDialogBody,
  MarketDialogError,
  MarketDialogFoot,
  MarketDialogHead,
} from './market-dialog'
import { MakerAvatar } from './market-person'
import { MarketButton } from './market-ui'
import { askPeople, keepPeople, PeopleError, refreshPeople, usePeople } from './people-data'
import { profilePicture } from './profile-picture'

export function ProfileDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation('marketplace')
  return (
    <MarketDialog open={open} onOpenChange={onOpenChange} width="wide">
      <MarketDialogHead
        tile={<GlyphTile icon={UserIcon} />}
        title={t('market.profile.title')}
        line={t('market.profile.line')}
      />
      <ProfileSteps onDone={() => onOpenChange(false)} />
    </MarketDialog>
  )
}

function ProfileSteps({ onDone }: { onDone: () => void }) {
  const { data, error } = usePeople({ do: 'profile' })
  if (!data) {
    return (
      <MarketDialogBody>
        <MarketDialogError>{error}</MarketDialogError>
      </MarketDialogBody>
    )
  }
  return <ProfileForm profile={data} onDone={onDone} />
}

type Texts = Pick<MarketProfile, 'name' | 'bio' | 'github' | 'website'>

function ProfileForm({ profile, onDone }: { profile: MarketProfile; onDone: () => void }) {
  const { t } = useTranslation(['marketplace', 'common'])
  const scope = useHostScope()
  const [texts, setTexts] = useState<Texts>({
    name: profile.name,
    bio: profile.bio,
    github: profile.github,
    website: profile.website.replace(/^https:\/\//, ''),
  })
  const [feedback, setFeedback] = useState(profile.feedback)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const keep = (next: MarketProfile) => {
    keepPeople(scope, { do: 'profile' }, next)
    refreshPeople(scope, ['author'])
  }
  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const website = texts.website.trim().replace(/^http:\/\//i, 'https://')
    const next: Texts = {
      name: texts.name.trim(),
      bio: texts.bio.trim(),
      github: githubLogin(texts.github),
      website: !website || /^https:\/\//i.test(website) ? website : `https://${website}`,
    }
    const change: MarketProfileChange = Object.fromEntries(
      Object.entries({ ...next, feedback }).filter(
        ([key, value]) => profile[key as keyof MarketProfile] !== value,
      ),
    )
    if (Object.keys(change).length === 0) return onDone()
    setBusy(true)
    setError(null)
    try {
      keep(await askPeople(scope, { do: 'set-profile', change }))
      onDone()
      toast(t('market.profile.saved'), undefined, { tone: 'success' })
    } catch (e) {
      setError(errorMessage(e))
      setBusy(false)
    }
  }
  const field = (key: keyof Texts, placeholder: string, limit: number) => (
    <span className="mkt-in">
      <input
        maxLength={limit}
        placeholder={placeholder}
        value={texts[key]}
        spellCheck={key === 'name' ? undefined : false}
        onChange={(event) => setTexts({ ...texts, [key]: event.target.value })}
      />
    </span>
  )
  return (
    <form onSubmit={(event) => void save(event)}>
      <MarketDialogBody>
        <Picture onKeep={keep} onError={setError} />
        <div className="mkt-2">
          <Field label={t('market.add.name')}>
            {field('name', t('market.add.name'), MARKET_PEOPLE_LIMITS.name)}
          </Field>
          <Field label={t('market.profile.handle')}>
            <span className="mkt-in" data-off="">
              <input value={`@${profile.handle}`} readOnly tabIndex={-1} />
            </span>
          </Field>
        </div>
        <Field label={t('market.profile.bio')}>
          <span className="mkt-in mkt-in--area">
            <textarea
              rows={2}
              maxLength={MARKET_PEOPLE_LIMITS.bio}
              placeholder={t('market.profile.bioPlaceholder')}
              value={texts.bio}
              onChange={(event) => setTexts({ ...texts, bio: event.target.value })}
            />
          </span>
        </Field>
        <div className="mkt-2">
          <Field label="GitHub">{field('github', t('market.profile.githubPlaceholder'), 80)}</Field>
          <Field label={t('market.profile.website')}>
            {field('website', t('market.profile.websitePlaceholder'), 200)}
          </Field>
        </div>
        <DialogPart label={t('market.profile.where')}>
          <div className="mkt-2" role="group" aria-label={t('market.profile.where')}>
            {(['kettu', 'repository'] as const).map((where) => (
              <button
                key={where}
                type="button"
                className="mkt-opt"
                aria-pressed={feedback === where}
                onClick={() => setFeedback(where)}
              >
                <b>{t(where === 'kettu' ? 'market.profile.here' : 'market.profile.repository')}</b>
                <small>
                  {t(
                    where === 'kettu' ? 'market.profile.hereLine' : 'market.profile.repositoryLine',
                  )}
                </small>
              </button>
            ))}
          </div>
        </DialogPart>
        <MarketDialogError>{error}</MarketDialogError>
      </MarketDialogBody>
      <MarketDialogFoot>
        <DialogClose render={<MarketButton />}>{t('common:actions.cancel')}</DialogClose>
        <MarketButton type="submit" look="main" deed="get" busy={busy}>
          {t('market.do.save')}
        </MarketButton>
      </MarketDialogFoot>
    </form>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label>
      <span className="mkt-box__label">{label}</span>
      {children}
    </label>
  )
}

/** Takes the account's address too, which is what one copies. */
function githubLogin(text: string): string {
  return text
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '')
    .replace(/^@|\/.*$/g, '')
}

/** The picture changes at once, since it is chosen from what it will look like. */
function Picture({
  onKeep,
  onError,
}: {
  onKeep: (next: MarketProfile) => void
  onError: (error: string | null) => void
}) {
  const { t } = useTranslation('marketplace')
  const scope = useHostScope()
  const me = useMyMaker()
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState<'upload' | 'github' | null>(null)
  const change = async (how: 'upload' | 'github', ask: () => Promise<MarketProfile | null>) => {
    setBusy(how)
    onError(null)
    try {
      const next = await ask()
      if (next) onKeep(next)
      else onError(t('market.profile.badPicture'))
    } catch (e) {
      const none = e instanceof PeopleError && e.failure.code === 'no_github'
      onError(none ? t('market.profile.noGithub') : errorMessage(e))
    } finally {
      setBusy(null)
    }
  }
  const upload = async (file: File): Promise<MarketProfile | null> => {
    const picture = await profilePicture(file)
    return picture && (await askPeople(scope, { do: 'set-picture', ...picture }))
  }
  return (
    <div className="mkt-picture">
      <MakerAvatar maker={me} size={64} />
      <div>
        <input
          ref={input}
          type="file"
          accept={MARKET_PICTURE_TYPES.join(',')}
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) void change('upload', () => upload(file))
          }}
        />
        <MarketButton
          busy={busy === 'upload'}
          disabled={busy !== null}
          onClick={() => input.current?.click()}
        >
          {t('market.profile.upload')}
        </MarketButton>
        <MarketButton
          busy={busy === 'github'}
          disabled={busy !== null}
          onClick={() => void change('github', () => askPeople(scope, { do: 'github-picture' }))}
        >
          {t('market.profile.fromGithub')}
        </MarketButton>
      </div>
    </div>
  )
}
