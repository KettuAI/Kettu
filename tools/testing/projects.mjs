// @ts-check
// Shared Vitest project membership used by both vitest.config.mts and tools/lint/test-hygiene.mjs.

/**
 * Heavy tests that start a full AgentHost, real git/child processes, file watchers, QuickJS
 * engines, or encrypted network servers. Keep them isolated in forked processes so they cannot
 * interfere with worker threads or leak process-level state.
 */
export const INTEGRATION_TESTS = [
  'src/agent-host/integration/**/*.test.ts',
  'src/agent-host/bots/**/*.test.ts',
  'src/agent-host/sessions.test.ts',
  'src/agent-host/files.test.ts',
  'src/agent-host/files-watch.test.ts',
  'src/agent-host/git/push-tags.test.ts',
  'src/agent-host/git/graph.test.ts',
  'src/agent-host/session-router/router.test.ts',
  'src/agent-host/acp/agy-commands.test.ts',
  'src/agent-host/acp/agy-subagents.test.ts',
  'src/agent-host/acp/agy-subagent-memory.test.ts',
  'src/agent-host/acp/agy-waiting-background.test.ts',
  'src/agent-host/acp/antigravity.test.ts',
  'src/agent-host/claude/connection.test.ts',
  'src/agent-host/codex/connection.test.ts',
  'src/agent-host/opencode/connection.test.ts',
  'src/agent-host/pi/connection.test.ts',
  'src/agent-host/cline/connection.test.ts',
  'src/agent-host/dsh/connection.test.ts',
  'src/agent-host/memory/delivery.test.ts',
  'src/agent-host/threads/checkpoint.test.ts',
  'src/agent-host/workflow/cross-host.test.ts',
  'src/agent-host/workflow/task-completion-delivery.test.ts',
  'src/agent-host/worktrees/**/*.test.ts',
  'src/agent-host/plugin-runtime/**/*.test.ts',
  'src/agent-host/ssh/ssh.test.ts',
  'src/plugin-host/**/*.test.ts',
  'src/remote-host/**/*.test.ts',
  'src/daemon/**/*.test.ts',
  'src/device-host/**/*.test.ts',
  'src/terminal-host/**/*.test.ts',
]

/**
 * Unit tests that mutate module mocks (`vi.mock` / `vi.resetModules`), globals (`vi.stubGlobal`),
 * or `process.env`. Run them in isolated worker threads so the fast `unit` pool stays non-isolated
 * (`isolate: false`) without cross-file state leaks.
 */
export const ISOLATED_UNIT_TESTS = [
  'src/agent-host/claude/claude-root-sandbox.test.ts',
  'src/agent-host/marketplace/bundles.test.ts',
  'src/agent-host/mcp-router/router.test.ts',
  'src/agent-host/pi/extension.test.ts',
  'src/agent-host/process-tree.test.ts',
  'src/agent-host/search/index-without-fts.test.ts',
  'src/agent-host/sqlite.test.ts',
  'src/main/account/refresh.test.ts',
  'src/main/app-log.test.ts',
  'src/main/browser/extension.test.ts',
  'src/main/browser/external.test.ts',
  'src/main/browser/views.test.ts',
  'src/main/computer-use.test.ts',
  'src/main/host-admin-diagnostics.test.ts',
  'src/main/ipc.test.ts',
  'src/main/open-file.test.ts',
  'src/main/quit.test.ts',
  'src/main/remote-update-flow.test.ts',
  'src/main/update-provider.test.ts',
  'src/main/update-resume.test.ts',
  'src/main/updater-shutdown.test.ts',
  'src/main/updater-stall.test.ts',
  'src/main/window.test.ts',
  'src/preload/tray.test.ts',
  'src/renderer/src/lib/host-platform.test.ts',
  'src/renderer/src/stores/artifacts-isolation.test.ts',
  'src/renderer/src/stores/files.test.ts',
  'src/renderer/src/stores/fleet-updates.test.ts',
  'src/renderer/src/stores/git.test.ts',
  'src/renderer/src/stores/sidebar-pages-state.test.ts',
  'src/renderer/src/stores/threads.test.ts',
  'src/renderer/src/stores/web-previews.test.ts',
  'src/renderer/src/stores/workflow-choice.test.ts',
  'src/renderer/src/web/hosted/hosts.test.ts',
  'src/renderer/src/web/relay/start.test.ts',
  'src/renderer/src/web/sandbox-html.test.ts',
  'src/shared/artifact-runtime/runtime.test.ts',
  'src/shared/log/debug-inspector.test.ts',
  'src/shared/log/requests.test.ts',
  'src/shared/remote/noise.test.ts',
]
