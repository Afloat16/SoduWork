import 'dart:async';

import '../ui/mobile_outline_icon.dart';
import '../ui/mobile_page_header.dart';
import '../ui/compact_filter_tabs.dart';
import '../ui/pinned_list_layout.dart';
import '../ui/mobile_display_preferences.dart';
import 'package:flutter/material.dart';

import '../models/work_models.dart';
import '../state/mobile_scope.dart';
import '../state/mobile_state.dart';
import '../state/session_feed.dart';
import '../ui/mobile_chrome.dart';
import '../ui/mobile_theme.dart';
import '../ui/task_forms.dart';
import '../ui/mobile_creation_menu.dart';
import '../ui/mobile_sheet.dart';
import '../ui/requirement_capabilities.dart';
import '../ui/work_widgets.dart';
import 'approval_detail_screen.dart';
import 'notifications_screen.dart';
import 'task_detail_screen.dart';

/// The requirement pool uses the shared Task store without including ordinary
/// conversation receipts or automation runs. Their histories remain separate.
class WorkScreen extends StatefulWidget {
  final VoidCallback? onCreate;
  final VoidCallback? onMenu;
  final bool active;
  const WorkScreen({super.key, this.onCreate, this.onMenu, this.active = true});

  @override
  State<WorkScreen> createState() => _WorkScreenState();
}

class _WorkScreenState extends State<WorkScreen> with WidgetsBindingObserver {
  final _search = TextEditingController();
  String _filter = 'all';
  String _scope = 'all';
  bool _archived = false;
  MobileState? _state;
  int? _identity;
  StreamSubscription<Set<String>?>? _changes;
  bool _foreground = true,
      _currentRoute = true,
      _dirty = true,
      _reading = false;
  bool _invalidatedDuringSync = false;

