import '../ui/mobile_outline_icon.dart';
import '../ui/compact_filter_tabs.dart';
import '../ui/pinned_list_layout.dart';
import '../ui/mobile_display_preferences.dart';
import 'dart:async';
import '../ui/mobile_sheet.dart';
import 'package:flutter/material.dart';
import '../ui/mobile_confirmation.dart';

import '../core/soduwork_api.dart';
import '../core/automation_readiness.dart';
import '../core/automation_run_destination.dart';
import 'account_conversation_screen.dart';
import '../ui/open_work_conversation.dart';
import '../models/work_models.dart';
import '../state/mobile_scope.dart';
import '../state/mobile_state.dart';
import '../ui/automation_editor.dart';
import '../ui/mobile_creation_menu.dart';
import '../ui/automation_templates.dart';
import '../ui/automation_chat.dart';
import '../ui/automation_notice.dart';
import '../ui/mobile_chrome.dart';
import '../ui/mobile_theme.dart';
import '../ui/work_widgets.dart';
import 'task_detail_screen.dart';

class AutomationsScreen extends StatefulWidget {
  final VoidCallback? onCreate;
  const AutomationsScreen({super.key, this.onCreate});

  @override
  State<AutomationsScreen> createState() => _AutomationsScreenState();
}

class _AutomationsScreenState extends State<AutomationsScreen> {
  List<AutomationSchedule> _items = const [];
  List<Map<String, dynamic>> _templates = const [];
  String _templateError = '';
  int _templateRequest = 0;
  final Set<String> _busyIds = <String>{};
  final Map<String, String> _actionErrors = {};
  final Set<String> _uncertainRuns = <String>{};
  bool _loading = true;
  bool _hasResult = false;
  String _error = '';
  MobileState? _state;
  int? _identity;
  int _request = 0;
  bool _editorOpen = false;
  String _query = '';
  String _filter = 'all';
  final _search = TextEditingController();

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  bool get _current => mounted && _state?.identityRevision == _identity;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = MobileScope.of(context);
    if (_state != state || _identity != state.identityRevision) {
      _state = state;
      _identity = state.identityRevision;
      _items = const [];
      _query = '';
      _filter = 'all';
      _search.clear();
      _templates = const [];
      _hasResult = false;
      _templateError = '';
      _busyIds.clear();
      _actionErrors.clear();
      _uncertainRuns.clear();
      _error = '';
      _loading = true;
      _editorOpen = false;
      _load();
    }
  }

  Future<void> _load({bool silent = false}) async {
    unawaited(_loadTemplates());
    final state = _state!;
    final identity = _identity;
    final request = ++_request;
    bool current() => _current && identity == _identity && request == _request;
    if (!silent) {
      setState(() {
        _loading = true;
        _error = '';
      });
    }
    try {
      final rows = await state.loadAutomations();
      if (!current()) return;
      setState(() {
        _items = rows;
        _hasResult = true;
        _error = '';
      });
    } on ApiFailure catch (error) {
      if (current()) setState(() => _error = error.message);
    } finally {
      if (current() && _loading) setState(() => _loading = false);
    }
  }

  Future<void> _loadTemplates() async {
    final identity = _identity;
    final request = ++_templateRequest;
    try {
      final rows = await _state!.api.automationTemplates();
      if (!_current || identity != _identity || request != _templateRequest) {
        return;
      }
      setState(() {
        _templates = rows.where((row) => row['enabled'] != false).toList();
        _templateError = '';
      });
    } on ApiFailure catch (error) {
      if (!_current || identity != _identity || request != _templateRequest) {
        return;
      }
      setState(() => _templateError = error.message);
    }
  }

  Future<void> _fromTemplate() async {
    if (!_current || _editorOpen) return;
    final identity = _identity;
    setState(() => _editorOpen = true);
    try {
      final values = await showAutomationTemplates(context, _templates);
      if (!mounted || !_current || identity != _identity || values == null) {
        return;
      }
      await showAutomationEditor(context, initialValues: values);
      if (_current && identity == _identity) await _load(silent: true);
    } finally {
      if (_current && identity == _identity) {
        setState(() => _editorOpen = false);
      }
    }
  }

  Future<void> _requireReady(AutomationSchedule item) async {
    final state = _state!;
    final identity = _identity;
    void checkCurrent() {
      if (!_current || !identical(state, _state) || identity != _identity) {
        throw const ApiFailure('账号已变化，请重新打开自动化。');
      }
    }

    final result = await state.api.preflightAutomation({'scheduleId': item.id});
    checkCurrent();
    if (result['state'] != 'ready') {
      throw ApiFailure(result['message']?.toString() ?? '执行条件尚未就绪，请检查执行底座后重试。');
    }
    await ensureAutomationExecutionReady(
      state.api,
      configuration: {
        ...item.configuration,
        'pluginBindingId': item.pluginBindingId,
      },
      checkCurrent: checkCurrent,
      preflight: result,
    );
  }

  Future<void> _toggle(AutomationSchedule item, bool enabled) async {
    if (!_current || _busyIds.contains(item.id)) return;
    final identity = _identity;
    bool current() => _current && identity == _identity;
    setState(() {
      _busyIds.add(item.id);
      _actionErrors.remove(item.id);
    });
    try {
      if (enabled) await _requireReady(item);
      if (!current()) return;
      final updated = await _state!.setAutomationEnabled(item, enabled);
      if (!current()) return;
      if (updated.id != item.id || updated.enabled != enabled) {
        throw const ApiFailure('启停结果尚未确认，请刷新自动化列表核对。', isNetwork: true);
      }
      setState(() {
        final index = _items.indexWhere((row) => row.id == updated.id);
        if (index >= 0) _items = [..._items]..[index] = updated;
      });
      _toast(enabled ? '自动化已启用' : '自动化已暂停');
    } on ApiFailure catch (error) {
      if (current()) {
        setState(() => _actionErrors[item.id] = error.message);
      }
    } finally {
      if (current()) setState(() => _busyIds.remove(item.id));
    }
  }

  Future<void> _run(AutomationSchedule item) async {
    if (!_current || _busyIds.contains(item.id)) return;
    final identity = _identity;
    final state = _state;
    bool current() =>
        _current && identical(state, _state) && identity == _identity;
    if (_uncertainRuns.contains(item.id)) {
      final confirmed = await showMobileConfirmation(
        context: context,
        useRootNavigator: false,
        title: mobileText(context, '确认再次运行？'),
        message: mobileText(context, '上次运行结果尚未确认。请先核对运行记录；再次运行可能产生另一条运行记录。'),
        cancelLabel: mobileText(context, '返回核对'),
        confirmLabel: mobileText(context, '确认再次运行'),
        filledConfirm: false,
      );
      if (!current() || confirmed != true) return;
    }
    setState(() {
      _busyIds.add(item.id);
      _actionErrors.remove(item.id);
    });
    var submitting = false;
    try {
      await _requireReady(item);
      if (!current()) return;
      submitting = true;
      final receipt = await state!.runAutomation(item);
      if (!current()) return;
      if (receipt['ok'] != true ||
          (receipt['scheduleRunId']?.toString().trim() ?? '').isEmpty) {
        throw const ApiFailure('运行结果尚未确认，请查看运行记录核对。', isNetwork: true);
      }
      _uncertainRuns.remove(item.id);
      _toast(
        receipt['waitingForDevice'] == true
            ? '已安排运行，等待在线电脑接收；可在运行记录中跟进'
            : '已发起运行，可在运行记录中跟进',
      );
    } on ApiFailure catch (error) {
      if (!current()) return;
      setState(() => _actionErrors[item.id] = error.message);
      if (submitting && (error.isNetwork || error.status >= 500)) {
        _uncertainRuns.add(item.id);
        _toast('运行结果尚未确认，请先核对运行记录，避免重复运行。');
      }
    } catch (_) {
      if (!current()) return;
      if (submitting) _uncertainRuns.add(item.id);
      _toast(submitting ? '运行结果尚未确认，请先核对运行记录。' : '暂时无法检查执行条件，请重试。');
    } finally {
      if (current()) {
        setState(() => _busyIds.remove(item.id));
        if (submitting) {
          unawaited(_load(silent: true));
          _openRuns(item);
        }
      }
    }
  }

  Future<void> _createInConversation() => _openEditor(inConversation: true);

  Future<void> _edit([AutomationSchedule? item]) => _openEditor(schedule: item);

  Future<void> _openEditor({
    AutomationSchedule? schedule,
    bool inConversation = false,
  }) async {
    if (!_current || _editorOpen) return;
    final identity = _identity;
    setState(() => _editorOpen = true);
    try {
      if (inConversation) {
        await showAutomationChat(context);
      } else {
        await showAutomationEditor(
          context,
          schedule: schedule,
          allowEnableOnCreate: schedule == null,
        );
      }
      if (_current && identity == _identity) await _load(silent: true);
    } finally {
      if (_current && identity == _identity) {
        setState(() => _editorOpen = false);
      }
    }
  }

  Future<void> _delete(AutomationSchedule item) async {
    if (!_current || _busyIds.contains(item.id)) return;
    final identity = _identity;
    final confirmed = await showMobileConfirmation(
      context: context,
      useRootNavigator: false,
      title: mobileText(context, '删除自动化？'),
      message: mobileText(
        context,
        "删除“{0}”后不再按此计划触发。已经开始的工作不会因此停止。",
        values: [item.title],
      ),
      confirmLabel: mobileText(context, '删除'),
      destructive: true,
      filledConfirm: false,
    );
    if (confirmed != true || !_current || identity != _identity) return;
    setState(() {
      _busyIds.add(item.id);
      _actionErrors.remove(item.id);
    });
    try {
      await _state!.api.deleteAutomation(item.id);
      if (!_current || identity != _identity) return;
      setState(
        () => _items = _items.where((row) => row.id != item.id).toList(),
      );
      _toast('自动化已删除');
    } on ApiFailure catch (error) {
      if (_current && identity == _identity) {
        _toast(error.isNetwork ? '删除结果尚未确认，请刷新列表核对。' : error.message);
      }
    } finally {
      if (_current && identity == _identity) {
        setState(() => _busyIds.remove(item.id));
      }
    }
  }

  void _openRuns(AutomationSchedule item) {
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      backgroundColor: Colors.transparent,
      builder: (_) => _RunHistorySheet(schedule: item),
    );
  }

  void _toast(String message) {
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(mobileText(context, message))));
  }

  @override
  Widget build(BuildContext context) {
    MobileScope.of(context);
    final sheet = MobileSheetScope.maybeOf(context);
    final refresh = IconButton(
      tooltip: mobileText(context, '刷新'),
      onPressed: _loading ? null : _load,
      icon: const MobileOutlineIcon(Icons.refresh_rounded),
    );
    final emptyList =
        _items.isEmpty && _query.trim().isEmpty && _filter == 'all';
    final enabled = _items.where((item) => item.enabled).length;
    final retrying = _items.where((item) => item.retrying).length;
    final attention = _items.where((item) => item.needsAttention).length;
    final rows = _items.where((item) {
      final matches = '${item.title} ${item.note}'.toLowerCase().contains(
        _query.toLowerCase(),
      );
      return matches &&
          switch (_filter) {
            'enabled' => item.enabled,
            'paused' => !item.enabled,
            'attention' => item.needsAttention || item.retrying,
            _ => true,
          };
    }).toList();
    return Scaffold(
      appBar: sheet != null
          ? null
          : AppBar(
              title: Text(mobileText(context, '我的自动化')),
              actions: [refresh],
            ),
      body: PinnedListLayout(
        onRefresh: _load,
        controller: sheet?.scrollController,
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
        gap: 8,
        header: [
          Row(
            children: [
              Expanded(
                child: TextField(
                  controller: _search,
                  onChanged: (value) => setState(() => _query = value),
                  decoration: InputDecoration(
                    isDense: true,
                    contentPadding: const EdgeInsets.symmetric(vertical: 10),
                    prefixIcon: const Icon(Icons.search_rounded),
                    hintText: mobileText(context, '搜索计划名称或内容'),
                    suffixIcon: _query.isEmpty
                        ? null
                        : IconButton(
                            tooltip: mobileText(context, '清空搜索'),
                            icon: const Icon(Icons.close_rounded),
                            onPressed: () => setState(() {
                              _search.clear();
                              _query = '';
                            }),
                          ),
                  ),
                ),
              ),
              if (sheet != null) refresh,
              MobileCreationMenu(
                label: '新建自动化',
                manualLabel: '手动配置',
                enabled: !_editorOpen,
                onManual: () => _edit(),
                onConversation: widget.onCreate ?? _createInConversation,
              ),
              if (_templates.isNotEmpty)
                IconButton(
                  tooltip: mobileText(context, '使用组织模板'),
                  onPressed: _editorOpen ? null : _fromTemplate,
                  icon: const MobileOutlineIcon(
                    Icons.auto_awesome_motion_outlined,
                  ),
                ),
            ],
          ),
          const SizedBox(height: 4),
          CompactFilterTabs<String>(
            options: [
              for (final option in const [
                ('all', '全部'),
                ('enabled', '已启用'),
                ('paused', '已暂停'),
                ('attention', '需处理'),
              ])
                (option.$1, mobileText(context, option.$2)),
            ],
            selected: _filter,
            onSelected: (value) => setState(() => _filter = value),
          ),
          _AutomationSummary(
            enabled: enabled,
            retrying: retrying,
            attention: attention,
          ),
        ],
        children: [
          if (_loading && !_hasResult)
            Padding(
              padding: const EdgeInsets.only(bottom: 10),
              child: ClipRRect(
                borderRadius: BorderRadius.circular(2),
                child: LinearProgressIndicator(
                  minHeight: 2,
                  color: context.soduWorkTheme.inkSecondary,
                  backgroundColor: context.soduWorkTheme.line,
                ),
              ),
            ),
          if (_error.isNotEmpty && _items.isEmpty)
            Text(
              mobileText(context, '自动化暂时无法加载'),
              style: Theme.of(context).textTheme.titleMedium,
            ),
          if (_error.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: InlineError(
                message: mobileText(context, _error),
                onRetry: _load,
              ),
            ),
          if (_templateError.isNotEmpty)
            TextButton.icon(
              onPressed: _loadTemplates,
              icon: const MobileOutlineIcon(Icons.refresh_rounded),
              label: Text(mobileText(context, '模板加载失败，点击重试')),
            ),
          if (_hasResult && _error.isEmpty && rows.isEmpty)
            _AutomationSurface(
              padding: EdgeInsets.zero,
              child: SoduWorkEmptyState(
                icon: Icons.auto_mode_outlined,
                title: mobileText(context, emptyList ? '还没有个人自动化' : '没有匹配的计划'),
                message: mobileText(
                  context,
                  emptyList ? '可在这里新建计划，或刷新查看已有计划。' : '调整筛选条件或清空搜索后再试。',
                ),
              ),
            ),
          for (final item in rows)
            Padding(
              key: ValueKey('plan:${item.id}'),
              padding: const EdgeInsets.only(bottom: 10),
              child: _AutomationCard(
                item: item,
                busy: _busyIds.contains(item.id),
                actionError: _actionErrors[item.id] ?? '',
                onToggle: (value) => _toggle(item, value),
                onRun: () => _run(item),
                onRuns: () => _openRuns(item),
                onEdit: () => _edit(item),
                onDelete: () => _delete(item),
              ),
            ),
        ],
      ),
    );
  }
}

