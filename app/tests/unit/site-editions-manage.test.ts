import { describe, expect, it } from 'vitest';
import {
  mendSiteType,
  newSiteType,
  renameSiteField,
  sameJson,
  SITE_THEME_GROUPS,
  siteColorForPicker,
  siteColorFromPicker,
  siteEditionsStateOf,
  siteManageRefusal,
  siteThemeProblems,
  siteThemeValue,
  siteTypesAffectedOf,
  siteTypesAffectedWords,
  siteTypesDraftOf,
  siteTypesProblems,
  siteTypesToSend,
  withoutSiteField,
  withSiteFieldKind,
  withSiteThemeValue,
  type SiteType,
  type SiteThemeField,
} from '../../src/shared/site-editions-manage.js';

// The theme and the data types of the site's editions on the Webサイト tab (2026-12-05, 来年のWebサイト「システム内で完結」
// v1 §3.4, §3.5; making, setting up and switching them moved to the editor's own screen on 2026-12-07): reading the
// list of editions, the editor's server's refusals in the tab's words, and the theme and the data types kept whole
// while a form changes a part of them. Synthetic only.

const LIST = {
  ok: true,
  switching: false,
  lastSwitch: { n: 3, from: '2025', to: '2026', archivePath: '2025', at: 1_790_000_000_000, undone: false, undoneAt: null },
  editions: [
    { id: '2027', label: '合成 2027', state: 'preparing', url: 'https://preview.example.invalid/2027/', createdAt: 1_796_000_000_000, switchedAt: null },
    { id: '2026', label: '合成 2026', state: 'live', url: 'https://site.example.invalid/', createdAt: 1_780_000_000_000, switchedAt: 1_790_000_000_000 },
    { id: '2025', label: '合成 2025', state: 'past', url: 'https://site.example.invalid/2025/', createdAt: 1_760_000_000_000, switchedAt: 1_790_000_000_000, archivePath: '2025' },
  ],
};

describe('the list of editions as the managing part reads it', () => {
  it('keeps the order of the tab and says whether a switch runs', () => {
    const s = siteEditionsStateOf(LIST);
    expect(s.editions.map((e) => e.id)).toEqual(['2026', '2027', '2025']);
    expect(s.editions[0]).toEqual({ id: '2026', label: '合成 2026', state: 'live', url: 'https://site.example.invalid/' });
    expect(s.switching).toBe(false);
    expect(s.manageable).toBe(true);
    expect(siteEditionsStateOf({ ...LIST, switching: true }).switching).toBe(true);
  });

  it('reads an older answer without `switching` as from an editor’s server that cannot be managed from here', () => {
    // WebGenEngine before the ways of managing (8043c0d): its list has no `switching`.
    const s = siteEditionsStateOf({ ok: true, editions: [{ id: '2026', label: 'x', state: 'live', url: null }] });
    expect(s).toEqual({ editions: [{ id: '2026', label: 'x', state: 'live', url: null }], manageable: false, switching: false });
    expect(siteEditionsStateOf(null)).toEqual({ editions: [], manageable: false, switching: false });
    expect(siteEditionsStateOf({ ok: true, editions: [], switching: 'no' }).manageable).toBe(false);
    expect(siteEditionsStateOf({ ok: true, editions: [], switching: true }).manageable).toBe(true);
  });
});

describe("the editor's server's refusals in the tab's words", () => {
  it('says each reason in words of its own, with the detail where it helps', () => {
    expect(siteManageRefusal({ reason: 'busy' })).toContain('少し待って');
    expect(siteManageRefusal({ reason: 'theme-stylesheet' })).toContain('「書体」');
    expect(siteManageRefusal({ reason: 'theme-changed' })).toContain('読み込み直す');
    expect(siteManageRefusal({ reason: 'types-changed' })).toContain('読み込み直す');
    expect(siteManageRefusal({ reason: 'edition-past' })).toBe('過去のサイトは直せません。');
    expect(siteManageRefusal({ reason: 'theme-invalid', key: 'color.primary', message: '使えない値です' })).toBe('テーマに使えない値があります。（color.primary：使えない値です）');
    expect(siteManageRefusal({ reason: 'types-invalid', message: 'types[0].title' })).toContain('types[0].title');
    expect(siteManageRefusal({ reason: 'storage', message: '書いたあと開き直せなかったので、前のファイルに戻しました' })).toContain('前のファイルに戻しました');
    expect(siteManageRefusal({ reason: 'not-found' })).toContain('版が古く');
  });

  it("passes the app's own refusals and unknown reasons in the server's words, else a general line", () => {
    expect(siteManageRefusal({ reason: 'forbidden', message: '権限管理者だけです。' })).toBe('権限管理者だけです。');
    expect(siteManageRefusal({ reason: 'something-new', message: '新しい理由。' })).toBe('新しい理由。');
    expect(siteManageRefusal(null, 'だめでした。')).toBe('だめでした。');
  });
});

