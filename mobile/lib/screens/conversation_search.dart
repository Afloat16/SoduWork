import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import '../models/account_conversation.dart';
import '../state/mobile_scope.dart';
import '../state/session_feed.dart';
import '../state/conversation_catalog.dart';
import '../ui/mobile_display_preferences.dart';
import '../ui/mobile_sheet.dart';
import '../ui/mobile_theme.dart';
import '../ui/conversation_chrome.dart';
import '../ui/conversation_source_icon.dart';

class ConversationSearchSelection {
  final AccountConversation? account;
  final SessionFeedEntry? task;
  final bool newChat;
  const ConversationSearchSelection({
    this.account,
    this.task,
    this.newChat = false,
  });
}

Future<ConversationSearchSelection?> showConversationSearch(
  BuildContext context, {
  bool preview = false,
}) {
  final preferences = MobileDisplayScope.maybeOf(context);
  final brand = context.soduWorkTheme;
  final state = MobileScope.read(context);
  return showGeneralDialog<ConversationSearchSelection>(
    context: context,
    useRootNavigator: false,
    barrierDismissible: false,
    transitionDuration: MediaQuery.disableAnimationsOf(context)
        ? Duration.zero
        : const Duration(milliseconds: 230),
    pageBuilder: (_, _, _) => MobileScope(
      state: state,
      child: MobilePresentationTheme(
        preferences: preferences,
        base: brand,
        child: ConversationSearch(preview: preview),
      ),
    ),
    transitionBuilder: (_, animation, _, child) => FadeTransition(
      opacity: animation,
      child: SlideTransition(
        position: Tween<Offset>(begin: const Offset(0, .04), end: Offset.zero)
            .animate(
              CurvedAnimation(parent: animation, curve: Curves.easeOutCubic),
            ),
        child: child,
      ),
    ),
  );
}

class ConversationSearch extends StatefulWidget {
  final bool preview;
  const ConversationSearch({super.key, this.preview = false});
  @override
  State<ConversationSearch> createState() => _ConversationSearchState();
}

typedef _SearchRow = ({
  String title,
  String summary,
  IconData sourceIcon,
  bool chat,
  ConversationSearchSelection selected,
});

