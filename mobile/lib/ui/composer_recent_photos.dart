import 'package:flutter/material.dart';

import 'conversation_composer_controller.dart';
import 'conversation_composer_icon.dart';
import 'mobile_display_preferences.dart';

class ComposerRecentPhotos extends StatelessWidget {
  const ComposerRecentPhotos({
    super.key,
    required this.controller,
    required this.onPicked,
    required this.columns,
  });

  final ConversationComposerController controller;
  final VoidCallback onPicked;
  final int columns;

  @override
  Widget build(BuildContext context) {
    final photos = ConversationComposerController.rows(
      controller.view?['recentPhotos'],
    );
    if (photos.isEmpty) return const SizedBox.shrink();
    final colors = Theme.of(context).colorScheme;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(2, 8, 2, 5),
          child: Text(
            mobileText(context, '最近使用'),
            style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
          ),
        ),
        GridView.builder(
          primary: false,
          shrinkWrap: true,
          physics: const NeverScrollableScrollPhysics(),
          key: const ValueKey('composer-recent-photos'),
          gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
            crossAxisCount: columns,
            crossAxisSpacing: 5,
            mainAxisSpacing: 5,
          ),
          itemCount: photos.length,
          itemBuilder: (context, i) {
            final row = photos[i];
            return Semantics(
              button: true,
              label: row['label']?.toString(),
              child: SizedBox.square(
                dimension: 66,
                child: Material(
                  color: colors.surfaceContainerLow,
                  clipBehavior: Clip.antiAlias,
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(8),
                    side: BorderSide(color: colors.outlineVariant),
                  ),
                  child: InkWell(
                    onTap: () {
                      controller.act('quick', id: row['id'] as String);
                      onPicked();
                    },
                    child: composerLocalThumbnail(
                      row['thumbnail'],
                      Icon(
                        Icons.photo_outlined,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ),
                ),
              ),
            );
          },
        ),
      ],
    );
  }
}
