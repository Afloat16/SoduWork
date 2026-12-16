/* The picker uses text-free illustrations. The logo and animated companion
   keep their native pet renderers. Only known built-ins have local artwork. */
const SkinArt = (() => {
  const cutouts = new Set(['bear-vivid', 'box-biz', 'diamond-ice', 'bear-ruby', 'jade-orb']);
  const featured = new Set(['soduwork-logo', ...cutouts, 'soduwork-signature']);

  function source(id, kind) {
    if (kind === 'pet') {
      if (!cutouts.has(id)) return '';
    } else if (!featured.has(id) || (kind !== 'card' && kind !== 'hero')) {
      return '';
    }
    return 'components/skin-manager/previews/featured/' + id + '-' + kind + '.png';
  }

  return { source };
})();
