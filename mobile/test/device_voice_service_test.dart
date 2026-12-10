import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/core/voice_input_controller.dart';
import 'package:soduwork_mobile/core/voice_input_device.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const availability = MethodChannel('soduwork/speech-services');
  const recognizer = MethodChannel('plugin.csdcorp.com/speech_to_text');
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;

  testWidgets(
    'Android probes and selects the available recognizer on every hold',
    (tester) async {
      for (final type in ['unavailable', 'on-device', 'system']) {
        final calls = <MethodCall>[];
        final probes = <String>[];
        messenger.setMockMethodCallHandler(availability, (call) async {
          probes.add(call.method);
          return type;
        });
        messenger.setMockMethodCallHandler(recognizer, (call) async {
          calls.add(call);
          return switch (call.method) {
            'initialize' || 'listen' => true,
            _ => null,
          };
        });
        final controller = VoiceInputController(
          engine: DeviceSpeechInput(android: true),
          onTranscript: (_) => fail('No audio provided by this fixture'),
        );
        try {
          controller.start(localeId: 'en-US');
          await tester.pump();
          expect(probes, ['recognizerType']);
          if (type == 'unavailable') {
            expect(controller.failure?.code, 'no-service');
            expect(
              calls.where(
                (call) =>
                    call.method == 'initialize' || call.method == 'listen',
              ),
              isEmpty,
            );
          } else {
            final listen = calls.singleWhere((call) => call.method == 'listen');
            expect(listen.arguments['onDevice'], type == 'on-device');
            expect(listen.arguments['localeId'], 'en-US');
          }
        } finally {
          controller.dispose();
          await tester.pump();
          messenger.setMockMethodCallHandler(availability, null);
          messenger.setMockMethodCallHandler(recognizer, null);
        }
      }
    },
  );
}
