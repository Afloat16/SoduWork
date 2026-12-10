import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:speech_to_text/speech_to_text.dart';

import 'voice_input.dart';
import 'voice_input_stub.dart' as fallback;

VoiceInputEngine createVoiceInputEngine() =>
    Platform.isIOS || Platform.isAndroid
    ? DeviceSpeechInput(android: Platform.isAndroid)
    : fallback.createVoiceInputEngine();

// The platform recognizer keeps the callbacks from its first initialization.
// Serialize ownership changes so that an old permission dialog or stop cannot
// start or cancel the next conversation's recognizer.
class DeviceSpeechInput implements VoiceInputEngine {
  DeviceSpeechInput({required this.android});
  final bool android;
  static final _speech = SpeechToText();
  static const _services = MethodChannel('soduwork/speech-services');
  static DeviceSpeechInput? _owner;
  static Future<void> _queue = Future.value();
  void Function()? _started, _ended;
  void Function(VoiceInputFailure)? _error;
  int _revision = 0;
  bool _listening = false;

  @override
  VoiceInputAvailability get availability =>
      const VoiceInputAvailability(true, '使用系统语音识别');

  @override
  void start({
    String localeId = 'zh-CN',
    required void Function() onStarted,
    required void Function(String text) onTranscript,
    required void Function(VoiceInputFailure failure) onError,
    required void Function() onEnded,
    required void Function() onInterrupted,
  }) {
    final revision = ++_revision;
    _queue = _queue
        .then((_) async {
          if (revision != _revision) return;
          if (_owner != null) {
            onError(const VoiceInputFailure('busy'));
            return;
          }
          _owner = this;
          _started = onStarted;
          _ended = onEnded;
          _error = onError;
          var onDevice = false;
          if (android) {
            try {
              final type = await _services.invokeMethod<String>(
                'recognizerType',
              );
              if (revision != _revision || _owner != this) return;
              if (type == 'unavailable') {
                _fail('no-service');
                return;
              }
              onDevice = type == 'on-device';
            } on MissingPluginException {
              // An embedded host may register only the speech_to_text plugin.
            }
          }
          if (revision != _revision || _owner != this) return;
          final ready = await _speech.initialize(
            options: [SpeechToText.androidNoBluetooth],
            onStatus: (status) => _owner?._status(status),
            onError: (error) => _owner?._fail(switch (error.errorMsg) {
              'error_permission' || 'error_permission_denied' => 'permission',
              'error_no_match' || 'error_speech_timeout' => 'no-speech',
              'error_audio_error' => 'audio-capture',
              'error_network' || 'error_network_timeout' => 'network',
              'error_language_unavailable' ||
              'error_language_not_supported' => 'language-not-supported',
              'error_busy' || 'error_too_many_requests' => 'busy',
              _ => 'unavailable',
            }),
          );
          if (revision != _revision || _owner != this) return;
          if (!ready) {
            final permitted = await _speech.hasPermission;
            if (revision == _revision && _owner == this) {
              _fail(permitted ? 'unavailable' : 'permission');
            }
            return;
          }
          await _speech.listen(
            listenOptions: SpeechListenOptions(
              localeId: localeId,
              onDevice: onDevice,
              listenMode: ListenMode.dictation,
            ),
            onResult: (result) {
              if (revision == _revision && _owner == this) {
                onTranscript(result.recognizedWords);
              }
            },
          );
        })
        .catchError((Object error) {
          if (revision != _revision) return;
          if (error is PlatformException &&
              error.code == 'recognizerNotAvailable') {
            _fail('no-service');
          } else {
            _fail('start-failed');
          }
        });
  }

  void _status(String status) {
    if (_started == null) return;
    if (status == SpeechToText.listeningStatus) {
      _listening = true;
      _started?.call();
    } else if (status == SpeechToText.doneStatus && _listening) {
      final ended = _ended;
      _clear();
      ended?.call();
    }
  }

  void _clear() {
    _started = _ended = null;
    _error = null;
    _listening = false;
    if (_owner == this) _owner = null;
  }

  void _fail(String code) => _error?.call(VoiceInputFailure(code));

  @override
  void stop() {
    final revision = _revision;
    _queue = _queue
        .then((_) async {
          if (_owner == this && revision == _revision) await _speech.stop();
        })
        .catchError((Object _) {
          if (revision == _revision) _fail('stop-failed');
        });
  }

  @override
  void abort() {
    _revision++;
    if (_owner != this) return;
    _started = _ended = null;
    _error = null;
    _listening = false;
    _queue = _queue
        .then((_) async {
          if (_owner != this) return;
          try {
            await _speech.cancel();
          } finally {
            _clear();
          }
        })
        .catchError((Object _) {});
  }

  @override
  void dispose() => abort();
}
