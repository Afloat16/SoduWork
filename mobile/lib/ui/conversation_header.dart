import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';

import 'mobile_display_preferences.dart';
import 'mobile_page_header.dart';

/// One compact navigation row for the home and conversation pages. The shell
/// owns the system safe area; this row never adds a second status-bar inset.
class ConversationHeader extends StatelessWidget {
  final String title;
  final VoidCallback onMenu;
  final VoidCallback onNew;

  const ConversationHeader({
    super.key,
    required this.title,
    required this.onMenu,
    required this.onNew,
  });

  @override
  Widget build(BuildContext context) {
    return MobilePageHeader(
      title: title,
      titleKey: const Key('conversation-page-title'),
      centerTitle: true,
      onMenu: onMenu,
      actions: [
        IconButton(
          tooltip: mobileText(context, '新对话'),
          onPressed: onNew,
          icon: const Icon(CupertinoIcons.square_pencil, size: 22),
        ),
      ],
    );
  }
}
