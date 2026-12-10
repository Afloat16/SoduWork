import 'automation_time_fields.dart';
import 'automation_calendar_sheet.dart';
import 'grouped_form_panel.dart';
import 'mobile_outline_icon.dart';
import 'mobile_select_field.dart';
import '../core/automation_readiness.dart';
import 'mobile_display_preferences.dart';
import 'package:flutter/material.dart';

import '../core/soduwork_api.dart';
import '../core/automation_execution_directory.dart';
import '../models/work_models.dart';
import '../state/mobile_scope.dart';
import '../state/mobile_state.dart';
import 'mobile_sheet.dart';
import 'work_model_picker.dart';
import 'mobile_sheet_pages.dart';

bool _sameAutomationValue(Object? a, Object? b) {
  if (a is Map && b is Map) {
    if (a.length != b.length) return false;
    for (final key in a.keys) {
      if (!b.containsKey(key) || !_sameAutomationValue(a[key], b[key])) {
        return false;
      }
    }
    return true;
  }
  if (a is List && b is List) {
    return a.length == b.length &&
        List.generate(
          a.length,
          (index) => _sameAutomationValue(a[index], b[index]),
        ).every((value) => value);
  }
  return a == b;
}

Future<AutomationSchedule?> showAutomationEditor(
  BuildContext context, {
  AutomationSchedule? schedule,
  Map<String, dynamic>? initialValues,
  bool allowEnableOnCreate = false,
}) {
  if (schedule?.belongsToOtherDevice == true) {
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(mobileText(context, '请在创建此计划的设备上编辑、启用或运行'))),
    );
    return Future.value(null);
  }
  final nested = MobileSheetPages.maybeOf(context) != null;
  final presentationNavigator = Navigator.of(context);
  return showMobileSheet<AutomationSchedule>(
    context,
    title: schedule == null ? '新建自动化' : '编辑自动化',
    initialSize: .78,
    builder: (editorContext, scroll) => AutomationEditor(
      schedule: schedule,
      initialValues: initialValues,
      allowEnableOnCreate: allowEnableOnCreate,
      scrollController: scroll,
      onSaved: (saved) {
        final navigator = nested
            ? Navigator.of(editorContext)
            : presentationNavigator;
        navigator.pop(saved);
      },
    ),
  );
}

/// Uses the desktop schedule contract; execution policy remains on the Hub.
class AutomationEditor extends StatefulWidget {
  final AutomationSchedule? schedule;
  final Map<String, dynamic>? initialValues;
  final bool allowEnableOnCreate;
  final ScrollController? scrollController;
  final ValueChanged<AutomationSchedule>? onSaved;
  const AutomationEditor({
    super.key,
    this.schedule,
    this.initialValues,
    this.allowEnableOnCreate = false,
    this.scrollController,
    this.onSaved,
  });

  @override
  State<AutomationEditor> createState() => _AutomationEditorState();
}

class _AutomationEditorState extends State<AutomationEditor> {
  final _form = GlobalKey<FormState>();
  late final TextEditingController _title;
  late final TextEditingController _note;
  late final TextEditingController _zone;
  late final Map<String, dynamic> _initial;
  MobileState? _state;
  int? _identity;
  bool _busy = false;
  bool _loading = true;
  bool _uncertain = false;
  late bool _enableOnCreate;
  String _error = '';
  String _directoryError = '';
  final _directoryNotice = GlobalKey();
  String _preflightMessage = '';
  List<Map<String, dynamic>> _agents = const [];
  List<Map<String, dynamic>> _plugins = const [];
  bool _pluginMode = false;
  String _pluginBinding = '';
  Map<String, dynamic> _pluginInputs = {};
  late String _every;
  late String _agent;
  late String _modelName;
  late String _modelSource;
  late int _hour;
  late int _minute;
  late int _weekday;
  Map<String, dynamic>? _calendar;
  late int _retryLimit;
  late int _retryDelay;
  DateTime? _once;

  bool get _current =>
      mounted &&
      identical(MobileScope.maybeOf(context), _state) &&
      _state?.identityRevision == _identity;
  bool get _plugin => _pluginMode;
  bool get _personalPlugin =>
      (_initial['personalPluginKey']?.toString() ?? '').isNotEmpty &&
      _pluginBinding.isEmpty;
  bool get _locked => _busy || _uncertain || !_current;
  bool get _preserveTiming {
    if (_calendar != null) return _every != 'once';
    final weekdays = _initial['weekdays'];
    return !{'daily', 'hourly', 'weekly', 'once'}.contains(_initial['every']) ||
        (_initial['every'] == 'weekly' &&
            weekdays is List &&
            weekdays.length > 1) ||
        [
          'startDate',
          'endDate',
        ].any((key) => (_initial[key]?.toString() ?? '').isNotEmpty);
  }

