import 'mobile_input_border.dart';
import 'mobile_date_time_picker.dart';
import 'package:flutter/material.dart';
import 'mobile_display_preferences.dart';

// Beijing time has no daylight-saving transitions for current schedules.
// Other zones retain the existing device-time editor and its explicit label.
bool automationUsesBeijing(String zone) => zone.trim() == 'Asia/Shanghai';
DateTime automationDisplayTime(DateTime instant, String zone) =>
    automationUsesBeijing(zone)
    ? instant.toUtc().add(const Duration(hours: 8))
    : instant.toLocal();

DateTime? automationParseDate(String text, int hour, int minute, String zone) {
  final match = RegExp(r'^(\d{4})-(\d{2})-(\d{2})$').firstMatch(text.trim());
  if (match == null) return null;
  final year = int.parse(match[1]!);
  final month = int.parse(match[2]!);
  final day = int.parse(match[3]!);
  final value = DateTime.utc(year, month, day, hour, minute);
  if (value.year != year ||
      value.month != month ||
      value.day != day ||
      hour < 0 ||
      hour > 23 ||
      minute < 0 ||
      minute > 59) {
    return null;
  }
  return automationUsesBeijing(zone)
      ? value.subtract(const Duration(hours: 8))
      : DateTime(year, month, day, hour, minute).toUtc();
}

String _two(int value) => value.toString().padLeft(2, '0');
String _date(DateTime value) =>
    '${value.year.toString().padLeft(4, '0')}-${_two(value.month)}-${_two(value.day)}';

class AutomationClockFields extends StatelessWidget {
  final int hour;
  final int minute;
  final bool hourly;
  final bool enabled;
  final void Function(int hour, int minute) onChanged;
  const AutomationClockFields({
    super.key,
    required this.hour,
    required this.minute,
    this.hourly = false,
    required this.enabled,
    required this.onChanged,
  });

  @override
  Widget build(BuildContext context) {
    if (usesAppleDateTimePickers(context)) {
      final label = mobileText(context, hourly ? '每小时第几分' : '执行时间');
      final display = hourly
          ? '${_two(minute)} ${mobileText(context, '分钟')}'
          : '${_two(hour)}:${_two(minute)}';
      return Align(
        alignment: AlignmentDirectional.centerStart,
        child: TextButton(
          key: const Key('automation-clock-picker'),
          onPressed: !enabled
              ? null
              : () async {
                  final selected = await showAppleScheduleTimePicker(
                    context,
                    TimeOfDay(hour: hour, minute: minute),
                    minuteOnly: hourly,
                    title: label,
                  );
                  if (!context.mounted || selected == null) return;
                  final current = context.widget as AutomationClockFields;
                  if (current.enabled && current.hourly == hourly) {
                    current.onChanged(
                      current.hourly ? current.hour : selected.hour,
                      selected.minute,
                    );
                  }
                },
          style: TextButton.styleFrom(
            minimumSize: const Size(44, 44),
            padding: const EdgeInsets.symmetric(horizontal: 8),
          ),
          child: Text(
            display,
            semanticsLabel: '$label $display',
            style: const TextStyle(
              fontSize: 18,
              fontWeight: FontWeight.w600,
              fontFeatures: [FontFeature.tabularFigures()],
            ),
          ),
        ),
      );
    }
    return Wrap(
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        if (!hourly) ...[
          _ClockUnit(
            key: const Key('automation-hour'),
            value: hour,
            count: 24,
            label: mobileText(context, '小时'),
            enabled: enabled,
            onChanged: (value) => onChanged(value, minute),
          ),
          Text(':', style: Theme.of(context).textTheme.titleLarge),
        ],
        _ClockUnit(
          key: const Key('automation-minute'),
          value: minute,
          count: 60,
          label: mobileText(context, hourly ? '每小时第几分' : '分钟'),
          enabled: enabled,
          onChanged: (value) => onChanged(hour, value),
        ),
        if (hourly) Text(mobileText(context, '分钟')),
      ],
    );
  }
}

class _ClockUnit extends StatelessWidget {
  final int value;
  final int count;
  final String label;
  final bool enabled;
  final ValueChanged<int> onChanged;

  const _ClockUnit({
    super.key,
    required this.value,
    required this.count,
    required this.label,
    required this.enabled,
    required this.onChanged,
  });

