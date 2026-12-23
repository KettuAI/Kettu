import { describe, expect, it } from 'vitest'
import { programEnv, withPluginEnv } from './program-env'

describe("a program's environment", () => {
  it('keeps what a terminal has and a program needs', () => {
    const user = {
      PATH: '/usr/local/bin:/usr/bin',
      HOME: '/Users/ada',
      USER: 'ada',
      SHELL: '/bin/zsh',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
      TMPDIR: '/tmp',
      TERM: 'xterm-256color',
      PWD: '/Users/ada/app',
      OLDPWD: '/Users/ada',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      XAUTHORITY: '/run/user/1000/Xauthority',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
      JAVA_HOME: '/opt/jdk',
      GOPATH: '/Users/ada/go',
      NODE_EXTRA_CA_CERTS: '/etc/ca.pem',
      SSL_CERT_FILE: '/etc/ca.pem',
      KEYBOARD: 'us',
      EDITOR: 'vim',
      NO_PROXY: 'localhost',
    }
    expect(programEnv(user)).toEqual(user)
  })

  it('drops every variable that is or may be a credential', () => {
    const secret = {
      // Kettu's own, and what it gives the agents it starts.
      KETTU_PROVIDER_KEY: 'x',
      KETTU_MCP_SECRET_ABC: 'x',
      KETTU_SESSION: 'x',
      ELECTRON_RUN_AS_NODE: '1',
      // Agents and providers.
      ANTHROPIC_API_KEY: 'x',
      ANTHROPIC_AUTH_TOKEN: 'x',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Api: x',
      CLAUDE_CODE_OAUTH_TOKEN: 'x',
      OPENAI_API_KEY: 'x',
      OPENCODE_CONFIG_CONTENT: '{}',
      GEMINI_API_KEY: 'x',
      GOOGLE_APPLICATION_CREDENTIALS: '/Users/ada/key.json',
      OTEL_EXPORTER_OTLP_HEADERS: 'x',
      // Everyone else.
      GITHUB_TOKEN: 'x',
      GH_TOKEN: 'x',
      GITLAB_PAT: 'x',
      AWS_ACCESS_KEY_ID: 'x',
      AWS_SECRET_ACCESS_KEY: 'x',
      AWS_SESSION_TOKEN: 'x',
      NPM_TOKEN: 'x',
      'npm_config_//registry.npmjs.org/:_authToken': 'x',
      DB_PASSWORD: 'x',
      DB_PASS: 'x',
      MYSQL_PWD: 'x',
      dbPassword: 'x',
      apiKey: 'x',
      SESSION_COOKIE: 'x',
      SENTRY_DSN: 'x',
      MY_JWT: 'x',
      SIGNING_KEY: 'x',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.extraheader',
      GIT_CONFIG_VALUE_0: 'x',
      GIT_CONFIG_PARAMETERS: 'x',
      // A plain name with a secret in it.
      DATABASE_URL: 'postgres://ada:hunter22@db.example.com/app',
      REGISTRY: 'https://abcdef0123@npm.example.com',
      HOOK: 'https://example.com/hook?token=abcdef0123456789',
      THING: 'sk-ant-api03-abcdefghij0123456789',
      OTHER: `ghp_${'a1'.repeat(18)}`,
    }
    expect(programEnv({ PATH: '/bin', ...secret })).toEqual({ PATH: '/bin' })
  })

  it('leaves a proxy its address and takes the sign-in out', () => {
    expect(
      programEnv({
        HTTPS_PROXY: 'http://ada:secret@proxy.example.com:8080',
        http_proxy: 'http://proxy.example.com:8080',
      }),
    ).toEqual({
      HTTPS_PROXY: 'http://proxy.example.com:8080',
      http_proxy: 'http://proxy.example.com:8080',
    })
  })

  it("puts the plugin's own over it, in any case on Windows", () => {
    expect(
      withPluginEnv({ Path: 'C:\\bin', A: '1' }, { PATH: 'D:\\', MY_TOKEN: 'x' }, 'win32'),
    ).toEqual({ A: '1', PATH: 'D:\\', MY_TOKEN: 'x' })
    expect(withPluginEnv({ Path: 'x' }, { PATH: 'y' }, 'linux')).toEqual({ Path: 'x', PATH: 'y' })
  })
})
