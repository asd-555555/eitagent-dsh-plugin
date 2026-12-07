// Opt-in diagnostic: exercise the plugin's on-demand manager once and keep the
// spawned service's stderr. Read-only; never prepares or confirms a booking.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

import { normalizeConfig } from '../src/config.js'
import { createCampusClient } from '../src/campus-client.js'
import { createCampusServiceManager } from '../src/campus-service-manager.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const settings = normalizeConfig({ campusApiUrl: 'http://127.0.0.1:8790', campusAutoStart: true })
let stderr = ''
const spawnImpl = (command, args, options) => {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'ignore', 'pipe'] })
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  return child
}
const manager = createCampusServiceManager({ settings, packageRoot, spawnImpl })
const campusClient = createCampusClient({ settings, fetchImpl: globalThis.fetch, serviceManager: manager })
try {
  const result = await campusClient.availability({
    sport: '羽毛球', day: '2026-12-08', start: '', until: '', venue: '', location: '', ground: '', court: '', include_schedule: false,
  })
  console.log(JSON.stringify({ ok: true, groups: result.availability?.length ?? 0, unverified: result.unverified?.length ?? 0, stderr }, null, 2))
} catch (error) {
  console.log(JSON.stringify({ ok: false, code: error.code, message: error.message, stderr }, null, 2))
} finally {
  await manager.dispose()
}
