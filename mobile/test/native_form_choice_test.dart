import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/native_form_choice.dart';

void main() {
  const channel = MethodChannel('com.soduwork.mobile/form_choice');
  testWidgets(
    'native choice distinguishes unavailable host, cancellation and allowed selection',
    (tester) async {
      late BuildContext context;
      await tester.pumpWidget(MaterialApp(
        theme: ThemeData(platform: TargetPlatform.android),
        home: Builder(builder: (value) {
          context = value;
          return const SizedBox();
        }),
      ));
      final messenger = TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
      addTearDown(() => messenger.setMockMethodCallHandler(channel, null));
      messenger.setMockMethodCallHandler(channel, (_) async => throw MissingPluginException());
      final unavailable = await tryNativeFormChoice(
        context, anchor: const Rect.fromLTWH(10, 20, 90, 44),
        title: '优先级', labels: ['普通', '高', '不可用'],
        enabled: [true, true, false], selectedIndex: 0,
      );
      expect(unavailable.handled, isFalse);
      Future<({bool handled, int? index})> request() => requestNativeFormChoice({
        'title': '优先级',
        'labels': ['普通', '高', '不可用'],
        'enabled': [true, true, false],
        'selected': 0,
        'anchor': [10.0, 20.0, 90.0, 44.0],
      });
      expect((await request()).handled, isFalse);
      int? reply;
      messenger.setMockMethodCallHandler(channel, (call) async {
        expect(call.method, 'choose');
        expect(call.arguments['labels'], ['普通', '高', '不可用']);
        expect(call.arguments['enabled'], [true, true, false]);
        expect(call.arguments['selected'], 0);
        expect(call.arguments['anchor'], [10.0, 20.0, 90.0, 44.0]);
        return reply;
      });
      expect(await request(), (handled: true, index: null));
      reply = 1;
      expect(await request(), (handled: true, index: 1));
      reply = 2;
      expect(await request(), (handled: true, index: null));
      reply = 9;
      expect(await request(), (handled: true, index: null));
    },
  );
}
