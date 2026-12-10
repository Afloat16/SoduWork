import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:url_launcher/url_launcher.dart';

import '../ui/mobile_outline_icon.dart';
import '../core/artifact_download.dart';
import '../core/soduwork_api.dart';

import '../models/team_message.dart';
import '../state/mobile_scope.dart';
import '../state/mobile_state.dart';
import '../state/team_message_inbox.dart';
import '../state/notification_entries.dart';
import '../models/work_models.dart';
import 'approval_detail_screen.dart';
import '../ui/mobile_theme.dart';
import 'task_detail_screen.dart';
import '../ui/mobile_sheet.dart';
import '../ui/mobile_display_preferences.dart';

class NotificationsScreen extends StatefulWidget {
  const NotificationsScreen({super.key});
  static Future<void> show(BuildContext context) => showMobileSheet<void>(
    context,
    title: '消息通知',
    builder: (_, _) => const NotificationsScreen(),
  );

  @override
  State<NotificationsScreen> createState() => _NotificationsScreenState();
}

class _NotificationsScreenState extends State<NotificationsScreen> {
  TeamMessageFolder _folder = TeamMessageFolder.received;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(_refresh());
    });
  }

  Future<void> _refresh() async {
    final state = MobileScope.read(context);
    await Future.wait([
      state.teamMessages.refresh(_folder),
      if (_folder == TeamMessageFolder.received && state.phase == MobilePhase.ready)
        state.refreshAll(),
    ]);
  }

  void _select(TeamMessageFolder folder) {
    setState(() => _folder = folder);
    unawaited(_refresh());
  }

  Widget _approvalTile(
    BuildContext context,
    ApprovalItem item, {
    required bool first,
    required bool last,
  }) {
    final theme = context.soduWorkTheme;
    final pending = item.status == 'pending';
    final status = switch (item.status) {
      'pending' => '待确认',
      'approved' => '已通过',
      'rejected' => '已退回',
      _ => '已处理',
    };
    return _NotificationSurface(
      key: ValueKey('approval:${item.id}'),
      highlighted: pending,
      first: first,
      last: last,
      child: ListTile(
        contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
        horizontalTitleGap: 12,
        minLeadingWidth: 36,
        leading: _NotificationMark(
          icon: Icons.assignment_turned_in_outlined,
          highlighted: pending,
        ),
        title: Text(
          '${item.actionLabel} · $status',
          style: TextStyle(
            color: theme.ink,
            fontSize: 14,
            height: 1.4,
            fontWeight: FontWeight.w600,
          ),
        ),
        subtitle: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const SizedBox(height: 4),
            Text(
              item.task.title,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                color: theme.inkSecondary,
                fontSize: 13,
                height: 1.4,
              ),
            ),
            const SizedBox(height: 4),
            Text(
              _messageTime(
                item.createdAt > 0
                    ? DateTime.fromMillisecondsSinceEpoch(item.createdAt)
                    : null,
              ),
              style: TextStyle(fontSize: 12, color: theme.inkMuted),
            ),
          ],
        ),
        trailing: MobileOutlineIcon(
          Icons.chevron_right_rounded,
          size: 18,
          color: theme.inkMuted,
        ),
        onTap: () => showMobileSheet<void>(
          context,
          title: item.actionLabel,
          builder: (_, _) => ApprovalDetailScreen(approvalId: item.id),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final state = MobileScope.of(context);
    final inbox = state.teamMessages;
    final folder = inbox.folder(_folder);
    final messages = folder.messages;
    final sent = _folder == TeamMessageFolder.sent;
    final entries = notificationEntries(
      messages: messages,
      approvals: [...state.pendingApprovals, ...state.doneApprovals],
      sent: sent,
    );
    final errors = [
      if (!sent && state.refreshError.isNotEmpty) state.refreshError,
      if (folder.error.isNotEmpty) folder.error,
    ];
    final theme = context.soduWorkTheme;
    return Scaffold(
      appBar: MobileSheetScope.maybeOf(context) != null
          ? null
          : AppBar(
              title: Text(mobileText(context, '消息通知')),
              actions: [
                IconButton(
                  tooltip: mobileText(context, '刷新消息'),
                  onPressed: folder.loading ? null : _refresh,
                  icon: const MobileOutlineIcon(Icons.refresh_rounded),
                ),
              ],
            ),
      body: SafeArea(
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 6, 16, 14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.center,
                children: [
                  Text(
                    state.pendingApprovals.isNotEmpty
                        ? '${inbox.unreadCount ?? '—'} 条未读消息 · ${state.pendingApprovals.length} 项待确认'
                        : inbox.unreadCount == null
                        ? mobileText(context, '与电脑同步你的私有收件箱')
                        : mobileText(
                            context,
                            "{0} 条未读 · 与电脑同步",
                            values: [inbox.unreadCount],
                          ),
                    textAlign: TextAlign.center,
                    style: TextStyle(color: theme.inkMuted, fontSize: 12),
                  ),
                  const SizedBox(height: 10),
                  SegmentedButton<TeamMessageFolder>(
                    expandedInsets: EdgeInsets.zero,
                    showSelectedIcon: false,
                    style: ButtonStyle(
                      minimumSize: const WidgetStatePropertyAll(Size(0, 44)),
                      padding: const WidgetStatePropertyAll(
                        EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                      ),
                      side: WidgetStatePropertyAll(
                        BorderSide(color: theme.line.withValues(alpha: 0.8)),
                      ),
                      backgroundColor: WidgetStateProperty.resolveWith(
                        (states) => states.contains(WidgetState.selected)
                            ? theme.surfaceMuted
                            : theme.surface,
                      ),
                      foregroundColor: WidgetStateProperty.resolveWith(
                        (states) => states.contains(WidgetState.selected)
                            ? theme.ink
                            : theme.inkSecondary,
                      ),
                      textStyle: WidgetStatePropertyAll(
                        Theme.of(context).textTheme.labelLarge?.copyWith(
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      iconSize: const WidgetStatePropertyAll(18),
                      shape: WidgetStatePropertyAll(
                        RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(12),
                        ),
                      ),
                    ),
                    segments: [
                      ButtonSegment(
                        value: TeamMessageFolder.received,
                        label: Text(mobileText(context, '收到的')),
                        icon: Icon(Icons.inbox_outlined),
                      ),
                      ButtonSegment(
                        value: TeamMessageFolder.sent,
                        label: Text(mobileText(context, '已发送')),
                        icon: Icon(Icons.outbox_outlined),
                      ),
                    ],
                    selected: {_folder},
                    onSelectionChanged: (items) => _select(items.single),
                  ),
                ],
              ),
            ),
            SizedBox(
              height: 2,
              child: folder.loading || (!sent && state.syncing)
                  ? const LinearProgressIndicator(minHeight: 2)
                  : null,
            ),
            Expanded(
              child: RefreshIndicator(
                onRefresh: _refresh,
                child: ListView.builder(
                  controller: MobileSheetScope.maybeOf(
                    context,
                  )?.scrollController,
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: const EdgeInsets.fromLTRB(16, 0, 16, 28),
                  itemCount:
                      errors.length +
                      (entries.isEmpty
                          ? (errors.isEmpty ? 1 : 0)
                          : entries.length + (folder.hasMore ? 1 : 0)),
                  itemBuilder: (context, listIndex) {
                    if (listIndex < errors.length) {
                      return Padding(
                        padding: const EdgeInsets.only(bottom: 12),
                        child: _NotificationError(
                          message: errors[listIndex],
                          onRetry: _refresh,
                        ),
                      );
                    }
                    final index = listIndex - errors.length;
                    if (entries.isEmpty) {
                      return Padding(
                        padding: const EdgeInsets.symmetric(
                          vertical: 56,
                          horizontal: 20,
                        ),
                        child: Column(
                          children: [
                            Container(
                              width: 48,
                              height: 48,
                              decoration: BoxDecoration(
                                color: theme.surfaceMuted,
                                borderRadius: BorderRadius.circular(14),
                              ),
                              child: MobileOutlineIcon(
                                sent
                                    ? Icons.outbox_outlined
                                    : Icons.notifications_none_rounded,
                                size: 24,
                                color: theme.inkSecondary,
                              ),
                            ),
                            const SizedBox(height: 14),
                            Text(
                              mobileText(
                                context,
                                folder.loading
                                    ? '正在获取消息…'
                                    : sent
                                    ? '还没有发出的消息'
                                    : '暂时没有消息',
                              ),
                              textAlign: TextAlign.center,
                              style: TextStyle(
                                color: theme.ink,
                                fontSize: 15,
                                height: 1.4,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                            const SizedBox(height: 8),
                            Text(
                              mobileText(context, '同事留言和工作交办会保存在这里。'),
                              style: TextStyle(
                                color: theme.inkMuted,
                                fontSize: 13,
                                height: 1.5,
                              ),
                              textAlign: TextAlign.center,
                            ),
                          ],
                        ),
                      );
                    }
                    if (index == entries.length) {
                      return TextButton(
                        onPressed: folder.loading
                            ? null
                            : () => inbox.loadMore(_folder),
                        child: Text(mobileText(context, '加载更早消息')),
                      );
                    }
                    final entry = entries[index];
                    if (entry.approval != null) {
                      return _approvalTile(
                        context,
                        entry.approval!,
                        first: index == 0,
                        last: index == entries.length - 1,
                      );
                    }
                    final message = entry.message!;
                    final unread = !sent && message.isUnread;
                    final correspondent = sent
                        ? mobileText(
                            context,
                            '发给 {0}',
                            values: [message.displayRecipient],
                          )
                        : message.displaySender;
                    return _NotificationSurface(
                      highlighted: unread,
                      first: index == 0,
                      last: index == entries.length - 1,
                      child: ListTile(
                        contentPadding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 6,
                        ),
                        horizontalTitleGap: 12,
                        minLeadingWidth: 36,
                        leading: _NotificationMark(
                          icon: message.isTaskAssignment
                              ? Icons.assignment_outlined
                              : Icons.chat_bubble_outline_rounded,
                          highlighted: unread,
                        ),
                        title: Row(
                          children: [
                            Expanded(
                              child: Tooltip(
                                message: correspondent,
                                excludeFromSemantics: true,
                                child: Text(
                                  correspondent,
                                  maxLines: 2,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    color: theme.ink,
                                    fontSize: 14,
                                    height: 1.4,
                                    fontWeight: unread
                                        ? FontWeight.w700
                                        : FontWeight.w500,
                                  ),
                                ),
                              ),
                            ),
                            if (unread) ...[
                              const SizedBox(width: 8),
                              Semantics(
                                label: '未读',
                                child: Container(
                                  width: 8,
                                  height: 8,
                                  decoration: BoxDecoration(
                                    color: theme.ink,
                                    shape: BoxShape.circle,
                                  ),
                                ),
                              ),
                            ],
                          ],
                        ),
                        subtitle: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            const SizedBox(height: 4),
                            Text(
                              message.previewText,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                color: theme.inkSecondary,
                                fontSize: 13,
                                height: 1.4,
                              ),
                            ),
                            const SizedBox(height: 4),
                            Text(
                              '${_messageTime(message.createdAt)}${sent ? ' · ${_receipt(message)}' : ''}',
                              style: TextStyle(
                                fontSize: 12,
                                color: theme.inkMuted,
                              ),
                            ),
                          ],
                        ),
                        onTap: () => showMobileSheet<void>(
                          context,
                          title: '消息详情',
                          builder: (_, _) => _MessageDetail(
                            id: message.id,
                            folder: _folder,
                            identity: state.identityRevision,
                          ),
                        ),
                      ),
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

class _NotificationError extends StatelessWidget {
  final String message;
  final VoidCallback onRetry;

  const _NotificationError({required this.message, required this.onRetry});

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    return Container(
      padding: const EdgeInsets.fromLTRB(14, 14, 14, 6),
      decoration: BoxDecoration(
        color: theme.primarySoft,
        borderRadius: BorderRadius.circular(14),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              MobileOutlineIcon(Icons.info_outline_rounded, size: 18, color: theme.primary),
              const SizedBox(width: 9),
              Expanded(
                child: SelectableText(
                  message,
                  style: TextStyle(
                    color: theme.inkSecondary,
                    fontSize: 13,
                    height: 1.5,
                  ),
                ),
              ),
            ],
          ),
          Padding(
            padding: const EdgeInsetsDirectional.only(start: 21, top: 4),
            child: TextButton(
              onPressed: onRetry,
              style: TextButton.styleFrom(
                minimumSize: const Size(0, 44),
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 8),
                foregroundColor: theme.primary,
              ),
              child: Text(mobileText(context, '重试')),
            ),
          ),
        ],
      ),
    );
  }
}

