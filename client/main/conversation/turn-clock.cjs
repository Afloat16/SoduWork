'use strict';

// Use the device's calendar, not UTC midnight or the archive's last timestamp.
// A numeric offset also disambiguates repeated wall times on DST transitions.
function now(date = new Date()) {
  const minutes = -date.getTimezoneOffset();
  const pad = n => String(n).padStart(2, '0');
  const day = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join('-');
  const offset = (minutes < 0 ? '-' : '+') + pad(Math.floor(Math.abs(minutes) / 60)) + ':' + pad(Math.abs(minutes) % 60);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' + offset;
  const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(':');
  return { day, stamp: day + 'T' + time + offset + ' ' + zone };
}

function extension(pi) {
  // Chain the current prompt, including any retired-tool notice. Mutating
  // appendSystemPrompt would persist the timestamp and lose it on some resumes.
  pi.on('before_agent_start', event => ({
    systemPrompt: event.systemPrompt + '\n\n<soduwork-current-time>' + module.exports.now().stamp + '</soduwork-current-time>\n' +
      '按上述设备时间理解相对日期。用户指定时区时按其时区换算。设备时间不表示知识截止日或资料更新日。'
  }));
}
module.exports = { now, extension };
