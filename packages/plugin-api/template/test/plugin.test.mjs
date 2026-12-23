import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { loadPlugin } from '@kettuai/plugin-api/testing'

const session = (id, state) => ({
  id,
  title: `Session ${id}`,
  project: '/project',
  agent: 'claude',
  state,
  doing: null,
  parentId: null,
  createdAt: 0,
  updatedAt: 0,
  archived: false,
})

test('lists the sessions that work', async () => {
  const plugin = loadPlugin(path.resolve(import.meta.dirname, '..'), {
    sessions: [session('a', 'running'), session('b', 'ready')],
  })
  const view = await plugin.hook('view.data', { view: 'sessions', params: {} })
  assert.deepEqual(
    view.rows.map((row) => row.id),
    ['a'],
  )
})
