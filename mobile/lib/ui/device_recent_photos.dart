import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:image_picker/image_picker.dart' show XFile;
import 'conversation_composer_controller.dart';
import 'mobile_display_preferences.dart';

bool get supportsDevicePhotos =>
    !kIsWeb &&
    (defaultTargetPlatform == TargetPlatform.iOS ||
        defaultTargetPlatform == TargetPlatform.android);

class DeviceRecentPhotos extends StatefulWidget {
  const DeviceRecentPhotos({
    super.key,
    required this.controller,
    required this.fallback,
    required this.columns,
  });
  final ConversationComposerController controller;
  final Widget fallback;
  final int columns;
  @override
  State<DeviceRecentPhotos> createState() => _DeviceRecentPhotosState();
}

class _DeviceRecentPhotosState extends State<DeviceRecentPhotos>
    with WidgetsBindingObserver {
  static const channel = MethodChannel('com.soduwork.mobile/recent_photos');
  List<Map<Object?, Object?>> rows = [];
  bool offerAccess = false, picking = false, requesting = false;
  int revision = 0;
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    load(false);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && !requesting) load(false);
    if (state == AppLifecycleState.paused && rows.isNotEmpty) {
      setState(() => rows = []);
    }
  }

  Future<void> load(bool request) async {
    if (requesting) return;
    final token = ++revision;
    requesting = request;
    try {
      final result = await channel.invokeMapMethod<Object?, Object?>('list', {
        'request': request,
      });
      if (!mounted || token != revision) return;
      setState(() {
        rows = (result?['items'] as List? ?? [])
            .whereType<Map<Object?, Object?>>()
            .toList();
        offerAccess = result?['canRequest'] == true;
      });
    } on PlatformException {
      if (mounted && token == revision) setState(() => rows = []);
    } on MissingPluginException {
      if (mounted && token == revision) setState(() => rows = []);
    } finally {
      if (token == revision) requesting = false;
    }
  }

  Future<void> select(Map<Object?, Object?> row) async {
    if (picking) return;
    final controller = widget.controller, generation = controller.generation;
    final actionId = ConversationComposerController.rows(
      controller.view?['attachmentActions'],
    ).where((r) => r['slot'] == 'photo').firstOrNull?['id'];
    if (actionId is! String) return;
    picking = true;
    try {
      final file = await channel.invokeMapMethod<Object?, Object?>('read', {
        'id': row['id'],
      });
      if (!mounted || !controller.isCurrent(generation) || file == null) return;
      await controller.addFiles([
        XFile.fromData(
          file['bytes'] as Uint8List,
          name: file['name'] as String,
          mimeType: file['type'] as String?,
        ),
      ], actionId: actionId);
    } on PlatformException {
      if (mounted && controller.isCurrent(generation)) {
        controller.reportError('无法读取这张照片，请从相册重新选择。');
      }
    } finally {
      picking = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    if (rows.isEmpty) {
      return Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          widget.fallback,
          if (offerAccess)
            Align(
              alignment: AlignmentDirectional.centerStart,
              child: TextButton.icon(
                onPressed: requesting ? null : () => load(true),
                icon: const Icon(Icons.photo_library_outlined, size: 17),
                label: Text(mobileText(context, '显示手机最近照片')),
              ),
            ),
        ],
      );
    }
    return Padding(
      padding: const EdgeInsets.only(top: 6),
      child: GridView.count(
        shrinkWrap: true,
        primary: false,
        physics: const NeverScrollableScrollPhysics(),
        crossAxisCount: widget.columns,
        crossAxisSpacing: 5,
        mainAxisSpacing: 5,
        children: [
          for (final row in rows)
            Semantics(
              button: true,
              label: row['name'] as String?,
              child: InkWell(
                onTap: () => select(row),
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(8),
                  child: Image.memory(
                    row['thumbnail'] as Uint8List,
                    fit: BoxFit.cover,
                    excludeFromSemantics: true,
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}
