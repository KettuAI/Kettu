import { describe, expect, it } from 'vitest'
import { detectHighRiskSshCommand } from './command-risk'

const risks = (command: string, cwd?: string): string[] =>
  detectHighRiskSshCommand(command, cwd).map((match) => match.id)

/** Every way to put one of each part together. */
const all = (...parts: readonly (readonly string[])[]): string[] =>
  parts.reduce<string[]>((made, part) => made.flatMap((a) => part.map((b) => a + b)), [''])
const asks = (id: string, commands: readonly string[], cwd?: string): void => {
  for (const command of commands) expect(risks(command, cwd), command).toContain(id)
}
const runs = (commands: readonly string[], cwd?: string): void => {
  for (const command of commands) expect(risks(command, cwd), command).toEqual([])
}

const TOOL = ['rm', '/bin/rm']
const FORCE = [' -rf ', ' -r -f ', ' --recursive --force ']
const SYSTEM = ['/', '/etc', '/usr/local', '/boot']
const PERSONAL = ['~', '$HOME', '/home/a']
const OWN = ['./build', 'node_modules', 'dist/*', '/tmp/a']
/** What may stand before and after a command. */
const AROUND: readonly (readonly [string, string])[] = [
  ['', ''],
  ['sudo ', ''],
  ['A=1 ', ' 2>/dev/null'],
  ['ls && ', ' && ls'],
  ['ls\n', '\nls'],
  ['if true; then ', '; fi'],
  ['bash -c "', '"'],
  ['echo $(', ')'],
  ['(ls; ', ')'],
  ['{ ls; ', '; } | sort'],
  ['case a in b) ', ' ;; *) ls ;; esac'],
  ['diff <(', ') <(ls)'],
  ['work() { ', '; }; work'],
  ["sh <<'END'\n", '\nEND'],
  ['sudo -u app env A=1 ', ''],
]
const placed = (commands: readonly string[]): string[] =>
  AROUND.flatMap(([before, after]) => all([before], commands, [after]))

