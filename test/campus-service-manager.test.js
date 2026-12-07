import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'

import { createCampusServiceManager } from '../src/campus-service-manager.js'
import { createCampusClient } from '../src/campus-client.js'
import { EitError } from '../src/errors.js'
import { jsonResponse, mockFetch, settingsFor } from './support.js'

const ROOT = 'C:\\plugin-root'

/** A fake child process: kill() records the call and emits `exit` like Node. */
function fakeChild() {
  const child = new EventEmitter()
  child.killCount = 0
  child.kill = () => {
    child.killCount += 1
    child.emit('exit', null, 'SIGTERM')
    return true
  }
  return child
}

function spawnMock(onSpawn) {
  const calls = []
  const spawnImpl = (exe, args, options) => {
    const child = fakeChild()
    calls.push({ exe, args, options, child })
    if (onSpawn) onSpawn(child, calls.length - 1)
    return child
  }
  return { spawnImpl, calls }
}

/** The exact identity payload the real campus service's health returns. */
const HEALTH_OK = { status: 'ok', service: 'eit-campus-agent', version: '0.1.0', chat: false }

/** Health is unhealthy until `state.spawned` flips, then healthy. */
function healthFetch(state, taskHandler) {
  return mockFetch((call) => {
    if (call.url.pathname === '/api/v1/health') {
      if (!state.spawned) throw new Error('connect ECONNREFUSED')
      return jsonResponse(HEALTH_OK)
    }
    if (taskHandler) return taskHandler(call)
    throw new Error(`unexpected request ${call.url.pathname}`)
  })
}

