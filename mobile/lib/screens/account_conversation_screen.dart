import '../core/artifact_download.dart';
import '../ui/artifact_actions.dart';
import '../ui/mobile_outline_icon.dart';
import '../ui/mobile_display_preferences.dart';
import 'dart:async';

import 'package:flutter/material.dart';
import '../ui/local_history_actions.dart';
import 'package:flutter/services.dart';

import '../models/account_conversation.dart';
import '../core/soduwork_api.dart';
import '../state/account_transcript_sync.dart';
import '../state/mobile_scope.dart';
import '../state/mobile_state.dart';
import '../ui/mobile_theme.dart';
import '../ui/mobile_feedback_card.dart';
import '../ui/conversation_markdown.dart';
import '../ui/conversation_composer.dart';
import '../ui/open_work_conversation.dart';
import '../ui/personal_relay_sheet.dart';

class AccountConversationScreen extends StatefulWidget {
  final AccountConversation conversation;
  const AccountConversationScreen({super.key, required this.conversation});

  @override
  State<AccountConversationScreen> createState() =>
      _AccountConversationScreenState();
}

class _AccountConversationScreenState extends State<AccountConversationScreen>
    with WidgetsBindingObserver {
  final _transcript = AccountTranscriptSync();
  Timer? _timer;
  MobileState? _state;
  int? _scope;
  bool _foreground = true;
  bool _routeVisible = false;
  StreamSubscription<void>? _accountEvents;

  bool get _current =>
      mounted &&
      _state?.phase == MobilePhase.ready &&
      _state?.identityRevision == _scope &&
      (!widget.conversation.localReplica ||
          _state?.api.canReadHistoryDesktop(widget.conversation.sourceClientId) == true);

  @override
  void initState() {
    super.initState();
    final lifecycle = WidgetsBinding.instance.lifecycleState;
    _foreground = lifecycle == null || lifecycle == AppLifecycleState.resumed;
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = MobileScope.of(context);
    if (_state == null) {
      _state = state;
      _scope = state.identityRevision;
      _accountEvents = state.accountConversationEvents.listen((_) {
        unawaited(_load());
      });
    }
    final visible = ModalRoute.isCurrentOf(context) != false;
    if (_routeVisible == visible) return;
    _routeVisible = visible;
    if (visible) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) unawaited(_load());
      });
    } else {
      _timer?.cancel();
    }
  }

  bool _openingFile = false;
  Future<void> _openFile(HistoryInput file) async {
    if (_openingFile || !_canRefresh || file.file == null) return;
    setState(() => _openingFile = true);
    try {
      final bytes = await _state!.api.readPairedInput(widget.conversation.id, file.file!, file.after, file.limit);
      if (!mounted || !_canRefresh) return;
      await exportMobileFile(context, DownloadedArtifact(bytes: bytes, filename: file.name,
        contentType: 'application/octet-stream'), openOnDevice: true, stillCurrent: () => _current);
    } catch (_) {
      if (mounted && _current) {
        ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('原附件暂时无法打开，请确认来源电脑在线、文件仍在，再重试。')));
      }
    } finally {
      if (mounted) setState(() => _openingFile = false);
    }
  }

  bool get _canRefresh =>
      _current && _routeVisible && _foreground && !_transcript.inaccessible;

  void _schedule() {
    _timer?.cancel();
    if (_canRefresh) {
      _timer = Timer(const Duration(seconds: 5), () => unawaited(_load()));
    }
  }

  Future<void> _load() async {
    if (!_canRefresh || _transcript.loading) return;
    final future = _transcript.refresh(
      conversationId: widget.conversation.id,
      load: ({required after, required limit}) =>
          _state!.api.accountConversationMessages(
            widget.conversation.id,
            after: after,
            limit: limit,
          ),
      isCurrent: () => _current,
    );
    setState(() {});
    await future;
    if (mounted) {
      setState(() {});
      _schedule();
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = state == AppLifecycleState.resumed;
    if (_foreground) {
      unawaited(_load());
    } else {
      _timer?.cancel();
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _timer?.cancel();
    unawaited(_accountEvents?.cancel());
    _accountEvents = null;
    _transcript.clear();
    super.dispose();
  }

  Future<void> _continueConversation() async {
    if (!_current || _transcript.inaccessible) return;
    final source = _transcript.conversation ?? widget.conversation;
    final scope = _scope;
    final receipt = await showConversationComposer(
      context,
      branch: source.continuation,
    );
    if (!mounted || !_current || _scope != scope || receipt == null) return;
    final taskId = (receipt['taskId'] ?? '').toString();
    if (taskId.isEmpty) return;
    await openWorkConversation(context, taskId: taskId, title: '接续工作');
  }

  @override
  Widget build(BuildContext context) {
    MobileScope.of(context);
    final theme = context.soduWorkTheme;
    final current = _current;
    final row = _transcript.conversation ?? widget.conversation;
    final messages = current
        ? _transcript.messages
        : <AccountConversationMessage>[];
    final sourceLabel = current
        ? mobileText(
            context,
            '{0} · 自动同步的聊天记录',
            values: [
              row.sourceDeviceName.isEmpty ? '来源电脑' : row.sourceDeviceName,
            ],
          )
        : mobileText(context, '登录状态已变化，请返回后重新打开会话。');
    return Scaffold(
      appBar: AppBar(
        title: Tooltip(
          message: current ? row.displayTitle : mobileText(context, '会话已关闭'),
          child: Text(
            current ? row.displayTitle : mobileText(context, '会话已关闭'),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ),
        actions: [
          if (current && row.localReplica && !_state!.api.isDirectHistoryDesktop(row.sourceClientId))
            LocalHistoryActions(
              key: ValueKey(row.id),
              state: _state!,
              row: row,
              onApplied: () => Navigator.pop(context),
            ),
          IconButton(
            tooltip: mobileText(context, '更新聊天记录'),
            onPressed: current && !_transcript.loading ? _load : null,
            icon: const MobileOutlineIcon(Icons.refresh_rounded),
          ),
        ],
      ),
      body: SafeArea(
        child: Column(
          children: [
            if (_transcript.loading)
              const LinearProgressIndicator(minHeight: 2),
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 12, 20, 8),
              child: Row(
                children: [
                  MobileOutlineIcon(
                    Icons.devices_rounded,
                    size: 16,
                    color: theme.inkMuted,
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Tooltip(
                      message: sourceLabel,
                      child: Text(
                        sourceLabel,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 12, color: theme.inkMuted),
                      ),
                    ),
                  ),
                ],
              ),
            ),
            if (current && _transcript.error.isNotEmpty)
              ConstrainedBox(
                constraints: BoxConstraints(
                  maxHeight: MediaQuery.sizeOf(context).height * .3,
                ),
                child: SingleChildScrollView(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 8,
                  ),
                  child: MobileFeedbackCard(
                    message: _transcript.error,
                    isError: true,
                    action: !_transcript.inaccessible
                        ? TextButton(
                            onPressed: _load,
                            child: Text(mobileText(context, '重试')),
                          )
                        : null,
                  ),
                ),
              ),
            Expanded(
              child: messages.isEmpty
                  ? Center(
                      child: SingleChildScrollView(
                        padding: const EdgeInsets.all(24),
                        child: Text(
                          !current
                              ? mobileText(context, '请返回工作空间')
                              : _transcript.loading
                              ? mobileText(context, '正在同步聊天记录…')
                              : _transcript.inaccessible
                              ? mobileText(context, '会话暂不可访问')
                              : _transcript.error.isNotEmpty
                              ? mobileText(context, '会话暂时无法读取')
                              : mobileText(context, '尚无已同步的聊天内容'),
                          style: TextStyle(color: theme.inkMuted),
                          textAlign: TextAlign.center,
                        ),
                      ),
                    )
                  : ListView.builder(
                      key: const Key('account-transcript'),
                      padding: const EdgeInsets.fromLTRB(20, 16, 20, 24),
                      itemCount:
                          messages.length + (_transcript.hasMore ? 1 : 0),
                      itemBuilder: (context, index) {
                        if (index == messages.length) {
                          return TextButton(
                            onPressed: _transcript.loading ? null : _load,
                            child: Text(mobileText(context, '加载更多聊天记录')),
                          );
                        }
                        final message = messages[index];
                        final user = message.role == 'user';
                        return Align(
                          alignment: user
                              ? Alignment.centerRight
                              : Alignment.centerLeft,
                          child: Container(
                            key: ValueKey(message.id),
                            constraints: const BoxConstraints(maxWidth: 720),
                            padding: const EdgeInsets.all(16),
                            margin: EdgeInsets.only(
                              bottom: 16,
                              left: user ? 28 : 0,
                              right: user ? 0 : 12,
                            ),
                            decoration: BoxDecoration(
                              color: user ? theme.surfaceMuted : theme.surface,
                              borderRadius: BorderRadius.circular(18),
                            ),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  user
                                      ? mobileText(context, '你')
                                      : mobileText(context, '助手'),
                                  style: TextStyle(
                                    fontSize: 12,
                                    color: theme.inkMuted,
                                  ),
                                ),
                                const SizedBox(height: 8),
                                for (final file in message.attachments)
                                  TextButton.icon(
                                    onPressed: file.file != null && _canRefresh &&
                                        widget.conversation.localReplica &&
                                        _state!.api.isDirectHistoryDesktop(widget.conversation.sourceClientId) &&
                                        !_openingFile ? () => _openFile(file) : null,
                                    icon: const Icon(Icons.attach_file, size: 16),
                                    label: Text(file.name),
                                  ),
                                for (final plugin in message.plugins)
                                  Padding(
                                    padding: const EdgeInsets.only(bottom: 4),
                                    child: Text(
                                      [
                                        if (plugin['name'] case final name?
                                            when name.isNotEmpty)
                                          name
                                        else
                                          mobileText(context, '插件'),
                                        if (plugin['scopeLabel']
                                            case final scope?
                                            when scope.isNotEmpty)
                                          scope,
                                        if (plugin['version']
                                            case final version?
                                            when version.isNotEmpty)
                                          'v$version',
                                      ].join(' · '),
                                      style: TextStyle(
                                        color: theme.inkMuted,
                                        fontSize: 12,
                                      ),
                                    ),
                                  ),
                                if (user)
                                  Semantics(
                                    container: true,
                                    label: message.text,
                                    child: ExcludeSemantics(
                                      child: SelectableText(message.text),
                                    ),
                                  )
                                else
                                  Semantics(
                                    container: true,
                                    child: ConversationMarkdown(
                                      data: message.text,
                                    ),
                                  ),
                                Align(
                                  alignment: Alignment.centerRight,
                                  child: IconButton(
                                    tooltip: mobileText(context, '复制消息'),
                                    icon: const MobileOutlineIcon(
                                      Icons.copy_rounded,
                                      size: 16,
                                    ),
                                    onPressed: () async {
                                      await Clipboard.setData(
                                        ClipboardData(text: message.text),
                                      );
                                      if (context.mounted) {
                                        ScaffoldMessenger.of(
                                          context,
                                        ).showSnackBar(
                                          SnackBar(
                                            content: Text(
                                              mobileText(context, '已复制消息'),
                                            ),
                                          ),
                                        );
                                      }
                                    },
                                  ),
                                ),
                              ],
                            ),
                          ),
                        );
                      },
                    ),
            ),
            if (current && !_transcript.inaccessible)
              Padding(
                padding: const EdgeInsets.fromLTRB(20, 8, 20, 16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    if (row.canContinue && messages.isNotEmpty) ...[
                      FilledButton.icon(
                        style: FilledButton.styleFrom(
                          minimumSize: const Size(0, 48),
                          padding: const EdgeInsets.symmetric(
                            horizontal: 16,
                            vertical: 12,
                          ),
                        ),
                        onPressed: _transcript.loading
                            ? null
                            : () async {
                                await showPersonalRelaySheet(
                                  context,
                                  row.continuation,
                                );
                                if (_current) unawaited(_load());
                              },
                        icon: const MobileOutlineIcon(Icons.computer_rounded),
                        label: Text(
                          mobileText(context, '在本人 PC 原会话继续'),
                          textAlign: TextAlign.center,
                        ),
                      ),
                      const SizedBox(height: 10),
                    ],
                    OutlinedButton.icon(
                      style: OutlinedButton.styleFrom(
                        minimumSize: const Size(0, 48),
                        padding: const EdgeInsets.symmetric(
                          horizontal: 16,
                          vertical: 12,
                        ),
                      ),
                      onPressed:
                          row.canContinue &&
                              messages.isNotEmpty &&
                              !_transcript.loading
                          ? _continueConversation
                          : null,
                      icon: const MobileOutlineIcon(Icons.fork_right_rounded),
                      label: Text(
                        mobileText(context, '用这段聊天新建会话'),
                        textAlign: TextAlign.center,
                      ),
                    ),
                    const SizedBox(height: 10),
                    Text(
                      mobileText(context, '原会话继续使用原电脑；新会话可重新选择执行位置。'),
                      textAlign: TextAlign.center,
                      style: TextStyle(fontSize: 12, color: theme.inkMuted),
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