  bool get _visible => mounted && widget.active && _foreground && _currentRoute;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    final lifecycle = WidgetsBinding.instance.lifecycleState;
    _foreground = lifecycle == null || lifecycle == AppLifecycleState.resumed;
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = MobileScope.of(context);
    _currentRoute = ModalRoute.isCurrentOf(context) ?? true;
    if (_state != state || _identity != state.identityRevision) {
      _changes?.cancel();
      _state = state;
      _identity = state.identityRevision;
      _dirty = true;
      _invalidatedDuringSync = false;
      _changes = state.requirementChanges.listen((_) {
        _invalidatedDuringSync = state.syncing;
        _dirty = true;
        _scheduleRefresh();
      });
    }
    _scheduleRefresh();
  }

  @override
  void didUpdateWidget(WorkScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.active != oldWidget.active) _scheduleRefresh();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState lifecycle) {
    _foreground = lifecycle == AppLifecycleState.resumed;
    if (_foreground) {
      _invalidatedDuringSync = _state?.syncing ?? false;
      _dirty = true;
      _scheduleRefresh();
    }
  }

  void _scheduleRefresh() {
    final state = _state;
    if (!_visible ||
        !_dirty ||
        _reading ||
        state == null ||
        _identity != state.identityRevision) {
      return;
    }
    _reading = true;
    final identity = _identity;
    bool current() =>
        _visible && _state == state && state.identityRevision == identity;
    // The pool stays mounted in the shell's IndexedStack. Coalesce hidden
    // changes and never notify the UI synchronously during a route rebuild.
    scheduleMicrotask(() async {
      try {
        if (!current()) return;
        if (_invalidatedDuringSync && state.syncing) await state.refreshAll();
        if (!current()) return;
        _invalidatedDuringSync = false;
        _dirty = false;
        await state.refreshAll();
      } finally {
        _reading = false;
        if (mounted) _scheduleRefresh();
      }
    });
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _changes?.cancel();
    _search.dispose();
    super.dispose();
  }

  bool _matchesSearch(WorkTask task, String query) =>
      query.isEmpty ||
      task.title.toLowerCase().contains(query) ||
      task.note.toLowerCase().contains(query) ||
      task.tags.any((tag) => tag.toLowerCase().contains(query));

  List<SessionFeedEntry> _rows(List<SessionFeedEntry> source, String query) {
    return source
        .where((entry) {
          if (_filter != 'all' &&
              (entry.task.boardStage == 'clarifying'
                      ? 'intake'
                      : entry.task.boardStage) !=
                  _filter) {
            return false;
          }
          return _matchesSearch(entry.task, query);
        })
        .toList(growable: false);
  }

  Future<void> _createTask() async {
    final task = await showMobileSheet<WorkTask>(
      context,
      title: '新建需求',
      builder: (_, _) => const CreateTaskSheet(),
    );
    if (task == null || !mounted) return;
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => TaskDetailScreen(taskId: task.id),
      ),
    );
  }

  static const _scopes = [
    ('all', '全部'),
    ('related', '与我相关'),
    ('created', '我提出'),
    ('assigned', '我承办'),
    ('actionable', '需要我处理'),
  ];

  Future<void> _chooseScope() async {
    FocusManager.instance.primaryFocus?.unfocus();
    await showModalBottomSheet<void>(
      context: context,
      useSafeArea: true,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (sheet) => StatefulBuilder(
        builder: (sheet, updateSheet) => SafeArea(
          top: false,
          child: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 4,
                  ),
                  child: Align(
                    alignment: Alignment.centerLeft,
                    child: Text(
                      mobileText(context, '筛选需求'),
                      style: Theme.of(context).textTheme.titleMedium,
                    ),
                  ),
                ),
                for (final scope in _scopes)
                  if (!_archived ||
                      !{'created', 'actionable'}.contains(scope.$1))
                    ListTile(
                      title: Text(mobileText(context, scope.$2)),
                      selected: _scope == scope.$1,
                      trailing: _scope == scope.$1
                          ? const Icon(Icons.check_rounded)
                          : null,
                      onTap: () {
                        setState(() => _scope = scope.$1);
                        Navigator.pop(sheet);
                      },
                    ),
                const Divider(),
                SwitchListTile.adaptive(
                  title: Text(mobileText(context, '归档需求')),
                  value: _archived,
                  onChanged: (value) {
                    setState(() {
                      _archived = value;
                      _scope = 'all';
                      _filter = 'all';
                    });
                    Navigator.pop(sheet);
                  },
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  void _openEntry(SessionFeedEntry entry) {
    final identity = MobileScope.read(context).identityRevision;
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) =>
            TaskDetailScreen(taskId: entry.task.id, listIdentity: identity),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    final state = MobileScope.of(context);
    final approvals = state.requirementApprovals;
    final pending = approvals.map((item) => item.task.id).toSet();
    final query = _search.text.trim().toLowerCase();
    final matchingApprovals = query.isEmpty
        ? approvals
        : approvals
              .where(
                (item) => _matchesSearch(
                  state.findTask(item.task.id) ?? item.task,
                  query,
                ),
              )
              .toList(growable: false);
    final feed = buildSessionFeed(
      state.requirementTasks.where(
        (task) =>
            (task.boardStage == 'closed') == _archived &&
            requirementMatchesScope(task, _scope, pending),
      ),
    );
    final rows = _rows(feed, query);
    final firstSync = state.syncing && state.lastSyncedAt == null && feed.isEmpty;
    final filters = [
      ('all', '全部', feed.length),
      for (final stage in const [
        ('intake', '收集箱'),
        ('ready', '待开始'),
        ('delivering', '进行中'),
        ('reviewing', '待验收'),
        ('delivered', '已完成'),
      ])
        (
          stage.$1,
          stage.$2,
          feed
              .where(
                (entry) =>
                    (entry.task.boardStage == 'clarifying'
                        ? 'intake'
                        : entry.task.boardStage) ==
                    stage.$1,
              )
              .length,
        ),
    ];

    return SafeArea(
      bottom: false,
      child: PinnedListLayout(
        gap: 8,
        onRefresh: MobileScope.read(context).refreshAll,
        padding: EdgeInsets.zero,
        header: [
          MobilePageHeader(
            title: mobileText(context, _archived ? '归档需求' : '需求池'),
            onMenu: widget.onMenu,
            actions: [
              IconButton(
                tooltip: mobileText(context, '通知'),
                onPressed: () => Navigator.of(context).push(
                  MaterialPageRoute(
                    builder: (_) => const NotificationsScreen(),
                  ),
                ),
                icon: Badge(
                  isLabelVisible: (state.unreadMessageCount ?? 0) > 0,
                  label: Text('${state.unreadMessageCount}'),
                  child: const MobileOutlineIcon(
                    Icons.notifications_none_rounded,
                    size: 22,
                  ),
                ),
              ),
              MobileCreationMenu(
                label: '新建需求',
                manualLabel: '手动录入',
                onManual: _createTask,
                onConversation: widget.onCreate,
              ),
            ],
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 4, 8, 4),
            child: Row(
              children: [
                Expanded(
                  child: TextField(
                    controller: _search,
                    onChanged: (_) => setState(() {}),
                    decoration: InputDecoration(
                      isDense: true,
                      contentPadding: const EdgeInsets.symmetric(vertical: 10),
                      hintText: mobileText(context, '搜索需求'),
                      prefixIcon: const Icon(Icons.search_rounded, size: 20),
                      suffixIcon: _search.text.isEmpty
                          ? null
                          : IconButton(
                              tooltip: mobileText(context, '清空'),
                              onPressed: () {
                                _search.clear();
                                setState(() {});
                              },
                              icon: const Icon(Icons.close_rounded, size: 18),
                            ),
                    ),
                  ),
                ),
                IconButton(
                  tooltip: mobileText(context, '筛选需求'),
                  onPressed: _chooseScope,
                  icon: Badge(
                    isLabelVisible: _scope != 'all' || _archived,
                    child: const MobileOutlineIcon(Icons.tune_rounded),
                  ),
                ),
              ],
            ),
          ),
          if (_scope != 'all')
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: Align(
                alignment: Alignment.centerLeft,
                child: InputChip(
                  deleteButtonTooltipMessage: mobileText(context, '清除筛选'),
                  label: Text(
                    mobileText(
                      context,
                      _scopes.firstWhere((s) => s.$1 == _scope).$2,
                    ),
                  ),
                  onDeleted: () => setState(() => _scope = 'all'),
                ),
              ),
            ),
          if (!_archived)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8),
              child: CompactFilterTabs<String>(
                options: [
                  for (final filter in filters)
                    (
                      filter.$1,
                      '${mobileText(context, filter.$2)} ${filter.$3}',
                    ),
                ],
                selected: _filter,
                onSelected: (value) => setState(() => _filter = value),
              ),
            ),
        ],
        children: [
          if (firstSync)
            LinearProgressIndicator(
              minHeight: 1.5,
              color: theme.secondary,
              backgroundColor: Colors.transparent,
            ),
          if (state.refreshError.isNotEmpty)
            InlineError(message: state.refreshError, onRetry: state.refreshAll),
          if (!_archived && matchingApprovals.isNotEmpty) ...[
            _ListHeading(
              label: mobileText(context, '待确认'),
              count: matchingApprovals.length,
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: _Group(
                children: [
                  for (final item in matchingApprovals.take(3))
                    ApprovalLaneRow(
                      title: item.task.title,
                      detail: item.hasGateContract
                          ? '${item.actionLabel} · 已附 ${item.evidenceCount} 份证据'
                          : item.actionLabel,
                      onTap: () => Navigator.of(context).push(
                        MaterialPageRoute<void>(
                          builder: (_) =>
                              ApprovalDetailScreen(approvalId: item.id),
                        ),
                      ),
                    ),
                ],
              ),
            ),
            const SizedBox(height: 12),
          ],
          if (rows.isNotEmpty)
            _ListHeading(
              label: mobileText(context, _archived ? '归档需求' : '需求列表'),
              count: rows.length,
            ),
          if (rows.isEmpty && !firstSync)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 10, 16, 24),
              child: _Group(
                children: [
                  SoduWorkEmptyState(
                    icon: Icons.workspaces_outlined,
                    title: _archived
                        ? mobileText(context, '暂无符合条件的归档需求')
                        : mobileText(context, '暂无符合条件的需求'),
                    message: _archived
                        ? mobileText(context, '归档会保留需求和成果，在详情中可以恢复。')
                        : mobileText(context, '可调整视角和阶段，或点击“新建需求”记录工作。'),
                  ),
                ],
              ),
            ),
          if (rows.isNotEmpty)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
              child: _Group(
                child: Column(
                  children: [
                    for (var index = 0; index < rows.length; index++) ...[
                      _WorkRow(
                        entry: rows[index],
                        onTap: () => _openEntry(rows[index]),
                      ),
                      if (index < rows.length - 1)
                        Divider(
                          height: 1,
                          thickness: 0.5,
                          indent: 60,
                          endIndent: 14,
                          color: theme.line,
                        ),
                    ],
                  ],
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// One pending approval as a compact lane row.
class ApprovalLaneRow extends StatelessWidget {
  final String title;
  final String detail;
  final VoidCallback onTap;

  const ApprovalLaneRow({
    super.key,
    required this.title,
    required this.detail,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    return Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
          child: Row(
            children: [
              Container(
                width: 34,
                height: 34,
                decoration: BoxDecoration(
                  color: theme.surfaceMuted,
                  borderRadius: BorderRadius.circular(10),
                ),
                child: MobileOutlineIcon(
                  Icons.verified_outlined,
                  size: 17,
                  color: theme.inkSecondary,
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      title,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        color: theme.ink,
                        fontSize: 14,
                        height: 1.4,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      detail,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(color: theme.inkMuted, fontSize: 12),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              MobileOutlineIcon(
                Icons.chevron_right_rounded,
                size: 18,
                color: theme.inkMuted,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _WorkRow extends StatelessWidget {
  final SessionFeedEntry entry;
  final VoidCallback onTap;

  const _WorkRow({required this.entry, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    final tone = entry.tone;
    final accent = switch (tone) {
      SessionTone.attention => theme.danger,
      SessionTone.done => theme.success,
      SessionTone.running => theme.secondary,
      SessionTone.idle => theme.inkMuted,
    };
    return Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
          child: Row(
            children: [
              Container(
                width: 34,
                height: 34,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: theme.surfaceMuted,
                  borderRadius: BorderRadius.circular(10),
                ),
                child: MobileOutlineIcon(
                  tone == SessionTone.done
                      ? Icons.task_alt_rounded
                      : Icons.assignment_outlined,
                  size: 18,
                  color: theme.inkSecondary,
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      entry.task.title,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        color: theme.ink,
                        fontSize: 14,
                        height: 1.35,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        StatusBeacon(
                          size: 6,
                          color: accent,
                          pulse: entry.running,
                        ),
                        Text(
                          entry.task.assigneeName.isNotEmpty
                              ? entry.task.assigneeName
                              : entry.agentLabel,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(color: theme.inkMuted, fontSize: 12),
                        ),
                        Text(
                          formatRelativeTime(
                            DateTime.fromMillisecondsSinceEpoch(
                              entry.task.createdAt,
                            ),
                            context: context,
                          ),
                          style: TextStyle(
                            color: theme.inkMuted,
                            fontSize: 11.5,
                          ),
                        ),
                      ],
                    ),
                    if (entry.lastActivity.isNotEmpty) ...[
                      const SizedBox(height: 3),
                      Text(
                        entry.lastActivity,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(color: theme.inkMuted, fontSize: 12),
                      ),
                    ],
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _ListHeading extends StatelessWidget {
  final String label;
  final int count;

  const _ListHeading({required this.label, required this.count});

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(20, 8, 20, 8),
    child: Row(
      children: [
        Expanded(
          child: Text(
            label,
            style: Theme.of(context).textTheme.labelLarge?.copyWith(
              color: context.soduWorkTheme.inkSecondary,
              fontWeight: FontWeight.w600,
            ),
          ),
        ),
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
          decoration: BoxDecoration(
            color: context.soduWorkTheme.surfaceMuted,
            borderRadius: BorderRadius.circular(6),
          ),
          child: Text(
            '$count',
            style: Theme.of(context).textTheme.bodySmall?.copyWith(
              color: context.soduWorkTheme.inkSecondary,
              fontSize: 11,
              height: 1.3,
              fontWeight: FontWeight.w500,
            ),
          ),
        ),
      ],
    ),
  );
}

/// A quiet shared surface keeps related rows together without stacked cards.
class _Group extends StatelessWidget {
  final List<Widget>? children;
  final Widget? child;

  const _Group({this.children, this.child});

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    return Container(
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        color: theme.surface,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: theme.line, width: .7),
      ),
      child: children != null
          ? Column(
              children: [
                for (var index = 0; index < children!.length; index++) ...[
                  children![index],
                  if (index < children!.length - 1)
                    Divider(
                      height: 1,
                      thickness: .5,
                      indent: 60,
                      endIndent: 14,
                      color: theme.line,
                    ),
                ],
              ],
            )
          : child,
    );
  }
}
