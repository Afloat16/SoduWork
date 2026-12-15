'use strict';

const { messageTitle } = require('../pi-session/history-state');
const directoryLabels = new Set(['云端会话', '电脑会话', '会话', 'Cloud conversation']);
const isDirectoryLabel = value => directoryLabels.has(value);

function directoryTitle(row, previous) {
  const title = String(row.title || '云端会话').slice(0, 200);
  if (row.titleFromContent !== true || row.conversationReview)
    return { title, titleFromContent: false, firstUserTitleRead: false };
  // Older clients saved directory labels without their provenance, including
  // receipts subsequently marked false. A verified literal label is a real title.
  if (previous?.firstUserTitleRead)
    return { title: previous.titleFromContent ? title : previous.title,
      titleFromContent: previous.titleFromContent === true, firstUserTitleRead: true };
  if (previous?.title && !previous.titleFromContent &&
      ((previous.title !== title && !isDirectoryLabel(previous.title)) || previous.conversationReview))
    return { title: previous.title, titleFromContent: false };
  const created = previous?.cloudStart?.options?.title;
  if (created) return { title: created, titleFromContent: false };
  return { title, titleFromContent: true };
}

function pageTitle(record, items) {
  if (!record?.titleFromContent || record.firstUserTitleRead || !Array.isArray(items)) return null;
  const [first] = items.filter(item => item?.kind === 'user').sort((a, b) => Number(a.seq) - Number(b.seq));
  if (!first) return null;
  const title = messageTitle({ messages: [{ role: 'user', text: first.full || first.text }] });
  return { title: title || record.title, titleFromContent: !title, firstUserTitleRead: true };
}

module.exports = { directoryTitle, isDirectoryLabel, pageTitle };
