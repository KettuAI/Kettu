// How a Bot template or a Marketplace role reads in the interface: its words in the user's
// language, the built-in animal its avatar stands for, and which of its routines can be made.
// Kept apart from `bot-templates.ts`, which brings the YAML parser.

import type { BotTemplateManifest, BotTemplateSuggestedRoutine } from './bot-templates'
import {
  botAvatarPreset,
  type BotAvatar,
  type BotAvatarPalette,
  type BotAvatarPreset,
} from './bots'
import { guessListingLanguage, localeField, localizedText, pickLocalized } from './listing-locale'
import type { Schedule } from './routines'
import { validateSchedule } from './schedule'

/** The names and descriptions a template or role carries by language. */
export type TemplateLocales = Record<string, { name?: string; description?: string }>

export interface TemplateText {
  name: string
  description: string
}

/** The name and description of a template in `locale`, or as its author wrote them. */
export function templateText(
  template: TemplateText & { locales?: TemplateLocales },
  locale: string,
): TemplateText {
  const { name, description, locales } = template
  const language = guessListingLanguage(`${name} ${description}`)
  return {
    name: localizedText(localeField(locales, 'name'), locale, name, language),
    description: localizedText(localeField(locales, 'description'), locale, description, language),
  }
}

/** The title and description of a role in `locale`, or as its author wrote them. */
export function roleText(
  role: { title: string; description: string; locales?: TemplateLocales },
  locale: string,
): TemplateText {
  return templateText({ ...role, name: role.title }, locale)
}

/** The first messages a template suggests, in `locale` when it has them. */
export function templateStarters(
  manifest: Pick<BotTemplateManifest, 'starters' | 'startersByLanguage'>,
  locale: string,
): readonly string[] {
  const { starters, startersByLanguage } = manifest
  return pickLocalized(startersByLanguage, locale, { original: starters })?.value ?? starters
}

type AvatarLook =
  | { mode: 'preset'; preset: BotAvatarPreset; palette: BotAvatarPalette }
  | { mode: 'pack'; pack: string; avatarId: string; palette?: BotAvatarPalette }
  | { mode: 'static' }

/** The Marketplace pack of the animals Kettu draws itself. */
const ANIMAL_PACK = /^@?kettu-labs\/origami$/

/** The built-in animal a template's avatar is, named as a preset or through its pack. */
export function templateAnimal(
  avatar: AvatarLook | null | undefined,
): Extract<BotAvatar, { kind: 'preset' }> | null {
  if (avatar?.mode === 'preset') {
    return { kind: 'preset', preset: avatar.preset, palette: avatar.palette }
  }
  if (avatar?.mode !== 'pack' || !ANIMAL_PACK.test(avatar.pack)) return null
  const preset = botAvatarPreset(avatar.avatarId)
  return preset ? { kind: 'preset', preset, palette: avatar.palette ?? 'fox' } : null
}

/** A suggested routine with all a routine needs. */
export interface TemplateRoutine {
  name: string
  prompt: string
  schedule: Schedule
}

/**
 * The suggested routines Kettu can make as they are, and the names of the rest: a template may
 * give a routine without instructions, or with a time that is no cron expression.
 */
export function templateRoutines(suggested: readonly BotTemplateSuggestedRoutine[]): {
  ready: TemplateRoutine[]
  incomplete: string[]
} {
  const ready: TemplateRoutine[] = []
  const incomplete: string[] = []
  for (const { name, prompt, schedule: expression } of suggested) {
    const schedule: Schedule | null = expression ? { kind: 'cron', expression } : null
    if (prompt && schedule && validateSchedule(schedule) === null) {
      ready.push({ name, prompt, schedule })
    } else {
      incomplete.push(name)
    }
  }
  return { ready, incomplete }
}
