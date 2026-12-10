import '../core/desktop_sidebar_order.dart';
import 'dart:math' as math;
import 'dart:async';
import '../core/conversation_projects.dart';
import '../core/soduwork_api.dart';
import '../core/project_conversation_links.dart';
import '../core/local_chat_directory.dart';
import '../state/conversation_catalog.dart';
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import '../state/mobile_state.dart';
import '../models/account_conversation.dart';
import '../state/session_feed.dart';
import 'mobile_theme.dart';
import 'mobile_navigation_art.dart';
import 'mobile_outline_icon.dart';
import 'work_widgets.dart';
import 'mobile_display_preferences.dart';
import 'mobile_surface_palette.dart';
import 'conversation_history_tile.dart';
import 'desktop_history_pair_dialog.dart';
import 'drawer_account_footer.dart';

class ConversationDrawer extends StatefulWidget {
  final MobileState state;
  final List<LocalChatEntry> localChats;
  final ValueChanged<LocalChatEntry>? onLocalEntry;
  final List<Map<String, dynamic>> workCards;
  final ValueChanged<Map<String, dynamic>>? onWorkCard;
  final bool preview, dark;
  final String? activeResource;
  final VoidCallback onNew, onTheme;
  final VoidCallback? onSearch, onSettings, onAccountDetails;
  final ValueChanged<int> onDestination;
  final ValueChanged<SessionFeedEntry> onEntry;
  final ValueChanged<AccountConversation>? onAccountEntry;
  final ValueChanged<String>? onResource;
  const ConversationDrawer({
    super.key,
    required this.state,
    this.localChats = const [],
    this.onLocalEntry,
    this.workCards = const [],
    this.onWorkCard,
    this.preview = false,
    this.activeResource,
    required this.dark,
    required this.onNew,
    required this.onDestination,
    required this.onEntry,
    required this.onTheme,
    this.onAccountEntry,
    this.onResource,
    this.onSearch,
    this.onSettings,
    this.onAccountDetails,
  });
  @override
  State<ConversationDrawer> createState() => _ConversationDrawerState();
}

class _DrawerChat {
  final Set<String> ids;
  final String title, subtitle;
  final int at;
  final VoidCallback open;
  final IconData icon;
  final String taskId, accountId;
  final String section;
  final bool quietCompleted;
  const _DrawerChat(
    this.ids,
    this.title,
    this.subtitle,
    this.at,
    this.open, [
    this.icon = CupertinoIcons.chat_bubble_text,
    this.taskId = '',
    this.accountId = '',
    this.section = 'account',
    this.quietCompleted = false,
  ]);
}

class _ConversationDrawerState extends State<ConversationDrawer> {
  bool _archived = false;
  bool _more = false;
  bool _localHistory = false;
  String _projectScope = '';
  String _projectDesktop = '';
  int _projectIdentity = -1;
  bool _projectReady = false;
  List<ConversationProject> _projects = [];
  ProjectConversationLinks? _projectLinks;
  final Set<String> _collapsedProjects = {};
  int _projectRequest = 0;
  bool _projectReadFailed = false;
  Timer? _projectRefresh;
  bool _readingProjects = false;
  bool _drawerVisible = false;

  @override
  void initState() {
    super.initState();
    ConversationProjects.changes.addListener(_loadProjects);
    _checkProjectScope();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final visible = TickerMode.valuesOf(context).enabled;
    if (visible == _drawerVisible) return;
    _drawerVisible = visible;
    _projectRefresh?.cancel();
    if (!visible) {
      _projectRequest++;
      _readingProjects = false;
      return;
    }
    _loadProjects();
    _projectRefresh = Timer.periodic(const Duration(seconds: 10), (_) {
      if (!widget.preview &&
          !_readingProjects &&
          widget.state.phase == MobilePhase.ready) {
        _loadProjects();
      }
    });
  }

  @override
  void didUpdateWidget(covariant ConversationDrawer oldWidget) {
    super.didUpdateWidget(oldWidget);
    _checkProjectScope();
  }

