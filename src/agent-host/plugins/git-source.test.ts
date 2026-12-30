import { describe, expect, it } from 'vitest'
import { pluginSource } from '../validate/marketplace'
import { pluginId } from './plugin-id'

const source = {
  kind: 'git',
  url: 'https://git.example.org/team/plugins.git',
  ref: 'release/v1',
  path: 'tools/review',
} as const

describe('Git plugin addresses', () => {
  it.each([source.url, 'git@forge:team/repo.git', 'ssh://git@forge:2222/team/repo.git'])(
    'accepts %s and separates folders',
    (url) => {
      const parsed = pluginSource({ ...source, url }, 'win32')
      expect(parsed).toEqual({ ...source, url })
      expect(pluginId(parsed)).not.toBe(pluginId({ ...source, url, path: 'other' }))
    },
  )

  it.each([
    { url: 'http://127.0.0.1/team/repo' },
    { url: 'file:///tmp/plugin' },
    { url: '--upload-pack=bad' },
    { url: 'https://token@forge/team' },
    { url: 'https://forge/team?token=x' },
    { url: 'ssh://git:secret@forge/repo' },
    { url: 'git@-option:repo' },
    { url: 'ssh://%2doption/repo' },
    { url: 'ext::command' },
    { ref: '--config=bad' },
    { ref: 'main:other' },
    { ref: 'a..b' },
    { ref: 'x\ny' },
    { path: '../other' },
    { path: 'dir/../other' },
    { path: 'C:/temp' },
    { path: 'a\\b' },
    { path: '/root' },
    { path: '.git/config' },
  ])('refuses unsafe input %j', (bad) => {
    expect(() => pluginSource({ ...source, ...bad }, 'linux')).toThrow()
  })
})
