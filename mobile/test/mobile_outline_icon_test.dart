import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/mobile_icon_painter.dart';
import 'package:soduwork_mobile/ui/mobile_outline_icon.dart';

MobileIconPainter _painter(WidgetTester tester, Key key) =>
    tester
            .widget<CustomPaint>(
              find.descendant(
                of: find.byKey(key),
                matching: find.byType(CustomPaint),
              ),
            )
            .painter!
        as MobileIconPainter;

RichText _nativeText(WidgetTester tester, Key key) => tester.widget<RichText>(
  find.descendant(of: find.byKey(key), matching: find.byType(RichText)),
);

Color _nativeColor(WidgetTester tester, Key key) =>
    (_nativeText(tester, key).text as TextSpan).style!.color!;

Future<Uint8List> _pixels(
  WidgetTester tester,
  IconData icon, {
  TextDirection direction = TextDirection.ltr,
}) async {
  const boundaryKey = Key('icon-pixels');
  await tester.pumpWidget(
    MaterialApp(
      home: Directionality(
        textDirection: direction,
        child: Center(
          child: RepaintBoundary(
            key: boundaryKey,
            child: MobileOutlineIcon(icon, size: 24, color: Colors.black),
          ),
        ),
      ),
    ),
  );
  await tester.pump();
  final boundary = tester.renderObject<RenderRepaintBoundary>(
    find.byKey(boundaryKey),
  );
  final bytes = await tester.runAsync(() async {
    final image = await boundary.toImage(pixelRatio: 2);
    try {
      final data = await image.toByteData(format: ui.ImageByteFormat.rawRgba);
      return Uint8List.fromList(data!.buffer.asUint8List());
    } finally {
      image.dispose();
    }
  });
  return bytes!;
}

void _expectPainted(Uint8List bytes) {
  expect(bytes.length, 48 * 48 * 4);
  expect(
    [for (var i = 3; i < bytes.length; i += 4) bytes[i]].any((a) => a > 0),
    isTrue,
    reason: 'The production outline must paint visible pixels.',
  );
}

