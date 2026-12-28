'use strict';
// Keep the platform's lifecycle checks, including conditional removal, on the
// same account vault used by ordinary personal connectors.
async function request(service, identity, method, route, body, headers) {
  if (method === 'GET' && route === '/mcp-servers') {
    const view = await service.manage(identity, 'list');
    if (headers['X-SoduWork-Deletion-Revision'] === '1') {
      for (const row of view.personal) row.deletionRevision = row.localRevision;
    }
    return { ...view, company: [] };
  }
  if (method === 'POST' && route === '/mcp-servers/probe')
    return service.manage(identity, 'probe', { server: body });
  if (method === 'POST' && route === '/mcp-servers/upsert')
    return service.manage(identity, 'save', body);
  if (method === 'PATCH' && route === '/mcp-servers/selection')
    return service.manage(identity, 'selection', body);
  const [, base, encoded, field] = route.split('/');
  if (base === 'mcp-servers' && encoded) {
    const id = decodeURIComponent(encoded);
    if (field === 'tags' && method === 'PATCH') return service.manage(identity, 'tags', { ...body, id });
    if (!field && method === 'DELETE' && body.original.localRevision &&
        body.original.deletionRevision === body.original.localRevision) {
      const original = { ...body.original };
      delete original.deletionRevision;
      return service.manage(identity, 'delete', { id, original });
    }
  }
  throw Error('请刷新本机飞书连接后重试');
}

module.exports = { request };
