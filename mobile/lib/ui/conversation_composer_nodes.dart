import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'composer_attachment_card.dart';
import 'conversation_composer_controller.dart';
import 'conversation_composer_icon.dart';
import 'mobile_display_preferences.dart';
import 'mobile_select_field.dart';

/// Typed presentation of the existing composer's choices, including dynamically
/// supplied models and plugin parameters. Actions use instance-scoped tokens.
class ConversationComposerNodes extends StatelessWidget {
  const ConversationComposerNodes({
    super.key,
    required this.nodes,
    required this.controller,
    this.scrollable = false,
    this.selections = false,
    this.attachmentTail,
    this.locationPicker = false,
    this.shrinkWrap = false,
    this.inlineSearch = false,
  });
  final List<Map<String, dynamic>> nodes;
  final ConversationComposerController controller;
  final bool scrollable;
  final bool selections;
  final Widget? attachmentTail;
  final bool locationPicker;
  final bool shrinkWrap;
  final bool inlineSearch;

  static Iterable<Map<String, dynamic>> flatten(
    List<Map<String, dynamic>> nodes,
  ) sync* {
    for (final node in nodes) {
      if (node['kind'] == 'group') {
        yield* flatten(ConversationComposerController.rows(node['children']));
      } else {
        yield node;
      }
    }
  }

