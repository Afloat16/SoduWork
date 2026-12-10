import 'dart:convert';
import 'package:crypto/crypto.dart';

/// Only ranks of already visible rows are used; this is not a conversation catalog.
class DesktopSidebarOrder {
  final Map<String, int> projects;
  final Map<String, Map<String, int>> members;
  final Map<String, int> recent;
  DesktopSidebarOrder._(this.projects, this.members, this.recent);

  static String key(String id) => sha256.convert(utf8.encode(id)).toString();
  static DesktopSidebarOrder? parse(Object? raw) {
    if (raw is! Map || raw['projects'] is! List || raw['recent'] is! List) return null;
    final valid = RegExp(r'^[a-f0-9]{64}$');
    Map<String, int> ranks(List values) {
      final result = <String, int>{};
      for (final id in values.whereType<String>()) {
        if (valid.hasMatch(id)) result.putIfAbsent(id, () => result.length);
      }
      return result;
    }
    final projects = <String, int>{}, members = <String, Map<String, int>>{};
    for (final project in (raw['projects'] as List).whereType<Map>()) {
      final id = project['id'], items = project['items'];
      if (id is! String || !valid.hasMatch(id) || items is! List) continue;
      projects.putIfAbsent(id, () => projects.length);
      if (items.isNotEmpty) members[id] = ranks(items);
    }
    return DesktopSidebarOrder._(projects, members, ranks(raw['recent']));
  }

  List<T> sorted<T>(List<T> rows, Map<String, int>? ranks, Iterable<String> Function(T) aliases,
      {bool freshFirst = false}) {
    if (ranks == null || ranks.isEmpty || rows.length < 2) return rows;
    final scored = rows.indexed.map((pair) {
      int? rank;
      for (final alias in aliases(pair.$2)) {
        final value = ranks[key(alias)];
        if (value != null && (rank == null || value < rank)) rank = value;
      }
      return (rank ?? (freshFirst ? -1 : ranks.length), pair.$1, pair.$2);
    }).toList()..sort((a, b) {
      final compare = a.$1.compareTo(b.$1);
      return compare == 0 ? a.$2.compareTo(b.$2) : compare;
    });
    return [for (final row in scored) row.$3];
  }
}
