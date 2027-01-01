// The addresses people paste elsewhere (a Discord channel, a mail; 2027-01-01). A screen's own address is its hash
// (`#/all?thread=…`, App.tsx); in front of it goes where this app is served, not the path the page happens to be on.
// An address opens nothing by itself: who follows it signs in, and the server answers only what they may read.

/**
 * The whole address of a screen: its hash, where the app is served (`base`, Vite's BASE_URL: `/`, or `./` for the
 * published demo in its folder) and the page it is copied on.
 */
export function appLink(hash: string, base: string, page: string): string {
  const url = new URL(base, page);
  url.hash = hash;
  return url.href;
}

/** A mail thread, in the list of every mailbox the reader has: the same address the notifications and the decisions use. */
export const mailThreadHref = (threadId: string) => `#/all?thread=${encodeURIComponent(threadId)}`;
/** A mail that waits for an approval or its time (`ar_…`), or one 差し込み送信 (`cb_…`). */
export const mailApprovalHref = (id: string) => `#/all?approval=${encodeURIComponent(id)}`;
export const lineConversationHref = (accountId: string, conversationId: string) => `#/line/${encodeURIComponent(accountId)}?conv=${encodeURIComponent(conversationId)}`;
export const lineBatchHref = (accountId: string, batchId: string) => `#/line/${encodeURIComponent(accountId)}?broadcast=${encodeURIComponent(batchId)}`;
export const taskHref = (taskId: string) => `#/tasks?task=${encodeURIComponent(taskId)}`;
export const contactHref = (contactId: string) => `#/contacts?c=${encodeURIComponent(contactId)}`;
export const organizationHref = (organizationId: string) => `#/contacts?section=organizations&org=${encodeURIComponent(organizationId)}`;
export const minutesHref = (meetingId: string) => `#/bot/minutes?job=${encodeURIComponent(meetingId)}`;
