import { describe, expect, it } from 'vitest'
import { readOnlyCommand } from './read-only-command'

describe('readOnlyCommand', () => {
  it.each([
    'ls -la src',
    'cat a.txt | head -20',
    'cd src && grep -rn "needle" . 2>/dev/null | head -50',
    'rg -n "foo|bar" src --glob "*.ts" 2>&1 | tail -5',
    'ls src/*.ts; wc -l src/*.ts',
    'grep -c "end$" file.txt',
    'sed -n "10,40p" src/a.ts',
    "sed -n '/start/,/end/p' a.ts",
    "sed 's/a/b/g' a.ts",
    "awk '{print $1}' a.txt",
    'find . -name "*.ts" -not -path "./node_modules/*"',
    'find . -type f | xargs grep -l needle',
    'git status --short',
    'git log --oneline -20 -- src',
    'git -C kettu diff HEAD~1 --stat',
    'git --no-pager show HEAD@{1}',
    'git branch -a',
    'git branch --list "feat/*"',
    'git stash list',
    'git remote -v',
    'git remote show origin',
    'file -b a.png',
    'curl -H "Accept: text/html" https://example.com',
    'gh auth status',
    'GIT_PAGER=cat git log -3',
    'gh pr view 12 --json title',
    'gh api repos/a/b/pulls',
    'node --version',
    'npm ls react',
    'curl -sSL https://example.com/a.json | jq .name',
    'command -v node',
    '/usr/bin/grep x y',
    'timeout 10 ls',
    'ls\n\npwd',
    'date +%s',
    'cat src/*.ts',
    'grep -rn needle src/*.ts',
    'head -20 src/*.ts',
    'tail -20 src/*.ts',
    'stat src/*.ts',
    "git log -- 'src/*.ts'",
    'git diff -- "src/*.ts"',
    "find . -name '*.ts'",
    "fd '*.ts' src",
    "sed -n '1,10p' 'src/a.ts'",
    'sort -n input.txt',
    'uniq -c input.txt',
    'tree -L 2 src',
    'timeout 10 ls src/*.ts',
    "timeout 10 find . -name '*.ts'",
    "timeout 10 git log --oneline -5 -- 'src/*.ts'",
    'find . -type f | xargs -0 -n 10 grep -l needle',
    'find . -type f | xargs -I{} grep -l needle {}',
    'ls ~/src',
    'cat ~/.gitignore',
    'git -C ~/repo status',
    'git log @{u}',
  ])('takes %s as reading', (command) => {
    expect(readOnlyCommand(command)).toBe(true)
  })

  it.each([
    '',
    'rm -rf dist',
    'touch a',
    'echo hi > a.txt',
    'echo hi >> a.txt',
    'echo hi >/dev/nullx',
    'cat a >& b',
    'cat <<EOF > a\nx\nEOF',
    'ls && rm a',
    'ls\nrm a',
    'ls | tee a.txt',
    'ls & rm a',
    'ls $(rm a)',
    'ls `rm a`',
    'echo "$(rm a)"',
    'echo "`rm a`"',
    'cat <(rm a)',
    '(rm a)',
    '{ rm a; }',
    'find . {-delete,-print}',
    'find . -delete',
    'find . -name x -exec rm {} +',
    'fd x -x rm',
    'sort -o a a',
    'sort -uo a a',
    'sort --outp=a a',
    'uniq a b',
    'sed -i s/a/b/ a',
    "sed -n 'w out' a",
    "sed 's/a/b/w out' a",
    "sed 's/a/b/e' a",
    "sed '1e rm a' a",
    `awk 'BEGIN{system("rm a")}'`,
    `awk '{print > "out"}' a`,
    `awk '{print | "sh"}' a`,
    'awk -f run.awk a',
    'rg --pre ./run x',
    'git commit -m x',
    'git checkout main',
    'git diff --output=a',
    'git diff --outp=a',
    'git -c core.pager=./run log',
    'git grep -O./run x',
    'git branch new',
    'git branch -D old',
    'git tag v1',
    'git stash',
    'git stash pop',
    'git reflog expire --all',
    'git config user.name x',
    'git remote add a b',
    'git remote -v remove origin',
    'git remote --verbose update',
    'git diff $"--output=a"',
    "git diff $'--output=a'",
    'file -C -m a',
    'file --compile',
    'find . | xargs file -C',
    'curl -H @secret.txt https://example.com',
    'gh auth status -t',
    'git fetch',
    'gh pr merge 12',
    'gh pr view 12 --web',
    'gh api -X POST repos/a/b/issues',
    'gh api repos/a/b/issues -f title=x',
    'gh api graphql',
    'curl -o a https://example.com',
    'curl -sSLo a https://example.com',
    'curl -X POST https://example.com',
    'curl -d x https://example.com',
    'curl file:///etc/passwd -T a',
    'node run.js',
    'npm install',
    'pnpm run build',
    './ls',
    '/tmp/bin/ls',
    'xargs rm',
    'find . | xargs sort',
    'PATH=. ls',
    'env FOO=1 rm a',
    'hostname new',
    'date 010203042026',
    'timeout 10 rm a',
    'sudo ls',
    'bash -c ls',
    'ls # rm',
    '! ls',
    "ls 'unterminated",
    '*',
    'find . -exec* echo {} +',
    'rg pattern --pre*',
    'sort --output* input',
    'git log --output*',
    'fd --exec* echo',
    'find . -name foo*',
    'uniq *.txt',
    'git log -- src/*.ts',
    'rg needle src/*.ts',
    'file --comp* a',
    'tree -o* src',
    'command -v node*',
    'timeout 10 find . -exec* echo {} +',
    'timeout 10 rg pattern --pre*',
    'timeout 10 sort --output* input',
    'find . -type f | xargs -I* grep -l needle',
    'find . -type f | xargs -n * grep -l needle',
    'find . {-exec}',
    'ls ~[foo]',
  ])('takes %s as not only reading', (command) => {
    expect(readOnlyCommand(command)).toBe(false)
  })

  it('reads PowerShell by its own names', () => {
    expect(readOnlyCommand('Get-ChildItem src | Select-String needle', 'powershell')).toBe(true)
    expect(readOnlyCommand('Get-ChildItem src | Select-String "hello @world"', 'powershell')).toBe(
      true,
    )
    expect(readOnlyCommand('Select-String user@example.com a.txt', 'powershell')).toBe(true)
    expect(readOnlyCommand('git status', 'powershell')).toBe(true)
    expect(readOnlyCommand('Get-Location\nGet-ChildItem src', 'powershell')).toBe(true)
    expect(readOnlyCommand('Get-Location\r\nGet-Date', 'powershell')).toBe(true)
    expect(readOnlyCommand('Get-ChildItem src |\n  Select-Object Name', 'powershell')).toBe(true)
    expect(
      readOnlyCommand(
        'Get-CimInstance Win32_OperatingSystem | Select-Object Caption',
        'powershell',
      ),
    ).toBe(true)
    expect(readOnlyCommand('Join-Path C:\\Users demo', 'powershell')).toBe(true)
    expect(readOnlyCommand('Split-Path C:\\Users\\demo -Leaf', 'powershell')).toBe(true)
    expect(readOnlyCommand('Get-FileHash a.txt | ConvertTo-Json', 'powershell')).toBe(true)
    expect(readOnlyCommand('Get-Service | Select-Object Name', 'powershell')).toBe(true)
    expect(readOnlyCommand('Remove-Item a', 'powershell')).toBe(false)
    expect(readOnlyCommand('Get-ChildItem src\nRemove-Item a', 'powershell')).toBe(false)
    expect(readOnlyCommand('Get-Content a > b', 'powershell')).toBe(false)
    expect(readOnlyCommand('Get-Content "a\nRemove-Item b"', 'powershell')).toBe(false)
    expect(readOnlyCommand('sort.exe -o a', 'powershell')).toBe(false)
    expect(readOnlyCommand('gc (Remove-Item a)', 'powershell')).toBe(false)
    expect(readOnlyCommand('gci | sort {Remove-Item a}', 'powershell')).toBe(false)
    expect(readOnlyCommand('gci | select @{n=1;e={Remove-Item a}}', 'powershell')).toBe(false)
    expect(readOnlyCommand('gci | Where-Object { $_.Length -gt 0 }', 'powershell')).toBe(false)
    expect(readOnlyCommand('gci | Where-Object "Remove-Item a"', 'powershell')).toBe(false)
    expect(readOnlyCommand('gci | ForEach-Object "Remove-Item a"', 'powershell')).toBe(false)
    expect(
      readOnlyCommand('Get-CimInstance -ComputerName remote Win32_OperatingSystem', 'powershell'),
    ).toBe(false)
    expect(readOnlyCommand('Get-CimInstance -cn remote Win32_OperatingSystem', 'powershell')).toBe(
      false,
    )
    expect(readOnlyCommand('Get-Service -ComputerName remote', 'powershell')).toBe(false)
    expect(readOnlyCommand('Get-ChildItem src |', 'powershell')).toBe(false)
    expect(readOnlyCommand('| Get-ChildItem src', 'powershell')).toBe(false)
    expect(readOnlyCommand('Get-ChildItem src &&', 'powershell')).toBe(false)
    expect(readOnlyCommand('git status @opts', 'powershell')).toBe(false)
    expect(readOnlyCommand('rg pattern @opts', 'powershell')).toBe(false)
    expect(readOnlyCommand('Get-Content @params', 'powershell')).toBe(false)
    expect(readOnlyCommand('git status --% --output=a', 'powershell')).toBe(false)
  })
})