  Widget _node(BuildContext context, Map<String, dynamic> node) {
    final id = node['id']?.toString() ?? '';
    final label = node['label']?.toString() ?? '';
    final enabled = node['disabled'] != true;
    final palette = Theme.of(context).colorScheme;
    final title = node['title']?.toString() ?? label;
    final subtitle = node['subtitle']?.toString() ?? '';
    final hint = node['hint']?.toString() ?? '';
    final selected = node['selected'] == true;
    final details = [
      subtitle,
      if (!enabled || node['kind'] == 'switch') hint,
    ].where((s) => s.isNotEmpty).toSet().join('\n');
    switch (node['kind']) {
      case 'chip':
        final actions = ConversationComposerController.rows(node['children']);
        final remove = actions.isEmpty ? null : actions.first;
        return ConstrainedBox(
          constraints: BoxConstraints(
            maxWidth: MediaQuery.sizeOf(context).width - 56,
          ),
          child: Stack(
            alignment: AlignmentDirectional.centerStart,
            children: [
              PositionedDirectional(
                start: 0,
                end: remove == null ? 0 : 22,
                top: 10,
                bottom: 10,
                child: DecoratedBox(
                  key: ValueKey('composer-chip-surface-$id'),
                  decoration: BoxDecoration(
                    color: Color.alphaBlend(
                      palette.primary.withValues(alpha: .09),
                      palette.surface,
                    ),
                    borderRadius: BorderRadius.circular(12),
                  ),
                ),
              ),
              Material(
                type: MaterialType.transparency,
                child: ConstrainedBox(
                  constraints: const BoxConstraints(minHeight: 44),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Flexible(
                        child: InkWell(
                          onTap: enabled && node['editable'] == true
                              ? () => controller.act('click', id: id)
                              : null,
                          child: Container(
                            constraints: const BoxConstraints(minHeight: 44),
                            padding: const EdgeInsetsDirectional.only(
                              start: 7,
                              top: 12,
                              bottom: 12,
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                IconTheme.merge(
                                  data: IconThemeData(color: palette.primary),
                                  child: ConversationComposerIcon(
                                    node: node,
                                    size: 13,
                                  ),
                                ),
                                const SizedBox(width: 4),
                                Flexible(
                                  child: Text(
                                    title,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 12,
                                      height: 1.25,
                                      fontWeight: FontWeight.w500,
                                      color: palette.primary,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                      if (remove != null)
                        IconButton(
                          key: ValueKey('composer-remove-${remove['id']}'),
                          tooltip:
                              remove['label']?.toString() ??
                              mobileText(context, '移除选择'),
                          constraints: const BoxConstraints.tightFor(
                            width: 44,
                            height: 44,
                          ),
                          style: IconButton.styleFrom(
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                          alignment: AlignmentDirectional.centerStart,
                          padding: const EdgeInsetsDirectional.only(start: 4),
                          icon: Icon(
                            Icons.close_rounded,
                            size: 13,
                            color: palette.onSurfaceVariant,
                          ),
                          onPressed: remove['disabled'] == true
                              ? null
                              : () => controller.act(
                                  'click',
                                  id: remove['id'].toString(),
                                ),
                        )
                      else
                        const SizedBox(width: 10),
                    ],
                  ),
                ),
              ),
            ],
          ),
        );
      case 'group':
        return ConversationComposerNodes(
          nodes: ConversationComposerController.rows(node['children']),
          controller: controller,
        );
      case 'text':
      case 'heading':
        return Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
          child: Text(
            node['text']?.toString() ?? '',
            style: TextStyle(
              fontSize: locationPicker ? 13 : 12,
              height: locationPicker ? 1.5 : null,
              color: palette.onSurfaceVariant,
              fontWeight: node['kind'] == 'heading' ? FontWeight.w600 : null,
            ),
          ),
        );
      case 'button':
        return TextButton(
          key: ValueKey('composer-choice-$id'),
          style: TextButton.styleFrom(
            minimumSize: const Size(44, 44),
            alignment: Alignment.centerLeft,
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
            foregroundColor: selected
                ? palette.onPrimaryContainer
                : palette.onSurface,
            disabledForegroundColor: selected
                ? palette.onSurface
                : palette.onSurfaceVariant.withValues(alpha: .65),
            backgroundColor: selected
                ? (enabled
                      ? palette.primaryContainer
                      : palette.surfaceContainerLow)
                : null,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(14),
            ),
          ),
          onPressed: enabled ? () => controller.act('click', id: id) : null,
          child: Semantics(
            selected: node.containsKey('selected') ? selected : null,
            child: Row(
              children: [
                if ((node['icon']?.toString() ?? '').isNotEmpty) ...[
                  ConversationComposerIcon(node: node),
                  const SizedBox(width: 12),
                ],
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        title,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                      if (details.isNotEmpty) ...[
                        const SizedBox(height: 3),
                        Text(
                          details,
                          maxLines: locationPicker ? null : 2,
                          overflow: locationPicker
                              ? null
                              : TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 12,
                            height: 1.4,
                            fontWeight: FontWeight.w400,
                            color: palette.onSurfaceVariant,
                          ),
                        ),
                      ],
                      if ((node['badge']?.toString() ?? '').isNotEmpty)
                        Text(
                          node['badge'].toString(),
                          style: TextStyle(
                            fontSize: 11,
                            color: palette.onSurfaceVariant,
                          ),
                        ),
                    ],
                  ),
                ),
                if (node['busy'] == true)
                  const SizedBox.square(
                    dimension: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                else if (selected)
                  Icon(
                    Icons.check_rounded,
                    size: 20,
                    color: enabled
                        ? palette.onPrimaryContainer
                        : palette.onSurfaceVariant,
                  )
                else if ((node['status']?.toString() ?? '').isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(left: 8),
                    child: Text(
                      node['status'].toString(),
                      style: TextStyle(
                        fontSize: 11,
                        color: palette.onSurfaceVariant,
                      ),
                    ),
                  ),
              ],
            ),
          ),
        );
      case 'switch':
        final inactiveInk = !enabled && palette.brightness == Brightness.dark
            ? palette.onSurfaceVariant
            : null;
        return SwitchListTile.adaptive(
          activeTrackColor: palette.primary,
          key: ValueKey('composer-choice-$id'),
          value: selected,
          title: Text(
            title,
            style: TextStyle(
              fontSize: 14,
              fontWeight: FontWeight.w500,
              color: inactiveInk,
            ),
          ),
          subtitle: details.isEmpty
              ? null
              : Text(
                  details,
                  style: TextStyle(fontSize: 12, height: 1.4, color: inactiveInk),
                ),
          contentPadding: const EdgeInsets.symmetric(horizontal: 12),
          onChanged: enabled ? (_) => controller.act('click', id: id) : null,
        );
      case 'range':
        return _ComposerRange(
          key: ValueKey(id),
          node: node,
          controller: controller,
        );
      case 'check':
        return CheckboxListTile(
          key: ValueKey(id),
          value: node['checked'] == true,
          controlAffinity: ListTileControlAffinity.leading,
          contentPadding: EdgeInsets.zero,
          title: Text(label),
          onChanged: enabled ? (_) => controller.act('click', id: id) : null,
        );
      case 'select':
        return MobileSelectField<String>(
          key: ValueKey('$id-${node['value']}'),
          initialValue: node['value']?.toString(),
          platformChoices: true,
          compact: true,
          decoration: InputDecoration(labelText: label),
          items: ConversationComposerController.rows(node['options'])
              .map(
                (o) => DropdownMenuItem(
                  value: o['value']?.toString(),
                  enabled: o['disabled'] != true,
                  child: Text(o['label']?.toString() ?? ''),
                ),
              )
              .toList(),
          onChanged: enabled
              ? (value) => controller.act('value', id: id, value: value)
              : null,
        );
      case 'field':
        return _ComposerField(
          inlineSearch: inlineSearch && node['search'] == true,
          key: ValueKey(id),
          node: node,
          controller: controller,
        );
      default:
        return const SizedBox.shrink();
    }
  }