describe('what was saved when no answer came', () => {
  it('compares what was sent with what is read, whatever the order of the keys', () => {
    expect(sameJson({ a: 1, b: { c: [1, { d: 'x' }] } }, { b: { c: [1, { d: 'x' }] }, a: 1 })).toBe(true);
    expect(sameJson({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(sameJson([1, 2], [2, 1])).toBe(false);
    expect(sameJson(null, null)).toBe(true);
    expect(sameJson(null, {})).toBe(false);
  });
});

describe('the theme', () => {
  const field = (path: string) => SITE_THEME_GROUPS.flatMap((g) => g.fields).find((f) => f.path.join('.') === path) as SiteThemeField;
  const theme = {
    space: { none: '0', xs: '0.25rem', sm: '0.5rem', md: '1rem', lg: '2rem', xl: '3rem', '2xl': '4rem' },
    fontSize: { sm: '0.875rem', md: '1rem', lg: '1.25rem' },
    width: { narrow: '40rem', normal: '64rem', wide: '80rem' },
    radius: '0.5rem',
    breakpoint: '40rem',
    color: { text: '#1f2328', background: '#ffffff', subtle: '#f3f4f6', primary: '#0b57d0', 'on-primary': '#ffffff', inverse: '#1f2328', 'on-inverse': '#ffffff', border: '#d0d7de80' },
    font: { body: 'system-ui, sans-serif', heading: '"Noto Serif JP", serif', stylesheet: ['https://fonts.example.invalid/css2?family=A', 'https://fonts.example.invalid/css2?family=B'], lineHeight: '1.8' },
    logo: { lg: '9rem' },
  };

  it('changes one field and keeps the rest as read, the fonts and where they load from above all', () => {
    const next = withSiteThemeValue(theme, field('color.primary'), '#2d7a32');
    expect(siteThemeValue(next, ['color', 'primary'])).toBe('#2d7a32');
    expect(next.font).toEqual(theme.font);
    expect({ ...next, color: theme.color }).toEqual(theme);
    expect(theme.color.primary).toBe('#0b57d0');
  });

  it('takes an optional field left empty out, and its group with it when nothing is left', () => {
    const noLine = withSiteThemeValue(theme, field('font.lineHeight'), '');
    expect(noLine.font).toEqual({ body: theme.font.body, heading: theme.font.heading, stylesheet: theme.font.stylesheet });
    expect('logo' in withSiteThemeValue(theme, field('logo.lg'), '')).toBe(false);
    const decor = withSiteThemeValue(theme, field('decor.header'), 'sticky');
    expect(decor.decor).toEqual({ header: 'sticky' });
    expect('decor' in withSiteThemeValue(decor, field('decor.header'), '')).toBe(false);
    expect(withSiteThemeValue(theme, field('radius'), '0').radius).toBe('0');
  });

  it("finds the values the editor's server would refuse", () => {
    expect(siteThemeProblems(theme)).toEqual({});
    const bad = [
      ['color.text', 'red'],
      ['color.border', '#12345'],
      ['space.md', '1'],
      ['fontSize.lg', 'calc(1rem + 1px)'],
      ['breakpoint', '40%'],
      ['font.lineHeight', '4'],
      ['font.buttonWeight', 'bold'],
      ['logo.lg', '0'],
      ['logo.md', '50%'],
      ['decor.shadow', 'hard'],
    ] as const;
    let t: Record<string, unknown> = theme;
    for (const [path, value] of bad) t = withSiteThemeValue(t, field(path), value);
    expect(Object.keys(siteThemeProblems(t)).sort()).toEqual(bad.map(([p]) => p).sort());
    expect(siteThemeProblems(withSiteThemeValue(theme, field('color.text'), ''))).toEqual({ 'color.text': '値を入れてください。' });
  });

  it('shows a colour in the picker and keeps its alpha when one is picked', () => {
    expect(siteColorForPicker('#ABC')).toBe('#aabbcc');
    expect(siteColorForPicker('#d0d7de80')).toBe('#d0d7de');
    expect(siteColorForPicker('red')).toBeNull();
    expect(siteColorFromPicker('#112233', '#d0d7de80')).toBe('#11223380');
    expect(siteColorFromPicker('#112233', '#fff')).toBe('#112233');
  });
});

describe('the data types', () => {
  const exhibitor = (): SiteType => ({
    id: 'exhibitor',
    label: '出展',
    title: 'name',
    fields: [
      { name: 'name', label: '企画名', type: 'text', required: true, translate: true },
      { name: 'category', label: '区分', type: 'choice', values: ['ステージ', '屋内企画'], notes: { ステージ: '野外' } },
      { name: 'photo', label: '写真', type: 'image', maxSide: 600, hint: '横長の写真' },
      { name: 'site', label: 'サイト', type: 'url' },
      { name: 'about', label: '紹介', type: 'longtext', max: 300 },
      { name: 'group', label: '団体', type: 'ref', to: 'org' },
    ],
    sort: ['category', 'name'],
    card: { image: 'photo', badge: 'category', meta: ['category', 'site'], text: 'about', button: 'site' },
    page: 'exhibitors.html',
    table: ['name', 'category', 'site'],
    links: { name: 'group' },
    logo: { image: 'photo', url: 'site' },
    i18n: { en: { label: 'Exhibitors', fields: { name: { label: 'Name' }, category: { values: { ステージ: 'Stage' }, notes: { ステージ: 'Outdoor' } } } } },
  });

  it('keeps what the form does not show when a field is changed', () => {
    const t = mendSiteType({ ...exhibitor(), label: '出展（改）' });
    expect(t).toEqual({ ...exhibitor(), label: '出展（改）' });
  });

  it('takes a field that is gone out of every place that names it', () => {
    const t = withoutSiteField(exhibitor(), 3);
    expect(t.fields.map((f) => f.name)).toEqual(['name', 'category', 'photo', 'about', 'group']);
    expect(t.card).toEqual({ image: 'photo', badge: 'category', meta: ['category'], text: 'about' });
    expect(t.table).toEqual(['name', 'category']);
    expect(t.logo).toEqual({ image: 'photo' });
    const noPhoto = withoutSiteField(exhibitor(), 2);
    expect('logo' in noPhoto).toBe(false);
    expect(noPhoto.card!.image).toBeUndefined();
    const noName = withoutSiteField(exhibitor(), 0);
    expect(noName.title).toBeUndefined();
    expect(noName.sort).toEqual(['category']);
    expect('links' in noName).toBe(false);
    expect((noName.i18n as { en: { fields: object } }).en.fields).toEqual({ category: { values: { ステージ: 'Stage' }, notes: { ステージ: 'Outdoor' } } });
  });

  it('changes a field\'s kind, taking out what only the old kind takes and what no longer fits', () => {
    const t = withSiteFieldKind(exhibitor(), 1, 'text', 'org');
    const f = t.fields.find((x) => x.name === 'category')!;
    expect(f).toEqual({ name: 'category', label: '区分', type: 'text' });
    expect(t.card!.badge).toBe('category');
    expect((t.i18n as { en: { fields: Record<string, object> } }).en.fields.category).toEqual({});
    const asInt = withSiteFieldKind(exhibitor(), 0, 'int', 'org');
    expect(asInt.title).toBeUndefined();
    expect(asInt.fields[0]).toEqual({ name: 'name', label: '企画名', type: 'int', required: true });
    expect(withSiteFieldKind(exhibitor(), 3, 'ref', 'org').fields[3]).toEqual({ name: 'site', label: 'サイト', type: 'ref', to: 'org' });
    expect(withSiteFieldKind(exhibitor(), 3, 'choice', null).fields[3]).toEqual({ name: 'site', label: 'サイト', type: 'choice', values: [] });
    // A choice taken away takes its notes and translations with it.
    const fewer = mendSiteType({ ...exhibitor(), fields: exhibitor().fields.map((x) => (x.name === 'category' ? { ...x, values: ['屋内企画'] } : x)) });
    expect(fewer.fields[1]!.notes).toEqual({});
    expect((fewer.i18n as { en: { fields: { category: object } } }).en.fields.category).toEqual({ values: {}, notes: {} });
  });

  it('renames a field made in the form where the form names it', () => {
    const t = renameSiteField({ ...exhibitor(), fields: [...exhibitor().fields, { name: 'field7', label: '時間', type: 'text', _new: true }], sort: ['field7'], card: { sub: 'field7' } }, 6, 'time');
    expect(t.fields.at(-1)!.name).toBe('time');
    expect(t.sort).toEqual(['time']);
    expect(t.card).toEqual({ sub: 'time' });
  });

  it('renames a field typed letter by letter through another’s id without touching that other field or its places', () => {
    let t: SiteType = { ...exhibitor(), fields: [...exhibitor().fields, { name: '', label: '英語名', type: 'text', _new: true }] };
    for (const typed of ['n', 'na', 'nam', 'name', 'name_', 'name_e', 'name_en']) t = renameSiteField(t, 6, typed);
    expect(t.fields.map((f) => f.name)).toEqual(['name', 'category', 'photo', 'site', 'about', 'group', 'name_en']);
    expect(t.title).toBe('name');
    expect(t.table).toEqual(exhibitor().table);
    expect(t.links).toEqual(exhibitor().links);
    // Changed and taken away by its place, while it still has another's id: the other stays as it is.
    let twin: SiteType = { ...exhibitor(), fields: [...exhibitor().fields, { name: 'name', label: '重なり', type: 'choice', values: ['a'], _new: true }] };
    twin = withSiteFieldKind(twin, 6, 'int', null);
    expect(twin.fields[0]).toEqual(exhibitor().fields[0]);
    expect(twin.title).toBe('name');
    twin = withoutSiteField(twin, 6);
    expect(twin).toEqual(exhibitor());
  });

  it('sends the declaration without the form\'s marks, or null when no type is left', () => {
    const draft = siteTypesDraftOf({ version: 1, types: [exhibitor()] });
    draft.types.push(newSiteType(['exhibitor']));
    draft.types[0]!.fields.push({ name: 'x', label: 'x', type: 'text', _new: true });
    const sent = siteTypesToSend(draft)!;
    expect(JSON.stringify(sent)).not.toContain('_new');
    expect(sent.types[1]!.id).toBe('type1');
    expect(siteTypesToSend({ version: 1, types: [] })).toBeNull();
    expect(siteTypesDraftOf(null)).toEqual({ version: 1, types: [] });
  });

  it("finds what the editor's server would refuse", () => {
    const org: SiteType = { id: 'org', label: '団体', title: 'name', fields: [{ name: 'name', label: '名前', type: 'text' }] };
    expect(siteTypesProblems({ version: 1, types: [exhibitor(), org] }, [])).toEqual([]);
    const bad: SiteType = {
      id: 'Bad',
      label: '',
      fields: [
        { name: 'a', label: 'A', type: 'choice', values: [] },
        { name: 'a', label: 'B', type: 'text', max: 501 },
        { name: 'r', label: 'R', type: 'ref', to: 'nothing' },
      ],
    };
    const problems = siteTypesProblems({ version: 1, types: [exhibitor(), bad] }, []);
    expect(problems.map((p) => [p.type, p.field ?? null])).toEqual([
      [0, 5],
      [1, null],
      [1, null],
      [1, 0],
      [1, 1],
      [1, 1],
      [1, 2],
      [1, null],
    ]);
    expect(siteTypesProblems({ version: 1, types: [org] }, [{ id: 'org' }])[0]!.words).toContain('プラグイン');
  });

  it('reads what saving would take off the pages, and says it', () => {
    const affected = siteTypesAffectedOf([
      { type: 'exhibitor', label: '出展', reason: 'invalid', items: 3, ids: ['data-exhibitor-a'] },
      { type: 'sponsor', label: '協賛', reason: 'removed', items: 12, ids: [] },
      { type: 'none', reason: 'removed', items: 0 },
      'x',
    ]);
    // A thing that no longer fits stays on the pages as published (WebGenEngine #67); a type taken away takes its things off.
    expect(affected.map((a) => siteTypesAffectedWords(a))).toEqual([
      '「出展」の 3 件が新しい項目に合わなくなります。公開中のものはページに出たままですが、直すまで保存も公開もし直せません。',
      '「協賛」の型を消すので、その 12 件はページにもエディタの一覧にも出なくなります（件は消えず、型を戻せば戻ります）。',
    ]);
  });
});
