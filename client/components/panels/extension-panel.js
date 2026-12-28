/* Host-owned view shared by the extension drawer and chat workbench.
   Package text is inert, including names and localization keys. */
(function (global) {
  'use strict';
  function stateLabel(state) {
    return state === 'running' ? '运行中' : state === 'idle' ? '待运行' : '已停用';
  }

  function render(panel, escape) {
    const value = text => '<bdi data-user-content>' +
      escape(String(text || '').replace(/[\u202a-\u202e\u2066-\u2069]/g, '')) + '</bdi>';
    const tools = panel.tools || [];
    const help = panel.state === 'disabled' ? '启用后，再手动运行扩展。' :
      panel.state === 'idle' ? '运行后，这里会显示可用的会话工具。' :
        panel.action ? '在对话中描述你的需求。每次工具调用都需要你确认。' :
          '暂时没有可单独授权给此扩展的工具。';
    return '<section class="sw-extension-view">' +
      '<header><span class="sw-extension-state' + (panel.state === 'running' ? ' is-active' : '') + '">' +
      stateLabel(panel.state) + '</span>' + value(panel.version) + '</header>' +
      '<h3>' + value(panel.title) + '</h3><p>' + help + '</p>' +
      (tools.length ? '<h4><span>可用工具</span><span>' + tools.length + '</span></h4><ul>' +
        tools.map(tool => '<li><code>' + value(tool.name) + '</code>' +
          (tool.description ? '<p>' + value(tool.description) + '</p>' : '') + '</li>').join('') +
        '</ul>' : '') + '</section>';
  }

  global.SoduWorkExtensionPanel = { render, stateLabel };
})(globalThis);
