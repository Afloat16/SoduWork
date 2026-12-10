import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/keyboard_focus_reveal.dart';

void main() {
  testWidgets(
    'form centers focused input before and after late keyboard metrics, but permits reading away',
    (tester) async {
      tester.view.physicalSize = const Size(393, 740);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetViewInsets);
      final scroll = ScrollController();
      final focus = FocusNode();
      addTearDown(scroll.dispose);
      addTearDown(focus.dispose);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: KeyboardFocusReveal(
              child: SingleChildScrollView(
                controller: scroll,
                child: Column(
                  children: [
                    const SizedBox(height: 610),
                    TextField(key: const Key('field'), focusNode: focus),
                    const SizedBox(height: 800),
                  ],
                ),
              ),
            ),
          ),
        ),
      );
      final field = find.byKey(const Key('field'));
      focus.requestFocus();
      await tester.pumpAndSettle();
      expect(tester.getCenter(field).dy, closeTo(370, 30));
      for (final inset in [180.0, 340.0]) {
        tester.view.viewInsets = FakeViewPadding(bottom: inset);
        await tester.pumpAndSettle();
        expect(tester.getCenter(field).dy, closeTo((740 - inset) / 2, 30));
      }
      scroll.jumpTo(0);
      await tester.pumpAndSettle();
      expect(
        scroll.offset,
        0,
        reason: 'manual scrolling does not pull focus back',
      );
      focus.unfocus();
      await tester.pumpAndSettle();
      tester.view.viewInsets = const FakeViewPadding();
      await tester.pumpAndSettle();
      expect(
        scroll.offset,
        0,
        reason: 'closing with no focused input does not scroll',
      );
      await tester.pumpWidget(const SizedBox());
      expect(tester.takeException(), isNull);
    },
  );
}
