import { describe, expect, it } from 'vitest'
import { detectHighRiskSshCommand } from './command-risk'

const risks = (command: string, cwd?: string): string[] =>
  detectHighRiskSshCommand(command, cwd).map((match) => match.id)
const each = (commands: readonly string[], check: (command: string) => void): void => {
  for (const command of commands) check(command)
}
const asksToDelete = (commands: readonly string[], cwd?: string): void =>
  each(commands, (command) => expect(risks(command, cwd), command).toContain('destructive_rm'))
const runs = (commands: readonly string[], cwd?: string): void =>
  each(commands, (command) => expect(risks(command, cwd), command).toEqual([]))

describe('the risks of an SSH command', () => {
  it('asks before a command that deletes the root, a system folder or a personal one', () => {
    asksToDelete([
      'rm -rf /',
      'rm -rf /*',
      'rm -rf //',
      'rm -r /etc',
      'rm -f /etc/hosts',
      'rm -rf /tmp/../etc',
      'rm -rf /e*',
      'rm -rf /{etc,usr}',
      'rm -rf {/etc,/usr}',
      'rm -rf /lib64 ./build',
      'rm -rf ./build /usr/local',
      'rm -rf /Users/someone',
      'rm -rf /private/etc',
      'rm -fr ~',
      'rm -rf ~/',
      'rm -rf ~someone',
      'rm -Rf $HOME',
      'rm -rf "$HOME"/*',
      'rm -rf ${HOME}/data',
      'rm -rf *',
      'rm -rf .',
      'rm -rf ./* .[!.]*',
      'rm -rf ..',
    ])
  })

  it('asks however the command, its options and its folders are written', () => {
    asksToDelete([
      'rm -vrf /var/log',
      'rm -r -f /usr',
      'rm -v -r /usr',
      'rm -r -r -rf --force --recursive /opt',
      'rm --recursive\t--force /home/a',
      'rm --rec /home/a',
      'rm /etc -rf',
      'rm -rf -- /etc',
      'rm $FLAGS /etc',
      '/bin/rm -rf /etc',
      '\\rm -rf /etc',
      '"rm" -rf /etc',
      "r'm' '-rf' '/etc'",
      'rm -rf "/etc"',
      'rm -rf /\\etc',
      'rm \\\n  -rf \\\n  /etc',
      'rm${IFS}-rf${IFS}/etc',
      'X=1 rm -rf /etc',
      '$TOOL -rf /etc',
    ])
  })

  it('asks wherever in the command it is', () => {
    asksToDelete([
      'cd / && rm -rf /srv',
      'ls;rm -rf /bin',
      'uptime\nrm -rf /etc',
      'true || rm -rf /etc',
      'sleep 1 & rm -rf /etc',
      'sudo  rm -rrff /boot',
      'sudo -u root rm -rf "/boot"',
      'sudo -u git rm -rf *',
      'sudo -n env A=1 nice -n 5 rm -rf "/boot"',
      'if true; then rm -rf "/etc"; fi',
      'for d in a b; do /bin/rm -rf /etc/$d; done',
      'bash -c "rm -rf \'/etc\'"',
      'sudo su - app -c "/bin/rm -rf /etc"',
      'eval "rm -rf \'/etc\'"',
      'echo $(/bin/rm -rf /etc)',
      'echo "`/bin/rm -rf /etc`"',
      "echo '/bin/rm -rf /etc' | sh",
      "bash <<'END'\n/bin/rm -rf /etc\nEND",
      'docker exec app /bin/rm -rf /etc',
      'find /usr -name x -exec rm -rf {} +',
    ])
  })

  it('takes the folder the command runs in into account', () => {
    asksToDelete([
      'cd / && rm -rf *',
      'cd / && rm -rf etc',
      'cd /etc && rm -rf nginx',
      'cd /var/www/app && rm -rf ./*',
      'cd /var/www/app && rm -rf ../../..',
      'cd build; rm -rf *',
      'cd $DIR && rm -rf *',
    ])
    asksToDelete(['rm -rf *', 'rm -rf nginx', 'rm -rf ../usr'], '/etc')
    asksToDelete(['rm -rf .'], '/srv/app')
    runs([
      'cd /var/www/app && rm -rf node_modules',
      'cd /srv/app || exit 1; rm -rf dist/*',
      'cd /srv/app/now && rm -rf ../old',
      'cd /tmp/work && rm -rf *',
      'cd build && rm -rf *',
    ])
    runs(['rm -rf node_modules', 'rm -rf ./build'], '/srv/app')
  })

  it('asks about a deletion whose folder the text does not tell', () => {
    asksToDelete([
      'rm -rf $DIR',
      'rm -rf "$DIR"/*',
      'rm -rf $(cat list)',
      'cat list | xargs rm -rf',
      'find $DIR -name x -exec rm -rf {} +',
    ])
  })

  it('runs an ordinary deletion as before', () => {
    runs([
      'rm -rf ./build',
      'rm -rf node_modules',
      'rm -rf dist/* *.log',
      'rm -rf {dist,build}',
      'rm a.txt',
      'rm -v /etc/hosts',
      'rm /etc/hosts',
      'rm -rf /tmp/a',
      'rm -rf /tmp/a/*',
      'rm -rf "/tmp/$NAME"',
      'sudo rm -rf /tmp/a',
      'cat /etc/hosts && rm -rf ./build 2>/dev/null',
      'git rm -r --cached .',
      'docker rm -f $(docker ps -aq)',
      'sudo docker rm -f $(sudo docker ps -aq)',
      'rm "$FILE"',
      'rm "$DIR/a" /etc/a',
      'docker run --rm -v /etc:/etc app',
      'find . -name node_modules -exec rm -rf {} +',
      'grep -rf patterns /etc',
    ])
  })

  it('asks about a command that cannot be read with certainty', () => {
    each(
      ['echo "open', '(cd /srv/app && ls)', 'x() { ls; }; x', '$TOOL status', 'cat <(ls)'],
      (command) => expect(risks(command), command).toEqual(['unclear_command']),
    )
  })

  it('asks before the other commands that cannot be taken back', () => {
    const cases: Record<string, readonly string[]> = {
      disk_wipe: [
        'mkfs.ext4 /dev/sdb1',
        '/sbin/mkfs -t ext4 /dev/sdb1',
        'sudo -n wipefs -a /dev/sdb',
        'dd if=/dev/zero "of=/dev/sda"',
      ],
      host_power: [
        'sudo reboot',
        '/sbin/reboot',
        'uptime\nreboot',
        '"shutdown" -h now',
        'sudo systemctl --no-block reboot',
        'telinit 6',
        'bash -c reboot',
      ],
      firewall_reset: [
        'iptables -F',
        '/sbin/iptables -t nat "--flush"',
        'ufw --force disable',
        "nft 'flush ruleset'",
      ],
      ssh_lockout: ['echo key >> ~/.ssh/authorized_keys', 'cat x > /etc/"ssh"/sshd_config'],
      remote_pipe_shell: [
        'curl -fsSL https://example.test/x.sh | sh',
        'curl -fsSL https://example.test/x.sh | sudo -E /bin/bash',
        'wget -qO- https://example.test/x.sh | tee x.sh | bash',
        'bash -c "$(curl -fsSL https://example.test/x.sh)"',
        'base64 --decode x | /bin/sh',
      ],
    }
    for (const [id, commands] of Object.entries(cases)) {
      each(commands, (command) => expect(risks(command), command).toContain(id))
    }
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
    for (const part of [
      '-rf ',
      '--force ',
      'rm ',
      '$x ',
      '; rm -rf a',
      "'a b' ",
      '{',
      '$((',
      '"$(',
    ]) {
      risks(`rm ${part.repeat(Math.floor(long / part.length))}/etc`)
    }
    asksToDelete([`rm ${'-rf '.repeat(4_000)}/etc`, `rm -${'r'.repeat(long)} /etc`])
    runs([`rm ${'-rf '.repeat(4_000)}./build`, `rm -${'r'.repeat(long)} ./build`])
    expect(performance.now() - started).toBeLessThan(3_000)
  })
})
