import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';

import 'mobile_display_preferences.dart';

bool usesAppleDateTimePickers(BuildContext context) =>
    Theme.of(context).platform == TargetPlatform.iOS;

Locale _pickerLocale(BuildContext context) =>
    MobileDisplayScope.maybeOf(context)?.language == MobileLanguage.english
    ? const Locale('en')
    : const Locale('zh');

Widget _localized(BuildContext context, Locale locale, Widget child) =>
    Localizations.override(
      context: context,
      locale: locale,
      delegates: GlobalMaterialLocalizations.delegates,
      child: child,
    );

Future<DateTime?> showMobileDatePicker({
  required BuildContext context,
  required DateTime initialDate,
  required DateTime firstDate,
  required DateTime lastDate,
  required String title,
}) {
  final first = DateUtils.dateOnly(firstDate);
  final last = DateUtils.dateOnly(lastDate);
  final day = DateUtils.dateOnly(initialDate);
  final initial = day.isBefore(first)
      ? first
      : (day.isAfter(last) ? last : day);
  final locale = _pickerLocale(context);
  if (!usesAppleDateTimePickers(context)) {
    return showDatePicker(
      context: context,
      initialDate: initial,
      firstDate: first,
      lastDate: last,
      helpText: title,
      builder: (sheet, child) => _localized(sheet, locale, child!),
    );
  }
  return _showWheel<DateTime>(
    context: context,
    title: title,
    initial: initial,
    wheel: (change) => CupertinoDatePicker(
      mode: CupertinoDatePickerMode.date,
      initialDateTime: initial,
      minimumDate: first,
      maximumDate: last,
      minimumYear: first.year,
      maximumYear: last.year,
      onDateTimeChanged: (date) => change(DateUtils.dateOnly(date)),
    ),
  );
}

Future<TimeOfDay?> showAppleScheduleTimePicker(
  BuildContext context,
  TimeOfDay initial, {
  required bool minuteOnly,
  required String title,
}) => _showWheel<TimeOfDay>(
  context: context,
  title: title,
  initial: initial,
  wheel: (change) => minuteOnly
      ? _MinuteWheel(
          initial: initial.minute,
          onChanged: (minute) => change(initial.replacing(minute: minute)),
        )
      : CupertinoDatePicker(
          mode: CupertinoDatePickerMode.time,
          use24hFormat: true,
          initialDateTime: DateTime(2000, 1, 1, initial.hour, initial.minute),
          onDateTimeChanged: (time) => change(TimeOfDay.fromDateTime(time)),
        ),
);

Future<T?> _showWheel<T>({
  required BuildContext context,
  required String title,
  required T initial,
  required Widget Function(ValueChanged<T>) wheel,
}) {
  final locale = _pickerLocale(context);
  final colors = Theme.of(context).colorScheme;
  var pending = initial;
  return showCupertinoModalPopup<T>(
    context: context,
    useRootNavigator: false,
    semanticsDismissible: true,
    requestFocus: true,
    builder: (sheet) => _localized(
      sheet,
      locale,
      Builder(
        builder: (localized) {
          final labels = MaterialLocalizations.of(localized);
          return CupertinoTheme(
            data: CupertinoTheme.of(localized).copyWith(
              primaryColor: colors.primary,
              brightness: colors.brightness,
            ),
            child: ColoredBox(
              color: colors.surface,
              child: SafeArea(
                top: false,
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Row(
                      children: [
                        CupertinoButton(
                          padding: const EdgeInsets.symmetric(horizontal: 16),
                          onPressed: () => Navigator.pop(sheet),
                          child: Text(labels.cancelButtonLabel),
                        ),
                        Expanded(
                          child: Text(
                            title,
                            textAlign: TextAlign.center,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              color: colors.onSurface,
                              fontSize: 15,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                        CupertinoButton(
                          padding: const EdgeInsets.symmetric(horizontal: 16),
                          onPressed: () => Navigator.pop(sheet, pending),
                          child: Text(labels.okButtonLabel),
                        ),
                      ],
                    ),
                    Flexible(
                      child: SizedBox(
                        height: 216,
                        width: double.infinity,
                        child: wheel((value) => pending = value),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          );
        },
      ),
    ),
  );
}

class _MinuteWheel extends StatefulWidget {
  const _MinuteWheel({required this.initial, required this.onChanged});
  final int initial;
  final ValueChanged<int> onChanged;

  @override
  State<_MinuteWheel> createState() => _MinuteWheelState();
}

class _MinuteWheelState extends State<_MinuteWheel> {
  late final controller = FixedExtentScrollController(
    initialItem: widget.initial,
  );

  @override
  void dispose() {
    controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => CupertinoPicker.builder(
    scrollController: controller,
    itemExtent: 38,
    childCount: 60,
    onSelectedItemChanged: widget.onChanged,
    itemBuilder: (context, index) =>
        Center(child: Text(index.toString().padLeft(2, '0'))),
  );
}
