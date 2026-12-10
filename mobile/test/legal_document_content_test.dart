import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/conversation_markdown.dart';
import 'package:soduwork_mobile/ui/legal_document_content.dart';

void main() {
  test('HTML preserves published bytes and blocks active external content', () {
    const content = '<p style="margin-left:24px">1. Original &amp; exact</p>';
    final html = LegalDocumentContent.html({'title': '</title><script>x</script>', 'content': content});
    expect(html.endsWith(content), isTrue);
    expect(html, contains('default-src \'none\''));
    expect(html, contains('form-action \'none\''));
    expect(html, contains('base-uri \'none\''));
    expect(html, isNot(contains('<title></title><script>')));
  });
  testWidgets('plain text is literal and legacy Markdown remains supported', (tester) async {
    for (final format in ['text', 'markdown']) {
      await tester.pumpWidget(MaterialApp(home: Scaffold(body: LegalDocumentContent(
        document: {'format': format, 'content': '**Original legal text**'},
      ))));
      if (format == 'text') {
        expect(find.byType(ConversationMarkdown), findsNothing);
        expect(find.text('**Original legal text**'), findsOneWidget);
      } else {
        expect(find.byType(ConversationMarkdown), findsOneWidget);
      }
    }
  });
}
