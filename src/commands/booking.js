/**
 * Host command for the EIT booking cards (`/eit-booking`).
 *
 * This is the human action surface: card buttons call it through
 * `ctx.remote.commands.execute`, never the model. It owns the preflight gates,
 * the in-process duplicate lock, the preview→confirm withdrawal branch, and the
 * sent/no/yes/unknown failure classification. Every result is a versioned JSON
 * text envelope (see `booking-contract.js`); nothing here renders UI.
 *
 * Two routes share one state machine:
 *  - `chatId === 'campus'` (CAMPUS_CONTEXT_ID) talks to the local Campus Agent
 *    through `campusClient`. That id is a projection namespace only — no Nexus
 *    chat exists, no Nexus credential is resolved, and `withCampusAuthorization`
 *    is never called.
 *  - any other chatId keeps the original Nexus behavior: the injected client's
 *    documented action contract getChat(chatId, opt), confirmAction(aid, opt),
 *    cancelAction(aid, opt), previewCancellation(aid, orderNumber, opt),
 *    checkReceipt(aid, opt), with per-call `resolveNexusCredentials`. The cookie
 *    value never enters an envelope, log, or error message.
 */

import {
  BOOKING_COMMAND_NAME,
  ORDER_NUMBER,
  encodeBookingEnvelope,
  parseBookingCommand,
} from '../booking-contract.js'
import { mapActionCard } from '../tools/chat.js'
import { resolveNexusCredentials, withCampusAuthorization } from '../campus-auth.js'
import { CAMPUS_CONTEXT_ID, mapCampusActionView, mapCampusReceipt } from '../campus-client.js'
import { errorPayload } from '../errors.js'
import { boundedArray, clipText, isRecord, redactSecrets } from '../safety.js'

/** Same cap the chat tool uses for action cards. */
const MAX_ACTIONS = 10
const MAX_CHOICES = 10

/**
 * Operation groups that share one in-process lock per chatId+actionId.
 * confirm/decline settle the same booking draft; withdraw/pick drive the same
 * cancellation; check is its own group. keep/refresh never lock.
 */
const LOCK_GROUP = Object.freeze({
  confirm: 'settle',
  decline: 'settle',
  withdraw: 'cancel',
  pick: 'cancel',
  check: 'check',
})

const TEXT = Object.freeze({
  keep: '已保留原预约（仅本机记录），未发送任何请求。',
  inFlight: '该卡片已有同类操作在进行中，请等待回执或刷新，未重复发送。',
  missingCredential: '没有可用的 EIT Nexus 会话凭据：请在插件配置页重新输入学号和密码登录。',
  aborted: '请求已取消，未发送业务请求。',
  preflightFailed: '无法读取会话状态，未发送业务请求，可重试。',
  unknown: '未取得回执，请先核对校方记录或刷新，不要重复提交。',
  login: '会话已过期，请重新登录 EIT Nexus。',
  notFound: '未找到该操作卡，请刷新。',
})

/**
 * Create the testable command service. `context` mirrors the tool context:
 * `{settings, client, campusClient?, credentials, env}`. The returned
 * `run(rawInput, exec)` produces the exact `{kind, text}` shape the DSH command
 * handler returns.
 *
 * @param {{settings: import('../config.js').NexusSettings, client: object, campusClient?: object, credentials?: object, env?: Record<string,string|undefined>}} context
 */