describe('the risks of an SSH command', () => {
  it('asks before a command that deletes a system folder or a personal one', () => {
    asks('destructive_rm', placed(all(TOOL, FORCE, [...SYSTEM, ...PERSONAL])))
    asks('destructive_rm', all(['rm'], FORCE, ['./build '], SYSTEM))
    asks('destructive_rm', all(['docker exec app ', 'eval '], TOOL, FORCE, SYSTEM))
    const quoted = ['"', "'"].flatMap((q) => all([q], SYSTEM, [q]))
    asks('destructive_rm', all(TOOL, FORCE, quoted))
  })

  it('runs an ordinary deletion as before', () => {
    runs(placed(all(TOOL, FORCE, OWN)))
    runs(all(['rm ', 'rm -v '], ['a.txt', '"$FILE"', '/etc/hosts']))
    runs(all(['', 'sudo '], ['docker rm -f '], ['app', '$(docker ps -aq)']))
    runs(['git rm -r --cached .', 'docker run --rm -v /etc:/etc app'])
  })

  it('takes the folder the command runs in into account', () => {
    const here = ['*', '.', './*']
    for (const folder of SYSTEM) {
      asks('destructive_rm', all([`cd ${folder} && rm`], FORCE, here))
      asks('destructive_rm', all(['rm'], FORCE, here), folder)
    }
    asks('destructive_rm', all(['rm'], FORCE, ['.', '../../etc']), '/srv/app')
    runs(all(['rm'], FORCE, OWN), '/srv/app')
    runs(all(['cd /srv/app'], [' && ', ' || exit 1; '], ['rm'], FORCE, OWN))
    runs(all(['cd '], ['build', '/tmp/work'], [' && rm'], FORCE, ['*']))
  })

  it('asks about a deletion whose folder the text does not tell', () => {
    const unknown = ['$DIR', '"$DIR"/*', '$(cat list)']
    asks('destructive_rm', all(['rm'], FORCE, unknown))
    asks('destructive_rm', all(['cat list | xargs rm'], FORCE))
    const last = ['dist', 'node_modules', 'lib', '*']
    asks('destructive_rm', all(['rm -rf '], ['$DIR/', '"${DIR}"/', '$(pwd)/'], last))
    asks('destructive_rm', all(['for d in $(ls); do rm -rf $d/'], last, ['; done']))
    runs(all(['rm'], FORCE, ['"/tmp/$NAME"']))
  })

  it('judges a folder in a variable by the values the command gives it', () => {
    const list = ['packages/a packages/b', 'packages/*', './a']
    const each = (values: readonly string[], target: readonly string[]): string[] =>
      all(['for d in '], values, ['; do rm -rf '], target, ['; done'])
    runs(each(list, ['"$d"', '$d/lib', '"${d}/dist"']), '/srv/app')
    runs(all(['D='], ['lib', 'packages/a', '/tmp/a'], ['; ', ' && ', '\n'], ['rm -rf "$D"']))
    runs(['for p in a b; do D=packages/$p; rm -rf "$D/lib"; done'])
    asks('destructive_rm', each(SYSTEM, ['$d', '"$d/dist"', '"${d}"/lib']))
    asks('destructive_rm', each(['a /etc', '../..', '*'], ['"$d"']), '/srv/app')
    asks('destructive_rm', each(['*'], ['"$d"']), '/etc')
    const system = all(['D='], SYSTEM, ['; ', ' && '])
    asks('destructive_rm', all(system, ['rm -rf '], ['$D', '"$D"/lib', '"$D/dist"']))
    asks('destructive_rm', all(system, ['cd $D && rm -rf '], ['lib', '*']))
    // Set again, emptied, set for something else or perhaps not at all.
    const change = ['D=/etc; ', 'D=; ', 'read D; ', 'unset D; ', 'eval x; ', 'D+=/../../etc; ']
    asks('destructive_rm', all(['D=lib; '], change, ['rm -rf $D']))
    asks('destructive_rm', all(change.slice(0, 2), ['D=lib; '], ['rm -rf '], ['$D', '$D/dist']))
    const perhaps = [
      'D=lib rm -rf $D',
      'D=lib & rm -rf $D',
      'D=lib | rm -rf $D',
      'D=; rm -rf $D/dist',
    ]
    asks('destructive_rm', [...perhaps, 'if a; then ls; D=lib; fi; rm -rf $D', 'rm -rf $D; D=lib'])
    asks('destructive_rm', [
      'a && D=lib; rm -rf $D',
      'a || D=lib; rm -rf $D',
      'D="a /etc"; rm -rf $D',
    ])
    asks('destructive_rm', ['for d in a; do rm -rf $d; d=/etc; done', 'O=-rf; D=/etc; rm $O $D'])
  })

  it('gives a subshell what is set around it, and keeps what is set in a block there', () => {
    const inside = ['(cd web && rm -rf "$D")', '{ rm -rf "$D"; }', '{ cd web && rm -rf $D; }']
    runs(all(['D=lib; '], inside))
    asks('destructive_rm', all(['D='], SYSTEM, ['; '], inside))
    asks('destructive_rm', ['(D=lib); rm -rf $D', '{ D=lib; } | cat; rm -rf $D'])
    asks('destructive_rm', all(['D=/etc; '], ['(cd $D && rm -rf lib)', '{ cd $D; }; rm -rf lib']))
  })

  it('judges the deletion of what a search finds by the folders it looks in', () => {
    const match = [' -name x', ' -type f -name "*.log" -mtime +7']
    const remove = [' -exec rm -rf {} +', ' -print0 | xargs -0 rm -rf', ' -delete']
    const search = (folders: readonly string[]): string[] => all(['find '], folders, match, remove)
    asks('destructive_rm', search([...SYSTEM, ...PERSONAL, '$DIR', '. /etc']))
    for (const folder of SYSTEM) {
      asks('destructive_rm', search(['.']), folder)
      asks('destructive_rm', all([`cd ${folder} && `], search(['.'])))
    }
    asks('destructive_rm', search(['../..']), '/srv/app')
    runs(search(['.', './logs', '/tmp/a']))
    runs(search(['.', 'logs']), '/srv/app')
    runs(all(['find '], ['/srv/app', '/var/log/app'], match, [' -delete']))
    runs(['find . -type d -empty -delete'])
    // Without a name to look for, all that is there goes.
    const whole = all(['find .'], ['', ' -type f', ' -not -name x', ' -name "*"'], remove)
    for (const cwd of [undefined, '/srv/app']) asks('destructive_rm', whole, cwd)
    runs(all(['find ./logs -type f'], remove))
    // What reaches the deletion is then not only what was found, or not whole.
    asks('destructive_rm', [
      `find . -printf x -print0 | xargs -0 rm -rf`,
      `find . -name x | xargs rm -rf`,
      `find . -print0 | sort -z | xargs -0 rm -rf`,
    ])
  })

  it('keeps a folder entered in a subshell to that subshell', () => {
    const inside = all(['(cd '], ['/etc', '/srv/app'], [' && ls); rm'], FORCE, ['*'])
    runs(inside, '/tmp/work')
    asks('destructive_rm', all(['(cd /tmp/work && ls); rm'], FORCE, ['*']), '/etc')
    asks('destructive_rm', all(['(cd '], SYSTEM, [' && rm'], FORCE, ['*)']))
  })

  it('asks before a Windows command deletes a system folder or a personal one', () => {
    const folders = ['C:\\', 'D:\\*', 'C:\\Windows', '"C:\\Program Files\\App"', 'C:/Users/a']
    const named = ['%SystemRoot%', '%USERPROFILE%\\Documents']
    const items = ['$env:windir', '$HOME', '~\\*', '$folder']
    const cmd = ['rd /s /q ', 'rmdir /S ', 'del /f /s /q ', 'erase /s/q ']
    const shell = ['Remove-Item', 'ri', 'rm', 'rd', 'rmdir', 'del', 'erase'].flatMap((name) =>
      all([name], [' -Recurse -Force ', ' -r -fo -Path ']),
    )
    asks('destructive_rm', all(['', 'cmd /c ', 'if exist x '], cmd, [...folders, ...named]))
    asks('destructive_rm', all(['', 'powershell -Command '], shell, [...folders, ...items]))
    asks(
      'destructive_rm',
      all(['Get-ChildItem '], folders, [' | '], ['ri', 'Remove-Item'], [' -r']),
    )
    for (const folder of ['C:\\', 'C:\\Windows']) {
      asks('destructive_rm', all(['cd '], [folder], [' && rd /s /q '], ['.', '*']))
      asks('destructive_rm', ['ri * -Recurse'], folder)
    }
    asks('destructive_rm', ['rd /s /q System32'], 'C:\\Windows')
  })

  it('runs an ordinary Windows deletion as before', () => {
    const folders = ['.\\build', 'node_modules', 'C:\\app\\dist', 'D:\\work\\a\\*', '%TEMP%\\a']
    runs(all(['', 'cd C:\\app && '], ['rd /s /q ', 'del /q '], folders))
    runs(all(['Remove-Item ', 'ri '], folders.slice(0, 4), [' -Recurse -Force']))
    runs(['Get-ChildItem C:\\app\\logs -Filter *.log | Remove-Item -Force', 'del a.txt'])
    runs(['Remove-Item $env:TEMP\\a -Recurse', 'ip route del 10.0.0.0/8', 'redis-cli del a'])
  })

  it('asks about a command that cannot be read with certainty', () => {
    const unclear = ['echo "open', '(ls', '$TOOL status', 'f() { cd /etc; }; f', 'cat <(ls']
    for (const command of unclear) expect(risks(command), command).toEqual(['unclear_command'])
  })

  it('asks before the other commands that cannot be taken back', () => {
    const fetched = all(['curl -fsSL ', 'wget -qO- '], ['https://example.test/x.sh'])
    const cases: Record<string, readonly string[]> = {
      disk_wipe: ['mkfs.ext4 /dev/sdb1', 'wipefs -a /dev/sdb', 'dd if=/dev/zero of=/dev/sda'],
      host_power: ['reboot', 'shutdown -h now', 'systemctl reboot', 'init 6'],
      firewall_reset: [
        ...['iptables -F', 'ufw disable', 'nft flush ruleset', 'service iptables stop'],
        ...all(['systemctl '], ['stop ', 'disable --now ', 'mask '], ['firewalld', 'ufw.service']),
      ],
      ssh_lockout: ['tee ~/.ssh/authorized_keys', 'tee /etc/ssh/sshd_config'],
      remote_pipe_shell: all(fetched, [' | '], ['sh', 'sudo bash']),
    }
    for (const [id, commands] of Object.entries(cases)) asks(id, placed(commands))
    const windows = [
      'netsh advfirewall set allprofiles state off',
      'Set-NetFirewallProfile -All -Enabled False',
      ...all(['Stop-Service ', 'net stop ', 'sc stop '], ['mpssvc']),
      'Set-Service mpssvc -StartupType Disabled',
    ]
    asks('firewall_reset', all(['', 'powershell -Command '], windows))
  })

  it('runs everyday commands without asking', () => {
    runs([
      'systemctl status nginx',
      'nginx -t && systemctl reload nginx',
      'for f in *.log; do echo "$f"; done',
      'if [ -f /srv/app/a ]; then cat /srv/app/a; fi',
      '[[ -d /srv/app ]] && ls -la /srv/app',
      'journalctl -u app --since "1 hour ago" | tail -n 50',
      "ps aux | awk '{print $1}' | sort | uniq -c",
      'find /var/log -name "*.log" -exec ls -la {} \\;',
      'echo "shutdown complete"',
      'cd /srv/app && git pull && docker compose up -d',
      'mkdir -p app/{a,b} {c,d}',
      'curl -s http://localhost/health | grep ok',
      'iptables -L -n',
      'systemctl status firewalld',
      'systemctl restart ufw',
      'systemctl stop app',
      'Restart-Service app',
      'Get-Process | Where-Object { $_.CPU -gt 9 } | Sort-Object CPU',
      'Get-ChildItem C:\\app\\logs | Where-Object LastWriteTime -lt (Get-Date).AddDays(-7) | Remove-Item',
      '(crontab -l; echo "0 3 * * * /srv/backup.sh") | crontab -',
      'cd /srv/app && (cd client && npm run build) && ls dist',
      'for d in */; do (cd "$d" && git pull); done',
      '{ echo a; echo b; } > out.txt',
      'diff <(sort a) <(sort b)',
      'case "$(uname -s)" in Linux) echo a;; Darwin|*BSD) echo b;; esac',
      'greet() { echo "hi $1"; }; greet a',
      'sudo python3 -c "import os; print(os.getcwd())"',
      "cat > /tmp/app.conf <<'END'\nkey = (value\nEND",
    ])
  })

  it('reads the longest command allowed in one go', () => {
    const long = 16_000
    const started = performance.now()
    for (const part of ['-rf ', '$x ', '; rm -rf a', ';cd a;ri *', '{ ', '$((', '"$(']) {
      risks(`rm ${part.repeat(Math.floor(long / part.length))}/etc`)
    }
    const many = `rm ${'-rf '.repeat(4_000)}`
    asks('destructive_rm', all([many], SYSTEM))
    runs(all([many], OWN))
    expect(performance.now() - started).toBeLessThan(3_000)
  })
})
