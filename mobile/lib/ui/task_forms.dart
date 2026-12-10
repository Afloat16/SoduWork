import 'mobile_select_field.dart';
import 'mobile_date_time_picker.dart';
import 'mobile_display_preferences.dart';
import 'package:flutter/material.dart';
import 'grouped_form_panel.dart';
import 'mobile_outline_icon.dart';
import 'package:image_picker/image_picker.dart' show XFile;
import 'mobile_feedback_card.dart';
import '../core/cloud_conversation_request.dart' show mobileRequestId;
import '../core/work_file_picker.dart';
import '../models/work_capability.dart';
import 'requirement_recipient_picker.dart';

import '../core/soduwork_api.dart';
import '../models/work_models.dart';
import '../state/mobile_scope.dart';
import '../state/mobile_state.dart';
import 'mobile_theme.dart';
import 'mobile_sheet.dart';

class CreateTaskSheet extends StatefulWidget {
  final String initialTitle;
  final String initialNote;
  final Future<WorkTask> Function(Map<String, dynamic>)? onSubmit;
  final WorkTask? Function()? pendingTask;
  final Widget Function(BuildContext)? statusBuilder;
  final bool Function()? locked;
  final Future<List<XFile>> Function()? pickFiles;
  const CreateTaskSheet({
    super.key,
    this.initialTitle = '',
    this.initialNote = '',
    this.onSubmit,
    this.pendingTask,
    this.statusBuilder,
    this.locked,
    this.pickFiles,
  });

  @override
  State<CreateTaskSheet> createState() => _CreateTaskSheetState();
}

