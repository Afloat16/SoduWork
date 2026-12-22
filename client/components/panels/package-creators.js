/* Plugin Developer and Skill Studio share the verified package review surface. */
(function (global) {
  'use strict';
  const registry = global.SoduWorkCreatorRegistry;
  function intent(request) {
    const reuse = request.match(/^(?:请)?(?:帮我|给我|为我)?(?:把|将)(?:刚才|刚刚|上面|这|本次)[^。！？?\n，,、]{0,25}(?:做成|制成|保存为|整理成)(?:一个)?(插件|技能)(?:$|[。，,！：:])/u);
    if (reuse) return reuse[1] === '技能' ? 'skill' : 'plugin';
    const match = request.match(/^(?:请|麻烦)?(?:帮我|给我|为我)?(?:创建|新建|制作|做|开发|添加)([^。！？?\n，,、]{0,24}?)(插件|技能)(?:$|[。，,！：:])/u);
    if (!match || /不|无需|别|关于|介绍|依赖|比较|讲解|推荐/.test(match[1])) return '';
    return match[2] === '技能' ? 'skill' : 'plugin';
  }

  function register(kind, title, selectionTitle) {
    const skill = kind === 'skill';
    registry.mount({
      apiVersion: 1, kind, pluginId: registry.ids[kind], title, selectionTitle,
      matches: text => intent(text) === kind,
      inputs: state => skill ? { operation: state.operation, target: 'soduwork' } : {},
      artifact: {
        manualOnly: true,
        read(button, card) {
          const { pluginDraftRef: ref, installPluginDraft: target } = button.dataset;
          if (target && (card?.dataset.skillPackage === 'true') === skill)
            return { ref, target, revision: card?.dataset.pluginDraftRevision };
        },
        start: (flow, draft) => global.SoduWorkPackageChat.start(flow, { ...draft, skill }),
      },
    });
  }
  register('plugin', '制作插件', '将选中内容做成插件');
  register('skill', '创建技能', '将选中内容做成技能');
})(window);