  @override
  void initState() {
    super.initState();
    final old = widget.schedule;
    _enableOnCreate = old == null && widget.allowEnableOnCreate;
    _initial = {
      'title': old?.title ?? '',
      'note': old?.note ?? '',
      'every': old?.every ?? 'daily',
      'timeZone': old?.timeZone ?? 'Asia/Shanghai',
      'atHour': 9,
      'atMinute': 0,
      'weekday': 1,
      'assigneeId': '',
      'modelName': '',
      'retryLimit': 2,
      'retryDelayMinutes': 5,
      ...?widget.initialValues,
      ...?old?.configuration,
    };
    _title = TextEditingController(text: _initial['title'] as String? ?? '');
    _note = TextEditingController(text: _initial['note'] as String? ?? '');
    _zone = TextEditingController(
      text: _initial['timeZone'] as String? ?? 'Asia/Shanghai',
    );
    _every = _initial['every'] as String? ?? 'daily';
    _agent = _initial['assigneeId'] as String? ?? '';
    _modelName = _initial['modelName']?.toString() ?? '';
    _modelSource = _initial['modelSource'] == 'device' ? 'device' : 'managed';
    _hour = (_initial['atHour'] as num? ?? 9).toInt().clamp(0, 23);
    _minute = (_initial['atMinute'] as num? ?? 0).toInt().clamp(0, 59);
    _weekday = (_initial['weekday'] as num? ?? 1).toInt().clamp(1, 7);
    final weekdays = _initial['weekdays'];
    if (_every == 'weekly' &&
        weekdays is List &&
        weekdays.length == 1 &&
        weekdays.first is num) {
      _weekday = (weekdays.first as num).toInt().clamp(1, 7);
    }
    _retryLimit = (_initial['retryLimit'] as num? ?? 2).toInt();
    _retryDelay = (_initial['retryDelayMinutes'] as num? ?? 5).toInt();
    _once = DateTime.tryParse(_initial['runAt']?.toString() ?? '')?.toLocal();
    _pluginBinding = _initial['pluginBindingId']?.toString() ?? '';
    final savedInputs = _initial['pluginInputs'];
    _pluginInputs = savedInputs is Map
        ? Map<String, dynamic>.from(savedInputs)
        : <String, dynamic>{};
    _pluginMode =
        (widget.schedule != null &&
            widget.schedule!.executionMode != 'direct') ||
        _pluginBinding.isNotEmpty;
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final state = MobileScope.of(context);
    if (_state == null) {
      _state = state;
      _identity = state.identityRevision;
      _loadAgents();
    }
  }

  Future<void> _loadAgents() async {
    if (!_current || _busy) return;
    setState(() {
      _loading = true;
      _directoryError = '';
    });
    try {
      final result = await loadAutomationExecutionDirectory(
        _state!.api,
        checkCurrent: () {
          if (!_current) throw const ApiFailure('账号已变化，请重新打开自动化。');
        },
      );
      if (!_current) return;
      final seen = <String>{};
      final rows = (result['substrates'] as List? ?? const [])
          .whereType<Map>()
          .where(
            (row) =>
                row['key'] is String &&
                (row['key'] as String).isNotEmpty &&
                seen.add(row['key']),
          )
          .map((row) => Map<String, dynamic>.from(row))
          .toList();
      setState(() {
        _agents = rows;
        if (widget.schedule == null && _agent.isEmpty) {
          _agent =
              rows
                  .where(
                    (row) =>
                        row['runnerKind'] == 'work-computer' &&
                        row['available'] != false &&
                        row['online'] != false,
                  )
                  .firstOrNull?['key']
                  ?.toString() ??
              '';
        }
        final availability = result['availability'];
        if (availability is Map) {
          _directoryError = availability['agentReason']?.toString() ?? '';
        }
        if (rows.isEmpty && _directoryError.isEmpty) {
          _directoryError = '没有执行底座时暂不能保存。填写内容已保留，请刷新执行底座后重试。';
        }
      });
    } on ApiFailure catch (error) {
      if (_current) {
        setState(() {
          if (error.status == 401 || error.status == 403) _agents = [];
          _directoryError = error.message;
        });
      }
    } finally {
      if (_current) setState(() => _loading = false);
    }
  }

  Future<void> _loadPlugins() async {
    if (!_current || _busy) return;
    try {
      final rows = await _state!.api.automationPlugins();
      if (!_current) return;
      final seen = <String>{};
      final plugins = rows
          .where(
            (row) =>
                row['bindingId'] is String &&
                (row['bindingId'] as String).isNotEmpty &&
                seen.add(row['bindingId']),
          )
          .toList(growable: false);
      setState(() => _plugins = plugins);
    } on ApiFailure catch (error) {
      if (_current && _pluginBinding.isEmpty) {
        setState(() => _directoryError = error.message);
      }
    }
  }