class _NotificationSurface extends StatelessWidget {
  final bool highlighted;
  final bool first;
  final bool last;
  final Widget child;

  const _NotificationSurface({
    super.key,
    required this.highlighted,
    required this.first,
    required this.last,
    required this.child,
  });

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    return Container(
      decoration: BoxDecoration(
        color: theme.line.withValues(alpha: 0.8),
        borderRadius: BorderRadius.vertical(
          top: first ? const Radius.circular(16) : Radius.zero,
          bottom: last ? const Radius.circular(16) : Radius.zero,
        ),
      ),
      padding: EdgeInsets.fromLTRB(1, first ? 1 : 0, 1, last ? 1 : 0),
      child: Material(
        color: highlighted
            ? Color.alphaBlend(
                theme.surfaceMuted.withValues(alpha: 0.35),
                theme.surface,
              )
            : theme.surface,
        borderRadius: BorderRadius.vertical(
          top: first ? const Radius.circular(15) : Radius.zero,
          bottom: last ? const Radius.circular(15) : Radius.zero,
        ),
        clipBehavior: Clip.antiAlias,
        child: Column(
          children: [
            child,
            if (!last)
              Padding(
                padding: const EdgeInsets.only(left: 60, right: 12),
                child: Divider(
                  height: 1,
                  thickness: 0.5,
                  color: theme.line.withValues(alpha: 0.65),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class _NotificationMark extends StatelessWidget {
  final IconData icon;
  final bool highlighted;

  const _NotificationMark({required this.icon, required this.highlighted});

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    return Container(
      width: 36,
      height: 36,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: theme.surfaceMuted,
        borderRadius: BorderRadius.circular(10),
      ),
      child: MobileOutlineIcon(
        icon,
        color: highlighted ? theme.ink : theme.inkSecondary,
        size: 19,
      ),
    );
  }
}

class _MessageDetail extends StatefulWidget {
  final String id;
  final TeamMessageFolder folder;
  final int identity;
  const _MessageDetail({
    required this.id,
    required this.folder,
    required this.identity,
  });
  @override
  State<_MessageDetail> createState() => _MessageDetailState();
}

class _MessageDetailState extends State<_MessageDetail> {
  String _openingAttachment = '';
  final _attachmentErrors = <String, String>{};

  bool _current(MobileState state) =>
      mounted &&
      state.identityRevision == widget.identity &&
      state.phase == MobilePhase.ready;

  Future<void> _openAttachment(String id) async {
    final state = MobileScope.read(context);
    if (!_current(state) || _openingAttachment.isNotEmpty) return;
    final message = state.teamMessages.folder(widget.folder).find(widget.id);
    if (id.isEmpty ||
        message == null ||
        message.attachments.where((file) => file['id'] == id).length != 1) {
      return;
    }
    setState(() {
      _openingAttachment = id;
      _attachmentErrors.remove(id);
    });
    try {
      final uri = await ArtifactDownloader(
        state.api,
      ).messageAttachmentAccess(id);
      if (!_current(state)) return;
      final latest = state.teamMessages.folder(widget.folder).find(widget.id);
      if (latest == null ||
          !latest.attachments.any((file) => file['id'] == id)) {
        throw const ApiFailure('消息附件已变化，请刷新后重试。');
      }
      if (!await launchUrl(uri, mode: LaunchMode.externalApplication)) {
        throw const ApiFailure('无法打开附件，请重试或在浏览器中下载。');
      }
    } catch (error) {
      if (_current(state)) {
        setState(
          () => _attachmentErrors[id] = error is ApiFailure
              ? error.message
              : '附件暂时无法打开，请重试。',
        );
      }
    } finally {
      if (_current(state)) setState(() => _openingAttachment = '');
    }
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final state = MobileScope.read(context);
      if (widget.folder == TeamMessageFolder.received &&
          state.identityRevision == widget.identity &&
          state.phase == MobilePhase.ready) {
        unawaited(state.teamMessages.markRead(widget.id));
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final state = MobileScope.of(context);
    final current =
        state.identityRevision == widget.identity &&
        state.phase == MobilePhase.ready;
    final inbox = state.teamMessages;
    final message = current
        ? inbox.folder(widget.folder).find(widget.id)
        : null;
    final sent = widget.folder == TeamMessageFolder.sent;
    final theme = context.soduWorkTheme;
    return Scaffold(
      appBar: MobileSheetScope.maybeOf(context) != null
          ? null
          : AppBar(title: Text(mobileText(context, '消息详情'))),
      body: message == null
          ? Center(child: Text(mobileText(context, '消息已关闭，请返回后刷新。')))
          : ListView(
              controller: MobileSheetScope.maybeOf(context)?.scrollController,
              padding: const EdgeInsets.all(16),
              children: [
                Container(
                  padding: const EdgeInsets.all(16),
                  decoration: BoxDecoration(
                    color: theme.surface,
                    borderRadius: BorderRadius.circular(16),
                    border: Border.all(
                      color: theme.line.withValues(alpha: 0.8),
                    ),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          _NotificationMark(
                            icon: message.isTaskAssignment
                                ? Icons.assignment_outlined
                                : Icons.chat_bubble_outline_rounded,
                            highlighted: false,
                          ),
                          const SizedBox(width: 12),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  sent
                                      ? mobileText(
                                          context,
                                          "发给 {0}",
                                          values: [message.displayRecipient],
                                        )
                                      : message.displaySender,
                                  style: TextStyle(
                                    color: theme.ink,
                                    fontSize: 15,
                                    height: 1.4,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                                const SizedBox(height: 2),
                                Text(
                                  _messageTime(message.createdAt),
                                  style: TextStyle(
                                    color: theme.inkMuted,
                                    fontSize: 12,
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                      Padding(
                        padding: const EdgeInsets.symmetric(vertical: 14),
                        child: Divider(
                          height: 1,
                          thickness: 0.5,
                          color: theme.line.withValues(alpha: 0.65),
                        ),
                      ),
                      SelectableText(
                        message.text.isEmpty
                            ? message.previewText
                            : message.text,
                        style: TextStyle(
                          color: theme.ink,
                          fontSize: 15,
                          height: 1.65,
                        ),
                      ),
                    ],
                  ),
                ),
                if (message.attachments.isNotEmpty) ...[
                  const SizedBox(height: 16),
                  Text(
                    mobileText(
                      context,
                      "附件（{0}）",
                      values: [message.attachments.length],
                    ),
                    style: TextStyle(
                      color: theme.inkMuted,
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 8),
                  for (final file in message.attachments)
                    _NotificationSurface(
                      highlighted: false,
                      first: identical(file, message.attachments.first),
                      last: identical(file, message.attachments.last),
                      child: ListTile(
                        contentPadding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 4,
                        ),
                        minTileHeight: 64,
                        horizontalTitleGap: 12,
                        leading: const _NotificationMark(
                          icon: Icons.attach_file_rounded,
                          highlighted: false,
                        ),
                        title: Text(
                          (file['name'] ?? file['filename'] ?? '附件').toString(),
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            color: theme.ink,
                            fontSize: 14,
                            height: 1.4,
                            fontWeight: FontWeight.w500,
                          ),
                        ),
                        subtitle: Text(
                          _attachmentErrors[file['id']] ??
                              (_openingAttachment == file['id']
                                  ? '正在打开…'
                                  : file['id'] is! String ||
                                        (file['id'] as String).isEmpty
                                  ? '附件信息不完整，请刷新消息'
                                  : '点击查看或下载'),
                          style: TextStyle(
                            color: _attachmentErrors.containsKey(file['id'])
                                ? Theme.of(context).colorScheme.error
                                : theme.inkMuted,
                            fontSize: 12,
                            height: 1.4,
                          ),
                        ),
                        trailing: _openingAttachment == file['id']
                            ? const SizedBox(
                                width: 20,
                                height: 20,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : MobileOutlineIcon(
                                Icons.open_in_new_rounded,
                                size: 18,
                                color: theme.inkSecondary,
                              ),
                        onTap:
                            _openingAttachment.isNotEmpty ||
                                file['id'] is! String ||
                                (file['id'] as String).isEmpty
                            ? null
                            : () => _openAttachment(file['id'] as String),
                      ),
                    ),
                ],
                const SizedBox(height: 16),
                if (!sent && inbox.readError(widget.id).isNotEmpty)
                  _NotificationError(
                    message: inbox.readError(widget.id),
                    onRetry: () => inbox.markRead(widget.id),
                  ),
                if (!sent && inbox.isReading(widget.id))
                  const LinearProgressIndicator(),
                const SizedBox(height: 12),
                Text(
                  sent
                      ? _receipt(message)
                      : message.isUnread
                      ? mobileText(context, '已读状态尚未确认')
                      : mobileText(context, '已读，电脑端将同步此状态'),
                  style: TextStyle(
                    color: theme.inkMuted,
                    fontSize: 12,
                    height: 1.4,
                  ),
                ),
                const SizedBox(height: 16),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    OutlinedButton.icon(
                      style: OutlinedButton.styleFrom(
                        minimumSize: const Size(0, 44),
                        foregroundColor: theme.ink,
                        side: BorderSide(
                          color: theme.line.withValues(alpha: 0.8),
                        ),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(12),
                        ),
                      ),
                      onPressed: () async {
                        await Clipboard.setData(
                          ClipboardData(text: message.text),
                        );
                        if (context.mounted) {
                          ScaffoldMessenger.of(context).showSnackBar(
                            SnackBar(
                              content: Text(mobileText(context, '已复制消息')),
                            ),
                          );
                        }
                      },
                      icon: const MobileOutlineIcon(Icons.copy_rounded, size: 18),
                      label: Text(mobileText(context, '复制消息')),
                    ),
                    if (message.taskId.isNotEmpty)
                      FilledButton.icon(
                        style: FilledButton.styleFrom(
                          minimumSize: const Size(0, 44),
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(12),
                          ),
                        ),
                        onPressed: () => Navigator.of(context).push(
                          MaterialPageRoute(
                            builder: (_) => Theme(
                              data: Theme.of(context),
                              child: TaskDetailScreen(taskId: message.taskId),
                            ),
                          ),
                        ),
                        icon: const MobileOutlineIcon(Icons.open_in_new_rounded, size: 18),
                        label: Text(mobileText(context, '查看关联工作')),
                      ),
                  ],
                ),
              ],
            ),
    );
  }
}

String _receipt(TeamMessage message) =>
    message.readAt != null || message.status == 'read'
    ? '已读'
    : message.deliveredAt != null || message.status == 'delivered'
    ? '已送达'
    : '已保存，等待接收';

String _messageTime(DateTime? value) {
  if (value == null) return '时间待同步';
  final time = value.toLocal();
  String two(int n) => n.toString().padLeft(2, '0');
  return '${time.month}/${time.day} ${two(time.hour)}:${two(time.minute)}';
}
