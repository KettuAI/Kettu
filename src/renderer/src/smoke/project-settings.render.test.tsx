// Every page of Project settings, while it loads, with a full project, an empty one, one whose host
// refuses and one on another computer, in English and Chinese.
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Project } from '@shared/agent-host'
import { DEFAULT_WORKTREE_SETTINGS } from '@shared/git'
import type { MarketServer, MarketSkill } from '@shared/marketplace'
import { TooltipProvider } from '@renderer/components/ui/tooltip'
import { ProjectSettingsDialog } from '@renderer/features/project-settings/project-settings-dialog'
import {
  closeProjectSettings,
  openProjectSettings,
  showProjectSettingsPage,
  type ProjectSettingsPage,
} from '@renderer/features/project-settings/project-settings-model'
import { onHost } from '@renderer/lib/host-paths'
import { applyLanguage } from '@renderer/lib/i18n'
import { useHostsStore } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSettingsStore } from '@renderer/stores/settings'
import { mountGuard, seedStores, settle } from './fixtures'

const SITE = '/Users/me/code/site'
const REMOTE = '0123456789abcdef0123456789abcdef'
const PAGES: ProjectSettingsPage[] = ['general', 'folders', 'skills', 'mcp', 'worktrees']

const servers = Array.from({ length: 30 }, (_, i): MarketServer => ({
  id: `com.example/server-${i}`,
  name: `server-${i}`,
  title: `Server ${i}`,
  source: 'registry',
  version: null,
  spec: {
    type: 'http',
    transport: 'streamable-http',
    url: 'https://mcp.example.com/mcp',
    headers: [],
  },
  agents: 'all',
  on: i % 5 !== 0,
  ...(i % 3 === 0 ? { projects: { mode: 'only', paths: [SITE] } } : {}),
}))
const skills = Array.from({ length: 30 }, (_, i): MarketSkill => ({
  id: `example/skills:skill-${i}`,
  name: `skill-${i}`,
  description: `Does thing ${i}.`,
  source: 'catalog',
  origin: 'https://github.com/example/skills',
  version: null,
  agents: 'all',
  on: i % 5 !== 0,
}))
const full: Partial<Project> = {
  folders: [SITE, '/Users/me/code/app', '/Users/me/code/gone'],
  missingFolders: ['/Users/me/code/gone'],
  ignoreRepositories: ['vendor/kit'],
  repositories: [
    { path: SITE, name: 'site', source: 'root', git: true },
    ...Array.from({ length: 30 }, (_, i) => ({
      path: `${SITE}/packages/part-${i}`,
      name: `part-${i}`,
      source: 'discovered' as const,
      git: true,
    })),
  ],
}

const ANSWERS: Record<string, unknown> = {
  'projects.worktreeSettings': { ...DEFAULT_WORKTREE_SETTINGS, setupMinutes: 10 },
  'projects.skills': {
    skills: [
      {
        name: 'pdf',
        description: 'Works with PDF files.',
        folder: '.claude/skills/pdf',
        path: `${SITE}/.claude/skills/pdf`,
      },
    ],
  },
  'projects.mcp': {
    folder: SITE,
    declared: [
      {
        name: 'postgres',
        target: 'npx postgres-mcp',
        files: ['.mcp.json'],
        filePath: `${SITE}/.mcp.json`,
        consent: 'skipped',
      },
    ],
    consentStatus: 'skipped',
  },
}
const EMPTY: Record<string, unknown> = {
  ...ANSWERS,
  'projects.skills': { skills: [] },
  'projects.mcp': { folder: SITE, declared: [], consentStatus: null },
}

const { kettu } = window

/** The host answers what `answer` does; what that leaves undefined stays pending, as in all of these. */
function answerWith(answer: (method: string) => Promise<unknown> | undefined) {
  const request = (method: string, params: unknown) =>
    answer(method) ?? kettu.agents.request(method as never, params as never)
  const agents = new Proxy(kettu.agents, {
    get: (target, key) => (key === 'request' ? request : Reflect.get(target, key)),
  })
  const patched = new Proxy(kettu, {
    get: (target, key) => (key === 'agents' ? agents : Reflect.get(target, key)),
  })
  Object.defineProperty(window, 'kettu', { value: patched, configurable: true })
}

function seed(project: Partial<Project>, mcp: MarketServer[], kept: MarketSkill[]) {
  useProjectsStore.setState((s) => ({
    projects: s.projects.map((item) => (item.path === SITE ? { ...item, ...project } : item)),
  }))
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, marketplace: { ...s.settings.marketplace, mcp, skills: kept } },
  }))
}

async function openAll(name: string, path: string) {
  const guard = mountGuard()
  try {
    render(
      <TooltipProvider>
        <ProjectSettingsDialog />
      </TooltipProvider>,
      guard.rootOptions,
    )
    act(() => openProjectSettings({ path }))
    await settle()
    for (const page of PAGES) {
      act(() => showProjectSettingsPage(page))
      await settle()
      expect(screen.getByRole('dialog')).toBeTruthy()
      guard.expectNoCrash(`${page} ${name}`)
    }
  } finally {
    guard.restore()
  }
}

const initial = useSettingsStore.getState()

beforeEach(() => seedStores())

afterEach(() => {
  act(() => closeProjectSettings())
  cleanup()
  useSettingsStore.setState(initial, true)
  Object.defineProperty(window, 'kettu', { value: kettu, configurable: true })
})

const cases: [string, () => void][] = [
  ['while it loads', () => seed(full, servers, skills)],
  [
    'with a full project',
    () => {
      seed(full, servers, skills)
      answerWith((method) => (method in ANSWERS ? Promise.resolve(ANSWERS[method]) : undefined))
    },
  ],
  [
    'with nothing in it',
    () => {
      seed({}, [], [])
      answerWith((method) => (method in EMPTY ? Promise.resolve(EMPTY[method]) : undefined))
    },
  ],
  [
    'when the host refuses',
    () => {
      seed({ ...full, missing: true }, servers, skills)
      answerWith((method) => (method in ANSWERS ? Promise.reject(new Error('No')) : undefined))
    },
  ],
]

it('opens every page of a project on another computer', async () => {
  applyLanguage('en')
  const path = onHost(REMOTE, SITE)
  useHostsStore.setState((s) => ({
    status: s.status && {
      ...s.status,
      hosts: (s.status.hosts ?? []).slice(0, 1).map((host) => ({ ...host, id: REMOTE })),
    },
  }))
  useProjectsStore.setState((s) => ({
    projects: [...s.projects, { ...s.projects[0]!, path, name: 'site' }],
  }))
  await openAll('on another computer', path)
})

describe.each(['en', 'zh-CN'] as const)('Project settings in %s', (locale) => {
  it.each(cases)('opens every page %s', async (name, prepare) => {
    applyLanguage(locale)
    prepare()
    await openAll(name, SITE)
  })
})
