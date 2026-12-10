import 'package:flutter/material.dart';
import 'mobile_theme.dart';
import 'mobile_surface_palette.dart';

/// A single scrollable row. Large text never wraps controls onto another row;
/// each tab retains a minimum 44dp touch target and its selected semantics.
class CompactFilterTabs<T> extends StatelessWidget {
  const CompactFilterTabs({
    super.key,
    required this.options,
    required this.selected,
    required this.onSelected,
  });
  final List<(T, String)> options;
  final T selected;
  final ValueChanged<T> onSelected;

  @override
  Widget build(BuildContext context) {
    final theme = context.soduWorkTheme;
    final palette = MobileSurfacePalette.of(context);
    final colors = Theme.of(context).colorScheme;
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: Row(
        children: [
          for (final option in options)
            Padding(
              padding: const EdgeInsets.only(right: 6),
              child: ChoiceChip(
                selected: selected == option.$1,
                showCheckmark: false,
                side: BorderSide.none,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(12),
                ),
                color: WidgetStateProperty.resolveWith(
                  (states) => states.contains(WidgetState.selected)
                      ? palette.enabled
                            ? palette.quietSurface
                            : colors.primaryContainer
                      : Colors.transparent,
                ),
                materialTapTargetSize: MaterialTapTargetSize.padded,
                visualDensity: VisualDensity.standard,
                onSelected: (_) => onSelected(option.$1),
                label: Text(
                  option.$2,
                  maxLines: 1,
                  style: TextStyle(
                    color: selected == option.$1
                        ? palette.enabled
                              ? palette.ink
                              : colors.onPrimaryContainer
                        : theme.inkMuted,
                    fontSize: 14,
                    fontWeight: selected == option.$1
                        ? FontWeight.w600
                        : FontWeight.w400,
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}
