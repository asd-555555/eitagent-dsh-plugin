import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { EitError } from './errors.js'
import { createRequester } from './http.js'
import { isRecord } from './safety.js'

/**
 * On-demand host for the local EIT Campus Agent.
 *
 * The campus service no longer has to stay resident. Each `run(task)` first
 * probes `GET /api/v1/health` through the shared bounded requester (no second
 * HTTP stack): a healthy service — whoever started it — is used as-is and is
 * never killed. Only when the service is unhealthy AND `campusApiUrl` is an
 * http loopback address does the manager spawn its own child from
 * `packageRoot/campus-agent/.venv`, wait for health, run the task, and kill
 * exactly that child in `finally`. Remote URLs are never spawned. A missing
 * interpreter produces a Chinese install hint; nothing is installed
 * automatically. Failures are reported once: no restart, no retry of the same
 * call. Concurrent `run`s are serialized so two calls never spawn two servers.
 */

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/i

/** Error codes that already carry a campus-specific, bounded Chinese message. */
export const CAMPUS_MANAGER_ERROR_CODES = Object.freeze([
  'campus_not_installed',
  'campus_start_failed',
  'campus_start_timeout',
])

/**
 * @param {{
 *   settings: Pick<import('./config.js').NexusSettings, 'campusApiUrl' | 'timeoutMs' | 'campusAutoStart'>,
 *   packageRoot: string,
 *   spawnImpl?: typeof import('node:child_process').spawn,
 *   fetchImpl?: typeof fetch,
 *   existsImpl?: (path: string) => boolean,
 *   platform?: string,
 *   startTimeoutMs?: number,
 *   pollIntervalMs?: number,
 *   healthTimeoutMs?: number,
 *   delayImpl?: (ms: number) => Promise<void>,
 * }} options
 * @returns {{run: (task: () => Promise<unknown>) => Promise<unknown>, dispose: () => Promise<void>}}
 */
export function createCampusServiceManager({
  settings,
  packageRoot,
  spawnImpl = nodeSpawn,
  fetchImpl = globalThis.fetch,
  existsImpl = existsSync,
  platform = process.platform,
  startTimeoutMs = 15000,
  pollIntervalMs = 250,
  healthTimeoutMs = 2000,
  delayImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  if (!settings || typeof settings.campusApiUrl !== 'string') {
    throw new EitError('invalid_config', '缺少 campusApiUrl，无法管理本地校园工具服务。')
  }
  if (typeof packageRoot !== 'string' || !packageRoot) {
    throw new EitError('invalid_config', '缺少 packageRoot，无法定位 campus-agent 目录。')
  }
  // DRY: the health probe reuses the shared requester (bounded body, timeout,
  // abort handling) instead of a second fetch wrapper.
  const requester = createRequester({
    settings: {
      get baseUrl() {
        return settings.campusApiUrl
      },
      get origin() {
        return new URL(settings.campusApiUrl).origin
      },
      get timeoutMs() {
        return healthTimeoutMs
      },
    },
    fetchImpl,
  })

  let queue = Promise.resolve()
  let ownedChild = null
  let disposed = false

  /**
   * One bounded health probe. A 200 alone is not enough: the payload must
   * identify the chat-free Campus Agent (`service === 'eit-campus-agent'` and
   * `chat === false`), so some other service on the port is never mistaken
   * for it. Any failure counts as "not healthy".
   */
  async function isHealthy() {
    try {
      const payload = await requester.json('/api/v1/health', { timeoutMs: healthTimeoutMs })
      return isRecord(payload) && payload.service === 'eit-campus-agent' && payload.chat === false
    } catch {
      return false
    }
  }

  /** Kill only the child this manager spawned; external services are untouched. */
  function killOwned() {
    const child = ownedChild
    ownedChild = null
    if (!child) return
    try {
      child.kill()
    } catch {
      /* already gone */
    }
  }

  function executablePath() {
    const relative = platform === 'win32' ? join('Scripts', 'python.exe') : join('bin', 'python')
    return join(packageRoot, 'campus-agent', '.venv', relative)
  }

  function startFailed(cause) {
    const detail = cause instanceof Error ? cause.message : String(cause ?? '')
    return new EitError(
      'campus_start_failed',
      `无法启动本地校园工具服务：${detail || '进程异常'}；未自动重试。`,
      { cause },
    )
  }

  /** Poll health until the deadline; fail fast when the child dies. */
  async function waitHealthy(state) {
    const deadline = Date.now() + startTimeoutMs
    for (;;) {
      if (state.error) throw startFailed(state.error)
      if (state.exited) throw startFailed(new Error('进程提前退出'))
      if (await isHealthy()) return
      if (Date.now() >= deadline) {
        throw new EitError(
          'campus_start_timeout',
          `本地校园工具服务启动超时（${startTimeoutMs} 毫秒），已停止本次调用，未自动重试。`,
        )
      }
      await delayImpl(pollIntervalMs)
    }
  }

  async function runExclusive(task) {
    if (disposed) throw new EitError('invalid_state', '校园服务管理器已关闭，无法执行校园请求。')
    // Opt-out keeps the original behavior: the caller owns service lifecycle.
    if (settings.campusAutoStart === false) return task()
    if (await isHealthy()) return task()

    const url = new URL(settings.campusApiUrl)
    // Remote (or non-http) services are never spawned by this plugin.
    if (url.protocol !== 'http:' || !LOOPBACK.test(url.hostname)) return task()

    const executable = executablePath()
    if (!existsImpl(executable)) {
      throw new EitError(
        'campus_not_installed',
        `未找到校园工具服务的 Python 解释器（${executable}）。请先在 campus-agent 目录手动安装：` +
          'python -m venv .venv，再用该虚拟环境执行 pip install -e .；插件不会自动安装。',
      )
    }
    if (disposed) throw new EitError('invalid_state', '校园服务管理器已关闭，无法执行校园请求。')
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const port = url.port || '80'
    let child
    try {
      child = spawnImpl(executable, ['-m', 'eit_campus', '--host', host, '--port', port], {
        cwd: join(packageRoot, 'campus-agent'),
        windowsHide: true,
        shell: false,
        stdio: 'ignore',
      })
    } catch (error) {
      throw startFailed(error)
    }
    ownedChild = child
    const state = { exited: false, error: null }
    if (typeof child.once === 'function') {
      child.once('exit', () => {
        state.exited = true
      })
      child.once('error', (error) => {
        state.error = error
      })
    }
    try {
      await waitHealthy(state)
      return await task()
    } finally {
      // Success, task failure, start failure: always clean up our own child.
      killOwned()
    }
  }

  return {
    /**
     * Run one task against the campus service, starting it on demand when
     * allowed. Calls are serialized: a second run waits for the first to
     * finish (and clean up) before it probes health, so no duplicate spawn.
     *
     * @param {() => Promise<unknown>} task
     */
    run(task) {
      if (typeof task !== 'function') {
        return Promise.reject(new EitError('invalid_arguments', 'run 需要一个任务函数。'))
      }
      const result = queue.then(() => runExclusive(task))
      queue = result.then(
        () => undefined,
        () => undefined,
      )
      return result
    },

    /** Stop accepting runs and kill any child this manager still owns. */
    async dispose() {
      disposed = true
      killOwned()
      await queue.catch(() => {})
    },
  }
}