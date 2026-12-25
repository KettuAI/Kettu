import { describe, expect, it } from 'vitest'
import { createRedactor, REDACTED } from './redact'

describe('createRedactor', () => {
  const redact = createRedactor({ home: '/Users/ann', platform: 'darwin' })

  it('masks API keys, GitHub tokens, AWS keys and JWTs', () => {
    const text = [
      'key sk-ant-api03-abcdefghijklmnopqrstuv',
      'gh ghp_abcdefghijklmnopqrstuvwxyz0123',
      'pat github_pat_11ABCDEFG0123456789_abcdefghij',
      'aws AKIAABCDEFGHIJKLMNOP',
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.abcdefghijklmnop',
      'prefixed sess-eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.abcdefghijklmnop',
    ].join('\n')
    const out = redact(text)
    expect(out).not.toMatch(/sk-ant|ghp_|github_pat_|AKIA|eyJ/)
    expect(out.split(REDACTED)).toHaveLength(7)
    expect(out).toContain(`prefixed sess-${REDACTED}`)
  })

  it('masks authorization headers and bearer tokens', () => {
    expect(redact('Authorization: Bearer abc.def.ghi123')).toBe(`Authorization: Bearer ${REDACTED}`)
    expect(redact('authorization=token-value-123')).toBe(`authorization=${REDACTED}`)
    expect(redact('{"Authorization":"Basic dXNlcjpwYXNz"}')).toBe(
      `{"Authorization":"Basic ${REDACTED}"}`,
    )
  })

  it('masks values of secret-like names but keeps counts', () => {
    expect(redact('OPENAI_API_KEY=abc123xyz')).toBe(`OPENAI_API_KEY=${REDACTED}`)
    expect(redact('{"password":"hunter22"}')).toBe(`{"password":"${REDACTED}"}`)
    expect(redact('client_secret: s3cr3t')).toBe(`client_secret: ${REDACTED}`)
    expect(redact('{"inputTokens":1234,"maxTokens":null}')).toBe(
      '{"inputTokens":1234,"maxTokens":null}',
    )
  })

  it('masks full quoted values with spaces, punctuation, and escapes while keeping JSON valid', () => {
    const jsonWithSpaces = '{"password":"fake alpha beta gamma","api_key":"fake one two three"}'
    const redactedJson = redact(jsonWithSpaces)
    expect(redactedJson).toBe(`{"password":"${REDACTED}","api_key":"${REDACTED}"}`)
    expect(JSON.parse(redactedJson)).toEqual({ password: REDACTED, api_key: REDACTED })

    const jsonWithEscapes = JSON.stringify({
      password: 'fake "quoted" phrase with \\ slash and {braces}',
      other: 'visible text',
    })
    const redactedEscapes = redact(jsonWithEscapes)
    expect(JSON.parse(redactedEscapes)).toEqual({ password: REDACTED, other: 'visible text' })

    const nestedJsonLog = JSON.stringify({
      level: 'info',
      message: JSON.stringify({ password: 'fake alpha beta gamma', token: 'fake "q" phrase' }),
    })
    const redactedNested = redact(nestedJsonLog)
    const parsedOuter = JSON.parse(redactedNested) as { level: string; message: string }
    expect(parsedOuter.level).toBe('info')
    expect(JSON.parse(parsedOuter.message)).toEqual({ password: REDACTED, token: REDACTED })

    expect(redact('password="fake alpha beta" other=ok')).toBe(`password="${REDACTED}" other=ok`)
    expect(redact("password='fake alpha beta' other=ok")).toBe(`password='${REDACTED}' other=ok`)
    expect(redact('{"password":""}')).toBe('{"password":""}')
    expect(redact('{"password":"fake alpha beta')).toBe(`{"password":"${REDACTED}`)

    // Unquoted secret-like words ending a JSON message string keep outer JSON intact.
    for (const record of [
      '{"message":"missing password:"}',
      '{"message":"missing password:","level":"warn"}',
      '{"message":"missing token: ","level":"warn"}',
      '{"message":"missing token=","level":"warn"}',
    ]) {
      expect(redact(record)).toBe(record)
      expect(() => JSON.parse(redact(record))).not.toThrow()
    }

    // Quoted authorization headers with spaces or custom schemes mask the whole value.
    expect(redact('{"Authorization":"Custom fake alpha beta"}')).toBe(
      `{"Authorization":"${REDACTED}"}`,
    )
    expect(redact('{"Authorization":"Bearer fake alpha beta"}')).toBe(
      `{"Authorization":"Bearer ${REDACTED}"}`,
    )
  })

  it('leaves an object or array under a secret-like name to the names inside it', () => {
    const json = JSON.stringify(
      {
        output_tokens_details: { thinking_tokens: 1379 },
        apiKey: { set: false, providers: true },
        tokens: [1, 2],
        credentials: { api_key: 'abc123xyz' },
      },
      null,
      2,
    )
    for (const text of [json, JSON.stringify(JSON.parse(json))]) {
      const parsed = JSON.parse(redact(text)) as Record<string, unknown>
      expect(parsed).toEqual({
        output_tokens_details: { thinking_tokens: 1379 },
        apiKey: { set: false, providers: true },
        tokens: [1, 2],
        credentials: { api_key: REDACTED },
      })
    }
  })

  it('masks the password in a URL', () => {
    expect(redact('git clone https://ann:pa55word@example.com/repo.git')).toBe(
      `git clone https://ann:${REDACTED}@example.com/repo.git`,
    )
    expect(redact('curl -xhttp://user:pw12345@proxy:8080 https://example.com')).toBe(
      `curl -xhttp://user:${REDACTED}@proxy:8080 https://example.com`,
    )
  })

  it('masks a private key block, even cut off', () => {
    const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n'
    expect(redact(`before ${key}`)).toBe(`before ${REDACTED}`)
  })

  it('masks known secrets by value', () => {
    const own = createRedactor({ secrets: () => ['pairing-code-42', 'short'] })
    expect(own('code pairing-code-42 and short')).toBe(`code ${REDACTED} and short`)
  })

  it('writes the home folder as ~ only as a whole segment', () => {
    expect(redact('/Users/ann/project and /Users/anna/x')).toBe('~/project and /Users/anna/x')
    expect(redact('"/Users/ann"')).toBe('"~"')
  })

  it('writes the home folder as ~ where a URL or an id encodes it', () => {
    expect(redact('p/notes/%2FUsers%2Fann%2Fwork')).toBe('p/notes/~%2Fwork')
    expect(redact('item=%2fUsers%2fann&x=1 and %2FUsers%2Fanna')).toBe(
      'item=~&x=1 and %2FUsers%2Fanna',
    )
  })

  it('handles Windows homes in plain and JSON-escaped text', () => {
    const win = createRedactor({ home: 'C:\\Users\\Ann', platform: 'win32' })
    expect(win('c:\\users\\ann\\code')).toBe('~\\code')
    expect(win('{"cwd":"C:\\\\Users\\\\Ann\\\\code"}')).toBe('{"cwd":"~\\\\code"}')
    expect(win('file:///C:/Users/Ann/code and C%3A%5CUsers%5CAnn%5Ccode')).toBe(
      'file:///~/code and ~%5Ccode',
    )
  })

  it('masks Cookie and Set-Cookie headers across multi-value strings, arrays, and mixed case', () => {
    expect(redact('Cookie: sid=abc123; csrf=xyz789')).toBe(`Cookie: ${REDACTED}`)
    expect(redact('cookie: a=1; b=2\nHost: example.com')).toBe(
      `cookie: ${REDACTED}\nHost: example.com`,
    )
    expect(redact('Set-Cookie: sid=abc123; Path=/; HttpOnly, tok=def456; Secure')).toBe(
      `Set-Cookie: ${REDACTED}`,
    )
    expect(redact('SET-COOKIE: a=1; Path=/\nset-cookie: b=2; HttpOnly')).toBe(
      `SET-COOKIE: ${REDACTED}\nset-cookie: ${REDACTED}`,
    )
    expect(redact('https://example.com/?cookie=abc123&page=2')).toBe(
      `https://example.com/?cookie=${REDACTED}&page=2`,
    )
    expect(redact(`curl --header Cookie: ${REDACTED} https://example.com`)).toBe(
      `curl --header Cookie: ${REDACTED} https://example.com`,
    )

    const jsonHeaders = JSON.stringify({
      Cookie: 'sid=abc123; theme=dark',
      'sEt-CoOkIe': ['sid=abc123; Path=/; HttpOnly', 'csrf=xyz789; Secure'],
      other: 'visible',
    })
    const redactedHeaders = redact(jsonHeaders)
    expect(JSON.parse(redactedHeaders)).toEqual({
      Cookie: REDACTED,
      'sEt-CoOkIe': [REDACTED, REDACTED],
      other: 'visible',
    })

    const nested = JSON.stringify({
      level: 'warn',
      message: JSON.stringify({
        'Set-Cookie': ['a=1; Path=/', 'b=2; HttpOnly'],
        'set-cookie': 'c=3; Secure',
      }),
    })
    const parsedNested = JSON.parse(redact(nested)) as { level: string; message: string }
    expect(JSON.parse(parsedNested.message)).toEqual({
      'Set-Cookie': [REDACTED, REDACTED],
      'set-cookie': REDACTED,
    })

    const inlineHeaderInJson = JSON.stringify({
      message: 'Upstream sent Set-Cookie: sid=abc; Path=/; HttpOnly',
      level: 'error',
    })
    expect(JSON.parse(redact(inlineHeaderInJson))).toEqual({
      message: `Upstream sent Set-Cookie: ${REDACTED}`,
      level: 'error',
    })
  })

  it('masks auth, session, bearer, and spaced secret key names without matching unrelated words or session ids', () => {
    expect(redact('{"auth":"secret-auth-val","X-Auth":"hdr-val","basic_auth":"basic-val"}')).toBe(
      `{"auth":"${REDACTED}","X-Auth":"${REDACTED}","basic_auth":"${REDACTED}"}`,
    )
    expect(redact('auth=secret-auth-val other=ok')).toBe(`auth=${REDACTED} other=ok`)
    expect(redact('X-Auth: Bearer abc12345xyz')).toBe(`X-Auth: Bearer ${REDACTED}`)
    expect(redact('{"session":"sess-secret-val","X-Session":"xsess-val"}')).toBe(
      `{"session":"${REDACTED}","X-Session":"${REDACTED}"}`,
    )
    expect(redact('session=sess-secret-val other=ok')).toBe(`session=${REDACTED} other=ok`)
    expect(
      redact(
        'Host: example.com\nSession: sess-header-val\r\nX-Session: xsess-header-val\nX-Auth: xauth-header-val\nAuth: auth-header-val',
      ),
    ).toBe(
      `Host: example.com\nSession: ${REDACTED}\r\nX-Session: ${REDACTED}\nX-Auth: ${REDACTED}\nAuth: ${REDACTED}`,
    )
    expect(redact('Session:\nHost: example.com')).toBe('Session:\nHost: example.com')

    const nestedAuthSession = JSON.stringify({
      level: 'info',
      message: JSON.stringify({
        auth: 'nested-auth-val',
        session: 'nested-sess-val',
        'X-Auth': 'nested-xauth-val',
        'X-Session': 'nested-xsess-val',
      }),
    })
    expect(
      JSON.parse((JSON.parse(redact(nestedAuthSession)) as { message: string }).message),
    ).toEqual({
      auth: REDACTED,
      session: REDACTED,
      'X-Auth': REDACTED,
      'X-Session': REDACTED,
    })

    expect(redact('{"bearer":"tok-value-123"}')).toBe(`{"bearer":"${REDACTED}"}`)
    expect(redact('bearer=tok-value-123 other=ok')).toBe(`bearer=${REDACTED} other=ok`)
    expect(
      redact(
        '{"api key":"my-api-key","private key":"my-priv-key","access key":"my-acc-key","auth key":"my-auth-key","session key":"my-sess-key"}',
      ),
    ).toBe(
      `{"api key":"${REDACTED}","private key":"${REDACTED}","access key":"${REDACTED}","auth key":"${REDACTED}","session key":"${REDACTED}"}`,
    )
    expect(redact('api key: my-api-key\nprivate key=my-priv-key')).toBe(
      `api key: ${REDACTED}\nprivate key=${REDACTED}`,
    )

    // Non-secret lookalikes and Kettu's own session identifiers stay intact.
    const preserved = JSON.stringify({
      author: 'Alice',
      authors: 'Alice, Bob',
      authMode: 'oauth',
      auth_mode: 'apikey',
      authMethod: 'oauth',
      sessionCount: 5,
      session_count: '5',
      sessionId: 'sess-kettu-123',
      session_id: 'sess-claude-456',
      sessionIds: ['sess-1', 'sess-2'],
      acpSessionId: 'acp-789',
      parentSessionId: 'parent-001',
      'sh.kettu/parent-session': 'parent-001',
      'opencode/child-session': 'child-002',
      'terminal-auth': 'enabled',
    })
    expect(redact(preserved)).toBe(preserved)

    // Trailing unquoted auth:/session: inside JSON strings keep JSON valid.
    for (const record of [
      '{"message":"missing auth:","level":"warn"}',
      '{"message":"missing session:","level":"warn"}',
      '{"message":"Cookie: ","level":"warn"}',
    ]) {
      expect(redact(record)).toBe(record)
      expect(() => JSON.parse(redact(record))).not.toThrow()
    }
  })

  it('keeps prose error messages with "... session:" and "... auth:" intact', () => {
    const proseMessages = [
      'Could not prepare a codex session: ENOENT: no such file or directory',
      'Could not refresh the Codex token during account/read, falling back to cached auth: EACCES: permission denied',
      "Could not delete a step's session: EBUSY",
      'Could not prepare a user session: ENOENT',
      'Could not read cached api auth: ETIMEDOUT',
    ]
    for (const message of proseMessages) {
      expect(redact(message)).toBe(message)
      const record = JSON.stringify({ level: 'warn', message })
      expect(redact(record)).toBe(record)
    }
  })

  it('masks string arrays under secret-like names while preserving primitives and JSON structure', () => {
    const compact = JSON.stringify({
      tokens: ['abc123456789', 'def123456789'],
      'x-api-key': ['key-value-1', 42, true, false, null, 'key-value-2'],
      session: ['sess-value-1'],
      auth: ['auth-value-1', 'Bearer tok123456789'],
      Authorization: ['Basic dXNlcjpwYXNz', 'Custom scheme-secret', 7],
      counts: [1, 2, 3],
      tokenCounts: [100, 200, true, false, null],
    })
    const redactedCompact = redact(compact)
    expect(JSON.parse(redactedCompact)).toEqual({
      tokens: [REDACTED, REDACTED],
      'x-api-key': [REDACTED, 42, true, false, null, REDACTED],
      session: [REDACTED],
      auth: [REDACTED, `Bearer ${REDACTED}`],
      Authorization: [`Basic ${REDACTED}`, REDACTED, 7],
      counts: [1, 2, 3],
      tokenCounts: [100, 200, true, false, null],
    })

    // Nested arrays and pretty-printed multiline arrays preserve structure and primitives.
    const nestedPretty = JSON.stringify(
      {
        tokens: [
          ['abc123456789', 10, true],
          [false, null, ['deep-secret-val']],
        ],
        auth: { token: 'nested-obj-secret', mode: 'oauth' },
        Authorization: ['raw-auth-secret', ['Bearer tok987654321']],
        credentials: [{ api_key: 'obj-in-arr-secret', label: 'visible' }],
      },
      null,
      2,
    )
    expect(JSON.parse(redact(nestedPretty))).toEqual({
      tokens: [
        [REDACTED, 10, true],
        [false, null, [REDACTED]],
      ],
      auth: { token: REDACTED, mode: 'oauth' },
      Authorization: [REDACTED, [`Bearer ${REDACTED}`]],
      credentials: [{ api_key: REDACTED, label: 'visible' }],
    })

    // Escaped JSON (both compact and pretty-printed) masks array strings without breaking JSON.
    for (const space of [undefined, 2]) {
      const escaped = JSON.stringify({
        level: 'info',
        message: JSON.stringify(
          {
            tokens: ['esc-tok-1', 5, true, ['esc-tok-2']],
            'x-api-key': ['esc-key-1'],
            session: ['esc-sess-1'],
            auth: ['esc-auth-1', 'Bearer esc-bearer-1234'],
            Authorization: ['esc-header-1'],
          },
          null,
          space,
        ),
      })
      const outer = JSON.parse(redact(escaped)) as { level: string; message: string }
      expect(outer.level).toBe('info')
      expect(JSON.parse(outer.message)).toEqual({
        tokens: [REDACTED, 5, true, [REDACTED]],
        'x-api-key': [REDACTED],
        session: [REDACTED],
        auth: [REDACTED, `Bearer ${REDACTED}`],
        Authorization: [REDACTED],
      })
    }
  })

  it('masks bare pass only as a whole key name with string values', () => {
    expect(redact('{"pass":"hunter2hunter2"}')).toBe(`{"pass":"${REDACTED}"}`)
    expect(redact('{"pass":["hunter2a","hunter2b",12,true]}')).toBe(
      `{"pass":["${REDACTED}","${REDACTED}",12,true]}`,
    )
    expect(redact('pass=hunter2hunter2 other=ok')).toBe(`pass=${REDACTED} other=ok`)
    expect(redact('pass: hunter2hunter2\nother: ok')).toBe(`pass: ${REDACTED}\nother: ok`)

    const escapedPass = JSON.stringify({
      message: JSON.stringify({ pass: 'hunter2hunter2', passCount: '12', bypass: 'yes' }),
    })
    expect(JSON.parse((JSON.parse(redact(escapedPass)) as { message: string }).message)).toEqual({
      pass: REDACTED,
      passCount: '12',
      bypass: 'yes',
    })

    // Non-string values and lookalike key names stay intact.
    const preserved = [
      '{"pass":12,"passCount":"5","pass_count":"5","bypass":"enabled","compass":"north"}',
      'pass: 12',
      'pass=12',
      'pass: true',
      'passCount=secretlike bypass=secretlike',
      'all tests pass: ok',
      '{"message":"missing pass:","level":"warn"}',
    ]
    for (const sample of preserved) {
      expect(redact(sample)).toBe(sample)
    }
  })

  it('masks passphrase, passcode, and secret key fields across styles while preserving safe lookalikes and paths', () => {
    const jsonSecrets = JSON.stringify({
      passphrase: 'my secret passphrase',
      pass_phrase: 'snake-pass-phrase',
      'pass-phrase': 'kebab-pass-phrase',
      'pass phrase': 'spaced-pass-phrase',
      passcode: '482910',
      numericPasscode: 482910,
      pass_code: '654321',
      'pass-code': '112233',
      'pass code': '998877',
      signingKey: 'sign-secret-val',
      signing_key: 'sign-snake-val',
      'signing-key': 'sign-kebab-val',
      'signing key': 'sign-spaced-val',
      jwtSigningKey: 'jwt-sign-secret',
      encryptionKey: 'enc-secret-val',
      encryption_key: 'enc-snake-val',
      'encryption-key': 'enc-kebab-val',
      'encryption key': 'enc-spaced-val',
      decryptionKey: 'dec-secret-val',
      masterKey: 'master-secret-val',
      masterKeyBase64: 'YWJjZGVmZ2hpamtsbW5vcA==',
      master_key: 'master-snake-val',
      'master-key': 'master-kebab-val',
      'master key': 'master-spaced-val',
      sshKey: 'ssh-secret-material',
      ssh_key: 'ssh-snake-material',
      'ssh-key': 'ssh-kebab-material',
      'ssh key': 'ssh-spaced-material',
      sshKeys: ['ssh-arr-1', 'ssh-arr-2'],
    })
    const redactedJson = redact(jsonSecrets)
    expect(JSON.parse(redactedJson)).toEqual({
      passphrase: REDACTED,
      pass_phrase: REDACTED,
      'pass-phrase': REDACTED,
      'pass phrase': REDACTED,
      passcode: REDACTED,
      numericPasscode: REDACTED,
      pass_code: REDACTED,
      'pass-code': REDACTED,
      'pass code': REDACTED,
      signingKey: REDACTED,
      signing_key: REDACTED,
      'signing-key': REDACTED,
      'signing key': REDACTED,
      jwtSigningKey: REDACTED,
      encryptionKey: REDACTED,
      encryption_key: REDACTED,
      'encryption-key': REDACTED,
      'encryption key': REDACTED,
      decryptionKey: REDACTED,
      masterKey: REDACTED,
      masterKeyBase64: REDACTED,
      master_key: REDACTED,
      'master-key': REDACTED,
      'master key': REDACTED,
      sshKey: REDACTED,
      ssh_key: REDACTED,
      'ssh-key': REDACTED,
      'ssh key': REDACTED,
      sshKeys: [REDACTED, REDACTED],
    })

    // Escaped nested JSON keeps outer and inner JSON valid while masking all forms.
    const nested = JSON.stringify({
      level: 'info',
      message: JSON.stringify({
        passphrase: 'nested phrase',
        passcode: 482910,
        signingKey: 'nested-sign',
        encryption_key: 'nested-enc',
        master_key: 'nested-master',
        'ssh-key': 'nested-ssh',
      }),
    })
    const outer = JSON.parse(redact(nested)) as { level: string; message: string }
    expect(outer.level).toBe('info')
    expect(JSON.parse(outer.message)).toEqual({
      passphrase: REDACTED,
      passcode: REDACTED,
      signingKey: REDACTED,
      encryption_key: REDACTED,
      master_key: REDACTED,
      'ssh-key': REDACTED,
    })

    // key=value and key: value forms.
    expect(redact('passphrase=alpha-beta passcode=482910 other=ok')).toBe(
      `passphrase=${REDACTED} passcode=${REDACTED} other=ok`,
    )
    expect(redact('signingKey=s1 encryption_key=e1 master-key=m1 ssh_key=k1 other=ok')).toBe(
      `signingKey=${REDACTED} encryption_key=${REDACTED} master-key=${REDACTED} ssh_key=${REDACTED} other=ok`,
    )
    expect(redact('signing key: s1\nencryption key=e1\nmaster key: m1\nssh key=k1')).toBe(
      `signing key: ${REDACTED}\nencryption key=${REDACTED}\nmaster key: ${REDACTED}\nssh key=${REDACTED}`,
    )

    // Non-secret lookalikes, public/host keys, and key path fields stay intact.
    const preserved = JSON.stringify({
      monkey: 'banana',
      keyboard: 'qwerty',
      keyCount: '4',
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA',
      public_key: 'pk-value',
      hostKey: 'SHA256:abcdef1234567890',
      host_key: 'SHA256:fedcba0987654321',
      sshHostKey: 'SHA256:1122334455667788',
      sshKeyPath: '/etc/ssh/id_ed25519',
      ssh_key_path: '/etc/ssh/id_ed25519',
      'ssh-key-path': '/etc/ssh/id_ed25519',
      'ssh key path': '/etc/ssh/id_ed25519',
      sshKeyFile: '/etc/ssh/id_ed25519',
      sshKeyFilePath: '/etc/ssh/id_ed25519',
      signingKeyPath: '/etc/keys/sign.pem',
      encryptionKeyPath: '/etc/keys/enc.key',
      masterKeyPath: '/etc/keys/master.key',
      sshKeyFingerprint: 'SHA256:fingerprint123',
      designingKey: 'layout-v1',
      assigningKey: 'slot-1',
      passcodeRetries: 3,
      passcode: null,
    })
    expect(redact(preserved)).toBe(preserved)
    expect(
      redact('monkey=banana keyboard=qwerty keyCount=4 publicKey=pk1 hostKey=SHA256:abc'),
    ).toBe('monkey=banana keyboard=qwerty keyCount=4 publicKey=pk1 hostKey=SHA256:abc')
    expect(redact('{"sshKeyPath":"/Users/ann/.ssh/id_ed25519"}')).toBe(
      '{"sshKeyPath":"~/.ssh/id_ed25519"}',
    )
  })

  it('redacts 1 MB lines in linear time without catastrophic backtracking', () => {
    const oneMb = 1024 * 1024
    const oneMbInputs = [
      'a-'.repeat(oneMb / 2),
      `${'a-'.repeat(oneMb / 2)} curl -xhttp://user:pw12345@proxy:8080`,
      'token-'.repeat(Math.ceil(oneMb / 6)),
      'cookie-'.repeat(Math.ceil(oneMb / 7)),
      'passphrase-'.repeat(Math.ceil(oneMb / 11)),
      'encryption-'.repeat(Math.ceil(oneMb / 11)),
      'sshKeyPath-'.repeat(Math.ceil(oneMb / 11)),
      'eyJaaaaaaaaaa-'.repeat(Math.ceil(oneMb / 14)),
      'http://a:'.repeat(Math.ceil(oneMb / 9)),
      `{"tokens":${'['.repeat(oneMb)}`,
      `{"tokens":[${'"abc123456789",'.repeat(70_000)}"end"]}`,
    ]
    const started = performance.now()
    for (const line of oneMbInputs) {
      expect(line.length).toBeGreaterThanOrEqual(oneMb)
      const out = redact(line)
      if (line.includes('"abc123456789"')) {
        expect(out).not.toContain('abc123456789')
      }
      if (line.includes('pw12345')) {
        expect(out).not.toContain('pw12345')
      }
    }
    const longJwtPrefix = `${'eyJaaaaaaaaaa-'.repeat(5000)}.eyJaaaaaaaaaa.tail12345678`
    expect(redact(longJwtPrefix)).toContain(REDACTED)
    expect(performance.now() - started).toBeLessThan(1500)
  })
})