  Map<String, dynamic> _changes() {
    final values = <String, dynamic>{
      'title': _title.text.trim(),
      'note': _note.text.trim(),
      // Keep server calendar details until the user applies a calendar change.
      if (_preserveTiming)
        for (final key in const [
          'every',
          'runAt',
          'timeZone',
          'atHour',
          'atMinute',
          'weekday',
          'weekdays',
          'monthDays',
          'monthDayPolicy',
          'startDate',
          'endDate',
          'customRule',
        ])
          if (_initial.containsKey(key)) key: _initial[key],
      if (!_preserveTiming) ...{
        'every': _every,
        'timeZone': _zone.text.trim(),
        'atHour': _hour,
        'atMinute': _minute,
        'weekday': _weekday,
      },
      ...?_calendar,
      'retryLimit': _retryLimit,
      'retryDelayMinutes': _retryDelay,
      if (!_plugin) 'assigneeId': _agent,
      if (!_plugin) 'modelName': _modelName,
      // A blank device model is redacted, not the managed automatic default.
      if (!_plugin &&
          (_initial.containsKey('modelSource') || _modelSource == 'device'))
        'modelSource': _modelSource,
      if (_plugin && _pluginBinding.isNotEmpty) ...{
        'pluginBindingId': _pluginBinding,
        'pluginInputs': Map<String, dynamic>.from(_pluginInputs),
      },
    };
    if (_every == 'once' && !_preserveTiming) {
      final previous = DateTime.tryParse(_initial['runAt']?.toString() ?? '');
      if (_once != null &&
          (widget.schedule == null || previous != _once!.toUtc())) {
        values['runAt'] = _once!.toUtc().toIso8601String();
      }
    }
    if (widget.schedule == null) {
      return {
        ...values,
        if (!_preserveTiming &&
            _every == 'weekly' &&
            _calendar == null &&
            _initial.containsKey('weekdays'))
          'weekdays': [_weekday],
        for (final key in [
          'requiredCapabilities',
          'repoId',
          'sourceRequirement',
          'creationRequestId',
          'pluginBindingId',
          'pluginInputs',
        ])
          if (_initial.containsKey(key) && !values.containsKey(key))
            key: _initial[key],
        'enabled': _enableOnCreate,
        'assigneeType': 'agent',
        if (!_plugin && _initial.containsKey('pluginBindingId'))
          'pluginBindingId': '',
        if (!_plugin && _initial.containsKey('pluginInputs'))
          'pluginInputs': <String, dynamic>{},
      };
    }
    // An explicit weekday prevents reactivating an inactive multi-day rule.
    final enteringWeekly =
        !_preserveTiming && _every == 'weekly' && _initial['every'] != 'weekly';
    return {
      for (final entry in values.entries)
        if (!_sameAutomationValue(_initial[entry.key], entry.value) ||
            (enteringWeekly && entry.key == 'weekday') ||
            (_calendar != null &&
                _every == 'weekly' &&
                entry.key == 'weekdays' &&
                (_initial['every'] != 'weekly' ||
                    _initial['weekday'] != _weekday)))
          entry.key: entry.value,
    };
  }

  Future<void> _editCalendar() async {
    if (_locked) return;
    final calendar = await editAutomationCalendar(context, {
      ..._initial,
      ...?_calendar,
      'timeZone': _zone.text.trim(),
      'every': _every,
      'atHour': _hour,
      'atMinute': _minute,
      'weekday': _weekday,
      if (!_preserveTiming && _every == 'weekly') 'weekdays': [_weekday],
    });
    if (!_current || calendar == null) return;
    setState(() {
      _calendar = calendar;
      _every = calendar['every'] as String;
      if (calendar['timeZone'] case final String zone) _zone.text = zone;
      _hour = calendar['atHour'] as int? ?? _hour;
      _minute = calendar['atMinute'] as int? ?? _minute;
      _weekday = calendar['weekday'] as int? ?? _weekday;
      _preflightMessage = '';
    });
  }

