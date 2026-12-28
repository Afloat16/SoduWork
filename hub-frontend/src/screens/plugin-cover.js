import { translateText as tx } from '../i18n.js'

// Older detail responses list submissions newest first. Ignore the selected history
// entry, which may be pending review or already revoked.
export function recommendationTarget(plugin) {
  const approved = [plugin.latestVersion, ...(plugin.versions || [])]
    .find(version => version?.trustState === 'approved' && version.enabled === true)
  return {
    isApp: (plugin.recommendationKind ?? approved?.manifest?.template) === 'app',
    manifestCover: 'recommendationCoverUrl' in plugin ? plugin.recommendationCoverUrl : approved?.manifest?.coverUrl,
  }
}

// A stored snapshot takes precedence over manifest artwork, even when the upload has no URL.
export function initialCover(policy, manifestCover = '') {
  const image = policy?.coverImage || ''
  const source = policy?.coverUrl || (image ? '' : manifestCover)
  const url = typeof source === 'string' ? source.trim() : ''
  return { image, url, status: image ? 'ready' : url ? 'loading' : 'empty', dirty: false }
}

export function canSaveCover(cover, featured) {
  if (featured) return cover.status === 'ready'
  return !cover.dirty || cover.status === 'ready' || cover.status === 'empty'
}

export function coverPatch(cover) {
  // Omitting both keys preserves the snapshot. An explicit empty URL removes it.
  if (cover.upload) return { coverUpload: cover.upload }
  if (cover.dirty || cover.validated) {
    const coverUrl = cover.url.trim()
    return { coverUrl, ...(coverUrl && cover.validated && cover.coverDigest ? { coverDigest: cover.coverDigest } : {}) }
  }
  return {}
}

export function rejectChangedLink(error, cover, setCover) {
  if (!cover.coverDigest || error.message !== '链接中的图片已变化，请重新预览后保存') return false
  setCover({ url: cover.url, dirty: true, status: 'error', error: tx('链接中的图片已变化，请重新预览后保存') })
  return true
}