class _AutomationSurface extends StatelessWidget {
  final Widget child;
  final EdgeInsetsGeometry padding;

  const _AutomationSurface({required this.child, required this.padding});

  @override
  Widget build(BuildContext context) => Container(
    padding: padding,
    decoration: BoxDecoration(
      color: context.soduWorkTheme.surface,
      border: Border.all(
        color: context.soduWorkTheme.line.withValues(alpha: .8),
      ),
      borderRadius: BorderRadius.circular(16),
    ),
    child: child,
  );
}

class _AutomationSummary extends StatelessWidget {
  final int enabled;
  final int retrying;
  final int attention;

  const _AutomationSummary({
    required this.enabled,
    required this.retrying,
    required this.attention,
  });

  @override
  Widget build(BuildContext context) {
    final brand = context.soduWorkTheme;
    return Wrap(
      spacing: 8,
      runSpacing: 6,
      children: [
        for (final metric in [
          (enabled, '已启用', context.soduWorkTheme.success),
          (retrying, '重试中', context.soduWorkTheme.warning),
          (attention, '需处理', context.soduWorkTheme.danger),
        ])
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
            decoration: BoxDecoration(
              color: brand.surface,
              border: Border.all(color: brand.line.withValues(alpha: .65)),
              borderRadius: BorderRadius.circular(8),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(Icons.circle, size: 5, color: metric.$3),
                const SizedBox(width: 6),
                Text(
                  '${mobileText(context, metric.$2)} ${metric.$1}',
                  style: Theme.of(context).textTheme.bodySmall?.copyWith(
                    color: brand.inkSecondary,
                    fontSize: 12,
                    height: 1.3,
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}

class _AutomationCard extends StatelessWidget {
  final AutomationSchedule item;
  final bool busy;
  final String actionError;
  final ValueChanged<bool> onToggle;
  final VoidCallback onRun;
  final VoidCallback onRuns;
  final VoidCallback onEdit;
  final VoidCallback onDelete;

  const _AutomationCard({
    required this.item,
    required this.busy,
    required this.onToggle,
    required this.actionError,
    required this.onRun,
    required this.onRuns,
    required this.onEdit,
    required this.onDelete,
  });

  @override
  Widget build(BuildContext context) {
    final brand = context.soduWorkTheme;
    final colors = Theme.of(context).colorScheme;
    final fired =
        item.every == 'once' && item.configuration['onceFired'] == true;
    final otherDevice = item.belongsToOtherDevice;
    final state = item.needsAttention
        ? ('运行失败', brand.danger, brand.dangerSoft)
        : item.retrying
        ? ('正在重试', brand.warning, brand.warningSoft)
        : fired
        ? ('已触发一次', brand.inkMuted, brand.surfaceMuted)
        : item.enabled
        ? ('已启用', brand.success, brand.successSoft)
        : ('已暂停', brand.inkMuted, brand.surfaceMuted);
    return _AutomationSurface(
      padding: const EdgeInsets.fromLTRB(14, 14, 14, 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Container(
                width: 32,
                height: 32,
                decoration: BoxDecoration(
                  color: brand.surfaceMuted,
                  borderRadius: BorderRadius.circular(9),
                ),
                child: MobileOutlineIcon(
                  Icons.auto_mode_rounded,
                  size: 18,
                  color: brand.inkSecondary,
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      item.title,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: Theme.of(context).textTheme.titleMedium?.copyWith(
                        color: brand.ink,
                        fontSize: 15,
                        height: 1.35,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 5),
                    StatePill(
                      label: mobileText(context, state.$1),
                      color: state.$2,
                      background: state.$3,
                    ),
                  ],
                ),
              ),
              PopupMenuButton<String>(
                tooltip: mobileText(context, '管理自动化'),
                icon: MobileOutlineIcon(
                  Icons.more_horiz_rounded,
                  size: 21,
                  color: brand.inkMuted,
                ),
                position: PopupMenuPosition.under,
                enabled: !busy,
                onSelected: (value) => value == 'edit' ? onEdit() : onDelete(),
                itemBuilder: (_) => [
                  PopupMenuItem(
                    value: 'edit',
                    enabled: !otherDevice,
                    child: Row(
                      children: [
                        MobileOutlineIcon(
                          Icons.edit_outlined,
                          size: 18,
                          color: brand.inkSecondary,
                        ),
                        const SizedBox(width: 10),
                        Flexible(child: Text(mobileText(context, '编辑计划'))),
                      ],
                    ),
                  ),
                  PopupMenuItem(
                    value: 'delete',
                    child: Row(
                      children: [
                        MobileOutlineIcon(
                          Icons.delete_outline_rounded,
                          size: 18,
                          color: brand.danger,
                        ),
                        const SizedBox(width: 10),
                        Flexible(
                          child: Text(
                            mobileText(context, '删除计划'),
                            style: TextStyle(color: brand.danger),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ],
          ),
          MergeSemantics(
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    mobileText(
                      context,
                      otherDevice
                          ? '请在创建此计划的设备上编辑、启用或运行'
                          : fired
                          ? '再次定时运行，请修改时间'
                          : '按计划自动运行',
                    ),
                    style: Theme.of(context).textTheme.bodySmall?.copyWith(
                      color: brand.inkMuted,
                      height: 1.4,
                    ),
                  ),
                ),
                Switch.adaptive(
                  value: item.enabled,
                  onChanged: busy || fired || (otherDevice && !item.enabled)
                      ? null
                      : onToggle,
                ),
              ],
            ),
          ),
          if (item.note.isNotEmpty) ...[
            const SizedBox(height: 4),
            Text(
              item.note,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                fontSize: 13,
                height: 1.5,
                color: brand.inkSecondary,
              ),
            ),
          ],
          const SizedBox(height: 10),
          Container(
            padding: const EdgeInsets.all(10),
            decoration: BoxDecoration(
              color: brand.surfaceMuted.withValues(alpha: .55),
              border: Border.all(color: brand.line.withValues(alpha: .5)),
              borderRadius: BorderRadius.circular(10),
            ),
            child: Column(
              children: [
                _MetaLine(
                  icon: Icons.schedule_rounded,
                  label: '下次运行',
                  value: fired
                      ? mobileText(
                          context,
                          item.retrying ? '等待重试' : '本次定时已触发，进展请查看运行记录',
                        )
                      : !item.enabled
                      ? mobileText(context, '已暂停，启用后安排')
                      : item.nextRunLocal.isEmpty
                      ? mobileText(context, '等待服务端安排')
                      : _friendlyTime(item.nextRunLocal),
                ),
                const SizedBox(height: 5),
                _MetaLine(
                  icon: Icons.extension_outlined,
                  label: '执行方式',
                  value: mobileText(context, item.methodLabel),
                ),
                const SizedBox(height: 5),
                _MetaLine(
                  icon: Icons.public_rounded,
                  label: '时区',
                  value: item.timeZone,
                ),
                if (item.requiredCapabilities.isNotEmpty) ...[
                  const SizedBox(height: 5),
                  _MetaLine(
                    icon: Icons.bolt_rounded,
                    label: '能力',
                    value: item.requiredCapabilities.join(' · '),
                  ),
                ],
              ],
            ),
          ),
          if (item.retrying) ...[
            const SizedBox(height: 12),
            AutomationNotice(
              key: ValueKey('plan:${item.id}:retry'),
              icon: Icons.refresh_rounded,
              color: brand.warning,
              background: brand.warningSoft,
              message:
                  '第 ${item.retryCount}/${item.retryLimit} 次恢复${item.nextRetryAt.isEmpty ? '' : ' · ${_friendlyTime(item.nextRetryAt)}'}',
            ),
          ] else if (item.lastError.isNotEmpty) ...[
            const SizedBox(height: 12),
            AutomationNotice(
              key: ValueKey('plan:${item.id}:last-error'),
              icon: Icons.error_outline_rounded,
              color: brand.danger,
              background: brand.dangerSoft,
              message: item.lastError,
            ),
          ],
          const SizedBox(height: 10),
          Divider(height: 1, color: brand.line.withValues(alpha: .65)),
          const SizedBox(height: 6),
          OverflowBar(
            alignment: MainAxisAlignment.spaceBetween,
            overflowAlignment: OverflowBarAlignment.end,
            spacing: 8,
            overflowSpacing: 8,
            children: [
              TextButton.icon(
                style: TextButton.styleFrom(
                  foregroundColor: brand.inkSecondary,
                  minimumSize: const Size(0, 44),
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                  textStyle: Theme.of(context).textTheme.labelLarge?.copyWith(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                onPressed: onRuns,
                icon: const MobileOutlineIcon(Icons.history_rounded, size: 19),
                label: Text(mobileText(context, '运行记录')),
              ),
              FilledButton.tonalIcon(
                style: FilledButton.styleFrom(
                  foregroundColor: colors.onPrimaryContainer,
                  backgroundColor: colors.primaryContainer,
                  minimumSize: const Size(0, 44),
                  padding: const EdgeInsets.symmetric(horizontal: 14),
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(10),
                  ),
                  textStyle: Theme.of(context).textTheme.labelLarge?.copyWith(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                onPressed: busy || otherDevice ? null : onRun,
                icon: busy
                    ? const SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const MobileOutlineIcon(
                        Icons.play_arrow_rounded,
                        size: 20,
                      ),
                label: Text(
                  busy
                      ? mobileText(context, '正在发起')
                      : mobileText(context, '立即运行'),
                ),
              ),
            ],
          ),
          if (actionError.isNotEmpty) ...[
            const SizedBox(height: 12),
            AutomationNotice(
              key: ValueKey('plan:${item.id}:action-error'),
              icon: Icons.info_outline_rounded,
              color: brand.warning,
              background: brand.warningSoft,
              message: actionError,
            ),
          ],
        ],
      ),
    );
  }
}

class _MetaLine extends StatelessWidget {
  final IconData icon;
  final String label;
  final String value;

  const _MetaLine({
    required this.icon,
    required this.label,
    required this.value,
  });

  @override
  Widget build(BuildContext context) {
    final brand = context.soduWorkTheme;
    final title = Text(
      mobileText(context, label),
      style: Theme.of(context).textTheme.bodySmall?.copyWith(
        color: brand.inkMuted,
        fontSize: 12,
        height: 1.5,
      ),
    );
    final detail = Text(
      value,
      style: Theme.of(context).textTheme.bodyMedium?.copyWith(
        color: brand.ink,
        fontSize: 13,
        height: 1.5,
      ),
    );
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.only(top: 2),
          child: MobileOutlineIcon(icon, size: 15, color: brand.inkMuted),
        ),
        const SizedBox(width: 8),
        Expanded(
          child: LayoutBuilder(
            builder: (context, constraints) =>
                constraints.maxWidth < 230 ||
                    MediaQuery.textScalerOf(context).scale(13) > 17
                ? Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [title, detail],
                  )
                : Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      SizedBox(width: 66, child: title),
                      Expanded(child: detail),
                    ],
                  ),
          ),
        ),
      ],
    );
  }
}

class _RunHistorySheet extends StatefulWidget {
  final AutomationSchedule schedule;

