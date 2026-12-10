import 'package:flutter/material.dart';
import '../sdk/soduwork_brand.dart';
import 'mobile_theme.dart';
import 'mobile_outline_icon.dart';

class GroupedFormPalette {
  const GroupedFormPalette._(this.brand, this.scheme);
  final SoduWorkBrandTheme brand;
  final ColorScheme scheme;
  factory GroupedFormPalette.of(BuildContext context) => GroupedFormPalette._(
    context.soduWorkTheme,
    Theme.of(context).colorScheme,
  );

  bool get dark => scheme.brightness == Brightness.dark;
  Color get background => brand.canvas;
  Color get card => brand.surface;
  Color get line => brand.line;
  Color get ink => brand.ink;
  Color get secondary => brand.inkSecondary;
  Color get accent => scheme.primary;
  Color get accentSoft => scheme.primaryContainer;
  Color get onAccent => scheme.onPrimary;
  Color get footer => brand.surfaceRaised;
  Color get neutral => brand.surfaceMuted;

  ButtonStyle get primaryButton => FilledButton.styleFrom(
    backgroundColor: accent,
    foregroundColor: onAccent,
    minimumSize: const Size(44, 48),
    padding: const EdgeInsets.symmetric(horizontal: 14),
    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
    textStyle: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
  );
  ButtonStyle get secondaryButton => OutlinedButton.styleFrom(
    backgroundColor: neutral,
    foregroundColor: secondary,
    side: BorderSide.none,
    minimumSize: const Size(72, 48),
    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
  );
}

class GroupedFormPanel extends StatelessWidget {
  const GroupedFormPanel({
    super.key,
    this.title,
    this.trailing,
    this.highlighted = false,
    this.padding = const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
    required this.children,
  });
  final String? title;
  final Widget? trailing;
  final bool highlighted;
  final EdgeInsetsGeometry padding;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final colors = GroupedFormPalette.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: [
        if (title != null || trailing != null)
          Padding(
            padding: const EdgeInsetsDirectional.fromSTEB(3, 0, 0, 6),
            child: Row(
              children: [
                if (title != null)
                  Expanded(
                    child: Semantics(
                      header: true,
                      child: Text(
                        title!,
                        style: TextStyle(
                          fontSize: 13,
                          height: 1.3,
                          fontWeight: FontWeight.w600,
                          color: colors.secondary,
                        ),
                      ),
                    ),
                  ),
                ?trailing,
              ],
            ),
          ),
        Material(
          color: highlighted
              ? Color.alphaBlend(
                  colors.accent.withValues(alpha: colors.dark ? .10 : .06),
                  colors.card,
                )
              : colors.card,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(15),
            side: BorderSide(
              color: highlighted
                  ? Color.alphaBlend(
                      colors.accent.withValues(alpha: .16),
                      colors.line,
                    )
                  : colors.line,
            ),
          ),
          clipBehavior: Clip.antiAlias,
          child: Padding(
            padding: padding,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              mainAxisSize: MainAxisSize.min,
              children: children,
            ),
          ),
        ),
      ],
    );
  }
}

class GroupedFormRow extends StatelessWidget {
  const GroupedFormRow({
    super.key,
    required this.icon,
    required this.label,
    this.value = '',
    this.valueWidget,
    this.onTap,
    this.expanded,
  });
  final IconData icon;
  final String label;
  final String value;
  final Widget? valueWidget;
  final VoidCallback? onTap;
  final bool? expanded;
  @override
  Widget build(BuildContext context) {
    final colors = GroupedFormPalette.of(context);
    return InkWell(
      onTap: onTap,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 48),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 8),
          child: Row(
            children: [
              MobileOutlineIcon(icon, size: 18, color: colors.secondary),
              const SizedBox(width: 8),
              Expanded(
                flex: 2,
                child: Text(
                  label,
                  style: TextStyle(
                    fontSize: 15,
                    color: colors.ink,
                    fontWeight: FontWeight.w500,
                  ),
                ),
              ),
              const SizedBox(width: 6),
              Expanded(
                flex: 3,
                child: DefaultTextStyle.merge(
                  textAlign: TextAlign.end,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 14, color: colors.secondary),
                  child: valueWidget ?? Text(value),
                ),
              ),
              const SizedBox(width: 4),
              MobileOutlineIcon(
                expanded == null
                    ? Icons.chevron_right_rounded
                    : expanded!
                    ? Icons.expand_less_rounded
                    : Icons.expand_more_rounded,
                size: 16,
                color: colors.secondary,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class GroupedFormDivider extends StatelessWidget {
  const GroupedFormDivider({super.key});
  @override
  Widget build(BuildContext context) => Divider(
    height: 1,
    thickness: 1,
    color: GroupedFormPalette.of(context).line,
  );
}

InputDecoration groupedWritingDecoration(
  BuildContext context,
  String label, {
  String? hint,
}) {
  final palette = GroupedFormPalette.of(context);
  return InputDecoration(
    labelText: label,
    hintText: hint,
    floatingLabelBehavior: FloatingLabelBehavior.always,
    floatingLabelStyle: TextStyle(
      color: palette.secondary,
      fontWeight: FontWeight.w600,
      fontSize: 16,
    ),
    hintStyle: TextStyle(
      color: palette.secondary.withValues(alpha: .75),
      fontSize: 14,
      fontWeight: FontWeight.w400,
    ),
    border: InputBorder.none,
    enabledBorder: InputBorder.none,
    focusedBorder: InputBorder.none,
    errorBorder: InputBorder.none,
    focusedErrorBorder: InputBorder.none,
    disabledBorder: InputBorder.none,
    filled: false,
    counterText: '',
    isDense: true,
    contentPadding: const EdgeInsets.symmetric(vertical: 10),
  );
}
