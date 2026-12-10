import 'package:flutter/cupertino.dart';

import 'compact_action_confirmation.dart';
import 'mobile_display_preferences.dart';

Future<bool?> showNewConversationConfirmation(BuildContext context) =>
    showCompactActionConfirmation(
      context: context,
      icon: CupertinoIcons.square_pencil,
      title: mobileText(context, '开始新对话？'),
      message: mobileText(context, '新建后会清空当前未发送的草稿。'),
      cancelLabel: mobileText(context, '保留草稿'),
      confirmLabel: mobileText(context, '新建对话'),
    );
