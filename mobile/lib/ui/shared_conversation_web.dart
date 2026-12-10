import 'dart:async';
import 'dart:convert';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'package:flutter/widgets.dart';
import 'conversation_refresh_controller.dart';
import 'mobile_layer_surface.dart';
import 'mobile_display_preferences.dart';
import 'mobile_sidebar_surface.dart';
import '../core/cloud_conversation_request.dart';
import '../core/soduwork_api.dart';
import 'native_conversation_composer.dart';
import 'conversation_composer_controller.dart';
import 'composer_command_transport.dart';
import 'composer_web_files.dart';

const sharedConversationAvailable = bool.fromEnvironment(
  'SODUWORK_SHARED_CONVERSATION',
  defaultValue: false,
);

@JS('window')
external _Window get _window;
@JS('JSON.stringify')
external String _stringify(JSAny? value);
@JS('JSON.parse')
external JSAny _parse(String value);

extension type _Window(JSObject _) implements JSObject {
  external void addEventListener(String type, JSFunction listener);
  external void removeEventListener(String type, JSFunction listener);
  external void postMessage(JSAny value, String targetOrigin);
  external bool soduWorkPickComposerAttachment(
    String id,
    double left,
    double top,
    double width,
    double height,
  );
}

extension type _Frame(JSObject _) implements JSObject {
  external set src(String value);
  external void setAttribute(String name, String value);
  external void removeAttribute(String name);
  external _Window? get contentWindow;
}

extension type _Message(JSObject _) implements JSObject {
  external String get origin;
  external JSObject? get source;
  external JSAny? get data;
}

/// The host owns authentication. Only narrow operation results cross the frame
/// boundary; device credentials, account passwords and model keys never do.
class SharedConversationView extends StatefulWidget {
  final Future<Object?> Function(String, Map<String, dynamic>) onRequest;
  final Stream<void>? refreshEvents;
  final bool dark;
  final bool showBrandMark;
  final String accent;
  final String locale;
  const SharedConversationView({
    super.key,
    required this.onRequest,
    this.refreshEvents,
    this.dark = false,
    this.showBrandMark = true,
    this.accent = MobileDisplayPreferences.defaultAccent,
    this.locale = 'zh-CN',
  });

  @override
  State<SharedConversationView> createState() => _SharedConversationViewState();
}