export function createBookingService(context) {
  const { settings, client, campusClient, credentials, env = process.env } = context || {}
  if (!settings || !client) throw new Error('eit-booking 需要 settings 与 Nexus client。')

  /**
   * The campus route speaks the same action contract as the Nexus client, so
   * the whole state machine below stays unchanged. ActionViews are mapped to
   * the existing card shape (booking / booking_cancel, declined→cancelled) and
   * settled views to `{status,message}` receipts. No chat, no cookie, no
   * campus authorization envelope: the local service owns its school session.
   */
  function campusRoute() {
    const required = ['getActions', 'confirmAction', 'cancelAction', 'previewCancellation', 'checkReceipt']
    if (!campusClient || required.some((name) => typeof campusClient[name] !== 'function')) {
      throw new Error('校园预约客户端未初始化，无法处理 campus 卡片操作。')
    }
    return {
      campus: true,
      client: {
        async getChat(_chatId, opts) {
          const list = await campusClient.getActions(opts)
          const raw = isRecord(list) && Array.isArray(list.actions) ? list.actions : []
          // Return every stored state, terminal ones included: a card the user
          // already sees must be able to become revoked/declined after a click.
          // Suppressing old history from a *new* session is the projection's
          // job, which knows which cards that session already shows.
          return { actions: raw.map(mapCampusActionView).filter(Boolean) }
        },
        async confirmAction(actionId, opts) {
          return mapCampusReceipt(await campusClient.confirmAction(actionId, opts))
        },
        async cancelAction(actionId, opts) {
          return mapCampusReceipt(await campusClient.cancelAction(actionId, opts))
        },
        previewCancellation(actionId, orderNumber, opts) {
          return campusClient.previewCancellation(actionId, orderNumber, opts)
        },
        async checkReceipt(actionId, opts) {
          return mapCampusReceipt(await campusClient.checkReceipt(actionId, opts))
        },
      },
    }
  }

  /** key = JSON([chatId, actionId, group]) → {chatId, actionId, group} */
  const locks = new Map()
  const lockKey = (chatId, actionId, group) => JSON.stringify([chatId, actionId, group])

  /** actionIds currently locked for one chat (any group), deduped. */
  function inFlight(chatId) {
    const ids = []
    for (const entry of locks.values()) {
      if (entry.chatId === chatId && !ids.includes(entry.actionId)) ids.push(entry.actionId)
    }
    return ids
  }

  function finish(kind, fields, secrets) {
    let text = encodeBookingEnvelope(fields)
    if (Array.isArray(secrets) && secrets.length > 0) text = redactSecrets(text, secrets)
    return { kind, text }
  }

  function mapActions(raw, secrets) {
    return boundedArray(raw, MAX_ACTIONS).map((card) => mapActionCard(card, secrets)).filter(Boolean)
  }

  function mapReceipt(receipt, secrets) {
    if (!isRecord(receipt) || typeof receipt.status !== 'string') return null
    return {
      status: clipText(redactSecrets(receipt.status, secrets), 80),
      message: clipText(redactSecrets(receipt.message ?? '', secrets), 300),
    }
  }

  function mapChoices(items, secrets) {
    return boundedArray(items, MAX_CHOICES)
      .filter(isRecord)
      .map((item) => {
        const orderNumber = clipText(redactSecrets(item.order_number ?? '', secrets), 80)
        if (!ORDER_NUMBER.test(orderNumber)) return null
        const out = { order_number: orderNumber }
        for (const field of ['venue', 'day', 'slots', 'status', 'court', 'ground', 'start', 'end', 'summary', 'message']) {
          const value = clipText(redactSecrets(item[field] ?? '', secrets), 120)
          if (value) out[field] = value
        }
        if (typeof item.can_cancel === 'boolean') out.can_cancel = item.can_cancel
        return out
      })
      .filter(Boolean)
  }

  function serverText(value, secrets, fallback) {
    const text = clipText(redactSecrets(value ?? '', secrets), 300)
    return text || fallback
  }

  /**
   * Classify a failure thrown by a business POST that already entered fetch.
   * 4xx → the server received and rejected it (sent yes, card state unchanged).
   * 5xx / timeout / network / abort → sent unknown, state unknown, no retry.
   * A 200 with an unreadable body is still a received response (sent yes).
   */
  function classifyPostError(error) {
    const status = Number.isInteger(error?.status) ? error.status : null
    if (status !== null) {
      if (status >= 500) return { sent: 'unknown', state: 'unknown' }
      return { sent: 'yes', state: null }
    }
    if (error?.code === 'invalid_response' || error?.code === 'response_too_large') {
      return { sent: 'yes', state: 'unknown' }
    }
    return { sent: 'unknown', state: 'unknown' }
  }

  function postFailureText(op, cls, payload) {
    if (cls.sent === 'unknown') return TEXT.unknown
    if (payload.status === 401) return TEXT.login
    if (payload.status === 403) return '服务端拒绝了请求来源或权限，请检查 Nexus 地址和登录状态。'
    if (payload.code === 'unauthorized') return TEXT.login
    if (payload.code === 'not_found') return TEXT.notFound
    if (payload.status === 409) return `服务端拒绝本次操作：${payload.message}`
    return payload.message || '操作失败，请刷新状态。'
  }

  /** Envelope for a business POST that threw after entering fetch. */
  function postFailure(op, chatId, actionId, card, error, secrets) {
    const cls = classifyPostError(error)
    const payload = errorPayload(error, secrets)
    const fields = {
      op,
      chatId,
      actionId,
      sent: cls.sent,
      userText: postFailureText(op, cls, payload),
      error: payload,
    }
    if (card) {
      fields.action = cls.state === 'unknown'
        ? { ...card, status: 'unknown', result: payload.message }
        : card
    }
    if (cls.state === 'unknown') fields.receipt = { status: 'unknown', message: payload.message }
    return finish('error', fields, secrets)
  }

  /** Authorization challenge failure happens before the business POST. */
  function authorizationFailure(op, chatId, actionId, card, error, secrets, sent = 'no') {
    const payload = errorPayload(error, secrets)
    return finish('error', {
      op,
      chatId,
      actionId,
      ...(card ? { action: card } : {}),
      sent,
      userText: sent === 'no'
        ? `校园授权未生成，未发送业务请求：${payload.message}`
        : `预览已生成，但确认授权失败，未提交确认：${payload.message}`,
      error: payload,
    }, secrets)
  }

  function settleText(op, receipt) {
    const status = receipt.status
    if (op === 'decline') {
      if (status === 'cancelled') return '已放弃预约草稿。'
      return `放弃请求已发送，当前状态：${status}。`
    }
    switch (status) {
      case 'done': return '已提交预约，请选择是否撤回。'
      case 'unknown': return TEXT.unknown
      case 'failed': return `预约提交失败：${receipt.message}`
      case 'running': return '正在等待校方回执，可刷新状态。'
      case 'expired': return '预约卡已过期，请重新发起预约。'
      case 'cancelled': return '已放弃预约草稿。'
      case 'revoked': return '该预约已被撤回。'
      default: return `提交请求已发送，当前状态：${status}。`
    }
  }

  function withdrawText(receipt) {
    switch (receipt.status) {
      case 'done': return '已撤回预约。'
      case 'cancelled': return '已保留原预约（取消卡被放弃）。'
      case 'unknown': return '撤回结果不明，请核对/刷新，不要重复撤回。'
      case 'failed': return `撤回失败：${receipt.message}`
      case 'expired': return '取消卡已过期，请重新发起撤回。'
      case 'running': return '正在等待校方回执，可刷新状态。'
      case 'revoked': return '原预约已被撤回。'
      default: return `撤回请求已发送，当前状态：${receipt.status}。`
    }
  }

  function checkText(receipt) {
    if (receipt.status === 'done') return '核对完成：校方记录已确认。'
    if (receipt.status === 'unknown') return '仍无法核实，请稍后再核对或到站点查看。'
    return `核对结果：${receipt.status}。`
  }

  /** Apply an authoritative receipt onto a known card (no fabricated fields). */
  function settleCard(card, receipt) {
    return { ...card, status: receipt.status, result: receipt.message }
  }

  function abortedResult(op, chatId, actionId, card, sent = 'no') {
    return finish('error', {
      op, chatId, actionId,
      ...(card ? { action: card } : {}),
      sent,
      userText: sent === 'no' ? TEXT.aborted : '请求已取消，未确认后续业务操作，请刷新状态。',
      error: { code: 'aborted', message: TEXT.aborted },
    })
  }

  function invalidReceipt(op, chatId, actionId, card, secrets) {
    return finish('error', {
      op,
      chatId,
      actionId,
      action: card ? { ...card, status: 'unknown' } : undefined,
      receipt: { status: 'unknown', message: '回执格式无效。' },
      sent: 'yes',
      userText: '回执格式无效，结果不明，请核对/刷新。',
      error: { code: 'invalid_response', message: 'EIT Nexus 返回的回执格式无效。' },
    }, secrets)
  }

  async function preflight(chatId, actionId, opts, route) {
    const secrets = opts.secrets
    const chat = await route.client.getChat(chatId, opts)
    const rawActions = isRecord(chat) && Array.isArray(chat.actions) ? chat.actions : []
    const raw = rawActions.find((item) => isRecord(item) && item.id === actionId) || null
    return { chat, raw, card: raw ? mapActionCard(raw, secrets) : null, actions: mapActions(rawActions, secrets) }
  }

  async function bestEffortActions(chatId, opts, secrets, route) {
    try {
      const chat = await route.client.getChat(chatId, opts)
      return mapActions(isRecord(chat) ? chat.actions : [], secrets)
    } catch {
      return undefined
    }
  }

  /** confirm/decline gate: booking + pending + not locally expired. */
  function settleGate(pre, op, chatId, actionId, secrets) {
    if (!pre.raw) {
      return finish('error', {
        op, chatId, actionId, actions: pre.actions, sent: 'no',
        userText: TEXT.notFound, error: { code: 'action_not_found', message: TEXT.notFound },
      }, secrets)
    }
    const card = pre.card
    if (card.kind !== 'booking') {
      return finish('error', {
        op, chatId, actionId, action: card, sent: 'no',
        userText: '该卡不是预约卡，未发送。', error: { code: 'not_booking', message: '该卡不是预约卡，未发送。' },
      }, secrets)
    }
    if (card.status !== 'pending') {
      const message = `该预约当前为 ${card.status}，未重复发送。`
      return finish('error', {
        op, chatId, actionId, action: card, sent: 'no',
        userText: message, error: { code: 'not_pending', message },
      }, secrets)
    }
    const now = Math.floor(Date.now() / 1000)
    if (typeof card.expires === 'number' && card.expires <= now) {
      const message = '本地时间已过期，未发送，请刷新状态。'
      return finish('error', {
        op, chatId, actionId, action: card, sent: 'no',
        userText: message, error: { code: 'expired_local', message },
      }, secrets)
    }
    return null
  }

  async function doSettle(value, opts, secrets, pre, route) {
    const { op, chatId, actionId } = value
    const gate = settleGate(pre, op, chatId, actionId, secrets)
    if (gate) return gate
    if (opts.signal?.aborted) return abortedResult(op, chatId, actionId, pre.card)
    let requestOpts = opts
    if (op === 'confirm' && !route.campus) {
      try {
        requestOpts = await withCampusAuthorization(route.client, `/api/actions/${encodeURIComponent(actionId)}/confirm`, opts)
      } catch (error) {
        return authorizationFailure(op, chatId, actionId, pre.card, error, secrets)
      }
    }
    let receipt
    try {
      receipt = op === 'confirm'
        ? await route.client.confirmAction(actionId, requestOpts)
        : await route.client.cancelAction(actionId, opts)
    } catch (error) {
      return postFailure(op, chatId, actionId, pre.card, error, secrets)
    }
    const mapped = mapReceipt(receipt, secrets)
    if (!mapped) return invalidReceipt(op, chatId, actionId, pre.card, secrets)
    return finish('success', {
      op, chatId, actionId,
      action: settleCard(pre.card, mapped),
      receipt: mapped,
      sent: 'yes',
      userText: settleText(op, mapped),
    }, secrets)
  }

  /** withdraw/pick gate: booking + done. */
  function withdrawGate(pre, op, chatId, actionId, secrets) {
    if (!pre.raw) {
      return finish('error', {
        op, chatId, actionId, actions: pre.actions, sent: 'no',
        userText: TEXT.notFound, error: { code: 'action_not_found', message: TEXT.notFound },
      }, secrets)
    }
    const card = pre.card
    if (card.kind !== 'booking') {
      return finish('error', {
        op, chatId, actionId, action: card, sent: 'no',
        userText: '该卡不是预约卡，未发送。', error: { code: 'not_booking', message: '该卡不是预约卡，未发送。' },
      }, secrets)
    }
    if (card.status !== 'done') {
      const message = `该预约当前为 ${card.status}，不能撤回。`
      return finish('error', {
        op, chatId, actionId, action: card, sent: 'no',
        userText: message, error: { code: 'not_done', message },
      }, secrets)
    }
    return null
  }

  async function doWithdraw(value, opts, secrets, pre, route) {
    const { op, chatId, actionId } = value
    const gate = withdrawGate(pre, op, chatId, actionId, secrets)
    if (gate) return gate
    if (opts.signal?.aborted) return abortedResult(op, chatId, actionId, pre.card)

    let previewOpts = opts
    if (!route.campus) {
      try {
        previewOpts = await withCampusAuthorization(
          route.client,
          `/api/actions/${encodeURIComponent(actionId)}/cancellation/preview`,
          opts,
        )
      } catch (error) {
        return authorizationFailure(op, chatId, actionId, pre.card, error, secrets)
      }
    }
    let preview
    try {
      preview = await route.client.previewCancellation(actionId, value.orderNumber, previewOpts)
    } catch (error) {
      return postFailure(op, chatId, actionId, pre.card, error, secrets)
    }

    if (isRecord(preview) && Array.isArray(preview.choices)) {
      return finish('success', {
        op, chatId, actionId,
        action: pre.card,
        choices: mapChoices(preview.choices, secrets),
        sent: 'yes',
        userText: serverText(preview.message, secrets, '有多笔可取消订单，请选择一笔。'),
      }, secrets)
    }

    if (isRecord(preview) && preview.action === null) {
      const actions = await bestEffortActions(chatId, opts, secrets, route)
      return finish('success', {
        op, chatId, actionId,
        action: null,
        actions,
        sent: 'yes',
        userText: serverText(preview.message, secrets, '校方记录已取消。'),
      }, secrets)
    }

    if (isRecord(preview) && isRecord(preview.action)) {
      const cancelCard = mapActionCard(preview.action, secrets)
      if (!cancelCard || !cancelCard.id) {
        return finish('error', {
          op, chatId, actionId, action: pre.card, sent: 'yes',
          userText: '撤回复核回执格式无效。',
          error: { code: 'invalid_response', message: 'EIT Nexus 返回的取消卡格式无效。' },
        }, secrets)
      }
      if (opts.signal?.aborted) return abortedResult(op, chatId, actionId, cancelCard, 'yes')
      let confirmOpts = opts
      if (!route.campus) {
        try {
          confirmOpts = await withCampusAuthorization(route.client, `/api/actions/${encodeURIComponent(cancelCard.id)}/confirm`, opts)
        } catch (error) {
          return authorizationFailure(op, chatId, actionId, cancelCard, error, secrets, 'yes')
        }
      }
      let receipt
      try {
        receipt = await route.client.confirmAction(cancelCard.id, confirmOpts)
      } catch (error) {
        return postFailure(op, chatId, actionId, cancelCard, error, secrets)
      }
      const mapped = mapReceipt(receipt, secrets)
      if (!mapped) return invalidReceipt(op, chatId, actionId, cancelCard, secrets)
      const actions = await bestEffortActions(chatId, opts, secrets, route)
      return finish('success', {
        op, chatId, actionId,
        action: settleCard(cancelCard, mapped),
        receipt: mapped,
        actions,
        sent: 'yes',
        userText: withdrawText(mapped),
      }, secrets)
    }

    return finish('error', {
      op, chatId, actionId, action: pre.card, sent: 'yes',
      userText: '撤回复核回执格式无效。',
      error: { code: 'invalid_response', message: 'EIT Nexus 返回的撤回复核格式无效。' },
    }, secrets)
  }

  async function doCheck(value, opts, secrets, pre, route) {
    const { chatId, actionId } = value
    if (!pre.raw) {
      return finish('error', {
        op: 'check', chatId, actionId, actions: pre.actions, sent: 'no',
        userText: TEXT.notFound, error: { code: 'action_not_found', message: TEXT.notFound },
      }, secrets)
    }
    const card = pre.card
    if (card.status !== 'unknown' && card.status !== 'running') {
      const message = `该卡当前为 ${card.status}，无需核对校方记录。`
      return finish('error', {
        op: 'check', chatId, actionId, action: card, sent: 'no',
        userText: message, error: { code: 'not_checkable', message },
      }, secrets)
    }
    if (opts.signal?.aborted) return abortedResult('check', chatId, actionId, card)
    let receipt
    try {
      receipt = await route.client.checkReceipt(actionId, opts)
    } catch (error) {
      return postFailure('check', chatId, actionId, card, error, secrets)
    }
    const mapped = mapReceipt(receipt, secrets)
    if (!mapped) return invalidReceipt('check', chatId, actionId, card, secrets)
    return finish('success', {
      op: 'check', chatId, actionId,
      action: settleCard(card, mapped),
      receipt: mapped,
      sent: 'yes',
      userText: checkText(mapped),
    }, secrets)
  }

  async function doRefresh(value, opts, secrets, route) {
    const { chatId } = value
    let chat
    try {
      chat = await route.client.getChat(chatId, opts)
    } catch (error) {
      return finish('error', {
        op: 'refresh', chatId, sent: 'no',
        ...(value.silent ? { silent: true } : {}),
        userText: '刷新失败，可重试。', error: errorPayload(error, secrets),
      }, secrets)
    }
    const actions = mapActions(isRecord(chat) ? chat.actions : [], secrets)
    return finish('success', {
      op: 'refresh', chatId, actions, sent: 'no',
      ...(value.silent ? { silent: true } : {}),
      inFlight: inFlight(chatId),
      userText: `已刷新，共 ${actions.length} 张动作卡。`,
    }, secrets)
  }

  async function execute(value, exec, secrets, opts, route) {
    const { op, chatId, actionId } = value
    if (op === 'refresh') return doRefresh(value, opts, secrets, route)
    let pre
    try {
      pre = await preflight(chatId, actionId, opts, route)
    } catch (error) {
      return finish('error', {
        op, chatId, actionId, sent: 'no',
        userText: TEXT.preflightFailed, error: errorPayload(error, secrets),
      }, secrets)
    }
    if (op === 'confirm' || op === 'decline') return doSettle(value, opts, secrets, pre, route)
    if (op === 'withdraw' || op === 'pick') return doWithdraw(value, opts, secrets, pre, route)
    if (op === 'check') return doCheck(value, opts, secrets, pre, route)
    return finish('error', {
      op, chatId, actionId, sent: 'no',
      userText: '未知的预约操作。', error: { code: 'invalid_arguments', message: '未知的预约操作。' },
    }, secrets)
  }

  /**
   * Run one `/eit-booking` invocation.
   * @param {unknown} rawInput
   * @param {{signal?: AbortSignal}} [exec]
   * @returns {Promise<{kind: 'success'|'error', text: string}>}
   */
  async function run(rawInput, exec = {}) {
    const parsed = parseBookingCommand(rawInput)
    if (!parsed.ok) {
      return finish('error', {
        op: 'invalid', chatId: '',
        userText: parsed.error.message,
        sent: 'no',
        error: { code: 'invalid_arguments', message: parsed.error.message },
      })
    }
    const value = parsed.value
    const { op, chatId, actionId } = value

    if (op === 'keep') {
      return finish('success', { op, chatId, actionId, userText: TEXT.keep, sent: 'no' })
    }

    const group = LOCK_GROUP[op]
    const key = group ? lockKey(chatId, actionId, group) : null
    if (key && locks.has(key)) {
      return finish('error', {
        op, chatId, actionId, sent: 'no',
        userText: TEXT.inFlight, error: { code: 'in_flight', message: TEXT.inFlight },
      })
    }
    if (key) locks.set(key, { chatId, actionId, group })
    try {
      const signal = exec?.signal
      if (signal?.aborted) {
        return finish('error', {
          op, chatId, actionId, sent: 'no',
          userText: TEXT.aborted, error: { code: 'aborted', message: TEXT.aborted },
        })
      }
      // The campus context is a local, chat-free namespace: the Campus Agent
      // owns its school session, so no Nexus credential is resolved and no
      // cookie or authorization envelope is ever attached.
      if (chatId === CAMPUS_CONTEXT_ID) {
        let route
        try {
          route = campusRoute()
        } catch (error) {
          return finish('error', {
            op, chatId, actionId, sent: 'no',
            userText: error.message, error: { code: 'invalid_config', message: error.message },
          })
        }
        // School selection/review/submit waits can exceed the short public-read
        // timeout. Use the longer business-round budget for card operations;
        // refresh remains a quick read. An expired running lease still recovers
        // conservatively if the process itself is killed.
        const opts = {
          signal,
          secrets: [],
          timeoutMs: op === 'refresh' ? settings.timeoutMs : settings.chatTimeoutMs,
        }
        return await execute(value, exec, [], opts, route)
      }
      const route = { campus: false, client }
      let session = { cookie: '', campusEnvelope: '' }
      try {
        session = await resolveNexusCredentials({ credentials, env, name: settings.sessionCookieEnv })
      } catch (error) {
        if (error?.code === 'invalid_credential' || error?.code === 'credential_unavailable') {
          return finish('error', {
            op, chatId, actionId, sent: 'no', userText: error.message,
            error: { code: error.code, message: error.message },
          })
        }
      }
      const { cookie, campusEnvelope } = session
      if (!cookie) {
        return finish('error', {
          op, chatId, actionId, sent: 'no',
          userText: TEXT.missingCredential,
          error: { code: 'missing_credential', message: TEXT.missingCredential },
        })
      }
      const secrets = campusEnvelope ? [cookie, campusEnvelope] : [cookie]
      const opts = {
        headers: { cookie: `eit_session=${cookie}` },
        signal,
        secrets,
        campusEnvelope,
        timeoutMs: settings.timeoutMs,
      }
      return await execute(value, exec, secrets, opts, route)
    } finally {
      if (key) locks.delete(key)
    }
  }

  return { run, inFlight }
}

/**
 * Register the `eit-booking` Host command. The caller (plugin entry) owns the
 * registration lifecycle; `recordInput` is left at its default `true` so the
 * projection can correlate each run with its actionId.
 *
 * @param {{commands: {register: (definition: object) => unknown}}} ctx
 * @param {{settings: object, client: object, campusClient?: object, credentials?: object, env?: object}} context
 */
export function registerBookingCommand(ctx, context) {
  if (!ctx || typeof ctx.commands?.register !== 'function') {
    throw new Error('eit-booking 需要 DSH 的 commands 服务。')
  }
  const service = createBookingService(context)
  return ctx.commands.register({
    name: BOOKING_COMMAND_NAME,
    description: 'EIT 预约卡片的人工操作入口（确认/放弃/撤回/保留/选单/刷新/核对）；chatId=campus 走本地校园工具服务，其余走 EIT Nexus。',
    input: { hint: '<confirm|decline|withdraw|keep|pick|refresh|check> <chatId> [actionId] [orderNumber]' },
    handler: async ({ rawInput, signal }) => service.run(rawInput, { signal }),
  })
}