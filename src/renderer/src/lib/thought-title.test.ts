import { describe, expect, it } from 'vitest'
import { thoughtTitle } from './thought-title'

describe('thoughtTitle 思考卡片标题断句与清洗 (#4305)', () => {
  it('不在行内代码中的目录名或文件名点号处误截断（issue #4305 实测样例）', () => {
    expect(
      thoughtTitle(
        'Kernel removal scripts in `install.d` utilize unconditioned file removal commands, avoiding dependency on target directory existence during kernel uninstallation.',
      ),
    ).toBe(
      'Kernel removal scripts in install.d utilize unconditioned file removal commands, avoiding dependency on target directory existence during kernel uninstallation.',
    )

    expect(
      thoughtTitle(
        'Kernel removal scripts in `install.d` utilize unconditioned file removal commands. Second sentence.',
      ),
    ).toBe('Kernel removal scripts in install.d utilize unconditioned file removal commands.')
  })

  it('不在文件名、扩展名、隐藏文件与路径点号处误截断', () => {
    expect(thoughtTitle('Inspect install.d and README.md before editing. Next step.')).toBe(
      'Inspect install.d and README.md before editing.',
    )
    expect(thoughtTitle('Check package.json and helpers.ts exports. Then run tests.')).toBe(
      'Check package.json and helpers.ts exports.',
    )
    expect(thoughtTitle('检查 helpers.ts 的实现。接下来看测试。')).toBe('检查 helpers.ts 的实现。')
    expect(thoughtTitle('Check .gitignore, .env.local and ./src/helpers.ts first. Done.')).toBe(
      'Check .gitignore, .env.local and ./src/helpers.ts first.',
    )
    expect(thoughtTitle('Read ../README.md and run git add . then commit. Next.')).toBe(
      'Read ../README.md and run git add . then commit.',
    )
  })

  it('不在版本号与小数点处误截断，但仍可在句末版本号后正常断句', () => {
    expect(thoughtTitle('Upgrade Kettu to v0.1.53 and verify startup. Next check logs.')).toBe(
      'Upgrade Kettu to v0.1.53 and verify startup.',
    )
    expect(thoughtTitle('Wait 1.5s before retrying the request. Then report status.')).toBe(
      'Wait 1.5s before retrying the request.',
    )
    expect(thoughtTitle('Released in v0.1.53. Next we verify the changelog.')).toBe(
      'Released in v0.1.53.',
    )
    expect(thoughtTitle('Set retry delay to 1.5. Next we run the suite.')).toBe(
      'Set retry delay to 1.5.',
    )
  })

  it('不在方法调用、域名、URL 与常见代码操作符处误截断', () => {
    expect(thoughtTitle('Call foo.bar() on example.com to confirm response. Next step.')).toBe(
      'Call foo.bar() on example.com to confirm response.',
    )
    expect(
      thoughtTitle('Visit https://example.com/a.b?x=1&y=2#top for reference. Next step.'),
    ).toBe('Visit https://example.com/a.b?x=1&y=2#top for reference.')
    expect(thoughtTitle('Check a?.b, foo!.bar(), and !important overrides. Next step.')).toBe(
      'Check a?.b, foo!.bar(), and !important overrides.',
    )
    expect(thoughtTitle('!important is declared in styles.css. Next check cascade.')).toBe(
      '!important is declared in styles.css.',
    )
    expect(thoughtTitle('Evaluate x ? a : b and a ?? b with a != b. Done.')).toBe(
      'Evaluate x ? a : b and a ?? b with a != b.',
    )
  })

  it('不在省略号与连续点号处误截断', () => {
    expect(thoughtTitle('Wait... let me check the logs. Next step.')).toBe(
      'Wait... let me check the logs.',
    )
    expect(thoughtTitle('Wait...')).toBe('Wait...')
    expect(thoughtTitle('Run cd .. && ls across range 0..10. Done.')).toBe(
      'Run cd .. && ls across range 0..10.',
    )
  })

  it('不在行首有序列表编号处误截断', () => {
    expect(thoughtTitle('1. Inspect install.d and verify permissions. Second sentence.')).toBe(
      '1. Inspect install.d and verify permissions.',
    )
    expect(thoughtTitle('12. Check README.md first. Then check CHANGELOG.md.')).toBe(
      '12. Check README.md first.',
    )
    expect(thoughtTitle('1. 检查 helpers.ts 的实现。接下来看测试。')).toBe(
      '1. 检查 helpers.ts 的实现。',
    )
    expect(thoughtTitle('### 1. Check helpers.ts first. Second sentence.')).toBe(
      '1. Check helpers.ts first.',
    )
    expect(thoughtTitle('> 1. Check helpers.ts first. Second sentence.')).toBe(
      '1. Check helpers.ts first.',
    )
  })

  it('跳过单反引号与多反引号行内代码内的任意全半角标点，并兼容流式未闭合反引号', () => {
    expect(thoughtTitle('Run `a. b` and `echo "hi! ok? done."` first. Second.')).toBe(
      'Run a. b and echo "hi! ok? done." first.',
    )
    expect(thoughtTitle('Inspect ``foo. bar `baz!` qux`` in parser. Next.')).toBe(
      'Inspect foo. bar `baz!` qux in parser.',
    )
    expect(thoughtTitle('检查 `甲。乙！丙？` 的输出。接下来看测试。')).toBe(
      '检查 甲。乙！丙？ 的输出。',
    )
    expect(thoughtTitle('Check `install.d`. Next sentence.')).toBe('Check install.d.')
    expect(thoughtTitle('检查 `install.d`。下一句。')).toBe('检查 install.d。')
    // 流式输出中途反引号尚未闭合：不抖动截断，同时剥离未闭合反引号
    expect(thoughtTitle('Checking `install.d')).toBe('Checking install.d')
    expect(thoughtTitle('Checking `a. b')).toBe('Checking a. b')
  })

  it('准确识别中英文正常句末及紧跟闭合引号/括号的场景', () => {
    expect(thoughtTitle('先看实现。再补单测。')).toBe('先看实现。')
    expect(thoughtTitle('真的吗？！我们需要核对。')).toBe('真的吗？！')
    expect(thoughtTitle('他说“检查 helpers.ts。”接下来看测试。')).toBe('他说“检查 helpers.ts。”')
    expect(thoughtTitle('他说「检查 install.d。」然后继续。')).toBe('他说「检查 install.d。」')
    expect(thoughtTitle('He said "check install.d." Next.')).toBe('He said "check install.d."')
    expect(thoughtTitle('He said "check `install.d`." Next.')).toBe('He said "check install.d."')
    expect(thoughtTitle("He asked 'is install.d ok?' Next.")).toBe("He asked 'is install.d ok?'")
    expect(thoughtTitle('Check (see README.md). Next.')).toBe('Check (see README.md).')
    expect(thoughtTitle('Check (see README.md.) Next.')).toBe('Check (see README.md.)')
    expect(thoughtTitle('Really?! Let us verify the fix.')).toBe('Really?!')
    expect(thoughtTitle('Done! Moving on to tests.')).toBe('Done!')
  })

  it('不在常见技术缩写（e.g. / i.e. / vs.）处误截断', () => {
    expect(thoughtTitle('Check config files, e.g. install.d and README.md. Next.')).toBe(
      'Check config files, e.g. install.d and README.md.',
    )
    expect(thoughtTitle('Use the helper (i.e. thoughtTitle) directly. Next.')).toBe(
      'Use the helper (i.e. thoughtTitle) directly.',
    )
    expect(thoughtTitle('Compare old vs. new sentence splitting. Next.')).toBe(
      'Compare old vs. new sentence splitting.',
    )
  })

  it('保持已有加粗标题提取行为并兼容加粗内代码与特殊标识符', () => {
    expect(thoughtTitle('**Inspecting install.d**\nDetails follow.')).toBe('Inspecting install.d')
    expect(thoughtTitle('__Inspecting README.md__ and more')).toBe('Inspecting README.md')
    expect(thoughtTitle('***Bold italic heading*** trailing')).toBe('Bold italic heading')
    expect(thoughtTitle('**Checking `install.d` and `README.md`**')).toBe(
      'Checking install.d and README.md',
    )
    expect(thoughtTitle('**Check __init__.py** and helpers')).toBe('Check __init__.py')
    expect(thoughtTitle('**Check `a ** b` operator** rest')).toBe('Check a ** b operator')
    expect(thoughtTitle('### **Heading with #4305**\nbody')).toBe('Heading with #4305')
    expect(thoughtTitle('> **Quoted heading**\nbody')).toBe('Quoted heading')
    // 流式输出行首未闭合加粗标记
    expect(thoughtTitle('**Checking install.d')).toBe('Checking install.d')
    // 以双下划线文件名开头时不被误判为加粗标题
    expect(thoughtTitle('__init__.py handles module setup. Next check imports.')).toBe(
      '__init__.py handles module setup.',
    )
  })

  it('精准清洗 Markdown 符号并保留标识符与操作符字符', () => {
    expect(thoughtTitle('Inspect foo_bar and kernel_install_dir. Next.')).toBe(
      'Inspect foo_bar and kernel_install_dir.',
    )
    expect(thoughtTitle('Fix #4303 and C# syntax handling. Next.')).toBe(
      'Fix #4303 and C# syntax handling.',
    )
    expect(thoughtTitle('Map a -> b when x > 0. Next.')).toBe('Map a -> b when x > 0.')
    expect(thoughtTitle('Compute a * b + c * d for layout. Next.')).toBe(
      'Compute a * b + c * d for layout.',
    )
    expect(thoughtTitle('Check **the `install.d` script** and *helpers.ts*. Next.')).toBe(
      'Check the install.d script and helpers.ts.',
    )
    expect(thoughtTitle('Check _italic_ and __bold__ labels. Next.')).toBe(
      'Check italic and bold labels.',
    )
    expect(thoughtTitle('Expand `$PATH` and `foo$&bar` safely. Next.')).toBe(
      'Expand $PATH and foo$&bar safely.',
    )
    expect(thoughtTitle('### Investigating #4305')).toBe('Investigating #4305')
    expect(thoughtTitle('> Map a -> b. Next.')).toBe('Map a -> b.')
    expect(thoughtTitle('* Inspect install.d. Next.')).toBe('Inspect install.d.')
  })

  it('正确处理空白、纯标记符号行与多行换行', () => {
    expect(thoughtTitle('')).toBeNull()
    expect(thoughtTitle('   \n\t  ')).toBeNull()
    expect(thoughtTitle('###')).toBeNull()
    expect(thoughtTitle('>   ')).toBeNull()
    expect(thoughtTitle('***')).toBeNull()
    expect(thoughtTitle('____')).toBeNull()
    expect(thoughtTitle('```')).toBeNull()
    expect(thoughtTitle('\n\n  First line with README.md\r\nSecond line.')).toBe(
      'First line with README.md',
    )
  })
})
