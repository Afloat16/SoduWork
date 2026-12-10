import '../ui/mobile_outline_icon.dart';
import '../ui/mobile_display_preferences.dart';
import 'dart:async';

import 'package:flutter/material.dart';
import '../ui/mobile_confirmation.dart';
import '../ui/library_actions.dart';
import '../ui/artifact_actions.dart';

import '../core/soduwork_api.dart';
import '../models/work_models.dart';
import '../state/mobile_scope.dart';
import '../state/mobile_state.dart';
import '../ui/requirement_assignment_sheet.dart';
import '../ui/task_forms.dart';
import '../ui/task_lifecycle.dart';
import '../ui/workflow_recovery_card.dart';
import '../ui/task_execution_pulse.dart';
import '../ui/work_widgets.dart';
import '../ui/task_detail_sections.dart';
import '../ui/automation_editor.dart';
import '../ui/automation_chat.dart';
import '../ui/requirement_capabilities.dart';
import '../ui/requirement_acceptance_card.dart';
import '../ui/requirement_review_conversation_button.dart';
import '../ui/requirement_rework_card.dart';

class TaskDetailScreen extends StatefulWidget {
  final String taskId;

  final int? listIdentity;

  const TaskDetailScreen({super.key, required this.taskId, this.listIdentity});

  @override
  State<TaskDetailScreen> createState() => _TaskDetailScreenState();
}

