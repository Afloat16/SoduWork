import 'dart:async';
import 'dart:math' as math;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:image_picker/image_picker.dart' show XFile;
import 'conversation_composer_controller.dart';
import 'anchored_popover.dart';
import 'conversation_composer_actions.dart';
import 'conversation_composer_nodes.dart';
import 'conversation_composer_icon.dart';
import 'composer_recent_photos.dart';
import 'conversation_voice_input.dart';
import 'device_recent_photos.dart';
import 'mobile_outline_icon.dart';
import 'conversation_composer_panel.dart';
import 'mobile_sidebar_surface.dart';
import 'mobile_display_preferences.dart';
import 'mobile_theme.dart';

/// The page remains mounted while Flutter owns the only visible input surface.
class ConversationComposerLayout extends StatelessWidget {
  const ConversationComposerLayout({
    super.key,
    required this.controller,
    required this.child,
    this.onRetry,
  });
  final ConversationComposerController controller;
  final Widget child;
  final VoidCallback? onRetry;
  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: controller,
    child: child,
    builder: (context, page) {
      final view = controller.view;
      final panels = ConversationComposerController.rows(view?['panels']);
      final handlesBack =
          panels.isNotEmpty &&
          TickerMode.valuesOf(context).enabled &&
          !MobileSidebarInteraction.blockedOf(context);
      final sheet = panels.isNotEmpty && isComposerSheet(panels.last)
          ? panels.last
          : null;
      final workPicker = sheet != null && isComposerWorkPicker(sheet['kind']);
      final anchored =
          sheet != null &&
          (sheet['kind'] == 'catalog' ||
              (view!.containsKey('attachmentActions') && workPicker));
      return LayoutBuilder(
        builder: (context, constraints) => PopScope(
          canPop: !handlesBack,
          onPopInvokedWithResult: (didPop, result) {
            if (!didPop && handlesBack) controller.act('close');
          },
          child: Stack(
            alignment: Alignment.topLeft,
            children: [
              Column(
                children: [
                  Expanded(
                    child: Stack(
                      alignment: Alignment.topLeft,
                      fit: StackFit.expand,
                      children: [
                        Listener(
                          behavior: HitTestBehavior.translucent,
                          onPointerUp: (_) => controller.touchTranscript(),
                          child: page!,
                        ),
                        if (anchored)
                          LayoutBuilder(
                            builder: (context, area) => TextFieldTapRegion(
                              child: Stack(
                                alignment: Alignment.topLeft,
                                fit: StackFit.expand,
                                children: [
                                  GestureDetector(
                                    key: const ValueKey(
                                      'composer-panel-outside',
                                    ),
                                    behavior: HitTestBehavior.opaque,
                                    excludeFromSemantics: true,
                                    onTap: () => controller.act('close'),
                                  ),
                                  if (area.maxHeight >= 48)
                                    Align(
                                      alignment: workPicker
                                          ? AlignmentDirectional.bottomStart
                                          : Alignment.bottomCenter,
                                      child: Padding(
                                        padding: EdgeInsets.fromLTRB(
                                          12,
                                          0,
                                          12,
                                          workPicker ? 4 : 0,
                                        ),
                                        child: SizedBox(
                                          width: workPicker
                                              ? (area.maxWidth * .79).clamp(
                                                  268.0,
                                                  312.0,
                                                )
                                              : double.infinity,
                                          child: ConversationComposerPanel(
                                            compact: true,
                                            panel: sheet,
                                            controller: controller,
                                            maxHeight: math.min(
                                              420,
                                              area.maxHeight -
                                                  (workPicker ? 4 : 0),
                                            ),
                                          ),
                                        ),
                                      ),
                                    ),
                                ],
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                  if (view != null)
                    NativeConversationComposer(
                      controller: controller,
                      availableHeight: constraints.maxHeight,
                      availableWidth: constraints.maxWidth,
                    )
                  else
                    ColoredBox(
                      color: Theme.of(context).colorScheme.surface,
                      child: _ConversationOpening(onRetry: onRetry),
                    ),
                ],
              ),
              if (sheet != null && !anchored)
                Positioned.fill(
                  child: BlockSemantics(
                    child: Stack(
                      children: [
                        Positioned.fill(
                          child: GestureDetector(
                            behavior: HitTestBehavior.opaque,
                            onTap: () => controller.act('close'),
                            child: ColoredBox(
                              color: Theme.of(
                                context,
                              ).colorScheme.scrim.withValues(alpha: .10),
                            ),
                          ),
                        ),
                        Align(
                          alignment: Alignment.bottomCenter,
                          child: SafeArea(
                            top: false,
                            child: Padding(
                              padding: const EdgeInsets.all(8),
                              child: ConversationComposerPanel(
                                panel: sheet,
                                controller: controller,
                                maxHeight: math.max(
                                  48,
                                  math.min(
                                    560,
                                    constraints.maxHeight -
                                        24 -
                                        MediaQuery.paddingOf(context).bottom,
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
            ],
          ),
        ),
      );
    },
  );
}

class _ConversationOpening extends StatefulWidget {
  const _ConversationOpening({this.onRetry});
  final VoidCallback? onRetry;

  @override
  State<_ConversationOpening> createState() => _ConversationOpeningState();
}

class _ConversationOpeningState extends State<_ConversationOpening> {
  Timer? _timer;
  bool _slow = false;

  @override
  void initState() {
    super.initState();
    _startTimer();
  }

  void _startTimer() {
    _timer?.cancel();
    _timer = Timer(const Duration(seconds: 8), () {
      if (mounted) setState(() => _slow = true);
    });
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final english =
        MobileDisplayScope.maybeOf(context)?.language == MobileLanguage.english;
    return SafeArea(
      top: false,
      child: Semantics(
        liveRegion: true,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              const SizedBox.square(
                dimension: 14,
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
              const SizedBox(width: 8),
              Flexible(
                child: Text(
                  english ? 'Opening conversation…' : '正在打开对话…',
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              ),
              if (_slow && widget.onRetry != null)
                TextButton(
                  onPressed: () {
                    setState(() => _slow = false);
                    _startTimer();
                    widget.onRetry!();
                  },
                  child: Text(english ? 'Retry' : '重试'),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

class NativeConversationComposer extends StatefulWidget {
  const NativeConversationComposer({
    super.key,
    required this.controller,
    required this.availableHeight,
    required this.availableWidth,
  });
  final ConversationComposerController controller;
  final double availableHeight;
  final double availableWidth;
  @override
  State<NativeConversationComposer> createState() =>
      _ConversationComposerState();
}

class _ConversationComposerState extends State<NativeConversationComposer> {
  final scroll = ScrollController();
  bool _attachmentsOpen = false;
  final _sourceAnchors = <String, GlobalKey>{};
  final _cameraAnchor = GlobalKey();
  Set<String> _attachmentIdsAtOpen = {};
  String _quickGroup = '';
  final _groupAnchors = <String, GlobalKey>{};
  int? _returnToSettings;
  bool _pickerOpened = false;
  bool? _pickerHadEditorFocus;
  Map<String, String> _previousChoices = {};
  bool get _narrowToolbar => widget.availableWidth <= 360;

  void _revealChangedChoice(List<Map<String, dynamic>> actions) {
    final choices = actions.where((row) => row['slot'] == 'picked').toList();
    String identity(Map<String, dynamic> row) =>
        "${row['icon']}/${row['identity']}";
    final next = {
      for (final row in choices) identity(row): row['icon'].toString(),
    };
    final previous = _previousChoices;
    _previousChoices = next;
    final added = choices
        .where((row) => !previous.containsKey(identity(row)))
        .lastOrNull;
    final removed = previous.entries
        .where((entry) => !next.containsKey(entry.key))
        .lastOrNull;
    final sibling = removed == null
        ? null
        : choices.where((row) => row['icon'] == removed.value).lastOrNull;
    final key = (added ?? sibling)?['group']?.toString() ?? removed?.value;
    _groupAnchors.removeWhere(
      (key, _) =>
          key.startsWith('picked-') &&
          !choices.any((row) => row['group'] == key),
    );
    if (key == null) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final anchor = _groupAnchors[key]?.currentContext;
      if (anchor != null) Scrollable.ensureVisible(anchor, alignment: .45);
    });
  }

  Set<String> _attachmentIds(Map<String, dynamic>? view) =>
      ConversationComposerNodes.flatten(
            ConversationComposerController.rows(
              view?['inputChips'] ?? view?['chips'],
            ),
          )
          .where((row) => row['attachment'] == true)
          .map((row) => row['id'].toString())
          .toSet();

  void _toggleAttachments() {
    _returnToSettings = null;
    widget.controller.dismissKeyboard();
    setState(() {
      _quickGroup = '';
      _attachmentsOpen = !_attachmentsOpen;
      if (_attachmentsOpen) {
        _attachmentIdsAtOpen = _attachmentIds(widget.controller.view);
      }
      unawaited(widget.controller.act('attachment-home'));
    });
  }

  void _closeLocalPanels() {
    _returnToSettings = null;
    if (_attachmentsOpen || _quickGroup.isNotEmpty) {
      if (_attachmentsOpen) unawaited(widget.controller.act('attachment-home'));
      setState(() {
        _attachmentsOpen = false;
        _quickGroup = '';
      });
    }
  }

  List<Map<String, dynamic>> _workOptions() {
    final toolbar = ConversationComposerController.rows(
      widget.controller.view?['toolbar'],
    );
    return [
      for (final slot in ['location', 'runtime', 'model'])
        ...toolbar.where((row) => row['slot'] == slot),
    ];
  }

  @override
  void didUpdateWidget(covariant NativeConversationComposer oldWidget) {
    super.didUpdateWidget(oldWidget);
    final controller = widget.controller;
    if (_attachmentsOpen &&
        _attachmentIds(
          controller.view,
        ).any((id) => !_attachmentIdsAtOpen.contains(id))) {
      _attachmentsOpen = false;
      unawaited(controller.act('attachment-home'));
    }
    final openPanels = ConversationComposerController.rows(
      controller.view?['panels'],
    );
    if (openPanels.isNotEmpty) {
      _pickerHadEditorFocus ??= controller.focus.hasFocus;
    } else if (_pickerHadEditorFocus != null) {
      final restore = _pickerHadEditorFocus == true && controller.view != null;
      _pickerHadEditorFocus = null;
      if (restore && !controller.focus.hasFocus) {
        final current = controller.generation;
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted &&
              controller.isCurrent(current) &&
              ModalRoute.isCurrentOf(context) != false) {
            controller.focus.requestFocus();
          }
        });
      }
    }
    final generation = _returnToSettings;
    if (generation == null) return;
    if (oldWidget.controller != widget.controller ||
        !widget.controller.isCurrent(generation)) {
      _returnToSettings = null;
      return;
    }
    if (openPanels.isNotEmpty) {
      _pickerOpened = true;
    } else if (_pickerOpened) {
      _returnToSettings = null;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted &&
            widget.controller.isCurrent(generation) &&
            ModalRoute.isCurrentOf(context) != false) {
          _selectQuickGroup('work-config');
        }
      });
    }
  }

  Future<void> _selectQuickGroup(String group) async {
    final anchorKey = _groupAnchors[group];
    if (anchorKey == null || _quickGroup.isNotEmpty) return;
    final anchor = popoverAnchor(context, anchorKey);
    if (anchor == null) return;
    final controller = widget.controller, generation = controller.generation;
    _returnToSettings = null;
    if (_attachmentsOpen) unawaited(controller.act('attachment-home'));
    setState(() {
      _attachmentsOpen = false;
      _quickGroup = group;
    });
    final option = await showAnchoredPopover<Map<String, dynamic>>(
      context,
      anchor: anchor,
      alignRight: false,
      openAbove: true,
      width: group == 'work-config' ? 318 : 218,
      builder: (popup) => AnimatedBuilder(
        animation: controller,
        builder: (_, _) {
          if (!mounted ||
              !controller.isCurrent(generation) ||
              controller.view == null) {
            WidgetsBinding.instance.addPostFrameCallback((_) {
              if (popup.mounted && ModalRoute.isCurrentOf(popup) == true) {
                Navigator.of(popup).pop();
              }
            });
            return const SizedBox.shrink();
          }
          final actions = group == 'work-config'
              ? _workOptions()
              : ConversationComposerController.rows(
                  controller.view?['quickActions'],
                ).where((row) => row['group'] == group).toList();
          return ComposerActionMenu(
            group: group,
            actions: actions,
            onActivate: (row) => Navigator.of(popup).pop(row),
          );
        },
      ),
    );
    if (!mounted) return;
    setState(() => _quickGroup = '');
    if (option == null || !controller.isCurrent(generation)) return;
    if (group == 'work-config') {
      _returnToSettings = generation;
      _pickerOpened = false;
      await controller.act('click', id: option['id'].toString());
    } else {
      _quick(option);
    }
  }

  void _quick(Map<String, dynamic> action) {
    if (action['group'] == 'attachments') {
      final controller = widget.controller;
      final key = _attachmentsOpen
          ? _sourceAnchors[action['slot']]
          : _cameraAnchor;
      final rect = key == null ? null : popoverAnchor(context, key);
      controller.dismissKeyboard();
      if (rect != null &&
          controller.openWebAttachment?.call(action['id'].toString(), rect) ==
              true) {
        return;
      }
    } else {
      _closeLocalPanels();
    }
    widget.controller.act(
      'quick',
      id: action['id'].toString(),
      dismissEditor: action['group'] == 'attachments',
    );
  }

  Widget _attachmentToggle({
    required String key,
    required bool enabled,
    bool primary = false,
    bool besideAttachment = false,
  }) {
    final colors = Theme.of(context).colorScheme;
    final outline = enabled
        ? colors.onSurfaceVariant
        : colors.onSurface.withValues(alpha: .38);
    return IconButton(
      key: ValueKey(key),
      tooltip: mobileText(context, _attachmentsOpen ? '收起附件面板' : '添加附件'),
      onPressed: enabled ? _toggleAttachments : null,
      style: IconButton.styleFrom(
        fixedSize: const Size.square(44),
        minimumSize: const Size.square(44),
        padding: EdgeInsets.zero,
        foregroundColor: outline,
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
      ),
      icon: Container(
        width: primary ? 27 : 23,
        height: primary ? 27 : 23,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          shape: BoxShape.circle,
          border: Border.all(color: outline, width: 1.8),
        ),
        child: MobileOutlineIcon(
          _attachmentsOpen
              ? (besideAttachment
                    ? Icons.expand_more_rounded
                    : Icons.close_rounded)
              : Icons.add_rounded,
          size: primary ? 21 : 18,
          color: outline,
        ),
      ),
    );
  }

  void _submit() {
    final controller = widget.controller;
    final view = controller.view;
    if (view?.containsKey('attachmentActions') == true &&
        controller.editor.text.trim().isEmpty &&
        view?['hasSendableSelection'] != true &&
        !ConversationComposerNodes.flatten(
          ConversationComposerController.rows(view?['chips']),
        ).any((node) => node['attachment'] == true)) {
      return;
    }
    final send =
        ConversationComposerController.rows(controller.view?['toolbar']).where(
          (row) =>
              row['slot'] == 'send' &&
              row['disabled'] != true &&
              row['stop'] != true,
        );
    if (send.isNotEmpty &&
        !(controller.editor.value.composing.isValid &&
            !controller.editor.value.composing.isCollapsed)) {
      _closeLocalPanels();
      controller.act(
        'click',
        id: send.first['id'].toString(),
        dismissEditor: true,
      );
    }
  }

  @override
  void dispose() {
    scroll.dispose();
    super.dispose();
  }

  Widget _button(Map<String, dynamic> row) {
    final primary = row['slot'] == 'send';
    final enabled =
        row['disabled'] != true &&
        !(primary &&
            row['stop'] != true &&
            widget.controller.editor.value.composing.isValid &&
            !widget.controller.editor.value.composing.isCollapsed);
    void activate() {
      _closeLocalPanels();
      widget.controller.act(
        'click',
        id: row['id'].toString(),
        dismissEditor:
            (primary && row['stop'] != true) ||
            ['more', 'location', 'model', 'runtime'].contains(row['slot']),
      );
    }

    final key = ValueKey('native-composer-${row['slot']}');
    final tooltip = row['label']?.toString() ?? '';
    final palette = Theme.of(context).colorScheme;
    // The Material add and arrow glyphs have wider internal margins than the other toolbar icons.
    final icon = ConversationComposerIcon(
      node: row,
      size: switch (row['slot']) {
        'more' || 'voice' => 27,
        'send' when row['stop'] != true => 23,
        _ => 19,
      },
    );
    if (row['slot'] == 'model') {
      final name = (row['displayLabel'] ?? row['title'] ?? tooltip)
          .toString()
          .trim();
      final label = name.isEmpty ? mobileText(context, '选择模型') : name;
      final description = tooltip.isEmpty
          ? label
          : tooltip.contains(label)
          ? tooltip
          : '$label · $tooltip';
      return Tooltip(
        message: description,
        excludeFromSemantics: true,
        child: TextButton(
          key: key,
          onPressed: enabled ? activate : null,
          style: TextButton.styleFrom(
            minimumSize: const Size(44, 44),
            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            padding: EdgeInsets.symmetric(horizontal: _narrowToolbar ? 1 : 4),
            foregroundColor: palette.onSurfaceVariant,
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              icon,
              SizedBox(width: _narrowToolbar ? 3 : 4),
              Flexible(
                child: Text(
                  label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  semanticsLabel: description,
                  style: TextStyle(
                    fontSize: _narrowToolbar ? 12 : 12.5,
                    fontWeight: FontWeight.w500,
                  ),
                ),
              ),
            ],
          ),
        ),
      );
    }
    return IconButton(
      key: key,
      tooltip: tooltip,
      onPressed: enabled ? activate : null,
      style: IconButton.styleFrom(
        fixedSize: const Size.square(44),
        minimumSize: const Size.square(44),
        padding: EdgeInsets.zero,
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        foregroundColor: primary ? palette.onPrimary : palette.onSurfaceVariant,
      ),
      icon: primary
          ? Container(
              width: 34,
              height: 34,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: enabled
                    ? palette.primary
                    : palette.surfaceContainerHighest,
              ),
              child: icon,
            )
          : icon,
    );
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller, view = controller.view!;
    final palette = Theme.of(context).colorScheme;
    final toolbar = ConversationComposerController.rows(view['toolbar']);
    final quickActions = ConversationComposerController.rows(
      view['quickActions'],
    );
    final attachmentActions = ConversationComposerController.rows(
      view['attachmentActions'],
    );
    final modern = view.containsKey('attachmentActions');
    final workOptions = _workOptions();
    final camera = attachmentActions
        .where((a) => a['slot'] == 'camera' && a['disabled'] != true)
        .firstOrNull;
    final canAttach =
        view['disabled'] != true &&
        attachmentActions.any((action) => action['disabled'] != true);
    final openPanels = ConversationComposerController.rows(view['panels']);
    final workPickerOpen =
        openPanels.isNotEmpty && isComposerWorkPicker(openPanels.last['kind']);
    final panels = openPanels
        .where((panel) => !isComposerSheet(panel))
        .toList();
    final chips = ConversationComposerController.rows(
      view['inputChips'] ?? view['chips'],
    );
    final selectedNodes = ConversationComposerNodes.flatten(chips).toList();
    final hasFiles = selectedNodes.any((node) => node['attachment'] == true);
    final hasChoices = selectedNodes.any((node) => node['attachment'] != true);
    final showAttachmentPanel =
        _attachmentsOpen &&
        canAttach &&
        ConversationComposerController.rows(view['panels']).isEmpty;
    final showQuickActions =
        modern &&
        (quickActions.isNotEmpty || workOptions.isNotEmpty) &&
        (openPanels.isEmpty ||
            (workPickerOpen &&
                workOptions.isNotEmpty &&
                widget.availableHeight > 280));
    if (showQuickActions && !workPickerOpen) _revealChangedChoice(quickActions);
    final height = widget.availableHeight.isFinite
        ? widget.availableHeight
        : MediaQuery.sizeOf(context).height;
    final trayWidth = math.max(
      1.0,
      widget.availableWidth - MediaQuery.paddingOf(context).horizontal - 24,
    );
    final labelSize = MediaQuery.textScalerOf(context).scale(12);
    const trayGap = 5.0;
    final trayColumns =
        ((trayWidth + trayGap) / (math.max(64.0, labelSize * 4) + trayGap))
            .floor()
            .clamp(1, math.max(4, (trayWidth / 100).round()))
            .toInt();
    final cellWidth = (trayWidth + trayGap) / trayColumns - trayGap;
    final actionHeight = math.max(cellWidth, 34 + labelSize * 2.4);
    final actionRows = (attachmentActions.length / trayColumns).ceil();
    final hasPhotoGrid =
        attachmentActions.any((a) => a['slot'] == 'photo') &&
        (supportsDevicePhotos ||
            ConversationComposerController.rows(
              view['recentPhotos'],
            ).isNotEmpty);
    final attachmentPanelHeight = math.min(
      height * .35,
      12 +
          actionRows * (actionHeight + trayGap) -
          trayGap +
          (hasPhotoGrid ? (cellWidth + trayGap) * 2 : 0),
    );
    final disclaimer = mobileText(context, '内容由 AI 生成，请核实重要信息');
    double textHeight(
      String text,
      double size, {
      double? lineHeight,
      double inset = 0,
    }) {
      final painter = TextPainter(
        text: TextSpan(
          text: text,
          style: DefaultTextStyle.of(
            context,
          ).style.copyWith(fontSize: size, height: lineHeight),
        ),
        textDirection: Directionality.of(context),
        textScaler: MediaQuery.textScalerOf(context),
      )..layout(maxWidth: math.max(1, widget.availableWidth - 24 - inset));
      final result = painter.height;
      painter.dispose();
      return result;
    }

    final errorText = mobileText(context, controller.error);
    final existingNotice = view['notice']?.toString() ?? '';
    final modelNotice =
        controller.editor.text.trim().isNotEmpty &&
            errorText.isEmpty &&
            ConversationComposerController.rows(view['panels']).isEmpty
        ? view['modelBlockReason']?.toString() ?? ''
        : '';
    final notice = existingNotice.isNotEmpty ? existingNotice : modelNotice;
    final maxFeedbackHeight = height * .25;
    final feedbackHeight = math.min(
      maxFeedbackHeight,
      (notice.isEmpty ? 0.0 : textHeight(notice, 12, inset: 8) + 8) +
          (errorText.isEmpty ? 0.0 : textHeight(errorText, 12)),
    );
    // The attachment and mode strips each need a fully visible row above the editor.
    final choiceHeight = math.max(
      44.0,
      textHeight('Ag', 12, lineHeight: 1.25) + 24,
    );
    final selectionContentHeight =
        (hasFiles ? 12.0 : 0.0) +
        (hasFiles ? 64 : 0) +
        (hasChoices ? choiceHeight : 0) +
        (hasFiles && hasChoices ? 6 : 0);
    final composerChromeHeight =
        (showQuickActions ? 44.0 : 0.0) +
        (showAttachmentPanel ? attachmentPanelHeight : 0) +
        feedbackHeight +
        MediaQuery.paddingOf(context).bottom +
        textHeight(disclaimer, 10, lineHeight: 1.2);
    // Safari also measures this size on Flutter's transparent editing element.
    const draftFontSize = 16.0;
    final selectionRoom =
        height -
        composerChromeHeight -
        math.max(
          44,
          MediaQuery.textScalerOf(context).scale(draftFontSize) * 1.5 + 20,
        ) -
        12 -
        (panels.isEmpty ? 0 : 48);
    final chipsHeight =
        !hasFiles && selectedNodes.any((node) => node['kind'] != 'chip')
        ? math.min(80.0, height * .15)
        : math.min(
            selectionContentHeight,
            math.max(choiceHeight + 12, selectionRoom),
          );
    const composerBorderWidth = 1.0;
    final reserved =
        69 +
        // Container includes both border edges outside its child height.
        composerBorderWidth * 2 +
        composerChromeHeight;
    final inputHeight = math.max(
      44.0,
      math.min(
        212.0,
        math.min(
          height * .28,
          height -
              reserved -
              (chips.isEmpty ? 0 : chipsHeight) -
              (panels.isEmpty ? 0 : 48),
        ),
      ),
    );
    final panelHeight = math.max(
      48.0,
      math.min(
        280.0,
        math.min(
          height * .38,
          height - inputHeight - (chips.isEmpty ? 0 : chipsHeight) - reserved,
        ),
      ),
    );
    final buttons = toolbar.where((row) => row['slot'] != 'library').toList();
    final hasModel = buttons.any((row) => row['slot'] == 'model');
    final send = buttons.where((row) => row['slot'] == 'send').firstOrNull;
    final actionBottomInset = math.max(
      0.0,
      (MediaQuery.textScalerOf(context).scale(draftFontSize) * 1.5 + 20 - 44) /
          2,
    );
    final editor = ConstrainedBox(
      key: const ValueKey('native-composer-editor-container'),
      constraints: BoxConstraints(maxHeight: inputHeight),
      child: CallbackShortcuts(
        bindings: {
          const SingleActivator(LogicalKeyboardKey.enter, control: true): () =>
              _submit(),
          const SingleActivator(LogicalKeyboardKey.enter, meta: true): () =>
              _submit(),
          const SingleActivator(LogicalKeyboardKey.escape): () =>
              showAttachmentPanel
              ? _closeLocalPanels()
              : controller.act('close'),
        },
        child: Scrollbar(
          controller: scroll,
          child: TextField(
            key: const Key('native-conversation-input'),
            controller: controller.editor,
            onTap: () {
              if (ConversationComposerController.rows(
                view['panels'],
              ).isNotEmpty) {
                controller.act('close');
              } else {
                _closeLocalPanels();
              }
            },
            focusNode: controller.focus,
            scrollController: scroll,
            enabled: view['disabled'] != true,
            keyboardType: TextInputType.multiline,
            textInputAction: TextInputAction.newline,
            textAlignVertical: modern ? TextAlignVertical.center : null,
            minLines: 1,
            maxLines: 8,
            maxLength: 200000,
            maxLengthEnforcement:
                MaxLengthEnforcement.truncateAfterCompositionEnds,
            style: TextStyle(
              fontSize: draftFontSize,
              height: 1.5,
              color: palette.onSurface,
            ),
            contentInsertionConfiguration: ContentInsertionConfiguration(
              onContentInserted: (content) {
                if (modern && !canAttach) return;
                final data = content.data;
                if (data != null) {
                  controller.addFiles([
                    XFile.fromData(
                      data,
                      name: 'clipboard.${content.mimeType.split('/').last}',
                      path: 'clipboard.${content.mimeType.split('/').last}',
                      mimeType: content.mimeType,
                    ),
                  ]);
                }
              },
            ),
            decoration: InputDecoration(
              counterText: '',
              hintStyle: TextStyle(
                fontSize: draftFontSize,
                height: 1.5,
                color: context.soduWorkTheme.inkMuted,
              ),
              hintMaxLines: modern ? 1 : null,
              hintText:
                  view['placeholder']?.toString() ??
                  mobileText(context, '输入工作要求'),
              filled: false,
              isDense: modern ? true : null,
              contentPadding: modern
                  ? const EdgeInsets.fromLTRB(10, 10, 2, 10)
                  : const EdgeInsets.fromLTRB(16, 12, 16, 6),
              border: InputBorder.none,
              enabledBorder: InputBorder.none,
              focusedBorder: InputBorder.none,
              disabledBorder: InputBorder.none,
              errorBorder: InputBorder.none,
              focusedErrorBorder: InputBorder.none,
            ),
          ),
        ),
      ),
    );
    final handlesAttachmentBack =
        showAttachmentPanel &&
        TickerMode.valuesOf(context).enabled &&
        !MobileSidebarInteraction.blockedOf(context);
    return PopScope(
      canPop: !handlesAttachmentBack,
      onPopInvokedWithResult: (didPop, result) {
        if (!didPop && handlesAttachmentBack) {
          _closeLocalPanels();
        }
      },
      child: Material(
        color: palette.surface,
        child: SafeArea(
          top: false,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(12, 4, 12, 2),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (panels.isNotEmpty)
                  Container(
                    key: const ValueKey('native-composer-options'),
                    constraints: BoxConstraints(maxHeight: panelHeight),
                    margin: const EdgeInsets.only(bottom: 6),
                    decoration: BoxDecoration(
                      color: palette.surfaceContainerLow,
                      borderRadius: BorderRadius.circular(16),
                    ),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Row(
                          children: [
                            const SizedBox(width: 12),
                            Expanded(
                              child: Text(
                                panels.last['label']?.toString() ??
                                    mobileText(context, '选择'),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                            IconButton(
                              tooltip: mobileText(context, '关闭选项'),
                              onPressed: () => controller.act('close'),
                              icon: const Icon(Icons.close_rounded, size: 20),
                            ),
                          ],
                        ),
                        Flexible(
                          child: ConversationComposerNodes(
                            scrollable: true,
                            nodes: ConversationComposerController.rows(
                              panels.last['nodes'],
                            ),
                            controller: controller,
                          ),
                        ),
                      ],
                    ),
                  ),
                if (notice.isNotEmpty || errorText.isNotEmpty)
                  ConstrainedBox(
                    constraints: BoxConstraints(maxHeight: maxFeedbackHeight),
                    child: SingleChildScrollView(
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          if (notice.isNotEmpty)
                            Padding(
                              padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
                              child: Text(
                                notice,
                                style: TextStyle(
                                  fontSize: 12,
                                  color: palette.onSurfaceVariant,
                                ),
                              ),
                            ),
                          if (errorText.isNotEmpty)
                            Text(
                              errorText,
                              style: TextStyle(
                                color: palette.error,
                                fontSize: 12,
                              ),
                            ),
                        ],
                      ),
                    ),
                  ),
                if (showQuickActions)
                  SizedBox(
                    width: double.infinity,
                    child: TextFieldTapRegion(
                      child: ComposerQuickActions(
                        actions: workPickerOpen ? const [] : quickActions,
                        openGroup: workPickerOpen ? 'work-config' : _quickGroup,
                        onGroup: workPickerOpen
                            ? (_) => controller.act('close')
                            : _selectQuickGroup,
                        onActivate: _quick,
                        workOptions: workOptions,
                        anchorFor: (group) =>
                            _groupAnchors.putIfAbsent(group, GlobalKey.new),
                      ),
                    ),
                  ),
                Container(
                  key: const ValueKey('native-composer-surface'),
                  decoration: BoxDecoration(
                    color: palette.brightness == Brightness.dark
                        ? palette.surfaceContainerLow
                        : palette.surfaceContainerLowest,
                    borderRadius: BorderRadius.circular(20),
                    border: Border.all(
                      color: palette.brightness == Brightness.dark
                          ? palette.outlineVariant
                          : palette.outline.withValues(alpha: .65),
                      width: composerBorderWidth,
                    ),
                    boxShadow: [
                      BoxShadow(
                        color: palette.shadow.withValues(alpha: .035),
                        blurRadius: 12,
                        offset: const Offset(0, 2),
                      ),
                    ],
                  ),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (chips.isNotEmpty)
                        ConstrainedBox(
                          key: const ValueKey('native-composer-attachments'),
                          constraints: BoxConstraints(maxHeight: chipsHeight),
                          child: SingleChildScrollView(
                            reverse: hasFiles && hasChoices,
                            padding: hasFiles
                                ? const EdgeInsets.fromLTRB(12, 8, 12, 4)
                                : const EdgeInsets.symmetric(horizontal: 10),
                            child: ConversationComposerNodes(
                              nodes: chips,
                              controller: controller,
                              selections: true,
                              attachmentTail: modern && hasFiles && canAttach
                                  ? _attachmentToggle(
                                      key:
                                          'native-composer-attachment-add-tail',
                                      enabled: true,
                                      besideAttachment: true,
                                    )
                                  : null,
                            ),
                          ),
                        ),
                      if (modern)
                        Row(
                          crossAxisAlignment: CrossAxisAlignment.end,
                          children: [
                            if (canAttach && camera != null)
                              ValueListenableBuilder<TextEditingValue>(
                                valueListenable: controller.editor,
                                builder: (context, value, _) {
                                  if (value.text.isNotEmpty ||
                                      hasFiles ||
                                      send?['stop'] == true ||
                                      send?['busy'] == true ||
                                      view['hasSendableSelection'] == true) {
                                    return const SizedBox.shrink();
                                  }
                                  return Padding(
                                    key: _cameraAnchor,
                                    padding: EdgeInsets.only(
                                      bottom: actionBottomInset,
                                    ),
                                    child: IconButton(
                                      key: const ValueKey(
                                        'native-composer-camera',
                                      ),
                                      tooltip: camera['label']?.toString(),
                                      onPressed: () => _quick(camera),
                                      style: IconButton.styleFrom(
                                        fixedSize: const Size.square(44),
                                        minimumSize: const Size.square(44),
                                        tapTargetSize:
                                            MaterialTapTargetSize.shrinkWrap,
                                        foregroundColor:
                                            palette.onSurfaceVariant,
                                        padding: EdgeInsets.zero,
                                      ),
                                      icon: ConversationComposerIcon(
                                        node: camera,
                                        size: 22,
                                      ),
                                    ),
                                  );
                                },
                              ),
                            Expanded(
                              child: ConversationVoiceInput(
                                key: ValueKey(controller.generation),
                                controller: controller,
                                enabled:
                                    view['disabled'] != true &&
                                    send?['busy'] != true &&
                                    send?['stop'] != true &&
                                    openPanels.isEmpty &&
                                    !showAttachmentPanel,
                                editor: editor,
                              ),
                            ),
                            Padding(
                              padding: EdgeInsetsDirectional.only(
                                end: 4,
                                bottom: actionBottomInset,
                              ),
                              child: ValueListenableBuilder<TextEditingValue>(
                                valueListenable: controller.editor,
                                builder: (context, value, _) {
                                  final showSend =
                                      value.text.trim().isNotEmpty ||
                                      hasFiles ||
                                      view['hasSendableSelection'] == true ||
                                      send?['stop'] == true ||
                                      send?['busy'] == true;
                                  return Row(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      if (showSend && !hasFiles && canAttach)
                                        _attachmentToggle(
                                          key: 'native-composer-attachment-add',
                                          enabled: true,
                                        ),
                                      if (showSend && send != null)
                                        _button(send)
                                      else
                                        _attachmentToggle(
                                          key: 'native-composer-add',
                                          enabled: canAttach,
                                          primary: true,
                                        ),
                                    ],
                                  );
                                },
                              ),
                            ),
                          ],
                        )
                      else ...[
                        editor,
                        Padding(
                          padding: EdgeInsets.only(
                            left: _narrowToolbar ? 2 : 6,
                            right: _narrowToolbar ? 2 : 6,
                            bottom: 6,
                          ),
                          child: Row(
                            children: [
                              for (final row in buttons)
                                if (row['slot'] == 'model')
                                  Expanded(
                                    child: Align(
                                      alignment:
                                          AlignmentDirectional.centerStart,
                                      child: _button(row),
                                    ),
                                  )
                                else ...[
                                  if (row['slot'] == 'send' && !hasModel)
                                    const Spacer(),
                                  _button(row),
                                ],
                            ],
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                if (showAttachmentPanel)
                  ConstrainedBox(
                    constraints: BoxConstraints(
                      maxHeight: attachmentPanelHeight,
                    ),
                    child: SingleChildScrollView(
                      primary: false,
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          ComposerAttachmentActions(
                            actions: attachmentActions,
                            tileWidth: cellWidth,
                            tileHeight: actionHeight,
                            anchorFor: (slot) =>
                                _sourceAnchors.putIfAbsent(slot, GlobalKey.new),
                            onActivate: _quick,
                          ),
                          if (attachmentActions.any(
                            (a) => a['slot'] == 'photo',
                          ))
                            if (supportsDevicePhotos)
                              DeviceRecentPhotos(
                                columns: trayColumns,
                                controller: controller,
                                fallback: ComposerRecentPhotos(
                                  columns: trayColumns,
                                  controller: controller,
                                  onPicked: _closeLocalPanels,
                                ),
                              )
                            else
                              ComposerRecentPhotos(
                                columns: trayColumns,
                                controller: controller,
                                onPicked: _closeLocalPanels,
                              ),
                        ],
                      ),
                    ),
                  ),
                Padding(
                  padding: const EdgeInsets.only(top: 3),
                  child: Text(
                    disclaimer,
                    textAlign: TextAlign.center,
                    style: TextStyle(
                      fontSize: 10,
                      height: 1.2,
                      color: context.soduWorkTheme.inkMuted,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
