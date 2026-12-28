export async function requirementsJourney(ctx) {
  const { journey, navigate, assert, requirementTitle } = ctx;
  await journey('UJ-10', '单一需求创建、完成标准、详情和阶段维护', async () => {
    await navigate('history');
    await ctx.main.waitFor(() => document.querySelector('.requirements-board'), null, 6000);
    try {
      await ctx.main.run(() => document.querySelector('#hbAdd').click());
      await ctx.main.waitFor(() => document.querySelector('#workEntryLayer #cpTitle'), null, 6000);
      await ctx.main.run(title => {
        const set = (selector, value) => {
          const field = document.querySelector(selector); field.value = value;
          field.dispatchEvent(new Event('input', { bubbles: true }));
        };
        set('#cpTitle', title);
        set('#cpNote', 'Verify a requirement keeps its business context without a second execution entry.');
        while (document.querySelectorAll('#cpCheck .cp-ck-t').length < 2) document.querySelector('#cpCkAdd').click();
        ['Requirement remains visible', 'Task keeps acceptance criteria'].forEach((value, index) => {
          const field = document.querySelectorAll('#cpCheck .cp-ck-t')[index]; field.value = value;
          field.dispatchEvent(new Event('input', { bubbles: true }));
        });
        document.querySelector('[data-selbtn="who"]').click();
        document.querySelector('[data-selv="who|me"]').click();
        const stage = document.querySelector('#cpTriage'); stage.value = 'ready'; stage.dispatchEvent(new Event('change', { bubbles:true }));
        document.querySelector('#cpCreate').click();
      }, requirementTitle);
      await ctx.main.waitFor(() => document.querySelector('.wes-result-dialog.is-success[open] .wes-result-secondary'), null, 15000);
      const saved = await ctx.main.run(async title => (await SoduWorkAPI.getTasks()).filter(t => t.title === title), requirementTitle);
      assert(saved.length === 1 && saved[0].status === 'todo' && saved[0].triageStage === 'ready' &&
        saved[0].note.includes('business context') && saved[0].acceptanceCriteria.length === 2,
        '需求字段没有写入同一 Task，或产生了重复执行入口', saved);
      ctx.requirementId = saved[0].id;
      await ctx.main.run(() => document.querySelector('.wes-result-secondary').click());
      await ctx.main.waitFor(id => document.querySelector('.rq-detail-content')?.dataset.taskId === id && document.querySelector('[data-rq-edit]'), ctx.requirementId);
      await ctx.main.run(() => document.querySelector('[data-rq-edit]').click());
      await ctx.main.waitFor(() => document.querySelector('#rqEditForm'), null, 7000);
      const detail = await ctx.main.run(() => ({
        title: document.querySelector('#rqEditForm [name="title"]').value,
        note: document.querySelector('#rqEditForm [name="note"]').value,
        overflow: document.documentElement.scrollWidth > innerWidth + 1,
      }));
      assert(detail.title === requirementTitle && detail.note.includes('business context') && !detail.overflow,
        '需求详情未保留原文或页面发生溢出', detail);
      await ctx.main.run(() => {
        const form = document.querySelector('#rqEditForm'); form.elements.triageStage.value = 'clarifying';
        form.requestSubmit();
      });
      const updated = await ctx.main.waitFor(async id => {
        const task = await SoduWorkAPI.getTask(id); return task.triageStage === 'clarifying' ? task : false;
      }, ctx.requirementId, 7000);
      assert(updated.status === 'todo' && updated.requirementStage === 'clarifying',
        '需求阶段变更不应伪造执行状态', updated);
      const same = await ctx.main.run(async title => (await SoduWorkAPI.getTasks()).filter(t => t.title === title), requirementTitle);
      assert(same.length === 1 && same[0].id === ctx.requirementId, '维护需求不能创建第二个 Task', same);
    } finally {
      await ctx.main.run(() => { WorkEntrySheet.close(true, true); RequirementsDetail.close(); }).catch(() => {});
    }
  });
}

export async function catalogJourney(ctx) {
  const { journey, navigate, assert, requirementTitle, findTaskOnServer, cleanupNamedTask } = ctx;
  await journey('UJ-11', '插件中心真实入口、详情与能力页签', async () => {
    await navigate('skills');
    const center = await ctx.main.waitFor(() => {
      const panel = document.querySelector('#capPanel');
      const shell = panel?.querySelector('.cap-shell');
      const cards = panel?.querySelectorAll('.cap-plugin-card') || [];
      if (!panel || !panel.classList.contains('show') || !shell || !cards.length) return false;
      return {
        tabs: Array.from(panel.querySelectorAll('[data-cap-tab]')).map((node) => node.dataset.capTab),
        cards: cards.length,
        error: panel.textContent.includes('插件目录没有加载成功'),
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    }, null, 10000, 160);
    assert(center.tabs.includes('plugins') && center.tabs.includes('skills') && center.tabs.includes('connections') &&
      center.tabs.includes('market') && center.cards > 0 && !center.error && !center.overflow,
    '插件中心没有完整加载插件、技能、连接器和市场入口', center);
    await ctx.main.run(() => {
      document.querySelector('#capPanel .cap-plugin-card [data-plugin]')?.click();
      return true;
    });
    const detail = await ctx.main.waitFor(() => {
      const modal = document.querySelector('#capModalLayer');
      const body = document.querySelector('#capModalBody');
      if (!modal || modal.hidden || !body || !body.textContent.trim()) return false;
      const box = modal.querySelector('.cap-modal');
      return {
        title: document.querySelector('#capModalTitle')?.textContent.trim() || '',
        body: body.textContent,
        action: document.querySelector('#capModalFoot button, #capModalFoot [role="button"]')?.textContent.trim() || '',
        overflow: !!box && box.scrollWidth > box.clientWidth + 1,
      };
    }, null, 6000);
    assert(detail.title && detail.body.includes('当前状态') && detail.body.includes('权限与风险') &&
      detail.action && !detail.overflow, '插件详情没有呈现可用状态、风险与下一步动作', detail);
    await ctx.main.run(() => { document.querySelector('#capModalClose')?.click(); return true; });
    await ctx.main.run(() => { document.querySelector('#capPanel [data-cap-tab="skills"]')?.click(); return true; });
    const skills = await ctx.main.waitFor(() => {
      const panel = document.querySelector('#capPanel');
      const shell = panel?.querySelector('.cap-shell.cap-tab-skills');
      if (!shell) return false;
      return {
        text: panel.textContent,
        saveState: !!panel.querySelector('#capSkillSaveState'),
        hasSkillRows: panel.querySelectorAll('[data-skill], .skill-row, .cap-skill').length,
      };
    }, null, 8000, 160);
    assert(skills.saveState && !skills.text.includes('能力目录没有加载成功'),
      'Skill 页签没有完成加载或自动保存状态不可见', skills);
    await ctx.main.run(() => { document.querySelector('#capPanel [data-cap-tab="market"]')?.click(); return true; });
    const market = await ctx.main.waitFor(() => {
      const panel = document.querySelector('#capPanel');
      const shell = panel?.querySelector('.cap-shell.cap-tab-market');
      return shell && {
        cards: panel.querySelectorAll('.cap-market-row').length,
        text: panel.textContent,
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    }, null, 8000, 160);
    assert(market.cards > 0 && !market.text.includes('插件目录没有加载成功') && !market.overflow,
      '插件市场入口没有呈现可用目录或出现页面溢出', market);
    await ctx.main.run(() => { document.querySelector('#capClose')?.click(); return true; });
  });
}
