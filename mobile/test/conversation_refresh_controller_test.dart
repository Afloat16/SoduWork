import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/conversation_refresh_controller.dart';

void main() {
  testWidgets('background event storm waits for one foreground catch-up', (
    tester,
  ) async {
    final events = StreamController<void>.broadcast(sync: true),
        visible = <bool>[];
    var calls = 0;
    final controller = ConversationRefreshController(
      onRefresh: () async => calls++,
      refreshEvents: events.stream,
      onVisibility: visible.add,
    );
    addTearDown(events.close);
    addTearDown(controller.dispose);
    controller.didChangeAppLifecycleState(AppLifecycleState.paused);
    for (var i = 0; i < 1000; i++) {
      events.add(null);
    }
    await tester.pump(const Duration(minutes: 1));
    expect(calls, 0);
    expect(visible, [false]);
    controller.didChangeAppLifecycleState(AppLifecycleState.resumed);
    await tester.pump(const Duration(milliseconds: 100));
    expect(calls, 1);
    expect(visible, [false, true]);
  });
  testWidgets('no initial refresh; bursts coalesce within 100ms', (
    tester,
  ) async {
    final events = StreamController<void>.broadcast(sync: true);
    var calls = 0;
    final controller = ConversationRefreshController(
      onRefresh: () async => calls++,
      refreshEvents: events.stream,
    );
    addTearDown(events.close);
    addTearDown(controller.dispose);
    await tester.pump(const Duration(seconds: 1));
    expect(calls, 0);
    for (var i = 0; i < 1000; i++) {
      events.add(null);
    }
    await tester.pump(const Duration(milliseconds: 99));
    expect(calls, 0);
    events.add(null);
    await tester.pump(const Duration(milliseconds: 1));
    expect(calls, 1);
    await tester.pump(const Duration(seconds: 1));
    expect(calls, 1);
  });

  testWidgets('continuous events cannot postpone the coalescing deadline', (
    tester,
  ) async {
    final events = StreamController<void>.broadcast(sync: true);
    var calls = 0;
    final controller = ConversationRefreshController(
      onRefresh: () async => calls++,
      refreshEvents: events.stream,
    );
    addTearDown(events.close);
    addTearDown(controller.dispose);
    for (var i = 0; i < 30; i++) {
      events.add(null);
      await tester.pump(const Duration(milliseconds: 10));
    }
    expect(calls, 3);
  });

  testWidgets(
    'resume and stream share a window; other lifecycle states do not',
    (tester) async {
      final events = StreamController<void>.broadcast(sync: true);
      var calls = 0;
      final controller = ConversationRefreshController(
        onRefresh: () async => calls++,
        refreshEvents: events.stream,
      );
      addTearDown(events.close);
      addTearDown(controller.dispose);
      for (final state in [
        AppLifecycleState.inactive,
        AppLifecycleState.hidden,
        AppLifecycleState.paused,
        AppLifecycleState.detached,
      ]) {
        tester.binding.handleAppLifecycleStateChanged(state);
        await tester.pump(const Duration(milliseconds: 100));
      }
      expect(calls, 0);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      events.add(null);
      await tester.pump(const Duration(milliseconds: 100));
      expect(calls, 1);
      controller.updateStream(null);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump(const Duration(milliseconds: 100));
      expect(
        calls,
        2,
        reason: 'Foreground refresh also works without a stream',
      );
    },
  );

  testWidgets(
    'a slow refresh allows only one in-flight call and one follow-up',
    (tester) async {
      final events = StreamController<void>.broadcast(sync: true);
      final calls = <Completer<void>>[];
      final controller = ConversationRefreshController(
        onRefresh: () {
          final call = Completer<void>();
          calls.add(call);
          return call.future;
        },
        refreshEvents: events.stream,
      );
      addTearDown(events.close);
      addTearDown(controller.dispose);
      events.add(null);
      await tester.pump(const Duration(milliseconds: 100));
      for (var i = 0; i < 1000; i++) {
        events.add(null);
      }
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump(const Duration(seconds: 10));
      expect(calls, hasLength(1));
      calls.single.complete();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(calls, hasLength(2));
      calls.last.complete();
      await tester.pump();
      await tester.pump(const Duration(seconds: 10));
      expect(calls, hasLength(2));
    },
  );

  testWidgets('replacing a stream cancels old events and its pending refresh', (
    tester,
  ) async {
    final oldEvents = StreamController<void>.broadcast(sync: true);
    final newEvents = StreamController<void>.broadcast(sync: true);
    var calls = 0;
    final controller = ConversationRefreshController(
      onRefresh: () async => calls++,
      refreshEvents: oldEvents.stream,
    );
    addTearDown(oldEvents.close);
    addTearDown(newEvents.close);
    addTearDown(controller.dispose);
    oldEvents.add(null);
    controller.updateStream(newEvents.stream);
    expect(oldEvents.hasListener, isFalse);
    expect(newEvents.hasListener, isTrue);
    oldEvents.add(null);
    await tester.pump(const Duration(milliseconds: 100));
    expect(calls, 0);
    newEvents.add(null);
    controller.updateStream(newEvents.stream);
    await tester.pump(const Duration(milliseconds: 100));
    expect(calls, 1, reason: 'Same-stream rebuild preserves scheduled refresh');
    newEvents.add(null);
    controller.updateStream(null);
    expect(newEvents.hasListener, isFalse);
    await tester.pump(const Duration(milliseconds: 100));
    expect(calls, 1);
  });

  testWidgets('replacement during a slow call discards the old follow-up', (
    tester,
  ) async {
    final oldEvents = StreamController<void>.broadcast(sync: true);
    final newEvents = StreamController<void>.broadcast(sync: true);
    final running = Completer<void>();
    var calls = 0;
    final controller = ConversationRefreshController(
      onRefresh: () async {
        calls++;
        await running.future;
      },
      refreshEvents: oldEvents.stream,
    );
    addTearDown(oldEvents.close);
    addTearDown(newEvents.close);
    addTearDown(controller.dispose);
    oldEvents.add(null);
    await tester.pump(const Duration(milliseconds: 100));
    oldEvents.add(null);
    controller.updateStream(newEvents.stream);
    running.complete();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(calls, 1);
    newEvents.add(null);
    await tester.pump(const Duration(milliseconds: 100));
    expect(calls, 2);
  });

  testWidgets('callback failure releases the scheduler for later events', (
    tester,
  ) async {
    final events = StreamController<void>.broadcast(sync: true);
    var calls = 0;
    final controller = ConversationRefreshController(
      onRefresh: () async {
        if (++calls == 1) throw StateError('page navigated');
      },
      refreshEvents: events.stream,
    );
    addTearDown(events.close);
    addTearDown(controller.dispose);
    events.add(null);
    await tester.pump(const Duration(milliseconds: 100));
    events.add(null);
    await tester.pump(const Duration(milliseconds: 100));
    expect(calls, 2);
    expect(tester.takeException(), isNull);
  });

  for (final inFlight in [false, true]) {
    testWidgets('dispose cancels all future work (in-flight: $inFlight)', (
      tester,
    ) async {
      final events = StreamController<void>.broadcast(sync: true);
      final running = Completer<void>();
      var calls = 0;
      final controller = ConversationRefreshController(
        onRefresh: () async {
          calls++;
          await running.future;
        },
        refreshEvents: events.stream,
      );
      addTearDown(events.close);
      events.add(null);
      if (inFlight) {
        await tester.pump(const Duration(milliseconds: 100));
        events.add(null);
      }
      controller.dispose();
      controller.dispose();
      expect(events.hasListener, isFalse);
      running.complete();
      events.add(null);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      expect(calls, inFlight ? 1 : 0);
    });
  }
}
