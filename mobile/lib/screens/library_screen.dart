import '../ui/mobile_outline_icon.dart';
import '../ui/location_switch_row.dart';
import 'dart:async';
import 'package:flutter/foundation.dart' show mergeSort;
import 'package:shared_preferences/shared_preferences.dart';
import 'package:flutter/material.dart';
import '../core/soduwork_api.dart';
import '../core/work_file_picker.dart';
import '../ui/capability_widgets.dart';
import '../ui/mobile_display_preferences.dart';
import 'library_item_screen.dart';
import '../ui/library_file_menu.dart';
import '../ui/library_entry_tile.dart';
import '../ui/library_feedback.dart';
import '../ui/library_actions.dart';
import 'library_note_screen.dart';
import '../ui/mobile_name_sheet.dart';
import '../core/mobile_library.dart';
import '../core/artifact_download.dart';
import '../ui/library_location_picker.dart';
import '../ui/work_widgets.dart' show formatDateTime;

class LibraryScreen extends StatefulWidget {
  final Future<void> Function(List<DownloadedArtifact>, String)? onDiscuss;
  final Future<void> Function(String, String)? onSource;
  final LibraryLocation? initialLocation;
  final bool pick;
  final DownloadedArtifact? saveFile;
  final Map<String, dynamic> source;
  const LibraryScreen({
    super.key,
    this.initialLocation,
    this.onDiscuss,
    this.onSource,
    this.pick = false,
    this.saveFile,
    this.source = const {},
  });
  @override
  State<LibraryScreen> createState() => _LibraryScreenState();
}