class _CreateTaskSheetState extends State<CreateTaskSheet> {
  late final TextEditingController _title;
  late final TextEditingController _note;
  late final TextEditingController _criteria;
  late final TextEditingController _tags;
  String _priority = 'normal';
  String _kind = 'requirement';
  String _visibility = 'related';
  String _triage = 'intake';
  late DateTime _start;
  late DateTime _due;
  final _noteFocus = FocusNode();
  bool _advanced = false;
  WorkCapability? _recipient;
  final _taskId = mobileRequestId();
  final List<XFile> _files = [];
  int _uploaded = 0;
  WorkTask? _created;
  bool _picking = false;
  bool _saving = false;
  String _error = '';
  MobileState? _state;
  int? _identity;
  bool _uncertain = false;
  bool get _current =>
      mounted &&
      identical(MobileScope.maybeOf(context), _state) &&
      _state?.identityRevision == _identity;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = MobileScope.of(context);
    if (_state == null) {
      _state = state;
      _identity = state.identityRevision;
    }
  }

  @override
  void initState() {
    super.initState();
    _title = TextEditingController(text: widget.initialTitle);
    _note = TextEditingController(text: widget.initialNote);
    _criteria = TextEditingController();
    _tags = TextEditingController();
    final now = DateTime.now();
    _start = DateTime(now.year, now.month, now.day);
    _due = DateTime(now.year, now.month, now.day, 23, 59, 59);
  }

  @override
  void dispose() {
    _noteFocus.dispose();
    _title.dispose();
    _note.dispose();
    _criteria.dispose();
    _tags.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    if (_saving ||
        _picking ||
        _uncertain ||
        !_current ||
        widget.locked?.call() == true) {
      return;
    }
    if (_title.text.trim().isEmpty) {
      setState(() {
        _error =
            '\u8bf7\u5199\u6e05\u695a\u9700\u8981\u5b8c\u6210\u4ec0\u4e48\u3002';
      });
      return;
    }
    if (_title.text.trim().length > 200 || _note.text.trim().length > 50000) {
      setState(() => _error = '标题最多 200 字，详细说明最多 50000 字，请精简后再创建。');
      return;
    }
    final criteria = _criteria.text
        .split('\n')
        .map((value) => value.trim())
        .where((value) => value.isNotEmpty)
        .toList(growable: false);
    final tags = _tags.text
        .split(RegExp(r'[,，\n]'))
        .map((value) => value.trim())
        .where((value) => value.isNotEmpty)
        .toSet()
        .toList(growable: false);
    if (criteria.length > 50 || tags.length > 20) {
      setState(() => _error = '完成标准最多 50 条，标签最多 20 个，请精简后再创建。');
      return;
    }
    if (_due.isBefore(_start)) {
      setState(() => _error = '截止日期不能早于开始日期。');
      return;
    }
    setState(() {
      _saving = true;
      _error = '';
    });
    try {
      final state = _state!;
      final payload = <String, dynamic>{
        'title': _title.text.trim(),
        'note': _note.text.trim(),
        'priority': _priority,
        'status': 'todo',
        'handler': 'me',
        'kind': _kind,
        'visibility': _visibility,
        'triageStage': _triage,
        'acceptanceCriteria': criteria,
        'tags': tags,
        'start': _start.millisecondsSinceEpoch,
        'due': _due.millisecondsSinceEpoch,
      };
      final WorkTask task;
      if (widget.onSubmit != null) {
        task = await widget.onSubmit!(payload);
      } else if (_created != null) {
        task = _created!;
      } else if (_recipient != null) {
        final receipt = await state.api.createAssignedRequirement({
          ...payload,
          'taskId': _taskId,
          'assigneeUserId': _recipient!.id,
        });
        final result = jsonMap(receipt['task']);
        if (receipt['ok'] != true || result['id'] != _taskId) {
          throw const ApiFailure('需求交办回执未确认，请到需求池核对。', isNetwork: true);
        }
        task = WorkTask.fromJson(result);
        if (_current) state.applyRequirementReceipt(result);
      } else {
        task = await state.createTask(
          title: _title.text,
          note: _note.text,
          priority: _priority,
          kind: _kind,
          visibility: _visibility,
          triageStage: _triage,
          acceptanceCriteria: criteria,
          tags: tags,
          start: _start,
          due: _due,
        );
      }
      if (!mounted || !_current) return;
      if (task.id.trim().isEmpty) {
        throw const ApiFailure('创建回执缺少需求编号。', isNetwork: true);
      }
      if (widget.onSubmit == null) {
        _created = task;
        while (_uploaded < _files.length) {
          final receipt = await state.api.uploadRequirementMaterial(
            task.id,
            _files[_uploaded],
          );
          if (!_current) return;
          if (receipt['ok'] == false ||
              (receipt['id'] is! String) ||
              (receipt['id'] as String).trim().isEmpty) {
            throw const ApiFailure('服务未确认附件上传，请重试。');
          }
          _uploaded++;
        }
      }
      if (!mounted || !_current) return;
      popMobileSheet<WorkTask>(context, task);
    } on ApiFailure catch (error) {
      if (_current) {
        setState(() {
          _uncertain =
              _created == null &&
              widget.pendingTask?.call() == null &&
              (error.isNetwork || error.status >= 500);
          _error = _uncertain
              ? '创建结果尚未确认，请返回需求池核对，避免重复创建。填写内容已保留。'
              : _created != null
              ? '需求已保存，仅需补传剩余附件。${error.message}'
              : error.message;
        });
      }
    } catch (_) {
      if (_current) {
        setState(() {
          _uncertain = _created == null && widget.pendingTask?.call() == null;
          _error = _uncertain
              ? '创建结果尚未确认，请返回需求池核对，避免重复创建。填写内容已保留。'
              : '需求已保存，请继续上传剩余材料。';
        });
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _addFiles() async {
    if (_picking || _saving || !_current || _created != null) return;
    setState(() => _picking = true);
    try {
      final files = await (widget.pickFiles ?? pickWorkFiles)();
      if (!_current || files.isEmpty) return;
      if (_files.length + files.length > 16) {
        throw const ApiFailure('每次最多添加 16 个文件。');
      }
      for (final file in files) {
        final size = await file.length();
        if (!_current) return;
        if (size <= 0 || size > 24 * 1024 * 1024) {
          throw const ApiFailure('材料不能为空，且不能超过 24 MB。');
        }
      }
      setState(() {
        _files.addAll(files);
        _error = '';
      });
    } catch (error) {
      if (_current) {
        setState(
          () =>
              _error = error is ApiFailure ? error.message : '未能读取所选文件，请重新选择。',
        );
      }
    } finally {
      if (mounted) setState(() => _picking = false);
    }
  }

  Future<void> _pickDate({required bool start}) async {
    final selected = await showMobileDatePicker(
      context: context,
      title: mobileText(context, start ? '开始日期' : '期望完成'),
      initialDate: start ? _start : _due,
      firstDate: DateTime.now().subtract(const Duration(days: 365)),
      lastDate: DateTime.now().add(const Duration(days: 3650)),
    );
    if (selected == null || !_current) return;
    setState(() {
      if (start) {
        _start = DateTime(selected.year, selected.month, selected.day);
        if (_due.isBefore(_start)) {
          _due = DateTime(
            selected.year,
            selected.month,
            selected.day,
            23,
            59,
            59,
          );
        }
      } else {
        _due = DateTime(
          selected.year,
          selected.month,
          selected.day,
          23,
          59,
          59,
        );
      }
    });
  }

  Widget _select(
    String label,
    String value,
    Map<String, String> choices,
    bool locked,
    ValueChanged<String> change,
  ) {
    return MobileSelectField<String>(
      platformChoices: true,
      initialValue: value,
      decoration: InputDecoration(labelText: mobileText(context, label)),
      items: [
        for (final entry in choices.entries)
          DropdownMenuItem(
            value: entry.key,
            child: Text(mobileText(context, entry.value)),
          ),
      ],
      onChanged: locked
          ? null
          : (next) {
              if (next != null) setState(() => change(next));
            },
    );
  }

  @override
  Widget build(BuildContext context) {
    final scope = MobileSheetScope.maybeOf(context);
    final theme = context.soduWorkTheme;
    final pending = widget.pendingTask?.call() ?? _created;
    final blocked =
        _saving ||
        _picking ||
        _uncertain ||
        !_current ||
        widget.locked?.call() == true;
    final locked = blocked || pending != null;
    const priorities = {
      'low': '低',
      'normal': '普通',
      'high': '高',
      'critical': '紧急',
    };
    const kinds = {
      'requirement': '需求',
      'bug': 'Bug',
      'ticket': '工单',
      'improvement': '优化',
      'other': '其它',
    };
    const visibility = {'related': '仅相关人', 'organization': '团队可见'};
    const stages = {'intake': '收集箱', 'clarifying': '收集箱 · 待补充', 'ready': '待开始'};
    String tr(String value) => mobileText(context, value);
    final colors = GroupedFormPalette.of(context);
    final bodyStyle = TextStyle(fontSize: 16, height: 1.5, color: colors.ink);
    Widget fileLine(int i) => ListTile(
      dense: true,
      contentPadding: EdgeInsets.zero,
      title: Text(_files[i].name, maxLines: 2, overflow: TextOverflow.ellipsis),
      leading: MobileOutlineIcon(
        i < _uploaded
            ? Icons.check_circle_outline
            : Icons.insert_drive_file_outlined,
        size: 18,
      ),
      trailing: locked
          ? null
          : IconButton(
              tooltip: tr('移除'),
              icon: const Icon(Icons.close, size: 18),
              onPressed: () => setState(() => _files.removeAt(i)),
            ),
    );
    return PopScope(
      canPop: !_saving,
      child: Padding(
        padding: EdgeInsets.only(
          bottom: scope == null ? MediaQuery.viewInsetsOf(context).bottom : 0,
        ),
        child: SafeArea(
          top: false,
          child: Material(
            color: colors.background,
            child: LayoutBuilder(
              builder: (context, space) => Column(
                children: [
                  if (scope == null)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(16, 8, 10, 4),
                      child: Row(
                        children: [
                          Container(
                            width: 34,
                            height: 34,
                            decoration: BoxDecoration(
                              color: colors.neutral,
                              borderRadius: BorderRadius.circular(9),
                            ),
                            child: MobileOutlineIcon(
                              Icons.description_outlined,
                              size: 20,
                              color: colors.secondary,
                            ),
                          ),
                          const SizedBox(width: 9),
                          Expanded(
                            child: Semantics(
                              header: true,
                              child: Text(
                                tr('新建需求'),
                                style: TextStyle(
                                  fontSize: 21,
                                  fontWeight: FontWeight.w600,
                                  color: colors.ink,
                                ),
                              ),
                            ),
                          ),
                          IconButton(
                            tooltip: tr('关闭'),
                            onPressed: _saving
                                ? null
                                : () => popMobileSheet<WorkTask>(
                                    context,
                                    pending,
                                  ),
                            icon: const MobileOutlineIcon(
                              Icons.close_rounded,
                              size: 20,
                            ),
                          ),
                        ],
                      ),
                    ),
                  Expanded(
                    child: ListView(
                      controller: scope?.scrollController,
                      padding: const EdgeInsets.fromLTRB(16, 8, 16, 18),
                      children: [
                        if (!_current)
                          MobileFeedbackCard(
                            message: tr('账号或会话已变化，请关闭后重新打开。'),
                            isError: true,
                          ),
                        GroupedFormPanel(
                          key: const Key('requirement-writing-group'),
                          children: [
                            TextField(
                              controller: _title,
                              enabled: !locked,
                              minLines: 1,
                              maxLines: null,
                              maxLength: 200,
                              textInputAction: TextInputAction.next,
                              onSubmitted: (_) => _noteFocus.requestFocus(),
                              decoration: groupedWritingDecoration(
                                context,
                                tr('需求标题'),
                              ),
                              style: TextStyle(
                                fontSize: 20,
                                height: 1.35,
                                color: theme.ink,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                            const GroupedFormDivider(),
                            TextField(
                              key: const ValueKey('requirement-note'),
                              focusNode: _noteFocus,
                              controller: _note,
                              enabled: !locked,
                              minLines: 2,
                              maxLines: 12,
                              maxLength: 50000,
                              decoration: groupedWritingDecoration(
                                context,
                                tr('背景与说明'),
                              ),
                              style: bodyStyle,
                            ),
                            const GroupedFormDivider(),
                            TextField(
                              controller: _criteria,
                              enabled: !locked,
                              minLines: 2,
                              maxLines: 8,
                              maxLength: 5000,
                              decoration: groupedWritingDecoration(
                                context,
                                tr('完成标准'),
                                hint: tr('每行一条，明确做到什么算完成'),
                              ),
                              style: bodyStyle,
                            ),
                            if (widget.onSubmit == null) ...[
                              const GroupedFormDivider(),
                              Row(
                                children: [
                                  if (_files.isNotEmpty)
                                    Expanded(child: fileLine(0))
                                  else
                                    const Spacer(),
                                  TextButton.icon(
                                    onPressed: locked ? null : _addFiles,
                                    style: TextButton.styleFrom(
                                      foregroundColor: colors.accent,
                                    ),
                                    icon: const MobileOutlineIcon(
                                      Icons.attach_file,
                                      size: 18,
                                    ),
                                    label: Text(tr('添加附件')),
                                  ),
                                ],
                              ),
                              for (var i = 1; i < _files.length; i++)
                                fileLine(i),
                            ],
                          ],
                        ),
                        if (widget.statusBuilder != null)
                          widget.statusBuilder!(context),
                        const SizedBox(height: 14),
                        GroupedFormPanel(
                          key: const Key('requirement-assignment-group'),
                          title: tr('分工与时间'),
                          padding: const EdgeInsets.symmetric(horizontal: 14),
                          children: [
                            if (widget.onSubmit == null) ...[
                              GroupedFormRow(
                                icon: Icons.person_outline,
                                label: tr('负责人'),
                                value: _recipient?.label ?? tr('自己'),
                                onTap: locked
                                    ? null
                                    : () async {
                                        final person =
                                            await pickRequirementRecipient(
                                              context,
                                              _state!,
                                              _recipient,
                                            );
                                        if (_current && person != null) {
                                          setState(
                                            () => _recipient = person.id.isEmpty
                                                ? null
                                                : person,
                                          );
                                        }
                                      },
                              ),
                              const GroupedFormDivider(),
                            ],
                            _DateField(
                              label: tr('开始日期'),
                              date: _start,
                              onTap: locked
                                  ? null
                                  : () => _pickDate(start: true),
                            ),
                            const GroupedFormDivider(),
                            _DateField(
                              label: tr('期望完成'),
                              date: _due,
                              onTap: locked
                                  ? null
                                  : () => _pickDate(start: false),
                            ),
                          ],
                        ),
                        const SizedBox(height: 12),
                        GroupedFormPanel(
                          key: const Key('requirement-options-group'),
                          padding: const EdgeInsets.symmetric(horizontal: 14),
                          children: [
                            GroupedFormRow(
                              icon: Icons.tune_rounded,
                              label: tr('更多设置'),
                              value: [
                                tr(kinds[_kind]!),
                                tr(priorities[_priority]!),
                                tr(visibility[_visibility]!),
                              ].join(' · '),
                              expanded: _advanced,
                              onTap: () =>
                                  setState(() => _advanced = !_advanced),
                            ),
                            if (_advanced) ...[
                              _select(
                                '类型',
                                _kind,
                                kinds,
                                locked,
                                (v) => _kind = v,
                              ),
                              const SizedBox(height: 8),
                              _select(
                                '优先级',
                                _priority,
                                priorities,
                                locked,
                                (v) => _priority = v,
                              ),
                              const SizedBox(height: 8),
                              _select(
                                '可见范围',
                                _visibility,
                                visibility,
                                locked,
                                (v) => _visibility = v,
                              ),
                              const SizedBox(height: 8),
                              _select(
                                '加入阶段',
                                _triage,
                                stages,
                                locked,
                                (v) => _triage = v,
                              ),
                              const SizedBox(height: 12),
                              TextField(
                                controller: _tags,
                                enabled: !locked,
                                decoration: InputDecoration(
                                  labelText: tr('标签'),
                                  hintText: tr('输入标签，用逗号或回车分隔'),
                                ),
                              ),
                              const SizedBox(height: 10),
                            ],
                          ],
                        ),
                      ],
                    ),
                  ),
                  if (_error.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 16,
                        vertical: 4,
                      ),
                      child: ConstrainedBox(
                        constraints: BoxConstraints(
                          maxHeight: space.maxHeight * .26,
                        ),
                        child: SingleChildScrollView(
                          primary: false,
                          child: MobileFeedbackCard(
                            message: _error,
                            isError: true,
                          ),
                        ),
                      ),
                    ),
                  const GroupedFormDivider(),
                  ColoredBox(
                    color: colors.footer,
                    child: Padding(
                      padding: const EdgeInsets.fromLTRB(16, 8, 16, 10),
                      child: Row(
                        children: [
                          OutlinedButton(
                            style: colors.secondaryButton,
                            onPressed: _saving
                                ? null
                                : () => popMobileSheet<WorkTask>(
                                    context,
                                    pending,
                                  ),
                            child: Text(tr(pending == null ? '取消' : '稍后补齐')),
                          ),
                          const SizedBox(width: 10),
                          Expanded(
                            child: FilledButton(
                              style: colors.primaryButton,
                              onPressed: blocked ? null : _save,
                              child: Row(
                                mainAxisAlignment: MainAxisAlignment.center,
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  const MobileOutlineIcon(
                                    Icons.add_rounded,
                                    size: 18,
                                  ),
                                  const SizedBox(width: 6),
                                  Flexible(
                                    child: Text(
                                      _saving
                                          ? (widget.onSubmit == null
                                                ? '正在创建…'
                                                : '正在保存…')
                                          : tr(
                                              pending == null
                                                  ? '创建需求'
                                                  : '继续上传材料',
                                            ),
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ],
                      ),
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

class _DateField extends StatelessWidget {
  final String label;
  final DateTime date;
  final VoidCallback? onTap;

  const _DateField({
    required this.label,
    required this.date,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) => GroupedFormRow(
    icon: Icons.calendar_today_outlined,
    label: label,
    value:
        MobileDisplayScope.maybeOf(context)?.language == MobileLanguage.english
        ? MaterialLocalizations.of(context).formatShortMonthDay(date)
        : '${date.month} 月 ${date.day} 日',
    onTap: onTap,
  );
}

/// Requirement metadata changes use the same versioned PATCH as the PC board.
class RequirementEditSheet extends StatefulWidget {
  final WorkTask task;
  const RequirementEditSheet({super.key, required this.task});
  @override
  State<RequirementEditSheet> createState() => _RequirementEditSheetState();
}

class _RequirementEditSheetState extends State<RequirementEditSheet> {
  late final TextEditingController _title, _note, _criteria;
  late String _priority, _triage;
  WorkCapability? _originalRecipient, _recipient;
  bool _saving = false;
  String _error = '';
  MobileState? _state;
  int? _identity;
  bool _saved = false;
  bool _uncertain = false;
  bool get _current =>
      mounted &&
      identical(MobileScope.maybeOf(context), _state) &&
      _state?.identityRevision == _identity;
  bool get _locked => _saving || _saved || _uncertain || !_current;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = MobileScope.of(context);
    if (_state == null) {
      _state = state;
      _identity = state.identityRevision;
      final task = widget.task;
      if (task.assigneeUserId.isNotEmpty) {
        _originalRecipient = WorkCapability(
          kind: WorkCapabilityKind.teammate,
          id: task.assigneeUserId,
          label: task.assigneeName.isEmpty
              ? mobileText(context, '当前负责人')
              : task.assigneeName,
        );
        _recipient = _originalRecipient;
      }
    }
  }

  bool get _contentEditable =>
      !widget.task.readOnly || widget.task.status == 'todo';

  @override
  void initState() {
    super.initState();
    _title = TextEditingController(text: widget.task.title);
    _note = TextEditingController(text: widget.task.note);
    _criteria = TextEditingController(
      text: widget.task.acceptanceCriteria.join('\n'),
    );
    _priority = widget.task.priority;
    _triage = widget.task.triageStage;
  }

  @override
  void dispose() {
    _title.dispose();
    _note.dispose();
    _criteria.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    if (_saving || _uncertain || !_current || !widget.task.canEditRequirement) {
      return;
    }
    if (_saved) {
      await _refreshSaved();
      return;
    }
    if (_title.text.trim().isEmpty) {
      setState(() => _error = '请写清楚需要完成什么。');
      return;
    }
    if (_title.text.trim().length > 200 || _note.text.trim().length > 50000) {
      setState(() => _error = '标题最多 200 字，详细说明最多 50000 字，请精简后再保存。');
      return;
    }
    final task = widget.task;
    final patch = <String, dynamic>{
      'requirementVersion': task.requirementVersion,
    };
    final assigneeId = _recipient?.id ?? '';
    if (task.canEditAssignee && assigneeId != task.assigneeUserId) {
      patch['assigneeUserId'] = assigneeId;
    }
    if (_contentEditable) {
      if (_title.text.trim() != task.title) patch['title'] = _title.text.trim();
      if (_note.text.trim() != task.note) patch['note'] = _note.text.trim();
      if (_priority != task.priority) patch['priority'] = _priority;
    }
    if (task.status == 'todo') {
      final criteria = _criteria.text
          .split('\n')
          .map((value) => value.trim())
          .where((value) => value.isNotEmpty)
          .toList();
      if (criteria.length > 50) {
        setState(() => _error = '完成标准最多 50 条，请精简后再保存。');
        return;
      }
      if (criteria.join('\n') != task.acceptanceCriteria.join('\n')) {
        patch['acceptanceCriteria'] = criteria;
      }
    }
    if (task.canTriage && _triage != task.triageStage) {
      patch['triageStage'] = _triage;
    }
    if (patch.length == 1) {
      Navigator.of(context).pop(false);
      return;
    }
    setState(() {
      _saving = true;
      _error = '';
    });
    final state = _state!;
    try {
      final updated = await state.api.patchTask(task.id, patch);
      if (!_current) return;
      if (updated.id != task.id) {
        throw const ApiFailure('保存回执与当前需求不一致。', isNetwork: true);
      }
      _saved = true;
      await _refreshSaved();
    } on ApiFailure catch (error) {
      if (_current) {
        setState(() {
          _uncertain = error.isNetwork || error.status >= 500;
          _error = _uncertain ? '保存结果尚未确认，请关闭后刷新需求核对。填写内容已保留。' : error.message;
        });
      }
    } catch (_) {
      if (_current) {
        setState(() {
          _uncertain = true;
          _error = '保存结果尚未确认，请关闭后刷新需求核对。填写内容已保留。';
        });
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _refreshSaved() async {
    if (!_current) return;
    setState(() => _saving = true);
    try {
      await _state!.loadTask(widget.task.id);
      if (mounted && _current) Navigator.of(context).pop(true);
    } catch (_) {
      if (_current) setState(() => _error = '修改已保存，最新内容暂未加载。可以重试刷新，不会重复保存。');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) => PopScope(
    canPop: !_saving,
    child: Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(context).bottom),
      child: SizedBox(
        height: MediaQuery.sizeOf(context).height * .85,
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 12, 12),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      mobileText(context, '编辑需求'),
                      style: Theme.of(context).textTheme.titleMedium?.copyWith(
                        fontSize: 17,
                        height: 1.4,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                  IconButton(
                    tooltip: mobileText(context, '关闭'),
                    onPressed: _saving
                        ? null
                        : () => Navigator.of(context).pop(_saved),
                    icon: const Icon(Icons.close_rounded),
                  ),
                ],
              ),
            ),
            Expanded(
              child: ListView(
                padding: const EdgeInsets.symmetric(horizontal: 16),
                children: [
                  if (!_current)
                    Text(
                      '账号或会话已变化，请关闭后重新打开。',
                      style: TextStyle(color: context.soduWorkTheme.danger),
                    ),
                  TextField(
                    controller: _title,
                    enabled: !_locked && _contentEditable,
                    maxLength: 200,
                    decoration: InputDecoration(
                      labelText: mobileText(context, '需求标题'),
                    ),
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: _note,
                    enabled: !_saving && _contentEditable,
                    minLines: 3,
                    maxLines: 6,
                    decoration: InputDecoration(
                      labelText: mobileText(context, '需求内容'),
                    ),
                  ),
                  const SizedBox(height: 16),
                  TextField(
                    controller: _criteria,
                    enabled: !_saving && widget.task.status == 'todo',
                    minLines: 2,
                    maxLines: 5,
                    decoration: InputDecoration(
                      labelText: mobileText(context, '完成标准'),
                      hintText: mobileText(context, '每行一条，写清做到什么算完成'),
                    ),
                  ),
                  const SizedBox(height: 16),
                  MobileSelectField<String>(
                    platformChoices: true,
                    initialValue: _priority,
                    decoration: InputDecoration(
                      labelText: mobileText(context, '优先级'),
                    ),
                    items: [
                      DropdownMenuItem(
                        value: 'low',
                        child: Text(mobileText(context, '低')),
                      ),
                      DropdownMenuItem(
                        value: 'normal',
                        child: Text(mobileText(context, '普通')),
                      ),
                      DropdownMenuItem(
                        value: 'high',
                        child: Text(mobileText(context, '高')),
                      ),
                      DropdownMenuItem(
                        value: 'critical',
                        child: Text(mobileText(context, '紧急')),
                      ),
                    ],
                    onChanged: _locked || !_contentEditable
                        ? null
                        : (value) =>
                              setState(() => _priority = value ?? 'normal'),
                  ),
                  if (widget.task.canEditAssignee)
                    ListTile(
                      contentPadding: EdgeInsets.zero,
                      title: Text(mobileText(context, '负责人')),
                      subtitle: Text(
                        _recipient?.label ?? mobileText(context, '未指派'),
                      ),
                      trailing: const Icon(Icons.chevron_right),
                      onTap: _locked
                          ? null
                          : () async {
                              final person = await pickRequirementRecipient(
                                context,
                                _state!,
                                _recipient,
                                original: _originalRecipient,
                                editing: true,
                              );
                              if (!_locked && person != null) {
                                setState(
                                  () => _recipient = person.id.isEmpty
                                      ? null
                                      : person,
                                );
                              }
                            },
                    ),
                  if (widget.task.canTriage) ...[
                    const SizedBox(height: 16),
                    MobileSelectField<String>(
                      platformChoices: true,
                      initialValue: _triage,
                      decoration: InputDecoration(
                        labelText: mobileText(context, '准备阶段'),
                      ),
                      items: [
                        DropdownMenuItem(
                          value: 'intake',
                          child: Text(mobileText(context, '待梳理')),
                        ),
                        DropdownMenuItem(
                          value: 'clarifying',
                          child: Text(mobileText(context, '待补充')),
                        ),
                        DropdownMenuItem(
                          value: 'ready',
                          child: Text(mobileText(context, '待开始')),
                        ),
                      ],
                      onChanged: _locked
                          ? null
                          : (value) =>
                                setState(() => _triage = value ?? 'ready'),
                    ),
                  ],
                  if (_error.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(top: 14),
                      child: MobileFeedbackCard(message: _error, isError: true),
                    ),
                  const SizedBox(height: 16),
                ],
              ),
            ),
            SafeArea(
              top: false,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 10, 16, 16),
                child: SizedBox(
                  width: double.infinity,
                  child: FilledButton(
                    onPressed: _saving || _uncertain || !_current
                        ? null
                        : _save,
                    child: Text(
                      _saving
                          ? mobileText(context, '正在保存…')
                          : mobileText(context, _saved ? '刷新已保存的需求' : '保存修改'),
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    ),
  );
}
