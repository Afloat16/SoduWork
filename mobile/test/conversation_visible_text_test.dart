import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/models/conversation_visible_text.dart';

void main() {
  const envelope = '<soduwork-conversation-connectors>\n'
      '{"runtimeGuide":"internal guide"}\n</soduwork-conversation-connectors>';
  test('only a complete generated user suffix is presentation metadata', () {
    expect(conversationVisibleText('user', 'hello\n\n$envelope'), 'hello');
    expect(conversationVisibleText('user', 'hello'), 'hello');
    expect(conversationVisibleText('assistant', envelope), envelope);
    expect(conversationVisibleText('user', '$envelope\nexplanation'), '$envelope\nexplanation');
    final malformed = envelope.replaceFirst('"runtimeGuide"', 'invalid');
    expect(conversationVisibleText('user', malformed), malformed);
    final literal = envelope.replaceFirst('runtimeGuide', 'example');
    expect(conversationVisibleText('user', literal), literal);
    final incomplete = envelope.replaceFirst('</soduwork-conversation-connectors>', '');
    expect(conversationVisibleText('user', incomplete), incomplete);
  });
}
