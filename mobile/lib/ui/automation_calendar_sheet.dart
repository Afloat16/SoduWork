import 'package:flutter/material.dart';

import 'automation_time_fields.dart';
import 'mobile_date_time_picker.dart';
import 'mobile_display_preferences.dart';
import 'mobile_sheet.dart';
import 'mobile_sheet_pages.dart';
import 'mobile_select_field.dart';

Future<Map<String, dynamic>?> editAutomationCalendar(
  BuildContext context,
  Map<String, dynamic> current,
) {
  final nested = MobileSheetPages.maybeOf(context) != null;
  final presenter = Navigator.of(context);
  return showMobileSheet<Map<String, dynamic>>(
    context,
    title: mobileText(context, '编辑执行周期'),
    builder: (sheetContext, scroll) => _CalendarFields(
      initial: current,
      scroll: scroll,
      onApply: (value) =>
          (nested ? Navigator.of(sheetContext) : presenter).pop(value),
    ),
  );
}

class _CalendarFields extends StatefulWidget {
  final Map<String, dynamic> initial;
  final ScrollController scroll;
  final ValueChanged<Map<String, dynamic>> onApply;
  const _CalendarFields({
    required this.initial,
    required this.scroll,
    required this.onApply,
  });

  @override
  State<_CalendarFields> createState() => _CalendarFieldsState();
}

class _CalendarFieldsState extends State<_CalendarFields> {
  final _form = GlobalKey<FormState>();
  late String every, monthDays, policy, rule, start, end, zone;
  late int hour, minute;
  late Set<int> weekdays;

  @override
  void initState() {
    super.initState();
    final x = widget.initial;
    every = x['every'] as String? ?? 'daily';
    monthDays = every == 'monthly'
        ? (x['monthDays'] as List? ?? []).join(', ')
        : '';
    if (monthDays.isEmpty) monthDays = '1';
    policy = x['monthDayPolicy'] as String? ?? 'skip';
    rule = x['customRule'] as String? ?? '';
    zone = x['timeZone'] as String? ?? 'Asia/Shanghai';
    start = x['startDate'] as String? ?? '';
    end = x['endDate'] as String? ?? '';
    hour = (x['atHour'] as num? ?? 9).toInt();
    minute = (x['atMinute'] as num? ?? 0).toInt();
    weekdays = every == 'weekly'
        ? (x['weekdays'] as List? ?? []).whereType<int>().toSet()
        : <int>{};
    if (weekdays.isEmpty) weekdays.add(x['weekday'] as int? ?? 1);
  }

  String t(String value) => mobileText(context, value);

  List<int>? parseDays(String? value) {
    final parts = (value ?? '').trim().split(RegExp(r'[,，、\s]+'));
    final days = <int>{};
    for (final part in parts) {
      final day = int.tryParse(part);
      if (day == null || day < 1 || day > 31) return null;
      days.add(day);
    }
    return days.toList()..sort();
  }

  Future<void> pickDate(bool first) async {
    final old = first ? start : end;
    final selected = await showMobileDatePicker(
      context: context,
      initialDate: DateTime.tryParse(old) ?? DateTime.now(),
      firstDate: DateTime(1900),
      lastDate: DateTime(9999, 12, 31),
      title: t(first ? '开始日期' : '结束日期'),
    );
    if (!mounted || selected == null) return;
    final date = selected.toIso8601String().split('T').first;
    setState(() {
      if (first) {
        start = date;
      } else {
        end = date;
      }
    });
  }

  Widget dateField(bool first) {
    final value = first ? start : end;
    final label = t(first ? '开始日期' : '结束日期');
    return Row(
      children: [
        Expanded(
          child: OutlinedButton.icon(
            onPressed: () => pickDate(first),
            icon: const Icon(Icons.event_outlined, size: 18),
            label: Text(value.isEmpty ? label : '$label · $value'),
          ),
        ),
        if (value.isNotEmpty)
          IconButton(
            tooltip: t('清除'),
            icon: const Icon(Icons.close, size: 18),
            onPressed: () => setState(() {
              if (first) {
                start = '';
              } else {
                end = '';
              }
            }),
          ),
      ],
    );
  }

  void apply() {
    if (!_form.currentState!.validate()) return;
    final days = weekdays.toList()..sort();
    widget.onApply(<String, dynamic>{
      'every': every,
      'timeZone': zone.trim(),
      'startDate': every == 'once' || every == 'custom' ? null : start,
      'endDate': every == 'once' || every == 'custom' ? null : end,
      if (every != 'once' && every != 'custom') ...{
        'atHour': hour,
        'atMinute': minute,
      },
      if (every == 'weekly') ...{'weekdays': days, 'weekday': days.first},
      if (every == 'monthly') ...{
        'monthDays': parseDays(monthDays),
        'monthDayPolicy': policy,
      },
      if (every == 'custom') 'customRule': rule.trim(),
    });
  }

