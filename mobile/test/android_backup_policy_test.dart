import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:xml/xml.dart';

void main() {
  test(
    'Android excludes device identity and private data from cloud and device transfer',
    () {
      const root = 'android/app/src/main/';
      final app = XmlDocument.parse(
        File('${root}AndroidManifest.xml').readAsStringSync(),
      ).findAllElements('application').single;
      expect(app.getAttribute('android:allowBackup'), 'false');
      expect(
        app.getAttribute('android:fullBackupContent'),
        '@xml/backup_rules',
      );
      expect(
        app.getAttribute('android:dataExtractionRules'),
        '@xml/data_extraction_rules',
      );
      final legacy = XmlDocument.parse(
        File('${root}res/xml/backup_rules.xml').readAsStringSync(),
      );
      final modern = XmlDocument.parse(
        File('${root}res/xml/data_extraction_rules.xml').readAsStringSync(),
      );
      for (final rules in [
        legacy.rootElement,
        modern.findAllElements('cloud-backup').single,
        modern.findAllElements('device-transfer').single,
      ]) {
        expect(rules.findAllElements('include'), isEmpty);
        final excluded = {
          for (final row in rules.findAllElements('exclude'))
            row.getAttribute('domain'): row.getAttribute('path'),
        };
        for (final domain in const [
          'root',
          'file',
          'database',
          'sharedpref',
          'external',
          'device_root',
          'device_file',
          'device_database',
          'device_sharedpref',
        ]) {
          expect(excluded[domain], '.', reason: '${rules.name.local}: $domain');
        }
      }
    },
  );
}