  Future<void> _save() async {
    if (_locked || !(_form.currentState?.validate() ?? false)) return;
    if (widget.schedule == null &&
        !{
          'daily',
          'hourly',
          'weekly',
          'monthly',
          'once',
          'custom',
        }.contains(_every)) {
      setState(() => _error = '此执行频率暂不支持，请在桌面端确认时间安排。');
      return;
    }
    if (_plugin && !_personalPlugin && _pluginBinding.trim().isEmpty) {
      setState(() => _error = '请选择一个可用于自动化的插件。');
      return;
    }
    if (_plugin && !_personalPlugin && widget.schedule == null) {
      final selected = _plugins.firstWhere(
        (row) => row['bindingId'] == _pluginBinding,
        orElse: () => <String, dynamic>{},
      );
      if ((_plugins.isNotEmpty && selected.isEmpty) ||
          selected['runnable'] == false) {
        setState(() => _error = '当前插件暂不可运行，请刷新插件配置后重试。');
        return;
      }
      final missing = _pluginFields(selected)
          .where(
            (field) =>
                field['required'] == true &&
                !field.containsKey('default') &&
                (_pluginInputs[field['key']] == null ||
                    _pluginInputs[field['key']].toString().isEmpty),
          )
          .map((field) => field['label']?.toString() ?? field['key'])
          .toList(growable: false);
      if (missing.isNotEmpty) {
        setState(() => _error = '请填写插件必填参数：${missing.join('、')}');
        return;
      }
    }
    if (!_plugin &&
        widget.schedule == null &&
        !_agents.any(
          (row) =>
              row['key'] == _agent &&
              row['available'] != false &&
              row['online'] != false,
        )) {
      final notice = _directoryNotice.currentContext;
      if (_directoryError.isNotEmpty &&
          notice != null &&
          !_agents.any(
            (row) => row['available'] != false && row['online'] != false,
          )) {
        setState(() => _error = '');
        await Scrollable.ensureVisible(notice, alignment: .35);
      } else {
        setState(() => _error = '请选择当前服务提供的可用执行底座。');
      }
      return;
    }
    if (_every == 'once' &&
        (_once == null ||
            (!_once!.isAfter(DateTime.now()) &&
                _once!.toUtc() !=
                    DateTime.tryParse(_initial['runAt']?.toString() ?? '')))) {
      setState(() => _error = '请选择未来的执行日期和时间。');
      return;
    }
    final changes = _changes();
    if (changes.isEmpty) {
      _complete(widget.schedule!);
      return;
    }
    setState(() {
      _busy = true;
      _error = '';
      _preflightMessage = '';
    });
    var submitting = false;
    try {
      final check = await _state!.api.preflightAutomation({
        ...changes,
        if (widget.schedule != null) 'scheduleId': widget.schedule!.id,
      });
      if (!mounted || !_current) return;
      if (_pluginBinding.isNotEmpty && _plugin && check['mode'] == 'direct') {
        throw const ApiFailure('当前 Hub 的定时计划未接入企业工作流。可在需求中运行此插件。');
      }
      final status = check['state'];
      final message = check['message']?.toString() ?? '执行条件尚未确认';
      setState(() => _preflightMessage = message);
      if (status == 'blocked' || !{'ready', 'waiting'}.contains(status)) {
        throw ApiFailure(message);
      }
      if (_enableOnCreate || widget.schedule?.enabled == true) {
        if (status != 'ready') {
          if (widget.schedule != null) {
            throw ApiFailure('执行条件尚未就绪，请先暂停计划后再编辑。$message');
          }
          throw ApiFailure(mobileText(context, '执行条件尚未就绪，可关闭“创建后启用”以保存暂停计划。'));
        }
        await ensureAutomationExecutionReady(
          _state!.api,
          configuration: {..._initial, ...changes},
          preflight: check,
          checkCurrent: () {
            if (!_current) throw const ApiFailure('账号已变化，请重新打开自动化。');
          },
        );
        if (!_current) return;
      }
      submitting = true;
      final saved = widget.schedule == null
          ? await _state!.api.createAutomation(changes)
          : await _state!.api.updateAutomation(widget.schedule!.id, changes);
      if (!_current) return;
      if (saved.id.isEmpty ||
          (widget.schedule != null && saved.id != widget.schedule!.id)) {
        throw const ApiFailure('保存回执缺少计划编号。', isNetwork: true);
      }
      if (widget.allowEnableOnCreate &&
          widget.schedule == null &&
          saved.configuration['enabled'] != _enableOnCreate) {
        throw const ApiFailure('保存回执中的启用状态不一致。', isNetwork: true);
      }
      _complete(saved);
    } on ApiFailure catch (error) {
      if (!_current) return;
      setState(() {
        _uncertain = submitting && (error.isNetwork || error.status >= 500);
        _error = _uncertain
            ? '保存结果尚未确认。请返回自动化列表刷新核对，勿重复创建；本页已停止再次提交。'
            : error.message;
      });
    } catch (_) {
      if (!_current) return;
      setState(() {
        _uncertain = submitting;
        _error = submitting
            ? '保存结果尚未确认。请返回自动化列表刷新核对，勿重复创建；本页已停止再次提交。'
            : '暂时无法检查执行条件，请重试。填写内容已保留。';
      });
    } finally {
      if (_current) setState(() => _busy = false);
    }
  }

  void _complete(AutomationSchedule saved) {
    if (widget.onSaved != null) {
      widget.onSaved!(saved);
    } else {
      Navigator.pop(context, saved);
    }
  }

  @override
  void dispose() {
    _title.dispose();
    _note.dispose();
    _zone.dispose();
    super.dispose();
  }

  List<Map<String, dynamic>> _pluginFields(Map<String, dynamic> plugin) {
    final fields = plugin['inputs'];
    return fields is List
        ? fields.whereType<Map>().map(Map<String, dynamic>.from).toList()
        : const <Map<String, dynamic>>[];
  }

  Map<String, dynamic>? _selectedPlugin() {
    for (final row in _plugins) {
      if (row['bindingId'] == _pluginBinding) return row;
    }
    return null;
  }

