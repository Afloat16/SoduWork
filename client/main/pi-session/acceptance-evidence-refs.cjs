'use strict';

// Match the Hub's optional per-check citation contract before sending a report.
// Only Hub-issued choices establish a fingerprint; a filename or a bare hash never does.
const KINDS = new Set(['file', 'url', 'commit', 'text', 'check', 'image']);
const FIELDS = new Set(['kind', 'ref', 'fingerprint', 'note']);
const ATTACHMENT_ARTIFACT_ALIAS = /^artifact:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):files$/;

function invalid(checkIndex, refIndex, reason) {
  const position = '验收报告第 ' + (checkIndex + 1) + ' 项的' +
    (refIndex === undefined ? '' : '第 ' + (refIndex + 1) + ' 个') + '证据引用';
  const detail = { invalid_list: '必须是数组，且每项标准最多引用 20 条证据',
    duplicate_ref: '包含重复引用', too_many_refs: '总数超过 200 条' }[reason];
  throw Object.assign(Error(position + '无效' + (detail ? '（' + detail + '）' : '') +
    '，请按本次固定交付的证据选项重新生成报告。'),
  { code: 'INVALID_ACCEPTANCE_EVIDENCE_REF', checkIndex, refIndex, reason });
}

function reference(value, checkIndex, refIndex) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !FIELDS.has(key))) invalid(checkIndex, refIndex, 'invalid_shape');
  if (!KINDS.has(value.kind)) invalid(checkIndex, refIndex, 'invalid_kind');
  if (typeof value.ref !== 'string' || !value.ref.trim() || Array.from(value.ref).length > 512)
    invalid(checkIndex, refIndex, 'invalid_ref');
  const digest = value.kind === 'commit' ? /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/ : /^[0-9a-f]{64}$/;
  const lengths = value.kind === 'commit' ? [40, 64] : [64];
  if (typeof value.fingerprint !== 'string' || !lengths.includes(value.fingerprint.length) || !digest.test(value.fingerprint))
    invalid(checkIndex, refIndex, 'invalid_fingerprint');
  if (Object.hasOwn(value, 'note') && (typeof value.note !== 'string' || Array.from(value.note).length > 1000))
    invalid(checkIndex, refIndex, 'invalid_note');
  // Validation must not rewrite existing structured references or their notes.
  return value;
}

function bindChoice(value, options, checkIndex, refIndex) {
  const choices = options.filter(item => item?.kind === value.kind &&
    typeof item.ref === 'string' && item.ref.trim() === value.ref.trim());
  if (choices.length === 1 && choices[0].fingerprint === value.fingerprint) return value;
  // Some model reports copy the artifact namespace onto a fixed attachment ID.
  // Accept only the exact current file/image choice with the same fingerprint.
  const alias = ['file', 'image'].includes(value.kind) && ATTACHMENT_ARTIFACT_ALIAS.exec(value.ref.trim());
  const aliases = alias ? options.filter(item => item?.kind === value.kind &&
    typeof item.ref === 'string' && item.ref.trim() === alias[1] && item.fingerprint === value.fingerprint) : [];
  if (aliases.length === 1) return { ...value, ref: aliases[0].ref };
  invalid(checkIndex, refIndex, 'unbound_ref');
}

function normalizeReport(report, { options, attachmentIds, deliveryIds = attachmentIds }) {
  let count = 0;
  const checks = report.checks.map((check, checkIndex) => {
    if (!Object.hasOwn(check, 'evidenceRefs')) return check;
    if (!Array.isArray(check.evidenceRefs) || check.evidenceRefs.length > 20)
      invalid(checkIndex, undefined, 'invalid_list');
    count += check.evidenceRefs.length;
    if (count > 200) invalid(checkIndex, undefined, 'too_many_refs');
    const seen = new Set();
    const evidenceRefs = check.evidenceRefs.map((value, refIndex) => {
      let normalized;
      if (typeof value === 'string') {
        // Legacy reports used attachment IDs. Resolve only an exact, unique fixed-delivery
        // attachment and its Hub choice, never optional/input files or guessed artifact IDs.
        const files = attachmentIds.filter(id => id === value);
        const delivered = deliveryIds.filter(id => id === value);
        const choices = options.filter(item => item?.ref === value);
        if (files.length !== 1 || delivered.length !== 1 || choices.length !== 1 || !['file', 'image'].includes(choices[0].kind))
          invalid(checkIndex, refIndex, 'unbound_legacy_ref');
        const { kind, ref, fingerprint } = choices[0];
        normalized = reference({ kind, ref, fingerprint }, checkIndex, refIndex);
      } else {
        normalized = reference(value, checkIndex, refIndex);
        normalized = bindChoice(normalized, options, checkIndex, refIndex);
      }
      const key = JSON.stringify([normalized.kind, normalized.ref.trim()]);
      if (seen.has(key)) invalid(checkIndex, refIndex, 'duplicate_ref');
      seen.add(key);
      return normalized;
    });
    return { ...check, evidenceRefs };
  });
  return { ...report, checks };
}

module.exports = { normalizeReport };