  @override
  Widget build(BuildContext context) {
    if (inlineSearch && nodes.length == 1) return _node(context, nodes.single);
    if (selections) {
      final items = flatten(nodes).toList();
      final attachments = items
          .where((node) => node['attachment'] == true)
          .toList();
      final choices = items
          .where((node) => node['attachment'] != true)
          .toList();
      return SizedBox(
        width: double.infinity,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            if (attachments.isNotEmpty)
              SingleChildScrollView(
                key: const ValueKey('composer-attachment-strip'),
                scrollDirection: Axis.horizontal,
                child: Row(
                  children: [
                    for (final node in attachments)
                      Padding(
                        padding: const EdgeInsets.only(right: 6),
                        child: ComposerAttachmentCard(
                          node: node,
                          controller: controller,
                        ),
                      ),
                    ?attachmentTail,
                  ],
                ),
              ),
            if (choices.isNotEmpty)
              Padding(
                padding: EdgeInsets.only(top: attachments.isEmpty ? 0 : 6),
                child: choices.every((node) => node['kind'] == 'chip')
                    ? SingleChildScrollView(
                        key: const ValueKey('composer-selection-strip'),
                        scrollDirection: Axis.horizontal,
                        child: Row(
                          children: [
                            for (final (index, node) in choices.indexed) ...[
                              if (index > 0) const SizedBox(width: 6),
                              _node(context, node),
                            ],
                          ],
                        ),
                      )
                    : Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        children: choices
                            .map((node) => _node(context, node))
                            .toList(),
                      ),
              ),
          ],
        ),
      );
    }
    if (scrollable) {
      final rows = flatten(nodes).toList();
      return ListView.builder(
        key: const PageStorageKey('composer-options-scroll'),
        primary: false,
        shrinkWrap: locationPicker || shrinkWrap,
        padding: locationPicker
            ? const EdgeInsets.fromLTRB(8, 4, 8, 12)
            : const EdgeInsets.fromLTRB(8, 0, 8, 8),
        itemCount: rows.length,
        itemBuilder: (context, index) => _node(context, rows[index]),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: nodes.map((node) => _node(context, node)).toList(),
    );
  }
}

class _ComposerField extends StatefulWidget {
  const _ComposerField({
    required this.inlineSearch,
    super.key,
    required this.node,
    required this.controller,
  });
  final bool inlineSearch;
  final Map<String, dynamic> node;
  final ConversationComposerController controller;
  @override
  State<_ComposerField> createState() => _ComposerFieldState();
}

class _ComposerFieldState extends State<_ComposerField> {
  late final text = TextEditingController(
    text: widget.node['value']?.toString() ?? '',
  );
  final focus = FocusNode();
  @override
  void didUpdateWidget(_ComposerField oldWidget) {
    super.didUpdateWidget(oldWidget);
    final value = widget.node['value']?.toString() ?? '';
    if (!focus.hasFocus && value != text.text) text.text = value;
  }