function managerWith({ settings, fetchImpl, spawnImpl, existsImpl = () => true, ...rest }) {
  return createCampusServiceManager({
    settings: settings ?? settingsFor(),
    packageRoot: ROOT,
    fetchImpl,
    spawnImpl,
    existsImpl,
    platform: 'win32',
    startTimeoutMs: 200,
    pollIntervalMs: 5,
    healthTimeoutMs: 50,
    ...rest,
  })
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('a healthy external service is used as-is: no spawn, no kill', async () => {
  const mock = mockFetch((call) => {
    assert.equal(call.url.pathname, '/api/v1/health')
    return jsonResponse(HEALTH_OK)
  })
  const spawn = spawnMock()
  const existsCalls = []
  const manager = managerWith({
    fetchImpl: mock.fetchImpl,
    spawnImpl: spawn.spawnImpl,
    existsImpl: (path) => {
      existsCalls.push(path)
      return true
    },
  })
  const result = await manager.run(async () => ({ ok: true }))
  assert.deepEqual(result, { ok: true })
  assert.equal(spawn.calls.length, 0)
  assert.equal(existsCalls.length, 0)
  assert.equal(mock.calls.length, 1)
  assert.equal(mock.calls[0].url.pathname, '/api/v1/health')
  await manager.dispose()
})

test('an unhealthy loopback service is spawned, then killed after the task', async () => {
  const state = { spawned: false }
  const mock = healthFetch(state)
  const spawn = spawnMock(() => {
    state.spawned = true
  })
  const manager = managerWith({ fetchImpl: mock.fetchImpl, spawnImpl: spawn.spawnImpl })
  const result = await manager.run(async () => 'done')
  assert.equal(result, 'done')
  assert.equal(spawn.calls.length, 1)
  const call = spawn.calls[0]
  assert.ok(call.exe.endsWith(join('.venv', 'Scripts', 'python.exe')), call.exe)
  assert.ok(call.exe.startsWith(join(ROOT, 'campus-agent')), call.exe)
  assert.deepEqual(call.args, ['-m', 'eit_campus', '--host', '127.0.0.1', '--port', '8790'])
  assert.equal(call.options.cwd, join(ROOT, 'campus-agent'))
  assert.equal(call.options.windowsHide, true)
  assert.equal(call.options.shell, false)
  assert.equal(call.options.stdio, 'ignore')
  assert.equal(call.child.killCount, 1)
  // One failed probe before spawn, one successful probe after.
  assert.equal(mock.calls.length, 2)
  await manager.dispose()
})

test('host and port come from campusApiUrl, and non-Windows uses .venv/bin/python', async () => {
  const state = { spawned: false }
  const mock = healthFetch(state)
  const spawn = spawnMock(() => {
    state.spawned = true
  })
  const manager = managerWith({
    settings: settingsFor({ campusApiUrl: 'http://localhost:9999' }),
    fetchImpl: mock.fetchImpl,
    spawnImpl: spawn.spawnImpl,
    platform: 'linux',
  })
  await manager.run(async () => 1)
  assert.deepEqual(spawn.calls[0].args, ['-m', 'eit_campus', '--host', 'localhost', '--port', '9999'])
  assert.ok(spawn.calls[0].exe.endsWith(join('.venv', 'bin', 'python')), spawn.calls[0].exe)
  await manager.dispose()
})

test('a failing task still kills the owned child, with no retry of the call', async () => {
  const state = { spawned: false }
  const mock = healthFetch(state)
  const spawn = spawnMock(() => {
    state.spawned = true
  })
  const manager = managerWith({ fetchImpl: mock.fetchImpl, spawnImpl: spawn.spawnImpl })
  let taskRuns = 0
  await assert.rejects(
    manager.run(async () => {
      taskRuns += 1
      throw new Error('boom')
    }),
    /boom/,
  )
  assert.equal(taskRuns, 1)
  assert.equal(spawn.calls.length, 1)
  assert.equal(spawn.calls[0].child.killCount, 1)
  await manager.dispose()
})

test('start timeout kills the child and reports once without retrying', async () => {
  const mock = mockFetch(() => {
    throw new Error('connect ECONNREFUSED')
  })
  const spawn = spawnMock()
  const manager = managerWith({
    fetchImpl: mock.fetchImpl,
    spawnImpl: spawn.spawnImpl,
    startTimeoutMs: 60,
    pollIntervalMs: 5,
  })
  await assert.rejects(manager.run(async () => 'never'), (error) => {
    assert.equal(error.code, 'campus_start_timeout')
    assert.match(error.message, /启动超时/)
    assert.match(error.message, /未自动重试/)
    return true
  })
  assert.equal(spawn.calls.length, 1)
  assert.equal(spawn.calls[0].child.killCount, 1)
  await manager.dispose()
})

test('concurrent runs are serialized: never two live children at once', async () => {
  let active = 0
  let maxActive = 0
  const mock = mockFetch((call) => {
    assert.equal(call.url.pathname, '/api/v1/health')
    if (active === 0) throw new Error('connect ECONNREFUSED')
    return jsonResponse(HEALTH_OK)
  })
  const spawn = spawnMock((child) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    child.on('exit', () => {
      active -= 1
    })
  })
  const manager = managerWith({ fetchImpl: mock.fetchImpl, spawnImpl: spawn.spawnImpl })
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const order = []
  const first = manager.run(async () => {
    order.push('first')
    await gate
    return 1
  })
  const second = manager.run(async () => {
    order.push('second')
    return 2
  })
  while (order.length === 0) await delay(2)
  // The first task is still running: the second run must not have spawned.
  assert.equal(spawn.calls.length, 1)
  assert.deepEqual(order, ['first'])
  release()
  assert.deepEqual(await Promise.all([first, second]), [1, 2])
  assert.deepEqual(order, ['first', 'second'])
  assert.equal(maxActive, 1)
  assert.equal(spawn.calls.length, 2)
  for (const call of spawn.calls) assert.equal(call.child.killCount, 1)
  await manager.dispose()
})

