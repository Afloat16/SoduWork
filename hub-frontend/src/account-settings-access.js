// Moving the login policy must preserve the former execution-network entry check.
export function accountSettingsAccess(can) {
  return {
    login: can('client.view') && can('client.assign'),
    mail: can('identity.manage'),
  }
}

export function canOpenAccountSettings(can) {
  const { login, mail } = accountSettingsAccess(can)
  return login || mail
}
