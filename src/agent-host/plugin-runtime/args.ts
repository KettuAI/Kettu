// Checking the arguments of a plugin's call, which come from an untrusted script. Each error says
// in plain English what the author has to pass. The checks are the plugin API package's own, so its
// test harness refuses what Kettu does.

export * from '../../../packages/plugin-api/checks.mjs'

export type Args = Record<string, unknown>
