import 'package:flutter/material.dart';

import 'mobile_outline_icon.dart';
import 'mobile_display_preferences.dart';

class AutomationNotice extends StatefulWidget {
  final IconData icon;
  final Color color;
  final Color background;
  final String message;

  const AutomationNotice({
    super.key,
    required this.icon,
    required this.color,
    required this.background,
    required this.message,
  });

  @override
  State<AutomationNotice> createState() => _AutomationNoticeState();
}

class _AutomationNoticeState extends State<AutomationNotice>
    with AutomaticKeepAliveClientMixin<AutomationNotice> {
  bool _expanded = false;

  @override
  bool get wantKeepAlive => _expanded;

  @override
  void didUpdateWidget(covariant AutomationNotice oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.message != widget.message && _expanded) {
      _expanded = false;
      updateKeepAlive();
    }
  }

  void _toggle() {
    setState(() => _expanded = !_expanded);
    updateKeepAlive();
  }

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final defaults = DefaultTextStyle.of(context);
    final style = defaults.style
        .merge(Theme.of(context).textTheme.bodySmall)
        .copyWith(
          color: widget.color,
          fontSize: 13,
          height: 1.5,
          fontWeight: MediaQuery.boldTextOf(context) ? FontWeight.bold : null,
        );
    final scaler = MediaQuery.textScalerOf(context);
    final direction = Directionality.of(context);
    final locale = Localizations.maybeLocaleOf(context);
    return Container(
      padding: const EdgeInsets.all(11),
      decoration: BoxDecoration(
        color: widget.background,
        border: Border.all(color: widget.color.withValues(alpha: .14)),
        borderRadius: BorderRadius.circular(10),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          MobileOutlineIcon(widget.icon, size: 18, color: widget.color),
          const SizedBox(width: 8),
          Expanded(
            child: LayoutBuilder(
              builder: (context, constraints) {
                final painter = TextPainter(
                  text: TextSpan(text: widget.message, style: style),
                  textAlign: TextAlign.start,
                  textDirection: direction,
                  textScaler: scaler,
                  locale: locale,
                  maxLines: 3,
                  ellipsis: '\u2026',
                  textHeightBehavior: defaults.textHeightBehavior,
                )..layout(maxWidth: constraints.maxWidth);
                final overflows = painter.didExceedMaxLines;
                painter.dispose();
                final body = Text(
                  widget.message,
                  style: style,
                  textAlign: TextAlign.start,
                  textDirection: direction,
                  textScaler: scaler,
                  locale: locale,
                  textHeightBehavior: defaults.textHeightBehavior,
                  maxLines: _expanded ? null : 3,
                  overflow: _expanded
                      ? TextOverflow.visible
                      : TextOverflow.ellipsis,
                );
                return Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    if (_expanded) SelectionArea(child: body) else body,
                    if (overflows)
                      Align(
                        alignment: AlignmentDirectional.centerStart,
                        child: Semantics(
                          expanded: _expanded,
                          child: TextButton(
                            onPressed: _toggle,
                            style: TextButton.styleFrom(
                              foregroundColor: widget.color,
                              minimumSize: const Size(0, 44),
                              padding: const EdgeInsets.symmetric(
                                horizontal: 6,
                                vertical: 8,
                              ),
                              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                              textStyle: Theme.of(context).textTheme.labelLarge
                                  ?.copyWith(
                                    fontSize: 13,
                                    height: 1.4,
                                    fontWeight: FontWeight.w600,
                                  ),
                            ),
                            child: Text(
                              mobileText(context, _expanded ? '收起详情' : '展开详情'),
                            ),
                          ),
                        ),
                      ),
                  ],
                );
              },
            ),
          ),
        ],
      ),
    );
  }
}