class _LibraryScreenState extends CapabilityState<LibraryScreen>
    with LibraryFileCommands<LibraryScreen> {
  final _search = TextEditingController();
  final _trail = <Map<String, dynamic>>[];
  String _scope = 'recommended';
  String _folderOrigin = 'all';
  ({List<Map<String, dynamic>> folders, List<Map<String, dynamic>> items})?
  _data;
  Timer? _debounce;
  bool _reloadRequested = false;
  LibraryLocation _location = const LibraryLocation(label: '本地存储');
  bool get _hasLocation => _location.desktop || _location.storage.isNotEmpty;
  LibraryLocation? _remoteTarget;
  bool get _remote =>
      !_location.desktop && const {'nfs', 'minio'}.contains(_location.storage);
  bool get _history =>
      _remote && _trail.isNotEmpty && _trail.first['historyRoot'] == true;
  LibraryLocation get _effective => _history
      ? const LibraryLocation(storage: 'local', label: '历史服务器资料')
      : _location;
  String _kind = 'all';
  bool _showHidden = false, _grid = false;
  LibraryLocation? _lastComputer;
  String _remoteMessage = '远程存储未连接';
  late final _prefs = SharedPreferencesAsync();
  Future<void> _readPreferences() async {
    try {
      final grid = await _prefs.getBool('library.grid') ?? false;
      final hidden = await _prefs.getBool('library.hidden') ?? false;
      if (current) {
        setState(() {
          _grid = grid;
          _showHidden = hidden;
        });
      }
    } catch (_) {}
  }

  Future<void> _savePref(String key, bool value) async {
    try {
      await _prefs.setBool('library.$key', value);
    } catch (_) {}
  }

  bool _selecting = false;
  final _selected = <String>{};
  void _clearSelection() {
    _selected.clear();
    _selecting = false;
  }

  MobileLibrary? _library;
  final _transfer = MobileLibrary.requestId();
  @override
  MobileLibrary get library => _library ??= MobileLibrary(
    owner!.api,
    _effective,
    checkOwner: () {
      if (!current) throw const ApiFailure('账号已切换，请重新打开资料库');
    },
  );
  String get _folder =>
      _scope == 'all' ? (_trail.lastOrNull?['id']?.toString() ?? '') : '';
  String get _storage => _effective.storage;
  String get _folderPath => [
    _effective.label,
    if (_folder.isNotEmpty)
      ..._trail.map((folder) => folder['name']?.toString() ?? ''),
  ].where((name) => name.isNotEmpty).join(' / ');

  String _modifiedLabel(Map<String, dynamic> item) {
    final raw = item[_scope == 'trash' ? 'deletedAt' : 'updatedAt'];
    final date = DateTime.tryParse(raw?.toString() ?? '')?.toLocal();
    if (date == null) return '';
    final year = date.year == DateTime.now().year ? '' : '${date.year}年';
    return '$year${formatDateTime(date, context: context)}';
  }

  String _sizeLabel(Object? value) {
    final size = num.tryParse(value?.toString() ?? '');
    if (size == null || size < 0) return '';
    if (size < 1024) return '${size.toInt()} B';
    if (size < 1024 * 1024) return '${(size / 1024).toStringAsFixed(1)} KB';
    return '${(size / 1024 / 1024).toStringAsFixed(1)} MB';
  }

  @override
  void initialize() {
    _readPreferences();
    if (widget.saveFile != null) _scope = 'all';
    if (widget.initialLocation != null) {
      _location = widget.initialLocation!;
      _load();
    } else {
      _openDefault();
    }
  }

  Future<void> _openDefault() async {
    await perform((api) async {
      final targets = await LibraryTargets.load(api);
      if (!current) return;
      _remoteTarget = targets.remoteReady ? targets.remoteLocation : null;
      final remote = targets.remote,
          quota = remote['quota'] is Map ? remote['quota'] as Map : remote;
      _remoteMessage = targets.remoteReady && quota['remainingBytes'] is num
          ? '可用空间 ${_sizeLabel(quota['remainingBytes'])}'
          : remote['message']?.toString() ?? '远程存储未连接';
      final pcs = targets.computers.where(LibraryTargets.usable).toList();
      if (pcs.length == 1) {
        setState(() {
          _location = LibraryTargets.pc(pcs.single);
          _lastComputer = _location;
        });
      } else if (targets.computerError.isNotEmpty) {
        throw ApiFailure(targets.computerError);
      }
    });
    if (current && _hasLocation) await _load();
  }

  Future<void> _load() async {
    if (!_hasLocation) return;
    if (busy) {
      _reloadRequested = true;
      return;
    }
    _reloadRequested = false;
    final query = _search.text.trim(), scope = _scope, folder = _folder;
    await perform((api) async {
      final result = await library.list(
        scope: scope,
        query: query,
        folderId: folder,
      );
      if (!current) return;
      if (result['ok'] != true) throw const ApiFailure('资料库读取未完成，请刷新重试。');
      if (query == _search.text.trim() &&
          scope == _scope &&
          folder == _folder) {
        final listing = (
          folders: _sortedRows([
            if (_remote &&
                _trail.isEmpty &&
                query.isEmpty &&
                widget.saveFile == null &&
                const {'all', 'folders'}.contains(scope))
              {'id': '', 'name': '历史服务器资料', 'historyRoot': true},
            ...capabilityRows(result['folders']),
          ]),
          items: _sortedRows(capabilityRows(result['items'])),
        );
        setState(() => _data = listing);
      }
    });
    if (current && _reloadRequested) await _load();
  }

  Future<void> _upload() async {
    await perform((api) async {
      final files = await pickWorkFiles();
      if (!current || files.isEmpty) return;
      final destination = library, folder = _folder;
      for (final file in files) {
        if (await file.length() > 32 * 1024 * 1024) {
          throw ApiFailure('${file.name} 超出手机上传限制');
        }
      }
      var count = 0;
      for (final file in files) {
        destination.check();
        try {
          final result = await destination.upload(
            DownloadedArtifact(
              bytes: await file.readAsBytes(),
              filename: file.name,
              contentType: file.mimeType ?? 'application/octet-stream',
            ),
            folderId: folder,
          );
          if (result['ok'] != true) throw const ApiFailure('未收到保存回执');
        } catch (e) {
          throw ApiFailure('已保存 $count 份，${file.name} 未确认，请刷新核对。$e');
        }
        count++;
      }
      receipt = '已保存 $count 份资料';
    });
    if (current && error.isEmpty) await _load();
  }

  Future<void> _folderCreate() async {
    final name = await showMobileNameSheet(
      context,
      title: '新建文件夹',
      hint: '文件夹名称',
      action: '确认',
      location: _folderPath,
      maxLength: 160,
    );
    if (!current || name == null) return;
    await perform((api) async {
      final result = await library.call(
        'createFolder',
        body: {'name': name, 'parentId': _folder},
      );
      if (!current) return;
      if (result['ok'] != true) throw const ApiFailure('未收到保存回执，请刷新核对。');
    });
    if (current && error.isEmpty) {
      setState(() {
        _clearSelection();
        // A new folder must remain visible outside file-only categories.
        if (_scope != 'all') _scope = 'folders';
        _kind = 'all';
        _data = null;
      });
      await _load();
      if (current) setState(() => receipt = '资料已保存');
    }
  }

  Future<void> _note() async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => LibraryNoteScreen(
          folderId: _folder,
          storage: _storage,
          location: _effective,
          folderPath: _folderPath,
        ),
      ),
    );
    if (current) await _load();
  }

  Future<void> _item(Map<String, dynamic> item) async {
    if (widget.pick) {
      await perform((_) async {
        final file = await library.read(item, limit: 16 * 1024 * 1024);
        if (mounted && current) Navigator.of(context).pop(file);
      });
      return;
    }
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => LibraryItemScreen(
          item: item,
          location: _effective,
          canCopy: _remoteTarget != null,
          onDiscuss: widget.onDiscuss,
          onSource: widget.onSource == null
              ? null
              : (id) => widget.onSource!(id, _location.clientId),
        ),
      ),
    );
    if (current) await _load();
  }

  Future<void> _rowCommand(
    FileCommand command,
    Map<String, dynamic> item,
  ) async {
    var changed = false;
    await runFileCommand(
      command,
      item,
      onDiscuss: widget.onDiscuss,
      onSource: widget.onSource == null
          ? null
          : (id) => widget.onSource!(id, _location.clientId),
      onUpdated: (_) => changed = true,
      onPurged: () => changed = true,
    );
    if (current && changed) await _load();
  }

  void _toggle(Map row) => setState(() {
    final id = row['id'].toString();
    if (!_selected.remove(id)) _selected.add(id);
  });
  Widget _checkBox(Map row) => Checkbox(
    value: _selected.contains(row['id']),
    onChanged: busy ? null : (_) => _toggle(row),
  );
  Future<void> _batch(
    String action,
    List<Map<String, dynamic>> files,
    List<Map<String, dynamic>> folders,
  ) async {
    if (files.length + folders.length > 100) {
      setState(() => error = '一次最多选择 100 项');
      return;
    }
    if (action == '移入回收站' &&
        !await confirm(
          '移入回收站？',
          '将选中的 ${files.length} 份资料移入回收站。',
          destructive: true,
        )) {
      return;
    }
    if (action == '存储到远程' && !await confirm('存储到远程？', '将选中的资料复制到远程存储，保留原件。')) {
      return;
    }
    String message = '';
    var cancelled = false;
    await perform((_) async {
      if (action == '分享') {
        cancelled = !await shareLibrarySelection(
          context,
          library,
          files,
          folders,
        );
      } else if (action == '对话') {
        if (files.length > 20) throw const ApiFailure('一次最多选择 20 份资料');
        final data = <DownloadedArtifact>[];
        var total = 0;
        for (final row in files) {
          final file = await library.read(row, limit: 16 * 1024 * 1024);
          total += file.bytes.length;
          if (total > 90 * 1024 * 1024) {
            throw const ApiFailure('聊天材料合计不能超过 90 MB');
          }
          data.add(file);
        }
        if (current) await widget.onDiscuss?.call(data, '');
      } else if (action == '存储到远程') {
        final target = _remoteTarget!;
        for (final row in files) {
          final recorded = await library.copyToRemote(row, target, reuse: true);
          if (!recorded) message = '远程副本已保存，电脑上的复制记录未确认。';
          if (current) _selected.remove(row['id']);
        }
      } else {
        final result = await library.trashSelection(files);
        final succeeded = result['succeeded'] as List? ?? [];
        if (current) {
          for (final entry in succeeded) {
            _selected.remove(entry is Map ? entry['id'] : entry);
          }
        }
        final failed = capabilityRows(result['failed']);
        if (failed.isNotEmpty) {
          message = '部分资料未移入回收站：${failed.first['message']}';
        }
      }
    });
    // The caller may keep its current draft and leave this page open.
    // Transferring materials does not mutate the library or its selection.
    if (action == '对话') return;
    if (current && !cancelled && error.isEmpty) {
      if (message.isEmpty) {
        setState(_clearSelection);
      }
      await _load();
      if (current && message.isNotEmpty) setState(() => error = message);
    }
  }

  Future<void> _refreshView() async {
    if (!_hasLocation) {
      await _openDefault();
      return;
    }
    if (busy) return;
    final previous = _location;
    final targets = await LibraryTargets.load(owner!.api);
    if (!current || !identical(previous, _location)) return;
    setState(() {
      _remoteTarget = targets.remoteReady ? targets.remoteLocation : null;
      _remoteMessage = targets.remote['message']?.toString() ?? '远程存储未连接';
    });
    if (_remote && _location.storage != _remoteTarget?.storage) {
      setState(() {
        _data = null;
        error = '当前远程存储不可用，请重新选择位置';
      });
      return;
    }
    await _load();
  }

  Future<void> _choose() async {
    final location = await chooseLibraryLocation(context);
    if (!current || location == null) return;
    await _enterLocation(location);
  }

  Future<void> _enterLocation(LibraryLocation location) async {
    if (!current || busy) return;
    setState(() {
      _location = location;
      if (location.desktop) _lastComputer = location;
      if (!location.desktop) _remoteTarget = location;
      _clearSelection();
      _search.clear();
      _kind = 'all';
      _library = null;
      _trail.clear();
      _data = null;
    });
    await _load();
  }

  Future<void> _saveHere() => perform((_) async {
    final result = await library.upload(
      widget.saveFile!,
      folderId: _folder,
      transferId: _transfer,
      source: widget.source,
    );
    if (result['ok'] != true) throw const ApiFailure('保存结果未确认，请刷新核对');
    if (mounted && current) Navigator.of(context).pop(true);
  });
  void _openFolder(Map<String, dynamic> folder) {
    if (_selecting && folder['historyRoot'] != true) {
      _toggle(folder);
      return;
    }
    setState(() {
      if (_trail.isEmpty) _folderOrigin = _scope;
      _scope = 'all';
      _kind = 'all';
      _clearSelection();
      _library = null;
      _trail.add(folder);
      _data = null;
      _search.clear();
    });
    _load();
  }

  Future<void> _folderAction(Map<String, dynamic> folder, String action) async {
    if (action == 'open') return;
    if (action == 'share') {
      await perform((_) async {
        await shareLibrarySelection(context, library, [], [folder]);
      });
      return;
    }
    Map<String, dynamic> body = {};
    if (action == 'rename') {
      final name = await showMobileNameSheet(
        context,
        title: '重命名文件夹',
        initial: folder['name']?.toString() ?? '',
        hint: '文件夹名称',
        action: '确认',
        location: _folderPath,
        maxLength: 240,
      );
      if (!current || name == null) return;
      body = {'name': name};
    } else if (action == 'favorite') {
      body = {'favorite': folder['favorite'] != true};
    } else if (!await confirm('删除空文件夹？', '文件夹内还有资料时不会删除。', destructive: true)) {
      return;
    }
    await perform((_) async {
      await library.call(
        action == 'delete' ? 'deleteFolder' : 'updateFolder',
        id: folder['id'].toString(),
        body: body,
      );
    });
    if (current && error.isEmpty) await _load();
  }

  List<Map<String, dynamic>> _sortedRows(List<Map<String, dynamic>> rows) {
    final timestamps = {
      for (final row in rows)
        row:
            DateTime.tryParse(
              (row['updatedAt'] ?? row['createdAt'] ?? row['deletedAt'] ?? '')
                  .toString(),
            )?.millisecondsSinceEpoch ??
            0,
    };
    // Equal timestamps retain the order supplied by the storage provider.
    mergeSort(
      rows,
      compare: (a, b) => timestamps[b]!.compareTo(timestamps[a]!),
    );
    return rows;
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _search.dispose();
    super.dispose();
  }

  void _enterScope(String scope) {
    setState(() {
      final wasTrash = _scope == 'trash';
      _scope = scope;
      _clearSelection();
      if (_history && (wasTrash || scope == 'trash')) {
        _trail.removeRange(1, _trail.length);
      } else {
        _trail.clear();
      }
      _library = null;
      _data = null;
    });
    _load();
  }

  Future<void> _create(String kind) async {
    if (!current) return;
    if (kind == 'upload') {
      await _upload();
    } else if (kind == 'folder') {
      await _folderCreate();
    } else if (kind == 'document') {
      await _note();
    } else {
      const prompts = {
        '图像': '请帮我创建一张图像。请先询问我想要的主题、风格、尺寸和用途，然后开始创作。完成后提醒我可以将成果保存到资料库。',
        '电子表格': '请帮我创建一份电子表格。请先询问数据字段、计算规则和展示方式，然后开始制作。完成后提醒我可以将成果保存到资料库。',
        '演示文稿': '请帮我创建一份演示文稿。请先询问主题、受众、页数和风格，然后开始制作。完成后提醒我可以将成果保存到资料库。',
      };
      final prompt = prompts[kind];
      if (prompt != null) await widget.onDiscuss?.call([], mobileText(context, prompt));
    }
  }

  Widget _createMenu() => MenuAnchor(
    menuChildren: [
      for (final e in {
        'document': '文档',
        if (widget.onDiscuss != null) ...{
          '图像': '图像',
          '电子表格': '电子表格',
          '演示文稿': '演示文稿',
        },
        'folder': '文件夹',
        'upload': '上传文件',
      }.entries)
        MenuItemButton(onPressed: () => _create(e.key), child: text(e.value)),
    ],
    builder: (context, menu, _) => Tooltip(
      message: mobileText(context, '新建'),
      child: FilledButton(
        style: FilledButton.styleFrom(
          minimumSize: const Size(0, 44),
          padding: const EdgeInsets.symmetric(horizontal: 12),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(12),
          ),
        ),
        onPressed: busy ? null : () => menu.isOpen ? menu.close() : menu.open(),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            text('新建'),
            const MobileOutlineIcon(Icons.arrow_drop_down, size: 18),
          ],
        ),
      ),
    ),
  );

  @override
  Widget build(BuildContext context) {
    if (invalidated) return identityNotice;
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final selectedInk = busy ? colors.onSurface : colors.onPrimaryContainer;
    final storageChipShape = RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(9),
    );
    final folders = (_data?.folders ?? const <Map<String, dynamic>>[])
        .where(
          (f) =>
              const {'all', 'folders', 'favorites'}.contains(_scope) &&
              (f['historyRoot'] != true || _search.text.trim().isEmpty) &&
              (_showHidden || !(f['name'] ?? '').toString().startsWith('.')) &&
              (_kind == 'all' || _kind == 'folder'),
        )
        .toList();
    final items =
        _scope == 'folders' || _kind == 'folder' || widget.saveFile != null
        ? <Map<String, dynamic>>[]
        : (_data?.items ?? const <Map<String, dynamic>>[]).where((r) {
            final extra = r['extra'];
            final hidden =
                (extra is Map ? extra['hidden'] : r['hidden']) ??
                (r['filename'] ?? '').toString().startsWith('.');
            final type = r['kind'];
            final image =
                type == 'image' ||
                (r['contentType'] ?? '').toString().startsWith('image/');
            return (_scope == 'trash' || _showHidden || hidden != true) &&
                (_scope != 'images' || image) &&
                (_scope != 'favorites' || r['favorite'] == true) &&
                (_kind == 'all' ||
                    (_kind == 'image'
                        ? image
                        : _kind == 'document'
                        ? type == 'note' || type == 'document'
                        : type == _kind));
          }).toList();
    final visible = {
      for (final r in [...folders, ...items])
        if (r['historyRoot'] != true) r['id'].toString(),
    };
    _selected.retainAll(visible);
    Widget folderCard(Map<String, dynamic> f) {
      final historyRoot = f['historyRoot'] == true;
      final canDelete = (f['itemCount'] ?? 0) == 0 && (f['childCount'] ?? 0) == 0;
      return LibraryEntryTile(
        grid: _grid,
        first: identical(f, folders.first),
        last: items.isEmpty && identical(f, folders.last),
        name: f['name']?.toString() ?? '文件夹',
        info: historyRoot
            ? '旧版资料'
            : mobileText(context, '{0} 份资料', values: [f['itemCount'] ?? 0]),
        date: _modifiedLabel(f),
        leading: _selecting && !historyRoot
            ? _checkBox(f)
            : MobileOutlineIcon(
                historyRoot ? Icons.history : Icons.folder_outlined,
              ),
        trailing:
            widget.pick ||
                widget.saveFile != null ||
                _selecting ||
                _history ||
                historyRoot
            ? const MobileOutlineIcon(Icons.chevron_right)
            : PopupMenuButton<String>(
                enabled: !busy,
                tooltip: '文件夹操作',
                onSelected: (value) => _folderAction(f, value),
                itemBuilder: (_) => [
                  const PopupMenuItem(value: 'share', child: Text('分享文件夹')),
                  const PopupMenuItem(value: 'rename', child: Text('重命名')),
                  PopupMenuItem(
                    value: 'favorite',
                    child: text(f['favorite'] == true ? '取消收藏' : '收藏'),
                  ),
                  PopupMenuItem(
                    value: 'delete',
                    enabled: canDelete,
                    child: text(canDelete ? '删除空文件夹' : '仅空文件夹可删除'),
                  ),
                ],
              ),
        onTap: busy ? null : () => _openFolder(f),
      );
    }

    Widget itemCard(Map<String, dynamic> item) {
      final icon = item['isDeleted'] == true
          ? Icons.delete_outline
          : item['kind'] == 'image'
          ? Icons.image_outlined
          : Icons.description_outlined;
      return LibraryEntryTile(
        grid: _grid,
        first: folders.isEmpty && identical(item, items.first),
        last: identical(item, items.last),
        name: libraryDisplayName(item),
        date: _modifiedLabel(item),
        info: [
          librarySourceLabel(item),
          _sizeLabel(item['size']),
        ].where((s) => s.isNotEmpty).join(' · '),
        leading: _selecting
            ? _checkBox(item)
            : icon == Icons.image_outlined && item['favorite'] != true
            ? LibraryImageThumbnail(
                key: ValueKey((library, item['id'], item['updatedAt'])),
                library: library,
                item: item,
              )
            : MobileOutlineIcon(item['favorite'] == true ? Icons.star : icon),
        trailing: widget.pick || _selecting
            ? const MobileOutlineIcon(Icons.chevron_right)
            : LibraryFileMenu(
                desktop: _location.desktop,
                history: _history,
                canCopy: _remoteTarget != null,
                canDiscuss: widget.onDiscuss != null,
                canSource: widget.onSource != null,
                item: item,
                enabled: !busy,
                onSelected: (action) => _rowCommand(action, item),
              ),
        onTap: busy
            ? null
            : _selecting
            ? () => _toggle(item)
            : () => _item(item),
      );
    }

    final toolbar = Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        DecoratedBox(
          decoration: BoxDecoration(
            color: colors.surfaceContainer,
            borderRadius: BorderRadius.circular(13),
            border: Border.all(
              color: colors.outlineVariant.withValues(alpha: 0.55),
            ),
          ),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4),
            child: Row(
              children: [
                Expanded(
                  child: Wrap(
                    spacing: 4,
                    children: [
                      ChoiceChip(
                        label: text('本地存储'),
                        shape: storageChipShape,
                        side: BorderSide.none,
                        showCheckmark: false,
                        backgroundColor: Colors.transparent,
                        selectedColor: colors.primaryContainer,
                        disabledColor: !_remote
                            ? colors.surface
                            : Colors.transparent,
                        labelStyle: theme.textTheme.labelMedium?.copyWith(
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                          color: !_remote
                              ? selectedInk
                              : colors.onSurfaceVariant,
                        ),
                        selected: !_remote,
                        onSelected: busy
                            ? null
                            : (_) {
                                if (_remote && _lastComputer != null) {
                                  _enterLocation(_lastComputer!);
                                } else {
                                  _choose();
                                }
                              },
                      ),
                      Tooltip(
                        message: _remoteMessage,
                        child: ChoiceChip(
                          label: text('远程存储'),
                          shape: storageChipShape,
                          side: BorderSide.none,
                          showCheckmark: false,
                          backgroundColor: Colors.transparent,
                          selectedColor: colors.primaryContainer,
                          disabledColor: _remote
                              ? colors.surface
                              : Colors.transparent,
                          labelStyle: theme.textTheme.labelMedium?.copyWith(
                            fontSize: 13,
                            fontWeight: FontWeight.w600,
                            color: _remoteTarget == null
                                ? colors.onSurface.withValues(alpha: 0.38)
                                : _remote
                                ? selectedInk
                                : colors.onSurfaceVariant,
                          ),
                          selected: _remote,
                          onSelected: busy || _remoteTarget == null
                              ? null
                              : (_) => _enterLocation(_remoteTarget!),
                        ),
                      ),
                    ],
                  ),
                ),
                if (_hasLocation)
                  IconButton(
                    tooltip: _grid ? '切换为列表视图' : '切换为网格视图',
                    iconSize: 20,
                    color: colors.onSurfaceVariant,
                    icon: MobileOutlineIcon(
                      _grid
                          ? Icons.view_list_outlined
                          : Icons.grid_view_outlined,
                    ),
                    onPressed: () {
                      setState(() => _grid = !_grid);
                      _savePref('grid', _grid);
                    },
                  ),
              ],
            ),
          ),
        ),
        LocationSwitchRow(
          icon: _remote ? Icons.cloud_outlined : Icons.computer_outlined,
          label: _location.desktop
              ? _location.label
              : _remote
              ? _remoteMessage
              : mobileText(context, '选择资料位置'),
          maxLines: _remote ? 2 : 1,
          onTap: busy ? null : _choose,
        ),
        if (_hasLocation) ...[
          if (widget.saveFile != null && !_history)
            Card(
              margin: const EdgeInsets.only(top: 4, bottom: 4),
              elevation: 0,
              color: colors.surface,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(16),
                side: BorderSide(
                  color: colors.outlineVariant.withValues(alpha: 0.8),
                ),
              ),
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Text(
                      '保存 ${widget.saveFile!.filename}',
                      style: theme.textTheme.titleSmall?.copyWith(
                        fontSize: 14,
                        height: 1.4,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 12),
                    FilledButton.icon(
                      onPressed: busy ? null : _saveHere,
                      icon: const MobileOutlineIcon(
                        Icons.save_outlined,
                        size: 18,
                      ),
                      label: const Text('保存到当前文件夹'),
                    ),
                  ],
                ),
              ),
            ),
          const SizedBox(height: 8),
          Row(
            children: [
              Expanded(
                child: TextField(
                  controller: _search,
                  maxLength: 120,
                  style: theme.textTheme.bodyMedium?.copyWith(
                    fontSize: 14,
                    color: colors.onSurface,
                  ),
                  decoration: InputDecoration(
                    isDense: true,
                    filled: true,
                    fillColor: colors.surface,
                    contentPadding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 12,
                    ),
                    prefixIconConstraints: const BoxConstraints(
                      minWidth: 40,
                      minHeight: 44,
                    ),
                    prefixIcon: Icon(
                      Icons.search,
                      size: 19,
                      color: colors.onSurfaceVariant,
                    ),
                    border: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(12),
                      borderSide: BorderSide(color: colors.outlineVariant),
                    ),
                    enabledBorder: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(12),
                      borderSide: BorderSide(color: colors.outlineVariant),
                    ),
                    focusedBorder: OutlineInputBorder(
                      borderRadius: BorderRadius.circular(12),
                      borderSide: BorderSide(color: colors.primary),
                    ),
                    hintText: mobileText(context, '搜索资料'),
                    counterText: '',
                  ),
                  onChanged: (_) {
                    _debounce?.cancel();
                    _debounce = Timer(const Duration(milliseconds: 350), _load);
                  },
                ),
              ),
              if (!widget.pick &&
                  widget.saveFile == null &&
                  _scope != 'trash' &&
                  !_history) ...[
                const SizedBox(width: 8),
                _createMenu(),
              ],
              PopupMenuButton<String>(
                tooltip: '筛选与显示',
                icon: MobileOutlineIcon(
                  Icons.tune,
                  size: 20,
                  color: colors.onSurfaceVariant,
                ),
                enabled: !busy,
                onSelected: (v) {
                  if (v == 'trash') {
                    _enterScope(v);
                    return;
                  }
                  setState(() {
                    _clearSelection();
                    if (v == 'hidden') {
                      _showHidden = !_showHidden;
                      _savePref('hidden', _showHidden);
                    } else {
                      _kind = v;
                      if (v == 'folder' &&
                          !const {
                            'folders',
                            'all',
                            'favorites',
                          }.contains(_scope)) {
                        _scope = 'folders';
                        _data = null;
                        _load();
                      }
                    }
                  });
                },
                itemBuilder: (_) => [
                  for (final e in const {
                    'all': '全部类型',
                    'document': '文档',
                    'image': '图像',
                    'folder': '文件夹',
                    'spreadsheet': '电子表格',
                    'presentation': '演示文稿',
                  }.entries)
                    CheckedPopupMenuItem(
                      value: e.key,
                      checked: _kind == e.key,
                      child: Text(e.value),
                    ),
                  const PopupMenuDivider(),
                  CheckedPopupMenuItem(
                    value: 'hidden',
                    checked: _showHidden,
                    child: const Text('显示隐藏资料'),
                  ),
                  if (!widget.pick && widget.saveFile == null)
                    const PopupMenuItem(
                      value: 'trash',
                      child: Row(
                        children: [
                          MobileOutlineIcon(Icons.delete_outline, size: 20),
                          SizedBox(width: 12),
                          Text('回收站'),
                        ],
                      ),
                    ),
                ],
              ),
            ],
          ),
          const SizedBox(height: 6),
          Row(
            children: [
              Expanded(
                child: SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: Row(
                    children: [
                      for (final entry in const {
                        'recommended': '推荐',
                        'favorites': '收藏',
                        'folders': '文件夹',
                        'images': '图像',
                        'all': '全部',
                      }.entries)
                        Padding(
                          padding: const EdgeInsets.only(right: 4),
                          child: ChoiceChip(
                            label: text(entry.value),
                            selected: _scope == entry.key,
                            showCheckmark: false,
                            side: BorderSide.none,
                            selectedColor: colors.primaryContainer,
                            backgroundColor: Colors.transparent,
                            disabledColor: _scope == entry.key
                                ? colors.surfaceContainer
                                : Colors.transparent,
                            shape: RoundedRectangleBorder(
                              borderRadius: BorderRadius.circular(10),
                            ),
                            labelStyle: theme.textTheme.labelMedium?.copyWith(
                              fontSize: 13,
                              color: _scope == entry.key
                                  ? selectedInk
                                  : colors.onSurfaceVariant,
                              fontWeight: _scope == entry.key
                                  ? FontWeight.w600
                                  : FontWeight.w400,
                            ),
                            visualDensity: const VisualDensity(
                              horizontal: -2,
                              vertical: -1,
                            ),
                            labelPadding: const EdgeInsets.symmetric(
                              horizontal: 3,
                            ),
                            onSelected: busy
                                ? null
                                : (_) => _enterScope(entry.key),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
              if (!widget.pick && widget.saveFile == null && _scope != 'trash')
                TextButton.icon(
                  onPressed: busy
                      ? null
                      : () => setState(() {
                          _selected.clear();
                          _selecting = !_selecting;
                        }),
                  icon: const MobileOutlineIcon(Icons.checklist, size: 18),
                  label: text(_selecting ? '取消选择' : '选择'),
                ),
            ],
          ),
          if (_scope == 'trash')
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 6),
              child: Text(
                '回收站',
                style: Theme.of(context).textTheme.titleMedium,
              ),
            ),
          if (_selecting) ...[
            Wrap(
              children: [
                TextButton(
                  onPressed: busy
                      ? null
                      : () => setState(() {
                          if (_selected.containsAll(visible)) {
                            _selected.clear();
                          } else {
                            _selected.addAll(visible);
                          }
                        }),
                  child: text('全选'),
                ),
                for (final action in [
                  '分享',
                  if (widget.onDiscuss != null) '对话',
                  if (_location.desktop && _remoteTarget != null) '存储到远程',
                  '移入回收站',
                ])
                  TextButton(
                    onPressed:
                        busy ||
                            _selected.isEmpty ||
                            (action != '分享' &&
                                folders.any((r) => _selected.contains(r['id'])))
                        ? null
                        : () => _batch(
                            action,
                            items
                                .where((r) => _selected.contains(r['id']))
                                .toList(),
                            folders
                                .where((r) => _selected.contains(r['id']))
                                .toList(),
                          ),
                    child: text(action),
                  ),
              ],
            ),
          ],
          if (_trail.isNotEmpty && _scope == 'all')
            ListTile(
              contentPadding: const EdgeInsets.symmetric(horizontal: 12),
              minTileHeight: 56,
              minLeadingWidth: 28,
              horizontalTitleGap: 10,
              tileColor: colors.surfaceContainer.withValues(alpha: 0.6),
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(12),
              ),
              leading: MobileOutlineIcon(
                Icons.arrow_back_rounded,
                size: 20,
                color: colors.onSurfaceVariant,
              ),
              title: Tooltip(
                message: _trail.map((row) => row['name'] ?? '').join(' / '),
                child: Text(
                  _trail.last['name']?.toString() ?? '',
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.titleSmall?.copyWith(
                    fontSize: 14,
                    height: 1.4,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              subtitle: Text(
                mobileText(context, '返回上一级'),
                style: theme.textTheme.bodySmall?.copyWith(
                  color: colors.onSurfaceVariant,
                  fontSize: 12,
                ),
              ),
              onTap: busy
                  ? null
                  : () {
                      setState(() {
                        _clearSelection();
                        _library = null;
                        _trail.removeLast();
                        if (_trail.isEmpty) _scope = _folderOrigin;
                        _data = null;
                      });
                      _load();
                    },
            ),
        ],
      ],
    );
    final notices = <Widget>[
      SizedBox(height: 4, child: busy ? const LinearProgressIndicator() : null),
      if (error.isNotEmpty)
        LibraryFeedback(
          message: error,
          isError: true,
          action: TextButton.icon(
            onPressed: busy ? null : (_hasLocation ? _load : _openDefault),
            icon: const MobileOutlineIcon(Icons.refresh, size: 18),
            label: text('刷新'),
          ),
        ),
      if (receipt.isNotEmpty) LibraryFeedback(message: receipt),
      if (busy && _data == null)
        _LibraryEmptyState(
          icon: Icons.folder_open_outlined,
          title: mobileText(context, '正在加载资料…'),
        ),
      if (!_hasLocation && !busy && error.isEmpty)
        _LibraryEmptyState(
          icon: Icons.folder_open_outlined,
          title: mobileText(context, '选择资料位置后查看文件'),
        ),
      if (_hasLocation) ...[
        if (_scope == 'trash' && !widget.pick)
          TextButton.icon(
            icon: const MobileOutlineIcon(Icons.delete_forever),
            label: const Text('清空回收站'),
            onPressed: busy
                ? null
                : () async {
                    if (!_location.desktop && _location.storage.isEmpty) {
                      await _choose();
                      return;
                    }
                    if (!await confirm(
                      '永久清空回收站？',
                      '此操作不可恢复，仅清空当前存储位置。',
                      destructive: true,
                    )) {
                      return;
                    }
                    var partial = false;
                    await perform((_) async {
                      final result = await library.call('emptyTrash');
                      partial = result['partial'] == true;
                    });
                    if (current && error.isEmpty) {
                      await _load();
                      if (current && partial) {
                        setState(() => error = '部分资料未能删除，请查看回收站后重试。');
                      }
                    }
                  },
          ),
        if (_data != null &&
            folders.isEmpty &&
            items.isEmpty &&
            !busy &&
            error.isEmpty)
          _LibraryEmptyState(
            icon: _search.text.trim().isNotEmpty || _kind != 'all'
                ? Icons.search_off_rounded
                : _scope == 'folders' || widget.saveFile != null
                ? Icons.folder_outlined
                : _scope == 'trash'
                ? Icons.delete_outline
                : Icons.description_outlined,
            title: mobileText(
              context,
              _search.text.trim().isNotEmpty || _kind != 'all'
                  ? '没有匹配的资料'
                  : _scope == 'folders' || widget.saveFile != null
                  ? '这里还没有文件夹'
                  : _scope == 'trash'
                  ? '回收站为空'
                  : _scope == 'favorites'
                  ? '还没有收藏的资料'
                  : _scope == 'images'
                  ? '这里还没有图像'
                  : '这里还没有资料',
            ),
            detail: _search.text.trim().isNotEmpty || _kind != 'all'
                ? mobileText(context, '试试其他关键词或筛选条件')
                : null,
          ),
      ],
    ];
    final entryCount = folders.length + items.length;
    final width = MediaQuery.sizeOf(context).width;
    final columns =
        !_grid ||
            (width < 360 && MediaQuery.textScalerOf(context).scale(15) > 20)
        ? 1
        : width >= 672
        ? 3
        : 2;
    final rowCount = (entryCount + columns - 1) ~/ columns;
    final atLimit = items.length >= 500 || folders.length >= 500;
    Widget entryAt(int index) => index < folders.length
        ? folderCard(folders[index])
        : itemCard(items[index - folders.length]);
    final results = RefreshIndicator(
      onRefresh: _refreshView,
      child: ListView.builder(
        padding: const EdgeInsets.only(bottom: 16),
        physics: const AlwaysScrollableScrollPhysics(),
        itemCount: notices.length + rowCount + (atLimit ? 1 : 0),
        itemBuilder: (context, index) {
          if (index < notices.length) return notices[index];
          final row = index - notices.length;
          if (row == rowCount) return text('当前最多显示 500 项，请使用搜索缩小范围。');
          if (columns == 1) return entryAt(row);
          final start = row * columns;
          return Table(
            defaultVerticalAlignment:
                TableCellVerticalAlignment.intrinsicHeight,
            columnWidths: {
              for (var column = 1; column < columns; column++)
                column * 2 - 1: const FixedColumnWidth(8),
            },
            children: [
              TableRow(
                children: [
                  for (var column = 0; column < columns; column++) ...[
                    if (column > 0) const SizedBox.shrink(),
                    if (start + column < entryCount)
                      entryAt(start + column)
                    else
                      const SizedBox.shrink(),
                  ],
                ],
              ),
            ],
          );
        },
      ),
    );
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 0),
      child: LayoutBuilder(
        builder: (context, bounds) => Column(
          children: [
            ConstrainedBox(
              constraints: BoxConstraints(maxHeight: bounds.maxHeight * 0.78),
              child: SingleChildScrollView(primary: false, child: toolbar),
            ),
            const SizedBox(height: 8),
            Expanded(child: results),
          ],
        ),
      ),
    );
  }
}

class _LibraryEmptyState extends StatelessWidget {
  final IconData icon;
  final String title;
  final String? detail;

  const _LibraryEmptyState({
    required this.icon,
    required this.title,
    this.detail,
  });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 28),
      child: Column(
        children: [
          Container(
            width: 40,
            height: 40,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: colors.surfaceContainer,
              borderRadius: BorderRadius.circular(12),
            ),
            child: MobileOutlineIcon(
              icon,
              color: colors.onSurfaceVariant,
              size: 21,
            ),
          ),
          const SizedBox(height: 12),
          Text(
            title,
            textAlign: TextAlign.center,
            style: theme.textTheme.titleSmall?.copyWith(
              color: colors.onSurface,
              fontSize: 15,
              height: 1.4,
              fontWeight: FontWeight.w600,
            ),
          ),
          if (detail != null) ...[
            const SizedBox(height: 6),
            Text(
              detail!,
              textAlign: TextAlign.center,
              style: theme.textTheme.bodySmall?.copyWith(
                color: colors.onSurfaceVariant,
                fontSize: 12,
                height: 1.5,
              ),
            ),
          ],
        ],
      ),
    );
  }
}
