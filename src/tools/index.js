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
  CAMPUS_AVAILABILITY_DESCRIPTION,
  CAMPUS_AVAILABILITY_OUTPUT_SCHEMA,
  CAMPUS_AVAILABILITY_PARAMETERS,
  CAMPUS_AVAILABILITY_TOOL_NAME,
  CAMPUS_SLOTS_DESCRIPTION,
  CAMPUS_SLOTS_OUTPUT_SCHEMA,
  CAMPUS_SLOTS_PARAMETERS,
  CAMPUS_SLOTS_TOOL_NAME,
  renderCampusAvailability,
  renderCampusSlots,
  runCampusAvailability,
  runCampusSlots,
} from './campus.js'
import {
  CAMPUS_BOOKING_DESCRIPTION,
  CAMPUS_BOOKING_OUTPUT_SCHEMA,
  CAMPUS_BOOKING_PARAMETERS,
  CAMPUS_BOOKING_STATUS_DESCRIPTION,
  CAMPUS_BOOKING_STATUS_OUTPUT_SCHEMA,
  CAMPUS_BOOKING_STATUS_PARAMETERS,
  CAMPUS_BOOKING_STATUS_TOOL_NAME,
  CAMPUS_BOOKING_TOOL_NAME,
  campusBookingPresentationMeta,
  renderCampusBookingPrepare,
  renderCampusBookingStatus,
  runCampusBookingPrepare,
  runCampusBookingStatus,
} from './campus-booking.js'
import {
  CHAT_DESCRIPTION,
  CHAT_OUTPUT_SCHEMA,
  CHAT_PARAMETERS,
  CHAT_TOOL_NAME,
  chatPresentationMeta,
  renderChat,
  runChat,
} from './chat.js'

/**
 * Build the tool rows this configuration exposes.
 *
 * The two campus venue reads come from the local EIT Campus Agent and are
 * always available: they are GET-only, so a default install still cannot write
 * to an account. `eit_campus_booking_status` is a GET-only card-state re-read,
 * and `eit_campus_booking_prepare` only creates a pending draft on the local
 * service, never a school submission, and never touches a Nexus chat.
 * `eit_nexus_chat` is only present when `enableChat` is true. Public reads and
 * campus reads are concurrency-safe; prepare and chat perform writes and are
 * not.
 *
 * @param {{settings: import('../config.js').NexusSettings, client: ReturnType<typeof import('../client.js').createNexusClient>, campusClient: ReturnType<typeof import('../campus-client.js').createCampusClient>, env?: Record<string, string|undefined>, credentials?: {resolve?: (name: string) => unknown}}} context
 */
export function buildToolDefinitions(context) {
  const { settings, client, campusClient, env, credentials } = context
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
    {
      name: CAMPUS_AVAILABILITY_TOOL_NAME,
      description: CAMPUS_AVAILABILITY_DESCRIPTION,
      parameters: CAMPUS_AVAILABILITY_PARAMETERS,
      output: { schema: CAMPUS_AVAILABILITY_OUTPUT_SCHEMA, render: (_args, value) => renderCampusAvailability(value) },
      timeoutMs: Math.min(settings.timeoutMs + 5000, 600000),
      isConcurrencySafe: () => true,
      execute: (args, exec) => runCampusAvailability({ settings, campusClient }, args, exec),
    },
    {
      name: CAMPUS_SLOTS_TOOL_NAME,
      description: CAMPUS_SLOTS_DESCRIPTION,
      parameters: CAMPUS_SLOTS_PARAMETERS,
      output: { schema: CAMPUS_SLOTS_OUTPUT_SCHEMA, render: (_args, value) => renderCampusSlots(value) },
      timeoutMs: Math.min(settings.timeoutMs + 5000, 600000),
      isConcurrencySafe: () => true,
      execute: (args, exec) => runCampusSlots({ settings, campusClient }, args, exec),
    },
    {
      name: CAMPUS_BOOKING_STATUS_TOOL_NAME,
      description: CAMPUS_BOOKING_STATUS_DESCRIPTION,
      parameters: CAMPUS_BOOKING_STATUS_PARAMETERS,
      output: { schema: CAMPUS_BOOKING_STATUS_OUTPUT_SCHEMA, render: (_args, value) => renderCampusBookingStatus(value) },
      timeoutMs: Math.min(settings.timeoutMs + 5000, 600000),
      isConcurrencySafe: () => true,
      execute: (_args, exec) => runCampusBookingStatus({ settings, campusClient }, exec),
    },
    {
      name: CAMPUS_BOOKING_TOOL_NAME,
      description: CAMPUS_BOOKING_DESCRIPTION,
      parameters: CAMPUS_BOOKING_PARAMETERS,
      output: {
        schema: CAMPUS_BOOKING_OUTPUT_SCHEMA,
        render: (_args, value) => renderCampusBookingPrepare(value),
        // Presentation-only card seed under the internal `campus` namespace;
        // never part of the canonical value, never a Nexus chat.
        presentationMeta: (args, value) => campusBookingPresentationMeta(args, value),
      },
      // The school preview navigation can be slow; the service enforces its own backend timeout.
      timeoutMs: Math.min(settings.chatTimeoutMs + 5000, 600000),
      // Draft writes: no isConcurrencySafe field at all.
      execute: (args, exec) => runCampusBookingPrepare({ settings, campusClient }, args, exec),
    },
  ]
  if (settings.enableChat) {
    definitions.push({
      name: CHAT_TOOL_NAME,
      description: CHAT_DESCRIPTION,
      parameters: CHAT_PARAMETERS,
      output: {
        schema: CHAT_OUTPUT_SCHEMA,
        render: (_args, value) => renderChat(value),
        // Presentation-only projection for the DSH tool card. It is never part
        // of the canonical value and never reaches the model as tool content.
        presentationMeta: (args, value) => chatPresentationMeta(args, value),
      },
      // Send + authorization + action reconciliation + optional calendar/evidence reads.
      timeoutMs: Math.min(settings.chatTimeoutMs + (6 * settings.timeoutMs) + 5000, 600000),
      // Session writes: no isConcurrencySafe field at all.
      execute: (args, exec) => runChat({ settings, client, env, credentials }, args, exec),
    })
  }
  return definitions
}
