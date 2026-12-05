import { normalizeConfig } from './src/config.js'
import { createNexusClient } from './src/client.js'
import { buildToolDefinitions } from './src/tools/index.js'

/**
 * DSH resolves `tools` before calling this plugin, so registration can assume
 * the service is present.
 */
export const inject = ['tools']

/**
 * Mount the EIT Nexus tools.
 *
 * Configuration is validated by hand (the package has no runtime npm
 * dependencies): an invalid row throws from `apply`, which keeps the plugin
 * from activating with a half-usable base URL or a credential pasted into
 * config. Credentials themselves are read per call from the DSH credential
 * store or the configured environment variable.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {unknown} config
 */
export function apply(ctx, config) {
  const settings = normalizeConfig(config)
  if (!ctx || typeof ctx.tools?.register !== 'function') {
    throw new Error('eitagent-nexus 需要 DSH 的 tools 服务。')
  }
  const client = createNexusClient({ settings, fetchImpl: globalThis.fetch })
  // The credential service is optional. Direct `ctx.credentials` access is
  // forbidden without an inject declaration; `ctx.get` keeps public tools
  // available in minimal profiles and falls back to the environment in chat.
  const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : undefined
  const definitions = buildToolDefinitions({
    settings,
    client,
    env: process.env,
    credentials,
  })

  const register = () => {
    const disposers = []
    for (const definition of definitions) {
      const dispose = ctx.tools.register(definition)
      if (typeof dispose === 'function') disposers.push(dispose)
    }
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

  if (typeof ctx.effect === 'function') {
    ctx.effect(register, 'eitagent-nexus: tools')
    return undefined
  }
  return register()
}
