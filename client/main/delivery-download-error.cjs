'use strict';

// Only known service messages may cross into the UI; proxy bodies and storage paths stay private.
async function failure(response, fallback) {
  let detail;
  try {
    const bytes = await require('./library-binary.cjs').readResponse(response, 16 * 1024);
    const body = JSON.parse(bytes.toString('utf8'));
    detail = body?.detail;
  } catch (_) { /* Malformed and oversized error bodies use the status-based fallback. */ }
  if ((response.status === 404 && detail === '附件文件已丢失') ||
      (response.status === 502 && detail === '当前固定版本的源文件已丢失，拒绝返回不完整压缩包'))
    return { message: '源文件已丢失，请从原执行电脑或服务器备份恢复附件后重试', retryable: false };
  // Hub also uses 502 for mismatched or incomplete content. Only retry a
  // generic gateway failure unless the service explicitly permits a retry.
  const retryable = [408, 502, 503, 504].includes(response.status) && detail?.retryable !== false &&
    (response.status !== 502 || !detail || detail.retryable === true);
  return { message: fallback, retryable };
}

async function message(response, fallback) {
  return (await failure(response, fallback)).message;
}

module.exports = { failure, message };
