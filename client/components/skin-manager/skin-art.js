/* Theme previews use the original rich illustrations. The animated companion
   keeps its native pet renderer and remains in the separate companion picker. */
const SkinArt = (() => {
  const cutouts = new Set(['bear-vivid', 'box-biz', 'diamond-ice', 'bear-ruby', 'jade-orb']);
  const featured = new Set(['soduwork-logo', ...cutouts, 'soduwork-signature']);

  function source(id, kind) {
    if (kind === 'pet') {
      if (!cutouts.has(id)) return '';
    } else if (!featured.has(id) || (kind !== 'card' && kind !== 'hero')) {
      return '';
    }
    if (id === 'soduwork-signature') {
      return 'components/skin-manager/previews/featured/' + id + '-' + kind + '.png';
    }
    const suffix = kind === 'pet' ? '-pet' : '-' + kind;
    return 'components/skin-manager/previews/featured/' + id + suffix + '.png';
  }

  return { source };
})();