  Future<void> _pick(BuildContext context) async {
    final choice = await showModalBottomSheet<int>(
      context: context,
      showDragHandle: true,
      builder: (sheet) => SafeArea(
        top: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(label, style: Theme.of(sheet).textTheme.titleMedium),
            const SizedBox(height: 8),
            Flexible(
              child: GridView.count(
                shrinkWrap: true,
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
                crossAxisCount: 5,
                mainAxisSpacing: 2,
                crossAxisSpacing: 2,
                children: [
                  for (var number = 0; number < count; number++)
                    Semantics(
                      selected: number == value,
                      child: TextButton(
                        style: number == value
                            ? TextButton.styleFrom(
                                backgroundColor: Theme.of(
                                  sheet,
                                ).colorScheme.surfaceContainerHigh,
                              )
                            : null,
                        onPressed: () => Navigator.pop(sheet, number),
                        child: Text(_two(number)),
                      ),
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
    if (!context.mounted || choice == null) return;
    final current = context.widget as _ClockUnit;
    if (current.enabled) current.onChanged(choice);
  }

  @override
  Widget build(BuildContext context) => Semantics(
    button: true,
    enabled: enabled,
    label: label,
    value: _two(value),
    excludeSemantics: true,
    onTap: enabled ? () => _pick(context) : null,
    child: InkWell(
      onTap: enabled ? () => _pick(context) : null,
      borderRadius: BorderRadius.circular(8),
      child: ConstrainedBox(
        constraints: const BoxConstraints(minWidth: 44, minHeight: 44),
        child: Align(
          alignment: Alignment.center,
          widthFactor: 1,
          heightFactor: 1,
          child: Text(
            _two(value),
            style: Theme.of(context).textTheme.titleLarge?.copyWith(
              fontSize: 18,
              height: 1.25,
              fontWeight: FontWeight.w600,
              fontFeatures: const [FontFeature.tabularFigures()],
            ),
          ),
        ),
      ),
    ),
  );
}

class AutomationDateTimeFields extends StatefulWidget {
  final DateTime? value;
  final String zone;
  final bool enabled;
  final ValueChanged<DateTime?> onChanged;
  const AutomationDateTimeFields({
    super.key,
    required this.value,
    required this.zone,
    required this.enabled,
    required this.onChanged,
  });
  @override
  State<AutomationDateTimeFields> createState() =>
      _AutomationDateTimeFieldsState();
}

class _AutomationDateTimeFieldsState extends State<AutomationDateTimeFields> {
  late final TextEditingController _dateText;
  late int _hour;
  late int _minute;
  @override
  void initState() {
    super.initState();
    final shown = automationDisplayTime(
      widget.value ?? DateTime.now().add(const Duration(minutes: 5)),
      widget.zone,
    );
    _dateText = TextEditingController(
      text: widget.value == null ? '' : _date(shown),
    );
    _hour = shown.hour;
    _minute = shown.minute;
  }

  @override
  void didUpdateWidget(covariant AutomationDateTimeFields oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.zone != widget.zone && widget.value != null) {
      final shown = automationDisplayTime(widget.value!, widget.zone);
      _dateText.text = _date(shown);
      _hour = shown.hour;
      _minute = shown.minute;
    }
  }

  void _changed() => widget.onChanged(
    automationParseDate(_dateText.text, _hour, _minute, widget.zone),
  );

  Future<void> _pickDate() async {
    final zone = widget.zone;
    final current = automationParseDate(_dateText.text, _hour, _minute, zone);
    final shown = automationDisplayTime(current ?? DateTime.now(), zone);
    final selected = await showMobileDatePicker(
      context: context,
      initialDate: DateTime(shown.year, shown.month, shown.day),
      firstDate: DateTime(1),
      lastDate: DateTime(9999, 12, 31),
      title: mobileText(
        context,
        automationUsesBeijing(zone) ? '执行日期 · 北京时间' : '执行日期 · 设备时间',
      ),
    );
    if (!mounted ||
        !widget.enabled ||
        selected == null ||
        widget.zone != zone) {
      return;
    }
    _dateText.text = _date(selected);
    _changed();
  }

  @override
  void dispose() {
    _dateText.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      TextFormField(
        key: const Key('automation-date'),
        controller: _dateText,
        enabled: widget.enabled,
        keyboardType: TextInputType.datetime,
        decoration: InputDecoration(
          labelText: mobileText(
            context,
            automationUsesBeijing(widget.zone) ? '执行日期 · 北京时间' : '执行日期 · 设备时间',
          ),
          hintText: 'YYYY-MM-DD',
          suffixIcon: IconButton(
            tooltip: mobileText(context, '选择日期'),
            onPressed: widget.enabled ? _pickDate : null,
            icon: const Icon(Icons.calendar_today_outlined, size: 19),
          ),
          isDense: true,
          contentPadding: const EdgeInsets.symmetric(
            horizontal: 12,
            vertical: 14,
          ),
          border: MobileInputBorder(borderRadius: BorderRadius.circular(10)),
        ),
        onChanged: (_) => _changed(),
        validator: (text) =>
            automationParseDate(text ?? '', _hour, _minute, widget.zone) == null
            ? mobileText(context, '请输入有效日期，如 2026-11-02')
            : null,
      ),
      Wrap(
        alignment: WrapAlignment.spaceBetween,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          Wrap(
            children: [
              for (final entry in const [(0, '今天'), (1, '明天')])
                TextButton(
                  onPressed: !widget.enabled
                      ? null
                      : () {
                          final now = automationDisplayTime(
                            DateTime.now(),
                            widget.zone,
                          );
                          _dateText.text = _date(
                            DateTime(now.year, now.month, now.day + entry.$1),
                          );
                          _changed();
                        },
                  child: Text(mobileText(context, entry.$2)),
                ),
            ],
          ),
          AutomationClockFields(
            hour: _hour,
            minute: _minute,
            enabled: widget.enabled,
            onChanged: (hour, minute) {
              setState(() {
                _hour = hour;
                _minute = minute;
              });
              _changed();
            },
          ),
        ],
      ),
    ],
  );
}