  @override
  void dispose() {
    text.dispose();
    focus.dispose();
    super.dispose();
  }

  void _setValue(String value) {
    widget.controller.act(
      'value',
      id: widget.node['id'].toString(),
      value: value,
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    if (widget.inlineSearch &&
        theme.platform == TargetPlatform.iOS &&
        widget.node['readOnly'] != true &&
        widget.node['secret'] != true) {
      return CupertinoSearchTextField(
        controller: text,
        focusNode: focus,
        autofocus: true,
        enabled: widget.node['disabled'] != true,
        autocorrect: false,
        placeholder: widget.node['label']?.toString(),
        itemSize: 16,
        backgroundColor: theme.colorScheme.surfaceContainerHigh,
        cursorColor: theme.colorScheme.primary,
        style: TextStyle(color: theme.colorScheme.onSurface, fontSize: 14),
        onChanged: _setValue,
        onSuffixTap: () {
          text.clear();
          _setValue('');
        },
      );
    }
    return Padding(
      padding: widget.inlineSearch
          ? EdgeInsets.zero
          : const EdgeInsets.symmetric(vertical: 6, horizontal: 8),
      child: TextField(
        autofocus: widget.inlineSearch,
        style: widget.inlineSearch ? const TextStyle(fontSize: 14) : null,
        controller: text,
        focusNode: focus,
        enabled: widget.node['disabled'] != true,
        readOnly: widget.node['readOnly'] == true,
        obscureText: widget.node['secret'] == true,
        maxLines: widget.node['multiline'] == true ? 4 : 1,
        textInputAction: widget.node['search'] == true
            ? TextInputAction.search
            : null,
        decoration: InputDecoration(
          hintText: widget.node['label']?.toString(),
          labelText: widget.node['search'] == true
              ? null
              : widget.node['label']?.toString(),
          isDense: widget.inlineSearch,
          prefixIcon: !widget.inlineSearch && widget.node['search'] == true
              ? const Icon(Icons.search_rounded, size: 20)
              : null,
          filled: !widget.inlineSearch,
          fillColor: Theme.of(
            context,
          ).colorScheme.surfaceContainerHighest.withValues(alpha: .5),
          contentPadding: widget.inlineSearch
              ? const EdgeInsets.symmetric(horizontal: 4, vertical: 4)
              : const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
          border: OutlineInputBorder(
            borderRadius: BorderRadius.circular(14),
            borderSide: BorderSide.none,
          ),
          enabledBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(14),
            borderSide: BorderSide.none,
          ),
          focusedBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(14),
            borderSide: BorderSide.none,
          ),
        ),
        onChanged: _setValue,
      ),
    );
  }
}

class _ComposerRange extends StatefulWidget {
  const _ComposerRange({
    super.key,
    required this.node,
    required this.controller,
  });
  final Map<String, dynamic> node;
  final ConversationComposerController controller;
  @override
  State<_ComposerRange> createState() => _ComposerRangeState();
}

class _ComposerRangeState extends State<_ComposerRange> {
  double? preview;
  @override
  Widget build(BuildContext context) {
    final node = widget.node;
    final min = (node['min'] as num?)?.toDouble() ?? 0;
    final max = (node['max'] as num?)?.toDouble() ?? min;
    final step = (node['step'] as num?)?.toDouble() ?? 1;
    final enabled = node['disabled'] != true && max > min && step > 0;
    final value = (preview ?? double.tryParse(node['value'].toString()) ?? min)
        .clamp(min, max);
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
          child: Text(
            '${node['label']} · ${node['valueLabel'] ?? ''}',
            style: const TextStyle(fontSize: 13),
          ),
        ),
        Slider(
          value: value,
          min: min,
          max: max,
          divisions: enabled
              ? ((max - min) / step).round().clamp(1, 1000)
              : null,
          onChanged: enabled ? (v) => setState(() => preview = v) : null,
          onChangeEnd: enabled
              ? (v) async {
                  await widget.controller.act(
                    'value',
                    id: node['id'].toString(),
                    value: v.toString(),
                  );
                  if (mounted) setState(() => preview = null);
                }
              : null,
        ),
      ],
    );
  }
}
