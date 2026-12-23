import { describe, expect, it } from 'vitest'
import { exceedsRule } from './command-rules'

describe('exceedsRule', () => {
  it('reads the command through shell syntax a rule may cover', () => {
    for (const command of [
      'git status && git diff --output=out.txt',
      'git diff --output=out.txt 2>/dev/null',
      'git diff "--output=out.txt" | cat',
      '(cd src && git diff --output=out.txt)',
      'for f in a b; do git add -f "$f"; done',
      'echo "$(git log --output=out.txt)"',
      'git log\ngit diff --output=out.txt',
      'git diff --output=$OUT',
    ]) {
      expect(exceedsRule(command), command).toBe(true)
    }
    for (const command of [
      'git diff 2>/dev/null | head -20',
      '(cd src && git diff)',
      'for f in a b; do git add "$f"; done',
      `git commit -m "$(cat <<'EOF'\nfix: it's done\n\nUse git diff --output and git add -f.\nEOF\n)"`,
      'grep -rn awk -i src',
      'echo git add -f',
      'rm -rf build',
      'git push --force',
      "awk '$3 > 100 { print $1 }' file",
      "awk '/a|b/ || $1 == 2' file",
    ]) {
      expect(exceedsRule(command), command).toBe(false)
    }
  })
})
