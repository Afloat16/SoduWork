import 'package:flutter/material.dart';
import '../models/work_capability.dart';
import '../state/mobile_state.dart';
import 'mobile_display_preferences.dart';

/// Select from the same Hub directory used by the shared requirement editor.
Future<WorkCapability?> pickRequirementRecipient(
  BuildContext context,
  MobileState state,
  WorkCapability? selected, {
  bool editing = false,
  WorkCapability? original,
}) {
  final owner = state.identityRevision;
  var directory = state.teammates();
  String search = '';
  return showModalBottomSheet<WorkCapability>(
    context: context,
    useSafeArea: true,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (sheet) => ListenableBuilder(
      listenable: state,
      builder: (context, content) => state.identityRevision == owner
          ? content!
          : SafeArea(
              child: ListTile(
                title: Text(mobileText(context, '账号或会话已变化，请重新选择。')),
                trailing: CloseButton(onPressed: () => Navigator.pop(context)),
              ),
            ),
      child: Padding(
        padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(sheet).bottom),
        child: FractionallySizedBox(
          heightFactor: .65,
          child: StatefulBuilder(
            builder: (context, redraw) {
              void pick(WorkCapability person) {
                if (owner == state.identityRevision) {
                  Navigator.pop(context, person);
                }
              }

              String tr(String value) => mobileText(context, value);
              final emptyLabel = editing ? '未指派' : '自己';
              return Column(
                children: [
                  Text(
                    tr('选择负责人'),
                    style: Theme.of(context).textTheme.titleMedium,
                  ),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(16, 10, 16, 4),
                    child: TextField(
                      decoration: InputDecoration(
                        hintText: tr('搜索同事'),
                        prefixIcon: const Icon(Icons.search),
                      ),
                      onChanged: (v) =>
                          redraw(() => search = v.trim().toLowerCase()),
                    ),
                  ),
                  if (search.isEmpty)
                    ListTile(
                      title: Text(tr(emptyLabel)),
                      selected: selected == null,
                      onTap: () => pick(
                        WorkCapability(
                          kind: WorkCapabilityKind.teammate,
                          id: '',
                          label: emptyLabel,
                        ),
                      ),
                    ),
                  Expanded(
                    child: FutureBuilder<List<Map<String, dynamic>>>(
                      future: directory,
                      builder: (context, snapshot) {
                        if (snapshot.hasError) {
                          return Center(
                            child: TextButton(
                              onPressed: () =>
                                  redraw(() => directory = state.teammates()),
                              child: Text(tr('加载失败，点击重试')),
                            ),
                          );
                        }
                        if (!snapshot.hasData) {
                          return const Center(
                            child: CircularProgressIndicator(),
                          );
                        }
                        final byId = <String, WorkCapability>{};
                        for (final row in snapshot.requireData) {
                          final person = WorkCapability.teammate(row);
                          if (person.id.isNotEmpty) {
                            byId.putIfAbsent(person.id, () => person);
                          }
                        }
                        final people =
                            [
                                  if (original != null &&
                                      !byId.containsKey(original.id))
                                    original,
                                  ...byId.values,
                                ]
                                .where(
                                  (p) => ('${p.label} ${p.description}')
                                      .toLowerCase()
                                      .contains(search),
                                )
                                .toList();
                        if (people.isEmpty) {
                          return Center(child: Text(tr('暂无匹配的同事')));
                        }
                        return ListView.builder(
                          itemCount: people.length,
                          itemBuilder: (context, i) {
                            final p = people[i];
                            // Editing ownership does not dispatch to a device.
                            final enabled = editing || p.enabled;
                            final detail = enabled ? p.description : p.reason;
                            return ListTile(
                              title: Text(p.label),
                              subtitle: detail.isEmpty ? null : Text(detail),
                              selected: p.id == selected?.id,
                              enabled: enabled,
                              onTap: enabled ? () => pick(p) : null,
                            );
                          },
                        );
                      },
                    ),
                  ),
                ],
              );
            },
          ),
        ),
      ),
    ),
  );
}
