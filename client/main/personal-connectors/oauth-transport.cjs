'use strict';

const https = require('node:https');
const net = require('node:net');
const { publicLookup } = require('../package-media-request.cjs');
const { failure } = require('./oauth-provider.cjs');

const maxBytes = 128 * 1024;

function publicUrl(value) {
  // Validate before parsing. Browser URL normalization can remove dot segments,
  // turn backslashes into slashes and normalize numeric hosts into IP literals.
  if (typeof value !== 'string' || value.length > 2048 || !value.startsWith('https://') ||
      /[^\x21-\x7e]|[\\?#]|%(?:2e|2f|5c|25|00|0a|0d)|\/\.{1,2}(?:\/|$)/i.test(value)) throw failure();
  let url;
  try { url = new URL(value); } catch { throw failure(); }
  const host = url.hostname;
  const authority = value.slice(8).split('/')[0];
  if (url.protocol !== 'https:' || url.port || !host.includes('.') || net.isIP(host) ||
      ![host, host + ':443'].includes(authority.toLowerCase()) ||
      host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)) ||
      ['metadata.google.internal', 'host.docker.internal'].includes(host) || host.endsWith('.localhost'))
    throw failure();
  return url;
}

function json(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const data = JSON.parse(text);
  // JSON.parse accepts duplicate members. Reject ambiguous security metadata
  // even when the duplicate key uses a different escape sequence.
  const levels = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    if (token === '{') levels.push(new Set());
    else if (token === '}') levels.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      if (levels.at(-1).has(key)) throw failure();
      levels.at(-1).add(key);
    }
  }
  return data;
}

async function request(value, { method = 'GET', headers = {}, body, signal } = {}) {
  const url = publicUrl(value);
  if (typeof publicLookup !== 'function' || !['GET', 'POST'].includes(method) ||
      (body !== undefined && (method !== 'POST' || typeof body !== 'string' || Buffer.byteLength(body) > maxBytes)) ||
      Object.keys(headers).some(key => !/^(accept|authorization|content-type)$/i.test(key))) throw failure();
  const deadline = AbortSignal.timeout(15000);
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let response;
  try {
    bounded.throwIfAborted();
    // The socket uses only DNS answers checked by publicLookup. No pooled
    // connection, proxy, redirects or cookies are shared across requests.
    response = await new Promise((resolve, reject) => {
      const req = https.request(url, {
        method, headers: { Accept: 'application/json', 'Accept-Encoding': 'identity', ...headers },
        lookup: publicLookup, agent: false, rejectUnauthorized: true, signal: bounded,
      }, resolve);
      req.once('error', reject);
      req.end(body);
    });
    const status = response.statusCode;
    if (status >= 300 && status < 400) throw failure();
    const meta = response.headers;
    const reply = { status, headers: {} };
    // Never consume a streaming MCP response just to obtain a challenge.
    if (headers.Accept === 'text/event-stream' || status === 401) {
      if (status === 401) reply.headers['www-authenticate'] = meta['www-authenticate'] || '';
      return reply;
    }
    if (![200, 201, 400].includes(status)) return reply;
    if (meta['content-encoding'] && meta['content-encoding'] !== 'identity' ||
        Number(meta['content-length']) > maxBytes) throw failure();
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      if ((size += chunk.length) > maxBytes) throw failure();
      chunks.push(chunk);
    }
    return { ...reply, data: json(Buffer.concat(chunks)) };
  } catch (error) {
    // DNS, TLS and parser errors may contain URLs or raw provider responses.
    throw failure(error?.code === 'needs_auth' ? 'needs_auth' : 'temporary');
  } finally {
    response?.destroy();
  }
}

module.exports = { publicUrl, request };
