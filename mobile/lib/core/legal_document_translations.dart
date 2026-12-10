typedef LegalDocument = Map<String, dynamic>;

String legalDocumentLocale(LegalDocument row) =>
    (row['locale'] ?? row['language'] ?? '').toString();

Map<(String, String), List<LegalDocument>> groupLegalTranslations(
  Iterable<LegalDocument> documents,
) {
  final groups = <(String, String), List<LegalDocument>>{};
  for (final row in documents) {
    final kind = (row['key'] ?? row['title'] ?? '').toString();
    final version = (row['version'] ?? '').toString();
    (groups[(kind, version)] ??= []).add(row);
  }
  return groups;
}

/// Match the app language before falling back to the Hub's default document.
LegalDocument preferredLegalTranslation(
  List<LegalDocument> rows,
  String appLocale, {
  String? selectedLocale,
}) {
  for (final locale in [selectedLocale, appLocale]) {
    if (locale == null) continue;
    for (final row in rows) {
      if (legalDocumentLocale(row) == locale) return row;
    }
  }
  final language = appLocale.split('-').first;
  for (final row in rows) {
    if (legalDocumentLocale(row).split('-').first == language) return row;
  }
  return rows.firstWhere(
    (row) => row['defaultLocale'] == true,
    orElse: () => rows.first,
  );
}
