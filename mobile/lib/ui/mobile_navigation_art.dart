import 'package:flutter/material.dart';
import 'package:flutter_svg/flutter_svg.dart';

/// Drawer destinations use the same artwork as the desktop rail.
class MobileNavigationArt extends StatelessWidget {
  const MobileNavigationArt(
    this.name, {
    super.key,
    this.selected = false,
    this.size = 22,
  });

  final String name;
  final bool selected;
  final double size;

  @override
  Widget build(BuildContext context) {
    final color =
        IconTheme.of(context).color ??
        Theme.of(context).colorScheme.onSurfaceVariant;
    return SvgPicture.asset(
      'assets/brand/navigation/$name${selected ? '' : '-outline'}.svg',
      width: size,
      height: size,
      excludeFromSemantics: true,
      colorFilter: selected ? null : ColorFilter.mode(color, BlendMode.srcIn),
    );
  }
}
