import 'package:flutter/material.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/conversation_composer_icon.dart';

void main() {
  test('runtime icons accept only the artwork for that desktop runtime', () {
    for (final (brand, file, expected) in [
      ('codex', null, 'codex.svg'),
      ('codex', 'chatgpt.svg', 'codex.svg'),
      ('codex-harness', 'codex.svg', 'codex.svg'),
      ('qwen', 'qwen.png', 'qwen.svg'),
      ('kimi', 'kimi.png', 'kimi.svg'),
      ('kimi', 'kimi.svg', 'kimi.svg'),
      ('harness2', 'harness2.svg', null),
      ('harness2', '', null),
      ('claude', 'kimi.svg', null),
    ]) {
      final node = {
        'brand': brand,
        'icon': 'runtime',
        'brandFile': ?file,
      };
      expect(ConversationComposerIcon.assetName(node), expected);
    }
  });

  testWidgets('a runtime without a registered image keeps its menu icon', (
    tester,
  ) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: ConversationComposerIcon(
          node: {'icon': 'runtime', 'brand': 'harness2', 'brandFile': ''},
        ),
      ),
    );
    expect(find.byIcon(Icons.layers_outlined), findsOneWidget);
    expect(find.byType(SvgPicture), findsNothing);
  });
}
