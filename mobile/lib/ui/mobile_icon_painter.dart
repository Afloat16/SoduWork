import 'dart:math' as math;

import 'package:flutter/material.dart';

import 'mobile_icon_symbols.dart';

/// Explicit, unfilled shapes for the non-input mobile icon vocabulary.
class MobileIconPainter extends CustomPainter {
  const MobileIconPainter({
    required this.symbol,
    required this.color,
    this.mirror = false,
  });

  final MobileIconSymbol symbol;
  final Color color;
  final bool mirror;

  @override
  void paint(Canvas canvas, Size size) {
    final extent = size.shortestSide;
    if (!extent.isFinite || extent <= 0) return;
    final actualStroke = (extent / 24 * 2.2).clamp(1.45, 2.2);
    final stroke = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = actualStroke * 24 / extent
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    canvas.save();
    try {
      canvas.translate((size.width - extent) / 2, (size.height - extent) / 2);
      canvas.scale(extent / 24);
      if (mirror) {
        canvas.translate(24, 0);
        canvas.scale(-1, 1);
      }
      _draw(_Outline(canvas, stroke));
    } finally {
      canvas.restore();
    }
  }

  void _draw(_Outline d) {
    switch (symbol) {
      case MobileIconSymbol.menu:
        d.line(3, 8, 21, 8);
        d.line(3, 16, 16, 16);
      case MobileIconSymbol.close:
        d.cross(6, 6, 18, 18);
      case MobileIconSymbol.plus:
        d.line(5, 12, 19, 12);
        d.line(12, 5, 12, 19);
      case MobileIconSymbol.minus:
        d.line(5, 12, 19, 12);
      case MobileIconSymbol.more:
      case MobileIconSymbol.moreVertical:
        for (final position in [5.0, 12.0, 19.0]) {
          d.dot(
            symbol == MobileIconSymbol.more ? position : 12,
            symbol == MobileIconSymbol.more ? 12 : position,
          );
        }
      case MobileIconSymbol.back:
        d.line(20, 12, 4, 12);
        d.chevron(10, 6, 4, 12, 10, 18);
      case MobileIconSymbol.forward:
        d.line(4, 12, 20, 12);
        d.chevron(14, 6, 20, 12, 14, 18);
      case MobileIconSymbol.up:
        d.line(12, 20, 12, 4);
        d.chevron(6, 10, 12, 4, 18, 10);
      case MobileIconSymbol.chevronBack:
        d.chevron(15, 5, 8, 12, 15, 19);
      case MobileIconSymbol.chevronForward:
        d.chevron(9, 5, 16, 12, 9, 19);
      case MobileIconSymbol.chevronUp:
        d.chevron(5, 15, 12, 8, 19, 15);
      case MobileIconSymbol.chevronDown:
        d.chevron(5, 9, 12, 16, 19, 9);
      case MobileIconSymbol.refresh:
        d.arrowArc(8, .45, math.pi * 2 - .9);
      case MobileIconSymbol.restart:
        d.arrowArc(8, math.pi - .45, -math.pi * 2 + .9);
      case MobileIconSymbol.sync:
      case MobileIconSymbol.syncProblem:
      case MobileIconSymbol.autoMode:
        d.arrowArc(8, -math.pi + .55, math.pi - 1.1);
        d.arrowArc(8, .55, math.pi - 1.1);
        if (symbol == MobileIconSymbol.syncProblem) d.exclamation(12, 8, 15);
        if (symbol == MobileIconSymbol.autoMode) {
          d.chevron(9, 16, 12, 8, 15, 16);
          d.line(10, 13, 14, 13);
        }
      case MobileIconSymbol.history:
        d.arrowArc(8.5, math.pi - .45, -math.pi * 2 + .9);
        d.chevron(12, 7, 12, 12, 15.5, 14);
      case MobileIconSymbol.clock:
        d.circle(12, 12, 9);
        d.chevron(12, 6.5, 12, 12, 16, 14);
      case MobileIconSymbol.timer:
        d.circle(12, 14, 7.5);
        d.line(9, 2, 15, 2);
        d.line(12, 2, 12, 6.5);
        d.line(18, 7, 20, 5);
        d.line(12, 14, 12, 10);
      case MobileIconSymbol.calendar:
        d.rrect(3, 5, 21, 21);
        d.line(3, 10, 21, 10);
        d.line(7, 2.5, 7, 7);
        d.line(17, 2.5, 17, 7);
        d.line(7, 14, 10, 14);
        d.line(14, 14, 17, 14);
        d.line(7, 17, 10, 17);
      case MobileIconSymbol.search:
      case MobileIconSymbol.searchOff:
        d.circle(10.5, 10.5, 6.5);
        d.line(15.2, 15.2, 21, 21);
        if (symbol == MobileIconSymbol.searchOff) d.line(3, 3, 18, 18);
      case MobileIconSymbol.filter:
        d.line(3, 6, 7, 6);
        d.line(11, 6, 21, 6);
        d.circle(9, 6, 2);
        d.line(3, 12, 13, 12);
        d.line(17, 12, 21, 12);
        d.circle(15, 12, 2);
        d.line(3, 18, 5, 18);
        d.line(9, 18, 21, 18);
        d.circle(7, 18, 2);
      case MobileIconSymbol.grid:
        for (final x in [3.0, 14.0]) {
          for (final y in [3.0, 14.0]) {
            d.rrect(x, y, x + 7, y + 7, radius: 1.3);
          }
        }
      case MobileIconSymbol.list:
        d.rrect(3, 4, 21, 20);
        d.line(8, 4, 8, 20);
        d.line(3, 9.3, 21, 9.3);
        d.line(3, 14.7, 21, 14.7);
      case MobileIconSymbol.layers:
        d.path(
          Path()
            ..moveTo(3, 7)
            ..lineTo(12, 2.5)
            ..lineTo(21, 7)
            ..lineTo(12, 11.5)
            ..close(),
        );
        d.chevron(3, 12, 12, 16.5, 21, 12);
        d.chevron(3, 17, 12, 21.5, 21, 17);
      case MobileIconSymbol.computer:
        d.rrect(2, 3.5, 22, 16.5, radius: 1.7);
        d.line(12, 16.5, 12, 20.5);
        d.line(8, 20.5, 16, 20.5);
      case MobileIconSymbol.laptop:
        d.rrect(4, 4, 20, 16, radius: 1.4);
        d.path(
          Path()
            ..moveTo(4, 16)
            ..lineTo(1.8, 20)
            ..lineTo(22.2, 20)
            ..lineTo(20, 16),
        );
        d.line(9, 17.5, 15, 17.5);
      case MobileIconSymbol.devices:
        d.path(
          Path()
            ..moveTo(11, 17)
            ..lineTo(3, 17)
            ..lineTo(3, 4)
            ..lineTo(20, 4)
            ..lineTo(20, 7),
        );
        d.line(7, 17, 7, 20);
        d.line(4, 20, 10, 20);
        d.rrect(14, 9, 22, 22, radius: 1.5);
        d.line(17, 19.5, 19, 19.5);
      case MobileIconSymbol.phone:
        d.rrect(6, 2.5, 18, 21.5, radius: 2);
        d.line(10, 5, 14, 5);
        d.line(10, 19, 14, 19);
      case MobileIconSymbol.cloud:
      case MobileIconSymbol.cloudOff:
      case MobileIconSymbol.cloudDone:
      case MobileIconSymbol.cloudUpload:
        d.cloud();
        if (symbol == MobileIconSymbol.cloudOff) d.line(3, 3, 21, 21);
        if (symbol == MobileIconSymbol.cloudDone) {
          d.check(8, 13, 11, 16, 16, 11);
        }
        if (symbol == MobileIconSymbol.cloudUpload) {
          d.line(12, 17, 12, 10);
          d.chevron(9, 13, 12, 10, 15, 13);
        }
      case MobileIconSymbol.chat:
        d.chat();
        d.line(7.5, 9, 16.5, 9);
        d.line(7.5, 13, 13.5, 13);
      case MobileIconSymbol.forum:
        d.path(
          Path()
            ..moveTo(5, 3)
            ..lineTo(18, 3)
            ..lineTo(18, 13)
            ..lineTo(9, 13)
            ..lineTo(5, 16)
            ..close(),
        );
        d.path(
          Path()
            ..moveTo(18, 7)
            ..lineTo(22, 7)
            ..lineTo(22, 21)
            ..lineTo(17, 18)
            ..lineTo(10, 18)
            ..lineTo(10, 16),
        );
      case MobileIconSymbol.bell:
        d.path(
          Path()
            ..moveTo(4, 17)
            ..quadraticBezierTo(6, 15, 6, 11)
            ..lineTo(6, 9)
            ..cubicTo(6, 1, 18, 1, 18, 9)
            ..lineTo(18, 11)
            ..quadraticBezierTo(18, 15, 20, 17)
            ..close(),
        );
        d.arc(12, 18, 3, .2, math.pi - .4);
      case MobileIconSymbol.folder:
      case MobileIconSymbol.folderPlus:
      case MobileIconSymbol.folderZip:
      case MobileIconSymbol.folderMove:
      case MobileIconSymbol.folderCheck:
        d.folder();
        if (symbol == MobileIconSymbol.folderPlus) {
          d.line(9, 14, 16, 14);
          d.line(12.5, 10.5, 12.5, 17.5);
        }
        if (symbol == MobileIconSymbol.folderZip) {
          d.line(13, 8, 13, 14);
          d.line(11, 10, 13, 10);
          d.line(13, 12, 15, 12);
          d.rrect(11.5, 15, 14.5, 18, radius: .8);
        }
        if (symbol == MobileIconSymbol.folderMove) {
          d.line(8, 14, 17, 14);
          d.chevron(14, 11, 17, 14, 14, 17);
        }
        if (symbol == MobileIconSymbol.folderCheck) {
          d.check(8, 14, 11, 17, 17, 11);
        }
      case MobileIconSymbol.folderOpen:
        d.path(
          Path()
            ..moveTo(3, 18)
            ..lineTo(3, 5)
            ..lineTo(9, 5)
            ..lineTo(11, 7)
            ..lineTo(20, 7)
            ..lineTo(20, 10),
        );
        d.path(
          Path()
            ..moveTo(3, 19)
            ..lineTo(6, 10)
            ..lineTo(22, 10)
            ..lineTo(19, 19)
            ..close(),
        );
      case MobileIconSymbol.file:
      case MobileIconSymbol.article:
      case MobileIconSymbol.fileSearch:
      case MobileIconSymbol.fileOpen:
        final overlay =
            symbol == MobileIconSymbol.fileSearch ||
            symbol == MobileIconSymbol.fileOpen;
        d.file(openCorner: overlay);
        if (symbol == MobileIconSymbol.article) {
          d.line(8, 12, 16, 12);
          d.line(8, 16, 14, 16);
        }
        if (symbol == MobileIconSymbol.fileSearch) {
          d.circle(16, 16, 3.5);
          d.line(18.5, 18.5, 22, 22);
        }
        if (symbol == MobileIconSymbol.fileOpen) {
          d.line(13, 21, 21, 13);
          d.chevron(15, 13, 21, 13, 21, 19);
        }
      case MobileIconSymbol.camera:
        d.path(
          Path()
            ..moveTo(4, 7)
            ..lineTo(7.5, 7)
            ..lineTo(9.5, 4)
            ..lineTo(14.5, 4)
            ..lineTo(16.5, 7)
            ..lineTo(20, 7)
            ..quadraticBezierTo(22, 7, 22, 9)
            ..lineTo(22, 18)
            ..quadraticBezierTo(22, 20, 20, 20)
            ..lineTo(4, 20)
            ..quadraticBezierTo(2, 20, 2, 18)
            ..lineTo(2, 9)
            ..quadraticBezierTo(2, 7, 4, 7)
            ..close(),
        );
        d.circle(12, 13, 3.8);
      case MobileIconSymbol.microphone:
        d.rrect(9, 2, 15, 14, radius: 3);
        d.path(
          Path()
            ..moveTo(5.5, 11)
            ..cubicTo(5.5, 20, 18.5, 20, 18.5, 11),
        );
        d.line(12, 18, 12, 21);
        d.line(8.5, 21, 15.5, 21);
      case MobileIconSymbol.image:
      case MobileIconSymbol.imageOff:
        d.rrect(3, 3, 21, 21);
        d.circle(8, 8, 1.5);
        d.path(
          Path()
            ..moveTo(3, 17)
            ..lineTo(8, 12)
            ..lineTo(12, 16)
            ..lineTo(16, 12)
            ..lineTo(21, 17),
        );
        if (symbol == MobileIconSymbol.imageOff) d.line(2, 2, 22, 22);
      case MobileIconSymbol.copy:
        d.rrect(8, 7, 21, 21);
        d.path(
          Path()
            ..moveTo(16, 4)
            ..lineTo(16, 2)
            ..lineTo(3, 2)
            ..lineTo(3, 16)
            ..lineTo(5, 16),
        );
      case MobileIconSymbol.edit:
      case MobileIconSymbol.compose:
        if (symbol == MobileIconSymbol.compose) {
          d.path(
            Path()
              ..moveTo(11, 4)
              ..lineTo(3, 4)
              ..lineTo(3, 21)
              ..lineTo(20, 21)
              ..lineTo(20, 13),
          );
        }
        d.path(
          Path()
            ..moveTo(7, 17)
            ..lineTo(8, 12)
            ..lineTo(18, 2)
            ..lineTo(22, 6)
            ..lineTo(12, 16)
            ..close(),
        );
        d.line(15.5, 4.5, 19.5, 8.5);
      case MobileIconSymbol.download:
      case MobileIconSymbol.upload:
        d.path(
          Path()
            ..moveTo(4, 15)
            ..lineTo(4, 21)
            ..lineTo(20, 21)
            ..lineTo(20, 15),
        );
        d.line(12, 3, 12, 16);
        if (symbol == MobileIconSymbol.download) {
          d.chevron(7, 11, 12, 16, 17, 11);
        } else {
          d.chevron(7, 8, 12, 3, 17, 8);
        }
      case MobileIconSymbol.external:
        d.path(
          Path()
            ..moveTo(11, 4)
            ..lineTo(3, 4)
            ..lineTo(3, 21)
            ..lineTo(20, 21)
            ..lineTo(20, 13),
        );
        d.line(11, 13, 21, 3);
        d.chevron(14, 3, 21, 3, 21, 10);
      case MobileIconSymbol.share:
        const left = Offset(5.5, 12);
        const radius = 2.5;
        d.circle(left.dx, left.dy, radius);
        for (final right in [const Offset(18.5, 5), const Offset(18.5, 19)]) {
          final delta = right - left;
          final inset = delta / delta.distance * radius;
          final start = left + inset;
          final end = right - inset;
          d.line(start.dx, start.dy, end.dx, end.dy);
          d.circle(right.dx, right.dy, radius);
        }
      case MobileIconSymbol.link:
        d.path(
          Path()
            ..moveTo(10, 14)
            ..cubicTo(8, 12, 8, 10, 10, 8)
            ..lineTo(14, 4)
            ..cubicTo(19, -1, 25, 5, 20, 10)
            ..lineTo(17, 13),
        );
        d.path(
          Path()
            ..moveTo(14, 10)
            ..cubicTo(16, 12, 16, 14, 14, 16)
            ..lineTo(10, 20)
            ..cubicTo(5, 25, -1, 19, 4, 14)
            ..lineTo(7, 11),
        );
      case MobileIconSymbol.paperclip:
        d.path(
          Path()
            ..moveTo(16, 7)
            ..lineTo(8, 15)
            ..cubicTo(5, 18, 8, 21, 11, 18)
            ..lineTo(20, 9)
            ..cubicTo(25, 4, 18, -1, 14, 3)
            ..lineTo(4, 13)
            ..cubicTo(-2, 19, 6, 26, 12, 20)
            ..lineTo(19, 13),
        );
      case MobileIconSymbol.trash:
      case MobileIconSymbol.trashForever:
        d.line(3, 6, 21, 6);
        d.path(
          Path()
            ..moveTo(5, 6)
            ..lineTo(6, 21)
            ..lineTo(18, 21)
            ..lineTo(19, 6),
        );
        d.path(
          Path()
            ..moveTo(8, 6)
            ..lineTo(8, 3)
            ..lineTo(16, 3)
            ..lineTo(16, 6),
        );
        if (symbol == MobileIconSymbol.trashForever) {
          d.cross(9, 11, 15, 17);
        } else {
          d.line(10, 10, 10, 17);
          d.line(14, 10, 14, 17);
        }
      case MobileIconSymbol.archive:
      case MobileIconSymbol.unarchive:
        d.rrect(3, 3, 21, 7, radius: .8);
        d.path(
          Path()
            ..moveTo(5, 7)
            ..lineTo(5, 21)
            ..lineTo(19, 21)
            ..lineTo(19, 7),
        );
        if (symbol == MobileIconSymbol.archive) {
          d.line(9, 11, 15, 11);
        } else {
          d.line(12, 18, 12, 11);
          d.chevron(9, 14, 12, 11, 15, 14);
        }
      case MobileIconSymbol.inbox:
      case MobileIconSymbol.outbox:
        d.path(
          Path()
            ..moveTo(3, 12)
            ..lineTo(7, 12)
            ..lineTo(9, 16)
            ..lineTo(15, 16)
            ..lineTo(17, 12)
            ..lineTo(21, 12)
            ..lineTo(21, 21)
            ..lineTo(3, 21)
            ..close(),
        );
        if (symbol == MobileIconSymbol.inbox) {
          d.line(3, 12, 6, 5);
          d.line(6, 5, 18, 5);
          d.line(18, 5, 21, 12);
        } else {
          d.line(12, 12, 12, 2);
          d.chevron(8, 6, 12, 2, 16, 6);
        }
      case MobileIconSymbol.save:
        d.path(
          Path()
            ..moveTo(3, 3)
            ..lineTo(17, 3)
            ..lineTo(21, 7)
            ..lineTo(21, 21)
            ..lineTo(3, 21)
            ..close(),
        );
        d.rrect(7, 3, 15, 9, radius: .6);
        d.rrect(7, 14, 17, 21, radius: .6);
      case MobileIconSymbol.check:
        d.check(4, 12, 9, 17, 20, 6);
      case MobileIconSymbol.checkCircle:
        d.circle(12, 12, 9);
        d.check(7, 12, 10.5, 15.5, 17, 9);
      case MobileIconSymbol.checklist:
        d.check(3, 6, 5, 8, 8, 4);
        d.check(3, 15, 5, 17, 8, 13);
        d.line(12, 6, 21, 6);
        d.line(12, 15, 21, 15);
      case MobileIconSymbol.clipboard:
      case MobileIconSymbol.clipboardCheck:
      case MobileIconSymbol.assignmentUser:
        d.clipboard();
        if (symbol == MobileIconSymbol.clipboard) {
          d.line(8, 11, 16, 11);
          d.line(8, 15, 14, 15);
        } else if (symbol == MobileIconSymbol.clipboardCheck) {
          d.check(8, 13, 11, 16, 16, 11);
        } else {
          d.circle(12, 11, 2);
          d.path(
            Path()
              ..moveTo(7.5, 18)
              ..cubicTo(7.5, 13, 16.5, 13, 16.5, 18),
          );
        }
      case MobileIconSymbol.factCheck:
        d.rrect(2.5, 4, 21.5, 20);
        d.line(6, 9, 10, 9);
        d.line(6, 13, 10, 13);
        d.line(6, 17, 10, 17);
        d.check(13, 12, 15, 14, 19, 9);
      case MobileIconSymbol.info:
      case MobileIconSymbol.error:
      case MobileIconSymbol.pending:
      case MobileIconSymbol.removeCircle:
        d.circle(12, 12, 9);
        if (symbol == MobileIconSymbol.info) d.info(12, 7, 17);
        if (symbol == MobileIconSymbol.error) d.exclamation(12, 7, 17);
        if (symbol == MobileIconSymbol.pending) {
          for (final x in [8.0, 12.0, 16.0]) {
            d.dot(x, 12, radius: .8);
          }
        }
        if (symbol == MobileIconSymbol.removeCircle) d.line(7, 12, 17, 12);
      case MobileIconSymbol.warning:
        d.path(
          Path()
            ..moveTo(12, 3)
            ..lineTo(22, 21)
            ..lineTo(2, 21)
            ..close(),
        );
        d.exclamation(12, 9, 17);
      case MobileIconSymbol.play:
        d.path(
          Path()
            ..moveTo(7, 3.5)
            ..lineTo(21, 12)
            ..lineTo(7, 20.5)
            ..close(),
        );
      case MobileIconSymbol.stop:
        d.rrect(5, 5, 19, 19, radius: 1);
      case MobileIconSymbol.stopCircle:
        d.circle(12, 12, 9);
        d.rrect(8, 8, 16, 16, radius: .5);
      case MobileIconSymbol.bolt:
        d.path(
          Path()
            ..moveTo(14, 2)
            ..lineTo(5, 14)
            ..lineTo(11, 14)
            ..lineTo(10, 22)
            ..lineTo(19, 10)
            ..lineTo(13, 10)
            ..close(),
        );
      case MobileIconSymbol.sparkles:
        d.sparkle(9, 14, 7);
        d.sparkle(18, 5, 3);
        d.sparkle(20, 19, 2);
      case MobileIconSymbol.wand:
        d.path(
          Path()
            ..moveTo(3, 19)
            ..lineTo(16, 6)
            ..lineTo(19, 9)
            ..lineTo(6, 22)
            ..close(),
        );
        d.line(13, 9, 16, 12);
        d.sparkle(7, 6, 3);
        d.sparkle(20, 3.5, 1.5);
        d.line(20, 14, 22, 14);
      case MobileIconSymbol.plugin:
        d.path(
          Path()
            ..moveTo(4, 4)
            ..lineTo(9, 4)
            ..cubicTo(7, 1, 17, 1, 15, 4)
            ..lineTo(20, 4)
            ..lineTo(20, 9)
            ..cubicTo(15, 7, 15, 17, 20, 15)
            ..lineTo(20, 20)
            ..lineTo(14, 20)
            ..cubicTo(16, 15, 6, 15, 8, 20)
            ..lineTo(4, 20)
            ..close(),
        );
      case MobileIconSymbol.cable:
        d.rrect(3, 4, 9, 9, radius: 1);
        d.line(4.5, 2, 4.5, 4);
        d.line(7.5, 2, 7.5, 4);
        d.path(
          Path()
            ..moveTo(6, 9)
            ..lineTo(6, 15)
            ..cubicTo(6, 21, 18, 21, 18, 15),
        );
        d.rrect(15, 9, 21, 14, radius: 1);
        d.line(16.5, 6, 16.5, 9);
        d.line(19.5, 6, 19.5, 9);
      case MobileIconSymbol.workflow:
        d.rrect(3, 3, 10, 8, radius: 1);
        d.rrect(14, 12, 21, 17, radius: 1);
        d.rrect(3, 17, 10, 22, radius: 1);
        d.line(6.5, 8, 6.5, 17);
        d.line(6.5, 11, 17.5, 11);
        d.line(17.5, 11, 17.5, 12);
      case MobileIconSymbol.hub:
        d.circle(12, 12, 3);
        for (final angle in [-math.pi / 2, math.pi / 6, math.pi * 5 / 6]) {
          final dx = math.cos(angle), dy = math.sin(angle);
          d.line(12 + 3 * dx, 12 + 3 * dy, 12 + 5.5 * dx, 12 + 5.5 * dy);
          d.circle(12 + 8 * dx, 12 + 8 * dy, 2.5);
        }
      case MobileIconSymbol.user:
        d.user();
      case MobileIconSymbol.users:
        d.circle(9, 7, 3.5);
        d.path(
          Path()
            ..moveTo(2, 21)
            ..lineTo(2, 18)
            ..cubicTo(2, 11, 16, 11, 16, 18)
            ..lineTo(16, 21),
        );
        d.path(
          Path()
            ..moveTo(16, 3.5)
            ..cubicTo(21, 3.5, 21, 10.5, 16, 10.5),
        );
        d.path(
          Path()
            ..moveTo(18, 14)
            ..quadraticBezierTo(22, 15, 22, 19)
            ..lineTo(22, 21),
        );
      case MobileIconSymbol.userCircle:
        d.circle(12, 12, 9.5);
        d.circle(12, 9, 3);
        d.path(
          Path()
            ..moveTo(5.5, 19)
            ..cubicTo(5.5, 12.5, 18.5, 12.5, 18.5, 19),
        );
      case MobileIconSymbol.building:
        d.rrect(3, 3, 13, 21, radius: 1);
        d.path(
          Path()
            ..moveTo(13, 8)
            ..lineTo(21, 8)
            ..lineTo(21, 21)
            ..lineTo(13, 21),
        );
        for (final y in [7.0, 11.0, 15.0]) {
          d.line(6, y, 9, y);
        }
        d.line(16, 12, 18, 12);
        d.line(16, 16, 18, 16);
        d.line(7, 18, 7, 21);
      case MobileIconSymbol.globe:
        d.circle(12, 12, 9);
        d.line(3, 12, 21, 12);
        d.path(
          Path()
            ..moveTo(12, 3)
            ..cubicTo(6, 8, 6, 16, 12, 21)
            ..cubicTo(18, 16, 18, 8, 12, 3),
        );
      case MobileIconSymbol.lock:
        d.lock(6, 10, 12, 11);
      case MobileIconSymbol.shield:
      case MobileIconSymbol.shieldCheck:
      case MobileIconSymbol.shieldInfo:
      case MobileIconSymbol.shieldLock:
        d.shield();
        if (symbol == MobileIconSymbol.shieldCheck) {
          d.check(7, 11, 10.5, 14.5, 17, 8);
        }
        if (symbol == MobileIconSymbol.shieldInfo) d.info(12, 7, 15);
        if (symbol == MobileIconSymbol.shieldLock) d.lock(9, 10, 6, 6);
      case MobileIconSymbol.logout:
        d.path(
          Path()
            ..moveTo(10, 3)
            ..lineTo(3, 3)
            ..lineTo(3, 21)
            ..lineTo(10, 21),
        );
        d.line(9, 12, 22, 12);
        d.chevron(17, 7, 22, 12, 17, 17);
      case MobileIconSymbol.eye:
      case MobileIconSymbol.eyeOff:
        d.path(
          Path()
            ..moveTo(2, 12)
            ..cubicTo(7, 3, 17, 3, 22, 12)
            ..cubicTo(17, 21, 7, 21, 2, 12)
            ..close(),
        );
        d.circle(12, 12, 3);
        if (symbol == MobileIconSymbol.eyeOff) d.line(3, 3, 21, 21);
      case MobileIconSymbol.gear:
        d.gear();
      case MobileIconSymbol.sun:
        d.circle(12, 12, 4);
        for (var index = 0; index < 8; index++) {
          final angle = index * math.pi / 4;
          d.line(
            12 + 7 * math.cos(angle),
            12 + 7 * math.sin(angle),
            12 + 10 * math.cos(angle),
            12 + 10 * math.sin(angle),
          );
        }
      case MobileIconSymbol.moon:
        d.path(
          Path()
            ..moveTo(20, 15)
            ..cubicTo(11, 19, 5, 10, 10, 3)
            ..cubicTo(1, 5, 1, 17, 9, 21)
            ..cubicTo(14, 23, 19, 20, 20, 15)
            ..close(),
        );
      case MobileIconSymbol.brush:
        d.path(
          Path()
            ..moveTo(9, 14)
            ..lineTo(17, 3)
            ..quadraticBezierTo(19, 1, 21, 3)
            ..quadraticBezierTo(23, 5, 21, 7)
            ..lineTo(12, 16)
            ..close(),
        );
        d.path(
          Path()
            ..moveTo(9, 14)
            ..cubicTo(4, 13, 7, 21, 2, 21)
            ..cubicTo(9, 24, 14, 20, 12, 16),
        );
      case MobileIconSymbol.book:
        d.path(
          Path()
            ..moveTo(12, 5)
            ..quadraticBezierTo(7, 2, 2, 4)
            ..lineTo(2, 20)
            ..quadraticBezierTo(7, 18, 12, 21)
            ..quadraticBezierTo(17, 18, 22, 20)
            ..lineTo(22, 4)
            ..quadraticBezierTo(17, 2, 12, 5)
            ..lineTo(12, 21),
        );
      case MobileIconSymbol.bulb:
        d.path(
          Path()
            ..moveTo(8, 17)
            ..lineTo(8, 15)
            ..cubicTo(0, 8, 6, 2, 12, 2)
            ..cubicTo(18, 2, 24, 8, 16, 15)
            ..lineTo(16, 17)
            ..close(),
        );
        d.line(9, 20, 15, 20);
        d.line(10, 22, 14, 22);
      case MobileIconSymbol.gauge:
        d.arc(12, 13, 9, math.pi * .85, math.pi * 1.3);
        d.line(12, 13, 17, 7);
        d.circle(12, 13, 1.7);
        d.line(5, 12, 6.5, 12);
        d.line(8, 6, 9, 7.5);
        d.line(19, 12, 17.5, 12);
      case MobileIconSymbol.star:
        d.star(12, 12, 10, 4.5, 5);
      case MobileIconSymbol.flag:
        d.line(4, 2, 4, 22);
        d.path(
          Path()
            ..moveTo(4, 3)
            ..quadraticBezierTo(8, 1, 12, 4)
            ..quadraticBezierTo(16, 7, 21, 3)
            ..lineTo(21, 14)
            ..quadraticBezierTo(16, 18, 12, 15)
            ..quadraticBezierTo(8, 12, 4, 14),
        );
      case MobileIconSymbol.tag:
        d.path(
          Path()
            ..moveTo(3, 3)
            ..lineTo(13, 3)
            ..lineTo(22, 12)
            ..lineTo(12, 22)
            ..lineTo(3, 13)
            ..close(),
        );
        d.circle(8, 8, 1.5);
      case MobileIconSymbol.code:
        d.chevron(8, 6, 2, 12, 8, 18);
        d.chevron(16, 6, 22, 12, 16, 18);
        d.line(14, 3, 10, 21);
      case MobileIconSymbol.braces:
        d.path(
          Path()
            ..moveTo(8, 3)
            ..lineTo(6, 3)
            ..quadraticBezierTo(4, 3, 4, 6)
            ..lineTo(4, 9)
            ..quadraticBezierTo(4, 12, 2, 12)
            ..quadraticBezierTo(4, 12, 4, 15)
            ..lineTo(4, 18)
            ..quadraticBezierTo(4, 21, 6, 21)
            ..lineTo(8, 21),
        );
        d.path(
          Path()
            ..moveTo(16, 3)
            ..lineTo(18, 3)
            ..quadraticBezierTo(20, 3, 20, 6)
            ..lineTo(20, 9)
            ..quadraticBezierTo(20, 12, 22, 12)
            ..quadraticBezierTo(20, 12, 20, 15)
            ..lineTo(20, 18)
            ..quadraticBezierTo(20, 21, 18, 21)
            ..lineTo(16, 21),
        );
      case MobileIconSymbol.terminal:
        d.rrect(2, 4, 22, 20);
        d.chevron(6, 8, 10, 12, 6, 16);
        d.line(13, 16, 18, 16);
      case MobileIconSymbol.branch:
        d.circle(6, 4, 2);
        d.circle(6, 20, 2);
        d.circle(19, 5, 2);
        d.line(6, 6, 6, 18);
        d.path(
          Path()
            ..moveTo(6, 15)
            ..cubicTo(6, 10, 19, 15, 19, 7),
        );
      case MobileIconSymbol.route:
        d.circle(5, 4, 2);
        d.circle(19, 20, 2);
        d.path(
          Path()
            ..moveTo(5, 6)
            ..lineTo(5, 8)
            ..cubicTo(5, 15, 20, 5, 20, 12)
            ..cubicTo(20, 19, 4, 9, 4, 16)
            ..quadraticBezierTo(4, 20, 9, 20)
            ..lineTo(17, 20),
        );
      case MobileIconSymbol.activity:
        d.rrect(2, 4, 22, 20);
        d.path(
          Path()
            ..moveTo(3, 13)
            ..lineTo(7, 13)
            ..lineTo(10, 8)
            ..lineTo(14, 17)
            ..lineTo(17, 11)
            ..lineTo(19, 13)
            ..lineTo(21, 13),
        );
      case MobileIconSymbol.flask:
        d.line(8, 2, 16, 2);
        d.path(
          Path()
            ..moveTo(9, 2)
            ..lineTo(9, 9)
            ..lineTo(3, 19)
            ..quadraticBezierTo(2, 21, 5, 21)
            ..lineTo(19, 21)
            ..quadraticBezierTo(22, 21, 21, 19)
            ..lineTo(15, 9)
            ..lineTo(15, 2),
        );
        d.line(6.5, 14, 17.5, 14);
        d.circle(10, 17.5, 1);
      case MobileIconSymbol.brain:
        d.brain();
      case MobileIconSymbol.wifi:
      case MobileIconSymbol.wifiOff:
      case MobileIconSymbol.wifiWarning:
        d.wifi(shortRight: symbol == MobileIconSymbol.wifiWarning);
        if (symbol == MobileIconSymbol.wifiOff) d.line(3, 3, 21, 21);
        if (symbol == MobileIconSymbol.wifiWarning) d.exclamation(20, 11, 20);
      case MobileIconSymbol.chart:
        d.rrect(3, 12, 7, 21, radius: .8);
        d.rrect(10, 3, 14, 21, radius: .8);
        d.rrect(17, 8, 21, 21, radius: .8);
      case MobileIconSymbol.workspaces:
        d.circle(12, 6, 4);
        d.circle(6, 18, 4);
        d.circle(18, 18, 4);
      case MobileIconSymbol.email:
        d.rrect(2, 4, 22, 20);
        d.chevron(3, 6, 12, 13, 21, 6);
      case MobileIconSymbol.seal:
        d.star(12, 12, 10, 8, 12);
        d.check(7, 12, 10.5, 15.5, 17, 9);
      case MobileIconSymbol.robot:
        d.rrect(4, 7, 20, 21, radius: 3);
        d.line(12, 5, 12, 7);
        d.circle(12, 3.5, 1.5);
        d.line(1.5, 12, 1.5, 16);
        d.line(22.5, 12, 22.5, 16);
        d.circle(8, 12, 1);
        d.circle(16, 12, 1);
        d.line(9, 17, 15, 17);
    }
  }