test('dispose kills a child still starting up and rejects later runs', async () => {
  const mock = mockFetch(() => {
    throw new Error('connect ECONNREFUSED')
  })
  const spawn = spawnMock()
  const manager = managerWith({
    fetchImpl: mock.fetchImpl,
    spawnImpl: spawn.spawnImpl,
    startTimeoutMs: 5000,
  })
  const pending = manager.run(async () => 'never')
  while (spawn.calls.length === 0) await delay(2)
  const disposed = manager.dispose()
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, 'campus_start_failed')
    return true
  })
  await disposed
  assert.equal(spawn.calls[0].child.killCount, 1)
  await assert.rejects(manager.run(async () => 'later'), (error) => {
    assert.equal(error.code, 'invalid_state')
    assert.match(error.message, /已关闭/)
    return true
  })
  assert.equal(spawn.calls.length, 1)
})

test('dispose after a finished run does not kill anything twice', async () => {
  const state = { spawned: false }
  const mock = healthFetch(state)
  const spawn = spawnMock(() => {
    state.spawned = true
  })
  const manager = managerWith({ fetchImpl: mock.fetchImpl, spawnImpl: spawn.spawnImpl })
  await manager.run(async () => 1)
  await manager.dispose()
  await manager.dispose()
  assert.equal(spawn.calls[0].child.killCount, 1)
})

test('a 200 from a different service is not healthy: start logic runs, task does not', async () => {
  for (const impostor of [
    { status: 'ok', service: 'something-else', chat: false },
    { status: 'ok', service: 'eit-campus-agent', chat: true },
    { status: 'ok' },
  ]) {
    const mock = mockFetch(() => jsonResponse(impostor))
    const spawn = spawnMock()
    const manager = managerWith({
      fetchImpl: mock.fetchImpl,
      spawnImpl: spawn.spawnImpl,
      startTimeoutMs: 60,
      pollIntervalMs: 5,
    })
    let taskRuns = 0
    await assert.rejects(
      manager.run(async () => {
        taskRuns += 1
        return 'never'
      }),
      (error) => {
        assert.equal(error.code, 'campus_start_timeout')
        return true
      },
    )
    assert.equal(taskRuns, 0)
    assert.equal(spawn.calls.length, 1)
    assert.equal(spawn.calls[0].child.killCount, 1)
    await manager.dispose()
  }
})

test('a remote https URL is never spawned even when unhealthy', async () => {
  const mock = mockFetch(() => {
    throw new Error('connect ECONNREFUSED')
  })
  const spawn = spawnMock()
  const existsCalls = []
  const manager = managerWith({
    settings: settingsFor({ campusApiUrl: 'https://campus.example.edu/agent' }),
    fetchImpl: mock.fetchImpl,
    spawnImpl: spawn.spawnImpl,
    existsImpl: (path) => {
      existsCalls.push(path)
      return true
    },
  })
  const result = await manager.run(async () => 'remote-task')
  assert.equal(result, 'remote-task')
  assert.equal(spawn.calls.length, 0)
  assert.equal(existsCalls.length, 0)
  await manager.dispose()
})

test('a missing executable gives a Chinese install hint and never installs', async () => {
  const mock = mockFetch(() => {
    throw new Error('connect ECONNREFUSED')
  })
  const spawn = spawnMock()
  const manager = managerWith({
    fetchImpl: mock.fetchImpl,
    spawnImpl: spawn.spawnImpl,
    existsImpl: () => false,
  })
  await assert.rejects(manager.run(async () => 'never'), (error) => {
    assert.equal(error.code, 'campus_not_installed')
    assert.match(error.message, /未找到/)
    assert.match(error.message, /python -m venv \.venv/)
    assert.match(error.message, /pip install -e \./)
    assert.match(error.message, /不会自动安装/)
    return true
  })
  assert.equal(spawn.calls.length, 0)
  await manager.dispose()
})

test('campusAutoStart=false keeps the original direct behavior: no probe, no spawn', async () => {
  const mock = mockFetch(() => {
    throw new Error('must not be called')
  })
  const spawn = spawnMock()
  const manager = managerWith({
    settings: settingsFor({ campusAutoStart: false }),
    fetchImpl: mock.fetchImpl,
    spawnImpl: spawn.spawnImpl,
  })
  assert.equal(await manager.run(async () => 42), 42)
  assert.equal(mock.calls.length, 0)
  assert.equal(spawn.calls.length, 0)
  await manager.dispose()
})

