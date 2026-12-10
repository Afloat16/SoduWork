import 'package:flutter/cupertino.dart';

/// Quiet, equally weighted outlines with the caller's source identity intact.
class ConversationSourceIcon extends StatelessWidget {
  const ConversationSourceIcon({
    super.key,
    required this.sourceIcon,
    required this.color,
  });

  final IconData sourceIcon;
  final Color color;
  static const double extent = 18;

  @override
  Widget build(BuildContext context) {
    if (sourceIcon != CupertinoIcons.desktopcomputer &&
        sourceIcon != CupertinoIcons.cloud &&
        sourceIcon != CupertinoIcons.chat_bubble_text) {
      return Icon(sourceIcon, size: extent, color: color);
    }
    return SizedBox.square(
      dimension: extent,
      child: CustomPaint(painter: _SourceOutlinePainter(sourceIcon, color)),
    );
  }
}

class _SourceOutlinePainter extends CustomPainter {
  const _SourceOutlinePainter(this.sourceIcon, this.color);

  final IconData sourceIcon;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.save();
    canvas.scale(size.width / 24, size.height / 24);
    final stroke = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.85
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    if (sourceIcon == CupertinoIcons.desktopcomputer) {
      canvas.drawRRect(
        RRect.fromRectAndRadius(
          const Rect.fromLTRB(2, 3.5, 22, 16.5),
          const Radius.circular(1.7),
        ),
        stroke,
      );
      canvas.drawPath(
        Path()
          ..moveTo(12, 16.5)
          ..lineTo(12, 20.5)
          ..moveTo(8, 20.5)
          ..lineTo(16, 20.5),
        stroke,
      );
    } else if (sourceIcon == CupertinoIcons.cloud) {
      canvas.drawPath(
        Path()
          ..moveTo(6.5, 19)
          ..cubicTo(3.6, 19, 2, 17.2, 2, 14.9)
          ..cubicTo(2, 12.9, 3.2, 11.2, 5.2, 10.7)
          ..cubicTo(5.4, 7, 8.1, 4.8, 11.4, 4.8)
          ..cubicTo(14.5, 4.8, 16.8, 6.6, 17.5, 9.4)
          ..cubicTo(20.1, 9.5, 22, 11.5, 22, 14.1)
          ..cubicTo(22, 16.9, 20.2, 19, 17.6, 19)
          ..close(),
        stroke,
      );
    } else {
      canvas.drawPath(
        Path()
          ..moveTo(6, 4)
          ..lineTo(18, 4)
          ..quadraticBezierTo(21, 4, 21, 7)
          ..lineTo(21, 15)
          ..quadraticBezierTo(21, 18, 18, 18)
          ..lineTo(10, 18)
          ..lineTo(5, 21)
          ..lineTo(5, 17.8)
          ..quadraticBezierTo(3, 17.2, 3, 15)
          ..lineTo(3, 7)
          ..quadraticBezierTo(3, 4, 6, 4)
          ..close()
          ..moveTo(7.5, 9)
          ..lineTo(16.5, 9)
          ..moveTo(7.5, 13)
          ..lineTo(13.5, 13),
        stroke,
      );
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(_SourceOutlinePainter oldDelegate) =>
      sourceIcon != oldDelegate.sourceIcon || color != oldDelegate.color;
}
