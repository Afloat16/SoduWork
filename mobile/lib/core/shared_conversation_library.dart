import 'package:crypto/crypto.dart';
import 'mobile_library.dart';
import 'shared_conversation_delivery.dart';
import 'soduwork_api.dart';

/// Verify a saved copy by content, not a shared title or filename. This reads
/// existing library services; it never saves a second copy during hydration.
class SharedConversationLibrary {
  final SoduWorkApi api;
  final void Function() check;
  SharedConversationLibrary(this.api, this.check);

  Future<Map<String, dynamic>> status(
    String taskId,
    String deliveryId,
    Map<String, dynamic> runner,
  ) async {
    final receipt = await api.taskDelivery(taskId);
    check();
    final delivery = receipt['delivery'];
    if (receipt['state'] != 'synced' ||
        delivery is! Map ||
        delivery['id'] != deliveryId) {
      throw const ApiFailure('成果已变化，请刷新后核对保存状态');
    }
    final files = delivery['files'];
    String? checksum =
        delivery['kind'] == 'file' && files is List && files.length == 1
        ? (files.single as Map)['sha256']?.toString()
        : null;
    final client = runner['clientId']?.toString() ?? '';
    var complete = true;
    for (final location in [
      if (client.isNotEmpty)
        LibraryLocation(clientId: client, storage: 'local', label: '电脑资料库'),
      const LibraryLocation(label: '服务器资料库'),
    ]) {
      try {
        final library = MobileLibrary(api, location, checkOwner: check);
        final result = await library.list(
          scope: 'all',
          query: delivery['filename']?.toString() ?? '',
        );
        for (final raw in (result['items'] as List? ?? []).whereType<Map>()) {
          final row = Map<String, dynamic>.from(raw);
          // The delivery receipt itself is automatically archived on Hub so
          // preview/download work. It is not a user-confirmed library copy.
          final extra = row['extra'];
          final receipt = extra is Map ? extra['soduWorkDelivery'] : null;
          if (!location.desktop &&
              (row['id'] == deliveryId ||
                  receipt is Map && receipt['identity'] == deliveryId)) {
            continue;
          }
          if (row['deletedAt'] != null ||
              row['filename'] != delivery['filename'] ||
              row['size'] != delivery['size']) {
            continue;
          }
          if (checksum == null ||
              !RegExp(r'^[a-fA-F0-9]{64}$').hasMatch(checksum)) {
            final original = await SharedConversationDelivery(
              api,
              check,
            ).download(taskId, deliveryId);
            checksum = sha256.convert(original.bytes).toString();
          }
          final saved = await library.read(row);
          check();
          if (sha256.convert(saved.bytes).toString() ==
              checksum.toLowerCase()) {
            return {'ok': true, 'saved': true, 'location': location.label};
          }
        }
      } on ApiFailure {
        check();
        complete = false;
      }
    }
    return {'ok': true, 'saved': false, 'verified': complete};
  }
}
