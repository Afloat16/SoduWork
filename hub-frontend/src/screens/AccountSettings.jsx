import React from 'react'
import { can } from '../api.js'
import { accountSettingsAccess } from '../account-settings-access.js'
import { translateText as tx, useLocale } from '../i18n.js'
import { Icon } from '../ui.jsx'
import ClientAccessPolicy from './ClientAccessPolicy.jsx'
import MailSettings from './MailSettings.jsx'

export default function AccountSettings() {
  useLocale()
  const { login, mail } = accountSettingsAccess(can)
  return <div className="account-settings">
    {login && <div className="account-login">
      {mail && <header className="mail-section-head"><h3><Icon name="shield" />{tx('登录策略')}</h3></header>}
      <ClientAccessPolicy />
    </div>}
    {mail && <MailSettings />}
  </div>
}