class _ConversationSearchState extends State<ConversationSearch> {
  final _text = TextEditingController();
  final _focus = FocusNode();
  int? _identity;
  List<_SearchRow>? _catalog;
  String _filter = '全部';
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _focus.requestFocus();
    });
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _catalog = null;
    final identity = MobileScope.of(context).identityRevision;
    if (_identity != null && identity != _identity) {
      _text.clear();
      _filter = '全部';
    }
    _identity = identity;
  }

  @override
  void didUpdateWidget(ConversationSearch oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.preview != widget.preview) _catalog = null;
  }

  @override
  void dispose() {
    _text.dispose();
    _focus.dispose();
    super.dispose();
  }

  _SearchRow _accountRow(AccountConversation account) {
    final desktop =
        account.localReplica ||
        account.sourceClientId.isNotEmpty ||
        account.sourceDeviceName.isNotEmpty;
    final readOnly =
        account.localReplica &&
        (!account.canContinue || account.continuationId.isEmpty);
    final source = readOnly
        ? '本地记录（只读）'
        : desktop
        ? '本人 PC'
        : '会话';
    return (
      title: account.displayTitle,
      summary: [
        mobileText(context, source),
        if (account.sourceDeviceName.isNotEmpty) account.sourceDeviceName,
      ].join(' · '),
      sourceIcon: desktop
          ? CupertinoIcons.desktopcomputer
          : CupertinoIcons.chat_bubble_text,
      chat: true,
      selected: ConversationSearchSelection(account: account),
    );
  }

  _SearchRow _taskRow(SessionFeedEntry row, String? note) {
    final task = row.task;
    final source = switch ((row.isCloudConversation, task.runnerKind)) {
      (false, _) => CupertinoIcons.folder,
      (true, 'work-computer') => CupertinoIcons.desktopcomputer,
      (true, 'cloud') => CupertinoIcons.cloud,
      _ when task.cloudSessionId.isNotEmpty => CupertinoIcons.cloud,
      _ => CupertinoIcons.chat_bubble_text,
    };
    final label = source == CupertinoIcons.desktopcomputer
        ? '本人 PC'
        : source == CupertinoIcons.cloud
        ? '云端'
        : '会话';
    final detail = note ?? row.lastActivity;
    return (
      title: task.title,
      summary: row.isCloudConversation
          ? [
              mobileText(context, label),
              if (detail.isNotEmpty) detail,
            ].join(' · ')
          : task.note.isNotEmpty
          ? task.note
          : row.lastActivity,
      sourceIcon: source,
      chat: row.isCloudConversation,
      selected: ConversationSearchSelection(task: row),
    );
  }

  List<_SearchRow> _buildCatalog() {
    final state = MobileScope.read(context);
    final tasks = widget.preview
        ? buildSessionFeed(
            state.tasks.where((t) => t.origin == 'cloud-conversation'),
          )
        : state.accountHistory.clouds;
    final work = buildSessionFeed(
      state.tasks.where((t) => t.origin != 'cloud-conversation'),
    );
    final notes = {for (final task in state.tasks) task.id: task.note};
    final desktop = state.accountConversations.conversations;
    final originals = conversationOriginals(
      state.accountHistory.originals.directoryRecords,
      desktop,
    );
    final accounts = [
      ...originals.where((r) => !representedByCloud(r, tasks)),
      ...desktop.where(
        (r) =>
            r.localReplica &&
            !r.deleted &&
            !representedByOriginal(r, originals, tasks),
      ),
    ];
    return [
      for (final account in accounts) _accountRow(account),
      for (final row in [...tasks, ...work]) _taskRow(row, notes[row.task.id]),
    ];
  }

  @override
  Widget build(BuildContext context) {
    final state = MobileScope.of(context);
    final brand = context.soduWorkTheme;
    final colors = Theme.of(context).colorScheme;
    final query = _text.text.trim().toLowerCase();
    final resultLines = MediaQuery.textScalerOf(context).scale(14) >= 17.5
        ? 2
        : 1;
    final rows = query.isEmpty
        ? const <_SearchRow>[]
        : (_catalog ??= _buildCatalog())
              .where(
                (row) =>
                    ('${row.title} ${row.summary}'.toLowerCase().contains(
                      query,
                    )) &&
                    (_filter == '全部' ||
                        (_filter == '会话' ? row.chat : !row.chat)),
              )
              .toList();
    final sync = state.accountConversations;
    final history = state.accountHistory;
    final loading = sync.loading || history.loading;
    final hasMore = sync.hasMore || history.originals.hasMore;
    final errors = {
      history.error,
      sync.error,
    }.where((message) => message.isNotEmpty).toList();
    final statusBeforeResults =
        query.isEmpty || (rows.isEmpty && (errors.isNotEmpty || hasMore));
    final syncStatus = SliverToBoxAdapter(
      child: Column(
        children: [
          if (query.isNotEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 4),
              child: Text(
                mobileText(context, '当前匹配已同步的标题与工作摘要'),
                textAlign: TextAlign.center,
                style: TextStyle(
                  color: brand.inkMuted,
                  fontSize: 10.5,
                  height: 1.4,
                ),
              ),
            ),
          if (errors.isNotEmpty)
            Container(
              margin: const EdgeInsets.fromLTRB(16, 12, 16, 8),
              padding: const EdgeInsets.fromLTRB(14, 14, 14, 6),
              decoration: BoxDecoration(
                color: brand.surfaceMuted,
                borderRadius: BorderRadius.circular(14),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  for (final error in errors)
                    SelectableText(
                      error,
                      style: TextStyle(
                        color: brand.inkSecondary,
                        fontSize: 13,
                        height: 1.5,
                      ),
                    ),
                  TextButton(
                    onPressed: loading ? null : state.loadAccountConversations,
                    style: TextButton.styleFrom(minimumSize: const Size(0, 44)),
                    child: Text(mobileText(context, '重试')),
                  ),
                ],
              ),
            ),
          if (hasMore)
            TextButton(
              onPressed: loading ? null : state.loadAccountConversations,
              child: Text(mobileText(context, '加载更多会话')),
            ),
        ],
      ),
    );
    return Scaffold(
      backgroundColor: brand.surface,
      resizeToAvoidBottomInset: true,
      body: SafeArea(
        child: Column(
          children: [
            Expanded(
              child: CustomScrollView(
                keyboardDismissBehavior:
                    ScrollViewKeyboardDismissBehavior.onDrag,
                slivers: [
                  if (statusBeforeResults) syncStatus,
                  if (query.isNotEmpty)
                    SliverToBoxAdapter(
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(16, 10, 16, 6),
                        child: Wrap(
                          spacing: 6,
                          runSpacing: 4,
                          children: [
                            for (final category in const ['全部', '会话', '任务'])
                              TextButton(
                                onPressed: () =>
                                    setState(() => _filter = category),
                                style: TextButton.styleFrom(
                                  backgroundColor: _filter == category
                                      ? colors.primaryContainer
                                      : Colors.transparent,
                                  foregroundColor: _filter == category
                                      ? colors.onPrimaryContainer
                                      : brand.inkMuted,
                                  shape: const StadiumBorder(),
                                  minimumSize: const Size(58, 44),
                                ),
                                child: Text(mobileText(context, category)),
                              ),
                          ],
                        ),
                      ),
                    ),
                  if (query.isEmpty)
                    SliverFillRemaining(
                      hasScrollBody: false,
                      child: Center(
                        child: Padding(
                          padding: const EdgeInsets.all(24),
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(
                                CupertinoIcons.search,
                                size: 29,
                                color: brand.inkSecondary,
                              ),
                              const SizedBox(height: 20),
                              Text(
                                mobileText(context, '搜索工作会话'),
                                textAlign: TextAlign.center,
                                style: TextStyle(
                                  color: brand.ink,
                                  fontSize: 16,
                                  height: 1.4,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    )
                  else if (rows.isEmpty && errors.isEmpty && loading)
                    SliverFillRemaining(
                      hasScrollBody: false,
                      child: Center(
                        child: Semantics(
                          liveRegion: true,
                          child: Text(
                            mobileText(context, '正在同步会话…'),
                            style: TextStyle(color: brand.inkMuted),
                          ),
                        ),
                      ),
                    )
                  else if (rows.isEmpty && errors.isEmpty && !hasMore)
                    SliverFillRemaining(
                      hasScrollBody: false,
                      child: Center(
                        child: Padding(
                          padding: const EdgeInsets.all(24),
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Container(
                                padding: const EdgeInsets.all(12),
                                decoration: BoxDecoration(
                                  color: brand.surfaceMuted,
                                  borderRadius: BorderRadius.circular(16),
                                ),
                                child: Icon(
                                  CupertinoIcons.search,
                                  size: 25,
                                  color: brand.ink,
                                ),
                              ),
                              const SizedBox(height: 16),
                              Text(
                                mobileText(context, '无结果'),
                                style: TextStyle(
                                  color: brand.ink,
                                  fontSize: 17,
                                  height: 1.4,
                                ),
                              ),
                              const SizedBox(height: 8),
                              Text(
                                mobileText(context, '试试其他关键词，或开始新的工作。'),
                                textAlign: TextAlign.center,
                                style: TextStyle(
                                  color: brand.inkMuted,
                                  fontSize: 13,
                                  height: 1.5,
                                ),
                              ),
                              const SizedBox(height: 18),
                              FilledButton(
                                onPressed: () => Navigator.pop(
                                  context,
                                  const ConversationSearchSelection(
                                    newChat: true,
                                  ),
                                ),
                                style: FilledButton.styleFrom(
                                  shape: const StadiumBorder(),
                                ),
                                child: Text(mobileText(context, '新对话')),
                              ),
                            ],
                          ),
                        ),
                      ),
                    )
                  else if (rows.isNotEmpty)
                    SliverPadding(
                      padding: const EdgeInsets.fromLTRB(12, 8, 12, 16),
                      sliver: SliverList.builder(
                        itemCount: rows.length,
                        itemBuilder: (context, index) {
                          final row = rows[index];
                          return ListTile(
                            contentPadding: const EdgeInsets.symmetric(
                              horizontal: 8,
                            ),
                            minTileHeight: 52,
                            minVerticalPadding: 6,
                            minLeadingWidth: 22,
                            horizontalTitleGap: 10,
                            leading: Semantics(
                              label: row.chat
                                  ? null
                                  : mobileText(context, '任务'),
                              child: ConversationSourceIcon(
                                sourceIcon: row.sourceIcon,
                                color: brand.inkMuted,
                              ),
                            ),
                            title: Tooltip(
                              message: row.title,
                              excludeFromSemantics: true,
                              child: Text(
                                row.title,
                                maxLines: resultLines,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  color: brand.ink,
                                  fontSize: 14,
                                  height: 1.4,
                                  fontWeight: FontWeight.w400,
                                ),
                              ),
                            ),
                            subtitle: Text(
                              row.summary,
                              maxLines: resultLines,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                color: brand.inkMuted,
                                fontSize: 12,
                                height: 1.35,
                              ),
                            ),
                            onTap: () => Navigator.pop(context, row.selected),
                          );
                        },
                      ),
                    ),
                  if (!statusBeforeResults) syncStatus,
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 8, 12, 10),
              child: Row(
                children: [
                  Expanded(
                    child: ConversationInputSurface(
                      child: TextField(
                        key: const Key('conversation-search-input'),
                        controller: _text,
                        focusNode: _focus,
                        autofocus: true,
                        textInputAction: TextInputAction.search,
                        onChanged: (_) => setState(() {}),
                        decoration: InputDecoration(
                          hintText: mobileText(context, '搜索'),
                          filled: false,
                          border: InputBorder.none,
                          enabledBorder: InputBorder.none,
                          focusedBorder: InputBorder.none,
                          contentPadding: const EdgeInsets.symmetric(
                            horizontal: 14,
                            vertical: 12,
                          ),
                          prefixIcon: const Icon(
                            CupertinoIcons.search,
                            size: 21,
                          ),
                          suffixIcon: _text.text.isEmpty
                              ? null
                              : IconButton(
                                  tooltip: mobileText(context, '清空搜索'),
                                  onPressed: () =>
                                      setState(() => _text.clear()),
                                  icon: const Icon(
                                    CupertinoIcons.clear_circled_solid,
                                    size: 18,
                                  ),
                                ),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  IconButton(
                    tooltip: mobileText(context, '关闭'),
                    style: conversationCircleStyle(context),
                    onPressed: () => Navigator.pop(context),
                    icon: const Icon(CupertinoIcons.xmark, size: 23),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
