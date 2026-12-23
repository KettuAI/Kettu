// Runs before every test file, in each Vitest project.
import { afterAll, aroundEach } from 'vitest'
import { guardNetwork, reportStrays } from './network-guard.mts'
import { waitLonger } from './wait-longer.mts'

waitLonger()

// Around the hooks too, and outermost: a file's own hooks register after this one.
aroundEach((runTest, { task }) =>
  guardNetwork(`"${task.name}" (${task.file.name})`, () => runTest()),
)
afterAll(reportStrays)
