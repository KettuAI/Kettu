import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  extractMutationInputPaths,
  extractPatchInputPaths,
  extractPatchTextPaths,
} from './patch-paths'

const CWD = path.resolve('/work/app')

describe('extractPatchTextPaths', () => {
  it('extracts add, update, delete, and move targets from apply_patch payloads without duplicates', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: docs/guide.md',
      '*** Move to: docs/new-guide.md',
      '@@',
      '-old',
      '+new',
      '*** Add File: docs/extra.md',
      '+hello',
      '*** Delete File: src/legacy.ts',
      '*** Update File: docs/guide.md',
      '@@',
      ' keep',
      '*** End Patch',
    ].join('\n')

    expect(extractPatchTextPaths(patch, CWD)).toEqual([
      path.resolve(CWD, 'docs/guide.md'),
      path.resolve(CWD, 'docs/new-guide.md'),
      path.resolve(CWD, 'docs/extra.md'),
      path.resolve(CWD, 'src/legacy.ts'),
    ])
  })

  it('ignores unified-diff-looking lines inside apply_patch hunk bodies', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: docs/guide.md',
      '@@',
      ' # Diff example',
      '--- a/src/example.ts',
      '+++ b/src/example.ts',
      '+--- note',
      '++++ heading',
      '*** End of File',
      '*** End Patch',
    ].join('\n')

    expect(extractPatchTextPaths(patch, CWD)).toEqual([path.resolve(CWD, 'docs/guide.md')])
  })

  it('fails closed on malformed apply_patch headers or unknown *** directives', () => {
    expect(
      extractPatchTextPaths(
        [
          '*** Begin Patch',
          '*** Update File: docs/guide.md',
          '@@',
          '-a',
          '+b',
          '*** Delete File:   ',
          '*** End Patch',
        ].join('\n'),
        CWD,
      ),
    ).toEqual([])

    expect(
      extractPatchTextPaths(
        [
          '*** Begin Patch',
          '*** Update File: docs/guide.md',
          '*** Rename File: src/secret.ts',
          '*** End Patch',
        ].join('\n'),
        CWD,
      ),
    ).toEqual([])
  })

  it('extracts targets from unified and git diffs including additions, deletions, renames, timestamps, and C-quoted paths', () => {
    const diff = [
      'diff --git a/docs/guide.md b/docs/guide.md',
      'index 1111111..2222222 100644',
      '--- a/docs/guide.md\t2026-12-21 00:00:00 +0000',
      '+++ b/docs/guide.md\t2026-12-21 00:01:00 +0000',
      '@@ -1,2 +1,2 @@',
      ' # Guide',
      '--- note',
      '+++ updated',
      'diff --git a/docs/old name.md b/docs/new name.md',
      'similarity index 100%',
      'rename from docs/old name.md',
      'rename to docs/new name.md',
      '--- /dev/null',
      '+++ b/docs/created.md',
      '@@ -0,0 +1 @@',
      '+created',
      '--- a/src/removed.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-removed',
      'diff --git "a/docs/caf\\303\\251.md" "b/docs/caf\\303\\251.md"',
      'Binary files "a/docs/caf\\303\\251.md" and "b/docs/caf\\303\\251.md" differ',
    ].join('\n')

    expect(extractPatchTextPaths(diff, CWD)).toEqual([
      path.resolve(CWD, 'docs/guide.md'),
      path.resolve(CWD, 'docs/old name.md'),
      path.resolve(CWD, 'docs/new name.md'),
      path.resolve(CWD, 'docs/created.md'),
      path.resolve(CWD, 'src/removed.ts'),
      path.resolve(CWD, 'docs/café.md'),
    ])
  })

  it('preserves real a/ or b/ directory names when unified diff headers share the same prefix', () => {
    const diff = ['--- a/real.ts', '+++ a/real.ts', '@@ -1 +1 @@', '-old', '+new'].join('\n')
    expect(extractPatchTextPaths(diff, CWD)).toEqual([path.resolve(CWD, 'a/real.ts')])
  })

  it('detects smuggled file headers even when a preceding hunk declares an inflated line count', () => {
    const smuggled = [
      '--- a/docs/guide.md',
      '+++ b/docs/guide.md',
      '@@ -1,999 +1,999 @@',
      '-old',
      '+new',
      '--- a/src/secret.ts',
      '+++ b/src/secret.ts',
      '@@ -1,1 +1,1 @@',
      '-x',
      '+y',
    ].join('\n')

    expect(extractPatchTextPaths(smuggled, CWD)).toEqual([
      path.resolve(CWD, 'docs/guide.md'),
      path.resolve(CWD, 'src/secret.ts'),
    ])
  })

  it('returns empty for unparseable or headerless text so callers fail closed', () => {
    expect(extractPatchTextPaths('', CWD)).toEqual([])
    expect(extractPatchTextPaths('opaque binary patch format', CWD)).toEqual([])
    expect(extractPatchTextPaths('@@ -1 +1 @@\n-a\n+b\n', CWD)).toEqual([])
  })

  it('extracts copy-from and copy-to paths from git and bare copy headers', () => {
    const ambiguousCopy = [
      'diff --git a/x b/source.txt b/docs/dest.txt',
      'similarity index 100%',
      'copy from x b/source.txt',
      'copy to docs/dest.txt',
    ].join('\n')
    expect(extractPatchTextPaths(ambiguousCopy, CWD)).toEqual([
      path.resolve(CWD, 'x b/source.txt'),
      path.resolve(CWD, 'docs/dest.txt'),
    ])

    const bareCopy = [
      'similarity index 100%',
      'copy from src/origin.txt',
      'copy to docs/copy.txt',
    ].join('\n')
    expect(extractPatchTextPaths(bareCopy, CWD)).toEqual([
      path.resolve(CWD, 'src/origin.txt'),
      path.resolve(CWD, 'docs/copy.txt'),
    ])

    const quotedCopy = [
      'diff --git "a/x b/caf\\303\\251.txt" b/docs/copy.txt',
      'similarity index 100%',
      'copy from "x b/caf\\303\\251.txt"',
      'copy to docs/copy.txt',
    ].join('\n')
    expect(extractPatchTextPaths(quotedCopy, CWD)).toEqual([
      path.resolve(CWD, 'x b/café.txt'),
      path.resolve(CWD, 'docs/copy.txt'),
    ])
  })

  it('fails closed when an ambiguous diff header lacks a complete pair of paths', () => {
    expect(
      extractPatchTextPaths(
        ['diff --git a/x b/source.txt b/docs/dest.txt', 'copy to docs/dest.txt'].join('\n'),
        CWD,
      ),
    ).toEqual([])

    expect(
      extractPatchTextPaths(
        ['diff --git a/x b/source.txt b/docs/dest.txt', 'copy from x b/source.txt'].join('\n'),
        CWD,
      ),
    ).toEqual([])

    expect(
      extractPatchTextPaths(
        ['diff --git a/x b/source.txt b/docs/dest.txt', 'rename to docs/dest.txt'].join('\n'),
        CWD,
      ),
    ).toEqual([])

    expect(
      extractPatchTextPaths(
        [
          'diff --git a/x b/source.txt b/docs/dest.txt',
          'rename from x b/source.txt',
          'copy to docs/dest.txt',
        ].join('\n'),
        CWD,
      ),
    ).toEqual([])

    expect(
      extractPatchTextPaths(
        [
          'diff --git a/x b/source.txt b/docs/dest.txt',
          '--- /dev/null',
          '+++ b/docs/dest.txt',
        ].join('\n'),
        CWD,
      ),
    ).toEqual([])

    expect(
      extractPatchTextPaths('Binary files a/x and b/one.bin and b/two.bin differ', CWD),
    ).toEqual([])

    expect(
      extractPatchTextPaths('Binary files a/one and two.bin and b/one and two.bin differ', CWD),
    ).toEqual([path.resolve(CWD, 'one and two.bin')])
  })
})

