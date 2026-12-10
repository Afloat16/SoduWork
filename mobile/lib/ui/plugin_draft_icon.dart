import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:image_picker/image_picker.dart';

import '../core/soduwork_api.dart';

const _prefix = 'data:image/png;base64,';
const _limit = 96 * 1024;

Uint8List? pluginDraftIconBytes(String value) {
  if (!value.startsWith(_prefix) ||
      value.length > _prefix.length + _limit * 4 ~/ 3) {
    return null;
  }
  try {
    return base64Decode(value.substring(_prefix.length));
  } on FormatException {
    return null;
  }
}

/// Uses the same transparent, square PNG canvas as the desktop plugin maker.
Future<String> preparePluginDraftIcon(XFile file) =>
    _squarePng(file, portrait: false);

/// Center-crop account pictures to the desktop profile editor's 256 px square.
Future<String> prepareAccountPortrait(XFile file) =>
    _squarePng(file, portrait: true);

Future<String> _squarePng(XFile file, {required bool portrait}) async {
  final edge = portrait ? 256 : 128;
  if (await file.length() > (portrait ? 5 : 2) * 1024 * 1024) {
    throw ApiFailure(portrait ? '头像不能超过 5 MB。' : '图片不能超过 2 MB。');
  }
  final bytes = await file.readAsBytes();
  final png =
      bytes.length >= 8 &&
      bytes[0] == 137 &&
      bytes[1] == 80 &&
      bytes[2] == 78 &&
      bytes[3] == 71;
  final jpg =
      bytes.length >= 3 &&
      bytes[0] == 255 &&
      bytes[1] == 216 &&
      bytes[2] == 255;
  final webp =
      bytes.length >= 12 &&
      ascii.decode(bytes.sublist(0, 4), allowInvalid: true) == 'RIFF' &&
      ascii.decode(bytes.sublist(8, 12), allowInvalid: true) == 'WEBP';
  if (!png && !jpg && !webp) throw const ApiFailure('请选择 PNG、JPG 或 WebP 图片。');
  final buffer = await ui.ImmutableBuffer.fromUint8List(bytes);
  ui.ImageDescriptor? descriptor;
  ui.Codec? codec;
  ui.Image? frame;
  ui.Picture? picture;
  ui.Image? icon;
  try {
    descriptor = await ui.ImageDescriptor.encoded(buffer);
    final width = descriptor.width, height = descriptor.height;
    if (width < 1 || height < 1 || width * height > 16 * 1024 * 1024) {
      throw const ApiFailure('图片尺寸过大，请选择较小的图片。');
    }
    final scale = portrait
        ? math.min(1.0, edge / math.min(width, height))
        : edge / math.max(width, height);
    final w = math.max(1, (width * scale).round()),
        h = math.max(1, (height * scale).round());
    codec = await descriptor.instantiateCodec(targetWidth: w, targetHeight: h);
    frame = (await codec.getNextFrame()).image;
    final recorder = ui.PictureRecorder();
    final canvas = ui.Canvas(recorder);
    final side = math.min(frame.width, frame.height).toDouble();
    canvas.drawImageRect(
      frame,
      portrait
          ? ui.Rect.fromLTWH(
              (frame.width - side) / 2,
              (frame.height - side) / 2,
              side,
              side,
            )
          : ui.Rect.fromLTWH(
              0,
              0,
              frame.width.toDouble(),
              frame.height.toDouble(),
            ),
      portrait
          ? ui.Rect.fromLTWH(0, 0, edge.toDouble(), edge.toDouble())
          : ui.Rect.fromLTWH(
              (128 - w) / 2,
              (128 - h) / 2,
              w.toDouble(),
              h.toDouble(),
            ),
      ui.Paint()..filterQuality = ui.FilterQuality.high,
    );
    picture = recorder.endRecording();
    icon = await picture.toImage(edge, edge);
    final output = await icon.toByteData(format: ui.ImageByteFormat.png);
    if (output == null || output.lengthInBytes > (portrait ? 500000 : _limit)) {
      throw ApiFailure(portrait ? '头像无法读取，请更换图片。' : '图片未能转换为插件图标，请更换图片。');
    }
    return _prefix +
        base64Encode(
          output.buffer.asUint8List(output.offsetInBytes, output.lengthInBytes),
        );
  } finally {
    icon?.dispose();
    picture?.dispose();
    frame?.dispose();
    codec?.dispose();
    descriptor?.dispose();
    buffer.dispose();
  }
}
