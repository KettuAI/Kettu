import { describe, expect, it } from 'vitest'
import { authorLink, authorLinks, linkText, sameLink } from './listing-links'

describe('authorLink', () => {
  it('takes an https address as the URL parser writes it', () => {
    expect(authorLink('https://example.com')).toBe('https://example.com/')
    expect(authorLink(' HTTPS://Example.com/docs?a=1#b ')).toBe('https://example.com/docs?a=1#b')
    expect(authorLink('https://example.com:8443/x')).toBe('https://example.com:8443/x')
    expect(authorLink('https://example.com/文档')).toBe('https://example.com/%E6%96%87%E6%A1%A3')
  })

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['an object', { url: 'https://example.com' }],
    ['an empty text', ''],
    ['http', 'http://example.com'],
    ['a script', 'javascript:alert(1)'],
    ['a git address', 'git+https://github.com/ada/kit.git'],
    ['a bare host', 'github.com/ada/kit'],
    ['no slashes', 'https:example.com'],
    ['no host', 'https:///example.com'],
    ['a user name', 'https://github.com@evil.example/'],
    ['a user name and password', 'https://ada:secret@example.com/'],
    ['an empty user name', 'https://@example.com/'],
    ['a Cyrillic look-alike', 'https://g\u0456thub.com/ada/kit'],
    ['a look-alike in Punycode', 'https://xn--gthub-n2a.com/ada/kit'],
    ['Punycode below the first label', 'https://www.XN--gthub-n2a.com/'],
    ['full-width letters', 'https://\uff47ithub.com/ada/kit'],
    ['an ideographic full stop', 'https://github\u3002com/ada/kit'],
    ['an escaped host', 'https://%67ithub.com/ada/kit'],
    ['a backslash', 'https://evil.example\\@github.com/'],
    ['a line break', 'https://exam\nple.com'],
    ['a tab', 'https://example.com/\tdocs'],
    ['a control character', 'https://example.com/\u0000'],
    ['a direction override', 'https://example.com/\u202egnp.exe'],
    ['a zero-width space', 'https://example.com/\u200bdocs'],
    ['a space', 'https://example.com/a b'],
    ['an address too long', `https://example.com/${'a'.repeat(500)}`],
    ['an address too long once escaped', `https://example.com/${'文'.repeat(100)}`],
  ])('refuses %s', (_, value) => {
    expect(authorLink(value)).toBeNull()
  })
})

describe('authorLinks', () => {
  const feedback = (repository: string) => authorLinks({ repository }).feedback

  it('gives nothing for what was left out', () => {
    expect(authorLinks({})).toEqual({ homepage: null, repository: null, feedback: null })
    expect(authorLinks({ homepage: 'https://github.com/ada/kit' }).feedback).toBeNull()
  })

  it('builds the new-issue page of a repository on GitHub', () => {
    const page = 'https://github.com/ada/kit.js/issues/new'
    expect(feedback('https://github.com/ada/kit.js')).toBe(page)
    expect(feedback('https://github.com/ada/kit.js/')).toBe(page)
    expect(feedback('https://github.com/ada/kit.js.git')).toBe(page)
    expect(feedback('https://GitHub.com/ada/kit.js')).toBe(page)
  })

  it.each([
    'https://gitlab.com/ada/kit',
    'https://github.com.evil.example/ada/kit',
    'https://www.github.com/ada/kit',
    'https://gist.github.com/ada/kit',
    'https://github.com:8443/ada/kit',
    'https://github.com/ada',
    'https://github.com/ada/',
    'https://github.com//kit',
    'https://github.com/ada/..',
    'https://github.com/-ada/kit',
    'https://github.com/ada/%2e%2e',
    'https://github.com/ada/k%69t',
    'https://github.com/ada/.git',
    'https://github.com/ada/kit/tree/main/plugin',
    'https://github.com/ada/kit?tab=readme',
    'https://github.com/ada/kit#readme',
  ])('gives no new-issue page for %s', (repository) => {
    expect(feedback(repository)).toBeNull()
  })

  it('drops a homepage that is the repository', () => {
    const repository = 'https://github.com/ada/kit'
    expect(authorLinks({ homepage: 'https://github.com/Ada/kit.git', repository })).toMatchObject({
      homepage: null,
      repository,
    })
    expect(authorLinks({ homepage: 'https://ada.example', repository }).homepage).toBe(
      'https://ada.example/',
    )
  })
})

describe('sameLink and linkText', () => {
  it('compares pages and shows the whole address but its scheme', () => {
    expect(sameLink('https://a.example/x/', 'https://a.example/x')).toBe(true)
    expect(sameLink('https://a.example/x', 'https://a.example/X')).toBe(false)
    expect(linkText('https://www.a.example/x/?y=1')).toBe('www.a.example/x/?y=1')
    expect(linkText('https://a.example/')).toBe('a.example')
  })
})
