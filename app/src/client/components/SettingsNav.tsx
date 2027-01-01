import { useEffect, useId, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { HelpText, useHelp } from './Help';
import { findParts } from './settingsSearch';
import type { SettingsSection } from './settingsSections';
import './settings-nav.css';

/**
 * The list of the settings (2026-11-06; in five groups that fold, with a search, since 2027-01-01). A master
 * administrator has 32 parts, a list of 1,500px on a PC and 2,000px on a phone: the groups of an administrator fold,
 * and start with one open, that of the part opened (自分の設定 with none). A member without administration has about ten
 * parts: nothing folds and there is no search (../docs/ui-guidelines.md §6).
 */

export type SettingsGroup = 'self' | 'grants' | 'members' | 'ops' | 'system';
const GROUPS: readonly { key: SettingsGroup; label: string }[] = [
  { key: 'self', label: '自分の設定' },
  { key: 'grants', label: '権限' },
  { key: 'members', label: '委員とログイン' },
  { key: 'ops', label: '運営と連携' },
  { key: 'system', label: 'システム' },
];

export interface NavPart {
  key: SettingsSection;
  group: SettingsGroup;
  label: string;
  /** What the part is for (settingsHelp.ts), opened with the ? beside it and read by the search. */
  help?: string;
}

// The groups a person opened or closed by hand, kept only in this browser as the theme is (theme.ts). A group opened
// because a link led into it is not kept: kept, every group would be open again after a few weeks.
const FOLDS_KEY = 'iyakusai.settings-groups';
type Folds = Partial<Record<SettingsGroup, boolean>>;

function storedFolds(): Folds {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(FOLDS_KEY) ?? '{}');
    if (typeof value !== 'object' || value === null) return {};
    return Object.fromEntries(GROUPS.map(({ key }) => [key, (value as Record<string, unknown>)[key]] as const).filter(([, open]) => typeof open === 'boolean')) as Folds;
  } catch {
    return {};
  }
}

function storeFold(key: SettingsGroup, open: boolean): void {
  try {
    localStorage.setItem(FOLDS_KEY, JSON.stringify({ ...storedFolds(), [key]: open }));
  } catch {
    // Not kept; it lasts while the settings are on the screen.
  }
}

/**
 * Brings a part of the list into view, moving as little as it can. On a PC the list scrolls by itself and the page (the
 * part on the right) stays where it is; the end of the list may be below the window (headRoom.ts). On a phone the page
 * is what scrolls.
 */
function reveal(nav: HTMLElement | null, target: HTMLElement | null | undefined): void {
  if (!nav || !target || target.offsetParent === null) return;
  if (getComputedStyle(nav).overflowY !== 'auto') {
    target.scrollIntoView({ block: 'nearest' });
    return;
  }
  const { top, bottom: end } = nav.getBoundingClientRect();
  const bottom = Math.min(end, document.documentElement.clientHeight);
  const at = target.getBoundingClientRect();
  if (at.top < top || at.height > bottom - top) nav.scrollTop -= top - at.top + 8;
  else if (at.bottom > bottom) nav.scrollTop += at.bottom - bottom + 8;
}