  Widget _pluginEditor() {
    final selected = _selectedPlugin();
    final fields = selected == null
        ? const <Map<String, dynamic>>[]
        : _pluginFields(selected);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (_loading) const LinearProgressIndicator(),
        MobileSelectField<String>(
          compact: true,
          key: ValueKey('automation-plugin-$_pluginBinding-${_plugins.length}'),
          initialValue: selected == null ? null : _pluginBinding,
          decoration: InputDecoration(labelText: mobileText(context, '自动化插件')),
          items: [
            if (_pluginBinding.isNotEmpty && selected == null)
              DropdownMenuItem(
                value: _pluginBinding,
                child: Text(mobileText(context, '原插件已停用或无权使用')),
              ),
            for (final plugin in _plugins)
              DropdownMenuItem(
                value: plugin['bindingId'] as String,
                enabled: plugin['runnable'] != false,
                child: Text(
                  (plugin['name'] ?? plugin['key']).toString() +
                      (plugin['runnable'] == false ? ' · 暂不可用' : ''),
                  overflow: TextOverflow.ellipsis,
                ),
              ),
          ],
          onChanged: _locked || _loading
              ? null
              : (value) => setState(() {
                  _pluginBinding = value ?? '';
                  _pluginInputs = <String, dynamic>{};
                }),
        ),
        if (selected != null &&
            (selected['description']?.toString() ?? '').isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Text(selected['description'].toString()),
          ),
        for (final field in fields) _pluginField(field),
        TextButton.icon(
          onPressed: _locked || _loading ? null : _loadPlugins,
          icon: const Icon(Icons.refresh),
          label: Text(mobileText(context, '刷新插件配置')),
        ),
      ],
    );
  }

  Widget _pluginField(Map<String, dynamic> field) {
    final key = field['key']?.toString() ?? '';
    final type = field['type']?.toString() ?? 'text';
    final label = field['label']?.toString() ?? key;
    final required = field['required'] == true;
    final current = _pluginInputs[key];
    final help = field['description']?.toString() ?? '';
    if (type == 'boolean') {
      return SwitchListTile.adaptive(
        contentPadding: EdgeInsets.zero,
        title: Text(label + (required ? ' *' : '')),
        subtitle: help.isEmpty ? null : Text(help),
        value: current == true,
        onChanged: _locked
            ? null
            : (value) => setState(() => _pluginInputs[key] = value),
      );
    }
    if (type == 'select') {
      final options = (field['options'] as List? ?? const [])
          .whereType<Map>()
          .map((item) => Map<String, dynamic>.from(item))
          .toList(growable: false);
      return Padding(
        padding: const EdgeInsets.only(top: 12),
        child: MobileSelectField<String>(
          platformChoices: true,
          compact: true,
          initialValue: current?.toString().isEmpty == true
              ? null
              : current?.toString(),
          decoration: InputDecoration(
            labelText: label + (required ? ' *' : ''),
          ),
          items: [
            for (final option in options)
              DropdownMenuItem(
                value: option['value'].toString(),
                child: Text(
                  option['label']?.toString() ?? option['value'].toString(),
                ),
              ),
          ],
          onChanged: _locked
              ? null
              : (value) => setState(() => _pluginInputs[key] = value ?? ''),
        ),
      );
    }
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: TextFormField(
        initialValue: current?.toString() ?? field['default']?.toString() ?? '',
        enabled: !_locked,
        minLines: type == 'textarea' ? 3 : 1,
        maxLines: type == 'textarea' ? 6 : 1,
        keyboardType: type == 'number'
            ? const TextInputType.numberWithOptions(decimal: true)
            : null,
        decoration: InputDecoration(
          labelText: label + (required ? ' *' : ''),
          hintText: field['placeholder']?.toString(),
          helperText: help.isEmpty ? null : help,
        ),
        onChanged: (value) =>
            _pluginInputs[key] = type == 'number' && value.isNotEmpty
            ? num.tryParse(value) ?? value
            : value,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    MobileScope.of(context);
    if (!_current) {
      return Center(child: Text(mobileText(context, '账号已变化，请关闭后重新打开自动化。')));
    }
    final selectedKnown = _agents.any((row) => row['key'] == _agent);
    final colors = GroupedFormPalette.of(context);
    final frequency = MobileSelectField<String>(
      platformChoices: true,
      rowBuilder: (context, value, onTap) => InkWell(
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 4),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              Row(
                children: [
                  MobileOutlineIcon(
                    Icons.calendar_today_outlined,
                    size: 16,
                    color: colors.secondary,
                  ),
                  const SizedBox(width: 5),
                  Flexible(
                    child: Text(
                      mobileText(context, '执行频率'),
                      style: TextStyle(fontSize: 12, color: colors.secondary),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 4),
              Row(
                children: [
                  Expanded(
                    child: DefaultTextStyle.merge(
                      style: TextStyle(
                        fontSize: 16,
                        height: 1.25,
                        fontWeight: FontWeight.w600,
                        color: colors.ink,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      child: value,
                    ),
                  ),
                  MobileOutlineIcon(
                    Icons.expand_more_rounded,
                    size: 17,
                    color: colors.secondary,
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
      key: ValueKey('automation-frequency-$_every'),
      initialValue: _every,

      decoration: InputDecoration(labelText: mobileText(context, '执行频率')),
      items: [
        for (final item in const [
          ('daily', '每天'),
          ('hourly', '每小时'),
          ('weekly', '每周'),
          ('once', '仅一次'),
        ])
          DropdownMenuItem(
            value: item.$1,
            child: Text(mobileText(context, item.$2)),
          ),
        if (!{'daily', 'weekly', 'hourly', 'once'}.contains(_every))
          DropdownMenuItem(
            value: _every,
            child: Text(
              mobileText(context, switch (_every) {
                'monthly' => '每月',
                'custom' => '自定义',
                _ => _every,
              }),
            ),
          ),
      ],
      onChanged: _locked || _preserveTiming
          ? null
          : (value) => setState(() {
              _calendar = null;
              _every = value!;
            }),
    );
    final clock = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Row(
          children: [
            MobileOutlineIcon(
              Icons.schedule_rounded,
              size: 16,
              color: colors.secondary,
            ),
            const SizedBox(width: 5),
            Flexible(
              child: Text(
                mobileText(context, '执行时间'),
                style: TextStyle(fontSize: 12, color: colors.secondary),
              ),
            ),
          ],
        ),
        AutomationClockFields(
          hour: _hour,
          minute: _minute,
          hourly: _every == 'hourly',
          enabled: !_locked,
          onChanged: (hour, minute) => setState(() {
            _hour = hour;
            _minute = minute;
          }),
        ),
      ],
    );
    return Material(
      color: colors.background,
      child: PopScope(
        canPop: !_busy,
        child: Form(
          key: _form,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Expanded(
                child: SingleChildScrollView(
                  controller: widget.scrollController,
                  padding: const EdgeInsets.fromLTRB(14, 6, 14, 14),
                  keyboardDismissBehavior:
                      ScrollViewKeyboardDismissBehavior.onDrag,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      GroupedFormPanel(
                        key: const Key('automation-writing-group'),
                        children: [
                          TextFormField(
                            key: const Key('automation-title'),
                            controller: _title,
                            enabled: !_locked,
                            maxLength: 200,
                            style: TextStyle(
                              fontSize: 16,
                              height: 1.35,
                              fontWeight: FontWeight.w600,
                              color: colors.ink,
                            ),
                            minLines: 1,
                            maxLines: 3,
                            decoration: groupedWritingDecoration(
                              context,
                              mobileText(context, '计划名称'),
                            ),
                            validator: (value) =>
                                value == null || value.trim().isEmpty
                                ? mobileText(context, '请填写计划名称')
                                : null,
                          ),
                          const GroupedFormDivider(),
                          TextFormField(
                            key: const Key('automation-note'),
                            controller: _note,
                            enabled: !_locked,
                            minLines: 2,
                            maxLines: 8,
                            maxLength: 50000,
                            style: TextStyle(
                              fontSize: 16,
                              height: 1.5,
                              color: colors.ink,
                            ),
                            decoration: groupedWritingDecoration(
                              context,
                              mobileText(context, '每次需要完成什么'),
                              hint: mobileText(context, '说明目标、资料来源和完成标准'),
                            ),
                            validator: (value) =>
                                value == null || value.trim().isEmpty
                                ? mobileText(context, '请填写执行要求')
                                : null,
                          ),
                        ],
                      ),
                      const SizedBox(height: 10),
                      GroupedFormPanel(
                        key: const Key('automation-timing-group'),
                        title: mobileText(context, '运行时间'),
                        children: [
                          if (!_preserveTiming && _every != 'once')
                            LayoutBuilder(
                              builder: (context, size) {
                                if (size.maxWidth < 240 ||
                                    MediaQuery.textScalerOf(context).scale(1) >
                                        1.4) {
                                  return Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.stretch,
                                    children: [
                                      frequency,
                                      const SizedBox(height: 8),
                                      clock,
                                    ],
                                  );
                                }
                                return Row(
                                  children: [
                                    Expanded(child: frequency),
                                    const SizedBox(width: 12),
                                    SizedBox(
                                      height: 42,
                                      child: VerticalDivider(
                                        width: 1,
                                        color: colors.line,
                                      ),
                                    ),
                                    const SizedBox(width: 12),
                                    Expanded(child: clock),
                                  ],
                                );
                              },
                            )
                          else
                            frequency,
                          if (const {
                            'daily',
                            'hourly',
                            'weekly',
                            'monthly',
                            'custom',
                            'once',
                          }.contains(_every))
                            Align(
                              alignment: AlignmentDirectional.centerStart,
                              child: TextButton.icon(
                                onPressed: _locked ? null : _editCalendar,
                                icon: const Icon(
                                  Icons.calendar_month_outlined,
                                  size: 18,
                                ),
                                label: Text(mobileText(context, '编辑执行周期与日期范围')),
                              ),
                            ),
                          if (_preserveTiming) ...[
                            const SizedBox(height: 10),
                            Text(
                              mobileText(context, '当前周期规则已保留，保存时按该规则执行。'),
                              key: const Key('automation-preserved-timing'),
                              style: Theme.of(context).textTheme.bodySmall,
                            ),
                          ],
                          if (_every == 'weekly' && !_preserveTiming) ...[
                            const SizedBox(height: 12),
                            MobileSelectField<int>(
                              platformChoices: true,
                              compact: true,
                              initialValue: _weekday,
                              decoration: InputDecoration(
                                labelText: mobileText(context, '星期'),
                              ),
                              items: [
                                for (var day = 1; day <= 7; day++)
                                  DropdownMenuItem(
                                    value: day,
                                    child: Text(
                                      mobileText(
                                        context,
                                        const [
                                          '星期一',
                                          '星期二',
                                          '星期三',
                                          '星期四',
                                          '星期五',
                                          '星期六',
                                          '星期日',
                                        ][day - 1],
                                      ),
                                    ),
                                  ),
                              ],
                              onChanged: _locked
                                  ? null
                                  : (value) =>
                                        setState(() => _weekday = value!),
                            ),
                          ],

                          if (_every == 'once' && !_preserveTiming)
                            AutomationDateTimeFields(
                              value: _once,
                              zone: _zone.text,
                              enabled: !_locked,
                              onChanged: (value) =>
                                  setState(() => _once = value),
                            ),
                          if (!_preserveTiming) ...[
                            const SizedBox(height: 6),
                            const GroupedFormDivider(),
                            const SizedBox(height: 10),
                            Text(
                              mobileText(
                                context,
                                '按 {0} 执行，到点后通常在 2 分钟内开始',
                                values: [
                                  _zone.text == 'Asia/Shanghai'
                                      ? mobileText(context, '北京时间')
                                      : _zone.text,
                                ],
                              ),
                              style: Theme.of(context).textTheme.bodySmall,
                            ),
                          ],
                        ],
                      ),
                      const SizedBox(height: 12),
                      GroupedFormPanel(
                        key: const Key('automation-execution-group'),
                        title: mobileText(context, '执行配置'),
                        trailing: _plugin
                            ? null
                            : TextButton.icon(
                                onPressed: _locked || _loading
                                    ? null
                                    : _loadAgents,
                                style: TextButton.styleFrom(
                                  foregroundColor: colors.accent,
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 4,
                                  ),
                                ),
                                icon: const MobileOutlineIcon(
                                  Icons.refresh,
                                  size: 17,
                                ),
                                label: Text(mobileText(context, '刷新执行底座')),
                              ),
                        children: [
                          if (widget.schedule == null) ...[
                            SegmentedButton<String>(
                              style: SegmentedButton.styleFrom(
                                backgroundColor: colors.neutral,
                                foregroundColor: colors.secondary,
                                selectedBackgroundColor: colors.accentSoft,
                                selectedForegroundColor: colors.accent,
                                side: BorderSide(color: colors.line),
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 4,
                                ),
                                shape: RoundedRectangleBorder(
                                  borderRadius: BorderRadius.circular(9),
                                ),
                              ),
                              segments: [
                                ButtonSegment(
                                  value: 'direct',
                                  label: Text(mobileText(context, '直接执行')),
                                ),
                                ButtonSegment(
                                  value: 'plugin',
                                  label: Text(mobileText(context, '插件自动化')),
                                ),
                              ],
                              selected: {_plugin ? 'plugin' : 'direct'},
                              onSelectionChanged: _locked
                                  ? null
                                  : (value) {
                                      final usePlugin = value.first == 'plugin';
                                      setState(() => _pluginMode = usePlugin);
                                      if (usePlugin && _plugins.isEmpty) {
                                        _loadPlugins();
                                      }
                                    },
                            ),
                            const SizedBox(height: 12),
                          ],
                          if (_plugin)
                            if (_initial['personalPluginKey']
                                        ?.toString()
                                        .isNotEmpty ==
                                    true &&
                                _pluginBinding.isEmpty)
                              Text(
                                mobileText(
                                  context,
                                  '执行方式：{0}\n个人插件和参数保持原配置，保存前由服务端校验。',
                                  values: [
                                    _initial['personalPluginKey'].toString(),
                                  ],
                                ),
                              )
                            else
                              _pluginEditor()
                          else ...[
                            if (_loading) const LinearProgressIndicator(),
                            MobileSelectField<String>(
                              compact: true,
                              rowBuilder: (context, value, onTap) =>
                                  GroupedFormRow(
                                    icon: Icons.desktop_windows_outlined,
                                    label: mobileText(context, '执行底座'),
                                    valueWidget: value,
                                    onTap: onTap,
                                  ),
                              key: ValueKey(
                                'automation-agent-$_agent-${_agents.length}',
                              ),
                              initialValue: _agent.isEmpty ? null : _agent,
                              decoration: InputDecoration(
                                labelText: mobileText(context, '执行底座'),
                              ),
                              items: [
                                if (_agent.isNotEmpty && !selectedKnown)
                                  DropdownMenuItem(
                                    value: _agent,
                                    child: Text(
                                      mobileText(
                                        context,
                                        '原执行底座 · {0}',
                                        values: [_agent],
                                      ),
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                  ),
                                for (final agent in _agents)
                                  DropdownMenuItem(
                                    value: agent['key'] as String,
                                    enabled: agent['available'] != false,
                                    child: Text(
                                      (agent['name'] ?? agent['key'])
                                              .toString() +
                                          ((agent['locationLabel']
                                                      ?.toString()
                                                      .isNotEmpty ??
                                                  false)
                                              ? ' · ${agent['locationLabel']}'
                                              : '') +
                                          (agent['available'] == false
                                              ? ' · 暂不可用'
                                              : ''),
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                  ),
                              ],
                              onChanged: _locked || _loading
                                  ? null
                                  : (value) =>
                                        setState(() => _agent = value ?? ''),
                            ),
                            if (_directoryError.isNotEmpty)
                              Padding(
                                key: _directoryNotice,
                                padding: const EdgeInsets.only(top: 8),
                                child: Text(
                                  mobileText(context, _directoryError),
                                ),
                              ),
                            const GroupedFormDivider(),
                            GroupedFormRow(
                              key: const Key('automation-model'),
                              icon: Icons.auto_awesome_outlined,
                              label: mobileText(context, '执行模型'),
                              value: _modelSource == 'device'
                                  ? mobileText(context, '电脑本地模型')
                                  : _modelName.isEmpty
                                  ? mobileText(context, '自动选择')
                                  : _modelName,
                              onTap: _locked
                                  ? null
                                  : () async {
                                      final selected =
                                          await showWorkModelPicker(context);
                                      if (!_current || selected == null) return;
                                      setState(() {
                                        _modelName = selected.name;
                                        _modelSource = 'managed';
                                      });
                                    },
                            ),
                            if (_modelName.isNotEmpty ||
                                _modelSource == 'device')
                              TextButton(
                                onPressed: _locked
                                    ? null
                                    : () => setState(() {
                                        _modelName = '';
                                        _modelSource = 'managed';
                                      }),
                                child: Text(mobileText(context, '恢复自动选择模型')),
                              ),
                          ],
                        ],
                      ),
                      const SizedBox(height: 12),
                      GroupedFormPanel(
                        padding: const EdgeInsets.symmetric(horizontal: 14),
                        children: [
                          ExpansionTile(
                            key: const Key('automation-advanced'),
                            leading: MobileOutlineIcon(
                              Icons.tune_rounded,
                              size: 18,
                              color: colors.secondary,
                            ),
                            dense: true,
                            tilePadding: EdgeInsets.zero,
                            childrenPadding: const EdgeInsets.only(
                              top: 8,
                              bottom: 12,
                            ),
                            title: Text(
                              mobileText(context, '更多设置'),
                              style: Theme.of(context).textTheme.titleSmall,
                            ),
                            children: [
                              TextFormField(
                                controller: _zone,
                                enabled: !_locked && !_preserveTiming,
                                onChanged: (_) => setState(() {}),
                                decoration: InputDecoration(
                                  labelText: mobileText(context, '计划时区'),
                                  hintText: 'Asia/Shanghai',
                                  isDense: true,
                                ),
                                validator: (value) =>
                                    value == null || value.trim().isEmpty
                                    ? mobileText(context, '请填写计划时区')
                                    : null,
                              ),
                              const SizedBox(height: 6),
                              MobileSelectField<int>(
                                platformChoices: true,
                                compact: true,
                                rowBuilder: (context, value, onTap) =>
                                    GroupedFormRow(
                                      icon: Icons.replay_rounded,
                                      label: mobileText(context, '失败后自动重试'),
                                      valueWidget: value,
                                      onTap: onTap,
                                    ),
                                key: const Key('automation-retry-limit'),
                                initialValue: _retryLimit,

                                decoration: InputDecoration(
                                  labelText: mobileText(context, '失败后自动重试'),
                                ),
                                items: [
                                  for (final count in {
                                    0,
                                    1,
                                    2,
                                    3,
                                    _retryLimit,
                                  }.toList()..sort())
                                    DropdownMenuItem(
                                      value: count,
                                      child: Text(
                                        count == 0
                                            ? mobileText(context, '不重试')
                                            : mobileText(
                                                context,
                                                "{0} 次",
                                                values: [count],
                                              ),
                                      ),
                                    ),
                                ],
                                onChanged: _locked
                                    ? null
                                    : (value) =>
                                          setState(() => _retryLimit = value!),
                              ),
                              if (_retryLimit > 0) ...[
                                const GroupedFormDivider(),
                                MobileSelectField<int>(
                                  platformChoices: true,
                                  compact: true,
                                  rowBuilder: (context, value, onTap) =>
                                      GroupedFormRow(
                                        icon: Icons.schedule_rounded,
                                        label: mobileText(context, '重试间隔'),
                                        valueWidget: value,
                                        onTap: onTap,
                                      ),
                                  key: const Key('automation-retry-delay'),
                                  initialValue: _retryDelay,
                                  decoration: InputDecoration(
                                    labelText: mobileText(context, '重试间隔'),
                                  ),
                                  items: [
                                    for (final minutes in {
                                      2,
                                      5,
                                      10,
                                      _retryDelay,
                                    }.toList()..sort())
                                      DropdownMenuItem(
                                        value: minutes,
                                        child: Text(
                                          mobileText(
                                            context,
                                            "{0} 分钟",
                                            values: [minutes],
                                          ),
                                        ),
                                      ),
                                  ],
                                  onChanged: _locked
                                      ? null
                                      : (value) => setState(
                                          () => _retryDelay = value!,
                                        ),
                                ),
                              ],
                              const SizedBox(height: 8),
                            ],
                          ),
                        ],
                      ),
                      const SizedBox(height: 12),
                      if (widget.schedule == null && widget.allowEnableOnCreate)
                        SwitchListTile.adaptive(
                          key: const Key('automation-enable-on-create'),
                          contentPadding: EdgeInsets.zero,
                          title: Text(mobileText(context, '创建后启用')),
                          subtitle: Text(mobileText(context, '开启后按设定时间执行')),
                          value: _enableOnCreate,
                          onChanged: _locked
                              ? null
                              : (value) {
                                  setState(() {
                                    _enableOnCreate = value;
                                    _error = '';
                                  });
                                },
                        )
                      else if (widget.schedule == null)
                        Text(
                          style: TextStyle(
                            fontSize: 12,
                            height: 1.4,
                            color: colors.secondary,
                          ),
                          mobileText(
                            context,
                            '先填写工作要求和时间。新计划保存为暂停状态，检查执行条件后再启用。',
                          ),
                        ),
                      if (_preflightMessage.isNotEmpty)
                        Padding(
                          padding: const EdgeInsets.symmetric(vertical: 8),
                          child: Text(_preflightMessage),
                        ),
                      if (_error.isNotEmpty)
                        Padding(
                          padding: const EdgeInsets.symmetric(vertical: 8),
                          child: Text(
                            _error,
                            style: TextStyle(
                              color: Theme.of(context).colorScheme.error,
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
              const GroupedFormDivider(),
              ColoredBox(
                color: colors.footer,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 10),
                  child: FilledButton(
                    style: colors.primaryButton,
                    onPressed: _locked ? null : _save,
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        MobileOutlineIcon(
                          widget.schedule == null && !_enableOnCreate
                              ? Icons.pause_circle_outline_rounded
                              : Icons.check_rounded,
                          size: 18,
                        ),
                        const SizedBox(width: 8),
                        Flexible(
                          child: Text(
                            _busy
                                ? mobileText(context, '正在检查并保存…')
                                : widget.schedule == null
                                ? mobileText(
                                    context,
                                    _enableOnCreate ? '启用自动化' : '保存为暂停计划',
                                  )
                                : mobileText(context, '保存更改'),
                            style: TextStyle(
                              fontFamily: colors.brand.fontFamily,
                              fontFamilyFallback: colors.brand.fontFallbacks,
                            ),
                          ),
                        ),
                      ],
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
}
