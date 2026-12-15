'use strict';

/* Model providers and the SoduWork proxy use several error shapes. Keep the raw
   value in the in-memory audit state, but never put a proxy envelope or an
   upstream response into user-facing chat text. */

// Older Hub streams expose only localized message text because the SDK discards envelope.code.
// Recognize only published capacity-error text; generic retry wording must not authorize retries.
const LEGACY_CAPACITY_STATUS = new Map([
  ['模型并发调度连接中断，请稍后重试', 503],
  ['模型并发调度暂时不可用，请稍后重试', 503],
  ['模型等待队列已满，请稍后重试', 429],
  ['等待模型服务超时，请稍后重试', 429],
  ['模型服务当前繁忙，请稍后重试', 429],
  ['模型服务当前繁忙或额度受限，请稍后重试', 429],
]);
const TRANSIENT_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const TRANSIENT_RE = /time[ -]?out|timed\s*out|upstream\s+connect|disconnect\s*\/\s*reset|connection\s+reset|connection\s+refused|(?:network|connection)\s+error|fetch\s+failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|socket\s+hang\s+up|temporarily\s+unavailable|(?:bad\s+gateway|gateway\s+error)|didn'?t\s+respond\s+in\s+time/i;
const LOCAL_CREDENTIAL_EXPIRED = /(?:session|credential|token|key|密钥|凭据|会话).{0,30}(?:expired|expiry|expiration|过期|失效)|(?:expired|过期|失效).{0,30}(?:session|credential|token|key|密钥|凭据|会话)/i;
// These are the published authentication dependency's HTTP 401 details. The
// shared principal cache uses the device-session wording for AI proxy tickets.
const HUB_TICKET_DETAILS = new Set(['AI 对话凭证已失效，请重新打开对话', '设备会话已失效，请重新连接',
  '需要有效的 AI 对话凭证', 'A valid AI proxy ticket is required', 'AI proxy ticket expired']);
const HUB_BINDING_DETAILS = new Set(['设备授权已变更，请重新连接', '设备归属已变更，请重新连接']);
const HUB_SUFFIX = /(?: \[soduwork-trace:[a-f0-9]{32}\])?(?: Retry after \d+(?:\.\d+)? seconds\.)?$/;
const AUTH_STATUS_PREFIX = /^(?:(?:HTTP\s+)?401\b|The chat model rejected this request \(401\))\s*[:：]?\s*/i;
// These are the native SDK's premature-stream/transport errors, including
// HTTP 200 responses that end before a terminal event. Exhausting the SDK's
// retry budget must still expose the existing explicit continuation action.
const STREAM_INTERRUPTION_RE = /^(?:TypeError:\s*)?terminated$|\bother side closed\b|\bconnection\s+lost\b|\bsocket connection was closed\b|\bwebsocket[ :]+(?:closed|error)\b|\bstream ended (?:without\b|before (?:message_stop|a terminal response event)\b)/i;
// An unrecognized gateway body must not become chat text. In particular, do
// not strip HTML and retain its internal addresses, request tokens or headers.
const PRIVATE_RESPONSE_RE = /<\/?[a-z][^>]*>|<!doctype\b|&lt;\/?[a-z]|\b(?:https?|wss?):\/\/|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:authorization|api[-_ ]?key|access[-_ ]?token|password|secret)\s*[:=]|\bbearer\s+\S+/i;
const IMAGE_REJECTION_RE = /image[_ -]?input[_ -]?(?:rejected|unsupported)|(?:image|vision|multimodal).{0,50}(?:not supported|unsupported|rejected|maximum|limit)/i;
const CONNECTION_FAILURE = '无法连接模型服务，请检查服务状态和地址';
const OUTPUT_LIMIT_MESSAGE = '请求的最大输出 Token 超过模型服务限制；请在模型配置中调整“最大输出 Token”，并核对“上下文窗口”';
const OUTPUT_LIMIT_RE = /\b(?:max_(?:completion_|output_)?tokens|maxOutputTokens)\b.{0,160}(?:cannot be greater than|must be (?:less than|<=|at most)|exceeds?\b|too (?:large|high)|maximum (?:allowed|value)|is (?:greater|higher) than)/i;