export function SettingsNav({ navRef, parts, current, section, folding, onSelect }: {
  navRef: RefObject<HTMLElement | null>;
  /** The parts listed now, in the order of the list. */
  parts: readonly NavPart[];
  /** The part on the screen; null on a phone showing the list. */
  current: SettingsSection | null;
  /** The part of the address and its group: its group opens. Null with no part in the address. */
  section: { key: SettingsSection; group: SettingsGroup } | null;
  /** The groups fold and the list can be searched (access administrators). */
  folding: boolean;
  onSelect: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const [open, setOpen] = useState<ReadonlySet<SettingsGroup>>(() => {
    const kept = storedFolds();
    const first = section?.group ?? 'self';
    return new Set(GROUPS.map((g) => g.key).filter((key) => kept[key] ?? key === first));
  });
  // A part opened from a link, a notice or the search is never hidden in a closed group; closing the group afterwards
  // is respected until another part is opened. With none in the address (or one this server does not have) a PC shows
  // アカウント: its group opens too, unless the person closed it.
  const [followed, setFollowed] = useState<SettingsSection | null>(null);
  const key = section?.key ?? current;
  if (key !== followed) {
    setFollowed(key);
    const group = section?.group ?? (current && storedFolds().self !== false ? 'self' : null);
    if (group && !open.has(group)) setOpen(new Set([...open, group]));
  }

  // A group opened low in the list shows its items instead of opening them below the screen.
  const justOpened = useRef<SettingsGroup | null>(null);
  useEffect(() => {
    const group = justOpened.current;
    justOpened.current = null;
    if (group) reveal(navRef.current, navRef.current?.querySelector<HTMLElement>(`[data-group="${group}"]`));
  }, [open, navRef]);
  function toggle(group: SettingsGroup) {
    const next = !open.has(group);
    storeFold(group, next);
    justOpened.current = next ? group : null;
    setOpen((was) => {
      const now = new Set(was);
      if (next) now.add(group);
      else now.delete(group);
      return now;
    });
  }

  const searchId = useId();
  const [query, setQuery] = useState('');
  const found = folding ? findParts(parts, query, (group) => GROUPS.find((g) => g.key === group)!.label) : null;
  const searching = found !== null;

  // On a PC the list scrolls by itself: a part opened from outside the list is brought into the part of it seen, and
  // stays there while the servers' answers still add items above it. One chosen in the search has the focus again in the
  // list (a phone shows the part instead, and SettingsView.tsx moves the focus there).
  const picked = useRef<string | null>(null);
  const count = parts.length;
  useEffect(() => {
    if (!key || searching) return;
    const link = navRef.current?.querySelector<HTMLElement>(`a[data-part="${key}"]`);
    if (picked.current === key) {
      picked.current = null;
      link?.focus({ preventScroll: true });
    }
    reveal(navRef.current, link);
  }, [key, count, searching, navRef]);

  const search = (text: string) => {
    setQuery(text);
    // The results start under the search, wherever the list was scrolled to.
    if (navRef.current) navRef.current.scrollTop = 0;
  };
  // The list comes back once a part is chosen, with its group open: it shows where the part is for the next time.
  const choose = (event: MouseEvent<HTMLAnchorElement>) => {
    onSelect(event);
    if (!searching || !event.defaultPrevented) return; // Ctrl and a click: another window opens it
    const part = parts.find((p) => p.key === event.currentTarget.dataset.part);
    if (!part) return;
    picked.current = part.key;
    setQuery('');
    setOpen((was) => (was.has(part.group) ? was : new Set([...was, part.group])));
  };
  const items = (list: readonly NavPart[]) => list.map((p) => <NavItem key={p.key} part={p} current={p.key === current} onSelect={choose} />);

  return (
    <nav ref={navRef} className={`settings-nav${folding ? ' folding' : ''}`} aria-label="設定の項目">
      {folding && (
        <div className="settings-search">
          <label htmlFor={searchId}>設定を検索</label>
          <input id={searchId} type="search" value={query} onChange={(e) => search(e.target.value)} autoComplete="off" data-testid="settings-search" />
        </div>
      )}
      {found && (
        <p className={found.count > 0 ? 'sr-only' : 'settings-search-none'} role="status" data-testid="settings-search-status">
          {found.count > 0 ? `${found.count} 件の項目が見つかりました。` : `「${query.trim()}」に当てはまる項目はありません。`}
        </p>
      )}
      {GROUPS.map((group) => {
        const list = (found ? found.byName : parts).filter((p) => p.group === group.key);
        if (list.length === 0) return null;
        const folds = folding && !found;
        const shown = !folds || open.has(group.key);
        const listId = `settings-group-list-${group.key}`;
        return (
          <div key={group.key} className="settings-nav-group" data-group={group.key}>
            <p className="settings-nav-heading" id={`settings-group-${group.key}`}>
              {folds ? (
                <button
                  type="button"
                  className={list.some((p) => p.key === current) && !shown ? 'holds-current' : undefined}
                  aria-expanded={shown}
                  aria-controls={listId}
                  onClick={() => toggle(group.key)}
                  data-testid={`settings-group-${group.key}`}
                >
                  <span>{group.label}</span>
                  {/* On a phone only: what a closed group holds (the row is wide enough there). */}
                  {!shown && (
                    <span className="settings-nav-names" aria-hidden="true">
                      {list.map((p) => p.label).join('、')}
                    </span>
                  )}
                  <svg className="settings-nav-chevron" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="m6 9 6 6 6-6" />
                  </svg>
                </button>
              ) : (
                group.label
              )}
            </p>
            {/* Closed, the items stay in the page (hidden): a part that is not listed can be told from one in a closed group. */}
            <ul id={listId} aria-labelledby={`settings-group-${group.key}`} hidden={!shown}>
              {items(list)}
            </ul>
          </div>
        );
      })}
      {found && found.byHelp.length > 0 && (
        <div className="settings-nav-group">
          <p className="settings-nav-heading" id="settings-group-help">
            説明に「{query.trim()}」を含む項目
          </p>
          <ul aria-labelledby="settings-group-help">{items(found.byHelp)}</ul>
        </div>
      )}
    </nav>
  );
}

/**
 * One item of the list, with a ? that opens what the part is for under it (2026-12-04), so a name like 当日の欄 or
 * 権限設定者 can be understood before opening it (on a phone, opening and coming back is two taps and a change of
 * screen). The ? and its text are beside the link, not in it: the link keeps its name.
 */
function NavItem({ part, current, onSelect }: { part: NavPart; current: boolean; onSelect: (event: MouseEvent<HTMLAnchorElement>) => void }) {
  const { open, id, button } = useHelp(part.label);
  const item = useRef<HTMLLIElement>(null);
  // An item low in a long list opens its text below the screen (on a PC the list stays on the screen and scrolls by
  // itself): the text is brought just into view, the list moving as little as it can.
  useEffect(() => {
    if (open) item.current?.querySelector('.help-text')?.scrollIntoView({ block: 'nearest' });
  }, [open]);
  return (
    <li ref={item} className={part.help ? 'has-help' : undefined}>
      <a href={`#/settings/${part.key}`} aria-current={current ? 'page' : undefined} onClick={onSelect} data-part={part.key} data-testid={`settings-section-${part.key}`}>
        {part.label}
      </a>
      {part.help && (
        <>
          {button}
          <HelpText id={id} open={open}>
            <p>{part.help}</p>
          </HelpText>
        </>
      )}
    </li>
  );
}
