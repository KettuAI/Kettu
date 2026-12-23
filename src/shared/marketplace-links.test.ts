import { describe, expect, it } from 'vitest'
import {
  marketplaceAddress,
  marketplaceShareUrl,
  marketplaceWebPage,
  parseMarketplaceLink,
} from './marketplace-links'

const GOOD = [
  '@alex/weekly-report',
  '@a/b',
  `@${'a'.repeat(32)}/${'b'.repeat(32)}`,
  's/8hQ2mK7xLpRt',
]

const BAD = [
  '',
  '@alex',
  '@alex/',
  'alex/weekly-report',
  '@Alex/weekly-report',
  '@-alex/report',
  '@alex/report-',
  '@alex/weekly_report',
  `@${'a'.repeat(33)}/report`,
  `@alex/${'b'.repeat(33)}`,
  '@alex/weekly-report/',
  '@alex/weekly-report/1.2.0',
  '@alex/weekly-report/install',
  '@alex/weekly-report?install=1',
  '@alex/weekly-report?version=1.0.0',
  '@alex/weekly-report?',
  '@alex/weekly-report#install',
  '@alex%2Fweekly-report',
  '@alex/weekly%2Freport',
  '@alex/..',
  '@alex/../me',
  '@alex//weekly-report',
  '@alex\\weekly-report',
  ' @alex/weekly-report',
  '@alex/weekly-report ',
  '@alex/weekly-report\n',
  '@\u0430lex/weekly-report',
  's/',
  's/short',
  `s/${'a'.repeat(33)}`,
  's/8hQ2mK7xLpRt/x',
  's/8hQ2mK7x-pRt',
  'S/8hQ2mK7xLpRt',
]

describe('the address of a shared listing', () => {
  it('has two forms and no other', () => {
    for (const address of GOOD) {
      expect(marketplaceAddress(address), address).toBe(address)
      expect(parseMarketplaceLink(`kettu://marketplace/${address}`), address).toBe(address)
      expect(marketplaceShareUrl(marketplaceWebPage(address)), address).toBe(
        `https://kettu.sh/marketplace/${address}`,
      )
    }
    for (const address of BAD) {
      expect(marketplaceAddress(address), JSON.stringify(address)).toBeNull()
      expect(parseMarketplaceLink(`kettu://marketplace/${address}`), address).toBeNull()
      expect(marketplaceShareUrl(`https://kettu.sh/marketplace/${address}`), address).toBeNull()
    }
    for (const value of [null, undefined, 7, {}, ['@alex/weekly-report']]) {
      expect(marketplaceAddress(value)).toBeNull()
    }
  })

  it('is read only from an app link of the marketplace', () => {
    for (const link of [
      'kettu://market/@alex/weekly-report',
      'kettu://marketplace.evil.com/@alex/weekly-report',
      'kettu://user@marketplace/@alex/weekly-report',
      'kettu://marketplace:80/@alex/weekly-report',
      'kettu:marketplace/@alex/weekly-report',
      'kettu:///marketplace/@alex/weekly-report',
      'https://kettu.sh/marketplace/@alex/weekly-report',
      ' kettu://marketplace/@alex/weekly-report',
    ]) {
      expect(parseMarketplaceLink(link), link).toBeNull()
    }
  })

  it('is shown and copied only for a page of kettu.sh', () => {
    for (const url of [
      null,
      undefined,
      '',
      'http://kettu.sh/marketplace/@alex/weekly-report',
      'https://www.kettu.sh/marketplace/@alex/weekly-report',
      'https://kettu.sh.evil.com/marketplace/@alex/weekly-report',
      'https://kettu.sh@evil.com/marketplace/@alex/weekly-report',
      'https://kettu.sh/other/@alex/weekly-report',
      'javascript:alert(1)',
    ]) {
      expect(marketplaceShareUrl(url), String(url)).toBeNull()
    }
  })
})