  @override
  bool shouldRepaint(MobileIconPainter oldDelegate) =>
      symbol != oldDelegate.symbol ||
      color != oldDelegate.color ||
      mirror != oldDelegate.mirror;
}

/// Drawing primitives use a 24-unit canvas; no glyph or SVG parsing is involved.
class _Outline {
  _Outline(this.canvas, this.stroke);

  final Canvas canvas;
  final Paint stroke;

  void path(Path path) => canvas.drawPath(path, stroke);
  void line(double x1, double y1, double x2, double y2) =>
      canvas.drawLine(Offset(x1, y1), Offset(x2, y2), stroke);
  void circle(double x, double y, double radius) =>
      canvas.drawCircle(Offset(x, y), radius, stroke);
  void dot(double x, double y, {double radius = 1.2}) =>
      canvas.drawCircle(Offset(x, y), radius, Paint()..color = stroke.color);
  void rrect(
    double left,
    double top,
    double right,
    double bottom, {
    double radius = 2,
  }) => canvas.drawRRect(
    RRect.fromRectAndRadius(
      Rect.fromLTRB(left, top, right, bottom),
      Radius.circular(radius),
    ),
    stroke,
  );
  void arc(double x, double y, double radius, double start, double sweep) =>
      canvas.drawArc(
        Rect.fromCircle(center: Offset(x, y), radius: radius),
        start,
        sweep,
        false,
        stroke,
      );
  void chevron(
    double x1,
    double y1,
    double x2,
    double y2,
    double x3,
    double y3,
  ) => path(
    Path()
      ..moveTo(x1, y1)
      ..lineTo(x2, y2)
      ..lineTo(x3, y3),
  );
  void arrowArc(double radius, double start, double sweep) {
    arc(12, 12, radius, start, sweep);
    final end = start + sweep;
    final tip = Offset(
      12 + radius * math.cos(end),
      12 + radius * math.sin(end),
    );
    final tangent = Offset(-math.sin(end), math.cos(end)) * sweep.sign;
    final normal = Offset(-tangent.dy, tangent.dx);
    final left = tip - tangent * 3 + normal * 2.8;
    final right = tip - tangent * 3 - normal * 2.8;
    chevron(left.dx, left.dy, tip.dx, tip.dy, right.dx, right.dy);
  }

