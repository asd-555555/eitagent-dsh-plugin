import { createRequester } from './http.js'

/**
 * Thin Nexus API client. Every method takes an options object with at least
 * `signal` and optionally `secrets`; nothing here holds credentials itself.
 *
 * @param {{settings: import('./config.js').NexusSettings, fetchImpl: typeof fetch}} options
 */
export function createNexusClient({ settings, fetchImpl }) {
  const requester = createRequester({ settings, fetchImpl })

  return {
    /** Public bootstrap document (site model marker, feature flags). */
    bootstrap(options = {}) {
      return requester.json('/api/bootstrap', options)
    },

    /** Public searcher index status. */
    indexStatus(options = {}) {
      return requester.json('/api/searcher/index-status', options)
    },

    /** Issue a one-use, host+cookie+path-bound secure-input challenge. */
    secureInputChallenge(payload, options = {}) {
      return requester.json('/api/secure-input/challenge', {
        ...options,
        method: 'POST',
        json: {
          path: payload.path,
          method: payload.method,
          purpose: payload.purpose,
        },
      })
    },

    /** Explicit sealed Nexus login; headers expose only the session cookie. */
    login(packet, options = {}) {
      return requester.jsonRaw('/api/auth/login', {
        ...options,
        method: 'POST',
        json: packet,
        contentType: options.contentType || 'application/vnd.eit.sealed+json',
      })
    },

    /**
     * Public search. The service names the query parameter `q`.
     *
     * @param {{q: string, kind: string, limit: number, offset: number, resource_type?: string}} params
     */
    search(params, options = {}) {
      return requester.json('/api/searcher/search', {
        ...options,
        query: {
          q: params.q,
          kind: params.kind,
          limit: params.limit,
          offset: params.offset,
          resource_type: params.resource_type,
        },
      })
    },

    /**
     * Create a chat. POST, so the requester adds the same-origin Origin header
     * the Nexus write guard requires.
     *
     * @param {{headers?: Record<string, string>, signal?: AbortSignal, secrets?: string[]}} options
     */
    createChat(options = {}) {
      return requester.json('/api/chats', { ...options, method: 'POST', json: {} })
    },

    /**
     * Read one chat and its current action cards. This never creates or
     * confirms a booking; Nexus may still expire stale chat turns while reading.
     *
     * @param {string} chatId id exactly as the service returned it
     */
    getChat(chatId, options = {}) {
      return requester.json(`/api/chats/${encodeURIComponent(chatId)}`, options)
    },

    /** Latest saved task and its bounded evidence references (read-only). */
    currentTask(chatId, options = {}) {
      return requester.json(`/api/chats/${encodeURIComponent(chatId)}/task`, options)
    },

    /** Original structured payload of one current-account task tool. */
    taskEvidence(chatId, taskId, ref, options = {}) {
      return requester.json(
        `/api/chats/${encodeURIComponent(chatId)}/task/${encodeURIComponent(taskId)}/evidence/${encodeURIComponent(ref)}`,
        options,
      )
    },

    /** Current account's saved calendar events; used only for school events. */
    calendarEvents(day, nextDay, options = {}) {
      return requester.json('/api/calendar/events', {
        ...options,
        query: { start: day, end: nextDay, limit: 200 },
      })
    },

    /** Existing read-only Spotlight schedule card (course/time/location rows). */
    campusScheduleCard(day, options = {}) {
      return requester.json('/api/nexus/v1/campus-card', {
        ...options,
        method: 'POST',
        json: { kind: 'schedule', query: '', day },
      })
    },

    /**
     * Send one turn and return the raw event stream.
     *
     * @param {string} chatId id exactly as the service returned it
     * @param {{text: string}} payload
     */
    sendTurn(chatId, payload, options = {}) {
      return requester.stream(`/api/chats/${encodeURIComponent(chatId)}/send`, {
        ...options,
        method: 'POST',
        json: { text: payload.text, files: [] },
        accept: 'text/event-stream',
      })
    },

    /**
     * Confirm a staged action. The service takes no request body: sending one
     * would suggest fields the endpoint does not accept.
     *
     * @param {string} actionId
     */
    confirmAction(actionId, options = {}) {
      return requester.json(`/api/actions/${encodeURIComponent(actionId)}/confirm`, {
        ...options,
        method: 'POST',
      })
    },

    /**
     * Discard a staged action. No request body, like confirm.
     *
     * @param {string} actionId
     */
    cancelAction(actionId, options = {}) {
      return requester.json(`/api/actions/${encodeURIComponent(actionId)}/cancel`, {
        ...options,
        method: 'POST',
      })
    },

    /**
     * Preview the cancellation of an already submitted booking. The endpoint
     * accepts either no body or a single optional `order_number`; the body is
     * omitted unless a non-empty order number is supplied.
     *
     * @param {string} actionId
     * @param {string} [orderNumber]
     * @param {object} [options] may also be passed as the second argument
     */
    previewCancellation(actionId, orderNumber, options = {}) {
      let order = orderNumber
      let request = options
      if (order !== null && typeof order === 'object') {
        request = order
        order = ''
      }
      const target = { ...request, method: 'POST' }
      const value = typeof order === 'string' ? order.trim() : ''
      if (value) target.json = { order_number: value }
      return requester.json(`/api/actions/${encodeURIComponent(actionId)}/cancellation/preview`, target)
    },

    /**
     * Ask the service to check the school-side receipt for an uncertain action.
     * No request body.
     *
     * @param {string} actionId
     */
    checkReceipt(actionId, options = {}) {
      return requester.json(`/api/actions/${encodeURIComponent(actionId)}/receipt/check`, {
        ...options,
        method: 'POST',
      })
    },
  }
}
