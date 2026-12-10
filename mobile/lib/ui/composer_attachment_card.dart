import 'package:flutter/material.dart';
import 'conversation_composer_controller.dart';
import 'conversation_composer_icon.dart';
import 'mobile_display_preferences.dart';

class ComposerAttachmentCard extends StatelessWidget {
  const ComposerAttachmentCard({
    super.key,
    required this.node,
    required this.controller,
  });

  final Map<String, dynamic> node;
  final ConversationComposerController controller;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final image = node['icon'] == 'photo';
    final title = node['title']?.toString() ?? '';
    final subtitle = node['subtitle']?.toString() ?? '';
    final remove = ConversationComposerController.rows(
      node['children'],
    ).firstOrNull;
    final caption = Text(
      title,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: TextStyle(
        fontSize: 12,
        fontWeight: FontWeight.w600,
        color: image ? Colors.white : colors.onSurface,
      ),
    );
    final open = node['editable'] == true && node['disabled'] != true
        ? () => controller.act('click', id: node['id'].toString())
        : null;
    return SizedBox(
      width: image ? 98 : 184,
      height: 64,
      child: Material(
        color: colors.surfaceContainerLow,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(12),
          side: BorderSide(color: colors.outlineVariant.withValues(alpha: .65)),
        ),
        clipBehavior: Clip.antiAlias,
        child: Stack(
          fit: StackFit.expand,
          children: [
            Tooltip(
              message: title,
              excludeFromSemantics: true,
              child: InkWell(
                onTap: open,
                child: image
                    ? Stack(
                        fit: StackFit.expand,
                        children: [
                          composerLocalThumbnail(
                            node['thumbnail'],
                            Icon(
                              Icons.image_outlined,
                              size: 25,
                              color: colors.onSurfaceVariant,
                            ),
                          ),
                          Align(
                            alignment: Alignment.bottomCenter,
                            child: Container(
                              width: double.infinity,
                              color: Colors.black.withValues(alpha: .64),
                              padding: const EdgeInsets.symmetric(
                                horizontal: 6,
                                vertical: 1,
                              ),
                              child: caption,
                            ),
                          ),
                        ],
                      )
                    : Padding(
                        padding: EdgeInsetsDirectional.only(
                          start: 10,
                          end: remove == null ? 8 : 34,
                        ),
                        child: Row(
                          children: [
                            Icon(
                              Icons.insert_drive_file_outlined,
                              size: 24,
                              color: colors.primary,
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Column(
                                mainAxisAlignment: MainAxisAlignment.center,
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  caption,
                                  if (subtitle.isNotEmpty)
                                    Text(
                                      subtitle,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: TextStyle(
                                        fontSize: 11,
                                        color: colors.onSurfaceVariant,
                                      ),
                                    ),
                                ],
                              ),
                            ),
                          ],
                        ),
                      ),
              ),
            ),
            if (remove != null)
              Align(
                alignment: AlignmentDirectional.topEnd,
                child: IconButton(
                  key: ValueKey('composer-remove-${remove['id']}'),
                  tooltip:
                      remove['label']?.toString() ??
                      mobileText(context, '移除选择'),
                  onPressed: remove['disabled'] == true
                      ? null
                      : () => controller.act(
                          'click',
                          id: remove['id'].toString(),
                        ),
                  style: IconButton.styleFrom(
                    minimumSize: const Size.square(44),
                    maximumSize: const Size.square(44),
                    padding: const EdgeInsetsDirectional.only(top: 4, end: 4),
                    alignment: AlignmentDirectional.topEnd,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                  icon: DecoratedBox(
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: colors.surface,
                    ),
                    child: Icon(
                      Icons.close_rounded,
                      size: 19,
                      color: colors.onSurfaceVariant,
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}
