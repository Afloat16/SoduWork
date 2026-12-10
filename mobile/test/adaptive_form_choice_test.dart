import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/mobile_select_field.dart';

const options = [
  DropdownMenuItem(value: 'draft', child: Text('草稿')),
  DropdownMenuItem(value: 'closed', enabled: false, child: Text('已关闭')),
  DropdownMenuItem(value: 'active', child: Text('启用')),
];

Widget form(
  TargetPlatform platform,
  ValueChanged<String?> onChanged, {
  List<DropdownMenuItem<String>> items = options,
}) => MaterialApp(
  theme: ThemeData(platform: platform),
  home: Scaffold(
    body: MobileSelectField<String>(
      platformChoices: true,
      initialValue: 'draft',
      decoration: const InputDecoration(labelText: '状态'),
      items: items,
      onChanged: onChanged,
    ),
  ),
);

void main() {
  for (final platform in [TargetPlatform.iOS, TargetPlatform.android]) {
    testWidgets(
      '$platform missing native capability retains disabled choices, cancel and selection',
      (t) async {
        final selected = <String?>[];
        await t.pumpWidget(form(platform, selected.add));
        Future<void> open() async {
          await t.tap(find.text('状态'));
          await t.pumpAndSettle();
        }

        await open();
        expect(
          find.byType(CupertinoActionSheet),
          platform == TargetPlatform.iOS ? findsOneWidget : findsNothing,
        );
        await t.tap(find.text('已关闭'));
        await t.pumpAndSettle();
        expect(selected, isEmpty);
        if (platform == TargetPlatform.iOS) {
          await t.tap(find.text('取消'));
        } else {
          await t.tapAt(const Offset(10, 570));
        }
        await t.pumpAndSettle();
        expect(find.text('已关闭'), findsNothing);
        expect(selected, isEmpty);
        await open();
        await t.tap(find.text('启用'));
        await t.pumpAndSettle();
        expect(selected, ['active']);
      },
    );
  }

  testWidgets(
    'a menu response from an option removed during selection is ignored',
    (t) async {
      final selected = <String?>[];
      await t.pumpWidget(form(TargetPlatform.iOS, selected.add));
      await t.tap(find.text('状态'));
      await t.pumpAndSettle();
      await t.pumpWidget(
        form(TargetPlatform.iOS, selected.add, items: options.take(2).toList()),
      );
      await t.tap(find.text('启用'));
      await t.pumpAndSettle();
      expect(selected, isEmpty);
      expect(t.takeException(), isNull);
    },
  );
}