  void check(
    double x1,
    double y1,
    double x2,
    double y2,
    double x3,
    double y3,
  ) => chevron(x1, y1, x2, y2, x3, y3);
  void cross(double left, double top, double right, double bottom) {
    line(left, top, right, bottom);
    line(left, bottom, right, top);
  }

  void exclamation(double x, double top, double bottom) {
    line(x, top, x, bottom - 4);
    dot(x, bottom, radius: .85);
  }

  void info(double x, double top, double bottom) {
    dot(x, top, radius: .85);
    line(x, top + 4, x, bottom);
    line(x - 1.5, top + 4, x, top + 4);
    line(x - 1.5, bottom, x + 1.5, bottom);
  }

  void cloud() => path(
    Path()
      ..moveTo(6.5, 19)
      ..cubicTo(3.6, 19, 2, 17.2, 2, 14.9)
      ..cubicTo(2, 12.9, 3.2, 11.2, 5.2, 10.7)
      ..cubicTo(5.4, 7, 8.1, 4.8, 11.4, 4.8)
      ..cubicTo(14.5, 4.8, 16.8, 6.6, 17.5, 9.4)
      ..cubicTo(20.1, 9.5, 22, 11.5, 22, 14.1)
      ..cubicTo(22, 16.9, 20.2, 19, 17.6, 19)
      ..close(),
  );
  void chat() => path(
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
      ..close(),
  );
  void folder() => path(
    Path()
      ..moveTo(2.5, 6)
      ..lineTo(8.5, 6)
      ..lineTo(10.5, 8)
      ..lineTo(21.5, 8)
      ..lineTo(21.5, 20)
      ..lineTo(2.5, 20)
      ..close(),
  );
  void file({bool openCorner = false}) {
    final outline = Path()
      ..moveTo(10, 22)
      ..lineTo(4, 22)
      ..lineTo(4, 2)
      ..lineTo(14, 2)
      ..lineTo(20, 8)
      ..lineTo(20, openCorner ? 10 : 22);
    if (!openCorner) outline.close();
    path(outline);
    chevron(14, 2, 14, 8, 20, 8);
  }