class _TaskDetailScreenState extends State<TaskDetailScreen>
    with WidgetsBindingObserver {
  WorkTask? _task;
  ({String title, String stage})? _listHeading;
  Map<String, dynamic> _trace = const {};
  Map<String, dynamic> _delivery = const {};
  bool _loading = true;
  bool _busy = false;
  String _error = '';
  AiExecutionStatus? _execution;
  Timer? _poller;
  bool _refreshing = false;
  AppLifecycleState? _lifecycle;
  bool _routeVisible = true;
  bool _reloadPending = false;
  MobileState? _source;
  int? _identity;
  StreamSubscription<Set<String>?>? _changes;
  DateTime? _lastDeepSync;
  String _statusToken = '';

  @override
  void initState() {
    super.initState();
    _lifecycle = WidgetsBinding.instance.lifecycleState;
    WidgetsBinding.instance.addObserver(this);
  }

  bool get _sameAccount =>
      mounted && _source != null && _source!.identityRevision == _identity;

  bool get _appFocused =>
      _lifecycle == null || _lifecycle == AppLifecycleState.resumed;

  // A visible browser window can lose focus to the embedded conversation.
  bool get _appVisible =>
      _appFocused || _lifecycle == AppLifecycleState.inactive;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = MobileScope.of(context);
    _routeVisible = ModalRoute.isCurrentOf(context) != false;
    if (_source == null) {
      _source = state;
      _identity = state.identityRevision;
      // Only reuse the heading already visible in this account's list.
      if (widget.listIdentity == _identity) {
        final listed = state.findTask(widget.taskId);
        if (listed != null) {
          _listHeading = (title: listed.title, stage: listed.boardStage);
        }
      }
      _reloadPending = true;
      _changes = state.requirementChanges.listen((ids) {
        if (!_sameAccount || (ids != null && !ids.contains(widget.taskId))) {
          return;
        }
        _reloadPending = true;
        _refreshIfVisible();
      });
    } else if (!identical(state, _source) || !_sameAccount) {
      _identity = null;
      _listHeading = null;
      _changes?.cancel();
      _poller?.cancel();
      _task = null;
      _trace = _delivery = const {};
      _execution = null;
      _loading = _reloadPending = false;
      _error = '账号已切换，请关闭后重新打开需求。';
      return;
    }
    _syncPolling();
    if (_reloadPending && _routeVisible && _appVisible) {
      WidgetsBinding.instance.addPostFrameCallback((_) => _refreshIfVisible());
    }
  }

  void _refreshIfVisible() {
    if (!_reloadPending ||
        !_sameAccount ||
        !_routeVisible ||
        !_appVisible ||
        _refreshing) {
      return;
    }
    unawaited(_load(silent: _task != null, forceDeep: true));
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final wasVisible = _appVisible;
    _lifecycle = state;
    if (!wasVisible && _appVisible) {
      _reloadPending = true;
      _refreshIfVisible();
    }
    _syncPolling();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _changes?.cancel();
    _poller?.cancel();
    super.dispose();
  }

  void _syncPolling() {
    final task = _task;
    final shouldPoll =
        _sameAccount &&
        _routeVisible &&
        _appFocused &&
        task != null &&
        task.canViewExecution != false &&
        task.isAi &&
        task.isOpen &&
        _execution?.done != true &&
        _execution?.stalled != true;
    if (!shouldPoll) {
      _poller?.cancel();
      _poller = null;
      return;
    }
    if (_poller?.isActive == true) return;
    _poller = Timer.periodic(
      const Duration(seconds: 5),
      (_) => _load(silent: true),
    );
  }

  Future<void> _load({bool silent = false, bool forceDeep = false}) async {
    if (!_sameAccount) return;
    if (_refreshing) {
      if (!silent) _reloadPending = true;
      return;
    }
    _reloadPending = false;
    _refreshing = true;
    if (!silent) {
      setState(() {
        _loading = true;
        _error = '';
      });
    }
    final state = MobileScope.read(context);
    bool lostAccess = false;

    Future<WorkTask> readTask() async {
      try {
        return await state.loadTask(widget.taskId);
      } on ApiFailure catch (error) {
        lostAccess = const {401, 403, 404}.contains(error.status);
        rethrow;
      }
    }

    try {
      Future<Map<String, dynamic>> loadDelivery(bool enabled) async {
        if (!enabled) return const {};
        try {
          return await state.api.taskDelivery(widget.taskId);
        } catch (_) {
          // A missing/temporarily unreachable delivery endpoint must never
          // prevent the task and its trace from rendering on mobile.
          return const {};
        }
      }

      AiExecutionStatus? status;
      final previousTask = _task;
      if (silent &&
          !forceDeep &&
          previousTask?.isAi == true &&
          previousTask?.canViewExecution != false) {
        try {
          status = await state.loadAiStatus(widget.taskId);
        } on ApiFailure catch (error) {
          // The actor may still have access to a fixed review after losing
          // access to execution. Re-read the authoritative task projection.
          if (!const {401, 403, 404}.contains(error.status)) rethrow;
        }
      }
      if (status != null) {
        if (!_sameAccount) return;
        final now = DateTime.now();
        final statusChanged = status.refreshToken != _statusToken;
        final deepSyncDue =
            _lastDeepSync == null ||
            now.difference(_lastDeepSync!) >= const Duration(seconds: 15);
        final reachedBoundary = status.done || status.stalled;
        if (!statusChanged && !deepSyncDue && !reachedBoundary) {
          setState(() => _execution = status);
          _syncPolling();
          return;
        }
      }

      final task = await readTask();
      if (!_sameAccount) return;
      // Render the authorized task as soon as the Hub returns it. Trace and
      // delivery can complete later, especially on a mobile connection.
      setState(() {
        _task = task;
        _listHeading = null;
        _error = '';
        if (task.canViewExecution == false) {
          _trace = _delivery = const {};
          _execution = null;
        }
      });
      Map<String, dynamic> trace = const {}, delivery = const {};
      if (task.canViewExecution != false) {
        final details = await Future.wait<dynamic>([
          state.loadTaskTrace(widget.taskId),
          task.isAi && status == null
              ? state.loadAiStatus(widget.taskId)
              : Future<AiExecutionStatus?>.value(task.isAi ? status : null),
          loadDelivery(task.isAi),
        ]);
        if (!_sameAccount) return;
        trace = details[0] as Map<String, dynamic>;
        status = details[1] as AiExecutionStatus?;
        delivery = details[2] as Map<String, dynamic>;
      } else {
        status = null;
      }
      setState(() {
        _trace = trace;
        _delivery = delivery;
        _execution = status;
        _lastDeepSync = DateTime.now();
        _statusToken = status?.refreshToken ?? '';
        _error = '';
      });
      _syncPolling();
    } on ApiFailure catch (error) {
      if (_sameAccount && lostAccess) {
        setState(() {
          _task = null;
          _trace = _delivery = const {};
          _execution = null;
          _error = error.message;
        });
        _syncPolling();
      } else if (_sameAccount && (!silent || _task == null)) {
        setState(() => _error = error.message);
      }
    } finally {
      _refreshing = false;
      if (_sameAccount && !silent) {
        setState(() {
          _listHeading = null;
          _loading = false;
        });
      }
      _refreshIfVisible();
    }
  }

  Future<void> _setStatus(String status) async {
    final task = _task;
    if (task == null || _busy || !_sameAccount) return;
    setState(() => _busy = true);
    try {
      final state = MobileScope.read(context);
      if (status == 'done') {
        await state.api.submitTaskReview(task.id, '');
        await state.refreshAll();
      } else {
        await state.setTaskStatus(task, status);
      }
      await _load();
    } on ApiFailure catch (error) {
      if (!_sameAccount) return;
      _toast(error.message);
      if (status == 'done' && error.status == 409) {
        _reloadPending = true;
        await _load(forceDeep: true);
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _addProgress() async {
    final task = _task;
    if (task == null) return;
    final state = MobileScope.read(context);
    final controller = TextEditingController();
    final value = await showModalBottomSheet<String>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      builder: (context) {
        final bottom = MediaQuery.viewInsetsOf(context).bottom;
        return SingleChildScrollView(
          padding: EdgeInsets.fromLTRB(16, 4, 16, 16 + bottom),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                mobileText(context, '\u8bb0\u5f55\u8fdb\u5c55'),
                style: Theme.of(context).textTheme.titleMedium?.copyWith(
                  fontSize: 17,
                  height: 1.4,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(height: 14),
              TextField(
                controller: controller,
                autofocus: true,
                minLines: 3,
                maxLines: 6,
                decoration: InputDecoration(
                  hintText: mobileText(
                    context,
                    '\u4eca\u5929\u63a8\u8fdb\u4e86\u4ec0\u4e48\uff0c\u8fd8\u6709\u4ec0\u4e48\u963b\u585e\u2026',
                  ),
                ),
              ),
              const SizedBox(height: 14),
              SizedBox(
                width: double.infinity,
                child: FilledButton(
                  onPressed: () =>
                      Navigator.of(context).pop(controller.text.trim()),
                  child: Text(mobileText(context, '\u4fdd\u5b58\u8fdb\u5c55')),
                ),
              ),
            ],
          ),
        );
      },
    );
    controller.dispose();
    if (value == null || value.isEmpty) return;
    setState(() => _busy = true);
    try {
      await state.addProgress(task, value);
      await _load();
    } on ApiFailure catch (error) {
      if (mounted) _toast(error.message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _arrange({bool teammate = false}) async {
    final task = _task;
    if (task == null || !task.canArrange || _busy) return;
    final accepted = await showModalBottomSheet<bool>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      showDragHandle: true,
      builder: (_) =>
          RequirementAssignmentSheet(task: task, teammateFirst: teammate),
    );
    if (!mounted) return;
    await _load(forceDeep: true);
    if (mounted && accepted == true) {
      _toast(teammate ? '需求已转交' : '需求已安排，进展会自动更新');
    }
  }

  Future<void> _moveToReady() async {
    final task = _task;
    if (task == null ||
        _busy ||
        !task.canTriage ||
        !const {'intake', 'clarifying'}.contains(task.boardStage)) {
      return;
    }
    final state = MobileScope.read(context);
    final identity = state.identityRevision;
    bool current() => mounted && state.identityRevision == identity;
    setState(() => _busy = true);
    try {
      await state.api.patchTask(task.id, {
        'requirementVersion': task.requirementVersion,
        'triageStage': 'ready',
      });
      if (!current()) return;
      await _load(forceDeep: true);
    } on ApiFailure catch (error) {
      if (current()) {
        _toast(
          error.isNetwork || error.status >= 500
              ? '更新结果尚未确认，请刷新需求核对。'
              : error.message,
        );
      }
    } finally {
      if (current()) setState(() => _busy = false);
    }
  }

  Future<void> _edit() async {
    final task = _task;
    if (task == null || !task.canEditRequirement || _busy) return;
    final changed = await showModalBottomSheet<bool>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      showDragHandle: true,
      builder: (_) => RequirementEditSheet(task: task),
    );
    if (changed == true && mounted) await _load(forceDeep: true);
  }

  Future<void> _openRequirementAutomation() async {
    final state = _source;
    if (!_sameAccount || state == null || _busy) return;
    final identity = state.identityRevision;
    bool current() =>
        mounted && _sameAccount && state.identityRevision == identity;
    setState(() => _busy = true);
    try {
      final task = WorkTask.fromJson(await state.api.taskData(widget.taskId));
      if (!mounted || !current()) return;
      if (!task.canManageRequirementAutomation ||
          (task.archived && task.automationScheduleId.isEmpty)) {
        throw const ApiFailure('当前账号无法管理此需求的自动化。');
      }
      if (task.automationScheduleId.isEmpty) {
        await showAutomationChat(context, source: task);
      } else {
        final schedules = await state.api.automations();
        if (!mounted || !current()) return;
        final linked = schedules.firstWhere(
          (item) => item.id == task.automationScheduleId,
          orElse: () => throw const ApiFailure('关联的自动化已不可用。'),
        );
        await showAutomationEditor(context, schedule: linked);
      }
    } on ApiFailure catch (error) {
      if (current()) _toast(error.message);
    } finally {
      if (current()) {
        setState(() => _busy = false);
        await _load(forceDeep: true);
      }
    }
  }

  Future<void> _maintain() async {
    final task = _task;
    if (task == null || _busy) return;
    final restore = task.boardStage == 'closed';
    final state = MobileScope.read(context);
    final identity = state.identityRevision;
    bool current() =>
        mounted &&
        state.identityRevision == identity &&
        widget.taskId == task.id;
    final confirmed = await showMobileConfirmation(
      context: context,
      title: restore
          ? mobileText(context, '恢复需求？')
          : mobileText(context, '归档需求？'),
      message: restore
          ? mobileText(context, '恢复后回到需求池；已取消的需求回到待开始。')
          : mobileText(context, '归档后保留记录和成果，可以随时恢复。'),
      confirmLabel: restore
          ? mobileText(context, '恢复')
          : mobileText(context, '归档'),
    );
    if (confirmed != true || !current()) return;
    setState(() => _busy = true);
    try {
      final raw = await state.api.taskData(task.id);
      if (!current()) return;
      final latest = WorkTask.fromJson(raw);
      final permission = requirementMaintenance(latest, raw);
      if (!permission.enabled || (latest.boardStage == 'closed') != restore) {
        throw ApiFailure(
          permission.reason.isNotEmpty ? permission.reason : '需求状态已变化，请刷新后重试。',
        );
      }
      await state.api.patchTask(task.id, {
        'archivedAt': restore ? null : DateTime.now().millisecondsSinceEpoch,
        if (restore && latest.status == 'cancel') 'status': 'todo',
        'requirementVersion': latest.requirementVersion,
      });
      if (!current()) return;
      await state.refreshAll();
      if (!current()) return;
      await _load(forceDeep: true);
      if (current()) _toast(restore ? '需求已恢复' : '需求已归档');
    } on ApiFailure catch (e) {
      if (current()) _toast(e.message);
    } finally {
      if (current()) {
        setState(() => _busy = false);
      }
    }
  }

  void _toast(String message) {
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(message)));
  }

  bool get _isAutomated {
    final execution = jsonMap(_trace['execution']);
    final authority = (execution['authority'] ?? _trace['authority'] ?? '')
        .toString();
    return _task?.isAi == true ||
        jsonList(_trace['runs']).isNotEmpty ||
        jsonList(_trace['deployments']).isNotEmpty ||
        jsonMap(_trace['ai']).isNotEmpty ||
        (authority.isNotEmpty && authority != 'manual');
  }

  @override
  Widget build(BuildContext context) {
    final task = _task;
    final listHeading = _listHeading;
    return Scaffold(
      appBar: AppBar(
        title: Text(mobileText(context, '需求详情')),
        actions: [
          if (task != null && requirementMaintenance(task, const {}).visible)
            IconButton(
              tooltip: task.boardStage == 'closed'
                  ? mobileText(context, '恢复需求')
                  : mobileText(context, '归档需求'),
              onPressed:
                  _busy || !requirementMaintenance(task, const {}).enabled
                  ? null
                  : _maintain,
              icon: MobileOutlineIcon(
                task.boardStage == 'closed'
                    ? Icons.unarchive_outlined
                    : Icons.archive_outlined,
              ),
            ),
          if (task?.canEditRequirement == true)
            IconButton(
              tooltip: mobileText(context, '编辑需求'),
              onPressed: _busy ? null : _edit,
              icon: const MobileOutlineIcon(Icons.edit_outlined),
            ),
          IconButton(
            tooltip: mobileText(context, '刷新'),
            onPressed: _loading || !_sameAccount ? null : _load,
            icon: MobileOutlineIcon(Icons.refresh_rounded),
          ),
        ],
      ),
      body: _loading && task == null
          ? listHeading == null
                ? const LoadingPane()
                : ListView(
                    padding: const EdgeInsets.all(16),
                    children: [
                      TaskDetailHeading(
                        title: listHeading.title,
                        stage: listHeading.stage,
                      ),
                      const SizedBox(height: 16),
                      LinearProgressIndicator(
                        minHeight: 2,
                        semanticsLabel: mobileText(context, '正在同步工作信息…'),
                      ),
                    ],
                  )
          : _error.isNotEmpty && task == null
          ? SingleChildScrollView(
              child: EmptyPane(
                icon: Icons.error_outline_rounded,
                title: mobileText(context, '任务加载失败'),
                message: mobileText(context, _error),
                actionLabel: mobileText(context, _sameAccount ? '重试' : '返回需求池'),
                onAction: _sameAccount
                    ? _load
                    : () => Navigator.of(context).maybePop(),
              ),
            )
          : task == null
          ? const SizedBox.shrink()
          : RefreshIndicator(
              onRefresh: _load,
              child: ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
                children: [
                  TaskDetailIdentity(task: task),
                  if (task.canManageRequirementAutomation &&
                      (!task.archived || task.automationScheduleId.isNotEmpty))
                    Align(
                      alignment: AlignmentDirectional.centerStart,
                      child: TextButton.icon(
                        onPressed: _busy ? null : _openRequirementAutomation,
                        icon: const Icon(Icons.bolt_outlined, size: 18),
                        label: Text(
                          mobileText(
                            context,
                            task.automationScheduleId.isEmpty
                                ? '设为自动化'
                                : '查看自动化',
                          ),
                        ),
                      ),
                    ),
                  if (_error.isNotEmpty)
                    InlineError(
                      message: mobileText(context, _error),
                      onRetry: _load,
                    ),
                  if (task.reworkPending.isNotEmpty && !task.archived) ...[
                    const SizedBox(height: 14),
                    RequirementReworkCard(task: task),
                  ],
                  if (task.canViewExecution != false &&
                      (task.origin == 'cloud-conversation' ||
                          task.aiState.isNotEmpty ||
                          _execution?.dispatched == true)) ...[
                    const SizedBox(height: 10),
                    TaskCloudConversationEntry(task: task),
                  ],
                  if (_delivery.isNotEmpty &&
                      (_delivery['delivery'] != null ||
                          (_delivery['artifactUrl'] ?? '')
                              .toString()
                              .isNotEmpty)) ...[
                    const SizedBox(height: 10),
                    TaskDeliverySummary(
                      delivery: _delivery,
                      onOpen: _openArtifact,
                    ),
                  ],
                  if (task.isAi && task.canViewExecution != false) ...[
                    const SizedBox(height: 14),
                    TaskExecutionPulse(task: task, status: _execution),
                  ],
                  if (task.boardStage == 'reviewing' &&
                      task.canReview &&
                      task.canViewExecution != false) ...[
                    const SizedBox(height: 14),
                    RequirementReviewConversationButton(taskId: task.id),
                  ],
                  if (task.canViewExecution != false && _isAutomated) ...[
                    const SizedBox(height: 16),
                    TaskLifecyclePanel(
                      task: task,
                      trace: _trace,
                      onOpenEvidence: _openArtifact,
                    ),
                    WorkflowRecoveryCard(
                      task: task,
                      trace: _trace,
                      onChanged: () => _load(forceDeep: true),
                    ),
                  ],
                  if ((task.boardStage == 'reviewing' ||
                          task.status == 'done') &&
                      !task.reviewed &&
                      !task.archived &&
                      (task.canViewExecution != false || task.canReview)) ...[
                    const SizedBox(height: 16),
                    RequirementAcceptanceCard(
                      task: task,
                      onChanged: () => _load(forceDeep: true),
                      onOpen: _openArtifact,
                    ),
                  ],
                  const SizedBox(height: 16),
                  TaskDetailSectionLabel(
                    label: '进展记录',
                    description: task.progress.isEmpty
                        ? ''
                        : '共 ${task.progress.length} 条',
                  ),
                  const SizedBox(height: 9),
                  TaskProgressList(progress: task.progress),
                  if (_artifacts.isNotEmpty) ...[
                    const SizedBox(height: 16),
                    TaskDetailSectionLabel(
                      label: '成果与证据',
                      description: '${_artifacts.length} 项',
                    ),
                    const SizedBox(height: 9),
                    TaskArtifactList(
                      artifacts: _artifacts,
                      onOpen: _openArtifact,
                    ),
                  ],
                ],
              ),
            ),
      bottomNavigationBar: task == null
          ? null
          : TaskDetailActionBar(
              task: task,
              busy: _busy,
              onStatus: _setStatus,
              onProgress: _addProgress,
              onHandoff: () => _arrange(teammate: true),
              onAi: _arrange,
              onEdit: _edit,
              onReady: _moveToReady,
            ),
    );
  }

  List<Map<String, dynamic>> get _artifacts {
    final rows = <Map<String, dynamic>>[];
    final seen = <String>{};
    for (final key in ['artifacts', 'attachments']) {
      for (final item in jsonList(_trace[key]).map(jsonMap)) {
        final role = (item['role'] ?? 'output').toString().toLowerCase();
        if (key == 'attachments' &&
            !{'output', 'supporting', 'evidence'}.contains(role)) {
          continue;
        }
        final identity =
            (item['id'] ??
                    item['url'] ??
                    item['filename'] ??
                    item['name'] ??
                    '')
                .toString();
        if (identity.isEmpty || !seen.add(identity)) continue;
        final link = [item['url'], item['downloadUrl'], item['href']]
            .whereType<String>()
            .map((url) => url.trim())
            .where((url) => url.isNotEmpty)
            .firstOrNull;
        final version = item['id'];
        final fileVersion =
            key == 'artifacts' &&
            item['kind'] == 'files' &&
            link == null &&
            version is String &&
            version.isNotEmpty;
        rows.add({
          ...item,
          'url': ?link,
          if (fileVersion) ...{
            'name': item['name'] ?? item['filename'] ?? item['title'] ?? '成果',
            'url': Uri(
              pathSegments: [
                '',
                'api',
                'v1',
                'tasks',
                widget.taskId,
                'artifacts.zip',
              ],
              queryParameters: {'artifactVersionId': version},
            ).toString(),
            'action': 'preview',
            'filename': '${_task?.title ?? '成果'}.zip',
            'contentType': 'application/zip',
          },
          if (key == 'attachments') 'attachmentId': item['id'],
          'displayRole': role,
        });
      }
    }
    final task = jsonMap(_trace['task']);
    final artifactUrl =
        (_task?.artifactUrl ??
                task['artifactUrl'] ??
                _trace['artifactUrl'] ??
                _delivery['artifactUrl'] ??
                '')
            .toString()
            .trim();
    if (artifactUrl.isNotEmpty && seen.add('url:$artifactUrl')) {
      rows.add({
        'id': 'artifact-url',
        'name': '\u5728\u7ebf\u6210\u679c',
        'filename': '\u5728\u7ebf\u6210\u679c',
        'url': artifactUrl,
        'contentType': 'text/uri-list',
        'displayRole': 'online',
      });
    }
    return rows;
  }

  Future<void> _openArtifact(Map<String, dynamic> item) async {
    if (_busy || !_sameAccount) return;
    final value = (item['url'] ?? item['downloadUrl'] ?? item['href'] ?? '')
        .toString();
    final rawId = (item['attachmentId'] ?? '').toString();
    final id = rawId == 'artifact-url' ? '' : rawId;
    if (value.isEmpty && id.isEmpty) {
      _toast('这份产出尚无可打开链接');
      return;
    }
    setState(() => _busy = true);
    try {
      if (item['libraryAction'] == 'save') {
        await saveArtifactToLibrary(
          context,
          MobileScope.read(context).api,
          item,
          source: {'type': 'conversation', 'sessionId': widget.taskId},
        );
        return;
      }
      await openMobileArtifact(
        context,
        MobileScope.read(context).api,
        id: id,
        url: value,
        previewDelivery: item['action'] == 'preview',
        entry: item['entryPath']?.toString(),
        filename: (item['filename'] ?? item['name'] ?? '成果').toString(),
        contentType: (item['contentType'] ?? 'application/octet-stream')
            .toString(),
      );
    } catch (error) {
      if (mounted) _toast(error.toString());
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }
}
