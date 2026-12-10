import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';

import '../state/mobile_state.dart';
import 'mobile_display_preferences.dart';
import 'mobile_outline_icon.dart';
import 'mobile_theme.dart';

/// The drawer owns a small, in-memory view of the active Hub account.
/// The parent keys this widget by endpoint, owner and authentication revision.
class DrawerAccountFooter extends StatefulWidget {
  const DrawerAccountFooter({
    super.key,
    required this.state,
    required this.visible,
    required this.preview,
    required this.onAccount,
    required this.onSettings,
    this.onNotifications,
  });

  final MobileState state;
  final bool visible, preview;
  final VoidCallback onAccount, onSettings;
  final VoidCallback? onNotifications;

  @override
  State<DrawerAccountFooter> createState() => _DrawerAccountFooterState();
}

class _DrawerAccountFooterState extends State<DrawerAccountFooter> {
  String _name = '', _username = '';
  String? _portraitSource;
  Uint8List? _portrait;
  bool _loading = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void didUpdateWidget(DrawerAccountFooter oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.visible && !oldWidget.visible) _load();
  }

  Future<void> _load() async {
    final state = widget.state;
    final owner = state.enrollment?.ownerUserId ?? '';
    if (_loading ||
        widget.preview ||
        !widget.visible ||
        owner.isEmpty ||
        state.phase != MobilePhase.ready) {
      return;
    }
    _loading = true;
    final revision = state.identityRevision;
    try {
      final data = await state.api.currentAccount();
      if (!mounted ||
          revision != state.identityRevision ||
          owner != state.enrollment?.ownerUserId) {
        return;
      }
      final user = data['user'];
      if (user is! Map || user['id'] != owner) return;
      final portrait = user['avatarUrl'];
      final source =
          portrait is String &&
              portrait.length <= 750000 &&
              portrait.startsWith('data:image/png;base64,')
          ? portrait
          : null;
      final name = (user['displayName'] as String? ?? '').trim();
      final username = (user['username'] as String? ?? '').trim();
      if (_name == name && _username == username && _portraitSource == source) {
        return;
      }
      if (_portraitSource != source) {
        _portraitSource = source;
        _portrait = null;
        if (source != null) {
          try {
            _portrait = base64Decode(
              source.substring('data:image/png;base64,'.length),
            );
          } on FormatException {
            // Leave the account initials visible for an invalid portrait.
          }
        }
      }
      setState(() {
        _name = name;
        _username = username;
      });
    } catch (_) {
      // The account and settings routes remain available when the Hub is offline.
    } finally {
      _loading = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    final count = widget.state.unreadMessageCount ?? 0;
    final name = _name.isNotEmpty ? _name : _username;
    final title = name.isNotEmpty
        ? name
        : mobileText(context, widget.preview ? '界面预览' : '账号');
    final initials = name.isEmpty ? '' : name.characters.first.toUpperCase();
    final fallback = initials.isEmpty
        ? Icon(CupertinoIcons.person_fill, color: theme.primary, size: 17)
        : Text(
            initials,
            textScaler: TextScaler.noScaling,
            style: TextStyle(
              color: theme.primary,
              fontSize: 16,
              fontWeight: FontWeight.w600,
            ),
          );
    final bytes = _portrait;
    final bellLabel = mobileText(context, '通知');
    return DecoratedBox(
      decoration: BoxDecoration(
        color: theme.surface,
        border: Border(top: BorderSide(color: theme.line)),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 7, 8, 7),
        child: Row(
          children: [
            Expanded(
              child: InkWell(
                onTap: widget.onAccount,
                borderRadius: BorderRadius.circular(12),
                child: ConstrainedBox(
                  constraints: const BoxConstraints(minHeight: 48),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 4),
                    child: Row(
                      children: [
                        ExcludeSemantics(
                          child: ClipOval(
                            child: Container(
                              width: 34,
                              height: 34,
                              color: theme.primarySoft,
                              alignment: Alignment.center,
                              child: bytes == null
                                  ? fallback
                                  : Image.memory(
                                      bytes,
                                      width: 34,
                                      height: 34,
                                      fit: BoxFit.cover,
                                      frameBuilder: (_, child, frame, _) =>
                                          frame == null ? fallback : child,
                                      errorBuilder: (_, _, _) => fallback,
                                    ),
                            ),
                          ),
                        ),
                        const SizedBox(width: 9),
                        Expanded(
                          child: Column(
                            mainAxisSize: MainAxisSize.min,
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                title,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 14,
                                  height: 1.3,
                                  fontWeight: FontWeight.w600,
                                  color: theme.ink,
                                ),
                              ),
                              if (_name.isNotEmpty &&
                                  _username.isNotEmpty &&
                                  _name != _username)
                                Text(
                                  _username,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 12,
                                    height: 1.35,
                                    color: theme.inkMuted,
                                  ),
                                ),
                            ],
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
            if (widget.onNotifications != null)
              IconButton(
                tooltip: bellLabel,
                onPressed: widget.onNotifications,
                constraints: const BoxConstraints.tightFor(
                  width: 48,
                  height: 44,
                ),
                icon: Badge(
                  isLabelVisible: count > 0,
                  backgroundColor: theme.danger,
                  textColor: SoduWorkTheme.readableOn(theme.danger),
                  label: Text(
                    count > 99 ? '99+' : '$count',
                    semanticsLabel: '$count',
                  ),
                  child: MobileOutlineIcon(
                    CupertinoIcons.bell,
                    size: 21,
                    color: theme.inkSecondary,
                  ),
                ),
              ),
            IconButton(
              tooltip: mobileText(context, '设置'),
              onPressed: widget.onSettings,
              constraints: const BoxConstraints.tightFor(width: 44, height: 44),
              icon: MobileOutlineIcon(
                CupertinoIcons.gear_alt,
                size: 21,
                color: theme.inkSecondary,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
