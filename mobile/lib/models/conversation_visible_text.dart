import 'dart:convert';

/// The PC directory derives private cloud titles from the first user turn.
String cloudHistoryTitle(dynamic items) {
  if (items is! List) return '';
  final first = items
      .whereType<Map>()
      .where((i) => i['kind'] == 'user')
      .firstOrNull;
  if (first == null) return '';
  final raw = first['full'];
  final value = raw == null || raw == '' ? first['text'] : raw;
  var text = value is List
      ? value
            .whereType<Map>()
            .map((v) => v['text'] ?? v['content'] ?? '')
            .join(' ')
      : value is String
      ? value
      : '';
  const envelopes = {
    'soduwork-material-context': 'context',
    'soduwork-input-attachments': 'files',
    'soduwork-conversation-connectors': 'runtimeGuide',
    'soduwork-conversation-plugins': 'plugins',
  };
  text = text.trimRight();
  while (text.isNotEmpty) {
    final previous = text;
    for (final entry in envelopes.entries) {
      final start = '<${entry.key}>';
      final end = '</${entry.key}>';
      final at = text.lastIndexOf(start);
      if (!text.endsWith(end) ||
          at < 0 ||
          (at != 0 && !RegExp(r'\r?\n\r?\n$').hasMatch(text.substring(0, at)))) {
        continue;
      }
      try {
        final data = jsonDecode(
          text.substring(at + start.length, text.length - end.length),
        );
        final payload = data is Map ? data[entry.value] : null;
        if (entry.value == 'runtimeGuide' || entry.value == 'context'
            ? payload is String
            : payload is List) {
          text = text.substring(0, at).trimRight();
        }
      } on FormatException {
        /* Preserve literal examples. */
      }
    }
    if (text == previous) break;
  }
  text = text.replaceAll(RegExp(r'\s+'), ' ').trim();
  return text.length <= 40 ? text : text.substring(0, 40);
}

/// Older PCs return the runtime connector suffix in native archive pages.
/// Normalize only the complete generated envelope, before display and echo
/// matching. Keep IDs, revisions and the archived execution input untouched.
String conversationVisibleText(String role, String text) {
  if (role != 'user') return text;
  const start = '<soduwork-conversation-connectors>';
  const end = '</soduwork-conversation-connectors>';
  final source = text.trimRight();
  if (!source.endsWith(end)) return text;
  final at = source.lastIndexOf(start);
  if (at < 0) return text;
  try {
    final body = jsonDecode(
      source.substring(at + start.length, source.length - end.length),
    );
    if (body is! Map || body.length != 1 || body['runtimeGuide'] is! String) {
      return text;
    }
    return source.substring(0, at).trimRight();
  } on FormatException {
    return text;
  }
}
