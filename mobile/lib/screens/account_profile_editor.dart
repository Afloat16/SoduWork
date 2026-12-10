import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';

import '../core/soduwork_api.dart';
import '../ui/capability_widgets.dart';
import '../ui/mobile_display_preferences.dart';
import '../ui/plugin_draft_icon.dart';

class AccountProfileEditor extends StatefulWidget {
  const AccountProfileEditor({
    super.key,
    required this.user,
    required this.scroll,
  });
  final Map<String, dynamic> user;
  final ScrollController scroll;

  @override
  State<AccountProfileEditor> createState() => _ProfileState();
}

class _ProfileState extends CapabilityState<AccountProfileEditor> {
  late final originalName = widget.user['displayName']?.toString() ?? '';
  late final name = TextEditingController(text: originalName);
  late final originalPortrait = widget.user['avatarUrl']?.toString() ?? '';
  String? portrait;
  Uint8List? preview;

  @override
  void initialize() {
    preview = portraitBytes(originalPortrait);
  }

  Uint8List? portraitBytes(String value) {
    const prefix = 'data:image/png;base64,';
    if (!value.startsWith(prefix) || value.length > 750000) return null;
    try {
      return base64Decode(value.substring(prefix.length));
    } on FormatException {
      return null;
    }
  }

  @override
  void dispose() {
    name.dispose();
    super.dispose();
  }

  Future<void> pick() => perform((_) async {
    final file = await ImagePicker().pickImage(source: ImageSource.gallery);
    if (file == null || !current) return;
    final value = await prepareAccountPortrait(file);
    if (!current) return;
    setState(() {
      portrait = value;
      preview = portraitBytes(value);
    });
  });

  Future<void> save() => perform((api) async {
    final id = widget.user['id'] as String;
    if (owner?.enrollment?.ownerUserId != id) return;
    final value = name.text.trim();
    await api.saveAccountProfile(
      ownerId: id,
      name: value == originalName ? null : value,
      portrait: portrait == originalPortrait ? null : portrait,
    );
    if (mounted && current) Navigator.pop(context, true);
  });

  @override
  Widget build(BuildContext context) {
    if (invalidated) return identityNotice;
    final value = name.text.trim();
    final edited =
        value != originalName ||
        (portrait != null && portrait != originalPortrait);
    return ListView(
      controller: widget.scroll,
      padding: const EdgeInsets.all(16),
      children: [
        Align(
          alignment: AlignmentDirectional.centerStart,
          child: CircleAvatar(
            radius: 30,
            foregroundImage: preview == null ? null : MemoryImage(preview!),
            child: const Icon(Icons.person_outline),
          ),
        ),
        Wrap(
          children: [
            TextButton(onPressed: busy ? null : pick, child: text('选择头像')),
            if ((portrait ?? originalPortrait).isNotEmpty)
              TextButton(
                onPressed: busy
                    ? null
                    : () => setState(() {
                        portrait = '';
                        preview = null;
                      }),
                child: text('移除头像'),
              ),
          ],
        ),
        const SizedBox(height: 12),
        TextField(
          controller: name,
          enabled: !busy,
          maxLength: 64,
          decoration: InputDecoration(labelText: mobileText(context, '昵称')),
          onChanged: (_) => setState(() {}),
        ),
        ...feedback,
        FilledButton(
          onPressed: busy || !edited || value.isEmpty || value.runes.length > 64
              ? null
              : save,
          child: text('保存资料'),
        ),
      ],
    );
  }
}