describe('extractPatchInputPaths & extractMutationInputPaths', () => {
  it('unions structured paths with patchText/patch/input/diff fields and supports headerless hunks with path', () => {
    expect(
      extractPatchInputPaths(
        {
          path: 'docs/guide.md',
          patchText: [
            '*** Begin Patch',
            '*** Update File: src/app.ts',
            '@@',
            '-a',
            '+b',
            '*** End Patch',
          ].join('\n'),
        },
        CWD,
      ),
    ).toEqual([path.resolve(CWD, 'docs/guide.md'), path.resolve(CWD, 'src/app.ts')])

    expect(
      extractPatchInputPaths(
        {
          filePath: 'docs/guide.md',
          diff: '@@ -1,1 +1,1 @@\n-old\n+new\n',
        },
        CWD,
      ),
    ).toEqual([path.resolve(CWD, 'docs/guide.md')])

    expect(
      extractPatchInputPaths(
        {
          files: [
            { path: 'docs/a.md', patch: '@@ -1 +1 @@\n-x\n+y\n' },
            { oldPath: 'docs/b.md', newPath: 'src/c.ts' },
          ],
        },
        CWD,
      ),
    ).toEqual([
      path.resolve(CWD, 'docs/a.md'),
      path.resolve(CWD, 'docs/b.md'),
      path.resolve(CWD, 'src/c.ts'),
    ])
  })

  it('fails closed when any patch text field is unparseable or any structured list entry lacks a path', () => {
    expect(
      extractPatchInputPaths(
        {
          path: 'docs/guide.md',
          patchText: 'unparseable opaque payload',
        },
        CWD,
      ),
    ).toEqual([])

    expect(
      extractPatchInputPaths(
        {
          files: [{ path: 'docs/guide.md' }, { unknownKey: 'src/app.ts' }],
        },
        CWD,
      ),
    ).toEqual([])
  })

  it('treats content as file body on generic edit inputs and recognizes from/to only on move inputs', () => {
    expect(
      extractMutationInputPaths('edit', { path: 'docs/guide.md', content: 'plain text body' }, CWD),
    ).toEqual([path.resolve(CWD, 'docs/guide.md')])

    expect(
      extractMutationInputPaths('move', { from: 'docs/guide.md', to: 'src/moved.ts' }, CWD),
    ).toEqual([path.resolve(CWD, 'docs/guide.md'), path.resolve(CWD, 'src/moved.ts')])
  })
})
