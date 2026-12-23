// The embed snippet offered on the Share tab. It is pasted into someone else's page, so the address and the
// title are escaped for a double-quoted HTML attribute. The admin shows it only as the value of a read-only
// input, never as HTML.
const attr = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const embedSnippet = (url, title) =>
  `<iframe src="${attr(url)}" title="${attr(title)}" width="100%" height="720" style="border:0" loading="lazy"></iframe>`;
