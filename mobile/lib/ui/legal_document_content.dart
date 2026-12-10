import 'dart:convert';
import 'package:flutter/material.dart';
import 'conversation_markdown.dart';
import 'document_frame_stub.dart'
    if (dart.library.js_interop) 'document_frame_web.dart'
    if (dart.library.io) 'document_frame_native.dart';

/// Both privacy inspection and mandatory acceptance render the published
/// format unchanged. This widget never records acceptance or follows links.
class LegalDocumentContent extends StatelessWidget {
  final Map<String, dynamic> document;
  const LegalDocumentContent({super.key, required this.document});

  static String html(Map<String, dynamic> document) {
    final title = const HtmlEscape().convert(document['title']?.toString() ?? '');
    // Hub sanitizes published HTML. The frame policy additionally blocks
    // scripts, external loads and navigation without rewriting legal content.
    return '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; form-action \'none\'; base-uri \'none\'">'
        '<title>$title</title><style>body{font:16px/1.7 system-ui;padding:16px;overflow-wrap:anywhere}img,table{max-width:100%}</style>'
        '${document['content']?.toString() ?? ''}';
  }

  @override
  Widget build(BuildContext context) {
    final content = document['content']?.toString() ?? '';
    if (document['format'] == 'html') {
      final body = html(document);
      return DocumentFrame(key: ValueKey(body), html: body);
    }
    return SingleChildScrollView(
      padding: const EdgeInsets.all(20),
      child: document['format'] == 'text'
          ? SelectableText(content)
          : ConversationMarkdown(data: content),
    );
  }
}
