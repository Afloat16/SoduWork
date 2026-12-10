import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';
import 'package:image_picker/image_picker.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/ui/composer_file_payload.dart';
import 'package:soduwork_mobile/ui/conversation_composer_controller.dart';

class _File extends XFile {
  _File(
    this.size, {
    this.chunks = const [
      [1, 2, 3],
    ],
    this.gate,
  }) : super('fixture');
  final int size;
  final List<List<int>> chunks;
  final Completer<void>? gate;
  int reads = 0;
  @override
  Future<int> length() async => size;
  @override
  Stream<Uint8List> openRead([int? start, int? end]) async* {
    reads++;
    await gate?.future;
    yield* Stream.fromIterable(chunks.map(Uint8List.fromList));
  }
}

void main() {
  test(
    'oversized aggregate rejects before reading even the first file',
    () async {
      final files = [_File(60 * 1024 * 1024), _File(40 * 1024 * 1024)];
      await expectLater(encodeComposerFiles(files), throwsStateError);
      expect(files.every((f) => f.reads == 0), true);
    },
  );
  test(
    'growing and truncated files reject; valid bytes remain exact',
    () async {
      for (final size in [2, 4]) {
        await expectLater(encodeComposerFiles([_File(size)]), throwsStateError);
      }
      expect(
        base64Decode(
          (await encodeComposerFiles([
            _File(
              3,
              chunks: const [
                [1],
                [2, 3],
              ],
            ),
          ])).single['data']!,
        ),
        [1, 2, 3],
      );
    },
  );
  test(
    'repeat attachment gestures cannot start concurrent batch reads',
    () async {
      final sent = <Map<String, dynamic>>[], gate = Completer<void>();
      final controller = ConversationComposerController(
        send: (v) async {
          sent.add(v);
        },
      );
      addTearDown(controller.dispose);
      await controller.receive('composerView', {
        'version': 1,
        'text': '',
        'edit': 0,
      });
      final first = _File(3, gate: gate), second = _File(3);
      final operation = controller.addFiles([first]);
      await Future<void>.delayed(Duration.zero);
      await controller.addFiles([second]);
      expect(second.reads, 0);
      gate.complete();
      await operation;
      expect(sent.where((v) => v['action'] == 'files').length, 1);
    },
  );
  test(
    'navigation during read cannot attach old bytes to a new conversation',
    () async {
      final sent = <Map<String, dynamic>>[], gate = Completer<void>();
      final controller = ConversationComposerController(
        send: (v) async {
          sent.add(v);
        },
      );
      addTearDown(controller.dispose);
      await controller.receive('composerView', {
        'version': 1,
        'text': '',
        'edit': 0,
      });
      final operation = controller.addFiles([_File(3, gate: gate)]);
      await Future<void>.delayed(Duration.zero);
      controller.reset();
      await controller.receive('composerView', {
        'version': 1,
        'text': 'new',
        'edit': 0,
      });
      gate.complete();
      await operation;
      expect(sent, isEmpty);
      expect(controller.error, isEmpty);
    },
  );
}