void main() {
  testWidgets('the sidebar menu has two separated strokes', (tester) async {
    final pixels = await _pixels(tester, CupertinoIcons.line_horizontal_3);
    const width = 48;
    final bands = <int>[];
    var painted = false;
    for (int y = 0; y < width; y++) {
      var span = 0;
      for (int x = 0; x < width; x++) {
        if (pixels[((y * width + x) * 4) + 3] > 50) span++;
      }
      if (span > 0) {
        if (!painted) bands.add(span);
        if (span > bands.last) bands[bands.length - 1] = span;
      }
      painted = span > 0;
    }
    expect(bands, hasLength(2));
    expect(bands.first, greaterThan(bands.last));
  });
  testWidgets(
    'source identity, size and semantic label remain Icon compatible',
    (tester) async {
      const key = Key('source');
      final semantics = tester.ensureSemantics();
      try {
        await tester.pumpWidget(
          const MaterialApp(
            home: Center(
              child: MobileOutlineIcon(
                CupertinoIcons.desktopcomputer,
                key: key,
                size: 18,
                semanticLabel: 'Original computer source',
              ),
            ),
          ),
        );
        final originalFinder = find.byIcon(CupertinoIcons.desktopcomputer);
        expect(originalFinder, findsOneWidget);
        expect(
          tester.widget<Icon>(originalFinder).icon,
          CupertinoIcons.desktopcomputer,
        );
        expect(tester.getSize(originalFinder), const Size(18, 18));
        expect(
          tester.getSemantics(find.byKey(key)).toStringDeep(),
          contains('Original computer source'),
        );
        expect(tester.takeException(), isNull);
      } finally {
        semantics.dispose();
      }
    },
  );

  testWidgets('a tight parent keeps the requested glyph centered at its size', (
    tester,
  ) async {
    const boundaryKey = Key('tight-icon-pixels');
    const iconKey = Key('tight-icon');
    await tester.pumpWidget(
      MaterialApp(
        home: Center(
          child: RepaintBoundary(
            key: boundaryKey,
            child: Container(
              width: 40,
              height: 40,
              decoration: const BoxDecoration(),
              child: const MobileOutlineIcon(
                Icons.info_outline,
                key: iconKey,
                size: 21,
                color: Colors.black,
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    final icon = find.byKey(iconKey);
    final paint = find.descendant(of: icon, matching: find.byType(CustomPaint));
    expect(tester.getSize(icon), const Size(40, 40));
    expect(tester.getSize(paint), const Size(21, 21));
    expect(tester.getCenter(paint), tester.getCenter(icon));

    final boundary = tester.renderObject<RenderRepaintBoundary>(
      find.byKey(boundaryKey),
    );
    final bytes = await tester.runAsync(() async {
      final image = await boundary.toImage(pixelRatio: 2);
      try {
        final data = await image.toByteData(format: ui.ImageByteFormat.rawRgba);
        return Uint8List.fromList(data!.buffer.asUint8List());
      } finally {
        image.dispose();
      }
    });
    expect(bytes!.length, 80 * 80 * 4);
    var left = 80;
    var top = 80;
    var right = -1;
    var bottom = -1;
    for (var y = 0; y < 80; y++) {
      for (var x = 0; x < 80; x++) {
        if (bytes[(y * 80 + x) * 4 + 3] == 0) continue;
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
    expect(
      right,
      greaterThanOrEqualTo(left),
      reason: 'The icon must be visible.',
    );
    expect(bottom, greaterThanOrEqualTo(top));
    // A 21 px glyph occupies at most 42 physical pixels inside the 80 px box.
    expect(right - left + 1, lessThanOrEqualTo(42));
    expect(bottom - top + 1, lessThanOrEqualTo(42));
    expect(left, greaterThanOrEqualTo(19));
    expect(top, greaterThanOrEqualTo(19));
    expect(right + 1, lessThanOrEqualTo(61));
    expect(bottom + 1, lessThanOrEqualTo(61));
    expect((left + right + 1) / 2, closeTo(40, .5));
    expect((top + bottom + 1) / 2, closeTo(40, .5));
    expect(tester.takeException(), isNull);
  });

  testWidgets('inherited opacity and explicit color match the original Icon', (
    tester,
  ) async {
    const original = Key('inherited-original');
    const outline = Key('inherited-outline');
    const explicitOriginal = Key('explicit-original');
    const explicitOutline = Key('explicit-outline');
    const explicitColor = Color(0xc0337755);
    await tester.pumpWidget(
      const MaterialApp(
        home: Center(
          child: IconTheme(
            data: IconThemeData(
              color: Color(0x80446688),
              opacity: .5,
              size: 22,
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(Icons.info_outline, key: original),
                MobileOutlineIcon(Icons.info_outline, key: outline),
                Icon(
                  Icons.info_outline,
                  key: explicitOriginal,
                  color: explicitColor,
                ),
                MobileOutlineIcon(
                  Icons.info_outline,
                  key: explicitOutline,
                  color: explicitColor,
                ),
              ],
            ),
          ),
        ),
      ),
    );
    expect(_painter(tester, outline).color, _nativeColor(tester, original));
    expect(
      _painter(tester, explicitOutline).color,
      _nativeColor(tester, explicitOriginal),
    );
    expect(
      _painter(tester, outline).color,
      isNot(_painter(tester, explicitOutline).color),
    );
    expect(tester.getSize(find.byKey(outline)), const Size(22, 22));
    expect(tester.takeException(), isNull);
  });

  testWidgets('disabled IconButton retains the theme disabled color', (
    tester,
  ) async {
    const original = Key('disabled-original');
    const outline = Key('disabled-outline');
    const disabled = Color(0x66563412);
    await tester.pumpWidget(
      MaterialApp(
        theme: ThemeData(
          iconButtonTheme: IconButtonThemeData(
            style: ButtonStyle(
              foregroundColor: WidgetStateProperty.resolveWith(
                (states) => states.contains(WidgetState.disabled)
                    ? disabled
                    : Colors.blue,
              ),
            ),
          ),
        ),
        home: const Center(
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              IconButton(
                onPressed: null,
                icon: Icon(Icons.refresh, key: original),
              ),
              IconButton(
                onPressed: null,
                icon: MobileOutlineIcon(Icons.refresh, key: outline),
              ),
            ],
          ),
        ),
      ),
    );
    expect(_nativeColor(tester, original), disabled);
    expect(_painter(tester, outline).color, disabled);
    expect(
      tester
          .widgetList<IconButton>(find.byType(IconButton))
          .every((button) => button.onPressed == null),
      isTrue,
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('RTL mirrors only directional source glyphs', (tester) async {
    expect(Icons.arrow_back.matchTextDirection, isTrue);
    expect(CupertinoIcons.cloud.matchTextDirection, isFalse);
    final backLtr = await _pixels(tester, Icons.arrow_back);
    final backRtl = await _pixels(
      tester,
      Icons.arrow_back,
      direction: TextDirection.rtl,
    );
    _expectPainted(backLtr);
    _expectPainted(backRtl);
    expect(backLtr, isNot(orderedEquals(backRtl)));
    // Rasterization may round boundary alpha by one byte after reflection.
    var difference = 0;
    for (var y = 0; y < 48; y++) {
      for (var x = 0; x < 48; x++) {
        for (var channel = 0; channel < 4; channel++) {
          difference +=
              (backLtr[(y * 48 + x) * 4 + channel] -
                      backRtl[(y * 48 + 47 - x) * 4 + channel])
                  .abs();
        }
      }
    }
    expect(difference / backLtr.length, lessThanOrEqualTo(1));
    final cloudLtr = await _pixels(tester, CupertinoIcons.cloud);
    final cloudRtl = await _pixels(
      tester,
      CupertinoIcons.cloud,
      direction: TextDirection.rtl,
    );
    _expectPainted(cloudLtr);
    expect(cloudRtl, orderedEquals(cloudLtr));
    expect(tester.takeException(), isNull);
  });

  for (final variant in [
    (
      name: 'unknown source glyph',
      icon: const IconData(0xe999, fontFamily: 'UnmappedLocalTest'),
      fill: null,
    ),
    (name: 'explicit filled style', icon: Icons.info_outline, fill: 1.0),
    (name: 'filled favorite state', icon: Icons.star, fill: null),
    (name: 'filled completion state', icon: Icons.check_circle, fill: null),
  ]) {
    testWidgets('${variant.name} retains the original RichText fallback', (
      tester,
    ) async {
      const original = Key('fallback-original');
      const outline = Key('fallback-outline');
      await tester.pumpWidget(
        MaterialApp(
          home: Center(
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(variant.icon, key: original, fill: variant.fill, size: 20),
                MobileOutlineIcon(
                  variant.icon,
                  key: outline,
                  fill: variant.fill,
                  size: 20,
                ),
              ],
            ),
          ),
        ),
      );
      expect(
        find.descendant(
          of: find.byKey(outline),
          matching: find.byType(CustomPaint),
        ),
        findsNothing,
      );
      expect(
        _nativeText(tester, outline).text,
        _nativeText(tester, original).text,
      );
      expect(tester.getSize(find.byKey(outline)), const Size(20, 20));
      expect(tester.takeException(), isNull);
    });
  }

  for (final pair in [
    (
      name: 'computer and cloud sources',
      first: CupertinoIcons.desktopcomputer,
      second: CupertinoIcons.cloud,
    ),
    (
      name: 'information and warning states',
      first: Icons.info_outline,
      second: CupertinoIcons.exclamationmark_triangle,
    ),
    (
      name: 'play and stop actions',
      first: Icons.play_arrow_rounded,
      second: Icons.stop_rounded,
    ),
  ]) {
    testWidgets('${pair.name} remain visibly distinct outlines', (
      tester,
    ) async {
      final first = await _pixels(tester, pair.first);
      final second = await _pixels(tester, pair.second);
      _expectPainted(first);
      _expectPainted(second);
      expect(second, isNot(orderedEquals(first)));
      expect(tester.takeException(), isNull);
    });
  }
}
