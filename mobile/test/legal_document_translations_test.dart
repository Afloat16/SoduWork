import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/core/legal_document_translations.dart';

void main() {
  final documents = [
    for (final key in ['terms', 'privacy'])
      for (final locale in ['zh-CN', 'en-US', 'ja-JP', 'ko-KR'])
        {
          'key': key,
          'version': '1',
          'locale': locale,
          'defaultLocale': locale == 'zh-CN',
        },
  ];

  test('translations stay in their own kind and version', () {
    final groups = groupLegalTranslations([
      ...documents,
      {'key': 'terms', 'version': '2', 'locale': 'en-US'},
      {'title': 'Legacy file', 'version': '0'},
    ]);
    expect(groups, hasLength(4));
    expect(groups[('terms', '1')], hasLength(4));
    expect(groups[('privacy', '1')], hasLength(4));
    expect(groups[('terms', '2')]!.single['locale'], 'en-US');
    expect(groups[('Legacy file', '0')], hasLength(1));
  });

  test('explicit selection wins over the app language and Hub default', () {
    final rows = groupLegalTranslations(documents)[('terms', '1')]!;
    expect(preferredLegalTranslation(rows, 'en-US')['locale'], 'en-US');
    expect(preferredLegalTranslation(rows, 'en-GB')['locale'], 'en-US');
    expect(preferredLegalTranslation(rows, 'fr-FR')['locale'], 'zh-CN');
    expect(
      preferredLegalTranslation(
        rows,
        'zh-CN',
        selectedLocale: 'ko-KR',
      )['locale'],
      'ko-KR',
    );
    expect(
      preferredLegalTranslation(
        rows,
        'en-US',
        selectedLocale: 'missing',
      )['locale'],
      'en-US',
    );
  });
}
