import { EitError } from './errors.js'
import { createRequester } from './http.js'
import { CAMPUS_MANAGER_ERROR_CODES } from './campus-service-manager.js'
import { clipText, isRecord } from './safety.js'

/**
 * Local EIT Campus Agent HTTP client.
 *
 * The service is a loopback-only read/prepare API. Requests carry
 * `X-EIT-Client: eit-campus-agent` instead of the Nexus `workspace` identity,
 * because the campus service uses that header to tell its own client from
 * anything else. No cookie, token, or account value is attached, and no request
 * is retried: a failure is reported once as a bounded, redacted error.
 *
 * The booking methods only prepare previews and read stored actions. The
 * settle POSTs (confirm/decline) exist here solely for the human `/eit-booking`
 * command; no model-facing tool ever calls them. Nothing in this client talks
 * to a Nexus chat.
 */

/** Identity the campus service expects on its own requests. */
export const CAMPUS_CLIENT_ID = 'eit-campus-agent'

/**
 * Internal projection/chatId namespace for the direct campus booking chain.
 * It is a card-state key only: it never names a Nexus chat and no request in
 * this plugin ever creates a chat with this id.
 */
export const CAMPUS_CONTEXT_ID = 'campus'

/**
 * @param {{
 *   settings: Pick<import('./config.js').NexusSettings, 'campusApiUrl' | 'timeoutMs'>,
 *   fetchImpl: typeof fetch,
 *   serviceManager?: {run: (task: () => Promise<unknown>) => Promise<unknown>},
 * }} options
 */
