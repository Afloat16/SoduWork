'use strict';

const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

// Replace only the public CDN socket. Chromium, the package protocol, CSP and
// image decoding still run in their normal processes.
module.exports = (respond) => (url, options, callback) => {
  const request = new EventEmitter();
  request.setTimeout = () => request;
  request.end = () => {
    const { bytes = Buffer.alloc(0), headers, statusCode = 200 } = respond(url, options);
    callback(Object.assign(Readable.from([bytes]), { headers, statusCode }));
  };
  return request;
};
