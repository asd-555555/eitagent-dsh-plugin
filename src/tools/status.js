import { boundedArray, clipText, isRecord, scalar } from '../safety.js'
import { EitError } from '../errors.js'

export const STATUS_TOOL_NAME = 'eit_nexus_status'

/** Fields of /api/bootstrap that are public feature markers, never account data. */
const BOOTSTRAP_FIELDS = Object.freeze([
  'model',
  'native_login',
  'version',
  'search_language',
  'student_answers_version',
  'spark_sources_version',
  'booking_schedule',
  'document_files',
  'learning_course_reads',
  'public_collectors',
  'print_extensions',
  'spark',
  'spark_profile_activity',
  'spark_profile_cover',
  'spark_follow_counts',
  'spark_agent_access',
  'spark_scholarship',
])

const MAX_NOTICE = 200
const MAX_SOURCES = 12
const MAX_COLLECTORS = 12
const MAX_JOBS = 8

/**
 * @param {unknown} payload bootstrap JSON
 */
export function summarizeBootstrap(payload) {
  if (!isRecord(payload)) return {}
  const summary = {}
  for (const field of BOOTSTRAP_FIELDS) {
    if (!Object.hasOwn(payload, field)) continue
    const value = payload[field]
    if (Array.isArray(value)) {
      const items = boundedArray(value, 8)
        .map((item) => scalar(item, 80))
        .filter((item) => item !== null)
      if (items.length > 0) summary[field] = items
      continue
    }
    const single = scalar(value, 200)
    if (single !== null) summary[field] = single
  }
  return summary
}

/**
 * @param {unknown} payload /api/searcher/index-status JSON
 */
export function summarizeIndex(payload) {
  if (!isRecord(payload)) return {}
  const summary = {}
  for (const field of ['state', 'model', 'generation', 'last_batch']) {
    const value = scalar(payload[field], 200)
    if (value !== null) summary[field] = value
  }
  if (isRecord(payload.ranker)) {
    const ranker = {}
    for (const field of ['features', 'temporal_weight']) {
      const value = scalar(payload.ranker[field], 60)
      if (value !== null) ranker[field] = value
    }
    if (Object.keys(ranker).length > 0) summary.ranker = ranker
  }
  if (isRecord(payload.sources)) {
    const sources = {}
    for (const [kind, value] of Object.entries(payload.sources).slice(0, MAX_SOURCES)) {
      if (!isRecord(value)) continue
      const entry = {}
      for (const field of ['known', 'checked', 'retrying']) {
        const number = scalar(value[field], 40)
        if (typeof number === 'number') entry[field] = number
      }
      if (Object.keys(entry).length > 0) sources[clipText(kind, 40)] = entry
    }
    if (Object.keys(sources).length > 0) summary.sources = sources
  }
  if (isRecord(payload.crawl_jobs)) {
    const jobs = {}
    for (const [phase, value] of Object.entries(payload.crawl_jobs).slice(0, MAX_JOBS)) {
      if (typeof value === 'number' && Number.isFinite(value)) jobs[clipText(phase, 40)] = value
    }
    if (Object.keys(jobs).length > 0) summary.crawl_jobs = jobs
  }
  if (isRecord(payload.collectors)) {
    const collectors = {}
    for (const [name, value] of Object.entries(payload.collectors).slice(0, MAX_COLLECTORS)) {
      if (!isRecord(value)) continue
      const entry = {}
      if (typeof value.installed === 'boolean') entry.installed = value.installed
      if (typeof value.extracted === 'number' && Number.isFinite(value.extracted)) entry.extracted = value.extracted
      if (Object.keys(entry).length > 0) collectors[clipText(name, 40)] = entry
    }
    if (Object.keys(collectors).length > 0) summary.collectors = collectors
  }
  const notices = boundedArray(payload.notices, 5)
    .map((notice) => (typeof notice === 'string' ? clipText(notice, MAX_NOTICE) : ''))
    .filter(Boolean)
  if (notices.length > 0) summary.notices = notices
  return summary
}

function settle(settled, summarize) {
  if (settled.status === 'rejected') {
    const error = settled.reason
    return {
      ok: false,
      error: {
        code: typeof error?.code === 'string' && error.code ? error.code : 'error',
        message: clipText(error instanceof Error ? error.message : String(error), 280),
      },
    }
  }
  try {
    return { ok: true, summary: summarize(settled.value) }
  } catch (error) {
    return {
      ok: false,
      error: { code: 'invalid_response', message: clipText(error instanceof Error ? error.message : String(error), 280) },
    }
  }
}

