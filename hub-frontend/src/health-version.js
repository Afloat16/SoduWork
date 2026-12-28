// Keep diagnostic revisions out of the everyday service status summary.
function versionText(value) {
  return String(value || '').trim().replace(/^v/i, '')
}

const release = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

export function healthReleaseLabel(value) {
  const raw = versionText(value)
  return release.test(raw) ? 'v' + raw : ''
}

export function healthVersionLabel(value, commit, buildLabel) {
  const raw = versionText(value)
  if (!raw) return ''
  if (!release.test(raw)) return buildLabel(raw.slice(0, 8))
  const revision = String(commit || '').trim()
  return `v${raw}${revision ? ` · ${buildLabel(revision.slice(0, 8))}` : ''}`
}
