import 'package:flutter/material.dart';

import '../core/held_voice_message.dart';
import '../core/voice_input.dart';
import '../core/voice_input_controller.dart';
import 'conversation_composer_controller.dart';
import 'conversation_composer_icon.dart';
import 'mobile_display_preferences.dart';

/// Keeps the text editor mounted while the user holds the microphone.
/// Recognition may finish before the finger lifts; only a release can send.
class ConversationVoiceInput extends StatefulWidget {
  const ConversationVoiceInput({
    super.key,
    required this.controller,
    required this.enabled,
    required this.editor,
    this.engine,
  });

  final ConversationComposerController controller;
  final bool enabled;
  final Widget editor;
  final VoiceInputEngine? engine;

  @override
  State<ConversationVoiceInput> createState() => _ConversationVoiceInputState();
}

class _ConversationVoiceInputState extends State<ConversationVoiceInput>
    with WidgetsBindingObserver {
  late final _voice = VoiceInputController(
    engine: widget.engine,
    onTranscript: _result,
    onEmpty: () {
      setState(_reset);
      widget.controller.reportError(
        _english ? 'No speech detected. Try again.' : '没有识别到语音，请重试。',
      );
    },
    onInterrupted: () => setState(_reset),
  )..addListener(_changed);
  bool _voiceMode = false;
  HeldVoiceMessage? _session;
  bool get _holding => _session?.holding == true;
  bool get _cancelOnRelease => _session?.cancelOnRelease == true;
  bool get _english =>
      MobileDisplayScope.maybeOf(context)?.language == MobileLanguage.english;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  void _changed() {
    if (!mounted) return;
    if (_voice.status == VoiceInputStatus.failed) {
      _reset();
      if (_voice.failure?.useKeyboard == true) _voiceMode = false;
      widget.controller.reportError(mobileText(context, _voice.message));
    }
    setState(() {});
  }

  void _reset() {
    _session = null;
  }

  void _cancel() {
    _reset();
    _voice.cancel();
  }

  @override
  void didUpdateWidget(ConversationVoiceInput oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (_session != null &&
        (!widget.enabled ||
            !widget.controller.isCurrent(_session!.generation) ||
            widget.controller != oldWidget.controller)) {
      _cancel();
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed || _session == null) return;
    final starting = _voice.status == VoiceInputStatus.starting;
    _cancel();
    if (starting && state == AppLifecycleState.inactive) _retryAfterSetup();
  }

  void _retryAfterSetup() => widget.controller.reportError(
    _english
        ? 'When the microphone is ready, hold again to speak.'
        : '麦克风就绪后，请重新按住说话。',
  );

  void _start(LongPressStartDetails event) {
    if (!widget.enabled ||
        _session != null ||
        widget.controller.editor.text.isNotEmpty) {
      return;
    }
    widget.controller.focus.unfocus();
    _session = HeldVoiceMessage(
      generation: widget.controller.generation,
      originY: event.globalPosition.dy,
    );
    _voice.start(localeId: _english ? 'en-US' : 'zh-CN');
  }

  void _result(String text) {
    final ready = _session?.recognize(text);
    if (ready != null) _finish(ready);
  }

  void _finish(String text) {
    final generation = _session?.generation;
    setState(_reset);
    final controller = widget.controller;
    if (text.isEmpty ||
        generation == null ||
        !controller.isCurrent(generation) ||
        !widget.enabled ||
        controller.editor.text.isNotEmpty) {
      return;
    }
    controller.editor.value = TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(offset: text.length),
    );
    controller.act('send-voice', value: text, dismissEditor: true);
  }

  void _release(LongPressEndDetails event) {
    final session = _session;
    if (session == null || !session.holding) return;
    final y = event.globalPosition.dy;
    final ready = session.release(y);
    if (session.isCancelPosition(y)) {
      _cancel();
    } else if (_voice.status == VoiceInputStatus.starting) {
      _cancel();
      _retryAfterSetup();
    } else if (ready != null) {
      _finish(ready);
    } else if (_voice.isActive) {
      setState(() {});
      _voice.stop();
    } else {
      setState(_reset);
    }
  }

  Widget _gesture(Widget child, {VoidCallback? tap}) => GestureDetector(
    behavior: HitTestBehavior.opaque,
    onTap: tap,
    onLongPressStart: _start,
    onLongPressMoveUpdate: (move) {
      final session = _session;
      if (session == null || !session.holding) return;
      final cancel = session.isCancelPosition(move.globalPosition.dy);
      if (cancel != session.cancelOnRelease) {
        setState(() => session.cancelOnRelease = cancel);
      }
    },
    onLongPressEnd: _release,
    onLongPressCancel: () {
      if (_holding) _cancel();
    },
    child: child,
  );

  @override
  Widget build(BuildContext context) =>
      ValueListenableBuilder<TextEditingValue>(
        valueListenable: widget.controller.editor,
        builder: (context, value, _) {
          final available = widget.enabled && value.text.isEmpty;
          final colors = Theme.of(context).colorScheme;
          final pending = _session != null;
          final showHold = available && (_voiceMode || pending);
          final label = _cancelOnRelease
              ? (_english ? 'Release to cancel' : '松开取消')
              : _holding && _voice.status == VoiceInputStatus.starting
              ? (_english ? 'Opening microphone…' : '正在打开麦克风…')
              : _holding
              ? (_english
                    ? 'Release to send · Slide up to cancel'
                    : '松开发送 · 上滑取消')
              : pending
              ? (_english ? 'Transcribing…' : '正在识别…')
              : (_english ? 'Hold to speak' : '按住说话');
          return Row(
            children: [
              Expanded(
                child: Stack(
                  alignment: Alignment.center,
                  children: [
                    Offstage(offstage: showHold, child: widget.editor),
                    if (showHold)
                      _gesture(
                        Container(
                          constraints: const BoxConstraints(minHeight: 44),
                          width: double.infinity,
                          alignment: Alignment.center,
                          decoration: BoxDecoration(
                            borderRadius: BorderRadius.circular(12),
                            color: _holding
                                ? (_cancelOnRelease
                                      ? colors.errorContainer
                                      : colors.primaryContainer)
                                : null,
                          ),
                          child: Text(
                            label,
                            textAlign: TextAlign.center,
                            style: TextStyle(
                              fontWeight: FontWeight.w600,
                              color: _cancelOnRelease
                                  ? colors.onErrorContainer
                                  : colors.onSurface,
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              if (available)
                Semantics(
                  button: true,
                  label: _voiceMode
                      ? (_english ? 'Keyboard' : '切换键盘')
                      : (_english ? 'Voice input' : '语音输入'),
                  child: _gesture(
                    SizedBox.square(
                      dimension: 44,
                      child: Center(
                        child: IconTheme.merge(
                          data: IconThemeData(color: colors.onSurfaceVariant),
                          child: ConversationComposerIcon(
                            node: _voiceMode
                                ? const {'icon': 'keyboard'}
                                : const {'icon': 'voice'},
                            size: 27,
                          ),
                        ),
                      ),
                    ),
                    tap: () {
                      if (pending) return;
                      setState(() => _voiceMode = !_voiceMode);
                      if (_voiceMode) {
                        widget.controller.focus.unfocus();
                      } else {
                        widget.controller.focus.requestFocus();
                      }
                    },
                  ),
                ),
            ],
          );
        },
      );

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _voice.removeListener(_changed);
    _voice.dispose();
    super.dispose();
  }
}
