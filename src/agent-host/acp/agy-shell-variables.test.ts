import { describe, expect, it } from 'vitest'
import { evaluateAgyCommand, type AgyEvalContext } from './agy-auto-policy'

const ctx: AgyEvalContext = {
  cwd: '/Users/dev/project',
  autoMode: true,
  allowed: undefined,
  platform: 'darwin',
  shell: 'posix',
  homeDir: '/Users/dev',
  tempDirs: ['/tmp'],
  agentHome: '/Users/dev',
}

const allows = (commands: readonly string[], context = ctx): void => {
  for (const command of commands) {
    const verdict = evaluateAgyCommand(command, context)
    expect(verdict.safe, `${command} -> ${verdict.reason}`).toBe(true)
  }
}
const asks = (commands: readonly string[], context = ctx): void => {
  for (const command of commands) {
    expect(evaluateAgyCommand(command, context).safe, command).toBe(false)
  }
}
const destroys = (commands: readonly string[]): void => {
  for (const command of commands) {
    expect(evaluateAgyCommand(command, ctx).risk, command).toBe('destructive')
  }
}

describe('a shell variable set on its own', () => {
  it('is harmless, and so is reading an ordinary file through it', () => {
    allows([
      'f=notes.txt',
      'f=notes.txt; wc -l "$f"',
      'f=notes.txt && wc -l ${f}',
      'a=1 b=2',
      'OUT=dist\nls "$OUT"',
      'set -euo pipefail; name=src; ls $name',
      'dir=src; f=$dir/a.ts; cat "$f"',
      'f=$HOME/project/a.ts; cat "$f"',
      'msg="hello world"; echo "$msg"',
      'f=a.txt; echo $(wc -l $f)',
    ])
  })

  it('asks when a command gets it or it is exported', () => {
    asks([
      'f=notes.txt wc -l a.txt',
      'export f=notes.txt',
      'f=notes.txt; export f',
      'f=notes.txt; declare -x f',
      'set -a; f=notes.txt; wc -l "$f"',
      'set -o allexport; f=notes.txt',
      "bash -ac 'f=notes.txt; wc -l a.txt'",
      '"f=notes.txt"',
    ])
  })

  it('asks for a name the shell or programs act on', () => {
    asks(
      (
        'PATH IFS BASH_ENV ENV LD_PRELOAD LD_LIBRARY_PATH DYLD_INSERT_LIBRARIES NODE_OPTIONS ' +
        'PROMPT_COMMAND CDPATH SHELLOPTS BASHOPTS PS4 HOME SHELL TMPDIR ZDOTDIR GLOBIGNORE ' +
        'GIT_SSH_COMMAND GIT_DIR PYTHONPATH PYTHONSTARTUP PERL5LIB PERL5OPT RUBYOPT RUBYLIB ' +
        'JAVA_TOOL_OPTIONS GOFLAGS RUSTFLAGS MAKEFLAGS EDITOR VISUAL PAGER MANPAGER LESSOPEN ' +
        'BROWSER CC HTTPS_PROXY https_proxy npm_config_registry AWS_PROFILE GH_TOKEN ' +
        'DATABASE_URL KUBECONFIG path fpath'
      )
        .split(' ')
        .map((name) => `${name}=x; ls`),
    )
    asks(['Path=x; ls'], { ...ctx, platform: 'win32' })
  })

  it('judges the commands inside the value', () => {
    allows(['f=$(git rev-parse HEAD)', 'n=$(wc -l < a.txt); echo "$n"', 'n=`git status`'])
    destroys(['f=$(rm -rf src)', 'f=`rm -rf src`', 'f="$(rm -rf src)"'])
    asks(['f=<(cat a.txt)', 'f=$(cat ~/.ssh/id_rsa)', 'f=$(PATH=x ls)'])
  })
})

