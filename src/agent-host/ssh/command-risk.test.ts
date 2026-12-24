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

  it('runs the deletion of what a build makes again, in whatever folder', () => {
    const made = ['dist', 'build', 'node_modules', 'target', '.next', '__pycache__/']
    runs(all(['rm -rf '], ['$DIR/', '"${DIR}"/', '$ROOT/packages/$NAME/'], made))
    runs(all(['while read -r d; do rm -rf "$d/'], made, ['"; done < list']))
    runs(all(['rm -rf $(pwd)/'], made))
    runs(all(['for d in $(ls packages); do rm -rf "$d/'], made, ['"; done']))
    asks('destructive_rm', all(['rm -rf $DIR/'], ['', '*', 'etc', 'dist/*', '../dist', 'dist/..']))
  })

  it('judges the deletion of what a search finds by the folders it looks in', () => {
    const match = [' -name x', ' -type f -name "*.log" -mtime +7']
    const remove = [' -exec rm -rf {} +', ' -print0 | xargs -0 rm -rf']
    const search = (folders: readonly string[]): string[] => all(['find '], folders, match, remove)
    asks('destructive_rm', search([...SYSTEM, ...PERSONAL, '$DIR', '. /etc']))
    for (const folder of SYSTEM) {
      asks('destructive_rm', search(['.']), folder)
      asks('destructive_rm', all([`cd ${folder} && `], search(['.'])))
    }
    asks('destructive_rm', search(['../..']), '/srv/app')
    runs(search(['.', './logs', '/tmp/a']))
    runs(search(['.', 'logs']), '/srv/app')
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

  it('asks about a command that cannot be read with certainty', () => {
    const unclear = ['echo "open', '(cd /srv/app && ls)', '$TOOL status', 'cat <(ls)']
    for (const command of unclear) expect(risks(command), command).toEqual(['unclear_command'])
  })

  it('asks before the other commands that cannot be taken back', () => {
    const fetched = all(['curl -fsSL ', 'wget -qO- '], ['https://example.test/x.sh'])
    const cases: Record<string, readonly string[]> = {
      disk_wipe: ['mkfs.ext4 /dev/sdb1', 'wipefs -a /dev/sdb', 'dd if=/dev/zero of=/dev/sda'],
      host_power: ['reboot', 'shutdown -h now', 'systemctl reboot', 'init 6'],
      firewall_reset: ['iptables -F', 'ufw disable', 'nft flush ruleset'],
      ssh_lockout: ['tee ~/.ssh/authorized_keys', 'tee /etc/ssh/sshd_config'],
      remote_pipe_shell: all(fetched, [' | '], ['sh', 'sudo bash']),
    }
    for (const [id, commands] of Object.entries(cases)) asks(id, placed(commands))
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
      'sudo python3 -c "import os; print(os.getcwd())"',
      "cat > /tmp/app.conf <<'END'\nkey = (value\nEND",
    ])
  })

  it('reads the longest command allowed in one go', () => {
    const long = 16_000
    const started = performance.now()
    for (const part of ['-rf ', 'rm ', '$x ', '; rm -rf a', '{', '$((', '"$(']) {
      risks(`rm ${part.repeat(Math.floor(long / part.length))}/etc`)
    }
    const many = `rm ${'-rf '.repeat(4_000)}`
    asks('destructive_rm', all([many], SYSTEM))
    runs(all([many], OWN))
    expect(performance.now() - started).toBeLessThan(3_000)
  })
})
