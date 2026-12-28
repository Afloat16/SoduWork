'use strict';

const path = require('node:path');
const installed = new WeakSet(), wrapped = new WeakSet();
const transport = require('./mcp-tool-transport');
const guard = require('./tool-guard');
const policies = require('../access-control/policy');

function reportPathBlock(reportPath) {
  return { block: true,
    reason: '自动验收报告必须写入客户端指定路径：' + reportPath + '\n请使用 write 工具写入、read 工具读回。' };
}

function reportPathGuard(session, context, reportPath) {
  if (!reportPath) return null;
  const expected = path.resolve(reportPath);
  const isReportName = value => value.startsWith('验收报告-') && value.endsWith('.json');
  const basename = path.basename(expected);
  if (!isReportName(basename)) return null;
  const name = String(context?.toolCall?.name || '');
  const args = context?.args || {};
  const cwd = session?.cwd || path.dirname(expected);
  if (name === 'write' || name === 'edit') {
    const raw = args.path || args.file_path;
    if (typeof raw !== 'string' || !raw) return null;
    const target = path.resolve(policies.resolveToolPath(name, raw, cwd));
    if (isReportName(path.basename(target)) && target !== expected) return reportPathBlock(reportPath);
    return null;
  }
  const rawCommand = typeof args.command === 'string' ? args.command
    : typeof args.cmd === 'string' ? args.cmd : '';
  // Discarding validation output does not modify the report. Keep the original
  // command intact for the SDK and its permission checks.
  const command = rawCommand.replace(/(?:[12]?>>?\s*\/dev\/null|2>&1)(?=\s|$|[;&|])/g, ' ');
  if (!command || !command.includes('验收报告-') || !/\.json\b/u.test(command) ||
      !/(?:\brm\b|\bmv\b|\bcp\b|\bunlink\b|\btruncate\b|\btee\b|>>?|\bwrite\b|\bpython(?:3)?\b|\bnode\b)/i.test(command))
    return null;
  if (/(?:\b(?:rm|mv|cp|unlink|truncate|tee)\b|>>?|\bwrite_text\b|\bjson\.dump\b|\bopen\s*\([^)]*['"][wax])/i.test(command))
    return reportPathBlock(reportPath);
  const quoted = [...command.matchAll(/(['"])(.*?)\1/g)].map(match => match[2].trim())
    .filter(value => value.includes('验收报告-') && /\.json\b/u.test(value) && /^(?:[~/@.]|\/)/.test(value));
  for (const value of quoted) {
    const target = path.resolve(policies.resolveToolPath('write', value, cwd));
    if (target !== expected) return reportPathBlock(reportPath);
  }
  if (!quoted.length && !command.includes(expected)) return reportPathBlock(reportPath);
  return null;
}

function boundedArgs(name, args) {
  if (!/^ctx_execute(?:_file)?$/.test(name)) return args;
  return { ...args, timeout: guard.contextTimeoutMs(args?.timeout) };
}

function install(session, currentReportPath) {
  if (!session?.agent || installed.has(session)) return;
  installed.add(session);
  const previous = session.agent.beforeToolCall;
  session.agent.beforeToolCall = async function (context, signal) {
    const reportBlock = reportPathGuard(session, context, currentReportPath?.());
    if (reportBlock) return reportBlock;
    const decision = await previous?.call(this, context, signal);
    if (decision?.block || signal?.aborted) return decision;
    // This public hook sees the exact object already selected by agent-core.
    // Mutate its execute property, not the tool list: lazy MCP registration
    // and per-turn active-tool changes must get the same cancellation boundary.
    const tool = context.context?.tools?.find(item => item.name === context.toolCall.name);
    if (tool && !wrapped.has(tool)) {
      const execute = tool.execute;
      tool.execute = function (id, args, signal, ...rest) {
        return transport.run(signal, () => execute.call(this, id, boundedArgs(tool.name, args), signal, ...rest));
      };
      wrapped.add(tool);
    }
    return decision;
  };
}

module.exports = { install, boundedArgs, reportPathGuard };
