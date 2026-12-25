// The text of a listing that is out, as its publisher changes it on its own page: every change is
// written to the listing as it is done, with no new version, and put back when it is refused.

import { useEffect, useRef, useState } from 'react'
import {
  listingTextOf,
  publishLanguages,
  sameCode,
  textTooLong,
  type ListingText,
} from '@shared/market-listing-text'
import { pickLocalized } from '@shared/listing-locale'
import {
  LISTING_CATEGORIES_MAX,
  type ListingChange,
  type MineListing,
} from '@shared/market-publish'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import { opensInPreview, previewShown } from './publish-flow'
import type { PublishMode } from './publish-page'
import { usePublishShots } from './publish-shots'
import { usePublishedStore } from './published-hooks'
import { publishedItem } from './published-keys'

type Field = 'name' | 'line' | 'readme'

export function useListingText(listing: MineListing, textApi: boolean) {
  const scope = useHostScope()
  const store = usePublishedStore()
  const item = publishedItem(listing.id)
  // As it was last read, with what was changed here since, until the listings are read again.
  const [own, setOwn] = useState({ of: listing, shown: listing })
  if (own.of !== listing) setOwn({ of: listing, shown: listing })
  const now = own.of === listing ? own.shown : listing
  const [mode, setMode] = useState<PublishMode>(() => (opensInPreview(item) ? 'preview' : 'edit'))
  const [picked, setPicked] = useState<string | null>(null)
  const [open, setOpen] = useState<{ field: Field; value: string } | null>(null)
  // Escape closes a field before the blur that follows would save it.
  const ended = useRef(false)
  useEffect(() => previewShown(item), [item])

  const text: ListingText = listingTextOf(now.name, now.description, now.language, now.locales)
  const languages = textApi ? publishLanguages(text.original) : [text.original]
  const mine = currentLocale()
  const language = picked ?? languages.find((code) => sameCode(code, mine)) ?? text.original
  const isOriginal = sameCode(language, text.original)
  const written = text.texts[language]
  const shown = pickLocalized(text.texts, language, {
    original: text.texts[text.original] ?? null,
    originalLanguage: text.original,
    usable: (value) => value.name.trim() !== '' || value.description.trim() !== '',
  })
  const about = isOriginal ? (now.about ?? '') : (now.locales?.[language]?.readme ?? '')

  /** Shows `next` at once and saves it; a refusal puts the listing back as it was. */
  const save = (next: MineListing, request: Promise<MineListing>) => {
    setOwn({ of: listing, shown: next })
    request.then(
      () => void store.getState().load(),
      (error: unknown) => {
        setOwn({ of: listing, shown: listing })
        toast(errorMessage(error), undefined, { tone: 'warning' })
      },
    )
  }
  const change = (what: Omit<ListingChange, 'locales'>) =>
    save(
      { ...now, ...what } as MineListing,
      scope.request('market.updateListing', { id: listing.id, change: what }),
    )
  const changeLanguage = (
    what: { name?: string; description?: string; readme?: string },
    confirm = false,
  ) => {
    const { name = '', description = '' } = { ...written, ...what }
    const was = now.locales?.[language]
    save(
      {
        ...now,
        locales: { ...now.locales, [language]: { ...was, ...what, origin: 'author' } },
      },
      scope.request('market.writeListingText', {
        id: listing.id,
        locale: language,
        text: confirm
          ? { confirm: true }
          : what.readme !== undefined
            ? { readme: what.readme || null }
            : { name: name.trim(), description: description.trim() },
      }),
    )
  }

  const valueOf = (field: Field): string =>
    field === 'readme'
      ? about
      : field === 'name'
        ? (written?.name ?? '')
        : (written?.description ?? '')
  const openField = (field: Field) => {
    ended.current = false
    setOpen({ field, value: valueOf(field) })
  }
  const close = () => {
    ended.current = true
    setOpen(null)
  }
  const invalid = (field: Field, value: string) =>
    field !== 'readme' &&
    textTooLong({
      name: field === 'name' ? value : '',
      description: field === 'line' ? value : '',
      origin: 'original',
    })
  /** Closes the open field and saves it, unless it says the same or can not be kept. */
  const done = () => {
    if (!open || ended.current) return
    close()
    const value = open.value.trim()
    if (value === valueOf(open.field).trim() || invalid(open.field, value)) return
    // The original always has a name and a line.
    if (open.field !== 'readme' && isOriginal && value === '') return
    const key = open.field === 'line' ? 'description' : open.field
    if (!isOriginal) changeLanguage({ [key]: value })
    else if (open.field === 'readme') change({ about: value })
    else change(open.field === 'name' ? { name: value } : { description: value })
  }

  const shots = usePublishShots({
    flowId: '',
    listing: now,
    own: undefined,
    folder: [],
    onSaved: () => void store.getState().load(),
  })

  return {
    now,
    text,
    mode,
    setMode: (next: PublishMode) => {
      done()
      setMode(next)
    },
    languages,
    language,
    isOriginal,
    setLanguage: (code: string) => {
      done()
      setPicked(code)
    },
    name: (written?.name || shown?.value.name || now.name).trim(),
    line: written?.description ?? '',
    fallbackLine: shown?.value.description ?? now.description,
    machine: !isOriginal && written?.origin === 'machine',
    confirm: () => changeLanguage({}, true),
    about,
    open,
    openField,
    write: (value: string) => setOpen((field) => field && { ...field, value }),
    invalid: open ? invalid(open.field, open.value) : false,
    done,
    cancel: close,
    shots,
    change,
    categories: now.categories ?? (now.category ? [now.category] : []),
    maxCategories: textApi ? LISTING_CATEGORIES_MAX : 1,
    setCategories: (next: string[]) =>
      change(
        textApi ? { categories: next, category: next[0] ?? null } : { category: next[0] ?? null },
      ),
    pins: now.pins ?? [],
    unpin: (path: string) =>
      save(now, scope.request('market.unpinField', { id: listing.id, path })),
  }
}
