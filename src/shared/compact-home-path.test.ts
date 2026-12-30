import { expect, it } from 'vitest'
import { compactHomePath } from './compact-home-path'

it.each([
  ['/home/alice/demo', '/'],
  ['', '/'],
  ['/', '/'],
  ['/demo', '//'],
  ['///demo', '///'],
  ['\\\\demo', '\\\\'],
  ['\\\\server\\demo', '\\\\server'],
  ['//server/demo', '//server'],
  ['//HOME/alice/demo', '//home/alice'],
  ['C:', 'C:\\'],
  ['C:demo', 'C:/'],
  ['/home/alice2', '/home/alice'],
  ['/home/alice/../bob', '/home/alice'],
])('preserves %j outside a known home %j', (path, home) => {
  expect(compactHomePath(path, home)).toBe(path)
})

it.each([
  ['/home/alice//demo', '/home/alice/', '~/demo'],
  ['/home/alice///', '/home/alice', '~'],
  ['c:/', 'C:\\', '~'],
  ['C:\\\\demo', 'c:/', '~/demo'],
  ['\\\\HOST\\Share\\\\demo', '//host/share', '~/demo'],
  ['//host/share/demo', '\\\\HOST\\Share', '~/demo'],
  ['//host/share/demo', '//host/share', '~/demo'],
])('shortens %j under %j to %j', (path, home, expected) => {
  expect(compactHomePath(path, home)).toBe(expected)
})
