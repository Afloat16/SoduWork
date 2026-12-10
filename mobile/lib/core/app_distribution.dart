/// Distribution policy is explicit at build time, identical for reviewers and
/// employees. Enterprise accounts are provisioned by the organization.
const enterpriseOnly = bool.fromEnvironment('SODUWORK_ENTERPRISE_ONLY');
// Candidate wrappers derive this from the same pubspec used for native version
// metadata. A plain flutter run is clearly labelled as a development build.
const reportedAppVersion = String.fromEnvironment(
  'SODUWORK_APP_VERSION',
  defaultValue: 'dev',
);
const appVersion = reportedAppVersion == 'dev' ? '开发构建' : reportedAppVersion;