  ConversationProjects get _projectStore {
    final state = widget.state, identity = widget.state.identityRevision;
    return ConversationProjects(
      widget.state.endpoint.baseUrl,
      widget.preview
          ? 'offline-preview'
          : widget.state.enrollment?.ownerUserId ?? '',
      api:
          widget.preview || (widget.state.enrollment?.ownerUserId ?? '').isEmpty
          ? null
          : widget.state.api,
      isCurrent: () =>
          identical(widget.state, state) && state.identityRevision == identity,
    );
  }

  void _checkProjectScope() {
    final key = _projectStore.storageKey;
    final desktop = _projectStore.api?.historyDesktopId ?? '';
    final identity = widget.state.identityRevision;
    final ready = widget.preview || widget.state.phase == MobilePhase.ready;
    if (_projectScope == key &&
        _projectDesktop == desktop &&
        _projectIdentity == identity &&
        _projectReady == ready) {
      return;
    }
    _projectRequest++;
    _projectScope = key;
    _projectDesktop = desktop;
    _projectIdentity = identity;
    _projectReady = ready;
    _readingProjects = false;
    _projectReadFailed = false;
    _projects = [];
    _projectLinks = null;
    _collapsedProjects.clear();
    _loadProjects();
  }

  Future<void> _loadProjects() async {
    if (!_drawerVisible ||
        (!widget.preview && widget.state.phase != MobilePhase.ready)) {
      return;
    }
    final store = _projectStore, request = ++_projectRequest;
    if (store.storageKey.isEmpty) return;
    final identity = widget.state.identityRevision,
        pc = store.api?.historyDesktopId ?? '';
    bool current() =>
        mounted &&
        request == _projectRequest &&
        identity == widget.state.identityRevision &&
        pc == (_projectStore.api?.historyDesktopId ?? '') &&
        store.storageKey == _projectStore.storageKey;
    _readingProjects = true;
    _projectReadFailed = false;
    try {
      final projects = await store.read();
      if (!current()) return;
      setState(() {
        _projects = projects;
        _projectLinks = ProjectConversationLinks(
          widget.state.accountConversations.conversations,
          const [],
          projects,
        );
        _projectReadFailed = false;
      });
      if (store.api == null) return;
      final links = await ProjectConversationLinks.load(
        widget.state,
        projects,
        forDisplay: true,
      );
      if (current()) setState(() => _projectLinks = links);
    } catch (_) {
      if (current()) setState(() => _projectReadFailed = true);
    } finally {
      if (request == _projectRequest) _readingProjects = false;
    }
  }

  @override
  void dispose() {
    _projectRefresh?.cancel();
    ConversationProjects.changes.removeListener(_loadProjects);
    super.dispose();
  }

