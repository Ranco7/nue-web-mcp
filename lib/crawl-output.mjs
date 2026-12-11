import { resultSize } from './output-measure.mjs';

/** Opt-in list of exact addresses omitted from this call's archived crawl preview. */
export function fitArchivedCrawlPageUrls(view, original, args) {
  const cursor = view.continuation;
  // The local crawl is packed without a pre-existing cursor. This new
  // JSON handle points to the complete ordinary result staged by the packer.
  if (original.engine !== 'local' || original.continuation ||
      cursor?.tool !== 'nue_mcp_read_output' || cursor.format !== 'json' || cursor.offset !== 0)
    return view;

  const shown = view.results, saved = original.results;
  if (!shown.length || shown.length >= saved.length ||
      shown.some((row, i) => row.url !== saved[i].url))
    return view;

  const archivedPageUrls = [];
  const enriched = { ...view, archivedPageUrls };
  for (let i = shown.length; i < saved.length; i++) {
    const { url, finalUrl, text, error } = saved[i];
    if (error !== undefined || !text?.trim() || !finalUrl) break;
    archivedPageUrls.push({ url, ...(finalUrl !== url && { finalUrl }) });
    if (resultSize(enriched, args)) continue;
    archivedPageUrls.pop();
    break;
  }
  return archivedPageUrls.length ? enriched : view;
}