  void clipboard() {
    path(
      Path()
        ..moveTo(8, 4)
        ..lineTo(4, 4)
        ..lineTo(4, 22)
        ..lineTo(20, 22)
        ..lineTo(20, 4)
        ..lineTo(16, 4),
    );
    rrect(8, 2, 16, 6, radius: 1);
  }

  void shield() => path(
    Path()
      ..moveTo(12, 2)
      ..quadraticBezierTo(8, 5, 3, 5)
      ..lineTo(4, 12)
      ..quadraticBezierTo(5, 19, 12, 22)
      ..quadraticBezierTo(19, 19, 20, 12)
      ..lineTo(21, 5)
      ..quadraticBezierTo(16, 5, 12, 2)
      ..close(),
  );
  void lock(double left, double top, double width, double height) {
    rrect(left, top, left + width, top + height, radius: 1.4);
    path(
      Path()
        ..moveTo(left + width * .2, top)
        ..lineTo(left + width * .2, top - height * .3)
        ..cubicTo(
          left + width * .2,
          top - height * .8,
          left + width * .8,
          top - height * .8,
          left + width * .8,
          top - height * .3,
        )
        ..lineTo(left + width * .8, top),
    );
    line(
      left + width / 2,
      top + height * .35,
      left + width / 2,
      top + height * .6,
    );
  }

