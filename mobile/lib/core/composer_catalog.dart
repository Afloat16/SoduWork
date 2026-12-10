import '../models/work_models.dart';
import '../state/session_feed.dart';
import 'soduwork_api.dart';

/// Projects the current account's work lists into the small chat picker.
class ComposerCatalog {
  ComposerCatalog(this.api, this.check);

  final SoduWorkApi api;
  final void Function() check;
  bool _opening = false;

  static bool _requirement(Map<String, dynamic> args) =>
      switch (args['group']) {
        'requirement' => true,
        'automation' => false,
        _ => throw const ApiFailure('此工作列表不可用。'),
      };

  Future<List<SessionFeedEntry>> _requirements() async {
    final tasks = await api.tasks();
    return buildSessionFeed(
      tasks.where((t) => t.isRequirement && t.boardStage != 'closed'),
    );
  }

  Future<Map<String, dynamic>> list(Map<String, dynamic> args) async {
    final requirements = _requirement(args);
    final after = args['after'] ?? '';
    if (after is! String) throw const ApiFailure('列表页码无效，请刷新后重试。');
    final query = (args['query'] as String? ?? '').trim().toLowerCase();
    final items = requirements
        ? [
            for (final entry in await _requirements())
              {
                'id': entry.task.id,
                'title': entry.task.title,
                'note': entry.task.note,
                'subtitle': entry.task.assigneeName.isNotEmpty
                    ? entry.task.assigneeName
                    : entry.task.createdByName,
                'status': switch (entry.task.boardStage) {
                  'intake' => '收集箱',
                  'clarifying' => '待补充',
                  'delivering' => '进行中',
                  'reviewing' => '待验收',
                  'delivered' => '已完成',
                  _ => '待开始',
                },
              },
          ]
        : [
            for (final plan in await api.automations())
              {
                'id': plan.id,
                'title': plan.title,
                'note': plan.note,
                'subtitle': plan.nextRunLocal.isNotEmpty
                    ? plan.nextRunLocal
                    : plan.methodLabel,
                'status': plan.needsAttention
                    ? '运行失败'
                    : plan.retrying
                    ? '正在重试'
                    : plan.every == 'once' &&
                          plan.configuration['onceFired'] == true
                    ? '已触发一次'
                    : plan.enabled
                    ? '已启用'
                    : '已暂停',
              },
          ];
    check();
    final filtered = items
        .where(
          (row) =>
              query.isEmpty ||
              [
                'title',
                'note',
                'status',
                'subtitle',
              ].any((key) => (row[key] ?? '').toLowerCase().contains(query)),
        )
        .toList();
    final start = after.isEmpty
        ? 0
        : filtered.indexWhere((row) => row['id'] == after) + 1;
    if (after.isNotEmpty && start == 0) throw const ApiFailure('列表已更新，请刷新后重试。');
    final page = [
      for (final row in filtered.skip(start).take(30))
        {
          for (final entry in row.entries)
            if (entry.key != 'note') entry.key: entry.value,
        },
    ];
    return {
      'items': page,
      'supportsSearch': true,
      if (start + page.length < filtered.length) 'next': page.last['id'],
    };
  }

  Future<Map<String, dynamic>> open(
    Map<String, dynamic> args, {
    required Future<void> Function(String)? openRequirement,
    required Future<void> Function(AutomationSchedule)? openAutomation,
  }) async {
    final requirements = _requirement(args);
    final id = args['id'];
    if (id is! String || id.trim().isEmpty) {
      throw const ApiFailure('请选择要查看的条目。');
    }
    if (_opening) throw const ApiFailure('正在打开详情，请稍候。');
    _opening = true;
    try {
      // Reload authoritative visibility, including archived requirements and
      // removed plans. The picker payload itself never authorizes navigation.
      if (requirements) {
        if (openRequirement == null) throw const ApiFailure('当前页面无法打开需求详情。');
        final rows = await _requirements();
        check();
        if (!rows.any((entry) => entry.task.id == id)) {
          throw const ApiFailure('需求已移出需求池或当前账号无权查看，请刷新列表。');
        }
        await openRequirement(id);
      } else {
        if (openAutomation == null) throw const ApiFailure('当前页面无法打开自动化详情。');
        final plans = await api.automations();
        check();
        final plan = plans.where((row) => row.id == id).firstOrNull;
        if (plan == null) throw const ApiFailure('自动化已删除或当前账号无权查看，请刷新列表。');
        await openAutomation(plan);
      }
      check();
      return {'opened': true};
    } finally {
      _opening = false;
    }
  }
}