class _SharedConversationViewState extends State<SharedConversationView> {
  final _channel = mobileRequestId();
  final _pending = <String>{};
  late final ConversationComposerController _composer;
  late final ComposerCommandTransport _composerTransport;
  late final ComposerWebFiles _composerFiles;
  int _epoch = 0;
  late final JSFunction _listener;
  late final ConversationRefreshController _refreshController;
  _Frame? _frame;
  MobileLayerCoordinator? _layers;
  bool _covered = false;
  bool? _interactionBlocked;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final layers = MobileLayerScope.maybeOf(context);
    if (_layers != layers) {
      _layers?.removeListener(_updateInteraction);
      _layers = layers;
      _layers?.addListener(_updateInteraction);
    }
    _covered =
        MobileSidebarInteraction.blockedOf(context) ||
        ModalRoute.isCurrentOf(context) == false;
    _updateInteraction();
  }

  void _updateInteraction() {
    // HtmlElementView receives browser input above the Flutter canvas. Native
    // composer menus must block that iframe just like other Flutter sheets.
    final blocked =
        _covered ||
        (_layers?.depthAbove(null) ?? 0) > 0 ||
        ConversationComposerController.rows(
          _composer.view?['panels'],
        ).isNotEmpty;
    if (_frame == null || _interactionBlocked == blocked) return;
    _interactionBlocked = blocked;
    _frame?.setAttribute(
      'style',
      'width:100%;height:100%;border:0;display:block;pointer-events:${blocked ? "none" : "auto"}',
    );
    if (blocked) {
      _frame?.setAttribute('inert', '');
      _frame?.setAttribute('aria-hidden', 'true');
      _post({'event': 'suspend-input'});
    } else {
      _frame?.removeAttribute('inert');
      _frame?.removeAttribute('aria-hidden');
    }
  }

  @override
  void initState() {
    super.initState();
    _composerTransport = ComposerCommandTransport((message) async {
      if (!mounted || _frame == null) throw StateError('对话页面尚未就绪');
      _post(message);
    });
    _composer = ConversationComposerController(send: _composerTransport.send);
    _composer.openWebAttachment = (id, rect) {
      final frame = _frame?.contentWindow;
      if (frame == null ||
          _interactionBlocked == true ||
          !mounted ||
          !frame.hasProperty('soduWorkPickComposerAttachment'.toJS).toDart) {
        return false;
      }
      return frame.soduWorkPickComposerAttachment(
        id,
        rect.left,
        rect.top,
        rect.width,
        rect.height,
      );
    };
    _composer.addListener(_updateInteraction);
    _composerFiles = ComposerWebFiles(_composer);
    _listener = ((_Message event) => unawaited(_receive(event))).toJS;
    _window.addEventListener('message', _listener);
    _refreshController = ConversationRefreshController(
      onVisibility: (visible) =>
          _post({'event': 'visibility', 'visible': visible}),
      onRefresh: () async {
        if (mounted) _post({'event': 'refresh-history'});
      },
      refreshEvents: widget.refreshEvents,
    );
  }

  void _post(Map<String, dynamic> value) {
    _frame?.contentWindow?.postMessage(
      _parse(
        jsonEncode({
          'channel': _channel,
          'type': 'soduwork-conversation-host',
          ...value,
        }),
      ),
      Uri.base.origin,
    );
  }

  Future<void> _receive(_Message event) async {
    if (!mounted ||
        _frame == null ||
        event.origin != Uri.base.origin ||
        event.source != _frame?.contentWindow) {
      return;
    }
    Map<String, dynamic> message;
    try {
      final decoded = jsonDecode(_stringify(event.data));
      if (decoded is! Map<String, dynamic>) return;
      message = decoded;
    } catch (_) {
      return;
    }
    if (message['channel'] != _channel ||
        message['type'] != 'soduwork-conversation' ||
        message['id'] is! String ||
        message['method'] is! String ||
        message['args'] is! Map<String, dynamic>) {
      return;
    }
    final id = message['id'] as String;
    if (message['method'] == 'ready') {
      _epoch++;
      _composer.reset();
      _composerTransport.reset();
      _pending.clear();
      if (!_refreshController.visible) {
        _post({'event': 'visibility', 'visible': false});
      }
    }
    final epoch = _epoch;
    if (id.length > 20 || _pending.length >= 24 || !_pending.add(id)) return;
    try {
      final method = message['method'] as String;
      final args = message['args'] as Map<String, dynamic>;
      if (method == 'composerAck') {
        _post({'id': id, 'result': _composerTransport.acknowledge(args)});
        return;
      }
      final result =
          await (const {
                'composerView',
                'composerFocus',
                'composerFiles',
              }.contains(method)
              ? _composer.receive(method, args)
              : widget.onRequest(method, args));
      if (mounted && epoch == _epoch) {
        _post({
          'id': id,
          'result': message['method'] == 'ready' && result is Map
              ? {
                  ...result,
                  'dark': widget.dark,
                  'accent': widget.accent,
                  'showBrandMark': widget.showBrandMark,
                  'locale': widget.locale,
                  'nativeComposer': true,
                }
              : result,
        });
      }
    } catch (error) {
      if (mounted && epoch == _epoch) {
        _post({
          'id': id,
          'error': error.toString(),
          'status': error is ApiFailure ? error.status : 0,
        });
      }
    } finally {
      if (epoch == _epoch) _pending.remove(id);
    }
  }

  @override
  void didUpdateWidget(SharedConversationView oldWidget) {
    super.didUpdateWidget(oldWidget);
    _refreshController.updateStream(widget.refreshEvents);
    if (widget.dark != oldWidget.dark ||
        widget.accent != oldWidget.accent ||
        widget.showBrandMark != oldWidget.showBrandMark ||
        widget.locale != oldWidget.locale) {
      _post({
        'event': 'appearance',
        'showBrandMark': widget.showBrandMark,
        'dark': widget.dark,
        'accent': widget.accent,
        'locale': widget.locale,
      });
    }
  }

  @override
  void dispose() {
    _composerFiles.dispose();
    _composerTransport.reset();
    _composer.removeListener(_updateInteraction);
    _composer.dispose();
    _refreshController.dispose();
    _layers?.removeListener(_updateInteraction);
    _window.removeEventListener('message', _listener);
    _frame?.src = 'about:blank';
    _pending.clear();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ConversationComposerLayout(
    controller: _composer,
    onRetry: _loadConversation,
    child: HtmlElementView.fromTagName(
      tagName: 'iframe',
      onElementCreated: (element) {
        final frame = _Frame(element as JSObject);
        _frame = frame;
        _interactionBlocked = null;
        frame.setAttribute('title', 'SoduWork 对话');
        frame.setAttribute(
          'style',
          'width:100%;height:100%;border:0;display:block',
        );
        // The bundled conversation UI handles governed forms with preventDefault.
        // Chromium needs allow-forms before it dispatches their submit events.
        frame.setAttribute(
          'sandbox',
          'allow-scripts allow-same-origin allow-forms',
        );
        frame.setAttribute('allow', 'clipboard-write');
        _updateInteraction();
        _loadConversation();
      },
    ),
  );

  void _loadConversation() {
    _frame?.src = Uri.base
        .resolve('shared-conversation/index.html')
        .replace(query: 'instance=$_channel', fragment: 'channel=$_channel')
        .toString();
  }
}
