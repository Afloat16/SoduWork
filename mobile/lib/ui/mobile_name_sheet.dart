import 'package:flutter/material.dart';

import '../state/mobile_scope.dart';
import 'mobile_display_preferences.dart';
import 'mobile_outline_icon.dart';

Future<String?> showMobileNameSheet(
  BuildContext context, {
  required String title,
  required String hint,
  required String action,
  required int maxLength,
  String initial = '',
  String location = '',
}) {
  final owner = MobileScope.read(context);
  final identity = owner.identityRevision;
  final form = _NameForm(
    title: mobileText(context, title),
    hint: mobileText(context, hint),
    action: mobileText(context, action),
    cancel: mobileText(context, '取消'),
    requiredMessage: mobileText(context, '请输入名称'),
    maxLength: maxLength,
    initial: initial,
    location: location,
  );
  final changed = mobileText(context, '账号已切换，请关闭后重试。');
  return showModalBottomSheet<String>(
    context: context,
    useSafeArea: true,
    isScrollControlled: true,
    showDragHandle: false,
    backgroundColor: Theme.of(context).colorScheme.surface,
    constraints: const BoxConstraints(maxWidth: 560),
    shape: const RoundedRectangleBorder(
      borderRadius: BorderRadius.vertical(top: Radius.circular(22)),
    ),
    builder: (ctx) => Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(ctx).bottom),
      child: SafeArea(
        top: false,
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(22, 10, 22, 16),
          child: ListenableBuilder(
            listenable: owner,
            builder: (_, _) => owner.identityRevision == identity
                ? form
                : Padding(
                    padding: const EdgeInsets.symmetric(vertical: 16),
                    child: Text(changed),
                  ),
          ),
        ),
      ),
    ),
  );
}

class _NameForm extends StatefulWidget {
  final String title, hint, action, cancel, initial, location, requiredMessage;
  final int maxLength;
  const _NameForm({
    required this.title,
    required this.hint,
    required this.action,
    required this.cancel,
    required this.requiredMessage,
    required this.initial,
    required this.location,
    required this.maxLength,
  });
  @override
  State<_NameForm> createState() => _NameFormState();
}

class _NameFormState extends State<_NameForm> {
  late final _name = TextEditingController(text: widget.initial);
  bool _missing = false;
  void _submit() {
    final name = _name.text.trim();
    if (name.isEmpty) {
      setState(() => _missing = true);
      return;
    }
    Navigator.pop(context, name);
  }

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: Semantics(
                header: true,
                child: Text(
                  widget.title,
                  style: theme.textTheme.titleLarge?.copyWith(
                    fontSize: 20,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ),
            IconButton(
              tooltip: widget.cancel,
              onPressed: () => Navigator.pop(context),
              icon: const MobileOutlineIcon(Icons.close_rounded, size: 19),
            ),
          ],
        ),
        const SizedBox(height: 8),
        TextField(
          controller: _name,
          autofocus: true,
          maxLength: widget.maxLength,
          textInputAction: TextInputAction.done,
          onSubmitted: (_) => _submit(),
          onChanged: (_) => setState(() => _missing = false),
          decoration: InputDecoration(
            hintText: widget.hint,
            errorText: _missing ? widget.requiredMessage : null,
            filled: true,
            fillColor: theme.colorScheme.surfaceContainerLow,
            border: OutlineInputBorder(
              borderRadius: BorderRadius.circular(11),
              borderSide: BorderSide.none,
            ),
            enabledBorder: OutlineInputBorder(
              borderRadius: BorderRadius.circular(11),
              borderSide: BorderSide.none,
            ),
            contentPadding: const EdgeInsets.symmetric(
              horizontal: 12,
              vertical: 12,
            ),
            counterText: '',
            suffix: ExcludeSemantics(
              child: Text(
                '${_name.text.characters.length} / ${widget.maxLength}',
                style: theme.textTheme.labelSmall?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ),
          ),
        ),
        if (widget.location.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Row(
              children: [
                MobileOutlineIcon(
                  Icons.folder_outlined,
                  size: 16,
                  color: theme.colorScheme.onSurfaceVariant,
                ),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    widget.location,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                ),
              ],
            ),
          ),
        const SizedBox(height: 14),
        FilledButton(
          onPressed: _submit,
          style: FilledButton.styleFrom(minimumSize: const Size(0, 46)),
          child: Text(widget.action),
        ),
      ],
    );
  }
}