  List<_DrawerChat> _chats(List<SessionFeedEntry> entries) {
    final accounts = conversationOriginals(
      widget.state.accountHistory.originals.directoryRecords,
      widget.state.accountConversations.conversations,
    );
    final desktop = widget.state.accountConversations.conversations;
    final localRows = _localHistory
        ? desktop.where(
            (r) => r.localReplica && !r.deleted && r.archived == _archived,
          )
        : recentDesktopConversations(desktop, accounts, entries);
    final sourceIds = cloudConversationSourceIds(entries);
    final rows = <_DrawerChat>[
      if (!_localHistory)
        for (final entry in entries)
          _DrawerChat(
            {
              'task:${entry.task.id}',
              'cloud-task:${entry.task.id}',
              for (final account in accounts)
                if (account.taskProjectionId == entry.task.id ||
                    sourceIds.contains(account.sourceSessionId) &&
                        (account.sourceSessionId == entry.task.cloudSessionId ||
                            account.sourceSessionId ==
                                'cloud-task:${entry.task.id}'))
                  'account:${account.id}',
            },
            entry.task.title,
            entry.statusLabel,
            entry.task.createdAt,
            () => widget.onEntry(entry),
            entry.task.runnerKind == 'work-computer'
                ? CupertinoIcons.desktopcomputer
                : CupertinoIcons.cloud,
            entry.task.id,
            '',
            'account',
            entry.finished &&
                !entry.attention &&
                !entry.running &&
                entry.statusLabel == '已完成',
          ),
      for (final account in accounts)
        if (!_localHistory &&
            !account.deleted &&
            !account.isEmptyPlaceholder &&
            account.archived == _archived &&
            !entries.any(
              (e) =>
                  account.taskProjectionId == e.task.id ||
                  account.sourceSessionId == e.task.cloudSessionId &&
                      e.task.cloudSessionId.isNotEmpty ||
                  account.sourceSessionId == 'cloud-task:${e.task.id}',
            ))
          _DrawerChat(
            {
              'account:${account.id}',
              'source:${account.sourceClientId}:${account.sourceSessionId}',
            },
            account.displayTitle,
            account.sourceDeviceName.isEmpty
                ? '本人 PC'
                : account.sourceDeviceName,
            (account.updatedAt ?? account.createdAt)?.millisecondsSinceEpoch ??
                0,
            () => widget.onAccountEntry?.call(account),
            CupertinoIcons.desktopcomputer,
            '',
            account.id,
          ),
      for (final local in localRows)
        _DrawerChat(
          {'account:${local.id}'},
          local.displayTitle,
          local.canContinue && local.continuationId.isNotEmpty
              ? '本人 PC'
              : '本地记录（只读）',
          (local.updatedAt ?? local.createdAt)?.millisecondsSinceEpoch ?? 0,
          () => widget.onAccountEntry?.call(local),
          CupertinoIcons.desktopcomputer,
          '',
          local.id,
          _localHistory ? 'local' : 'native',
        ),
      if (!_localHistory) ...[
        for (final card in widget.workCards)
          if (card['saved'] != true &&
              !widget.state.tasks.any((t) => t.id == card['taskId']))
            _DrawerChat(
              {'work:${card['id']}'},
              card['title'] as String? ?? '',
              '草稿',
              (card['updatedAt'] as num?)?.toInt() ?? 0,
              () => widget.onWorkCard?.call(card),
              CupertinoIcons.chat_bubble_text,
              '',
              '',
              'draft',
            ),
        for (final chat in widget.localChats)
          _DrawerChat(
            {'local:${chat.sessionId}'},
            chat.title,
            '等待同步',
            0,
            () => widget.onLocalEntry?.call(chat),
            CupertinoIcons.chat_bubble_text,
            '',
            '',
            'draft',
          ),
      ],
    ];
    rows.sort((a, b) {
      final time = b.at.compareTo(a.at);
      if (time != 0) return time;
      final aTask = a.ids.first.startsWith('task:');
      final bTask = b.ids.first.startsWith('task:');
      if (aTask != bTask) return aTask ? -1 : 1;
      return a.ids.first.compareTo(b.ids.first);
    });
    return rows;
  }

  Widget _chatRow(_DrawerChat row) => ConversationHistoryTile(
    title: row.title,
    preserveTitle: !widget.preview && widget.state.accountHistory.hasResolvedTitle(row.taskId),
    subtitle: row.subtitle,
    sourceIcon: row.icon,
    quietCompleted: row.quietCompleted,
    onTap: row.open,
  );

  Set<String> _projectAliases(_DrawerChat row) => {
    ...row.ids,
    ...?_projectLinks?.aliases(taskId: row.taskId, accountId: row.accountId),
  };

