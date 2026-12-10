import '../ui/mobile_outline_icon.dart';
import '../ui/mobile_display_preferences.dart';
import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import '../ui/mobile_confirmation.dart';
import '../core/conversation_projects.dart';
import '../core/project_conversation_links.dart';
import '../core/soduwork_api.dart';
import 'dart:async';
import '../models/account_conversation.dart';
import '../state/mobile_scope.dart';
import '../state/mobile_state.dart';
import '../state/session_feed.dart';
import '../ui/mobile_sheet.dart';
import '../ui/mobile_name_sheet.dart';
import '../ui/mobile_theme.dart';

class ProjectsScreen extends StatefulWidget {
  final bool preview;
  final ValueChanged<AccountConversation> onAccount;
  final ValueChanged<SessionFeedEntry> onEntry;
  const ProjectsScreen({
    super.key,
    this.preview = false,
    required this.onAccount,
    required this.onEntry,
  });
  @override
  State<ProjectsScreen> createState() => _ProjectsScreenState();
}

class _ProjectsScreenState extends State<ProjectsScreen> {
  MobileState? _state;
  ConversationProjects? _store;
  int _identity = -1, _request = 0;
  List<ConversationProject> _projects = [];
  ProjectConversationLinks? _links;
  Timer? _refresh;
  String? _selected;
  String _desktopId = '';
  String _error = '';
  bool _loading = true, _saving = false;
  bool _hasDirectory = false;
  @override
  void initState() {
    super.initState();
    _refresh = Timer.periodic(const Duration(seconds: 10), (_) {
      if (!_loading && !_saving && _state?.phase == MobilePhase.ready) _load();
    });
    ConversationProjects.changes.addListener(_projectsChanged);
  }

  void _projectsChanged() {
    if (!_saving && _store != null) _load();
  }

  @override
  void dispose() {
    _refresh?.cancel();
    ConversationProjects.changes.removeListener(_projectsChanged);
    super.dispose();
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = MobileScope.of(context);
    final desktop = widget.preview ? '' : state.api.historyDesktopId;
    if (_state != state ||
        _identity != state.identityRevision ||
        _desktopId != desktop) {
      _desktopId = desktop;
      _state = state;
      _identity = state.identityRevision;
      _selected = null;
      _hasDirectory = false;
      _projects = [];
      _links = null;
      _error = '';
      _saving = false;
      final identity = state.identityRevision;
      _store = ConversationProjects(
        state.endpoint.baseUrl,
        widget.preview
            ? 'offline-preview'
            : state.enrollment?.ownerUserId ?? '',
        api: widget.preview ? null : state.api,
        isCurrent: () => state.identityRevision == identity,
      );
      _load();
    }
  }

  bool _current(int identity) =>
      mounted && _identity == identity && _state?.identityRevision == identity;
  Future<void> _load({bool resolveMembers = false}) async {
    final identity = _identity, request = ++_request;
    final pc = _desktopId;
    _loading = true;
    try {
      final rows = resolveMembers ? _projects : await _store!.read();
      if (!_current(identity) || request != _request || pc != _desktopId) return;
      // The project directory already contains the membership counts. Resolve
      // desktop and Hub aliases only when displaying or editing its members.
      final links = _selected == null
          ? null
          : widget.preview
          ? ProjectConversationLinks(
              _state!.accountConversations.conversations,
              const [],
              rows,
            )
          : await ProjectConversationLinks.load(_state!, rows);
      if (!_current(identity) || request != _request || pc != _desktopId) {
        return;
      }
      setState(() {
        _projects = rows;
        _hasDirectory = true;
        _links = links;
        _error = '';
      });
    } catch (e) {
      if (_current(identity) && request == _request) {
        setState(() => _error = _message(e));
      }
    } finally {
      if (_current(identity) && request == _request) {
        setState(() => _loading = false);
      }
    }
  }

