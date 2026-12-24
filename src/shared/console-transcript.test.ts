import { describe, expect, it } from 'vitest'
import { transcriptCommands } from './console-transcript'
import { shellEnd } from './shell-open'

const lines = (...all: string[]) => all.join('\n')
const run = (...all: string[]) => {
  const found = transcriptCommands(lines(...all))
  return found?.complete ? found.text : null
}

describe('transcriptCommands', () => {
  it('takes a command with the lines that carry it on, their indent kept', () => {
    expect(run('$ git log \\', '  --oneline -5')).toBe('git log \\\n  --oneline -5')
    expect(run('$ git log \\', '>   --oneline \\', '> -5', 'abc123 first')).toBe(
      'git log \\\n  --oneline \\\n-5',
    )
    expect(run('$ for f in a b; do', '>   echo "$f"', '> done', 'a', 'b')).toBe(
      'for f in a b; do\n  echo "$f"\ndone',
    )
    expect(run('$ cat <<EOF | sort', '> b', '> $ a', '> EOF', 'b')).toBe(
      'cat <<EOF | sort\nb\n$ a\nEOF',
    )
    expect(run('$ echo "one', '> two"', 'one', 'two')).toBe('echo "one\ntwo"')
  })

  it('takes several commands from between their output', () => {
    expect(
      run('Last login: today', '$ cd app', '$ pnpm test', '', '> app@1.0.0 test', '$ git status'),
    ).toBe('cd app\npnpm test\ngit status')
  })

  it('reads Windows line ends', () => {
    expect(run('$ git log \\\r', '>   --oneline\r', 'abc123\r', '$ ls\r', '')).toBe(
      'git log \\\n  --oneline\nls',
    )
  })

  it('finds nothing without a prompt it knows', () => {
    for (const block of ['pnpm install\npnpm test', '# apt update', '$', '% ls', '> ls', '']) {
      expect(transcriptCommands(block)).toBeNull()
    }
  })

  it('gives up when a line may be a command or output', () => {
    for (const block of [
      // Output that starts like a line that goes on.
      ['$ pnpm test', '> app@1.0.0 test'],
      // A comment, or root's prompt.
      ['$ sudo -i', '# rm -rf build'],
      ['$ cd app', '~/app $ ls'],
      ['$ ssh box', 'me@box:~$ ls'],
      ['$ python -m venv v', '(v) $ ls'],
      ['  $ ls', '$ pwd'],
      // Goes on, but the next line does not say that it is part of it.
      ['$ for f in a b; do', '  echo "$f"', 'done'],
      ['$ cat <<EOF', 'text', 'EOF'],
      ['$ echo "one', 'two"'],
      ['$ make &&', 'done'],
      ['$ git log \\', '', 'abc123'],
      ['$ git log \\ ', '  --oneline'],
      ['$ docker run', '  --rm box'],
      ['$ git log \\', '$ ls'],
      ['$ echo "$(cat "a")"', 'text'],
      ['$ yarn test', 'yarn run v1.22.22', '$ vitest run'],
    ]) {
      expect(transcriptCommands(lines(...block)), block.join(' / ')).toBeNull()
    }
  })

  it('reads a very long line of output at once', () => {
    const n = 100_000
    for (const line of [
      '/'.repeat(n),
      '/folder'.repeat(n),
      '~'.repeat(n),
      'a@b'.repeat(n),
      'a@b '.repeat(n),
      '(x)'.repeat(n),
      '[x] '.repeat(n),
      `/${'('.repeat(n)}`,
      `/${'(['.repeat(n)})${' '.repeat(n)}`,
      ' '.repeat(n) + '.',
    ]) {
      const started = performance.now()
      expect(run('$ ls', line, 'done')).toBe('ls')
      expect(performance.now() - started, line.slice(0, 12)).toBeLessThan(1_000)
      // One that ends in a prompt's sign is told apart all the same.
      if (line[0] !== ' ') expect(transcriptCommands(lines('$ ls', `/${line}$ pwd`))).toBeNull()
    }
  })

  it('does not let a command run that is cut off', () => {
    for (const block of [
      ['$ git log \\'],
      ['$ git log \\', ''],
      ['$ ls', 'a', '$ rm -r build &&'],
      ['$ while true; do', '> date'],
      ['$ cat <<EOF', '> text'],
      ["$ echo 'one", '>'],
    ]) {
      expect(transcriptCommands(lines(...block)), block.join(' / ')).toMatchObject({
        complete: false,
        text: expect.stringMatching(/\S/),
      })
    }
  })
})

describe('shellEnd', () => {
  it('knows what ends a command', () => {
    for (const command of [
      'echo "$(date)" ${HOME} `pwd`',
      `git commit -m 'if (a' # and "`,
      `echo $'it\\'s' \\\\`,
      'if [ -f a ]; then cat a; else echo no; fi',
      'case $1 in a|b) echo 1;; *) echo 2;; esac',
      'build() { make; } && build',
      '(cd a && ls) 2>&1 | tail > done',
      'echo done for if { }',
      'curl https://a.test/x#y?a=1',
      'cat <<-"END"\n\ttext (\n\tEND',
      'cat <<<word',
      'sleep 5 &',
    ]) {
      expect(shellEnd(command), command).toBe('complete')
    }
  })

  it('knows what goes on', () => {
    expect(shellEnd('ls \\')).toBe('line')
    for (const command of [
      'ls |',
      'ls |&',
      'ls && # then',
      'a ||',
      'echo "a \\',
      'echo $(ls',
      'if true; then ls',
      'f()',
      'f() {',
      'cat <<A <<B\nA\n',
    ]) {
      expect(shellEnd(command), command).toBe('open')
    }
    for (const command of [
      'echo )',
      'fi',
      '$(ls)# a',
      'whi\\\nle true',
      'echo ${a:-"b"}',
      'echo "$(cat "a")"',
    ]) {
      expect(shellEnd(command), command).toBe('unsure')
    }
  })
})