export function createCampusClient({ settings, fetchImpl, serviceManager }) {
  if (!settings || typeof settings.campusApiUrl !== 'string') {
    throw new EitError('invalid_config', '缺少 campusApiUrl，无法连接本地校园工具服务。')
  }
  const campus = campusSettingsView(settings)
  let requester
  try {
    requester = createRequester({ settings: campus, fetchImpl })
  } catch (error) {
    throw translateCampusError(error, { baseUrl: settings.campusApiUrl, timeoutMs: settings.timeoutMs })
  }

  /**
   * With a service manager, every request runs inside `manager.run`, which
   * starts the local service on demand and cleans up only its own child.
   * Without one, the original direct-request behavior is unchanged.
   *
   * @param {() => Promise<unknown>} execute
   */
  function viaService(execute) {
    return serviceManager ? serviceManager.run(execute) : execute()
  }

  /**
   * One GET against the campus service, with the campus identity header and
   * one-shot failure translation. There is deliberately no retry loop: an
   * unknown outcome must stay visible instead of being hidden by a second call.
   *
   * @param {string} path
   * @param {Record<string, unknown>} query
   * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
   */
  async function get(path, query, options = {}) {
    const signal = options.signal
    if (signal?.aborted) throw new EitError('aborted', '校园查询已取消。')
    try {
      return await viaService(() => requester.json(path, {
        signal,
        timeoutMs: options.timeoutMs ?? campus.timeoutMs,
        query,
        headers: { 'x-eit-client': CAMPUS_CLIENT_ID },
      }))
    } catch (error) {
      throw translateCampusError(error, { baseUrl: campus.baseUrl, timeoutMs: options.timeoutMs ?? campus.timeoutMs })
    }
  }

  /**
   * One POST against the campus service, same identity and one-shot failure
   * contract as `get`. `json === undefined` sends no body at all, which the
   * settle endpoints require. There is deliberately no retry: an unknown
   * outcome must stay visible instead of being hidden by a second submit.
   *
   * @param {string} path
   * @param {Record<string, unknown>|undefined} json
   * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
   */
  async function post(path, json, options = {}) {
    const signal = options.signal
    if (signal?.aborted) throw new EitError('aborted', '校园查询已取消。')
    try {
      return await viaService(() => requester.json(path, {
        method: 'POST',
        signal,
        timeoutMs: options.timeoutMs ?? campus.timeoutMs,
        json,
        headers: { 'x-eit-client': CAMPUS_CLIENT_ID },
      }))
    } catch (error) {
      throw translateCampusError(error, { baseUrl: campus.baseUrl, timeoutMs: options.timeoutMs ?? campus.timeoutMs })
    }
  }

  /** A stored-action path segment; the id itself is validated by the caller. */
  function actionPath(actionId, suffix = '') {
    if (typeof actionId !== 'string' || !actionId.trim()) {
      throw new EitError('invalid_arguments', 'actionId 不能为空。')
    }
    return `/api/v1/actions/${encodeURIComponent(actionId.trim())}${suffix}`
  }

  return {
    /** Live campus base URL, including any configured path prefix. */
    get baseUrl() {
      return campus.baseUrl
    },

    /**
     * GET /api/v1/venue/availability — read-only venue availability.
     *
     * @param {Record<string, unknown>} request validated tool request
     * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
     */
    availability(request, options = {}) {
      return get('/api/v1/venue/availability', {
        sport: request.sport,
        day: request.day,
        start: request.start,
        until: request.until,
        venue: request.venue,
        location: request.location,
        ground: request.ground,
        court: request.court,
        // Send the flag explicitly so an opt-out is visible in the request the
        // service received, not just implied by an absent query parameter.
        include_schedule: request.include_schedule ? 'true' : 'false',
      }, options)
    },

    /**
     * GET /api/v1/venue/slots — read-only venue calendar.
     *
     * @param {Record<string, unknown>} request validated tool request
     * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
     */
    slots(request, options = {}) {
      return get('/api/v1/venue/slots', {
        venue: request.venue,
        day: request.day,
        ground: request.ground,
      }, options)
    },

    /**
     * POST /api/v1/booking/prepare — create a pending booking draft only.
     * The school's final confirmation is never clicked here; the returned
     * ActionView is a preview a human must later confirm by action id.
     *
     * @param {Record<string, unknown>} request validated tool request
     * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
     */
    prepareBooking(request, options = {}) {
      return post('/api/v1/booking/prepare', {
        venue: request.venue,
        day: request.day,
        court: request.court,
        start: request.start,
        ground: request.ground || '',
        until: request.until || '',
        only_if_no_class: request.only_if_no_class === true,
        include_schedule: request.include_schedule !== false,
      }, options)
    },

    /**
     * GET /api/v1/actions/{id} — read one stored action (ActionView).
     *
     * @param {string} actionId
     * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
     */
    getAction(actionId, options = {}) {
      return get(actionPath(actionId), {}, options)
    },

    /**
     * GET /api/v1/actions — `{actions:[ActionView]}`, newest first, bounded by
     * the service. Read-only; used for card refresh and preflight.
     *
     * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
     */
    getActions(options = {}) {
      return get('/api/v1/actions', {}, options)
    },

    /**
     * POST /api/v1/actions/{id}/confirm — human-only settle, no body.
     * The fixed parameters live in the service's draft store; the plugin sends
     * nothing but the id in the path.
     *
     * @param {string} actionId
     * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
     */
    confirmAction(actionId, options = {}) {
      return post(actionPath(actionId, '/confirm'), undefined, options)
    },

    /**
     * POST /api/v1/actions/{id}/decline — human-only draft decline, no body.
     * Named `cancelAction` to match the Nexus client contract the booking
     * command already speaks; it maps onto the campus `decline` endpoint.
     *
     * @param {string} actionId
     * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
     */
    cancelAction(actionId, options = {}) {
      return post(actionPath(actionId, '/decline'), undefined, options)
    },

    /**
     * POST /api/v1/actions/{id}/cancellation/prepare — withdrawal preview.
     * Normalized to the three-state contract the booking command understands:
     * `{choices,message}` | `{action:null,message}` | `{action:card,message}`.
     * A done cancellation revokes the source booking inside the service; the
     * caller sees that through a later `getActions` refresh.
     *
     * @param {string} actionId source booking action id
     * @param {string} [orderNumber] optional order selector for `pick`
     * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
     */
    async previewCancellation(actionId, orderNumber, options = {}) {
      const body = orderNumber ? { order_number: orderNumber } : {}
      const payload = await post(actionPath(actionId, '/cancellation/prepare'), body, options)
      return normalizeCancellationPreview(payload)
    },

    /**
     * POST /api/v1/actions/{id}/receipt/check — human-only receipt check,
     * no body. The first service release may answer 501; that is reported,
     * never retried.
     *
     * @param {string} actionId
     * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
     */
    checkReceipt(actionId, options = {}) {
      return post(actionPath(actionId, '/receipt/check'), undefined, options)
    },
  }
}

/**
 * Map one campus ActionView onto the raw card shape the existing booking
 * command and projection already consume (`mapActionCard` applies the final
 * bounds and redaction downstream):
 *  - `actionId` → `id`;
 *  - `kind: cancellation` → `booking_cancel`, `booking` stays `booking`;
 *  - `status: declined` → `cancelled` so the old card UI keeps working.
 * `expected` is intentionally not a card field; the prepare tool reports it
 * separately to the model.
 *
 * @param {unknown} view
 * @returns {Record<string, unknown>|null}
 */
