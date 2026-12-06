// 年のサイトの管理 on the Webサイト tab (2026-12-05). Everything about the years' sites (editions) is done on the editor's
// own screen 「年のサイト」 (WebGenEngine's editions.html): making, setting up, switching and taking off since 2026-12-07
// (docs/site-editor.md §1.1), and each one's theme and data types too since WebGenEngine de0d431 (its theme.html and
// types.html, opened from the rows of that screen). The tab is only the way in to it; this file reads, from the list of
// editions, whether the editor's server has it at all. Nothing here talks to a server.

/**
 * Whether the editor's server has the ways of managing editions (v1 §3, WebGenEngine #67): its list says `switching`.
 * One before them (8043c0d) has no screen of the editions to open.
 */
export function siteEditionsManageable(answer: unknown): boolean {
  return !!answer && typeof answer === 'object' && typeof (answer as { switching?: unknown }).switching === 'boolean';
}