  List<Widget> _projectWidgets(Map<String, List<_DrawerChat>> children, List<ConversationProject> projects) {
    final theme = context.soduWorkTheme;
    return [
      Padding(
        padding: const EdgeInsets.fromLTRB(12, 8, 0, 0),
        child: Row(
          children: [
            Expanded(
              child: InkWell(
                borderRadius: BorderRadius.circular(8),
                onTap: () => widget.onResource?.call('projects'),
                child: ConstrainedBox(
                  constraints: const BoxConstraints(minHeight: 44),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 8),
                    child: Text(
                      mobileText(context, '项目'),
                      style: TextStyle(
                        color: theme.inkMuted,
                        fontSize: 12,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                  ),
                ),
              ),
            ),
            IconButton(
              tooltip: mobileText(context, '管理项目'),
              onPressed: () => widget.onResource?.call('projects'),
              icon: Icon(CupertinoIcons.plus, size: 18, color: theme.inkMuted),
            ),
          ],
        ),
      ),
      if (projects.isEmpty || _projectReadFailed)
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12),
          child: InkWell(
            onTap: _projectReadFailed ? _loadProjects : null,
            borderRadius: BorderRadius.circular(10),
            child: Container(
              constraints: BoxConstraints(
                minHeight: _projectReadFailed ? 44 : 28,
              ),
              alignment: Alignment.centerLeft,
              padding: const EdgeInsets.symmetric(vertical: 4),
              child: Text(
                mobileText(
                  context,
                  _projectReadFailed
                      ? (projects.isEmpty ? '项目加载失败，点此重试' : '项目列表未完全更新，点此重试')
                      : (_readingProjects || !_projectReady
                            ? '正在读取项目…'
                            : '创建项目，整理会话'),
                ),
                style: TextStyle(color: theme.inkMuted, fontSize: 12),
              ),
            ),
          ),
        ),
      for (final project in projects) ...[
        ListTile(
          key: ValueKey('project:${project.id}'),
          minTileHeight: 44,
          minLeadingWidth: 24,
          horizontalTitleGap: 10,
          contentPadding: const EdgeInsets.symmetric(horizontal: 12),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(10),
          ),
          leading: SizedBox.square(
            dimension: 24,
            child: Icon(CupertinoIcons.folder, color: theme.inkMuted, size: 18),
          ),
          title: _drawerTitle(project.name, project.name),
          trailing: Icon(
            _collapsedProjects.contains(project.id)
                ? CupertinoIcons.chevron_right
                : CupertinoIcons.chevron_down,
            size: 12,
            color: theme.inkMuted,
          ),
          onTap: () => setState(() {
            if (!_collapsedProjects.add(project.id)) {
              _collapsedProjects.remove(project.id);
            }
          }),
        ),
        if (!_collapsedProjects.contains(project.id)) ...[
          if (children.containsKey(project.id))
            for (final row in children[project.id]!)
              _projectChild(_chatRow(row))
          else
            _projectChild(
              Padding(
                padding: const EdgeInsets.all(12),
                child: Text(
                  mobileText(context, '暂无会话'),
                  style: TextStyle(color: theme.inkMuted, fontSize: 12),
                ),
              ),
            ),
        ],
      ],
    ];
  }

  // Each project member is a scroll child so offscreen titles need no layout.
  Widget _projectChild(Widget child) => Padding(
    padding: const EdgeInsets.only(left: 26),
    child: DecoratedBox(
      decoration: BoxDecoration(
        border: Border(
          left: BorderSide(
            color: context.soduWorkTheme.inkMuted.withValues(alpha: .16),
          ),
        ),
      ),
      child: child,
    ),
  );

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    final palette = MobileSurfacePalette.of(context);
    final sync = widget.state.accountConversations;
    final history = widget.state.accountHistory;
    final historyLoading = _localHistory ? sync.loading : history.loading;
    final historyError = _localHistory ? sync.error : history.error;
    final entries = widget.preview
        ? buildSessionFeed(widget.state.tasks)
        : widget.state.accountHistory.clouds;
    final rows = _chats(entries);
    final order = !widget.preview && widget.state.canPairHistoryDesktop
        ? widget.state.api.pairedSidebarOrder : null;
    final projects = order?.sorted(_projects, order.projects, (p) => [p.id]) ?? _projects;
    final projectForMember = <String, int>{};
    if (!_localHistory && widget.onResource != null) {
      for (var index = 0; index < projects.length; index++) {
        for (final id in projects[index].chatIds) {
          projectForMember.putIfAbsent(id, () => index);
        }
      }
    }
    final projectRows = <String, List<_DrawerChat>>{};
    var recent = <_DrawerChat>[];
    for (final row in rows) {
      int? firstProject;
      if (row.section == 'account' && projectForMember.isNotEmpty) {
        // Multiple legacy aliases can refer to the same row. The first project wins.
        for (final alias in _projectAliases(row)) {
          final index = projectForMember[alias];
          if (index != null && (firstProject == null || index < firstProject)) {
            firstProject = index;
          }
        }
      }
      if (firstProject == null) {
        recent.add(row);
      } else {
        (projectRows[projects[firstProject].id] ??= []).add(row);
      }
    }

    if (order != null && !_localHistory) {
      final nativeIds = {for (final c in sync.conversations)
        if (c.sourceClientId == widget.state.api.historyDesktopId) c.id: c.sourceSessionId};
      Iterable<String> aliases(_DrawerChat row) sync* {
        yield* _projectAliases(row);
        if (row.accountId.isNotEmpty) yield row.accountId;
        final native = nativeIds[row.accountId];
        if (native != null) yield native;
      }
      for (final project in projects) {
        final ranks = order.members[DesktopSidebarOrder.key(project.id)];
        if (ranks == null) continue;
        final children = projectRows.putIfAbsent(project.id, () => []);
        recent.removeWhere((row) {
          if (row.section != 'native' || !aliases(row).any((id) => ranks.containsKey(DesktopSidebarOrder.key(id)))) return false;
          children.add(row);
          return true;
        });
        projectRows[project.id] = order.sorted(children, ranks, aliases);
      }
      recent = order.sorted(recent, order.recent, aliases, freshFirst: true);
    }
    return Drawer(
      width: math.min(320, MediaQuery.sizeOf(context).width * .79),
      backgroundColor: theme.surface,
      elevation: 0,
      shape: const RoundedRectangleBorder(),
      child: SafeArea(
        child: Column(
          children: [
            _drawerHeader(palette),
            Expanded(
              child: ListView(
                primary: true,
                padding: const EdgeInsets.fromLTRB(10, 0, 10, 18),
                children: [
                  _destinationGrid([
                    _destination(
                      CupertinoIcons.chat_bubble_text,
                      '主页',
                      () => widget.onDestination(0),
                    ),
                    _destination(
                      CupertinoIcons.tray,
                      '需求池',
                      () => widget.onDestination(3),
                      count: widget.state.requirementApprovals.length,
                    ),
                    if (widget.onResource != null) ...[
                      _destination(
                        CupertinoIcons.square_grid_2x2,
                        '插件',
                        () => widget.onResource!('tools'),
                      ),
                      _destination(
                        CupertinoIcons.folder,
                        '资料库',
                        () => widget.onResource!('library'),
                      ),
                      _destination(
                        CupertinoIcons.clock,
                        '自动化',
                        () => widget.onResource!('automations'),
                      ),
                      _destination(
                        _more
                            ? CupertinoIcons.chevron_up
                            : CupertinoIcons.ellipsis,
                        _more ? '收起' : '更多',
                        () => setState(() => _more = !_more),
                      ),
                    ],
                  ]),
                  if (widget.onResource != null && _more)
                    _destinationGrid([
                      _destination(
                        CupertinoIcons.slider_horizontal_3,
                        '我的模型',
                        () => widget.onResource!('models'),
                        quiet: true,
                      ),
                      _destination(
                        CupertinoIcons.cloud,
                        '云端环境',
                        () => widget.onResource!('cloud'),
                        quiet: true,
                      ),
                    ]),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(12, 8, 12, 0),
                    child: Divider(
                      color: (palette.enabled ? palette.line : theme.line)
                          .withValues(alpha: .65),
                      height: 1,
                    ),
                  ),
                  if (!_localHistory && widget.onResource != null)
                    ..._projectWidgets(projectRows, projects),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(12, 10, 0, 0),
                    child: Row(
                      children: [
                        Expanded(
                          child: Text(
                            mobileText(
                              context,
                              _localHistory
                                  ? (_archived ? '已归档的本地记录' : '本地历史记录')
                                  : '最近会话',
                            ),
                            style: TextStyle(
                              color: theme.inkMuted,
                              fontSize: 12,
                              fontWeight: FontWeight.w500,
                            ),
                          ),
                        ),
                        if (historyLoading)
                          SizedBox.square(
                            dimension: 44,
                            child: Center(
                              child: SizedBox.square(
                                dimension: 14,
                                child: CircularProgressIndicator(
                                  strokeWidth: 1.5,
                                  color: theme.inkSecondary,
                                  semanticsLabel: mobileText(
                                    context,
                                    '正在同步聊天记录…',
                                  ),
                                ),
                              ),
                            ),
                          )
                        else if (historyError.isNotEmpty)
                          IconButton(
                            tooltip: mobileText(context, '刷新会话'),
                            onPressed: widget.state.loadAccountConversations,
                            style: IconButton.styleFrom(
                              minimumSize: const Size.square(44),
                              foregroundColor: theme.inkSecondary,
                            ),
                            icon: const Icon(CupertinoIcons.refresh, size: 17),
                          ),
                        if (!widget.preview)
                          PopupMenuButton<String>(
                            color: theme.surface,
                            surfaceTintColor: Colors.transparent,
                            shape: RoundedRectangleBorder(
                              borderRadius: BorderRadius.circular(16),
                            ),
                            tooltip: mobileText(context, '会话选项'),
                            icon: Icon(
                              CupertinoIcons.ellipsis,
                              size: 17,
                              color: theme.inkMuted,
                            ),
                            onSelected: (value) {
                              if (value == 'pair') {
                                final state = widget.state,
                                    identity = state.identityRevision;
                                showDesktopHistoryPairDialog(
                                  context,
                                  state,
                                ).then((paired) {
                                  if (mounted &&
                                      paired == true &&
                                      identical(widget.state, state) &&
                                      identity == state.identityRevision) {
                                    setState(() {
                                      _localHistory = true;
                                      _archived = false;
                                    });
                                  }
                                });
                              } else if (value == 'disconnect') {
                                widget.state.api.desktopPeer.close();
                              } else if (value == 'local') {
                                setState(() {
                                  _localHistory = !_localHistory;
                                  _archived = false;
                                });
                              } else if (value == 'archive') {
                                setState(() => _archived = !_archived);
                              } else {
                                widget.state.loadAccountConversations();
                              }
                            },
                            itemBuilder: (_) => [
                              if (widget.state.hasPairedHistoryDesktop)
                                PopupMenuItem(
                                  value: 'disconnect',
                                  child: Text(mobileText(context, '断开电脑直连')),
                                ),
                              if (widget.state.canPairHistoryDesktop)
                                PopupMenuItem(
                                  value: 'pair',
                                  child: Text(mobileText(context, '配对电脑')),
                                ),
                              PopupMenuItem(
                                value: 'local',
                                child: Text(
                                  mobileText(
                                    context,
                                    _localHistory ? '返回最近会话' : '本地历史记录',
                                  ),
                                ),
                              ),
                              if (_localHistory)
                                PopupMenuItem(
                                  value: 'archive',
                                  child: Text(
                                    mobileText(
                                      context,
                                      _archived ? '未归档记录' : '已归档',
                                    ),
                                  ),
                                ),
                              PopupMenuItem(
                                value: 'refresh',
                                child: Text(mobileText(context, '刷新会话')),
                              ),
                            ],
                          ),
                      ],
                    ),
                  ),
                  if (_localHistory && sync.supported == false)
                    Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 12,
                        vertical: 8,
                      ),
                      child: Text(
                        mobileText(context, '当前企业服务暂不支持双端会话同步'),
                        style: TextStyle(
                          color: theme.inkMuted,
                          fontSize: 12,
                          height: 1.5,
                        ),
                      ),
                    ),
                  if (historyError.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(12, 0, 12, 8),
                      child: Text(
                        mobileText(context, historyError),
                        style: TextStyle(
                          color: theme.inkSecondary,
                          fontSize: 12,
                          height: 1.5,
                        ),
                      ),
                    ),
                  for (final row in recent) _chatRow(row),
                  if (recent.isEmpty && historyError.isEmpty)
                    Padding(
                      padding: const EdgeInsets.all(12),
                      child: Text(
                        mobileText(
                          context,
                          historyLoading ? '正在同步聊天记录…' : '暂无会话',
                        ),
                        style: TextStyle(color: theme.inkMuted, fontSize: 12),
                      ),
                    ),
                  if (sync.hasMore)
                    TextButton(
                      onPressed: sync.loading
                          ? null
                          : widget.state.loadAccountConversations,
                      child: Text(mobileText(context, '加载更多会话')),
                    ),
                ],
              ),
            ),
            DrawerAccountFooter(
              key: ValueKey((
                widget.state,
                widget.state.identityRevision,
                widget.state.endpoint.baseUrl,
                widget.state.enrollment?.ownerUserId,
                widget.state.phase,
                widget.preview,
              )),
              state: widget.state,
              preview: widget.preview,
              visible: _drawerVisible,
              onAccount:
                  widget.onAccountDetails ??
                  widget.onSettings ??
                  () => widget.onDestination(2),
              onNotifications: widget.onResource == null
                  ? null
                  : () => widget.onResource!('notifications'),
              onSettings: widget.onSettings ?? () => widget.onDestination(2),
            ),
          ],
        ),
      ),
    );
  }

  Widget _drawerHeader(MobileSurfacePalette palette) {
    final theme = context.soduWorkTheme;
    final title = FittedBox(
      fit: BoxFit.scaleDown,
      alignment: Alignment.centerLeft,
      child: Text(
        theme.brandName,
        maxLines: 1,
        style: TextStyle(
          color: theme.ink,
          fontSize: 17,
          fontWeight: FontWeight.w600,
          letterSpacing: -.3,
        ),
      ),
    );
    final actionStyle = IconButton.styleFrom(
      fixedSize: const Size.square(44),
      padding: EdgeInsets.zero,
      foregroundColor: palette.enabled ? palette.ink : theme.ink,
      backgroundColor: Colors.transparent,
      side: BorderSide.none,
      shape: const CircleBorder(),
      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
      visualDensity: VisualDensity.standard,
    );
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 8, 8, 6),
      child: Row(
        children: [
          const SoduWorkMark(size: 24),
          const SizedBox(width: 8),
          Expanded(child: title),
          const SizedBox(width: 4),
          IconButton(
            tooltip: mobileText(context, '新对话'),
            onPressed: widget.onNew,
            style: actionStyle,
            icon: const Icon(CupertinoIcons.square_pencil, size: 21),
          ),
          IconButton(
            tooltip: mobileText(context, '搜索会话'),
            onPressed: widget.onSearch,
            style: actionStyle,
            icon: const Icon(CupertinoIcons.search, size: 21),
          ),
        ],
      ),
    );
  }

  Widget _drawerTitle(String display, String full) =>
      ConversationDrawerTitle(displayTitle: display, fullTitle: full);

  Widget _destinationGrid(List<Widget> destinations) => LayoutBuilder(
    builder: (context, constraints) {
      // Keep labels readable when the drawer is narrow or text is enlarged.
      final textScale = MediaQuery.textScalerOf(context).scale(14) / 14;
      // Each cell needs its insets, icon, gap and a three-character label.
      // The optional badge wraps locally without moving the other destinations.
      final minimumGridWidth = 8 + 2 * (24 + 24 + 10 + 3 * 14 * textScale);
      final columns =
          constraints.maxWidth >= minimumGridWidth && textScale <= 18 / 14
          ? 2
          : 1;
      final width = (constraints.maxWidth - (columns - 1) * 8) / columns;
      return Wrap(
        spacing: 8,
        runSpacing: 4,
        children: [
          for (final destination in destinations)
            SizedBox(width: width, child: destination),
        ],
      );
    },
  );

  Widget _destination(
    IconData icon,
    String label,
    VoidCallback onTap, {
    int count = 0,
    bool quiet = false,
  }) {
    final theme = context.soduWorkTheme;
    final page =
        widget.activeResource ??
        switch (widget.state.tabIndex) {
          0 || 1 => 'home',
          3 => 'requirements',
          _ => '',
        };
    final (destination, artwork) = switch (icon) {
      CupertinoIcons.chat_bubble_text => ('home', 'home'),
      CupertinoIcons.tray => ('requirements', 'history'),
      CupertinoIcons.square_grid_2x2 => ('tools', 'skills'),
      CupertinoIcons.folder => ('library', 'library'),
      CupertinoIcons.clock => ('automations', 'schedules'),
      _ => ('', ''),
    };
    final selected = destination.isNotEmpty && destination == page;
    return Semantics(
      selected: selected,
      child: Padding(
        padding: EdgeInsets.only(top: quiet ? 4 : 0),
        child: Material(
          color: selected ? theme.primarySoft : Colors.transparent,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(12),
          ),
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            onTap: onTap,
            child: ConstrainedBox(
              constraints: const BoxConstraints(minHeight: 44),
              child: Stack(
                alignment: AlignmentDirectional.centerStart,
                children: [
                  if (selected)
                    Container(
                      width: 3,
                      height: 19,
                      decoration: BoxDecoration(
                        color: theme.primary,
                        borderRadius: BorderRadius.circular(3),
                      ),
                    ),
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 8,
                    ),
                    child: Row(
                      children: [
                        SizedBox.square(
                          dimension: 24,
                          child: artwork.isNotEmpty
                              ? Center(
                                  child: IconTheme.merge(
                                    data: IconThemeData(
                                      color: theme.inkSecondary,
                                    ),
                                    child: MobileNavigationArt(
                                      artwork,
                                      selected: selected,
                                      size: selected ? 22 : 20,
                                    ),
                                  ),
                                )
                              : MobileOutlineIcon(
                                  icon,
                                  size: 20,
                                  color: selected
                                      ? theme.primary
                                      : theme.inkSecondary,
                                ),
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Wrap(
                            spacing: 4,
                            crossAxisAlignment: WrapCrossAlignment.center,
                            children: [
                              Text(
                                mobileText(context, label),
                                style: TextStyle(
                                  color: selected
                                      ? theme.primary
                                      : quiet
                                      ? context.soduWorkTheme.inkSecondary
                                      : context.soduWorkTheme.ink,
                                  fontSize: 14,
                                  height: 1.25,
                                  fontWeight: selected
                                      ? FontWeight.w600
                                      : FontWeight.w500,
                                ),
                              ),
                              if (count > 0)
                                Container(
                                  constraints: const BoxConstraints(
                                    minWidth: 24,
                                    minHeight: 22,
                                  ),
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 7,
                                    vertical: 3,
                                  ),
                                  decoration: BoxDecoration(
                                    color: context.soduWorkTheme.surfaceMuted,
                                    borderRadius: BorderRadius.circular(7),
                                  ),
                                  child: Text(
                                    count > 99 ? '99+' : '$count',
                                    textAlign: TextAlign.center,
                                    style: TextStyle(
                                      color: context.soduWorkTheme.inkSecondary,
                                      fontSize: 12,
                                      height: 1.3,
                                      fontWeight: FontWeight.w600,
                                    ),
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
