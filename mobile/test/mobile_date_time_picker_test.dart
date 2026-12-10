import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/automation_time_fields.dart';
import 'package:soduwork_mobile/ui/mobile_date_time_picker.dart';
import 'package:soduwork_mobile/ui/mobile_display_preferences.dart';

void main() {
  Widget app(
    TargetPlatform platform,
    Widget body, {
    MobileDisplayPreferences? prefs,
  }) => MaterialApp(
    theme: ThemeData(platform: platform),
    home: Scaffold(
      body: prefs == null
          ? body
          : MobileDisplayScope(preferences: prefs, child: body),
    ),
  );

  testWidgets(
    'iOS calendar honors the selected day, explicit acceptance and Chinese locale',
    (tester) async {
      DateTime? result;
      await tester.pumpWidget(
        app(
          TargetPlatform.iOS,
          Builder(
            builder: (context) => TextButton(
              onPressed: () async {
                result = await showMobileDatePicker(
                  context: context,
                  initialDate: DateTime(2028, 2, 28, 23, 59),
                  firstDate: DateTime(2028, 2, 1, 12),
                  lastDate: DateTime(2028, 3, 2, 11),
                  title: '期望完成',
                );
              },
              child: const Text('open'),
            ),
          ),
        ),
      );
      Future<void> open() async {
        await tester.tap(find.text('open'));
        await tester.pumpAndSettle();
      }

      await open();
      final wheel = tester.widget<CupertinoDatePicker>(
        find.byType(CupertinoDatePicker),
      );
      expect(wheel.initialDateTime, DateTime(2028, 2, 28));
      expect(wheel.minimumDate, DateTime(2028, 2, 1));
      expect(wheel.maximumDate, DateTime(2028, 3, 2));
      expect(
        Localizations.localeOf(
          tester.element(find.byType(CupertinoDatePicker)),
        ).languageCode,
        'zh',
      );
      wheel.onDateTimeChanged(DateTime(2028, 2, 29));
      expect(result, isNull);
      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
      expect(result, isNull);
      await open();
      tester
          .widget<CupertinoDatePicker>(find.byType(CupertinoDatePicker))
          .onDateTimeChanged(DateTime(2028, 2, 29));
      await tester.tap(find.text('确定'));
      await tester.pumpAndSettle();
      expect(result, DateTime(2028, 2, 29));
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('Android retains Material calendar and uses the app language', (
    tester,
  ) async {
    final prefs = MobileDisplayPreferences()..language = MobileLanguage.english;
    addTearDown(prefs.dispose);
    DateTime? date;
    await tester.pumpWidget(
      app(
        TargetPlatform.android,
        Builder(
          builder: (context) => TextButton(
            onPressed: () async {
              date = await showMobileDatePicker(
                context: context,
                initialDate: DateTime(2026, 2, 1),
                firstDate: DateTime(2026, 2, 2),
                lastDate: DateTime(2026, 2, 5),
                title: 'Start date',
              );
            },
            child: const Text('open'),
          ),
        ),
        prefs: prefs,
      ),
    );
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    expect(find.byType(CalendarDatePicker), findsOneWidget);
    expect(find.byType(CupertinoDatePicker), findsNothing);
    await tester.tap(find.text('OK'));
    await tester.pumpAndSettle();
    expect(date, DateTime(2026, 2, 2));
  });

  testWidgets(
    'one-off schedule retains Beijing wall time after selecting time then calendar day',
    (tester) async {
      DateTime? saved = DateTime.utc(2027, 1, 4, 16, 5);
      await tester.pumpWidget(
        app(
          TargetPlatform.iOS,
          AutomationDateTimeFields(
            value: saved,
            zone: 'Asia/Shanghai',
            enabled: true,
            onChanged: (value) => saved = value,
          ),
        ),
      );
      final field = find.byKey(const Key('automation-date'));
      expect(
        tester.widget<TextFormField>(field).controller?.text,
        '2027-01-05',
      );
      await tester.tap(find.byKey(const Key('automation-clock-picker')));
      await tester.pumpAndSettle();
      final wheel = tester.widget<CupertinoDatePicker>(
        find.byType(CupertinoDatePicker),
      );
      expect(wheel.use24hFormat, isTrue);
      wheel.onDateTimeChanged(DateTime(2000, 1, 1, 23, 59));
      await tester.tap(find.text('确定'));
      await tester.pumpAndSettle();
      expect(saved, DateTime.utc(2027, 1, 5, 15, 59));
      await tester.tap(find.byTooltip('选择日期'));
      await tester.pumpAndSettle();
      final picker = tester.widget<CupertinoDatePicker>(
        find.byType(CupertinoDatePicker),
      );
      picker.onDateTimeChanged(DateTime(2027, 1, 6));
      await tester.tap(find.text('确定'));
      await tester.pumpAndSettle();
      expect(saved, DateTime.utc(2027, 1, 6, 15, 59));
      expect(
        tester.widget<TextFormField>(field).controller?.text,
        '2027-01-06',
      );
    },
  );

  testWidgets(
    'hourly picker exposes only minutes and cancellation preserves schedule',
    (tester) async {
      var result = const TimeOfDay(hour: 4, minute: 15);
      await tester.pumpWidget(
        app(
          TargetPlatform.iOS,
          AutomationClockFields(
            hour: 4,
            minute: 15,
            hourly: true,
            enabled: true,
            onChanged: (h, m) => result = TimeOfDay(hour: h, minute: m),
          ),
        ),
      );
      Future<void> open() async {
        await tester.tap(find.byKey(const Key('automation-clock-picker')));
        await tester.pumpAndSettle();
        expect(find.byType(CupertinoDatePicker), findsNothing);
        await tester.drag(find.byType(CupertinoPicker), const Offset(0, -76));
        await tester.pumpAndSettle();
      }

      await open();
      await tester.tapAt(const Offset(5, 5));
      await tester.pumpAndSettle();
      expect(result, const TimeOfDay(hour: 4, minute: 15));
      await open();
      await tester.tap(find.text('确定'));
      await tester.pumpAndSettle();
      expect(result.hour, 4);
      expect(result.minute, isNot(15));
      expect(tester.takeException(), isNull);
    },
  );
}
