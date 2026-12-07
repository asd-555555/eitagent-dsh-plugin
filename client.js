/**
 * EIT Nexus booking cards — self-contained browser artifact for DeepSeek Harness.
 *
 * The Host loads this file as a lazy client module. It registers three views:
 *   - tool.call.toolview        key = eit_nexus_chat
 *   - conversation.chat.commandview key = eit-booking
 *   - plugins.row.config        key = @asd-555555/eitagent-dsh-plugin#eitagent-nexus
 *
 * No DSH Client implementation package is imported: only React comes from the
 * browser module table. Every visible string goes through ctx.locale, every
 * style uses --dsw-alias-* theme tokens, and every registered resource is
 * owned by ctx.effect or ctx.slots.inject so unloading the plugin releases it.
 */
window.__ModuleLoader__.load({
  id: '@asd-555555/eitagent-dsh-plugin',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const LOCALE_NS = 'eitBooking'
    const TOOL_NAME = 'eit_nexus_chat'
    const CAMPUS_BOOKING_TOOL_NAME = 'eit_campus_booking_prepare'
    const COMMAND_NAME = 'eit-booking'
    const ROW_KEY = '@asd-555555/eitagent-dsh-plugin#eitagent-nexus'
    const PROJECTION_KEY = 'eit-booking'
    const BOOKING_KIND = 'booking'
    const PRESENTATION_VERSION = 1
    const MAX_CARDS = 10
    const MAX_INFO_CARDS = 4
    const MAX_INFO_EVENTS = 24
    const MAX_INFO_GROUPS = 16
    const MAX_INFO_SLOTS = 32
    const MAX_INFO_NOTICES = 8
    const INFO_CARD_KINDS = ['schedule', 'venue_availability', 'query_summary']
    const CHAT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
    const ACTION_ID = CHAT_ID
    const ORDER_NUMBER = /^[A-Za-z0-9_-]{1,80}$/
    const CONFIG_FIELDS = ['baseUrl', 'campusApiUrl', 'campusAutoStart', 'timeoutMs', 'chatTimeoutMs', 'enableChat', 'sessionCookieEnv']
    const DEFAULT_CAMPUS_API_URL = 'http://127.0.0.1:8790'
    const LOOPBACK_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/i
    const CONNECTION_STATUSES = ['missing', 'configured', 'expired', 'connected', 'unavailable', 'invalid']
    const MAX_ENVELOPE_BYTES = 512 * 1024
    const FALLBACK_CHAT_ID = ''

    const zh = {
      title: '预约卡片',
      infoTitle: '查询信息',
      chatIdLabel: '会话 {chatId}',
      campusContextLabel: '校园预约 · 直连校方系统',
      preparing: '正在准备预约卡片…',
      waiting: '等待工具结果…',
      noCards: '没有预约卡片',
      infoScheduleEmpty: '未显示课程不等于确认无课',
      infoNoSlots: '没有可约时段',
      infoNotices: '提示',
      infoSource: '来源',
      infoCheckedAt: '核对时间 {time}',
      infoFree: '免费',
      infoPaid: '收费',
      infoPrice: '收费 {price}',
      refresh: '刷新状态',
      refreshing: '正在刷新…',
      check: '核对校方记录',
      checking: '正在核对…',
      confirm: '确认提交',
      decline: '放弃',
      withdraw: '撤回',
      keep: '保留',
      keepUncertain: '保留并停止操作',
      keepUncertainNote: '不发送请求；若撤回已生效，以刷新后的校方状态为准。',
      pick: '撤回此订单',
      submitting: '提交中…',
      declining: '正在放弃…',
      withdrawing: '正在核对…',
      withdrawBusy: '正在撤回…',
      keeping: '正在记录…',
      kept: '已保留（仅本机记录）',
      keptOriginal: '已保留原预约',
      withdrawn: '已撤回',
      withdrawUnknown: '撤回结果待核实，只可核对或刷新',
      withdrawFailed: '撤回未成功：{message}',
      alreadyCancelled: '校方记录已取消',
      commandDone: '已完成',
      commandFailed: '操作未完成',
      commandRunning: '处理中…',
      noChanges: '没有修改',
      statusPending: '待确认',
      statusSubmitting: '提交中',
      statusRunning: '等待校方回执',
      statusDone: '已提交',
      statusUnknown: '待核实',
      statusFailed: '失败',
      statusExpired: '已过期',
      statusCancelled: '已放弃',
      statusRevoked: '已撤回',
      statusKept: '已保留',
      statusOther: '状态 {status}',
      expiresIn: '约 {minutes} 分钟后过期',
      expiresAt: '有效至 {time}（约 {minutes} 分钟）',
      expiredAt: '已于 {time} 过期',
      expiredLocal: '可能已过期，请刷新状态',
      schedule: '课表核对',
      scheduleClear: '已核对课表',
      scheduleConflict: '课表冲突',
      schedulePartial: '部分核对',
      scheduleUnavailable: '无法核对',
      result: '结果',
      unknownNote: '结果不明，请到站点核对；不要重复提交。',
      staleNote: '上次操作可能已经发出，但还没收到结果；为避免重复操作，只能刷新或核对。',
      runningNote: '正在等待校方回执，可刷新状态。',
      failedNote: '失败：{message}',
      cancelledNote: '预约草稿已放弃。',
      revokedNote: '该预约已撤回。',
      confirmAgain: '失败或过期后不能原地重提，请重新生成预约卡。',
      withdrawTitle: '是否撤回',
      withdrawNote: '撤回会核对可取消订单并立即提交；保留不发起撤回请求。',
      orderTitle: '选择要撤回的订单',
      orderNote: '请选择一笔订单；选择后立即提交撤回，不会自动选择。',
      orderMissing: '订单信息不完整，请刷新状态。',
      orderKeptNote: '不选择则预约保持有效。',
      busyNote: '请求进行中，请稍候。',
      errorTransport: '命令执行失败：{message}',
      errorUnknownCommand: '命令未执行（未知或未受理）。',
      errorNetwork: '网络错误，请求可能未完成，请刷新核对。',
      configSummary: 'EIT Nexus 地址、学号密码登录、聊天开关与会话凭据',
      configTitle: 'EIT Nexus 配置',
      configNote: '聊天开启后会写会话和消息，可能触发校园业务；插件不会替你确认任何操作。',
      configLoginTitle: '使用学号和密码登录',
      configLoginNote: '学号和密码只用于这一次登录请求：点击登录后立即清空密码，不保存到配置、凭据或本地存储；登录成功会自动刷新连接状态。如需手动填写 Cookie，请展开下方的高级设置。',
      configLoginReentry: '会话过期、退出登录或修改密码后，需要重新输入学号和密码登录；插件不会保存密码，也不会自动重试登录。',
      configStudent: '学号',
      configStudentHint: '学校统一身份账号。',
      configPassword: '密码',
      configPasswordHint: '只在本次请求中使用，点击登录后立即从输入框清空。',
      configLogin: '登录',
      configLoginRunning: '正在登录…',
      configLoginMissing: '请填写学号和密码。',
      configLoginUnsupported: '当前环境未提供登录请求。',
      configLoginSuccess: '登录成功，连接状态已刷新。',
      configLoginFailed: '登录未成功：{message}',
      configLoginNetwork: '网络错误，登录结果未确认，请重试。',
      configAdvanced: '高级设置：手动填写会话 Cookie',
      configBaseUrl: 'Nexus 地址',
      configBaseUrlHint: 'https 地址，或回环地址使用 http。',
      configCampusApiUrl: '校园场馆服务地址',
      configCampusApiUrlHint: '本机校园场馆服务的地址，默认 http://127.0.0.1:8790；仅回环地址可用 http，其他地址必须 https。',
      configCampusApiUrlNote: '用于查询场馆和生成预约草稿，与上方的 Nexus 地址互不影响；服务在需要时自动启动，不影响 Nexus 搜索或登录。',
      configCampusAutoStart: '调用时自动启动',
      configCampusAutoStartHint: '调用时自动启动，结束后仅关闭插件拉起的进程；已运行的服务不会被关闭。',
      configTimeout: '公开请求超时（毫秒）',
      configChatTimeout: '聊天超时（毫秒）',
      configEnableChat: '开启聊天',
      configSessionCookieEnv: '会话凭据记录名',
      configSessionCookieEnvHint: '登录信息在本机的保存名称；留空时改用环境变量。',
      configSave: '保存',
      configSaving: '正在保存…',
      configSaved: '已保存',
      configSavedRestart: '已保存；聊天开关变更正在重载插件。',
      configDiscard: '放弃修改',
      configCookie: '会话 Cookie',
      configCookieHint: '只保存在本机；已填写的值不会显示出来。',
      configCookieSet: '保存 Cookie',
      configCookieClear: '清除 Cookie',
      configCookieSaved: '已保存到凭据记录',
      configCookieCleared: '已清除，改用环境变量中的值',
      configCredential: '凭据状态',
      configCredReading: '正在读取凭据状态…',
      configConfigured: '已配置',
      configNotConfigured: '未配置',
      configSource: '来源',
      configSourceFile: '本机保存的登录信息',
      configSourceEnv: '环境变量',
      configWritable: '可写',
      configReadonly: '只读',
      configCheck: '检查连接',
      configChecking: '正在检查…',
      configConnection: '连接状态',
      configCheckedAt: '检查时间 {time}',
      configStatusMissing: '未设置',
      configStatusConfigured: '已配置',
      configStatusExpired: '已过期',
      configStatusConnected: '可连接',
      configStatusUnavailable: '不可用',
      configStatusInvalid: '格式无效',
      configReading: '正在读取配置…',
      configUnavailable: '当前环境无法保存配置。',
      configConflict: '保存被拒绝，配置可能已被其他窗口修改，请重新打开页面。',
      configInvalidBaseUrl: '地址必须是 https，或 http 回环地址，且不能带账号、查询串或片段。',
      configInvalidCampusApiUrl: '校园场馆服务地址必须是 http 回环地址或 https，且不能带账号、查询串或片段。',
      configInvalidTimeout: '超时必须是不超过 600000 的正整数。',
      configInvalidRef: '凭据记录名只能包含字母、数字、下划线，且不能以数字开头。',
      configCheckUnsupported: '当前环境未提供连接检查。',
      configCredUnavailable: '当前环境未提供凭据服务。',
      configLoadFailed: '读取凭据状态失败：{message}',
      configSaveFailed: '保存失败：{message}',
      configCookieFailed: '写入 Cookie 失败：{message}',
      configNoForm: '此页面未提供配置表单。',
    }

    const en = {
      title: 'Booking cards',
      infoTitle: 'Query information',
      chatIdLabel: 'Chat {chatId}',
      campusContextLabel: 'Campus booking · direct to the school system',
      preparing: 'Preparing booking cards…',
      waiting: 'Waiting for the tool result…',
      noCards: 'No booking cards',
      infoScheduleEmpty: 'No listed courses does not confirm a free day.',
      infoNoSlots: 'No bookable slots',
      infoNotices: 'Notices',
      infoSource: 'Source',
      infoCheckedAt: 'Checked {time}',
      infoFree: 'Free',
      infoPaid: 'Paid',
      infoPrice: 'Paid {price}',
      refresh: 'Refresh status',
      refreshing: 'Refreshing…',
      check: 'Check school record',
      checking: 'Checking…',
      confirm: 'Confirm and submit',
      decline: 'Discard',
      withdraw: 'Withdraw',
      keep: 'Keep',
      keepUncertain: 'Keep and stop here',
      keepUncertainNote: 'Sends no request. If a withdrawal took effect, the refreshed school record prevails.',
      pick: 'Withdraw this order',
      submitting: 'Submitting…',
      declining: 'Discarding…',
      withdrawing: 'Checking…',
      withdrawBusy: 'Withdrawing…',
      keeping: 'Recording…',
      kept: 'Kept (local record only)',
      keptOriginal: 'Original booking kept',
      withdrawn: 'Withdrawn',
      withdrawUnknown: 'Withdrawal result is unknown; only check or refresh.',
      withdrawFailed: 'Withdrawal failed: {message}',
      alreadyCancelled: 'The school record is already cancelled',
      commandDone: 'Done',
      commandFailed: 'Not completed',
      commandRunning: 'Working…',
      noChanges: 'No changes',
      statusPending: 'Pending',
      statusSubmitting: 'Submitting',
      statusRunning: 'Waiting for the school',
      statusDone: 'Submitted',
      statusUnknown: 'Unknown',
      statusFailed: 'Failed',
      statusExpired: 'Expired',
      statusCancelled: 'Discarded',
      statusRevoked: 'Withdrawn',
      statusKept: 'Kept',
      statusOther: 'Status {status}',
      expiresIn: 'Expires in about {minutes} min',
      expiresAt: 'Valid until {time} (about {minutes} min)',
      expiredAt: 'Expired at {time}',
      expiredLocal: 'May have expired; refresh the status.',
      schedule: 'Schedule check',
      scheduleClear: 'Schedule checked',
      scheduleConflict: 'Schedule conflict',
      schedulePartial: 'Partially checked',
      scheduleUnavailable: 'Could not check the schedule',
      result: 'Result',
      unknownNote: 'The result is unknown. Check the site; do not submit again.',
      staleNote: 'The previous action may have been sent, but no result came back. Only refresh or check to avoid doing it twice.',
      runningNote: 'Waiting for the school receipt; you can refresh the status.',
      failedNote: 'Failed: {message}',
      cancelledNote: 'The booking draft was discarded.',
      revokedNote: 'This booking was withdrawn.',
      confirmAgain: 'After a failure or expiry, create a new booking card instead of resubmitting.',
      withdrawTitle: 'Withdraw this booking?',
      withdrawNote: 'Withdraw checks cancellable orders and submits immediately; Keep sends no withdrawal request.',
      orderTitle: 'Choose an order to withdraw',
      orderNote: 'Choose one order; withdrawal starts immediately and nothing is chosen automatically.',
      orderMissing: 'Order information is incomplete; refresh the status.',
      orderKeptNote: 'If you choose nothing, the booking stays active.',
      busyNote: 'A request is in progress; please wait.',
      errorTransport: 'Command failed: {message}',
      errorUnknownCommand: 'The command was not executed (unknown or not admitted).',
      errorNetwork: 'Network error; the request may not have completed. Refresh and check.',
      configSummary: 'EIT Nexus address, student sign-in, chat switch, and session credential',
      configTitle: 'EIT Nexus configuration',
      configNote: 'Enabling chat writes sessions and messages and may trigger campus actions; the plugin never confirms anything for you.',
      configLoginTitle: 'Sign in with student ID and password',
      configLoginNote: 'The student ID and password are used for this one sign-in request only: the password is cleared immediately when you click Sign in and is never written to configuration, credentials, or local storage. A successful sign-in refreshes the connection state. To enter a cookie manually, expand Advanced settings below.',
      configLoginReentry: 'If the session expires, you sign out, or your password changes, enter your student ID and password again to sign in. The plugin never stores the password and never retries sign-in automatically.',
      configStudent: 'Student ID',
      configStudentHint: 'Your campus single sign-on account.',
      configPassword: 'Password',
      configPasswordHint: 'Used only for this request; the field is cleared as soon as you click Sign in.',
      configLogin: 'Sign in',
      configLoginRunning: 'Signing in…',
      configLoginMissing: 'Enter both your student ID and your password.',
      configLoginUnsupported: 'This environment does not provide sign-in requests.',
      configLoginSuccess: 'Signed in; the connection state was refreshed.',
      configLoginFailed: 'Sign-in failed: {message}',
      configLoginNetwork: 'Network error; the sign-in result is unconfirmed. Try again.',
      configAdvanced: 'Advanced settings: enter a session cookie manually',
      configBaseUrl: 'Nexus address',
      configBaseUrlHint: 'An https address, or http for a loopback host.',
      configCampusApiUrl: 'Campus venue service address',
      configCampusApiUrlHint: 'Address of the campus venue service on this computer; default http://127.0.0.1:8790. Use http only for a loopback host, otherwise https.',
      configCampusApiUrlNote: 'Used for venue queries and booking drafts, independent of the Nexus address above. The service starts when needed and affects neither Nexus search nor sign-in.',
      configCampusAutoStart: 'Start automatically on a call',
      configCampusAutoStartHint: 'Started automatically when called; afterwards only the process this plugin started is stopped. Services that are already running are left alone.',
      configTimeout: 'Public request timeout (ms)',
      configChatTimeout: 'Chat timeout (ms)',
      configEnableChat: 'Enable chat',
      configSessionCookieEnv: 'Session credential record',
      configSessionCookieEnvHint: 'Name under which your sign-in is saved on this computer; leave it empty to use the environment variable.',
      configSave: 'Save',
      configSaving: 'Saving…',
      configSaved: 'Saved',
      configSavedRestart: 'Saved. The chat switch is reloading the plugin.',
      configDiscard: 'Discard changes',
      configCookie: 'Session cookie',
      configCookieHint: 'Saved only on this computer; a value already entered is never shown.',
      configCookieSet: 'Save cookie',
      configCookieClear: 'Clear cookie',
      configCookieSaved: 'Saved to the credential record',
      configCookieCleared: 'Cleared; the environment variable is used instead',
      configCredential: 'Credential status',
      configCredReading: 'Reading credential status…',
      configConfigured: 'Configured',
      configNotConfigured: 'Not configured',
      configSource: 'Source',
      configSourceFile: 'Sign-in saved on this computer',
      configSourceEnv: 'Environment variable',
      configWritable: 'writable',
      configReadonly: 'read-only',
      configCheck: 'Check connection',
      configChecking: 'Checking…',
      configConnection: 'Connection',
      configCheckedAt: 'Checked at {time}',
      configStatusMissing: 'Not set',
      configStatusConfigured: 'Configured',
      configStatusExpired: 'Expired',
      configStatusConnected: 'Reachable',
      configStatusUnavailable: 'Unavailable',
      configStatusInvalid: 'Invalid format',
      configReading: 'Reading configuration…',
      configUnavailable: 'Configuration cannot be saved in this environment.',
      configConflict: 'The save was rejected; the configuration may have changed in another window. Reopen this page.',
      configInvalidBaseUrl: 'Use https, or http only for a loopback host, with no credentials, query, or fragment.',
      configInvalidCampusApiUrl: 'Use http only for a loopback host, or https, with no credentials, query, or fragment.',
      configInvalidTimeout: 'The timeout must be a positive integer no larger than 600000.',
      configInvalidRef: 'The record name may contain only letters, digits, and underscores, and must not start with a digit.',
      configCheckUnsupported: 'This environment does not provide a connection check.',
      configCredUnavailable: 'This environment does not provide the credential service.',
      configLoadFailed: 'Could not read the credential status: {message}',
      configSaveFailed: 'Could not save: {message}',
      configCookieFailed: 'Could not write the cookie: {message}',
      configNoForm: 'This page does not provide a configuration form.',
    }

    const CSS = [
      '.eitb-root{display:flex;flex-direction:column;gap:8px;margin:4px 0;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.45;}',
      '.eitb-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
      '.eitb-title{font-weight:600;}',
      '.eitb-muted{color:var(--dsw-alias-label-tertiary);}',
      '.eitb-secondary{color:var(--dsw-alias-label-secondary);}',
      '.eitb-chatid{font-size:12px;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere;}',
      '.eitb-badge{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:1px 8px;font-size:12px;color:var(--dsw-alias-label-secondary);background:transparent;white-space:nowrap;}',
      '.eitb-badge[data-tone="brand"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);}',
      '.eitb-badge[data-tone="success"]{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary);}',
      '.eitb-badge[data-tone="warn"]{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-label);}',
      '.eitb-badge[data-tone="error"]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);}',
      '.eitb-badge[data-tone="muted"]{color:var(--dsw-alias-label-tertiary);}',
      '.eitb-card{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-card-fill);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:8px;max-width:100%;box-sizing:border-box;}',
      '.eitb-card[data-done="true"]{border-color:var(--dsw-alias-border-l1);}',
      '.eitb-summary{white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary);}',
      '.eitb-note{white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary);}',
      '.eitb-note[data-kind="error"]{color:var(--dsw-alias-state-error-primary);}',
      '.eitb-note[data-kind="warn"]{color:var(--dsw-alias-state-warn-label);}',
      '.eitb-schedule{border-left:3px solid var(--dsw-alias-state-warn-primary);padding-left:8px;display:flex;flex-direction:column;gap:2px;}',
      '.eitb-schedule[data-status="clear"]{border-left-color:var(--dsw-alias-state-success-primary);}',
      '.eitb-info{display:flex;flex-direction:column;gap:8px;}',
      '.eitb-info-card{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-card-fill);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:6px;max-width:100%;box-sizing:border-box;}',
      '.eitb-info-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;}',
      '.eitb-info-title{font-weight:600;}',
      '.eitb-info-summary{white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary);}',
      '.eitb-info-list{display:flex;flex-direction:column;gap:4px;}',
      '.eitb-info-line{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;}',
      '.eitb-info-time{color:var(--dsw-alias-label-secondary);white-space:nowrap;font-variant-numeric:tabular-nums;}',
      '.eitb-info-name{overflow-wrap:anywhere;}',
      '.eitb-info-groups{display:flex;flex-direction:column;gap:8px;}',
      '.eitb-info-group{border-left:3px solid var(--dsw-alias-border-l2);padding-left:8px;display:flex;flex-direction:column;gap:4px;}',
      '.eitb-info-group-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;}',
      '.eitb-info-venue{font-weight:600;}',
      '.eitb-info-slots{display:flex;flex-direction:column;gap:2px;}',
      '.eitb-info-notices{display:flex;flex-direction:column;gap:2px;}',
      '.eitb-info-note{white-space:pre-wrap;overflow-wrap:anywhere;color:var(--dsw-alias-state-warn-label);font-size:12px;}',
      '.eitb-info-source{font-size:12px;}',
      '.eitb-info-link{color:var(--dsw-alias-brand-primary);text-decoration:underline;overflow-wrap:anywhere;}',
      '.eitb-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center;}',
      '.eitb-btn{font:inherit;font-size:13px;line-height:1.2;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:8px;padding:5px 10px;cursor:pointer;min-height:28px;}',
      '.eitb-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);}',
      '.eitb-btn:focus-visible{outline:2px solid var(--dsw-alias-border-selected);outline-offset:1px;}',
      '.eitb-btn:disabled{opacity:.5;cursor:not-allowed;}',
      '.eitb-btn[data-primary="true"]{background:var(--dsw-alias-button-primary-fill);border-color:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-on-color);}',
      '.eitb-btn[data-primary="true"]:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);}',
      '.eitb-btn[data-danger="true"]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);}',
      '.eitb-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}',
      '.eitb-stack{display:flex;flex-direction:column;gap:6px;}',
      '.eitb-field{display:flex;flex-direction:column;gap:4px;}',
      '.eitb-label{font-size:12px;color:var(--dsw-alias-label-secondary);}',
      '.eitb-input{font:inherit;font-size:13px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:5px 8px;min-height:30px;box-sizing:border-box;}',
      '.eitb-input:focus-visible{outline:2px solid var(--dsw-alias-border-selected);outline-offset:1px;}',
      '.eitb-input:disabled{opacity:.5;}',
      '.eitb-hint{font-size:12px;color:var(--dsw-alias-label-tertiary);}',
      '.eitb-sep{height:1px;background:var(--dsw-alias-border-l2);border:0;margin:2px 0;}',
      '.eitb-choice{display:flex;align-items:center;justify-content:space-between;gap:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:6px 8px;}',
      '.eitb-command{display:flex;align-items:center;gap:8px;flex-wrap:wrap;color:var(--dsw-alias-label-secondary);font-size:12px;}',
      '.eitb-command [data-kind="error"]{color:var(--dsw-alias-state-error-primary);}',
      '.eitb-config{display:flex;flex-direction:column;gap:12px;max-width:560px;}',
      '.eitb-details{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:8px 10px;box-sizing:border-box;}',
      '.eitb-details>summary{cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary);}',
      '.eitb-details[open]>summary{margin-bottom:8px;}',
      '.eitb-details-body{display:flex;flex-direction:column;gap:10px;}',
      '.eitb-switch{display:flex;align-items:center;gap:8px;}',
      '.eitb-switch input{accent-color:var(--dsw-alias-brand-primary);}',
      '.eitb-live{min-height:0;}',
    ].join('\n')

    // Module-level guards. A page load refreshes once per session/chat; clicks
    // are de-duplicated even when React has not re-rendered a disabled button yet.
    const autoRefreshed = new Set()
    const inflight = new Set()
    const lockedActions = new Set()

    function isRecord(value) {
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    }

    function text(value, max) {
      if (typeof value !== 'string') return ''
      const limit = typeof max === 'number' ? max : 400
      return value.length > limit ? value.slice(0, limit) : value
    }

    function stripFence(value) {
      let out = String(value || '').trim()
      if (out.startsWith('```')) {
        out = out.replace(/^```[A-Za-z0-9_-]*\s*/, '')
        out = out.replace(/\s*```$/, '')
      }
      return out.trim()
    }

    function safePlain(value, max) {
      const out = stripFence(value)
      if (!out) return ''
      const first = out.charAt(0)
      if (first === '{' || first === '[') return ''
      return text(out, max || 240)
    }

    function parseJsonObject(value) {
      if (typeof value !== 'string') return null
      const raw = stripFence(value)
      if (!raw || raw.length > MAX_ENVELOPE_BYTES) return null
      if (raw.charAt(0) !== '{') return null
      try {
        const parsed = JSON.parse(raw)
        return isRecord(parsed) ? parsed : null
      } catch {
        return null
      }
    }

    function parseEnvelope(value) {
      const parsed = parseJsonObject(value)
      if (!parsed) return null
      return parsed
    }

    function trFor(t) {
      return typeof t === 'function' ? t : (key) => (typeof zh[key] === 'string' ? zh[key] : key)
    }

    function sourceLabel(tr, source) {
      if (!source) return ''
      if (source === 'env') return tr('configSourceEnv')
      if (source === 'file' || source === 'document' || source === 'store') return tr('configSourceFile')
      return text(source, 60)
    }

    function knownStatus(value) {
      return [
        'pending', 'submitting', 'running', 'done', 'unknown', 'failed',
        'expired', 'cancelled', 'revoked', 'kept',
      ].includes(value)
    }

    function statusTone(status) {
      if (status === 'pending' || status === '') return 'neutral'
      if (status === 'submitting' || status === 'running') return 'brand'
      if (status === 'done') return 'success'
      if (status === 'unknown') return 'warn'
      if (status === 'failed' || status === 'expired') return 'error'
      return 'muted'
    }

    function statusLabel(tr, status) {
      if (status === 'pending') return tr('statusPending')
      if (status === 'submitting') return tr('statusSubmitting')
      if (status === 'running') return tr('statusRunning')
      if (status === 'done') return tr('statusDone')
      if (status === 'unknown') return tr('statusUnknown')
      if (status === 'failed') return tr('statusFailed')
      if (status === 'expired') return tr('statusExpired')
      if (status === 'cancelled') return tr('statusCancelled')
      if (status === 'revoked') return tr('statusRevoked')
      if (status === 'kept') return tr('statusKept')
      return status ? tr('statusOther', { status: text(status, 40) }) : tr('statusPending')
    }

    function normalizeWithdrawal(value) {
      if (typeof value === 'string') return { status: value, message: '' }
      if (!isRecord(value)) return { status: '', message: '' }
      return {
        status: typeof value.status === 'string' ? value.status : '',
        message: typeof value.message === 'string' ? value.message : '',
        actionId: typeof value.actionId === 'string' ? value.actionId : '',
      }
    }

    function withdrawKind(status) {
      if (status === 'done' || status === 'withdrawn' || status === 'success' || status === 'completed' || status === 'revoked') return 'done'
      if (status === 'unknown') return 'unknown'
      if (status === 'running') return 'running'
      if (status === 'failed' || status === 'expired') return 'failed'
      if (status === 'already_cancelled') return 'already_cancelled'
      if (status === 'cancelled') return 'kept_original'
      return ''
    }

    function readOverlay(overlays, actionId) {
      const raw = isRecord(overlays) && isRecord(overlays[actionId]) ? overlays[actionId] : {}
      return {
        pending: Array.isArray(raw.pending) ? raw.pending.filter(isRecord) : [],
        kept: raw.kept === true,
        choices: Array.isArray(raw.choices) ? raw.choices : [],
        withdrawal: normalizeWithdrawal(raw.withdrawal),
        uncertain: isRecord(raw.uncertain) && typeof raw.uncertain.op === 'string'
          ? { op: raw.uncertain.op, message: typeof raw.uncertain.message === 'string' ? raw.uncertain.message : '' }
          : null,
        message: typeof raw.message === 'string' ? raw.message : '',
        lastOp: typeof raw.lastOp === 'string' ? raw.lastOp : '',
      }
    }

    function mergeOverlay(projected, local) {
      const safeLocal = isRecord(local) ? local : {}
      const localWithdrawal = normalizeWithdrawal(safeLocal.withdrawal)
      return {
        pending: projected.pending,
        kept: projected.kept || safeLocal.kept === true,
        choices: projected.choices.length > 0
          ? projected.choices
          : (Array.isArray(safeLocal.choices) ? safeLocal.choices : []),
        withdrawal: projected.withdrawal.status ? projected.withdrawal : localWithdrawal,
        uncertain: projected.uncertain,
        message: projected.message || (typeof safeLocal.message === 'string' ? safeLocal.message : ''),
        lastOp: projected.lastOp || (typeof safeLocal.lastOp === 'string' ? safeLocal.lastOp : ''),
      }
    }

    function mergeCards(seedCards, projectedActions, patches) {
      const seed = new Map()
      for (const card of seedCards) {
        if (isRecord(card) && typeof card.id === 'string' && card.kind === BOOKING_KIND) {
          seed.set(card.id, card)
        }
      }
      const projected = new Map()
      const order = []
      for (const card of projectedActions) {
        if (!isRecord(card) || typeof card.id !== 'string' || card.kind !== BOOKING_KIND) continue
        if (!projected.has(card.id)) order.push(card.id)
        projected.set(card.id, { ...(projected.get(card.id) || {}), ...card })
      }
      for (const id of seed.keys()) {
        if (!projected.has(id)) order.push(id)
      }
      return order.slice(0, MAX_CARDS).map((id) => {
        const patch = isRecord(patches[id]) ? patches[id] : null
        return {
          ...(seed.get(id) || {}),
          ...(patch || {}),
          ...(projected.get(id) || {}),
        }
      })
    }

    function choiceValue(choice) {
      if (typeof choice === 'string') return ORDER_NUMBER.test(choice) ? choice : ''
      if (!isRecord(choice)) return ''
      for (const key of ['order_number', 'orderNumber', 'id']) {
        if (typeof choice[key] === 'string' && ORDER_NUMBER.test(choice[key])) return choice[key]
      }
      return ''
    }

    function choiceLabel(tr, choice) {
      if (typeof choice === 'string') return text(choice, 200)
      if (!isRecord(choice)) return tr('orderMissing')
      const details = ['venue', 'day', 'start', 'end', 'slots', 'court', 'ground', 'status']
        .map((key) => (typeof choice[key] === 'string' ? choice[key].trim() : ''))
        .filter(Boolean)
      if (details.length > 0) return text(details.join(' · '), 240)
      for (const key of ['label', 'summary', 'title', 'order_number', 'orderNumber', 'id']) {
        if (typeof choice[key] === 'string' && choice[key].trim()) return text(choice[key], 200)
      }
      return tr('orderMissing')
    }

    function pad2(value) {
      return value < 10 ? '0' + value : String(value)
    }

    function clockOf(epochSeconds) {
      const date = new Date(epochSeconds * 1000)
      return pad2(date.getHours()) + ':' + pad2(date.getMinutes())
    }

    function expiryText(tr, expires, now) {
      if (typeof expires !== 'number' || !Number.isFinite(expires) || expires <= 0) return ''
      const at = expires * 1000
      const time = clockOf(expires)
      if (at <= now) return tr('expiredAt', { time })
      const minutes = Math.max(1, Math.ceil((at - now) / 60000))
      return tr('expiresAt', { time, minutes })
    }

    function useMinuteNow() {
      const [now, setNow] = useState(() => Date.now())
      useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 30000)
        return () => clearInterval(timer)
      }, [])
      return now
    }

    function Field(props) {
      return h('label', { className: 'eitb-field' },
        h('span', { className: 'eitb-label' }, props.label),
        props.children,
        props.hint ? h('span', { className: 'eitb-hint' }, props.hint) : null,
      )
    }

    function Button(props) {
      return h('button', {
        type: 'button',
        className: 'eitb-btn',
        disabled: props.disabled === true,
        'aria-disabled': props.disabled === true ? 'true' : undefined,
        'aria-busy': props.busy === true ? 'true' : undefined,
        'data-primary': props.primary === true ? 'true' : undefined,
        'data-danger': props.danger === true ? 'true' : undefined,
        title: props.title || undefined,
        onClick: props.disabled === true ? undefined : props.onClick,
      }, props.children)
    }

    function Badge(props) {
      return h('span', {
        className: 'eitb-badge',
        'data-tone': props.tone || 'neutral',
      }, props.children)
    }

    function Note(props) {
      return h('div', {
        className: 'eitb-note',
        'data-kind': props.kind || 'info',
        role: props.kind === 'error' ? 'alert' : undefined,
        'aria-live': props.kind === 'error' ? 'assertive' : 'polite',
      }, props.children)
    }

    function ScheduleCheck(props) {
      const check = props.check
      if (!isRecord(check)) return null
      const status = typeof check.status === 'string' ? check.status : ''
      const message = typeof check.message === 'string' ? check.message : ''
      if (!status && !message) return null
      const labels = {
        clear: props.tr('scheduleClear'),
        conflict: props.tr('scheduleConflict'),
        partial: props.tr('schedulePartial'),
        unavailable: props.tr('scheduleUnavailable'),
      }
      const label = labels[status] || text(status, 40)
      return h('div', {
        className: 'eitb-schedule',
        'data-status': status || undefined,
      },
      h('span', { className: 'eitb-label' }, props.tr('schedule') + ' · ' + label),
      message ? h('span', { className: 'eitb-note' }, message) : null)
    }

    function WithdrawChoice(props) {
      const { card, status, overlay, tr, busy, busyOp, onOp } = props
      const kind = withdrawKind(overlay.withdrawal.status)
      const settledWithdrawal = kind === 'done' || kind === 'already_cancelled'
      if (status !== 'done' && !(status === 'revoked' && settledWithdrawal)) return null
      if (overlay.kept) {
        return h('div', { className: 'eitb-note' }, tr('kept'))
      }
      if (kind === 'done') {
        // The card note already reports the withdrawal; a second line here only
        // repeated "已撤回" under a card that still read "已提交".
        return null
      }
      if (kind === 'kept_original') {
        return h('div', { className: 'eitb-note' }, tr('keptOriginal'))
      }
      if (kind === 'already_cancelled') {
        return h('div', { className: 'eitb-stack' },
          h('div', { className: 'eitb-note' }, tr('alreadyCancelled')),
          h('div', { className: 'eitb-actions' },
            h(Button, {
              disabled: busy,
              onClick: () => onOp('refresh', card.id),
            }, tr('refresh')),
          ),
        )
      }
      const pending = overlay.pending.length > 0
      const canAct = !busy && !pending
      const choices = overlay.choices
      const note = overlay.withdrawal.message || (kind === 'unknown'
        ? tr('withdrawUnknown')
        : kind === 'failed'
          ? tr('withdrawFailed', { message: overlay.withdrawal.message || overlay.message || tr('commandFailed') })
          : tr('withdrawNote'))
      const withdrawLabel = busy && busyOp === 'withdraw' ? tr('withdrawBusy') : tr('withdraw')
      const keepLabel = busy && busyOp === 'keep' ? tr('keeping') : tr('keep')

      if (kind === 'unknown') {
        return h('div', { className: 'eitb-stack' },
          h('div', { className: 'eitb-label' }, tr('withdrawTitle')),
          h(Note, { kind: 'warn' }, note),
          h('div', { className: 'eitb-actions' },
            ACTION_ID.test(overlay.withdrawal.actionId || '')
              ? h(Button, {
                disabled: !canAct,
                onClick: () => onOp('check', overlay.withdrawal.actionId),
              }, tr('check'))
              : null,
            h(Button, { disabled: !canAct, onClick: () => onOp('refresh', card.id) }, tr('refresh')),
          ),
        )
      }

      if (overlay.uncertain && (overlay.uncertain.op === 'withdraw' || overlay.uncertain.op === 'pick')) {
        return h('div', { className: 'eitb-stack' },
          h('div', { className: 'eitb-label' }, tr('withdrawTitle')),
          h(Note, { kind: 'warn' }, overlay.uncertain.message || tr('staleNote')),
          h('div', { className: 'eitb-hint' }, tr('keepUncertainNote')),
          h('div', { className: 'eitb-actions' },
            h(Button, { disabled: busy, onClick: () => onOp('refresh', card.id) }, tr('refresh')),
            h(Button, {
              disabled: !canAct,
              busy: busy && busyOp === 'keep',
              onClick: () => onOp('keep', card.id),
            }, tr('keepUncertain')),
          ),
        )
      }

      if (kind === 'running') {
        return h('div', { className: 'eitb-stack' },
          h('div', { className: 'eitb-label' }, tr('withdrawTitle')),
          h(Note, {}, tr('runningNote')),
          h('div', { className: 'eitb-actions' },
            h(Button, { disabled: !canAct, onClick: () => onOp('refresh', card.id) }, tr('refresh')),
          ),
        )
      }

      return h('div', { className: 'eitb-stack' },
        h('div', { className: 'eitb-label' }, tr('withdrawTitle')),
        h('div', { className: 'eitb-note' }, note),
        choices.length > 0
          ? h('div', { className: 'eitb-stack' },
            h('div', { className: 'eitb-label' }, tr('orderTitle')),
            h('div', { className: 'eitb-hint' }, tr('orderNote')),
            ...choices.map((choice, index) => {
              const value = choiceValue(choice)
              return h('div', { className: 'eitb-choice', key: 'choice-' + index },
                h('span', { className: 'eitb-note' }, choiceLabel(tr, choice)),
                value
                  ? h(Button, {
                    disabled: !canAct,
                    onClick: () => onOp('pick', card.id, value),
                  }, tr('pick'))
                  : h('span', { className: 'eitb-hint' }, tr('orderMissing')),
              )
            }),
            h('div', { className: 'eitb-hint' }, tr('orderKeptNote')),
            h('div', { className: 'eitb-actions' },
              h(Button, { disabled: !canAct, onClick: () => onOp('keep', card.id) }, keepLabel),
            ),
          )
          : h('div', { className: 'eitb-actions' },
            h(Button, {
              primary: true,
              disabled: !canAct,
              busy: busy && busyOp === 'withdraw',
              onClick: () => onOp('withdraw', card.id),
            }, withdrawLabel),
            h(Button, {
              disabled: !canAct,
              busy: busy && busyOp === 'keep',
              onClick: () => onOp('keep', card.id),
            }, keepLabel),
            kind === 'failed' ? h(Button, { disabled: !canAct, onClick: () => onOp('refresh', card.id) }, tr('refresh')) : null,
          ),
      )
    }

    function BookingCard(props) {
      const { card, overlay, tr, now, busy, busyOp, onOp } = props
      const status = typeof card.status === 'string' ? card.status : ''
      const expires = typeof card.expires === 'number' && Number.isFinite(card.expires) ? card.expires : null
      const expired = expires !== null && expires * 1000 <= now
      // A settled withdrawal revokes the source booking even before the server
      // card refreshes: leaving 已提交 / 有效至 on it is exactly the confusing
      // mixed state this derivation removes.
      const settledWithdrawal = withdrawKind(overlay.withdrawal.status)
      const withdrawn = status === 'done'
        && (settledWithdrawal === 'done' || settledWithdrawal === 'already_cancelled')
      const viewStatus = withdrawn ? 'revoked' : status
      const pending = overlay.pending.length > 0
      const canAct = !busy && !pending && !expired
      const pendingOps = overlay.pending.map((entry) => (isRecord(entry) && typeof entry.op === 'string' ? entry.op : ''))
      const submitting = busy && busyOp === 'confirm' || pendingOps.includes('confirm')
      const declining = busy && busyOp === 'decline' || pendingOps.includes('decline')
      const summary = typeof card.summary === 'string' ? card.summary : ''
      const result = typeof card.result === 'string' ? card.result : ''
      const expiry = expiryText(tr, expires, now)
      const isUnknown = viewStatus === 'unknown'
      const isFailed = viewStatus === 'failed'
      const isExpired = viewStatus === 'expired'
      const isRunning = viewStatus === 'running'
      const isTerminal = viewStatus === 'cancelled' || viewStatus === 'revoked'

      let stateNote = null
      if (isUnknown) stateNote = h(Note, { kind: 'warn' }, tr('unknownNote'))
      else if (isRunning) stateNote = h(Note, {}, tr('runningNote'))
      else if (isFailed) stateNote = h(Note, { kind: 'error' }, result ? tr('failedNote', { message: result }) : tr('failedNote', { message: tr('commandFailed') }))
      else if (isTerminal) {
        // already_cancelled keeps its own note plus a refresh button below.
        stateNote = settledWithdrawal === 'already_cancelled'
          ? null
          : h(Note, {}, viewStatus === 'cancelled' ? tr('cancelledNote') : (overlay.withdrawal.message || tr('revokedNote')))
      }
      if (overlay.uncertain && viewStatus === 'pending') stateNote = h(Note, { kind: 'warn' }, overlay.uncertain.message || tr('staleNote'))
      if (expired && viewStatus === 'pending') stateNote = h(Note, { kind: 'warn' }, tr('expiredLocal'))

      let actions = null
      if (viewStatus === 'pending') {
        actions = overlay.uncertain
          ? h('div', { className: 'eitb-actions' },
            h(Button, { disabled: busy, onClick: () => onOp('refresh', card.id) }, tr('refresh')),
          )
          : h('div', { className: 'eitb-actions' },
            h(Button, {
              primary: true,
              disabled: !canAct,
              busy: submitting,
              onClick: () => onOp('confirm', card.id),
            }, submitting ? tr('submitting') : tr('confirm')),
            h(Button, {
              disabled: !canAct,
              busy: declining,
              onClick: () => onOp('decline', card.id),
            }, declining ? tr('declining') : tr('decline')),
            expired ? h(Button, { disabled: busy, onClick: () => onOp('refresh', card.id) }, tr('refresh')) : null,
          )
      } else if (isUnknown) {
        actions = h('div', { className: 'eitb-actions' },
          h(Button, { disabled: busy, onClick: () => onOp('check', card.id) }, tr('check')),
          h(Button, { disabled: busy, onClick: () => onOp('refresh', card.id) }, tr('refresh')),
        )
      } else if (isRunning || isFailed || isExpired) {
        actions = h('div', { className: 'eitb-actions' },
          h(Button, { disabled: busy, onClick: () => onOp('refresh', card.id) }, tr('refresh')),
        )
      }

      // A draft expiry is meaningful only while the card can still be acted on.
      const showExpiry = expiry && (viewStatus === 'pending' || viewStatus === 'unknown' || viewStatus === 'running')

      return h('div', {
        className: 'eitb-card',
        'data-done': viewStatus === 'done' ? 'true' : undefined,
        'data-action-id': card.id,
      },
      h('div', { className: 'eitb-head' },
        h('span', { className: 'eitb-title' }, tr('title')),
        h(Badge, { tone: statusTone(viewStatus) }, statusLabel(tr, viewStatus)),
        submitting || declining ? h('span', { className: 'eitb-hint' }, tr('busyNote')) : null,
      ),
      summary ? h('div', { className: 'eitb-summary' }, summary) : null,
      h(ScheduleCheck, { check: card.schedule_check, tr }),
      result && !isFailed && !withdrawn ? h('div', { className: 'eitb-note' }, result) : null,
      stateNote,
      showExpiry ? h('div', { className: 'eitb-hint' }, expiry) : null,
      actions,
      h(WithdrawChoice, { card, status: viewStatus, overlay, tr, busy, busyOp, onOp }),
      )
    }

    /*
     * Read-only information cards. They are display-only: no button, no
     * operation callback, no auto refresh. The projection already bounds the
     * payload; the helpers below re-bound it locally so an older or malformed
     * value can never render unbounded text, a deep array, or an unsafe link.
     */
    function infoText(value, max) {
      if (typeof value !== 'string') return ''
      return text(value.replace(/\u0000/g, '').trim(), max)
    }

    function infoUrl(value) {
      if (typeof value !== 'string') return ''
      const raw = value.trim()
      if (!raw || raw.length > 1200) return ''
      try {
        const url = new URL(raw)
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return ''
        if (url.username || url.password) return ''
        return url.href
      } catch {
        return ''
      }
    }

    function infoEvents(value) {
      if (!Array.isArray(value)) return []
      const events = []
      for (const raw of value) {
        if (events.length >= MAX_INFO_EVENTS) break
        if (!isRecord(raw)) continue
        const title = infoText(raw.title, 160)
        const start = infoText(raw.start, 40)
        if (!title || !start) continue
        events.push({
          title,
          start,
          end: infoText(raw.end, 40),
          location: infoText(raw.location, 120),
        })
      }
      return events
    }

    function infoGroups(value) {
      if (!Array.isArray(value)) return []
      const groups = []
      for (const raw of value) {
        if (groups.length >= MAX_INFO_GROUPS) break
        if (!isRecord(raw)) continue
        const venue = infoText(raw.venue, 160)
        if (!venue) continue
        const slots = []
        if (Array.isArray(raw.slots)) {
          for (const item of raw.slots) {
            if (slots.length >= MAX_INFO_SLOTS) break
            if (!isRecord(item)) continue
            const start = infoText(item.start, 40)
            const end = infoText(item.end, 40)
            if (!start || !end) continue
            slots.push({
              court: infoText(item.court, 100),
              start,
              end,
              paid: item.paid === true,
              price: infoText(item.price, 40),
            })
          }
        }
        groups.push({ venue, ground: infoText(raw.ground, 120), slots })
      }
      return groups
    }

    function infoNotices(value) {
      if (!Array.isArray(value)) return []
      const notices = []
      for (const raw of value) {
        if (notices.length >= MAX_INFO_NOTICES) break
        const notice = infoText(raw, 300)
        if (notice) notices.push(notice)
      }
      return notices
    }

    function readInfoCards(value) {
      if (!Array.isArray(value)) return []
      const cards = []
      const seen = new Set()
      for (const raw of value) {
        if (cards.length >= MAX_INFO_CARDS) break
        if (!isRecord(raw)) continue
        const kind = typeof raw.kind === 'string' ? raw.kind : ''
        if (!INFO_CARD_KINDS.includes(kind)) continue
        const id = infoText(raw.id, 128)
        const title = infoText(raw.title, 160)
        const day = infoText(raw.day, 40)
        if (!id || !title || !day || seen.has(id)) continue
        seen.add(id)
        cards.push({
          id,
          kind,
          title,
          day,
          source: infoUrl(raw.source),
          checkedAt: infoText(raw.checkedAt, 80),
          summary: infoText(raw.summary, 3000),
          events: kind === 'schedule' ? infoEvents(raw.events) : [],
          groups: kind === 'venue_availability' ? infoGroups(raw.groups) : [],
          notices: infoNotices(raw.notices),
        })
      }
      return cards
    }

    function infoSlotFee(tr, slot) {
      if (slot.paid === true) {
        return slot.price ? tr('infoPrice', { price: slot.price }) : tr('infoPaid')
      }
      return tr('infoFree')
    }

    function InfoCard(props) {
      const { card, tr } = props
      const checkedAt = infoText(card.checkedAt, 80)
      const day = infoText(card.day, 40)
      const summary = typeof card.summary === 'string' ? card.summary : ''
      const source = infoUrl(card.source)
      const notices = Array.isArray(card.notices) ? card.notices : []
      const events = card.kind === 'schedule' && Array.isArray(card.events) ? card.events : []
      const groups = card.kind === 'venue_availability' && Array.isArray(card.groups) ? card.groups : []

      let body = null
      if (card.kind === 'schedule') {
        body = events.length > 0
          ? h('div', { className: 'eitb-info-list' },
            ...events.map((event, index) => h('div', {
              className: 'eitb-info-line',
              key: 'info-event-' + index,
            },
            h('span', { className: 'eitb-info-time' }, event.end ? event.start + '–' + event.end : event.start),
            h('span', { className: 'eitb-info-name' }, event.title),
            event.location ? h('span', { className: 'eitb-hint' }, event.location) : null,
            )))
          : h('div', { className: 'eitb-hint' }, tr('infoScheduleEmpty'))
      } else if (card.kind === 'venue_availability' && groups.length > 0) {
        body = h('div', { className: 'eitb-info-groups' },
          ...groups.map((group, index) => h('div', {
            className: 'eitb-info-group',
            key: 'info-group-' + index,
          },
          h('div', { className: 'eitb-info-group-head' },
            h('span', { className: 'eitb-info-venue' }, group.venue),
            group.ground ? h('span', { className: 'eitb-hint' }, group.ground) : null,
          ),
          group.slots.length > 0
            ? h('div', { className: 'eitb-info-slots' },
              ...group.slots.map((slot, slotIndex) => h('div', {
                className: 'eitb-info-line',
                key: 'info-slot-' + slotIndex,
              },
              h('span', { className: 'eitb-info-time' }, slot.start + '–' + slot.end),
              slot.court ? h('span', { className: 'eitb-info-name' }, slot.court) : null,
              h('span', { className: 'eitb-hint' }, infoSlotFee(tr, slot)),
              )))
            : h('div', { className: 'eitb-hint' }, tr('infoNoSlots')),
          )))
      }

      return h('div', {
        className: 'eitb-info-card',
        'data-kind': card.kind,
        'data-info-id': card.id,
      },
      h('div', { className: 'eitb-info-head' },
        h('span', { className: 'eitb-info-title' }, card.title),
        day ? h('span', { className: 'eitb-hint' }, day) : null,
        checkedAt ? h('span', { className: 'eitb-hint' }, tr('infoCheckedAt', { time: checkedAt })) : null,
      ),
      summary ? h('div', { className: 'eitb-info-summary' }, summary) : null,
      body,
      notices.length > 0
        ? h('div', { className: 'eitb-info-notices' },
          h('span', { className: 'eitb-label' }, tr('infoNotices')),
          ...notices.map((notice, index) => h('div', {
            className: 'eitb-info-note',
            key: 'info-notice-' + index,
          }, notice)),
        )
        : null,
      source
        ? h('div', { className: 'eitb-info-source' },
          h('a', {
            className: 'eitb-info-link',
            href: source,
            target: '_blank',
            rel: 'noopener noreferrer nofollow',
            title: source,
          }, tr('infoSource')),
        )
        : null,
      )
    }

    function CardList(props) {
      const { cards, overlays, localOverlays, tr, now, busy, busyOp, onOp } = props
      return h(React.Fragment, null,
        ...cards.map((card) => h(BookingCard, {
          key: card.id,
          card,
          overlay: mergeOverlay(readOverlay(overlays, card.id), isRecord(localOverlays) ? localOverlays[card.id] : null),
          tr,
          now,
          busy,
          busyOp,
          onOp,
        })),
      )
    }

    function ToolView(props) {
      const { ctx, phase, block, sessionId, useProjection, t } = props
      const tr = trFor(t)
      const rootRef = useRef(null)
      const [visible, setVisible] = useState(false)
      const [patches, setPatches] = useState({})
      const [localOverlays, setLocalOverlays] = useState({})
      const [busyKey, setBusyKey] = useState(null)
      const [busyOp, setBusyOp] = useState(null)
      const [note, setNote] = useState(null)
      const now = useMinuteNow()

      const projection = typeof useProjection === 'function' ? useProjection(PROJECTION_KEY) : undefined

      const meta = phase === 'result' && isRecord(block) && isRecord(block.meta) && block.meta.v === PRESENTATION_VERSION
        ? block.meta
        : null
      const chatId = meta && typeof meta.chatId === 'string' ? meta.chatId.trim() : FALLBACK_CHAT_ID
      const seedCards = useMemo(() => {
        if (!meta || !Array.isArray(meta.cards)) return []
        return meta.cards
          .filter((card) => isRecord(card) && card.kind === BOOKING_KIND)
          .slice(0, MAX_CARDS)
      }, [meta])

      const chat = projection && isRecord(projection.chats) && chatId && isRecord(projection.chats[chatId])
        ? projection.chats[chatId]
        : null
      const projectedActions = chat && Array.isArray(chat.actions) ? chat.actions : []
      const overlays = chat && isRecord(chat.overlays) ? chat.overlays : {}
      const cards = mergeCards(seedCards, projectedActions, patches)
      const hasCards = cards.length > 0
      const seedInfoCards = useMemo(() => readInfoCards(meta ? meta.infoCards : null), [meta])
      const projectedInfoCards = chat && Array.isArray(chat.infoCards) ? chat.infoCards : null
      const infoCards = useMemo(() => {
        const source = projectedInfoCards !== null && projectedInfoCards.length > 0 ? projectedInfoCards : seedInfoCards
        return readInfoCards(source)
      }, [projectedInfoCards, seedInfoCards])
      const hasInfo = infoCards.length > 0

      useEffect(() => {
        const element = rootRef.current
        if (!element) return undefined
        if (typeof IntersectionObserver !== 'function') {
          setVisible(true)
          return undefined
        }
        const observer = new IntersectionObserver((entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            setVisible(true)
            observer.disconnect()
          }
        }, { threshold: 0.01 })
        observer.observe(element)
        return () => observer.disconnect()
      }, [])

      useEffect(() => {
        if (!visible || !hasCards || !chatId || !sessionId) return
        if (!CHAT_ID.test(chatId)) return
        const key = sessionId + ':' + chatId
        if (autoRefreshed.has(key)) return
        if (!ctx || !ctx.remote || !ctx.remote.commands || typeof ctx.remote.commands.execute !== 'function') return
        autoRefreshed.add(key)
        try {
          const promise = ctx.remote.commands.execute(sessionId, '/eit-booking refresh ' + chatId + ' auto', [])
          if (promise && typeof promise.catch === 'function') {
            promise.catch(() => { autoRefreshed.delete(key) })
          }
        } catch {
          autoRefreshed.delete(key)
          /* Silent: the first visible refresh never surfaces a failure. */
        }
      }, [visible, hasCards, chatId, sessionId, ctx])

      const applyEnvelope = useCallback((envelope, op, actionId) => {
        if (!isRecord(envelope)) return
        const aid = typeof actionId === 'string' ? actionId : ''
        if (envelope.v !== PRESENTATION_VERSION) {
          if (typeof envelope.userText === 'string' && envelope.userText) {
            setNote({ kind: 'info', text: text(envelope.userText, 300) })
          }
          return
        }

        if (Array.isArray(envelope.actions)) {
          setPatches((current) => {
            const next = { ...current }
            for (const action of envelope.actions) {
              if (!isRecord(action) || typeof action.id !== 'string') continue
              if (action.kind !== BOOKING_KIND) continue
              next[action.id] = { ...(next[action.id] || {}), ...action }
            }
            return next
          })
        }

        const action = isRecord(envelope.action) ? envelope.action : null
        const receipt = isRecord(envelope.receipt) ? envelope.receipt : null

        if (op === 'confirm' || op === 'decline' || op === 'check') {
          if (action && action.kind === BOOKING_KIND && typeof action.id === 'string') {
            setPatches((current) => ({
              ...current,
              [action.id]: { ...(current[action.id] || {}), ...action },
            }))
          }
          if (receipt) {
            const target = aid || (action && typeof action.id === 'string' ? action.id : '')
            if (target) {
              setPatches((current) => ({
                ...current,
                [target]: {
                  ...(current[target] || {}),
                  ...(typeof receipt.status === 'string' ? { status: receipt.status } : {}),
                  ...(typeof receipt.message === 'string' ? { result: receipt.message } : {}),
                },
              }))
            }
          }
        }

        if (op === 'keep' && aid) {
          setLocalOverlays((current) => ({
            ...current,
            [aid]: { ...(current[aid] || {}), kept: true, lastOp: 'keep' },
          }))
        }

        if ((op === 'withdraw' || op === 'pick') && aid) {
          let status = ''
          const hasAction = Object.hasOwn(envelope, 'action')
          const choicesBranch = Array.isArray(envelope.choices)
          if (choicesBranch) status = ''
          else if (hasAction && envelope.action === null) status = 'already_cancelled'
          else if (envelope.sent === 'unknown') status = 'unknown'
          else if (isRecord(envelope.error) && (!action || action.status === 'pending' || action.status === 'running')) status = 'failed'
          else if (receipt && typeof receipt.status === 'string') status = receipt.status
          else if (action && action.kind === 'booking_cancel' && typeof action.status === 'string') status = action.status
          else if (isRecord(envelope.error)) status = 'failed'
          const message = typeof envelope.userText === 'string'
            ? envelope.userText
            : (isRecord(envelope.error) && typeof envelope.error.message === 'string' ? envelope.error.message : '')
          const cancelActionId = action && action.kind === 'booking_cancel' && typeof action.id === 'string'
            ? action.id
            : ''
          setLocalOverlays((current) => ({
            ...current,
            [aid]: {
              ...(current[aid] || {}),
              withdrawal: { status, message, actionId: cancelActionId },
              choices: choicesBranch ? envelope.choices : [],
              lastOp: op,
            },
          }))
        }

        if (Array.isArray(envelope.choices) && aid) {
          setLocalOverlays((current) => ({
            ...current,
            [aid]: { ...(current[aid] || {}), choices: envelope.choices, lastOp: op },
          }))
        }

        if (envelope.sent === 'unknown' && aid && op !== 'withdraw' && op !== 'pick') {
          setPatches((current) => ({
            ...current,
            [aid]: { ...(current[aid] || {}), status: 'unknown' },
          }))
        }

        const message = typeof envelope.userText === 'string' ? text(envelope.userText, 300) : ''
        const failure = isRecord(envelope.error) && typeof envelope.error.message === 'string'
          ? text(envelope.error.message, 300)
          : ''
        if (failure) setNote({ kind: 'error', text: failure })
        else if (message) setNote({ kind: 'info', text: message })
      }, [])

      const markTransportUnknown = useCallback((op, actionId) => {
        if (!actionId) return
        if (op === 'confirm' || op === 'decline') {
          setPatches((current) => ({
            ...current,
            [actionId]: { ...(current[actionId] || {}), status: 'unknown' },
          }))
        } else if (op === 'withdraw' || op === 'pick') {
          setLocalOverlays((current) => ({
            ...current,
            [actionId]: {
              ...(current[actionId] || {}),
              withdrawal: { status: 'unknown', message: tr('withdrawUnknown'), actionId: '' },
              choices: [],
              lastOp: op,
            },
          }))
        }
      }, [tr])

      const run = useCallback(async (op, actionId, orderNumber) => {
        if (!ctx || !ctx.remote || !ctx.remote.commands || typeof ctx.remote.commands.execute !== 'function') {
          setNote({ kind: 'error', text: tr('errorUnknownCommand') })
          return
        }
        if (!sessionId || !chatId || !CHAT_ID.test(chatId)) {
          setNote({ kind: 'error', text: tr('errorUnknownCommand') })
          return
        }
        const order = typeof orderNumber === 'string' ? orderNumber : ''
        let line
        if (op === 'refresh') line = '/eit-booking refresh ' + chatId
        else if (op === 'pick') {
          if (!ACTION_ID.test(actionId) || !ORDER_NUMBER.test(order)) {
            setNote({ kind: 'error', text: tr('orderMissing') })
            return
          }
          line = '/eit-booking pick ' + chatId + ' ' + actionId + ' ' + order
        } else {
          if (!ACTION_ID.test(actionId)) {
            setNote({ kind: 'error', text: tr('errorUnknownCommand') })
            return
          }
          line = '/eit-booking ' + op + ' ' + chatId + ' ' + actionId
        }
        const key = [sessionId, op, chatId, actionId || '', order].join('|')
        const actionKey = sessionId + '|' + chatId + '|' + (actionId || '')
        if (inflight.has(key)) return
        if (actionId && lockedActions.has(actionKey)) return
        inflight.add(key)
        if (actionId) lockedActions.add(actionKey)
        setBusyKey(key)
        setBusyOp(op)
        setNote(null)
        try {
          const result = await ctx.remote.commands.execute(sessionId, line, [])
          if (!result || result.ok !== true) {
            markTransportUnknown(op, actionId)
            const message = result && isRecord(result.error) && typeof result.error.message === 'string'
              ? text(result.error.message, 200)
              : ''
            setNote({ kind: 'error', text: message ? tr('errorTransport', { message }) : tr('errorNetwork') })
            return
          }
          if (result.value === undefined) {
            setNote({ kind: 'error', text: tr('errorUnknownCommand') })
            return
          }
          const commandResult = isRecord(result.value.result) ? result.value.result : null
          const envelope = commandResult ? parseEnvelope(commandResult.text) : null
          if (!envelope) {
            if (commandResult && commandResult.kind === 'error') {
              markTransportUnknown(op, actionId)
              setNote({ kind: 'error', text: safePlain(commandResult.text) || tr('commandFailed') })
            } else {
              setNote({ kind: 'info', text: tr('commandDone') })
            }
            return
          }
          if (commandResult && commandResult.kind === 'error' && !isRecord(envelope.error)) {
            setNote({ kind: 'error', text: typeof envelope.userText === 'string' ? text(envelope.userText, 300) : tr('commandFailed') })
          }
          applyEnvelope(envelope, op, actionId)
        } catch {
          markTransportUnknown(op, actionId)
          setNote({ kind: 'error', text: tr('errorNetwork') })
        } finally {
          inflight.delete(key)
          if (actionId) lockedActions.delete(actionKey)
          setBusyKey(null)
          setBusyOp(null)
        }
      }, [ctx, sessionId, chatId, tr, applyEnvelope, markTransportUnknown])

      const busy = busyKey !== null

      if (phase !== 'result') {
        return h('div', { className: 'eitb-root', ref: rootRef, 'data-eit-booking': '1' },
          h('style', { 'data-eit-booking-style': '1' }, CSS),
          h('div', { className: 'eitb-head' },
            h('span', { className: 'eitb-title' }, tr('title')),
          ),
          h('div', { className: 'eitb-muted' }, phase === 'preparing' ? tr('preparing') : tr('waiting')),
        )
      }

      return h('div', { className: 'eitb-root', ref: rootRef, 'data-eit-booking': '1' },
        h('style', { 'data-eit-booking-style': '1' }, CSS),
        h('div', { className: 'eitb-head' },
          h('span', { className: 'eitb-title' }, tr(hasInfo && !hasCards ? 'infoTitle' : 'title')),
          chatId ? h('span', { className: 'eitb-chatid' }, chatId === 'campus' ? tr('campusContextLabel') : tr('chatIdLabel', { chatId })) : null,
          hasCards ? h(Button, {
            disabled: busy || !chatId,
            busy: busy,
            onClick: () => run('refresh', ''),
          }, busy ? tr('refreshing') : tr('refresh')) : null,
        ),
        note ? h('div', { className: 'eitb-live' },
          h(Note, { kind: note.kind }, note.text),
        ) : null,
        hasInfo
          ? h('div', { className: 'eitb-info' },
            ...infoCards.map((card) => h(InfoCard, { key: card.id, card, tr })))
          : null,
        !chatId
          ? (hasInfo ? null : h('div', { className: 'eitb-muted' }, tr('waiting')))
          : hasCards
            ? h(CardList, {
              cards,
              overlays,
              localOverlays,
              tr,
              now,
              busy,
              busyOp,
              onOp: (op, actionId, order) => run(op, actionId, order),
            })
            : hasInfo
              ? null
              : h('div', { className: 'eitb-row' },
                h('span', { className: 'eitb-muted' }, tr('noCards')),
              ),
      )
    }

    function CommandView(props) {
      const { node, t } = props
      const tr = trFor(t)
      const outcome = node && isRecord(node.outcome) ? node.outcome : null
      const args = node && typeof node.args === 'string' ? node.args : ''

      if (!outcome) {
        return h('div', { className: 'eitb-command' },
          h('style', { 'data-eit-booking-style': '1' }, CSS),
          h('span', { className: 'eitb-muted' }, tr('commandRunning')),
        )
      }

      const envelope = parseEnvelope(outcome.text) || parseEnvelope(args)
      const automatic = /(?:^|\s)auto(?:\s|$)/.test(args)

      if (!envelope) {
        if (outcome.kind === 'success') {
          return h('div', { className: 'eitb-command' },
          h('style', { 'data-eit-booking-style': '1' }, CSS),
            h('span', { className: 'eitb-muted' }, tr('commandDone')),
          )
        }
        const reason = safePlain(outcome.text)
        return h('div', { className: 'eitb-command' },
          h('style', { 'data-eit-booking-style': '1' }, CSS),
          h('span', { className: 'eitb-muted', 'data-kind': 'error' }, reason || tr('commandFailed')),
        )
      }

      const op = typeof envelope.op === 'string' ? envelope.op : ''
      if (outcome.kind === 'success' && (envelope.silent === true || (op === 'refresh' && automatic))) {
        return null
      }

      const failed = outcome.kind === 'error' || isRecord(envelope.error)
      const action = isRecord(envelope.action) ? envelope.action : null
      const receipt = isRecord(envelope.receipt) ? envelope.receipt : null
      const status = action && typeof action.status === 'string'
        ? action.status
        : (receipt && typeof receipt.status === 'string' ? receipt.status : '')
      // The command's userText carries the sent/no/unknown safety decision.
      // Prefer it over the raw transport message so a timeout never looks like
      // permission to click a business action again.
      const message = typeof envelope.userText === 'string' && envelope.userText
        ? text(envelope.userText, 300)
        : failed
          ? (isRecord(envelope.error) && typeof envelope.error.message === 'string'
            ? text(envelope.error.message, 300)
            : tr('commandFailed'))
          : tr('commandDone')

      return h('div', { className: 'eitb-command' },
          h('style', { 'data-eit-booking-style': '1' }, CSS),
        h('span', {
          className: failed ? 'eitb-muted' : 'eitb-secondary',
          'data-kind': failed ? 'error' : 'info',
          'aria-live': failed ? 'assertive' : 'polite',
        }, message),
        status ? h(Badge, { tone: statusTone(status) }, statusLabel(tr, status)) : null,
      )
    }

    function readDraft(value) {
      const source = isRecord(value) ? value : {}
      return {
        baseUrl: typeof source.baseUrl === 'string' ? source.baseUrl : '',
        campusApiUrl: typeof source.campusApiUrl === 'string' ? source.campusApiUrl : DEFAULT_CAMPUS_API_URL,
        campusAutoStart: source.campusAutoStart !== false,
        timeoutMs: source.timeoutMs === undefined || source.timeoutMs === null ? '' : String(source.timeoutMs),
        chatTimeoutMs: source.chatTimeoutMs === undefined || source.chatTimeoutMs === null ? '' : String(source.chatTimeoutMs),
        enableChat: source.enableChat === true,
        sessionCookieEnv: typeof source.sessionCookieEnv === 'string' ? source.sessionCookieEnv : '',
      }
    }

    function sameDraft(left, right) {
      return CONFIG_FIELDS.every((field) => String(left[field]) === String(right[field]))
    }

    /**
     * Normalize a service address. http is accepted only for a loopback host,
     * everything else must be https; credentials, query, and fragment are
     * rejected so a URL can never smuggle a secret into the config row.
     */
    function normalizeServiceUrl(raw, errorKey) {
      const value = String(raw || '').trim()
      if (!value) return { error: errorKey }
      let parsed
      try {
        parsed = new URL(value)
      } catch {
        return { error: errorKey }
      }
      if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && LOOPBACK_HOST.test(parsed.hostname))) {
        return { error: errorKey }
      }
      if (parsed.username || parsed.password || parsed.search || parsed.hash || !parsed.hostname) {
        return { error: errorKey }
      }
      return { value: parsed.protocol + '//' + parsed.host + parsed.pathname.replace(/\/+$/, '') }
    }

    function validateDraft(draft) {
      const baseUrl = normalizeServiceUrl(draft.baseUrl, 'configInvalidBaseUrl')
      if (baseUrl.error) return baseUrl
      const campusApiUrl = normalizeServiceUrl(draft.campusApiUrl, 'configInvalidCampusApiUrl')
      if (campusApiUrl.error) return campusApiUrl
      const timeout = Number(String(draft.timeoutMs || '').trim())
      if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 600000) return { error: 'configInvalidTimeout' }
      const chatTimeout = Number(String(draft.chatTimeoutMs || '').trim())
      if (!Number.isSafeInteger(chatTimeout) || chatTimeout <= 0 || chatTimeout > 600000) return { error: 'configInvalidTimeout' }
      const ref = String(draft.sessionCookieEnv || '').trim()
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(ref)) return { error: 'configInvalidRef' }
      return {
        values: {
          baseUrl: baseUrl.value,
          campusApiUrl: campusApiUrl.value,
          campusAutoStart: draft.campusAutoStart !== false,
          timeoutMs: timeout,
          chatTimeoutMs: chatTimeout,
          enableChat: draft.enableChat === true,
          sessionCookieEnv: ref,
        },
      }
    }

    function messageOf(error) {
      if (error && typeof error.message === 'string' && error.message) return text(error.message, 200)
      return ''
    }

    function ConfigPage(props) {
      const { ctx, form, t } = props
      const tr = trFor(t)
      const snapshot = form && form.state ? form.state : null
      const value = snapshot && isRecord(snapshot.value) ? snapshot.value : {}
      const revision = snapshot ? snapshot.revision : undefined
      const writable = !snapshot || snapshot.writable !== false
      const available = !!snapshot && snapshot.status !== 'unavailable'

      const [draft, setDraft] = useState(() => readDraft(value))
      const [baseline, setBaseline] = useState(() => readDraft(value))
      const [saving, setSaving] = useState(false)
      const savingRef = useRef(false)
      const [saveNote, setSaveNote] = useState(null)
      const [cookieValue, setCookieValue] = useState('')
      const [cookieBusy, setCookieBusy] = useState(false)
      const cookieBusyRef = useRef(false)
      const [cookieNote, setCookieNote] = useState(null)
      const [credential, setCredential] = useState(null)
      const [credentialTick, setCredentialTick] = useState(0)
      const [checking, setChecking] = useState(false)
      const checkingRef = useRef(false)
      const [connection, setConnection] = useState(null)
      const [student, setStudent] = useState('')
      const [password, setPassword] = useState('')
      const [loginBusy, setLoginBusy] = useState(false)
      const loginBusyRef = useRef(false)
      const [loginNote, setLoginNote] = useState(null)
      const mountedRef = useRef(false)

      useEffect(() => {
        mountedRef.current = true
        return () => { mountedRef.current = false }
      }, [])

      useEffect(() => {
        const next = readDraft(value)
        setDraft(next)
        setBaseline(next)
        setSaveNote(null)
        setCookieValue('')
      }, [revision, available])

      const committedRef = typeof value.sessionCookieEnv === 'string' ? value.sessionCookieEnv : ''
      const credentialRef = committedRef.trim()
      const credentialRefValid = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(credentialRef)

      useEffect(() => {
        let cancelled = false
        if (!credentialRef) {
          setCredential(null)
          return undefined
        }
        const credentials = ctx && ctx.remote ? ctx.remote.credentials : undefined
        if (!credentials || typeof credentials.describe !== 'function') {
          setCredential({ error: true })
          return undefined
        }
        credentials.describe([credentialRef]).then((result) => {
          if (cancelled) return
          if (result && result.ok === true && isRecord(result.value)) {
            const info = isRecord(result.value[credentialRef]) ? result.value[credentialRef] : {}
            setCredential({
              configured: info.configured === true,
              source: typeof info.source === 'string' ? info.source : '',
              writable: info.writable !== false,
            })
          } else {
            setCredential({ error: true, message: result && isRecord(result.error) ? text(result.error.message, 200) : '' })
          }
        }).catch(() => {
          if (!cancelled) setCredential({ error: true })
        })
        return () => { cancelled = true }
      }, [credentialRef, credentialTick, ctx])

      const updateDraft = (field, next) => {
        setDraft((current) => ({ ...current, [field]: next }))
        setSaveNote(null)
      }

      const save = async () => {
        if (!form || typeof form.mutate !== 'function' || !writable || savingRef.current) return
        const checked = validateDraft(draft)
        if (checked.error) {
          setSaveNote({ kind: 'error', text: tr(checked.error) })
          return
        }
        const ops = []
        for (const field of CONFIG_FIELDS) {
          if (String(draft[field]) === String(baseline[field])) continue
          if (field === 'enableChat') {
            if (draft.enableChat !== baseline.enableChat) ops.push({ op: 'set', path: [field], value: draft.enableChat })
            continue
          }
          ops.push({ op: 'set', path: [field], value: checked.values[field] })
        }
        if (ops.length === 0) {
          setSaveNote({ kind: 'info', text: tr('noChanges') })
          return
        }
        savingRef.current = true
        setSaving(true)
        setSaveNote({ kind: 'info', text: tr('configSaving') })
        try {
          const accepted = await form.mutate(ops, revision)
          if (accepted === true) {
            const restarting = ops.some((op) => op.path?.[0] === 'enableChat')
            setSaveNote({ kind: 'info', text: tr(restarting ? 'configSavedRestart' : 'configSaved') })
          } else {
            setSaveNote({ kind: 'error', text: tr('configConflict') })
          }
        } catch (error) {
          setSaveNote({ kind: 'error', text: tr('configSaveFailed', { message: messageOf(error) }) })
        } finally {
          savingRef.current = false
          setSaving(false)
        }
      }

      const refreshCredential = () => setCredentialTick((tick) => tick + 1)

      const saveCookie = async () => {
        if (!credentialRefValid || !cookieValue.trim() || cookieBusyRef.current) return
        const credentials = ctx && ctx.remote ? ctx.remote.credentials : undefined
        if (!credentials || typeof credentials.set !== 'function') {
          setCookieNote({ kind: 'error', text: tr('configCredUnavailable') })
          return
        }
        cookieBusyRef.current = true
        setCookieBusy(true)
        setCookieNote(null)
        try {
          const result = await credentials.set(credentialRef, cookieValue)
          if (result && result.ok === true) {
            setCookieValue('')
            setCookieNote({ kind: 'info', text: tr('configCookieSaved') })
            refreshCredential()
          } else {
            const message = result && isRecord(result.error) ? text(result.error.message, 200) : ''
            setCookieNote({ kind: 'error', text: tr('configCookieFailed', { message: message || tr('commandFailed') }) })
          }
        } catch (error) {
          setCookieNote({ kind: 'error', text: tr('configCookieFailed', { message: messageOf(error) }) })
        } finally {
          cookieBusyRef.current = false
          setCookieBusy(false)
        }
      }

      const clearCookie = async () => {
        if (!credentialRefValid || cookieBusyRef.current) return
        const credentials = ctx && ctx.remote ? ctx.remote.credentials : undefined
        if (!credentials || typeof credentials.unset !== 'function') {
          setCookieNote({ kind: 'error', text: tr('configCredUnavailable') })
          return
        }
        cookieBusyRef.current = true
        setCookieBusy(true)
        setCookieNote(null)
        try {
          const result = await credentials.unset(credentialRef)
          if (result && result.ok === true) {
            setCookieNote({ kind: 'info', text: tr('configCookieCleared') })
            refreshCredential()
          } else {
            const message = result && isRecord(result.error) ? text(result.error.message, 200) : ''
            setCookieNote({ kind: 'error', text: tr('configCookieFailed', { message: message || tr('commandFailed') }) })
          }
        } catch (error) {
          setCookieNote({ kind: 'error', text: tr('configCookieFailed', { message: messageOf(error) }) })
        } finally {
          cookieBusyRef.current = false
          setCookieBusy(false)
        }
      }

      const check = async () => {
        if (checkingRef.current) return
        checkingRef.current = true
        setChecking(true)
        setConnection(null)
        try {
          if (typeof globalThis.fetch !== 'function') {
            setConnection({ status: 'unavailable', message: tr('configCheckUnsupported') })
            return
          }
          const response = await globalThis.fetch('/api/eitagent-nexus/check', {
            method: 'GET',
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
            cache: 'no-store',
          })
          if (!response.ok) {
            setConnection({ status: 'unavailable', message: tr('configCheckUnsupported') })
            return
          }
          const answer = await response.json()
          const raw = typeof answer === 'string'
            ? answer
            : (isRecord(answer) && typeof answer.status === 'string' ? answer.status : '')
          const status = CONNECTION_STATUSES.includes(raw)
            ? raw
            : (isRecord(answer) && answer.connected === true ? 'connected' : 'unavailable')
          setConnection({
            status,
            message: isRecord(answer) && typeof answer.message === 'string' ? text(answer.message, 300) : '',
            checkedAt: isRecord(answer) && typeof answer.checkedAt === 'string' ? answer.checkedAt : '',
          })
        } catch {
          setConnection({ status: 'unavailable', message: '' })
        } finally {
          checkingRef.current = false
          setChecking(false)
        }
      }

      const login = async () => {
        if (loginBusyRef.current) return
        const studentValue = student.trim()
        const entered = password
        // The password never outlives this click: clear the field before any await.
        setPassword('')
        setLoginNote(null)
        if (!writable) return
        if (!studentValue || !entered) {
          setLoginNote({ kind: 'error', text: tr('configLoginMissing') })
          return
        }
        loginBusyRef.current = true
        setLoginBusy(true)
        setLoginNote({ kind: 'info', text: tr('configLoginRunning') })
        const alive = () => mountedRef.current
        try {
          if (typeof globalThis.fetch !== 'function') {
            if (alive()) setLoginNote({ kind: 'error', text: tr('configLoginUnsupported') })
            return
          }
          const response = await globalThis.fetch('/api/eitagent-nexus/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            credentials: 'same-origin',
            cache: 'no-store',
            body: JSON.stringify({ student: studentValue, password: entered }),
          })
          let answer = null
          try {
            answer = await response.json()
          } catch {
            answer = null
          }
          if (!alive()) return
          if (response.ok === true && isRecord(answer) && answer.ok === true) {
            const message = typeof answer.message === 'string' ? text(answer.message, 300) : ''
            const status = typeof answer.status === 'string' && CONNECTION_STATUSES.includes(answer.status)
              ? answer.status
              : 'connected'
            setConnection({
              status,
              message,
              checkedAt: typeof answer.checkedAt === 'string' ? text(answer.checkedAt, 80) : '',
            })
            // The backend wrote the combined credential record; re-read it and the
            // connection state instead of keeping any credential material here.
            refreshCredential()
            setLoginNote({
              kind: 'info',
              text: message ? tr('configLoginSuccess') + ' ' + message : tr('configLoginSuccess'),
            })
          } else {
            const failure = isRecord(answer) && isRecord(answer.error) && typeof answer.error.message === 'string'
              ? text(answer.error.message, 200)
              : ''
            setLoginNote({
              kind: 'error',
              text: tr('configLoginFailed', { message: failure || tr('commandFailed') }),
            })
          }
        } catch {
          if (alive()) setLoginNote({ kind: 'error', text: tr('configLoginNetwork') })
        } finally {
          loginBusyRef.current = false
          if (alive()) setLoginBusy(false)
        }
      }

      if (!snapshot || snapshot.status === 'loading') {
        return h('div', { className: 'eitb-config' },
          h('div', { className: 'eitb-muted' }, tr('configReading')),
        )
      }
      if (snapshot.status !== 'ready' || !isRecord(snapshot.value)) {
        return h('div', { className: 'eitb-config' },
          h('div', { className: 'eitb-muted' }, tr('configUnavailable')),
        )
      }

      const dirty = !sameDraft(draft, baseline)
      const credentialText = credential
        ? credential.error
          ? tr('configLoadFailed', { message: credential.message || tr('commandFailed') })
          : [
            credential.configured ? tr('configConfigured') : tr('configNotConfigured'),
            credential.source ? tr('configSource') + ': ' + sourceLabel(tr, credential.source) : '',
            credential.writable ? tr('configWritable') : tr('configReadonly'),
          ].filter(Boolean).join(' · ')
        : (credentialRef ? tr('configCredReading') : tr('configNotConfigured'))

      const credentialWritable = !credential || credential.error === true ? true : credential.writable !== false
      const connectionStatus = connection && CONNECTION_STATUSES.includes(connection.status)
        ? connection.status
        : ''
      const connectionLabel = connectionStatus === 'missing'
        ? tr('configStatusMissing')
        : connectionStatus === 'configured'
          ? tr('configStatusConfigured')
          : connectionStatus === 'expired'
            ? tr('configStatusExpired')
            : connectionStatus === 'connected'
              ? tr('configStatusConnected')
              : connectionStatus === 'unavailable' || connectionStatus === 'invalid'
                ? tr(connectionStatus === 'invalid' ? 'configStatusInvalid' : 'configStatusUnavailable')
                : ''
      const parsedCheckTime = connection && connection.checkedAt ? new Date(connection.checkedAt) : null
      const connectionTime = parsedCheckTime && !Number.isNaN(parsedCheckTime.getTime())
        ? parsedCheckTime.toLocaleString()
        : ''

      const inputDisabled = !writable || saving

      return h('div', { className: 'eitb-config' },
        h('style', { 'data-eit-booking-style': '1' }, CSS),
        h('div', { className: 'eitb-stack' },
          h('div', { className: 'eitb-title' }, tr('configTitle')),
          h('div', { className: 'eitb-note' }, tr('configNote')),
        ),
        h('div', { className: 'eitb-stack' },
          h('div', { className: 'eitb-label' }, tr('configLoginTitle')),
          h('div', { className: 'eitb-note' }, tr('configLoginNote')),
          h('div', { className: 'eitb-hint' }, tr('configLoginReentry')),
        ),
        h(Field, {
          label: tr('configStudent'),
          hint: tr('configStudentHint'),
        }, h('input', {
          className: 'eitb-input',
          type: 'text',
          name: 'username',
          autoComplete: 'username',
          value: student,
          disabled: loginBusy || !writable,
          spellCheck: false,
          onChange: (event) => setStudent(event.target.value),
        })),
        h(Field, {
          label: tr('configPassword'),
          hint: tr('configPasswordHint'),
        }, h('input', {
          className: 'eitb-input',
          type: 'password',
          name: 'password',
          autoComplete: 'current-password',
          value: password,
          disabled: loginBusy || !writable,
          onChange: (event) => setPassword(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Escape') setPassword('')
          },
        })),
        h('div', { className: 'eitb-actions' },
          h(Button, {
            primary: true,
            disabled: loginBusy || !writable,
            busy: loginBusy,
            onClick: login,
          }, loginBusy ? tr('configLoginRunning') : tr('configLogin')),
        ),
        loginNote ? h(Note, { kind: loginNote.kind }, loginNote.text) : null,
        h('hr', { className: 'eitb-sep' }),
        h(Field, {
          label: tr('configBaseUrl'),
          hint: tr('configBaseUrlHint'),
        }, h('input', {
          className: 'eitb-input',
          type: 'text',
          value: draft.baseUrl,
          disabled: inputDisabled,
          spellCheck: false,
          onChange: (event) => updateDraft('baseUrl', event.target.value),
        })),
        h(Field, {
          label: tr('configCampusApiUrl'),
          hint: tr('configCampusApiUrlHint'),
        }, h('input', {
          className: 'eitb-input',
          type: 'text',
          value: draft.campusApiUrl,
          placeholder: DEFAULT_CAMPUS_API_URL,
          disabled: inputDisabled,
          spellCheck: false,
          onChange: (event) => updateDraft('campusApiUrl', event.target.value),
        })),
        h('div', { className: 'eitb-switch' },
          h('input', {
            id: 'eitb-campus-auto-start',
            type: 'checkbox',
            checked: draft.campusAutoStart,
            disabled: inputDisabled,
            onChange: (event) => updateDraft('campusAutoStart', event.target.checked),
          }),
          h('label', { htmlFor: 'eitb-campus-auto-start', className: 'eitb-label' }, tr('configCampusAutoStart')),
        ),
        h('div', { className: 'eitb-note' }, tr('configCampusAutoStartHint')),
        h('div', { className: 'eitb-note' }, tr('configCampusApiUrlNote')),
        h(Field, {
          label: tr('configTimeout'),
        }, h('input', {
          className: 'eitb-input',
          type: 'number',
          min: 1,
          max: 600000,
          step: 1000,
          value: draft.timeoutMs,
          disabled: inputDisabled,
          onChange: (event) => updateDraft('timeoutMs', event.target.value),
        })),
        h(Field, {
          label: tr('configChatTimeout'),
        }, h('input', {
          className: 'eitb-input',
          type: 'number',
          min: 1,
          max: 600000,
          step: 1000,
          value: draft.chatTimeoutMs,
          disabled: inputDisabled,
          onChange: (event) => updateDraft('chatTimeoutMs', event.target.value),
        })),
        h('div', { className: 'eitb-switch' },
          h('input', {
            id: 'eitb-enable-chat',
            type: 'checkbox',
            checked: draft.enableChat,
            disabled: inputDisabled,
            onChange: (event) => updateDraft('enableChat', event.target.checked),
          }),
          h('label', { htmlFor: 'eitb-enable-chat', className: 'eitb-label' }, tr('configEnableChat')),
        ),
        h('div', { className: 'eitb-actions' },
          h(Button, {
            primary: true,
            disabled: !writable || saving || !dirty,
            busy: saving,
            onClick: save,
          }, saving ? tr('configSaving') : tr('configSave')),
          h(Button, {
            disabled: saving || !dirty,
            onClick: () => {
              setDraft(baseline)
              setSaveNote(null)
            },
          }, tr('configDiscard')),
        ),
        saveNote ? h(Note, { kind: saveNote.kind }, saveNote.text) : null,
        h('hr', { className: 'eitb-sep' }),
        h('details', { className: 'eitb-details' },
          h('summary', null, tr('configAdvanced')),
          h('div', { className: 'eitb-details-body' },
            h('div', { className: 'eitb-stack' },
              h('div', { className: 'eitb-label' }, tr('configCredential')),
              h('div', { className: 'eitb-note' }, credentialText),
              !writable ? h('div', { className: 'eitb-hint' }, tr('configReadonly')) : null,
            ),
            h(Field, {
              label: tr('configSessionCookieEnv'),
              hint: tr('configSessionCookieEnvHint'),
            }, h('input', {
              className: 'eitb-input',
              type: 'text',
              value: draft.sessionCookieEnv,
              disabled: inputDisabled,
              spellCheck: false,
              onChange: (event) => updateDraft('sessionCookieEnv', event.target.value),
            })),
            h(Field, {
              label: tr('configCookie') + (credentialRef ? ' · ' + credentialRef : ''),
              hint: tr('configCookieHint'),
            }, h('input', {
              className: 'eitb-input',
              type: 'password',
              value: cookieValue,
              autoComplete: 'new-password',
              disabled: cookieBusy || !credentialWritable,
              onChange: (event) => setCookieValue(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Escape') setCookieValue('')
              },
            })),
            h('div', { className: 'eitb-actions' },
              h(Button, {
                primary: true,
                disabled: cookieBusy || !credentialWritable || !credentialRefValid || !cookieValue.trim(),
                busy: cookieBusy,
                onClick: saveCookie,
              }, tr('configCookieSet')),
              h(Button, {
                disabled: cookieBusy || !credentialWritable || !credentialRefValid,
                onClick: clearCookie,
              }, tr('configCookieClear')),
            ),
            !credentialWritable ? h('div', { className: 'eitb-hint' }, tr('configReadonly')) : null,
            cookieNote ? h(Note, { kind: cookieNote.kind }, cookieNote.text) : null,
          ),
        ),
        h('hr', { className: 'eitb-sep' }),
        h('div', { className: 'eitb-stack' },
          h('div', { className: 'eitb-label' }, tr('configConnection')),
          h('div', { className: 'eitb-actions' },
            h(Button, {
              disabled: checking,
              busy: checking,
              onClick: check,
            }, checking ? tr('configChecking') : tr('configCheck')),
            connectionLabel ? h(Badge, {
              tone: connectionStatus === 'connected'
                ? 'success'
                : connectionStatus === 'expired' || connectionStatus === 'unavailable' || connectionStatus === 'invalid'
                  ? 'error'
                  : 'warn',
            }, connectionLabel) : null,
          ),
          connection && connection.message ? h('div', { className: 'eitb-note' }, connection.message) : null,
          connectionTime ? h('div', { className: 'eitb-hint' }, tr('configCheckedAt', { time: connectionTime })) : null,
          connectionStatus === 'expired' ? h(Note, { kind: 'warn' }, tr('configLoginReentry')) : null,
        ),
      )
    }

    function ConfigView(props) {
      const { view, form, t } = props
      const tr = trFor(t)
      if (view === 'summary') {
        return h('span', { className: 'eitb-secondary' }, tr('configSummary'))
      }
      if (!form) {
        return h('div', { className: 'eitb-config' },
          h('div', { className: 'eitb-muted' }, tr('configNoForm')),
        )
      }
      return h(ConfigPage, props)
    }

    function applyLocale(ctx) {
      if (ctx && ctx.effect) ctx.effect(() => ctx.locale.register(LOCALE_NS, { zh, en }), 'eitagent-nexus: locale')
    }

    return {
      inject: ['slots', 'locale', 'remote', 'remote.commands', 'remote.credentials'],
      apply(ctx) {
        applyLocale(ctx)

        const register = () => {
          const disposers = [
            ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
              name: 'tool.call.toolview',
              key: TOOL_NAME,
              locale: LOCALE_NS,
              inject: () => ({ ctx }),
            }, ToolView)),
            ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
              name: 'tool.call.toolview',
              key: CAMPUS_BOOKING_TOOL_NAME,
              locale: LOCALE_NS,
              inject: () => ({ ctx }),
            }, ToolView)),
            ctx.slots.inject('conversation.chat.commandview', () => ctx.slots.register({
              name: 'conversation.chat.commandview',
              key: COMMAND_NAME,
              locale: LOCALE_NS,
            }, CommandView)),
            ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
              name: 'plugins.row.config',
              key: ROW_KEY,
              locale: LOCALE_NS,
              inject: () => ({ ctx }),
            }, ConfigView)),
          ]
          return () => {
            for (const dispose of disposers) {
              try {
                if (typeof dispose === 'function') dispose()
              } catch {
                /* already released by the slot system */
              }
            }
          }
        }

        if (ctx.effect) ctx.effect(register, 'eitagent-nexus: client views')
      },
    }
  },
})
