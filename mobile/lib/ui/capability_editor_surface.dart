import 'package:flutter/material.dart';

import 'mobile_outline_icon.dart';
import '../state/mobile_scope.dart';

class CapabilityEditorBody extends StatelessWidget {
  final Widget body;
  final Widget footer;

  const CapabilityEditorBody({
    super.key,
    required this.body,
    required this.footer,
  });

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) {
      // Scaffold (or an enclosing dialog) has already consumed keyboard insets.
      // Keep some editing space while allowing tall feedback to scroll.
      final bodySpace = constraints.maxHeight < 200
          ? constraints.maxHeight * .4
          : 80.0;
      return Column(
        children: [
          Expanded(child: body),
          ConstrainedBox(
            constraints: BoxConstraints(
              maxHeight: constraints.maxHeight - bodySpace,
            ),
            child: _ScrollableEditorMessage(
              reverse: true,
              padding: EdgeInsets.zero,
              child: footer,
            ),
          ),
        ],
      );
    },
  );
}

class CapabilityEditorSurface extends StatelessWidget {
  final Widget child;
  final EdgeInsetsGeometry padding;

  const CapabilityEditorSurface({
    super.key,
    required this.child,
    this.padding = const EdgeInsets.all(14),
  });

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Card(
      margin: const EdgeInsets.symmetric(vertical: 4),
      elevation: 0,
      color: colors.surface,
      surfaceTintColor: Colors.transparent,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: colors.outlineVariant.withValues(alpha: .8)),
      ),
      child: Padding(padding: padding, child: child),
    );
  }
}

class CapabilityEditorNotice extends StatelessWidget {
  final String message;
  final bool isError;
  final bool bounded;
  final Key? textKey;

  const CapabilityEditorNotice({
    super.key,
    required this.message,
    this.isError = false,
    this.bounded = false,
    this.textKey,
  });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final owner = context
        .dependOnInheritedWidgetOfExactType<MobileScope>()
        ?.notifier;
    final color = isError
        ? theme.colorScheme.error
        : theme.colorScheme.onSurfaceVariant;
    final body = SelectionArea(
      child: Text(
        message,
        key: textKey,
        style: theme.textTheme.bodySmall?.copyWith(
          color: color,
          fontSize: 13,
          height: 1.5,
        ),
      ),
    );
    return CapabilityEditorSurface(
      padding: const EdgeInsets.all(12),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          MobileOutlineIcon(Icons.info_outline_rounded, size: 18, color: color),
          const SizedBox(width: 8),
          Expanded(
            child: bounded
                ? ConstrainedBox(
                    constraints: BoxConstraints(
                      maxHeight:
                          ((MediaQuery.sizeOf(context).height -
                                      MediaQuery.viewInsetsOf(context).bottom) *
                                  .22)
                              .clamp(48, 144),
                    ),
                    child: _ScrollableEditorMessage(
                      key: ValueKey((owner, owner?.identityRevision, message)),
                      child: body,
                    ),
                  )
                : body,
          ),
        ],
      ),
    );
  }
}

class _ScrollableEditorMessage extends StatefulWidget {
  final Widget child;
  final bool reverse;
  final EdgeInsetsGeometry padding;
  const _ScrollableEditorMessage({
    super.key,
    required this.child,
    this.reverse = false,
    this.padding = const EdgeInsetsDirectional.only(end: 8),
  });

  @override
  State<_ScrollableEditorMessage> createState() =>
      _ScrollableEditorMessageState();
}

class _ScrollableEditorMessageState extends State<_ScrollableEditorMessage> {
  final _scroll = ScrollController(keepScrollOffset: false);

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scrollbar(
    controller: _scroll,
    thumbVisibility: true,
    thickness: 3,
    radius: const Radius.circular(3),
    child: SingleChildScrollView(
      controller: _scroll,
      primary: false,
      reverse: widget.reverse,
      padding: widget.padding,
      child: widget.child,
    ),
  );
}