  void user() {
    circle(12, 7, 4);
    path(
      Path()
        ..moveTo(4, 21)
        ..lineTo(4, 19)
        ..cubicTo(4, 11, 20, 11, 20, 19)
        ..lineTo(20, 21),
    );
  }

  void sparkle(double x, double y, double radius) => path(
    Path()
      ..moveTo(x, y - radius)
      ..quadraticBezierTo(x + radius * .2, y - radius * .2, x + radius, y)
      ..quadraticBezierTo(x + radius * .2, y + radius * .2, x, y + radius)
      ..quadraticBezierTo(x - radius * .2, y + radius * .2, x - radius, y)
      ..quadraticBezierTo(x - radius * .2, y - radius * .2, x, y - radius)
      ..close(),
  );
  void star(double x, double y, double outer, double inner, int tips) {
    final outline = Path();
    for (var index = 0; index < tips * 2; index++) {
      final angle = -math.pi / 2 + index * math.pi / tips;
      final radius = index.isEven ? outer : inner;
      final dx = x + math.cos(angle) * radius,
          dy = y + math.sin(angle) * radius;
      if (index == 0) {
        outline.moveTo(dx, dy);
      } else {
        outline.lineTo(dx, dy);
      }
    }
    path(outline..close());
  }

  void gear() {
    final outline = Path();
    // Eight shallow teeth retain an open, round inner gear at small sizes.
    for (var index = 0; index < 32; index++) {
      final angle = -math.pi / 2 + index * math.pi / 16;
      final radius = index % 4 == 0 || index % 4 == 3 ? 10.0 : 8.0;
      final x = 12 + radius * math.cos(angle),
          y = 12 + radius * math.sin(angle);
      if (index == 0) {
        outline.moveTo(x, y);
      } else {
        outline.lineTo(x, y);
      }
    }
    path(outline..close());
    circle(12, 12, 3.3);
  }

