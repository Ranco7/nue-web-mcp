import { fetchDirect } from './reader-registry.mjs';
import { interstitialReason } from './reader-quality.mjs';
import { findPassages } from './passages.mjs';
import { oneLine } from './util.mjs';

/** Resolve an explicit request for one unversioned CLI reference. */
export function commandReference(query) {
  if (/\bv\d{1,3}\b|\b(?:version|edition)\s+\d+\b/iu.test(query)) return;
  if (/(?:^|\s)-?site:|\b(?:avoid|exclude|excluding|without|not)\s+(?:(?:the|official)\s+)*(?:git|npm)\b/iu.test(query)) return;
  const matches = [...query.matchAll(/\b(git|npm)\s+([a-z][a-z0-9-]{1,35})\b/giu)];
  if (matches.length !== 1) return;
  const [, program, subcommand] = matches[0].map(value => value.toLowerCase());
  if (['documentation', 'docs', 'official', 'manual', 'reference'].includes(subcommand)) return;
  const command = program + '-' + subcommand;
  const origin = program === 'git' ? 'https://git-scm.com' : 'https://docs.npmjs.com';
  const path = program === 'git' ? '/docs/' + command : '/cli/v12/commands/' + command + '/';
  const matchesUrl = url => {
    const parsed = new URL(url);
    if (parsed.origin !== origin || parsed.search || parsed.username || parsed.password) return false;
    const pathname = parsed.pathname.replace(/\/$/u, '');
    return program === 'git'
      ? pathname === path || pathname === path + '.html'
      : /^\/cli\/(?:v\d+\/)?commands\/[^/]+$/u.test(pathname) && pathname.split('/').at(-1) === command;
  };
  return { url: origin + path, command, matchesUrl };
}

export async function readCommandReference(target, query, dispatcher, signal) {
  const page = await fetchDirect(target.url, signal, true, false, dispatcher, {
    inScope: url => target.matchesUrl(url.href),
  });
  const name = target.command;
  if (!new RegExp('^' + name + '\\b|^Git\\s+-\\s+' + name + '\\s+Documentation$', 'iu').test(page.title) ||
      !page.semantic || interstitialReason(page.text, page.title)) return;
  const passage = findPassages(page.text, query, true)[0];
  return {
    id: page.finalUrl,
    url: page.finalUrl,
    title: page.title,
    snippet: oneLine(passage?.text ?? page.text, 420),
    sourceRank: 1,
  };
}