  Future<void> _mutate(
    Future<void> Function(ConversationProjects) action, {
    String? successMessage,
  }) async {
    if (_saving) return;
    final identity = _identity, store = _store!;
    setState(() => _saving = true);
    try {
      await action(store);
      if (_current(identity)) {
        await _load();
        if (mounted && _current(identity) && successMessage != null) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(content: Text(mobileText(context, successMessage))),
          );
        }
      }
    } catch (e) {
      if (_current(identity)) {
        await _load();
        if (_current(identity)) setState(() => _error = _message(e));
      }
    } finally {
      if (_current(identity)) setState(() => _saving = false);
    }
  }

  Future<void> _name([ConversationProject? project]) async {
    final identity = _identity;
    final value = await showMobileNameSheet(
      context,
      title: project == null ? '新建项目' : '重命名项目',
      hint: '项目名称',
      action: '保存',
      maxLength: 80,
      initial: project?.name ?? '',
    );
    if (!_current(identity) || value == null) return;
    await _mutate(
      (store) => store.save(value, id: project?.id),
      successMessage: project == null ? '项目已创建' : '项目名称已更新',
    );
  }

  List<({String id, Set<String> aliases, String title, VoidCallback open})>
  _chats() {
    final state = _state!;
    final links =
        _links ??
        ProjectConversationLinks(
          state.accountConversations.conversations,
          const [],
          _projects,
        );
    final result =
        <({String id, Set<String> aliases, String title, VoidCallback open})>[];
    final seen = <String>{};
    void add(String? id, Set<String> aliases, String title, VoidCallback open) {
      if (id != null && seen.add(id)) {
        result.add((id: id, aliases: aliases, title: title, open: open));
      }
    }

    for (final entry
        in widget.preview
            ? buildSessionFeed(state.tasks)
            : buildPersonalConversationFeed(
                state.tasks,
                ownerUserId: state.enrollment?.ownerUserId ?? '',
                desktopConversations:
                    state.accountConversations.directoryRecords,
              )) {
      if (conversationIsArchived(
        entry.task,
        state.accountConversations.conversations,
      )) {
        continue;
      }
      add(
        links.writableId(taskId: entry.task.id),
        links.aliases(taskId: entry.task.id),
        entry.task.title,
        () => widget.onEntry(entry),
      );
    }
    for (final row in state.accountConversations.conversations.where(
      (r) => !r.deleted && !r.archived,
    )) {
      add(
        links.writableId(accountId: row.id),
        links.aliases(accountId: row.id),
        row.displayTitle,
        () => widget.onAccount(row),
      );
    }
    return result;
  }

  Future<void> _organize(ConversationProject project) async {
    final identity = _identity;
    final pc = _desktopId;
    final chats = _chats();
    final selected = project.chatIds.toSet();
    // Opening the editor must preserve existing PC references. Only an
    // explicitly changed checkbox may replace a conversation's membership.
    final value = await showMobileSheet<List<String>>(
      context,
      title: '整理会话',
      builder: (_, scroll) => StatefulBuilder(
        builder: (context, setLocal) =>
            MobileScope.of(context).identityRevision != identity ||
                pc != _desktopId
            ? Center(child: Text(mobileText(context, '账号已切换，请关闭后重试。')))
            : Material(
                color: Colors.transparent,
                child: ListView(
                  controller: scroll,
                  padding: const EdgeInsets.all(18),
                  children: [
                    Text(
                      mobileText(context, '每个会话归入一个项目，移动分组不会改变会话内容。'),
                      style: TextStyle(
                        color: context.soduWorkTheme.inkMuted,
                        fontSize: 13,
                        height: 1.5,
                      ),
                    ),
                    const SizedBox(height: 12),
                    if (chats.isEmpty)
                      Padding(
                        padding: EdgeInsets.all(24),
                        child: Text(mobileText(context, '还没有可整理的会话，先开始一项工作吧。')),
                      ),
                    if (chats.isNotEmpty)
                      _ProjectSurface(
                        child: Column(
                          children: [
                            for (final (index, chat) in chats.indexed) ...[
                              if (index > 0)
                                Divider(
                                  height: 1,
                                  color: context.soduWorkTheme.line,
                                ),
                              CheckboxListTile(
                                contentPadding: const EdgeInsets.symmetric(
                                  horizontal: 12,
                                  vertical: 4,
                                ),
                                title: Text(
                                  chat.title,
                                  style: TextStyle(
                                    color: context.soduWorkTheme.ink,
                                    fontSize: 14,
                                    height: 1.4,
                                    fontWeight: FontWeight.w500,
                                  ),
                                ),
                                value: chat.aliases.any(selected.contains),
                                onChanged: (v) => setLocal(() {
                                  selected.removeAll(chat.aliases);
                                  if (v == true) {
                                    selected.add(chat.id);
                                  } else {
                                    selected.remove(chat.id);
                                  }
                                }),
                              ),
                            ],
                          ],
                        ),
                      ),
                    const SizedBox(height: 20),
                    FilledButton(
                      onPressed: () =>
                          popMobileSheet(context, selected.toList()),
                      child: Text(mobileText(context, '保存分组')),
                    ),
                  ],
                ),
              ),
      ),
    );
    if (!_current(identity) || value == null || pc != _desktopId) return;
    await _mutate(
      (store) => store.assign(
        project.id,
        value,
        expectedChatIds: project.chatIds,
        equivalentIds: {for (final chat in chats) chat.id: chat.aliases},
      ),
    );
  }

  Future<void> _remove(ConversationProject project) async {
    final identity = _identity;
    final yes = await showMobileConfirmation(
      context: context,
      title: mobileText(context, '移除项目？'),
      message: mobileText(context, '只移除分组，会话和工作记录都会保留。'),
      confirmLabel: mobileText(context, '移除分组'),
      destructive: true,
      filledConfirm: false,
    );
    if (!_current(identity) || yes != true) return;
    await _mutate((store) => store.remove(project.id));
    if (_current(identity) && !_projects.any((r) => r.id == _selected)) {
      setState(() => _selected = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    final colors = Theme.of(context).colorScheme;
    final selected = _projects.where((r) => r.id == _selected).firstOrNull;
    final membersReady = selected != null && _links != null;
    final projectChats = !membersReady
        ? null
        : _chats().where((c) => c.aliases.any(selected.chatIds.contains)).toList();
    return Material(
      color: Colors.transparent,
      child: ListView(
        controller: MobileSheetScope.maybeOf(context)?.scrollController,
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 24),
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              _ProjectIcon(icon: CupertinoIcons.folder),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      selected?.name ?? mobileText(context, '会话分组'),
                      style: TextStyle(
                        color: theme.ink,
                        fontSize: 17,
                        height: 1.4,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      mobileText(context, '用项目整理会话，与同账号电脑同步。'),
                      style: TextStyle(
                        color: theme.inkMuted,
                        fontSize: 12,
                        height: 1.5,
                      ),
                    ),
                  ],
                ),
              ),
              IconButton(
                style: IconButton.styleFrom(
                  foregroundColor: selected == null
                      ? colors.onPrimary
                      : theme.inkSecondary,
                  backgroundColor: selected == null
                      ? colors.primary
                      : theme.surfaceMuted,
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(12),
                  ),
                ),
                tooltip: selected == null
                    ? mobileText(context, '新建项目')
                    : mobileText(context, '返回项目列表'),
                onPressed: _saving
                    ? null
                    : selected == null
                    ? _name
                    : () => setState(() => _selected = null),
                icon: MobileOutlineIcon(
                  selected == null
                      ? CupertinoIcons.plus
                      : CupertinoIcons.square_grid_2x2,
                ),
              ),
            ],
          ),
          const SizedBox(height: 16),
          if ((_loading && (!_hasDirectory || (selected != null && !membersReady))) || _saving)
            Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: ClipRRect(
                borderRadius: BorderRadius.circular(2),
                child: LinearProgressIndicator(
                  minHeight: 2,
                  color: theme.inkSecondary,
                  backgroundColor: theme.line,
                ),
              ),
            ),
          if (_error.isNotEmpty) ...[
            _ProjectSurface(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(14, 14, 14, 6),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      mobileText(context, _error),
                      style: TextStyle(
                        color: theme.inkSecondary,
                        fontSize: 13,
                        height: 1.5,
                      ),
                    ),
                    TextButton.icon(
                      style: TextButton.styleFrom(
                        foregroundColor: theme.inkSecondary,
                        minimumSize: const Size(0, 44),
                      ),
                      onPressed: _loading || _saving ? null : _load,
                      icon: const MobileOutlineIcon(
                        CupertinoIcons.refresh,
                        size: 16,
                      ),
                      label: Text(mobileText(context, '重新加载')),
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 12),
          ],
          if (_hasDirectory && _error.isEmpty && _projects.isEmpty) ...[
            _ProjectSurface(
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 20,
                  vertical: 24,
                ),
                child: Column(
                  children: [
                    _ProjectIcon(icon: CupertinoIcons.folder_badge_plus),
                    const SizedBox(height: 12),
                    Text(
                      mobileText(context, '开始你的第一个项目'),
                      textAlign: TextAlign.center,
                      style: TextStyle(
                        color: theme.ink,
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                        height: 1.4,
                      ),
                    ),
                    const SizedBox(height: 14),
                    FilledButton(
                      onPressed: _saving ? null : _name,
                      child: Text(mobileText(context, '新建项目')),
                    ),
                  ],
                ),
              ),
            ),
          ],
          if (selected == null && _projects.isNotEmpty)
            _ProjectSurface(
              child: Column(
                children: [
                  for (final (index, project) in _projects.indexed) ...[
                    if (index > 0)
                      Divider(
                        height: 1,
                        indent: 56,
                        endIndent: 14,
                        color: theme.line.withValues(alpha: .65),
                      ),
                    _ProjectRow(
                      icon: CupertinoIcons.folder,
                      title: project.name,
                      subtitle: mobileText(
                        context,
                        '{0} 个关联会话',
                        values: [project.chatIds.length],
                      ),
                      onTap: () {
                        setState(() {
                          _selected = project.id;
                          _links = null;
                        });
                        unawaited(_load(resolveMembers: true));
                      },
                    ),
                  ],
                ],
              ),
            ),
          if (selected != null) ...[
            Wrap(
              spacing: 8,
              runSpacing: 6,
              children: [
                OutlinedButton.icon(
                  style: OutlinedButton.styleFrom(
                    foregroundColor: theme.ink,
                    backgroundColor: theme.surface,
                    side: BorderSide(color: theme.line.withValues(alpha: .8)),
                    minimumSize: const Size(0, 44),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(10),
                    ),
                  ),
                  onPressed: _saving || !membersReady ? null : () => _organize(selected),
                  icon: const MobileOutlineIcon(CupertinoIcons.plus, size: 17),
                  label: Text(mobileText(context, '整理会话')),
                ),
                TextButton(
                  style: TextButton.styleFrom(
                    foregroundColor: theme.inkSecondary,
                    minimumSize: const Size(0, 44),
                  ),
                  onPressed: _saving ? null : () => _name(selected),
                  child: Text(mobileText(context, '重命名')),
                ),
                TextButton(
                  style: TextButton.styleFrom(
                    foregroundColor: theme.inkSecondary,
                    minimumSize: const Size(0, 44),
                  ),
                  onPressed: _saving ? null : () => _remove(selected),
                  child: Text(mobileText(context, '移除分组')),
                ),
              ],
            ),
            const SizedBox(height: 12),
            if (projectChats != null && projectChats.isEmpty)
              _ProjectSurface(
                child: Padding(
                  padding: const EdgeInsets.all(20),
                  child: Text(
                    mobileText(context, '项目中还没有会话，点击“整理会话”添加。'),
                    style: TextStyle(
                      color: theme.inkMuted,
                      fontSize: 13,
                      height: 1.5,
                    ),
                  ),
                ),
              ),
            if (projectChats != null && projectChats.isNotEmpty)
              _ProjectSurface(
                child: Column(
                  children: [
                    for (final (index, chat) in projectChats.indexed) ...[
                      if (index > 0)
                        Divider(
                          height: 1,
                          indent: 56,
                          endIndent: 14,
                          color: theme.line.withValues(alpha: .65),
                        ),
                      _ProjectRow(
                        icon: CupertinoIcons.chat_bubble,
                        title: chat.title,
                        onTap: chat.open,
                      ),
                    ],
                  ],
                ),
              ),
          ],
        ],
      ),
    );
  }
}

