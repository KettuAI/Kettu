import { expect, it } from 'vitest'
import { findLocalUrl } from './terminal-text'

it.each([
  ['', 'http://localhost:5173/Function_(old)', ''],
  ['', 'http://localhost:5173/?ids=[1,2]', ''],
  ['', 'http://localhost:5173/users/{id}', ''],
  ['(', 'http://localhost:5173/docs/Function_(old)', ').'],
  ['[', 'http://[::1]:3000/?ids=[1,2]', ']'],
  ['', 'http://localhost:3000/1)_func()', ''],
  ['', 'http://localhost:3000/?a=]&ids=[1,2]', ''],
])('keeps the address of %s%s%s whole', (before, url, after) => {
  expect(findLocalUrl(`Local: ${before}${url}${after}`)).toBe(url)
})

it.each([
  ['本地预览已启动：http://localhost:5173/。', 'http://localhost:5173/'],
  ['本地预览已启动：http://localhost:5173。', 'http://localhost:5173'],
  ['地址 http://localhost:5173/，浏览器打开', 'http://localhost:5173/'],
  ['（http://localhost:5173/）已就绪', 'http://localhost:5173/'],
  ['http://localhost:5173/（说明）', 'http://localhost:5173/'],
  ['《http://localhost:5173/》', 'http://localhost:5173/'],
  ['「http://localhost:5173/」', 'http://localhost:5173/'],
  ['『http://localhost:5173/』', 'http://localhost:5173/'],
  ['【http://localhost:5173/】', 'http://localhost:5173/'],
  ['“http://localhost:5173/”', 'http://localhost:5173/'],
  ['‘http://localhost:5173/’', 'http://localhost:5173/'],
  ['http://localhost:5173/；下一步', 'http://localhost:5173/'],
  ['http://localhost:5173/！', 'http://localhost:5173/'],
  ['http://localhost:5173/？', 'http://localhost:5173/'],
  ['http://localhost:5173/…', 'http://localhost:5173/'],
  ['http://localhost:5173/、继续', 'http://localhost:5173/'],
  ['http://localhost:5173/——打开', 'http://localhost:5173/'],
  ['http://localhost:5173/中文页面', 'http://localhost:5173/中文页面'],
  ['http://localhost:5173/中文页面。', 'http://localhost:5173/中文页面'],
  ['http://localhost:5173/中文页面，打开', 'http://localhost:5173/中文页面'],
  ['｢http://localhost:5173/人々/ｶﾀｶﾅ/한국어｣', 'http://localhost:5173/人々/ｶﾀｶﾅ/한국어'],
  ['（http://localhost:5173/Function_(old).），完成', 'http://localhost:5173/Function_(old)'],
])('stops at CJK and fullwidth punctuation in %s', (text, expected) => {
  expect(findLocalUrl(text)).toBe(expected)
})