  void brain() {
    path(
      Path()
        ..moveTo(12, 5)
        ..cubicTo(9, 0, 4, 3, 5, 7)
        ..cubicTo(1, 7, 1, 12, 4, 14)
        ..cubicTo(1, 18, 5, 22, 8, 20)
        ..cubicTo(10, 23, 12, 21, 12, 18)
        ..lineTo(12, 5)
        ..cubicTo(15, 0, 20, 3, 19, 7)
        ..cubicTo(23, 7, 23, 12, 20, 14)
        ..cubicTo(23, 18, 19, 22, 16, 20)
        ..cubicTo(14, 23, 12, 21, 12, 18),
    );
    path(
      Path()
        ..moveTo(5, 7)
        ..quadraticBezierTo(8, 7, 8, 10)
        ..moveTo(4, 14)
        ..quadraticBezierTo(7, 13, 8, 16)
        ..moveTo(19, 7)
        ..quadraticBezierTo(16, 7, 16, 10)
        ..moveTo(20, 14)
        ..quadraticBezierTo(17, 13, 16, 16),
    );
  }

  void wifi({bool shortRight = false}) {
    path(
      Path()
        ..moveTo(2, 7)
        ..quadraticBezierTo(12, -1, 22, 7),
    );
    path(
      Path()
        ..moveTo(5, 11)
        ..quadraticBezierTo(12, 5, shortRight ? 17 : 19, shortRight ? 9.5 : 11),
    );
    path(
      Path()
        ..moveTo(8, 15)
        ..quadraticBezierTo(12, 11.5, 16, 15),
    );
    dot(12, 19, radius: 1.1);
  }
}