  const _RunHistorySheet({required this.schedule});

  @override
  State<_RunHistorySheet> createState() => _RunHistorySheetState();
}

class _RunHistorySheetState extends State<_RunHistorySheet>
    with WidgetsBindingObserver {
  List<AutomationRun> _items = const [];
  bool _loading = true;
  String _error = '';
  MobileState? _state;
  int? _identity;
  int _request = 0;
  bool _accountChanged = false;
  Timer? _refreshTimer;
  String? _opening;
  String? _resultErrorId;
  String _resultError = '';

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void dispose() {
    _refreshTimer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _refreshTimer?.cancel();
    if (state == AppLifecycleState.resumed && !_accountChanged && !_loading) {
      _load();
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = MobileScope.of(context);
    if (_state == null) {
      _state = state;
      _identity = state.identityRevision;
      _load();
    } else if (_state != state || _identity != state.identityRevision) {
      _request++;
      _items = const [];
      _opening = null;
      _resultErrorId = null;
      _resultError = '';
      _loading = false;
      _accountChanged = true;
      _refreshTimer?.cancel();
      _error = '账号已变化，请关闭后重新打开运行记录。';
    }
  }

  Duration? _nextHistoryRefresh() {
    if (_items.any((run) => run.active)) return const Duration(seconds: 5);
    final plan = widget.schedule;
    if (!plan.enabled || _error.isNotEmpty) return null;
    final next = DateTime.tryParse(
      plan.retrying && plan.nextRetryAt.isNotEmpty
          ? plan.nextRetryAt
          : plan.configuration['nextRunAt']?.toString() ?? '',
    );
    if (next == null) return null;
    // A manual run does not satisfy the scheduled occurrence we are waiting for.
    for (final run in _items) {
      final start = DateTime.tryParse(run.startedAt);
      if (run.trigger != 'manual' && start != null && !start.isBefore(next)) {
        return null;
      }
    }
    final remaining = next.difference(DateTime.now());
    return remaining > const Duration(seconds: 20)
        ? remaining
        : const Duration(seconds: 20);
  }

  Future<void> _load() async {
    if (_accountChanged || !mounted) return;
    _refreshTimer?.cancel();
    final state = _state!;
    final identity = _identity;
    final request = ++_request;
    bool current() =>
        mounted &&
        !_accountChanged &&
        state.identityRevision == identity &&
        request == _request;
    setState(() {
      _loading = true;
      _error = '';
    });
    try {
      final rows = await state.loadAutomationRuns(widget.schedule.id);
      if (!current()) return;
      setState(() => _items = rows);
    } on ApiFailure catch (error) {
      if (current()) setState(() => _error = error.message);
    } finally {
      if (current()) {
        setState(() => _loading = false);
        final delay = _nextHistoryRefresh();
        if (delay != null &&
            (WidgetsBinding.instance.lifecycleState == null ||
                WidgetsBinding.instance.lifecycleState ==
                    AppLifecycleState.resumed)) {
          _refreshTimer = Timer(delay, () {
            if (current()) _load();
          });
        }
      }
    }
  }

  Future<void> _openResult(AutomationRun run) async {
    if (_opening != null || _accountChanged || !mounted) return;
    final state = _state!;
    final identity = _identity;
    bool current() =>
        mounted &&
        !_accountChanged &&
        identical(_state, state) &&
        state.identityRevision == identity;
    setState(() {
      _opening = run.id;
      _resultErrorId = null;
      _resultError = '';
    });
    try {
      final result = await AutomationRunDestination.resolve(
        run: run,
        api: state.api,
        ownerClientId:
            (widget.schedule.configuration['ownerClientId'] ??
                    state.enrollment?.deviceId ??
                    '')
                .toString(),
        isCurrent: current,
      );
      if (!mounted || !current()) return;
      if (result.cloud) {
        await openWorkConversation(
          context,
          taskId: result.taskId,
          title: run.resultTitle.isEmpty
              ? widget.schedule.title
              : run.resultTitle,
          ref: result.ref,
        );
        return;
      }
      final Widget screen = result.account != null
          ? AccountConversationScreen(conversation: result.account!)
          : TaskDetailScreen(taskId: result.taskId);
      await Navigator.of(
        context,
      ).push(MaterialPageRoute<void>(builder: (_) => screen));
    } catch (error) {
      if (current()) {
        setState(() {
          _resultErrorId = run.id;
          _resultError = error is ApiFailure
              ? error.message
              : '暂时无法读取运行结果，请重试。';
        });
      }
    } finally {
      if (current()) setState(() => _opening = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final brand = context.soduWorkTheme;
    return FractionallySizedBox(
      heightFactor: 0.88,
      child: Material(
        color: brand.canvas,
        borderRadius: const BorderRadius.vertical(top: Radius.circular(24)),
        clipBehavior: Clip.antiAlias,
        child: Column(
          children: [
            const SizedBox(height: 10),
            Container(
              width: 38,
              height: 4,
              decoration: BoxDecoration(
                color: brand.lineStrong,
                borderRadius: BorderRadius.circular(2),
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 10, 8, 10),
              child: Row(
                children: [
                  Container(
                    width: 32,
                    height: 32,
                    decoration: BoxDecoration(
                      color: brand.surfaceMuted,
                      borderRadius: BorderRadius.circular(9),
                    ),
                    child: MobileOutlineIcon(
                      Icons.history_rounded,
                      size: 18,
                      color: brand.inkSecondary,
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      mobileText(context, '运行记录'),
                      style: Theme.of(context).textTheme.titleMedium?.copyWith(
                        color: brand.ink,
                        fontSize: 16,
                        height: 1.4,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                  IconButton(
                    tooltip: mobileText(context, '刷新'),
                    color: brand.inkSecondary,
                    iconSize: 20,
                    onPressed: _loading || _accountChanged ? null : _load,
                    icon: const MobileOutlineIcon(Icons.refresh_rounded),
                  ),
                  IconButton(
                    tooltip: mobileText(context, '关闭'),
                    color: brand.inkSecondary,
                    iconSize: 20,
                    onPressed: () => Navigator.of(context).pop(),
                    icon: const MobileOutlineIcon(Icons.close_rounded),
                  ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
              child: Align(
                alignment: Alignment.centerLeft,
                child: Tooltip(
                  message: widget.schedule.title,
                  excludeFromSemantics: true,
                  child: Text(
                    widget.schedule.title,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: Theme.of(context).textTheme.bodyMedium?.copyWith(
                      color: brand.inkSecondary,
                      fontSize: 13,
                      height: 1.45,
                      fontWeight: FontWeight.w500,
                    ),
                  ),
                ),
              ),
            ),
            Divider(height: 1, color: brand.line.withValues(alpha: .65)),
            Expanded(
              child: _loading && _items.isEmpty
                  ? LoadingPane(label: mobileText(context, '正在读取真实运行回执…'))
                  : _error.isNotEmpty && _items.isEmpty
                  ? ListView(
                      children: [
                        EmptyPane(
                          icon: Icons.history_toggle_off_rounded,
                          title: '运行记录加载失败',
                          message: mobileText(context, _error),
                          actionLabel: _accountChanged ? null : '重试',
                          onAction: _accountChanged ? null : _load,
                        ),
                      ],
                    )
                  : _items.isEmpty
                  ? ListView(
                      children: const [
                        EmptyPane(
                          icon: Icons.history_rounded,
                          title: '还没有运行记录',
                          message: '首次按计划触发或手动运行后，这里会保留可追溯回执。',
                        ),
                      ],
                    )
                  : RefreshIndicator(
                      onRefresh: _load,
                      child: ListView.separated(
                        physics: const AlwaysScrollableScrollPhysics(),
                        padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
                        itemCount: _items.length + (_error.isEmpty ? 0 : 1),
                        findItemIndexCallback: (key) {
                          if (key == const ValueKey('history-refresh-error')) {
                            return _error.isEmpty ? null : 0;
                          }
                          final index = _items.indexWhere(
                            (item) => key == ValueKey('run:${item.id}'),
                          );
                          return index < 0
                              ? null
                              : index + (_error.isEmpty ? 0 : 1);
                        },
                        separatorBuilder: (_, _) => const SizedBox(height: 10),
                        itemBuilder: (context, index) {
                          if (_error.isNotEmpty && index == 0) {
                            return AutomationNotice(
                              key: const ValueKey('history-refresh-error'),
                              icon: Icons.error_outline_rounded,
                              color: brand.danger,
                              background: brand.dangerSoft,
                              message: mobileText(
                                context,
                                '刷新失败，以下为上次读取的记录：{0}',
                                values: [_error],
                              ),
                            );
                          }
                          final item = _items[index - (_error.isEmpty ? 0 : 1)];
                          return _RunCard(
                            key: ValueKey('run:${item.id}'),
                            item: item,
                            onTask: item.hasResult && _opening == null
                                ? () => _openResult(item)
                                : null,
                            opening: _opening == item.id,
                            resultError: _resultErrorId == item.id
                                ? _resultError
                                : '',
                          );
                        },
                      ),
                    ),
            ),
          ],
        ),
      ),
    );
  }
}

class _RunCard extends StatelessWidget {
  final AutomationRun item;
  final VoidCallback? onTask;
  final bool opening;
  final String resultError;

  const _RunCard({
    super.key,
    required this.item,
    this.onTask,
    this.opening = false,
    this.resultError = '',
  });

  @override
  Widget build(BuildContext context) {
    final brand = context.soduWorkTheme;
    final color = item.succeeded
        ? brand.success
        : item.active
        ? brand.warning
        : brand.danger;
    final background = item.succeeded
        ? brand.successSoft
        : item.active
        ? brand.warningSoft
        : brand.dangerSoft;
    return _AutomationSurface(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Wrap(
            spacing: 8,
            runSpacing: 6,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              StatePill(
                label: mobileText(context, item.stateLabel),
                color: color,
                background: background,
              ),
              Text(
                mobileText(context, item.triggerLabel),
                style: Theme.of(context).textTheme.bodySmall?.copyWith(
                  color: brand.inkSecondary,
                  fontSize: 12,
                  height: 1.4,
                ),
              ),
              Text(
                _friendlyTime(item.startedAt),
                style: Theme.of(context).textTheme.bodySmall?.copyWith(
                  color: brand.inkMuted,
                  fontSize: 12,
                  height: 1.4,
                ),
              ),
            ],
          ),
          if (item.resultTitle.isNotEmpty) ...[
            const SizedBox(height: 10),
            Text(
              item.resultTitle,
              style: Theme.of(context).textTheme.titleMedium?.copyWith(
                color: brand.ink,
                fontSize: 15,
                height: 1.4,
                fontWeight: FontWeight.w600,
              ),
            ),
          ],
          if (item.pluginLabel.isNotEmpty) ...[
            const SizedBox(height: 9),
            _MetaLine(
              icon: Icons.extension_outlined,
              label: '插件',
              value: item.pluginLabel,
            ),
          ],
          if (item.routeLabel.isNotEmpty) ...[
            const SizedBox(height: 8),
            _MetaLine(
              icon: Icons.route_outlined,
              label: '执行路径',
              value: item.routeLabel,
            ),
          ],
          if (item.durationSeconds != null) ...[
            const SizedBox(height: 8),
            _MetaLine(
              icon: Icons.timer_outlined,
              label: '耗时',
              value: _durationLabel(context, item.durationSeconds!),
            ),
          ],
          if (item.error.isNotEmpty) ...[
            const SizedBox(height: 11),
            AutomationNotice(
              key: ValueKey('run:${item.id}:execution-error'),
              icon: Icons.error_outline_rounded,
              color: brand.danger,
              background: brand.dangerSoft,
              message: item.error,
            ),
          ],
          if (resultError.isNotEmpty) ...[
            const SizedBox(height: 10),
            AutomationNotice(
              key: ValueKey('run:${item.id}:result-error'),
              icon: Icons.error_outline_rounded,
              color: brand.danger,
              background: brand.dangerSoft,
              message: resultError,
            ),
          ],
          if (!item.hasResult && item.conversationMode) ...[
            const SizedBox(height: 10),
            Text(
              '尚未收到会话回执，可刷新记录后查看。',
              style: Theme.of(context).textTheme.bodySmall,
            ),
          ],
          if (item.hasResult) ...[
            const SizedBox(height: 9),
            Align(
              alignment: Alignment.centerRight,
              child: TextButton.icon(
                style: TextButton.styleFrom(
                  foregroundColor: brand.inkSecondary,
                  minimumSize: const Size(0, 44),
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                  textStyle: Theme.of(context).textTheme.labelLarge?.copyWith(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                onPressed: onTask,
                icon: opening
                    ? const SizedBox(
                        width: 18,
                        height: 18,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const MobileOutlineIcon(
                        Icons.open_in_new_rounded,
                        size: 18,
                      ),
                label: Text(
                  mobileText(
                    context,
                    opening
                        ? '正在读取结果…'
                        : resultError.isNotEmpty
                        ? '重试查看结果'
                        : item.conversationId.isNotEmpty
                        ? '查看会话结果'
                        : '查看关联任务',
                  ),
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

String _friendlyTime(String value) {
  if (value.isEmpty) return '—';
  final parsed = DateTime.tryParse(value.replaceFirst(' ', 'T'));
  if (parsed == null) return value;
  final time = parsed.isUtc ? parsed.toLocal() : parsed;
  String two(int number) => number.toString().padLeft(2, '0');
  return '${two(time.month)}/${two(time.day)} ${two(time.hour)}:${two(time.minute)}';
}

String _durationLabel(BuildContext context, int seconds) {
  if (seconds < 60) return mobileText(context, '{0} 秒', values: [seconds]);
  final minutes = seconds ~/ 60;
  final remain = seconds % 60;
  return remain == 0
      ? mobileText(context, '{0} 分钟', values: [minutes])
      : mobileText(context, '{0} 分 {1} 秒', values: [minutes, remain]);
}