export function mapCampusActionView(view) {
  if (!isRecord(view)) return null
  const id = typeof view.actionId === 'string' ? view.actionId.trim() : ''
  if (!id) return null
  const out = { id }
  const kind = view.kind === 'cancellation' ? 'booking_cancel' : view.kind
  if (typeof kind === 'string' && kind) out.kind = kind
  const status = view.status === 'declined' ? 'cancelled' : view.status
  if (typeof status === 'string' && status) out.status = status
  if (typeof view.summary === 'string' && view.summary) out.summary = view.summary
  if (typeof view.result === 'string' && view.result) out.result = view.result
  if (typeof view.expires === 'number' && Number.isFinite(view.expires)) out.expires = view.expires
  if (isRecord(view.schedule_check)) out.schedule_check = view.schedule_check
  return out
}

/**
 * Map one settled ActionView onto the `{status,message}` receipt the booking
 * command expects. `declined` reads as `cancelled` for the old UI.
 *
 * @param {unknown} view
 * @returns {{status: string, message: string}|null}
 */
export function mapCampusReceipt(view) {
  if (!isRecord(view) || typeof view.status !== 'string' || !view.status) return null
  const status = view.status === 'declined' ? 'cancelled' : view.status
  const message = typeof view.result === 'string' && view.result
    ? view.result
    : typeof view.summary === 'string'
      ? view.summary
      : ''
  return { status, message }
}

/**
 * Normalize the cancellation-prepare response into exactly the three shapes
 * the booking command's withdrawal branch handles. Anything else is an
 * invalid response, reported once.
 *
 * @param {unknown} payload
 */
function normalizeCancellationPreview(payload) {
  if (isRecord(payload)) {
    const message = typeof payload.message === 'string' ? payload.message : ''
    if (Array.isArray(payload.choices)) return { choices: payload.choices, message }
    if (payload.action === null) return { action: null, message }
    if (isRecord(payload.action)) {
      const card = mapCampusActionView(payload.action)
      if (card) return { action: card, message }
    }
  }
  throw new EitError('invalid_response', '校园工具服务返回的撤回复核格式无效。')
}

/**
 * A settings view that re-reads the live Host value on every request, so
 * changing `campusApiUrl` takes effect without a fiber restart.
 *
 * @param {Pick<import('./config.js').NexusSettings, 'campusApiUrl' | 'timeoutMs'>} settings
 */
function campusSettingsView(settings) {
  return {
    get baseUrl() {
      return settings.campusApiUrl
    },
    get origin() {
      return new URL(settings.campusApiUrl).origin
    },
    get timeoutMs() {
      return settings.timeoutMs
    },
  }
}

/**
 * Turn any requester failure into a campus-specific, bounded, safe error.
 *
 * The shared requester speaks about "EIT Nexus"; replacing that noun keeps the
 * message accurate without copying the request plumbing. Codes keep their
 * meaning, except that an unreachable local service gets its own tag so a
 * caller can tell "campus-agent is down" from "Nexus is down".
 *
 * @param {unknown} error
 * @param {{baseUrl: string, timeoutMs: number}} context
 */
export function translateCampusError(error, { baseUrl, timeoutMs }) {
  // Manager failures already carry a bounded, campus-specific Chinese message
  // (install hint, start failure, start timeout); pass them through untouched.
  if (error instanceof EitError && CAMPUS_MANAGER_ERROR_CODES.includes(error.code)) return error
  const code = typeof error?.code === 'string' && error.code ? error.code : 'internal_error'
  const status = Number.isInteger(error?.status) ? error.status : undefined
  const detail = errorText(error)
  const options = { cause: error }
  if (status !== undefined) options.status = status

  if (code === 'aborted') return new EitError('aborted', '校园查询已取消。', options)
  if (code === 'timeout') {
    return new EitError('timeout', `校园工具服务请求超时（${timeoutMs} 毫秒），未自动重试。`, options)
  }
  if (code === 'network') {
    return new EitError(
      'campus_unreachable',
      clipText(
        `无法连接本地校园工具服务 ${baseUrl}（campus-agent 可能未启动）：${detail || '网络错误'}；` +
          '插件不会自动重试，请确认服务后再查询。',
        320,
      ),
      options,
    )
  }
  if (status !== undefined) {
    const body = detail.replace(/^校园工具服务返回 HTTP \d{3}：/, '') || '服务未完成请求'
    return new EitError(code, clipText(`校园查询失败（HTTP ${status}）：${body}`, 320), options)
  }
  return new EitError(code, clipText(`校园查询失败：${detail || '未知错误'}`, 320), options)
}

/** Bounded error text with the shared requester's service name corrected. */
function errorText(error) {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  return clipText(raw.replace(/EIT Nexus/g, '校园工具服务'), 300)
}
