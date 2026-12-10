import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/automation_notice.dart';
import 'package:soduwork_mobile/ui/mobile_display_preferences.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

const _longMessage =
    '任务准备完成。\n'
    '正在等待获授权的云端执行环境。\n'
    '当前环境尚未确认可用的执行底座。\n'
    '请检查环境名称和执行方式。\n'
    '完整说明尾部：保留此原因以便处理。';

AutomationNotice _notice(String message, {Key? key}) => AutomationNotice(
  key: key,
  icon: Icons.error_outline_rounded,
  color: Colors.red.shade800,
  background: Colors.red.shade50,
  message: message,
);

Widget _host(
  Widget child, {
  double width = 320,
  double scale = 1,
  bool scroll = true,
  TextDirection direction = TextDirection.ltr,
  MobileDisplayPreferences? preferences,
}) {
  final app = MaterialApp(
    theme: SoduWorkTheme.light(),
    home: Scaffold(
      body: MediaQuery(
        data: MediaQueryData(textScaler: TextScaler.linear(scale)),
        child: Directionality(
          textDirection: direction,
          child: Align(
            alignment: Alignment.topLeft,
            child: SizedBox(
              width: width,
              child: scroll ? SingleChildScrollView(child: child) : child,
            ),
          ),
        ),
      ),
    ),
  );
  return preferences == null
      ? app
      : MobileDisplayScope(preferences: preferences, child: app);
}

void main() {
  testWidgets('short notices have no unnecessary expansion control', (
    tester,
  ) async {
    await tester.pumpWidget(_host(_notice('稍后重试。'), scale: 2));
    expect(find.text('稍后重试。'), findsOneWidget);
    expect(find.byType(TextButton), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('overflow follows the available width and current text scale', (
    tester,
  ) async {
    const message =
        'Ready ready ready ready ready ready ready ready ready ready.';
    await tester.pumpWidget(_host(_notice(message), width: 390));
    expect(find.byType(TextButton), findsNothing);
    await tester.pumpWidget(_host(_notice(message), width: 320, scale: 2));
    expect(find.text('展开详情'), findsOneWidget);
    await tester.pumpWidget(_host(_notice(message), width: 390));
    expect(find.byType(TextButton), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('narrow large-text notices expand into selectable full text', (
    tester,
  ) async {
    await tester.pumpWidget(_host(_notice(_longMessage), scale: 2));
    final expand = find.widgetWithText(TextButton, '展开详情');
    expect(expand, findsOneWidget);
    expect(tester.getSize(expand).height, greaterThanOrEqualTo(44));
    expect(tester.widget<Text>(find.text(_longMessage)).maxLines, 3);
    expect(find.byType(SelectionArea), findsNothing);
    await tester.tap(expand);
    await tester.pumpAndSettle();
    expect(tester.widget<Text>(find.text(_longMessage)).maxLines, isNull);
    expect(
      find.descendant(
        of: find.byType(SelectionArea),
        matching: find.text(_longMessage),
      ),
      findsOneWidget,
    );
    final collapse = find.widgetWithText(TextButton, '收起详情');
    await tester.ensureVisible(collapse);
    await tester.tap(collapse);
    await tester.pumpAndSettle();
    expect(find.text('展开详情'), findsOneWidget);
    expect(tester.widget<Text>(find.text(_longMessage)).maxLines, 3);
    expect(find.byType(SelectionArea), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('refresh preserves expansion until the message changes', (
    tester,
  ) async {
    const key = ValueKey('notice');
    await tester.pumpWidget(_host(_notice(_longMessage, key: key)));
    await tester.tap(find.text('展开详情'));
    await tester.pumpAndSettle();
    await tester.pumpWidget(
      _host(_notice(_longMessage, key: key), width: 390, scale: 1.8),
    );
    expect(find.text('收起详情'), findsOneWidget);
    expect(tester.widget<Text>(find.text(_longMessage)).maxLines, isNull);
    const changed = '$_longMessage\n环境状态已更新，请重新确认。';
    await tester.pumpWidget(_host(_notice(changed, key: key)));
    expect(find.text('展开详情'), findsOneWidget);
    expect(tester.widget<Text>(find.text(changed)).maxLines, 3);
    expect(find.byType(SelectionArea), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('equal notices in different cards expand independently', (
    tester,
  ) async {
    const firstKey = ValueKey('first-notice');
    const secondKey = ValueKey('second-notice');
    await tester.pumpWidget(
      _host(
        Column(
          children: [
            _notice(_longMessage, key: firstKey),
            const SizedBox(height: 12),
            _notice(_longMessage, key: secondKey),
          ],
        ),
      ),
    );
    await tester.tap(
      find.descendant(of: find.byKey(firstKey), matching: find.text('展开详情')),
    );
    await tester.pumpAndSettle();
    expect(
      find.descendant(of: find.byKey(firstKey), matching: find.text('收起详情')),
      findsOneWidget,
    );
    expect(
      find.descendant(of: find.byKey(secondKey), matching: find.text('展开详情')),
      findsOneWidget,
    );
    expect(find.byType(SelectionArea), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'display-language changes retain expansion and localize controls',
    (tester) async {
      final preferences = MobileDisplayPreferences(persist: false);
      addTearDown(preferences.dispose);
      await preferences.update(language: MobileLanguage.english);
      await tester.pumpWidget(
        _host(
          _notice(_longMessage),
          scale: 1.8,
          direction: TextDirection.rtl,
          preferences: preferences,
        ),
      );
      await tester.tap(find.text('Show more'));
      await tester.pumpAndSettle();
      expect(find.text('Show less'), findsOneWidget);
      expect(tester.widget<Text>(find.text(_longMessage)).maxLines, isNull);
      await preferences.update(language: MobileLanguage.chinese);
      await tester.pumpAndSettle();
      expect(find.text('收起详情'), findsOneWidget);
      expect(tester.widget<Text>(find.text(_longMessage)).maxLines, isNull);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('expanded notices survive leaving a lazy list viewport', (
    tester,
  ) async {
    final controller = ScrollController();
    addTearDown(controller.dispose);
    const key = ValueKey('kept-notice');
    await tester.pumpWidget(
      _host(
        ListView.builder(
          controller: controller,
          scrollCacheExtent: const ScrollCacheExtent.pixels(0),
          itemCount: 30,
          itemBuilder: (_, index) => index == 0
              ? _notice(_longMessage, key: key)
              : SizedBox(height: 100, child: Text('Record $index')),
        ),
        scroll: false,
      ),
    );
    await tester.tap(find.text('展开详情'));
    await tester.pumpAndSettle();
    final expandedState = tester.state(find.byKey(key));
    controller.jumpTo(1500);
    await tester.pumpAndSettle();
    controller.jumpTo(0);
    await tester.pumpAndSettle();
    expect(tester.state(find.byKey(key)), same(expandedState));
    expect(find.text('收起详情'), findsOneWidget);
    expect(tester.widget<Text>(find.text(_longMessage)).maxLines, isNull);
    expect(tester.takeException(), isNull);
  });
}
