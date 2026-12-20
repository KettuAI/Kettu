import { describe, expect, it } from 'vitest'
import {
  ARCHIVED_NO_PROJECT_KEY,
  archivedNavigationMatchesHost,
  isArchivedSettingsPlace,
  normalizeArchivedProjectFilter,
  reconcileArchivedSectionFilter,
  resolveInitialArchivedFilter,
  type ArchivedFilterNavigation,
} from './archived-filter'

const HOST_A = 'a'.repeat(32)
const HOST_B = 'b'.repeat(32)
const onHost = (hostId: string, path: string): string => `kettu-host:${hostId}:${path}`

describe('archived-filter', () => {
  describe('isArchivedSettingsPlace', () => {
    it('matches only storage/archived', () => {
      expect(isArchivedSettingsPlace({ section: 'storage', item: 'archived' })).toBe(true)
      expect(isArchivedSettingsPlace({ section: 'storage', item: null })).toBe(false)
      expect(isArchivedSettingsPlace({ section: 'agents', item: 'archived' })).toBe(false)
      expect(isArchivedSettingsPlace({ section: null, item: null })).toBe(false)
    })
  })

  describe('normalizeArchivedProjectFilter', () => {
    it('preserves local project paths and rejects remote-qualified paths on local host', () => {
      expect(normalizeArchivedProjectFilter(null, '/work/app')).toBe('/work/app')
      expect(normalizeArchivedProjectFilter(null, 'C:\\Work\\App')).toBe('C:\\Work\\App')
      expect(normalizeArchivedProjectFilter(null, '/tmp/my repo ')).toBe('/tmp/my repo ')
      expect(normalizeArchivedProjectFilter(null, ARCHIVED_NO_PROJECT_KEY)).toBe(
        ARCHIVED_NO_PROJECT_KEY,
      )
      expect(normalizeArchivedProjectFilter(null, onHost(HOST_A, '/work/app'))).toBeNull()
      expect(normalizeArchivedProjectFilter(null, 'kettu-host:malformed')).toBeNull()
      expect(normalizeArchivedProjectFilter(null, '')).toBeNull()
      expect(normalizeArchivedProjectFilter(null, '   ')).toBeNull()
      expect(normalizeArchivedProjectFilter(null, null)).toBeNull()
      expect(normalizeArchivedProjectFilter(null, undefined)).toBeNull()
    })

    it('keeps remote paths host-qualified and isolates them from local and other hosts', () => {
      const remotePosix = onHost(HOST_A, '/work/app')
      const remoteWin = onHost(HOST_A, 'C:\\Work\\App')

      expect(normalizeArchivedProjectFilter(HOST_A, remotePosix)).toBe(remotePosix)
      expect(normalizeArchivedProjectFilter(HOST_A, remoteWin)).toBe(remoteWin)
      // Bare native path targeted at a remote host is qualified to avoid colliding with local `/work/app`.
      expect(normalizeArchivedProjectFilter(HOST_A, '/work/app')).toBe(remotePosix)
      expect(normalizeArchivedProjectFilter(HOST_A, 'C:\\Work\\App')).toBe(remoteWin)
      expect(normalizeArchivedProjectFilter(HOST_A, ARCHIVED_NO_PROJECT_KEY)).toBe(
        ARCHIVED_NO_PROJECT_KEY,
      )
      // Reject paths belonging to another remote host or empty qualified native paths.
      expect(normalizeArchivedProjectFilter(HOST_A, onHost(HOST_B, '/work/app'))).toBeNull()
      expect(normalizeArchivedProjectFilter(HOST_A, onHost(HOST_A, ''))).toBeNull()
      expect(normalizeArchivedProjectFilter(HOST_A, onHost(HOST_A, '   '))).toBeNull()
      expect(normalizeArchivedProjectFilter(HOST_A, 'kettu-host:malformed')).toBeNull()
    })
  })

  describe('resolveInitialArchivedFilter', () => {
    it('initializes projectFilter from a matching local project navigation', () => {
      const nav: ArchivedFilterNavigation = {
        seq: 1,
        hostId: null,
        projectFilter: '/work/local-a',
      }
      expect(resolveInitialArchivedFilter(nav, null)).toEqual({
        projectFilter: '/work/local-a',
        appliedSeq: 1,
      })
    })

    it('isolates remote host project navigation from a same-path local project', () => {
      const sharedPath = '/work/same-path'
      const remoteNav: ArchivedFilterNavigation = {
        seq: 2,
        hostId: HOST_A,
        projectFilter: onHost(HOST_A, sharedPath),
      }
      expect(archivedNavigationMatchesHost(remoteNav, HOST_A)).toBe(true)
      expect(archivedNavigationMatchesHost(remoteNav, null)).toBe(false)
      expect(archivedNavigationMatchesHost(remoteNav, HOST_B)).toBe(false)

      expect(resolveInitialArchivedFilter(remoteNav, HOST_A)).toEqual({
        projectFilter: onHost(HOST_A, sharedPath),
        appliedSeq: 2,
      })
      expect(resolveInitialArchivedFilter(remoteNav, null)).toEqual({
        projectFilter: null,
        appliedSeq: 0,
      })
      expect(resolveInitialArchivedFilter(remoteNav, HOST_B)).toEqual({
        projectFilter: null,
        appliedSeq: 0,
      })
    })

    it('supports No project navigation scoped to its host', () => {
      const remoteNoProject: ArchivedFilterNavigation = {
        seq: 3,
        hostId: HOST_A,
        projectFilter: ARCHIVED_NO_PROJECT_KEY,
      }
      expect(resolveInitialArchivedFilter(remoteNoProject, HOST_A)).toEqual({
        projectFilter: ARCHIVED_NO_PROJECT_KEY,
        appliedSeq: 3,
      })
      expect(resolveInitialArchivedFilter(remoteNoProject, null)).toEqual({
        projectFilter: null,
        appliedSeq: 0,
      })
    })

    it('starts unfiltered when opened directly without project context or without navigation', () => {
      expect(resolveInitialArchivedFilter(null, null)).toEqual({
        projectFilter: null,
        appliedSeq: 0,
      })
      expect(resolveInitialArchivedFilter({ seq: 4, projectFilter: null }, null)).toEqual({
        projectFilter: null,
        appliedSeq: 4,
      })
      expect(resolveInitialArchivedFilter({ seq: 4, projectFilter: null }, HOST_A)).toEqual({
        projectFilter: null,
        appliedSeq: 4,
      })
    })
  })

  describe('reconcileArchivedSectionFilter', () => {
    it('updates projectFilter from Project A to Project B while Archived is already mounted', () => {
      const result = reconcileArchivedSectionFilter({
        prevHostId: null,
        hostId: null,
        appliedSeq: 1,
        navigation: { seq: 2, hostId: null, projectFilter: '/work/project-b' },
        currentProjectFilter: '/work/project-a',
      })
      expect(result).toEqual({
        hostChanged: false,
        navigationApplied: true,
        nextAppliedSeq: 2,
        nextProjectFilter: '/work/project-b',
        resetAuxFilters: true,
      })
    })

    it('re-applies the same project when re-triggered after the user cleared or changed the filter', () => {
      const result = reconcileArchivedSectionFilter({
        prevHostId: null,
        hostId: null,
        appliedSeq: 1,
        navigation: { seq: 2, hostId: null, projectFilter: '/work/project-a' },
        currentProjectFilter: null,
      })
      expect(result).toEqual({
        hostChanged: false,
        navigationApplied: true,
        nextAppliedSeq: 2,
        nextProjectFilter: '/work/project-a',
        resetAuxFilters: true,
      })
    })

    it('clears projectFilter to null when opened directly without project context while already open', () => {
      const result = reconcileArchivedSectionFilter({
        prevHostId: null,
        hostId: null,
        appliedSeq: 1,
        navigation: { seq: 2, projectFilter: null },
        currentProjectFilter: '/work/project-a',
      })
      expect(result).toEqual({
        hostChanged: false,
        navigationApplied: true,
        nextAppliedSeq: 2,
        nextProjectFilter: null,
        resetAuxFilters: true,
      })
    })

    it('resets projectFilter to null when manually switching hosts inside Settings › Archived', () => {
      const resultWithClearedNav = reconcileArchivedSectionFilter({
        prevHostId: null,
        hostId: HOST_A,
        appliedSeq: 1,
        navigation: null,
        currentProjectFilter: '/work/project-a',
      })
      expect(resultWithClearedNav).toEqual({
        hostChanged: true,
        navigationApplied: false,
        nextAppliedSeq: 1,
        nextProjectFilter: null,
        resetAuxFilters: true,
      })

      // Even if a stale navigation for the old host remained, it never applies to the new host.
      const resultWithStalePrevHostNav = reconcileArchivedSectionFilter({
        prevHostId: null,
        hostId: HOST_A,
        appliedSeq: 1,
        navigation: { seq: 1, hostId: null, projectFilter: '/work/project-a' },
        currentProjectFilter: '/work/project-a',
      })
      expect(resultWithStalePrevHostNav).toEqual({
        hostChanged: true,
        navigationApplied: false,
        nextAppliedSeq: 1,
        nextProjectFilter: null,
        resetAuxFilters: true,
      })
    })

    it('applies a fresh host+project navigation across a simultaneous host switch', () => {
      const remoteProject = onHost(HOST_A, '/work/same-path')
      const result = reconcileArchivedSectionFilter({
        prevHostId: null,
        hostId: HOST_A,
        appliedSeq: 1,
        navigation: { seq: 2, hostId: HOST_A, projectFilter: remoteProject },
        currentProjectFilter: '/work/same-path',
      })
      expect(result).toEqual({
        hostChanged: true,
        navigationApplied: true,
        nextAppliedSeq: 2,
        nextProjectFilter: remoteProject,
        resetAuxFilters: true,
      })
    })

    it('preserves user-selected projectFilter on ordinary re-renders', () => {
      const result = reconcileArchivedSectionFilter({
        prevHostId: null,
        hostId: null,
        appliedSeq: 2,
        navigation: { seq: 2, hostId: null, projectFilter: '/work/project-a' },
        currentProjectFilter: '/work/user-picked',
      })
      expect(result).toEqual({
        hostChanged: false,
        navigationApplied: false,
        nextAppliedSeq: 2,
        nextProjectFilter: '/work/user-picked',
        resetAuxFilters: false,
      })
    })
  })
})
