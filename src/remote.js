import { resolveNexusCredentials } from './campus-auth.js'

/** Read-only credential/connection probe, with no credential-bearing result. */
export async function checkEitNexusConnection(context, signal) {
  const checkedAt = () => new Date().toISOString()
  if (signal?.aborted) {
    return { status: 'unavailable', checkedAt: checkedAt(), message: '检查已取消。' }
  }
  const { settings, credentials, env = process.env } = context
  let session = { cookie: '', campusEnvelope: '' }
  try {
    session = await resolveNexusCredentials({ credentials, env, name: settings.sessionCookieEnv })
  } catch (error) {
    if (error?.code === 'invalid_credential') {
      return { status: 'invalid', checkedAt: checkedAt(), message: error.message }
    }
    return { status: 'unavailable', checkedAt: checkedAt(), message: '无法读取凭据状态。' }
  }
  const { cookie, campusEnvelope } = session
  if (!cookie) {
    return { status: 'missing', checkedAt: checkedAt(), message: '尚未登录 EIT Nexus。' }
  }
  try {
    const result = await context.client.bootstrap({
      headers: { cookie: `eit_session=${cookie}` },
      secrets: campusEnvelope ? [cookie, campusEnvelope] : [cookie],
      signal,
      timeoutMs: settings.timeoutMs,
    })
    if (result && typeof result === 'object' && result.user) {
      return {
        status: 'connected',
        campus: Boolean(campusEnvelope),
        checkedAt: checkedAt(),
        message: campusEnvelope
          ? 'EIT Nexus 会话和校园自动填充授权可用。'
          : 'EIT Nexus 会话可用；如校园预约要求授权，请用学号和密码重新登录。',
      }
    }
    return { status: 'expired', checkedAt: checkedAt(), message: '会话已过期，请重新输入学号和密码登录；插件不会自动重试登录。' }
  } catch (error) {
    if (error?.code === 'unauthorized') {
      return { status: 'expired', checkedAt: checkedAt(), message: '会话已过期，请重新输入学号和密码登录；插件不会自动重试登录。' }
    }
    return { status: 'unavailable', checkedAt: checkedAt(), message: '暂时无法连接 EIT Nexus，请稍后重试。' }
  }
}

/**
 * Register one exact route on DSH's authenticated `/api` channel. Connection
 * permits only its owner Peer to reach exact routes; the same Fetch bridge is
 * used by Web and Electron. No Remote generation or Client namespace is needed.
 */
export function registerEitNexusCheckRoute(ctx, context) {
  const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
  if (!connection || typeof connection.fetch?.register !== 'function') return undefined
  return connection.fetch.register({
    path: '/api/eitagent-nexus/check',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const result = await checkEitNexusConnection(context, request.signal)
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'private, no-store',
        },
      })
    },
  })
}