class _ProjectSurface extends StatelessWidget {
  final Widget child;
  const _ProjectSurface({required this.child});

  @override
  Widget build(BuildContext context) => Material(
    color: context.soduWorkTheme.surface,
    shape: RoundedRectangleBorder(
      side: BorderSide(color: context.soduWorkTheme.line.withValues(alpha: .8)),
      borderRadius: BorderRadius.circular(16),
    ),
    clipBehavior: Clip.antiAlias,
    child: child,
  );
}

class _ProjectIcon extends StatelessWidget {
  final IconData icon;
  const _ProjectIcon({required this.icon});

  @override
  Widget build(BuildContext context) => Container(
    width: 32,
    height: 32,
    decoration: BoxDecoration(
      color: context.soduWorkTheme.surfaceMuted,
      borderRadius: BorderRadius.circular(9),
    ),
    alignment: Alignment.center,
    child: MobileOutlineIcon(
      icon,
      size: 18,
      color: context.soduWorkTheme.inkSecondary,
    ),
  );
}

class _ProjectRow extends StatelessWidget {
  final IconData icon;
  final String title;
  final String? subtitle;
  final VoidCallback onTap;

  const _ProjectRow({
    required this.icon,
    required this.title,
    this.subtitle,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) => ListTile(
    minTileHeight: 60,
    minVerticalPadding: 10,
    minLeadingWidth: 32,
    contentPadding: const EdgeInsets.symmetric(horizontal: 14),
    horizontalTitleGap: 10,
    leading: _ProjectIcon(icon: icon),
    title: Text(
      title,
      maxLines: 2,
      overflow: TextOverflow.ellipsis,
      style: TextStyle(
        color: context.soduWorkTheme.ink,
        fontSize: 14,
        height: 1.4,
        fontWeight: FontWeight.w600,
      ),
    ),
    subtitle: subtitle == null
        ? null
        : Padding(
            padding: const EdgeInsets.only(top: 3),
            child: Text(
              subtitle!,
              style: TextStyle(
                color: context.soduWorkTheme.inkMuted,
                fontSize: 12,
                height: 1.4,
              ),
            ),
          ),
    trailing: MobileOutlineIcon(
      CupertinoIcons.chevron_right,
      size: 14,
      color: context.soduWorkTheme.inkMuted,
    ),
    onTap: onTap,
  );
}

String _message(Object error) =>
    error is ApiFailure && error.message == '项目会话引用已变化，请刷新'
    ? '会话列表已更新，请重新加载后再试。'
    : error is FormatException
    ? error.message
    : error is ApiFailure
    ? error.message
    : '项目操作未完成，请重试。';
