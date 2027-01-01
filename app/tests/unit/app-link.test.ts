import { describe, expect, it, vi } from 'vitest';
import { appLink, contactHref, lineBatchHref, lineConversationHref, mailApprovalHref, mailThreadHref, minutesHref, organizationHref, taskHref } from '../../src/client/appLink.js';

// リンクをコピー (2027-01-01): what is pasted in Discord opens the same thing for the person who follows it. The
// browser test (tests/e2e/copy-link.spec.ts) is not part of CI; this one is.

// The app's own reading of an address, from App.tsx (the tests are type-checked without JSX, so by its path).
const { parseHash } = await vi.importActual<{ parseHash: (hash: string) => Record<string, unknown> }>('../../src/client/App.tsx');

describe('the whole address of a screen', () => {
  it('is where the app is served, whatever page or screen it was copied on', () => {
    expect(appLink('#/all?thread=th_1', '/', 'https://app.example.org/#/all?filter=mine&thread=th_1')).toBe('https://app.example.org/#/all?thread=th_1');
    expect(appLink('#/all?thread=th_1', '/', 'https://app.example.org/login?x=1#/line')).toBe('https://app.example.org/#/all?thread=th_1');
  });

  it('keeps the folder the published demo is in', () => {
    expect(appLink('#/board?p=bb_1', './', 'https://pages.example.org/demo/index.html#/home')).toBe('https://pages.example.org/demo/#/board?p=bb_1');
  });
});

describe('the address of each thing', () => {
  it('opens that thing', () => {
    expect(parseHash(mailThreadHref('th_0123456789abcdef'))).toMatchObject({ view: 'mail', mailboxId: null, threadId: 'th_0123456789abcdef' });
    expect(parseHash(mailApprovalHref('ar_0123456789abcdef'))).toMatchObject({ view: 'mail', approval: 'ar_0123456789abcdef' });
    expect(parseHash(mailApprovalHref('cb_0123456789abcdef'))).toMatchObject({ view: 'mail', approval: 'cb_0123456789abcdef' });
    expect(parseHash(lineConversationHref('line-oa shop', 'lc_1'))).toMatchObject({ view: 'line', lineAccountId: 'line-oa shop', conversationId: 'lc_1' });
    expect(parseHash(lineBatchHref('official', 'cb_0123456789abcdef'))).toMatchObject({ view: 'line', lineAccountId: 'official', lineBatch: 'cb_0123456789abcdef' });
    expect(parseHash(taskHref('task-15'))).toMatchObject({ view: 'tasks', taskWorkspaceId: null, taskId: 'task-15' });
    expect(parseHash(contactHref('ct_0123456789abcdef'))).toMatchObject({ view: 'contacts', contactId: 'ct_0123456789abcdef' });
    expect(parseHash(minutesHref('mt_0123456789abcdef'))).toMatchObject({ view: 'bot', botSection: 'minutes', botJobId: 'mt_0123456789abcdef' });
    // The organization is read from the address by its own screen (OrganizationsPanel.tsx), not by the app's route.
    expect(parseHash(organizationHref('og_0123456789abcdef'))).toMatchObject({ view: 'contacts', contactId: null });
    expect(organizationHref('og_0123456789abcdef')).toBe('#/contacts?section=organizations&org=og_0123456789abcdef');
  });
});
