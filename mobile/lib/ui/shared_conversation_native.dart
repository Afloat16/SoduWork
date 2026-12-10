import 'dart:async';
import 'dart:convert';
import 'dart:io' show Platform;

import 'package:flutter/material.dart';
import 'package:webview_flutter/webview_flutter.dart';

import 'package:webview_flutter_android/webview_flutter_android.dart';
import '../core/work_file_picker_native.dart';
import '../core/soduwork_api.dart';
import '../core/cloud_conversation_request.dart';
import 'conversation_refresh_controller.dart';
import 'native_conversation_policy.dart';
import 'native_conversation_composer.dart';
import 'conversation_composer_controller.dart';
import 'composer_command_transport.dart';
import 'mobile_display_preferences.dart';

final sharedConversationAvailable = usePackagedConversation(Platform.operatingSystem);

/// iOS and Android host the same packaged conversation bundle. Authentication,
/// Hub requests, and task capabilities remain owned by Flutter; the WebView
/// only renders the existing conversation UI and forwards narrow bridge calls.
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
  late final WebViewController _controller;
  late final ConversationComposerController _composer;
  late final ComposerCommandTransport _composerTransport;
  late final ConversationRefreshController _refreshController;
  final Set<String> _pending = <String>{};
  final List<Map<String, dynamic>> _outbox = <Map<String, dynamic>>[];
  bool _pageReady = false;
  bool _surfaceThemed = false;
  String _channel = mobileRequestId();
  String? _documentUrl;
  int _epoch = 0;
  String? _error;

  Color get _pageBackground => widget.dark ? Colors.black : Colors.white;

  @override
  void initState() {
    super.initState();
    _composerTransport = ComposerCommandTransport(
      (message) => _sendToPage({
        'channel': _channel,
        'type': 'soduwork-conversation-host',
        ...message,
      }, strict: true),
    );
    _composer = ConversationComposerController(send: _composerTransport.send);
    _controller = WebViewController()
      ..setBackgroundColor(_pageBackground)
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..addJavaScriptChannel(
        'SoduWorkNativeBridge',
        onMessageReceived: (message) {
          unawaited(_receive(message.message));
        },
      )
      ..setNavigationDelegate(
        NavigationDelegate(
          onNavigationRequest: (request) {
            if (request.isMainFrame &&
                isPackagedConversation(request.url, pinnedUrl: _documentUrl)) {
              return NavigationDecision.navigate;
            }
            if (!request.isMainFrame &&
                const {'about:blank', 'about:srcdoc'}.contains(request.url)) {
              return NavigationDecision.navigate;
            }
            return NavigationDecision.prevent;
          },
          onPageStarted: (url) {
            if (mounted && _surfaceThemed) setState(() => _surfaceThemed = false);
            _composer.reset();
            _composerTransport.reset();
            _epoch++;
            _pageReady = false;
            _pending.clear();
            _outbox.clear();
            _channel = mobileRequestId();
            if (isPackagedConversation(url, pinnedUrl: _documentUrl)) {
              _documentUrl = url;
            }
          },
          onPageFinished: (url) => unawaited(_activate(url)),
          onWebResourceError: (error) {
            if (error.isForMainFrame == true && mounted) {
              setState(() => _error = '对话页面未能加载，请重试。输入和会话仍保留在工作空间中。');
            }
          },
        ),
      )
      ..loadFlutterAsset('assets/shared-conversation/native-index.html');
    final android = _controller.platform;
    if (android is AndroidWebViewController) {
      unawaited(
        android.setOnShowFileSelector((params) async {
          final epoch = _epoch;
          try {
            if (params.mode == FileSelectorMode.save ||
                !_pageReady ||
                !await _trustedPage()) {
              return [];
            }
            final files = await pickWorkFiles(
              multiple: params.mode == FileSelectorMode.openMultiple,
            );
            if (!mounted || epoch != _epoch || !await _trustedPage()) {
              return [];
            }
            return [for (final file in files) Uri.file(file.path).toString()];
          } catch (_) {
            if (mounted) {
              ScaffoldMessenger.maybeOf(context)?.showSnackBar(
                SnackBar(content: Text(mobileText(context, '未能添加文件，请检查文件大小后重试。'))),
              );
            }
            return [];
          }
        }),
      );
    }
    _refreshController = ConversationRefreshController(
      onRefresh: _refreshHistory,
      onVisibility: (visible) =>
          _post({'event': 'visibility', 'visible': visible}),
      refreshEvents: widget.refreshEvents,
    );
  }

  Future<void> _refreshHistory() async {
    // Boot already loads history; do not queue refreshes for an unready page.
    if (!mounted || !_pageReady) return;
    await _sendToPage({
      'channel': _channel,
      'type': 'soduwork-conversation-host',
      'event': 'refresh-history',
    });
  }

  Future<bool> _trustedPage() async {
    final current = await _controller.currentUrl();
    return mounted &&
        _documentUrl != null &&
        current == _documentUrl &&
        isPackagedConversation(current ?? '');
  }

  Future<void> _activate(String url) async {
    final epoch = _epoch;
    if (!isPackagedConversation(url, pinnedUrl: _documentUrl) ||
        !await _trustedPage() ||
        epoch != _epoch) {
      return;
    }
    _pageReady = true;
    try {
      // Style the packaged document before it becomes visible, even when
      // the host's ready response is still waiting for session metadata.
      await _controller.runJavaScript(
        'document.documentElement.dataset.theme = ${jsonEncode(widget.dark ? 'dark' : 'light')};'
        'document.documentElement.dataset.accent = ${jsonEncode(widget.accent)};',
      );
      if (!await _trustedPage() || epoch != _epoch) return;
      // Only the main document receives the nonce. Sandboxed delivery frames
      // cannot authorize requests even when Android exposes a JS channel there.
      await _controller.runJavaScript(
        'window.soduWorkNativeActivate(${jsonEncode(_channel)});',
      );
      if (mounted && epoch == _epoch) {
        setState(() => _surfaceThemed = true);
        _flushOutbox();
        if (!_refreshController.visible) {
          _post({'event': 'visibility', 'visible': false});
        }
      }
    } catch (_) {
      if (mounted && epoch == _epoch) {
        setState(() => _error = '对话组件未能启动，请重试。');
      }
    }
  }

  Future<void> _receive(String raw) async {
    if (!mounted || !_pageReady || raw.length > 128 * 1024 * 1024) return;
    final epoch = _epoch;
    if (!await _trustedPage() || epoch != _epoch) return;
    Map<String, dynamic> message;
    try {
      final decoded = jsonDecode(raw);
      if (decoded is! Map) return;
      message = Map<String, dynamic>.from(decoded);
    } catch (_) {
      return;
    }
    if (message['channel'] != _channel ||
        message['type'] != 'soduwork-conversation' ||
        message['id'] is! String ||
        message['method'] is! String ||
        message['args'] is! Map) {
      return;
    }
    final id = message['id'] as String;
    if (id.length > 20 || _pending.length >= 24 || !_pending.add(id)) return;
    try {
      final method = message['method'] as String;
      final args = Map<String, dynamic>.from(message['args'] as Map);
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
                  ...Map<String, dynamic>.from(result),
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

  void _post(Map<String, dynamic> value) {
    final message = <String, dynamic>{
      'channel': _channel,
      'type': 'soduwork-conversation-host',
      ...value,
    };
    if (!_pageReady) {
      if (_outbox.length < 24) _outbox.add(message);
      return;
    }
    unawaited(_sendToPage(message));
  }

  void _flushOutbox() {
    if (!_pageReady || !mounted) return;
    final queued = List<Map<String, dynamic>>.from(_outbox);
    _outbox.clear();
    for (final message in queued) {
      unawaited(_sendToPage(message));
    }
  }

  Future<void> _sendToPage(
    Map<String, dynamic> message, {
    bool strict = false,
  }) async {
    try {
      if (!await _trustedPage() || message['channel'] != _channel) {
        if (strict) throw StateError('对话页面已变化');
        return;
      }
      final encoded = jsonEncode(jsonEncode(message));
      await _controller.runJavaScript(
        'window.soduWorkNativeReceive($encoded);',
      );
    } catch (_) {
      if (strict) rethrow;
      // A page navigation can race with a response. The Web UI will retry the
      // read on its next lifecycle event; do not surface a native error here.
    }
  }

  @override
  void didUpdateWidget(SharedConversationView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.dark != oldWidget.dark) {
      unawaited(_controller.setBackgroundColor(_pageBackground));
    }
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
    _composerTransport.reset();
    _composer.dispose();
    _refreshController.dispose();
    _pending.clear();
    _outbox.clear();
    _pageReady = false;
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => _error == null
      ? ConversationComposerLayout(
          controller: _composer,
          onRetry: () => unawaited(
            _controller.loadFlutterAsset('assets/shared-conversation/native-index.html'),
          ),
          child: Stack(
            fit: StackFit.expand,
            children: [
              WebViewWidget(controller: _controller),
              if (!_surfaceThemed) ColoredBox(color: _pageBackground),
            ],
          ),
        )
      : Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(mobileText(context, _error!), textAlign: TextAlign.center),
                const SizedBox(height: 16),
                FilledButton(
                  onPressed: () {
                    setState(() => _error = null);
                    unawaited(
                      _controller.loadFlutterAsset(
                        'assets/shared-conversation/native-index.html',
                      ),
                    );
                  },
                  child: Text(mobileText(context, '重试')),
                ),
              ],
            ),
          ),
        );
}
