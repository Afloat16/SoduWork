'use strict';

// A website may redirect to its identity provider in JavaScript. Stop before the
// identity page loads. Never copy web client parameters, cookies or page content.
function originOf(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.search && !url.hash)
      return url.origin;
  } catch { /* Invalid website URLs have no permitted origin. */ }
}

function bind(contents, website, notify) {
  const origin = originOf(website);
  const session = contents.session;
  let issuer = '';
  function block(value, main) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password || url.port) return true;
      if (main) {
        const match = url.pathname.match(/^(\/(?:[\w.-]+\/)*realms\/[\w.-]+)\/protocol\/openid-connect\/auth\/?$/);
        if (match) {
          if (!issuer) {
            issuer = url.origin + match[1];
            notify(issuer);
          }
          return true;
        }
      }
      return url.origin !== origin;
    } catch { return true; }
  }
  session.webRequest.onBeforeRequest((details, done) => {
    done({ cancel: !['GET', 'HEAD'].includes(details.method) || block(details.url, details.resourceType === 'mainFrame') });
  });
  for (const event of ['will-navigate', 'will-redirect']) {
    contents.on(event, (event, url) => { if (block(url, true)) event.preventDefault(); });
  }
  session.on('will-download', event => event.preventDefault());
  contents.on('before-input-event', event => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => { block(url, true); return { action: 'deny' }; });
  contents.once('destroyed', () => {
    session.webRequest.onBeforeRequest(null);
    void Promise.allSettled([session.closeAllConnections(), session.clearAuthCache(), session.clearData()]);
  });
}

module.exports = { bind, originOf };
