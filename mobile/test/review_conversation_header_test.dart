import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';
import 'package:soduwork_mobile/ui/review_conversation_header.dart';

void main() {
  testWidgets(
    'review return remains usable beside a long title on a narrow screen',
    (tester) async {
      tester.view.physicalSize = const Size(320, 640);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      var returned = false;
      await tester.pumpWidget(
        MaterialApp(
          theme: SoduWorkTheme.light(),
          home: Scaffold(
            body: ReviewConversationHeader(
              label: '验收分析',
              title: '整理移动端回归测试说明以及很长的需求名称用于检查窄屏显示',
              onReturn: () => returned = true,
            ),
          ),
        ),
      );
      expect(tester.takeException(), isNull);
      final button = find.byType(TextButton);
      expect(tester.getSize(button).height, greaterThanOrEqualTo(44));
      await tester.tap(button);
      expect(returned, isTrue);
    },
  );
}
