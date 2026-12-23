import { describe, expect, it } from 'vitest'
import {
  openableUrl,
  pluginShortcut,
  pluginSystemAnswer,
  pluginSystemCall,
  pluginSystemEvent,
  withoutDesktop,
} from './plugin-system'

const pluginId = 'p0123456789ab'
const notice = { kind: 'notify', pluginId, plugin: 'Mail', id: 'n', title: 'New mail', body: '' }

describe('what a plugin may open', () => {
  it('takes whole web and mail addresses only', () => {
    expect(openableUrl('https://example.com/a?b=c')).toBe('https://example.com/a?b=c')
    expect(openableUrl('http://localhost:8080')).toBe('http://localhost:8080/')
    expect(openableUrl('mailto:ada@example.com?subject=Hi')).toBe(
      'mailto:ada@example.com?subject=Hi',
    )
    for (const url of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,hi',
      'kettu://install?id=1',
      'vscode://file/tmp',
      'ms-msdt:/id',
      'smb://server/share',
      'https://user:secret@example.com',
      'example.com',
      '//example.com',
      '',
      `https://example.com/${'a'.repeat(5000)}`,
      ' https://example.com',
      'https://example.com/\n--flag',
    ]) {
      expect(openableUrl(url), url).toBeNull()
    }
  })

  it('refuses a mail address that names a file to attach, however it is written', () => {
    for (const name of ['attach', 'attachment', 'Attach', '%61ttach', 'x&attach']) {
      expect(openableUrl(`mailto:a@example.com?${name}=/etc/passwd`), name).toBeNull()
    }
  })
})

describe('a combination a plugin may hold', () => {
  it('needs two held keys, or one with a function key', () => {
    expect(pluginShortcut('Mod+Shift+K')).toEqual({ shortcut: 'Mod+Shift+K' })
    expect(pluginShortcut('Alt+F5')).toEqual({ shortcut: 'Alt+F5' })
    for (const value of ['K', 'Mod+C', 'Shift+K', 'F5', 'Mod+Shift', '', 5, null]) {
      expect(pluginShortcut(value), String(value)).toHaveProperty('error')
    }
  })
})

describe('the messages between the host and main', () => {
  it('takes only calls it knows, with only what they carry', () => {
    expect(pluginSystemCall({ ...notice, answers: true, extra: 1 })).toEqual({
      ...notice,
      answers: true,
    })
    const ofKind = { ...notice, answers: true, noticeKind: 'build-failed' }
    expect(pluginSystemCall(ofKind)).toEqual(ofKind)
    expect(pluginSystemCall({ kind: 'open-url', url: 'https://example.com' })).toEqual({
      kind: 'open-url',
      url: 'https://example.com/',
    })
    for (const call of [
      null,
      'notify',
      {},
      { kind: 'quit' },
      { ...notice },
      { ...notice, answers: true, pluginId: '../x' },
      { ...notice, answers: true, title: 'a'.repeat(121) },
      { ...notice, answers: true, title: '' },
      { ...notice, answers: true, noticeKind: 'p0123456789ab/a' },
      { kind: 'open-url', url: 'file:///etc/passwd' },
      { kind: 'open-file', path: '/a' },
      { kind: 'clipboard-write', text: 1 },
      { kind: 'clipboard-write', text: 'a'.repeat(500_001) },
      { kind: 'shortcut-register', pluginId, accelerator: 'Mod+C' },
      { kind: 'shortcut-register', accelerator: 'Mod+Shift+K' },
      { kind: 'shortcut-unregister', pluginId, accelerator: 'nonsense' },
    ]) {
      expect(pluginSystemCall(call), JSON.stringify(call)?.slice(0, 80)).toBeNull()
    }
  })

  it('takes only answers and events that are ones', () => {
    expect(pluginSystemAnswer({ ok: true, value: 'text' })).toEqual({ ok: true, value: 'text' })
    expect(pluginSystemAnswer({ ok: false, error: 'No' })).toEqual({ ok: false, error: 'No' })
    for (const answer of [null, {}, { ok: true }, { ok: true, value: {} }, { ok: false }]) {
      expect(pluginSystemAnswer(answer)).toBeNull()
    }
    expect(pluginSystemEvent({ kind: 'shortcut', pluginId, accelerator: 'Mod+Shift+K' })).toEqual({
      kind: 'shortcut',
      pluginId,
      accelerator: 'Mod+Shift+K',
    })
    for (const event of [null, { kind: 'shortcut', pluginId }, { kind: 'other', pluginId }]) {
      expect(pluginSystemEvent(event)).toBeNull()
    }
  })

  it('says there is no desktop where Kettu runs without one', () => {
    expect(withoutDesktop({ kind: 'abilities' })).toEqual({
      ok: true,
      value: { notify: false, open: false, clipboard: false, shortcuts: false },
    })
    expect(withoutDesktop({ kind: 'clipboard-read' })).toMatchObject({ ok: false })
  })
})