function textOf(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (value instanceof Error) return String(value.message || value);
  if (typeof value === 'object') {
    if (typeof value.message === 'string') return value.message;
    try { return JSON.stringify(value); } catch (error) { return String(value); }
  }
  return String(value);
}

function payloadOf(source) {
  const start = source.indexOf('{');
  if (start < 0) return null;
  try { return JSON.parse(source.slice(start)); } catch (error) { return null; }
}

function classificationText(source) {
  const envelope = payloadOf(source);
  if (!envelope || typeof envelope !== 'object') return source;
  // Correlation labels are opaque metadata, not provider error semantics.
  return source.slice(0, source.indexOf('{')) + JSON.stringify(envelope,
    (key, value) => ['diagnosticId', 'upstreamRequestId'].includes(key) ? undefined : value);
}

function statusOf(source, payload, error) {
  const explicit = [error, payload].filter(Boolean)
    .flatMap(item => [item.status, item.statusCode, item.code]).map(Number)
    .find(value => value >= 400 && value < 600);
  if (explicit >= 400 && explicit < 600) return explicit;
  const match = source.match(/\bHTTP(?:\/\d(?:\.\d)?)?\s+([45]\d{2})\b|^([45]\d{2})(?=$|[\s:<({])|(?:^|\s)([45]\d{2})(?=\s*(?:[:{<]|status\s+code|\(no body\)))|<(?:title|h1)\b[^>]*>\s*([45]\d{2})\b|rejected this request\s*\(([45]\d{2})\)/i);
  if (match) return Number(match.slice(1).find(Boolean));
  // A message-only SDK retains the optional Hub trace and Retry-After suffix.
  const legacy = source.replace(HUB_SUFFIX, '');
  return LEGACY_CAPACITY_STATUS.get(legacy.replace(HUB_SUFFIX, '')) || 0;
}

const NEUTRAL_403 = /^(?:(?:http\s+)?403|(?:(?:http\s+)?403\b\s*[:：-]?\s*)?(?:forbidden|request[ _-]rejected|request[ _-]denied|upstream_error|status code \(no body\)|模型请求被拒绝)[.!。]?)$/i;
function neutralForbiddenBody(payload) {
  if (!payload || Array.isArray(payload)) return false;
  const wrapped = Object.hasOwn(payload, 'error');
  if (wrapped && Object.keys(payload).some(k => !['error', 'request_id', 'requestId'].includes(k))) return false;
  const err = wrapped ? payload.error : payload;
  if (typeof err === 'string') return NEUTRAL_403.test(err.trim());
  if (!err || typeof err !== 'object' || Array.isArray(err)) return false;
  let matched = false;
  for (const [key, field] of Object.entries(err)) {
    if (key === 'request_id' || key === 'requestId') continue;
    if (!['status', 'statusCode', 'code', 'type', 'message', 'detail'].includes(key)) return false;
    if (field == null) continue;
    if (field !== 403 && !(typeof field === 'string' && NEUTRAL_403.test(field.trim()))) return false;
    matched = true;
  }
  return matched;
}

function neutralForbidden(value, raw) {
  if (value && typeof value === 'object' && !(value instanceof Error)) return neutralForbiddenBody(value);
  if (value instanceof Error && value.error !== undefined && !neutralForbiddenBody({ error: value.error })) return false;
  if (NEUTRAL_403.test(raw)) return true;
  // SDK strings may prefix a JSON envelope with a status. Read the whole body.
  const body = raw.replace(/^(?:http\s+)?403\b\s*[:：-]?\s*/i, '');
  if (!body.startsWith('{')) return false;
  try { return neutralForbiddenBody(JSON.parse(body)); } catch { return false; }
}

function authFailure(raw, value, localOnly) {
  if (localOnly) return LOCAL_CREDENTIAL_EXPIRED.test(raw) ? 'local' : '';
  // The SDK may serialize FastAPI's detail after the HTTP status. Only the
  // Hub authenticates the request before opening the upstream response.
  const body = raw.replace(AUTH_STATUS_PREFIX, '');
  const structured = value && typeof value === 'object' &&
    (value.detail !== undefined || value.type || value.error || value.code);
  const envelope = structured ? value : body.startsWith('{') ? payloadOf(body) : null;
  const error = envelope?.error || envelope;
  const message = String(error?.message || raw).trim()
    .replace(AUTH_STATUS_PREFIX, '').replace(HUB_SUFFIX, '');
  if (!envelope?.error && !error?.type && !error?.code) {
    const reason = envelope?.detail ?? body;
    if (HUB_TICKET_DETAILS.has(reason)) return 'ticket';
    if (HUB_BINDING_DETAILS.has(reason)) return 'binding';
  }
  // Old Hubs send this message for an upstream HTTP 401, including inside an
  // HTTP 200 SSE stream where the SDK discards the structured proxy envelope.
  if (message === '密钥不对或已过期' || message === 'HTTP 401：密钥不对或已过期') return 'upstream';
  return '';
}

function describe(value, afterToolResult = false, localOnly = false) {
  const raw = textOf(value).trim();
  const source = classificationText(raw);
  // The Hub issues an opaque correlation token; provider headers/bodies are
  // never copied into chat. SDKs may retain only this fixed message marker.
  const diagnosticId = raw.match(/\[soduwork-trace:([a-f0-9]{32})\]/)?.[1] || '';
  const payload = value && typeof value === 'object' ? value : payloadOf(raw);
  const error = payload && payload.error && typeof payload.error === 'object'
    ? payload.error : payload;
  const quota = require('../../core/token-quota').detail(
    payload instanceof Error ? { ...payload, message: source } : payload || source);
  if (quota) return { raw, payload, type: 'quota', status: 403, proxy: true, transient: false,
    retryable: false, code: quota.code, quota: quota.quota,
    publicText: '当前 AI 使用额度暂不可用，请查看额度详情' };
  const type = String(error && error.type || '');
  const status = statusOf(source, payload, error);
  const upstream = String(error && error.upstream || '');
  const combined = [source, classificationText(String(error && error.message || '')), upstream].join(' ');
  const proxy = /soduwork(?:_work)?_proxy_error/i.test(type + ' ' + source);
  const providerCode = String(error?.providerCode || error?.code || '') === '1113' ||
    /供应商错误码\s*[:：]?\s*1113\b/.test(combined) ? '1113' : '';
  const billing = Boolean(providerCode) || /upstream_billing_error|billing_required|insufficient_quota|insufficient_balance|billing_hard_limit_reached|余额不足|计费额度不可用/i.test(combined);
  const outputLimit = [0, 400, 422].includes(status) && !billing &&
    (OUTPUT_LIMIT_RE.test(combined) || /\boutput_token_limit_exceeded\b/.test(combined) || combined.includes(OUTPUT_LIMIT_MESSAGE));
  const transient = TRANSIENT_STATUS.has(status) || TRANSIENT_RE.test(combined) ||
    STREAM_INTERRUPTION_RE.test(raw) || STREAM_INTERRUPTION_RE.test(String(error && error.message || ''));
  const auth = !billing && status === 401 ? authFailure(raw, value, localOnly) : '';
  const authExpired = auth === 'ticket' || auth === 'local';
  const permanent = billing || outputLimit || /insufficient_quota|quota exceeded|billing|out of budget|available balance|usage limit reached/i.test(combined) ||
    [400,403,404,413,422].includes(status) || (status === 401 && !authExpired);
  const retryable = authExpired || (!permanent && (transient || proxy && status === 0));

  let genericForbidden = false, hubGenericForbidden = false;
  let publicText = '';
  const privateResponse = PRIVATE_RESPONSE_RE.test(raw) || Boolean(payload && !(payload instanceof Error));
  if (billing || outputLimit || proxy || status || transient || privateResponse) {
    if (billing) {
      publicText = '模型服务余额不足或计费额度不可用' + (providerCode ? '（供应商错误码 1113）' : '') +
        '；请检查供应商账单、API Key 类型和接口地址';
    } else if (outputLimit) {
      publicText = OUTPUT_LIMIT_MESSAGE;
    } else if ([400, 422].includes(status) && error?.code === 'thinking_disabled_unsupported') {
      publicText = '该模型不支持关闭思考；请在模型高级设置把“思考能力”改为“始终开启”后重试';
    } else if (/context_length_exceeded|context length exceeded|prompt (?:is )?too long/i.test(combined)) {
      publicText = '当前上下文超过模型容量，历史和本轮输入已保留';
    } else if (IMAGE_REJECTION_RE.test(combined)) {
      publicText = '当前模型不接受图片输入，请切换支持图片的模型或启用视觉适配';
    } else if (status === 403) {
      const classifiedCode = error?.code && !['403', 'forbidden', 'request_rejected', 'upstream_error'].includes(String(error.code).toLowerCase());
      const specific = /(?:credential|api[ _-]?key|unauthori[sz]ed|permission|not (?:allowed|authori[sz]ed)|access denied|authentication|denied by policy|(?:invalid|expired|missing)[ _-](?:token|signature)|unsupported|rate[ _-]?limit|quota|balance|billing|model[_ -]not[_ -]found|insufficient|content[_ -]filter|凭据|密钥|权限|配额|额度|余额|无权|未授权|安全策略|策略拦截)/i;
      const notice = String(error?.message || source);
      hubGenericForbidden = /^(?:403\s+)?HTTP 403：模型请求被拒绝 \[soduwork-refusal:generic\] \[soduwork-trace:[a-f0-9]{32}\](?: Retry after [\d.]+ seconds\.)?$/i.test(notice) &&
        (!error?.refusalCategory || error.refusalCategory === 'generic');
      genericForbidden = !classifiedCode && !specific.test(combined) &&
        (hubGenericForbidden || neutralForbidden(value, raw));
      publicText = afterToolResult ? '工具已完成，请求模型继续生成时被拒绝' : '模型请求被拒绝';
    } else if (status === 401) {
      publicText = ({
        ticket: 'Hub 对话凭证已失效，可恢复这一轮以刷新凭证',
        upstream: '模型供应商拒绝了 Hub 配置的凭据，请检查该模型的配置或联系管理员',
        binding: '设备授权或归属已变更，请重新连接 Hub',
        local: '本地模型凭据已失效，请检查本地模型配置',
      })[auth] || ({
        ticket: 'Hub 对话凭证已失效，可恢复这一轮以刷新凭证',
        upstream: '模型供应商拒绝了 Hub 配置的凭据，请检查该模型的配置或联系管理员',
        binding: '设备授权或归属已变更，请重新连接 Hub',
        local: '本地模型凭据已失效，请检查本地模型配置',
      })[auth] || '模型服务拒绝了当前凭据或模型权限。个人服务请在「我的模型」检查个人 Key，企业服务请联系管理员核对模型授权';
    } else if (status === 404) {
      publicText = '模型服务地址或模型不存在';
    } else if (status === 429) {
      publicText = '模型服务当前繁忙或额度受限';
    } else if (transient) {
      // SDKs may keep only the message or wrap the proxy JSON in an Error.
      const connectionFailed = status === 502 && String(payloadOf(source)?.error?.message || error?.message || source)
        .replace(/^(?:HTTP\s+)?502\b\s*[:：]?\s*/i, '').replace(HUB_SUFFIX, '') === CONNECTION_FAILURE + '（HTTP 502）';
      publicText = connectionFailed ? CONNECTION_FAILURE : '模型服务暂时不可用';
    } else {
      publicText = '模型服务返回了暂时无法处理的错误';
    }
    if (status) publicText += '（HTTP ' + status + '）';
  }
  if (publicText && diagnosticId) publicText += ' [soduwork-trace:' + diagnosticId + ']';
  return { raw, payload, type, status, proxy, transient, authExpired, retryable, publicText,
    ...(genericForbidden ? { genericForbidden: true } : {}),
    ...(genericForbidden && hubGenericForbidden ? { hubGenericForbidden: true } : {}),
    ...(diagnosticId ? { diagnosticId } : {}),
    ...(auth === 'ticket' ? { code: 'hub_proxy_ticket_invalid' } : {}),
    ...(billing ? { code: 'upstream_billing_error', providerCode } : {}),
    ...(outputLimit ? { code: 'output_token_limit_exceeded' } : {}) };
}

function forDisplay(value, limit = 200, afterToolResult = false, localOnly = false) {
  const info = describe(value, afterToolResult, localOnly);
  if (!info.raw) return '';
  if (info.publicText) return info.publicText;
  return info.raw.replace(/\s+/g, ' ').trim().slice(0, Math.max(40, Number(limit) || 200));
}

module.exports = { describe, forDisplay, textOf };
