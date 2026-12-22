// What a plugin's own program is told of as, before an install and after it: where it comes from,
// who built it, what macOS does before it first opens, and why it does not run on a computer.

import type { ReactNode } from 'react'
import { ComputerIcon, Shield01Icon, SourceCodeIcon } from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { TFunction } from 'i18next'
import type { ComputerFacts } from '@shared/marketplace-computers'
import {
  isFolderProgram,
  programName,
  programSystems,
  type ListedNative,
  type PluginNative,
  type PluginProgram,
  type ProgramBuild,
  type ProgramFirstStart,
  type ProgramHere,
} from '@shared/plugin-native'
import { storageBytes } from '@renderer/lib/format'
import { ExternalLink } from './parts'
import { githubShort } from './plugin-model'

export interface ProgramRow {
  key: string
  icon: IconSvgElement
  title: string
  note: string
  /** The author could have changed what was built. */
  caution?: boolean
  end?: ReactNode
}

function builtBy(
  t: TFunction<'marketplace'>,
  build: ProgramBuild | null | undefined,
): string | null {
  if (build === undefined) return null
  if (build === null) return t('plugin.program.unbuilt')
  return t(build.hosted ? 'plugin.program.built' : 'plugin.program.builtOwn', {
    workflow: build.workflow.path.split('/').at(-1),
    commit: build.commit.slice(0, 7),
  })
}

function sourceRow(
  t: TFunction<'marketplace'>,
  native: Pick<PluginNative, 'source'>,
  own: PluginProgram | null,
  build: ProgramBuild | null | undefined,
  named: boolean,
): ProgramRow {
  if (own && isFolderProgram(own)) {
    return {
      key: 'source',
      icon: SourceCodeIcon,
      title: named ? programName(own) : t('plugin.program.fromFolder'),
      note: named ? t('plugin.program.folder', { path: own.path }) : own.path,
    }
  }
  const repository = githubShort(native.source)
  return {
    key: 'source',
    icon: SourceCodeIcon,
    title:
      own && named
        ? t('plugin.program.from', { name: programName(own), repository })
        : t('plugin.program.fromNone', { repository }),
    // Nothing is downloaded where no program is for the computer.
    note: [own ? storageBytes(own.size) : null, own || build ? builtBy(t, build) : null]
      .filter(Boolean)
      .join(' · '),
    caution: build?.hosted === false,
    end: build ? (
      <ExternalLink href={build.run} label={t('plugin.program.seeBuild')} />
    ) : (
      <ExternalLink href={native.source} label={t('plugin.program.seeSource')} />
    ),
  }
}

export function programRows(
  t: TFunction<'marketplace'>,
  {
    native,
    own,
    bar,
    build,
    firstStart,
    named = true,
  }: ProgramHere & {
    native: PluginNative
    /** Null when nobody checked how it was built; left out when that is not known here. */
    build?: ProgramBuild | null
    /** `both` before the app is here to look at; null once it has run. */
    firstStart: ProgramFirstStart | 'both' | null
    /** False under a line that names the program already. */
    named?: boolean
  },
): ProgramRow[] {
  const rows = [sourceRow(t, native, own, build, named)]
  if (bar === 'system') {
    rows.push({
      key: 'bar',
      icon: ComputerIcon,
      title: t('plugin.program.bar.system'),
      note: t('plugin.program.bar.systemNote', {
        systems: programSystems(native.programs).join(', '),
      }),
    })
  } else if (bar === 'screen') {
    rows.push({
      key: 'bar',
      icon: ComputerIcon,
      title: t('plugin.program.bar.screen'),
      note: t('plugin.program.bar.screenNote'),
    })
  } else if (own?.platform === 'darwin' && !isFolderProgram(own) && firstStart) {
    rows.push({
      key: 'mac',
      icon: Shield01Icon,
      title: t('plugin.program.mac.title'),
      note: t(`plugin.program.mac.${firstStart}`),
    })
  }
  return rows
}

/** The program of a listing for a computer whose architecture only the computer itself knows. */
export function listedProgram(
  native: ListedNative,
  computer: Pick<ComputerFacts, 'platform' | 'desktop'>,
): ProgramHere & { build: ProgramBuild | null } {
  const [own = null] = native.programs.filter((program) => program.platform === computer.platform)
  const bar =
    own === null ? 'system' : computer.desktop === false && !native.headless ? 'screen' : null
  return { own, bar, build: (own ?? native.programs[0])?.build ?? null }
}
