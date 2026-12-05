import {
  STATUS_DESCRIPTION,
  STATUS_OUTPUT_SCHEMA,
  STATUS_PARAMETERS,
  STATUS_TOOL_NAME,
  renderStatus,
  runStatus,
} from './status.js'
import {
  SEARCH_DESCRIPTION,
  SEARCH_OUTPUT_SCHEMA,
  SEARCH_PARAMETERS,
  SEARCH_TOOL_NAME,
  renderSearch,
  runSearch,
} from './search.js'
import {
  CHAT_DESCRIPTION,
  CHAT_OUTPUT_SCHEMA,
  CHAT_PARAMETERS,
  CHAT_TOOL_NAME,
  renderChat,
  runChat,
} from './chat.js'

/**
 * Build the tool rows this configuration exposes.
 *
 * `eit_nexus_chat` is only present when `enableChat` is true, so a default
 * install cannot write to an account at all. Public reads are marked
 * concurrency-safe; the chat tool performs session writes and is not.
 *
 * @param {{settings: import('../config.js').NexusSettings, client: ReturnType<typeof import('../client.js').createNexusClient>, env?: Record<string, string|undefined>, credentials?: {resolve?: (name: string) => unknown}}} context
 */
export function buildToolDefinitions(context) {
  const { settings, client, env, credentials } = context
  const definitions = [
    {
      name: STATUS_TOOL_NAME,
      description: STATUS_DESCRIPTION,
      parameters: STATUS_PARAMETERS,
      output: { schema: STATUS_OUTPUT_SCHEMA, render: (_args, value) => renderStatus(value) },
      timeoutMs: Math.min(settings.timeoutMs + 5000, 600000),
      // Local dsh-tools contracts take a predicate, not a boolean.
      isConcurrencySafe: () => true,
      execute: (args, exec) => runStatus({ settings, client }, exec),
    },
    {
      name: SEARCH_TOOL_NAME,
      description: SEARCH_DESCRIPTION,
      parameters: SEARCH_PARAMETERS,
      output: { schema: SEARCH_OUTPUT_SCHEMA, render: (_args, value) => renderSearch(value) },
      timeoutMs: Math.min(settings.timeoutMs + 5000, 600000),
      isConcurrencySafe: () => true,
      execute: (args, exec) => runSearch({ settings, client }, args, exec),
    },
  ]
  if (settings.enableChat) {
    definitions.push({
      name: CHAT_TOOL_NAME,
      description: CHAT_DESCRIPTION,
      parameters: CHAT_PARAMETERS,
      output: { schema: CHAT_OUTPUT_SCHEMA, render: (_args, value) => renderChat(value) },
      timeoutMs: Math.min(settings.chatTimeoutMs + 15000, 600000),
      // Session writes: no isConcurrencySafe field at all.
      execute: (args, exec) => runChat({ settings, client, env, credentials }, args, exec),
    })
  }
  return definitions
}