/**
 * @param {{settings: import('../config.js').NexusSettings, client: ReturnType<typeof import('../client.js').createNexusClient>}} context
 * @param {{signal?: AbortSignal}} [exec]
 */
export async function runStatus({ settings, client }, exec = {}) {
  const signal = exec?.signal
  if (signal?.aborted) throw new EitError('aborted', '请求已取消。')
  const [bootstrap, index] = await Promise.allSettled([
    client.bootstrap({ signal, timeoutMs: settings.timeoutMs }),
    client.indexStatus({ signal, timeoutMs: settings.timeoutMs }),
  ])
  if (signal?.aborted) throw new EitError('aborted', '请求已取消。')
  const result = {
    ok: bootstrap.status === 'fulfilled' && index.status === 'fulfilled',
    status: 'ok',
    baseUrl: settings.baseUrl,
    checkedAt: new Date().toISOString(),
    bootstrap: settle(bootstrap, summarizeBootstrap),
    index: settle(index, summarizeIndex),
  }
  if (!result.ok) result.status = result.bootstrap.ok || result.index.ok ? 'partial' : 'error'
  return result
}

/** @param {boolean} ok */
function describe(ok) {
  return ok ? '可用' : '失败'
}

/**
 * @param {Awaited<ReturnType<typeof runStatus>>} result
 */
export function renderStatus(result) {
  const lines = [`EIT Nexus 公开状态 · ${result.baseUrl} · ${result.status}`]
  if (result.bootstrap.ok) {
    const summary = result.bootstrap.summary || {}
    const parts = Object.entries(summary).map(([key, value]) =>
      Array.isArray(value) ? `${key}=${value.join('|')}` : `${key}=${value}`,
    )
    lines.push(`bootstrap: ${describe(true)}${parts.length > 0 ? ' · ' + parts.join(' · ') : ''}`)
  } else {
    lines.push(`bootstrap: ${describe(false)} · ${result.bootstrap.error?.code} · ${result.bootstrap.error?.message}`)
  }
  if (result.index.ok) {
    const summary = result.index.summary || {}
    const bits = []
    if (summary.state !== undefined) bits.push(`state=${summary.state}`)
    if (summary.generation !== undefined) bits.push(`generation=${summary.generation}`)
    if (summary.model !== undefined) bits.push(`model=${summary.model}`)
    if (summary.sources) {
      bits.push(
        'sources=' +
          Object.entries(summary.sources)
            .map(([kind, entry]) => `${kind}:${entry.known ?? 0}/${entry.checked ?? 0}`)
            .join(','),
      )
    }
    lines.push(`index: ${describe(true)}${bits.length > 0 ? ' · ' + bits.join(' · ') : ''}`)
    if (Array.isArray(summary.notices)) {
      for (const notice of summary.notices) lines.push(`提示：${clipText(notice, 200)}`)
    }
  } else {
    lines.push(`index: ${describe(false)} · ${result.index.error?.code} · ${result.index.error?.message}`)
  }
  lines.push('说明：以上均为 EIT Nexus 公开接口返回的摘要，只反映服务可用性，不含账户数据。')
  return [{ type: 'text', text: lines.join('\n') }]
}

const endpointSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: '该接口是否读取成功。' },
    summary: {
      type: 'object',
      description: '有界的安全字段摘要；字段随服务端版本变化。',
      additionalProperties: true,
    },
    error: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
      },
      required: ['code', 'message'],
      additionalProperties: false,
    },
  },
  required: ['ok'],
  additionalProperties: false,
}

export const STATUS_PARAMETERS = {
  type: 'object',
  properties: {},
  required: [],
  additionalProperties: false,
}

export const STATUS_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: '两个公开接口是否都读取成功。' },
    status: { type: 'string', enum: ['ok', 'partial', 'error'] },
    baseUrl: { type: 'string' },
    checkedAt: { type: 'string', description: '本地 UTC 时间戳。' },
    bootstrap: endpointSchema,
    index: endpointSchema,
  },
  required: ['ok', 'status', 'baseUrl', 'checkedAt', 'bootstrap', 'index'],
  additionalProperties: false,
}

export const STATUS_DESCRIPTION =
  '读取 EIT Nexus 的公开服务状态：GET /api/bootstrap（站点与功能标记）和 GET /api/searcher/index-status（索引状态）。' +
  '只返回有界的公共字段摘要，不含账户、凭据或私有数据；用于判断服务与索引是否可用。'