  @override
  Widget build(BuildContext context) => Form(
    key: _form,
    child: ListView(
      controller: widget.scroll,
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
      children: [
        MobileSelectField<String>(
          platformChoices: true,
          initialValue: every,
          decoration: InputDecoration(labelText: t('执行频率')),
          items: [
            for (final i in const [
              ('daily', '每天'),
              ('hourly', '每小时'),
              ('weekly', '每周'),
              ('monthly', '每月'),
              ('custom', '自定义'),
              ('once', '仅一次'),
            ])
              DropdownMenuItem(value: i.$1, child: Text(t(i.$2))),
          ],
          onChanged: (v) {
            if (v != null) setState(() => every = v);
          },
        ),
        if (every != 'once') ...[
          const SizedBox(height: 12),
          TextFormField(
            key: const ValueKey('calendar-zone'),
            initialValue: zone,
            decoration: InputDecoration(
              labelText: t('计划时区'),
              hintText: 'Asia/Shanghai',
            ),
            onChanged: (v) => zone = v,
            validator: (v) => (v ?? '').trim().isEmpty ? t('请填写计划时区') : null,
          ),
        ],
        if (every != 'once' && every != 'custom') ...[
          const SizedBox(height: 8),
          AutomationClockFields(
            hour: hour,
            minute: minute,
            hourly: every == 'hourly',
            enabled: true,
            onChanged: (h, m) => setState(() {
              hour = h;
              minute = m;
            }),
          ),
        ],
        if (every == 'weekly') ...[
          const SizedBox(height: 12),
          Text(t('重复日期')),
          Wrap(
            spacing: 6,
            children: [
              for (final pair in const [
                '周一',
                '周二',
                '周三',
                '周四',
                '周五',
                '周六',
                '周日',
              ].indexed)
                FilterChip(
                  label: Text(t(pair.$2)),
                  selected: weekdays.contains(pair.$1 + 1),
                  onSelected: (add) => setState(() {
                    if (add) {
                      weekdays.add(pair.$1 + 1);
                    } else if (weekdays.length > 1) {
                      weekdays.remove(pair.$1 + 1);
                    }
                  }),
                ),
            ],
          ),
        ],
        if (every == 'monthly') ...[
          const SizedBox(height: 12),
          TextFormField(
            key: const ValueKey('month-days'),
            initialValue: monthDays,
            decoration: InputDecoration(
              labelText: t('每月几号执行'),
              hintText: '1, 15, 31',
            ),
            onChanged: (v) => monthDays = v,
            validator: (v) =>
                parseDays(v) == null ? t('请输入 1 至 31 之间的日期，用逗号分隔') : null,
          ),
          const SizedBox(height: 10),
          MobileSelectField<String>(
            platformChoices: true,
            initialValue: policy,
            decoration: InputDecoration(labelText: t('当月没有该日时')),
            items: [
              DropdownMenuItem(value: 'skip', child: Text(t('跳过该日'))),
              DropdownMenuItem(value: 'last_day', child: Text(t('改为月末最后一天'))),
            ],
            onChanged: (v) {
              if (v != null) setState(() => policy = v);
            },
          ),
        ],
        if (every == 'custom') ...[
          const SizedBox(height: 12),
          TextFormField(
            key: const ValueKey('custom-rule'),
            initialValue: rule,
            minLines: 3,
            maxLines: 8,
            decoration: InputDecoration(
              labelText: t('日历重复规则'),
              hintText:
                  'DTSTART;TZID=Asia/Shanghai:20270101T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO,FR',
            ),
            onChanged: (v) => rule = v,
            validator: (v) => (v ?? '').trim().isEmpty ? t('请填写日历重复规则') : null,
          ),
        ],
        if (every != 'once' && every != 'custom') ...[
          const SizedBox(height: 12),
          dateField(true),
          dateField(false),
          FormField<void>(
            validator: (_) =>
                start.isNotEmpty && end.isNotEmpty && end.compareTo(start) < 0
                ? t('结束日期不能早于开始日期')
                : null,
            builder: (f) => f.hasError
                ? Text(
                    f.errorText!,
                    style: TextStyle(
                      color: Theme.of(context).colorScheme.error,
                    ),
                  )
                : const SizedBox.shrink(),
          ),
        ],
        const SizedBox(height: 16),
        FilledButton(onPressed: apply, child: Text(t('应用到表单'))),
      ],
    ),
  );
}