test('a synchronous spawn failure is reported once as campus_start_failed', async () => {
  const mock = mockFetch(() => {
    throw new Error('connect ECONNREFUSED')
  })
  const manager = managerWith({
    fetchImpl: mock.fetchImpl,
    spawnImpl: () => {
      throw new Error('spawn ENOENT')
    },
  })
  await assert.rejects(manager.run(async () => 'never'), (error) => {
    assert.equal(error.code, 'campus_start_failed')
    assert.match(error.message, /spawn ENOENT/)
    return true
  })
  await manager.dispose()
})

test('a child that exits during startup fails fast and is still cleaned up', async () => {
  const mock = mockFetch(() => {
    throw new Error('connect ECONNREFUSED')
  })
  const spawn = spawnMock((child) => {
    setTimeout(() => child.emit('exit', 2, null), 5)
  })
  const manager = managerWith({
    fetchImpl: mock.fetchImpl,
    spawnImpl: spawn.spawnImpl,
    startTimeoutMs: 5000,
  })
  await assert.rejects(manager.run(async () => 'never'), (error) => {
    assert.equal(error.code, 'campus_start_failed')
    assert.match(error.message, /提前退出/)
    return true
  })
  assert.equal(spawn.calls[0].child.killCount, 1)
  await manager.dispose()
})

test('the campus client routes GET and POST through serviceManager.run', async () => {
  const runs = []
  const serviceManager = {
    run: async (task) => {
      runs.push('run')
      return task()
    },
  }
  const mock = mockFetch(() => jsonResponse({ actionId: 'a1', status: 'pending' }))
  const client = createCampusClient({ settings: settingsFor(), fetchImpl: mock.fetchImpl, serviceManager })
  await client.getAction('a1')
  await client.confirmAction('a1')
  assert.equal(runs.length, 2)
  assert.equal(mock.calls.length, 2)
  assert.equal(mock.calls[0].init.method, 'GET')
  assert.equal(mock.calls[1].init.method, 'POST')
})

test('manager errors pass through the campus client translation untouched', async () => {
  const hint = '未找到校园工具服务的 Python 解释器。请先在 campus-agent 目录手动安装：python -m venv .venv；插件不会自动安装。'
  const serviceManager = {
    run: async () => {
      throw new EitError('campus_not_installed', hint)
    },
  }
  const mock = mockFetch(() => jsonResponse({}))
  const client = createCampusClient({ settings: settingsFor(), fetchImpl: mock.fetchImpl, serviceManager })
  await assert.rejects(client.slots({ venue: '羽毛球馆', day: '2026-12-08' }), (error) => {
    assert.equal(error.code, 'campus_not_installed')
    assert.equal(error.message, hint)
    return true
  })
  assert.equal(mock.calls.length, 0)
})

test('client plus real manager: a healthy service answers without any spawn', async () => {
  const mock = mockFetch((call) => {
    if (call.url.pathname === '/api/v1/health') return jsonResponse(HEALTH_OK)
    return jsonResponse({ venues: [] })
  })
  const spawn = spawnMock()
  const manager = managerWith({ fetchImpl: mock.fetchImpl, spawnImpl: spawn.spawnImpl })
  const client = createCampusClient({ settings: settingsFor(), fetchImpl: mock.fetchImpl, serviceManager: manager })
  const value = await client.slots({ venue: '羽毛球馆', day: '2026-12-08' })
  assert.deepEqual(value, { venues: [] })
  assert.equal(spawn.calls.length, 0)
  assert.equal(mock.calls.length, 2)
  assert.equal(mock.calls[1].url.pathname, '/api/v1/venue/slots')
  await manager.dispose()
})

test('invalid manager options are rejected up front', () => {
  assert.throws(() => createCampusServiceManager({ packageRoot: ROOT }), /campusApiUrl/)
  assert.throws(
    () => createCampusServiceManager({ settings: settingsFor(), packageRoot: '' }),
    /packageRoot/,
  )
})