describe('a command that uses the variable', () => {
  it('is judged with the value filled in', () => {
    destroys([
      'c=rm; $c -rf src',
      'c="rm -rf"; $c src',
      'c=m; r$c -rf src',
      'a=r; b=${a}m; $b -rf src',
      'c="rm -rf src"; sh -c "$c"',
      'c=m; echo $(r$c -rf src)',
      'c=m; sh <<EOF\nr$c -rf src\nEOF',
      'flag=--force; git push $flag origin main',
      'args="push --force"; git $args origin main',
      'e=; git $e push --force origin main',
      'f=~/.zshrc; echo x > "$f"',
    ])
    asks([
      'f=~/.ssh/id_rsa; cat "$f"',
      'f=$HOME/.ssh/id_rsa; cat "$f"',
      'd=.ssh; cat ~/$d/id_rsa',
      'd=~/.ssh; f=$d/id_rsa; cat < $f',
      'f=~/.ssh/id_rsa; echo $(cat $f)',
      'HOST=~/.ssh/id_rsa; f=1; cat $HOST',
    ])
  })

  it('fills in known values of safe-named variables without asking for ordinary commands', () => {
    allows([
      'CI=1 pnpm test',
      'NODE_ENV=production node x.js',
      'CI=1; pnpm test',
      'NODE_ENV=production; node x.js',
      'export NODE_ENV=test && pnpm test',
      'HOST=localhost; echo "$HOST"',
      'CI=1; NODE_ENV=test; pnpm test',
    ])
    asks([
      'HOST=~/.ssh/id_rsa; cat $HOST',
      'NODE_ENV=~/.zshrc; tee $NODE_ENV < a.txt',
      'CI=~/.ssh/id_rsa; cp $CI out.txt',
      'KETTU_TARGET=~/.ssh/id_rsa; cat "$KETTU_TARGET"',
      'export HOST=~/.ssh/id_rsa && cat $HOST',
      'HOST=~/.ssh/id_rsa; export HOST; cat $HOST',
      "bash -ac 'HOST=~/.ssh/id_rsa; cat $HOST'",
    ])
    destroys([
      'NODE_ENV=~/.zshrc; tee $NODE_ENV < a.txt',
      'VITE_TARGET=~/.zshrc; echo x > "$VITE_TARGET"',
      'HOST=rm; $HOST -rf src',
    ])
  })

  it('asks when the value is not known or only a part of it is used', () => {
    asks([
      'f=$(cat list); cat "$f"',
      'c=$(cat list); $c',
      'c=$(cat list); echo "$c" | xargs cat',
      'f=a; f=~/.ssh/id_rsa; cat "$f"',
      'f=~/.ssh; f+=/id_rsa; cat "$f"',
      'b=$a; a=x; cat "$b"',
      'f=x~/.ssh/id_rsa; cat ${f#x}',
      'f=x; p=f; cat ${!p}',
      'f=xx; cat $f[2,3]',
      'f=a/b; cat $f:h',
      "x='a[$(id)]'; echo $((x))",
      "x='$(id)'; y=${x@P}",
      'f=(a b)',
      'f=(a)',
      'f=x; read f; cat $f',
      'f=x; printf -v f y; cat $f',
      "f='#'; echo $(cat $f a.txt)",
    ])
  })
})

describe('the environment in an inline script', () => {
  it('is not a file named .env', () => {
    allows([
      "node -e 'console.log(process.env.HOME)'",
      'node -p "process.env[\'HOME\']"',
      "node -e 'console.log(Object.keys(process.env))'",
      "node -e 'console.log(`home: ${process.env.HOME}`)'",
      "bun -e 'console.log(Bun.env.HOME, import.meta.env.MODE)'",
      "node <<'EOF'\nconsole.log(process.env.HOME)\nEOF",
    ])
  })

  it('leaves every file named .env as it was', () => {
    destroys([
      "node -e \"require('fs').readFileSync('.env')\"",
      "node -e \"require('fs').readFileSync('./.env.local')\"",
      "node -e \"require('fs').readFileSync(process.env.HOME + '/.env')\"",
      "node -e 'require(`fs`).readFileSync(`${process.env.HOME}/.env`)'",
      "node -e 'require(`fs`).readFileSync(`process.env`)'",
      "node -e \"require('fs').readFileSync('process.env')\"",
      "node -e \"require('fs').readFileSync('./process.env.local')\"",
      "node -e \"/'/; require('fs').readFileSync('a process.env')\"",
      "node -e 'process.env.PATH = 1'",
      "node -e 'delete process.env.PATH'",
      "node -e 'console.log(my.process.env, config.env)'",
      'node -e "require(\'fs\').rmSync(process.env.HOME)"',
      'python3 -c "open(\'process.env\').read()"',
    ])
    asks(['cat ~/other/.env'])
  })
})
