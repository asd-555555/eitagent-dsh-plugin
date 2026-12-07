import { fileURLToPath } from 'node:url'
import { createLiveSettings } from './src/config.js'
import { createNexusClient } from './src/client.js'
import { createCampusClient } from './src/campus-client.js'
import { createCampusServiceManager } from './src/campus-service-manager.js'
import { buildToolDefinitions } from './src/tools/index.js'
import { registerBookingCommand } from './src/commands/booking.js'
import { bookingProjectionDefinition } from './src/projection.js'
import { registerEitNexusCheckRoute } from './src/remote.js'
import { registerEitNexusLoginRoute } from './src/campus-auth.js'

export { Config } from './src/config.js'

/** Public tools remain available in the minimal Host composition. */
export const inject = ['tools']

/**
 * Mount EIT Nexus tools plus the chat-free campus booking prepare tool, and in
 * a full Host the human booking command and its session projection (needed for
 * campus cards even when chat is disabled). No model-facing tool can confirm,
 * decline, or withdraw a booking.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {unknown} config
 */
export function apply(ctx, config) {
  const settings = createLiveSettings(config)
  if (!ctx || typeof ctx.tools?.register !== 'function') {
    throw new Error('eitagent-nexus 需要 DSH 的 tools 服务。')
  }
  const client = createNexusClient({ settings, fetchImpl: globalThis.fetch })
  // On-demand Campus Agent host: each campus call starts the local service
  // when needed and kills only the child it spawned. packageRoot is this
  // plugin's own directory, resolved from the module URL, never the cwd.
  const packageRoot = fileURLToPath(new URL('.', import.meta.url))
  const serviceManager = createCampusServiceManager({
    settings,
    packageRoot,
    fetchImpl: globalThis.fetch,
  })
  // Read-only campus venue client for the local Campus Agent. Its address is
  // read live from `campusApiUrl`, so changing it never needs a fiber restart.
  const campusClient = createCampusClient({ settings, fetchImpl: globalThis.fetch, serviceManager })
  const get = (name) => typeof ctx.get === 'function' ? ctx.get(name) : undefined
  const credentials = get('credentials')
  const context = { settings, client, campusClient, env: process.env, credentials }
  const hasEffects = typeof ctx.effect === 'function'
  if (hasEffects && typeof ctx.on === 'function') {
    ctx.on('loader/volatile-update', (paths) => {
      if (!paths.some((path) => path[0] === 'enableChat')) return
      // Tool/command/projection registration is structural. Other volatile
      // fields are read live; only the chat switch needs a fiber restart.
      queueMicrotask(async () => {
        try {
          await ctx.fiber.restart()
        } catch (error) {
          ctx.logger?.error?.(error)
        }
      })
    })
  }
  // The chat-free campus prepare tool is always registered, so the human card
  // command and its projection are needed even when enableChat is false.
  const commands = hasEffects ? get('commands') : undefined
  const sessionProjections = hasEffects ? get('sessionProjections') : undefined
  if (settings.enableChat && hasEffects && (!commands || typeof commands.register !== 'function')) {
    throw new Error('eitagent-nexus 开启聊天后需要 DSH 的 commands 服务。')
  }
  if (settings.enableChat && hasEffects && (!sessionProjections || typeof sessionProjections.register !== 'function')) {
    throw new Error('eitagent-nexus 开启聊天后需要 DSH 的 sessionProjections 服务。')
  }

  // DSH Connection authenticates these exact owner-only routes on Web/Electron.
  // Own their disposers in this fiber so hot reload always unloads old paths first.
  const mountRoutes = (scope) => {
    const connection = typeof scope.get === 'function' ? scope.get('connection') : undefined
    if (!connection || typeof connection.fetch?.register !== 'function') return undefined
    const register = () => {
      const disposers = [
        registerEitNexusCheckRoute(scope, context),
        registerEitNexusLoginRoute(scope, context),
      ].filter((dispose) => typeof dispose === 'function')
      return async () => {
        for (const dispose of disposers.reverse()) await dispose()
      }
    }
    return typeof scope.effect === 'function'
      ? scope.effect(register, 'eitagent-nexus: authenticated routes')
      : register()
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection'], mountRoutes)
  } else {
    mountRoutes(ctx)
  }

  const definitions = buildToolDefinitions(context)
  const register = () => {
    const disposers = []
    for (const definition of definitions) {
      const dispose = ctx.tools.register(definition)
      if (typeof dispose === 'function') disposers.push(dispose)
    }
    if (hasEffects && commands && typeof commands.register === 'function') {
      const dispose = registerBookingCommand({ commands }, context)
      if (typeof dispose === 'function') disposers.push(dispose)
    }
    // Unloading the plugin also cleans up any campus child this fiber owns.
    disposers.push(() => serviceManager.dispose())
    return () => {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch {
          /* already disposed */
        }
      }
    }
  }

  if (hasEffects) {
    ctx.effect(register, 'eitagent-nexus: tools and human command')
    if (sessionProjections && typeof sessionProjections.register === 'function') {
      ctx.effect(async () => {
        // Await the thenable registration; its own Cordis effect owns cleanup.
        await sessionProjections.register(bookingProjectionDefinition)
      }, 'eitagent-nexus: booking projection')
    }
    return undefined
  }
  return register()
}
