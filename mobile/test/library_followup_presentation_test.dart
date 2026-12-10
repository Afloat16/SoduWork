import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:soduwork_mobile/screens/library_item_screen.dart';
import 'package:soduwork_mobile/state/mobile_scope.dart';
import 'package:soduwork_mobile/state/mobile_state.dart';
import 'package:soduwork_mobile/ui/mobile_theme.dart';

import 'account_conversation_screen_test.dart' as account;

const followupArchiveName = '跨部门交付资料与最终验收证据_需要保留完整名称的归档_2026.zip';
const followupArchivePath =
    '跨部门交付资料/设计记录与最终验收证据/'
    '需要完整保留的文件名称_abcdefghijklmnopqrstuvwxyz0123456789.txt';

Map<String, dynamic> followupArchiveItem() => {
  'id': 'archive-fixture',
  'filename': followupArchiveName,
  'contentType': 'application/zip',
  'size': 40 * 1024 * 1024,
};

Widget followupLibraryHost(MobileState state, {double scale = 2}) =>
    MobileScope(
      state: state,
      child: MaterialApp(
        theme: SoduWorkTheme.light(),
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(scale)),
          child: child!,
        ),
        home: LibraryItemScreen(item: followupArchiveItem()),
      ),
    );

void main() {
  Future<MobileState> mount(
    WidgetTester tester,
    List<Map<String, dynamic>> files, {
    void Function()? onRead,
  }) async {
    tester.view.physicalSize = const Size(320, 568);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final state = await account.ready(
      MockClient((request) async {
        expect(request.method, 'GET');
        expect(
          request.url.path,
          '/api/v1/library/items/archive-fixture/archive',
        );
        onRead?.call();
        return http.Response(
          jsonEncode({
            'ok': true,
            'archive': {'files': files},
          }),
          200,
          headers: {'content-type': 'application/json; charset=utf-8'},
        );
      }),
    );
    addTearDown(state.dispose);
    await tester.pumpWidget(followupLibraryHost(state));
    await tester.pumpAndSettle();
    return state;
  }

  testWidgets('large file title retains its complete line height and actions', (
    tester,
  ) async {
    await mount(tester, []);
    final title = find.descendant(
      of: find.byType(AppBar),
      matching: find.text(followupArchiveName),
    );
    final paragraph = tester.renderObject<RenderParagraph>(title);
    final painter = TextPainter(
      text: paragraph.text,
      textDirection: paragraph.textDirection,
      textScaler: paragraph.textScaler,
      maxLines: 1,
      ellipsis: '\u2026',
    )..layout(maxWidth: paragraph.size.width);
    expect(paragraph.size.height, greaterThanOrEqualTo(painter.height - .1));
    painter.dispose();
    expect(find.byTooltip('下载文件').hitTestable(), findsOneWidget);
    expect(find.byTooltip('更多操作').hitTestable(), findsOneWidget);
    await tester.tap(title);
    await tester.pumpAndSettle();
    expect(
      tester.widget<SelectableText>(find.byType(SelectableText)).data,
      followupArchiveName,
    );
    await tester.tap(find.text('关闭'));
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'empty remote archive has an explicit state without extra reads',
    (tester) async {
      var reads = 0;
      await mount(tester, [], onRead: () => reads++);
      expect(find.text('压缩包为空'), findsOneWidget);
      expect(reads, 1);
      expect(find.byTooltip('下载文件').hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('remote archive path is compact with full name access', (
    tester,
  ) async {
    var reads = 0;
    await mount(tester, [
      {'path': followupArchivePath, 'isDirectory': false},
      {'path': '目录', 'isDirectory': true},
    ], onRead: () => reads++);
    final title = tester.widget<Text>(find.text(followupArchivePath));
    expect(title.maxLines, 2);
    expect(title.overflow, TextOverflow.ellipsis);
    expect(find.byTooltip(followupArchivePath), findsOneWidget);
    await tester.longPress(find.text(followupArchivePath));
    await tester.pumpAndSettle();
    expect(find.text(followupArchivePath), findsNWidgets(2));
    final folder = tester.widget<ListTile>(
      find.ancestor(of: find.text('目录'), matching: find.byType(ListTile)),
    );
    expect(folder.enabled, isFalse);
    expect(reads, 1);
    expect(tester.takeException(), isNull);
  });
}
