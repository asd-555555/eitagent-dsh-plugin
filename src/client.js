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
  }
}
