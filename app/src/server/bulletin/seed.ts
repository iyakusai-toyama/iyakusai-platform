import { addDays, jstDate } from '../../shared/calendar.js';
import type { BoardCandidateDraft } from '../../shared/board-candidates.js';
import type { BoardCandidates } from './candidates.js';
import type { BulletinStore } from './store.js';

// Synthetic notices for the demo (SMM_AUTH_MODE=demo): every name, date and place is made up. The writer has read
// them; every other persona sees the ones on the board as new.

/** Fills an empty board with a few demo notices: two on the board (one 重要), one for later, one ended. Does nothing otherwise. */
export function seedBulletinDemo(store: BulletinStore, actorId: string, at: string): void {
  if (store.count() > 0) return;
  const today = jstDate(new Date(at));
  store.create(
    { title: '次回の定例ミーティングは会議室Bに変わります', body: '合成データです。\nいつもの部屋が使えないため、次回だけ会議室Bで行います。開始時刻は変わりません。', important: true, departments: [], startsOn: null, endsOn: addDays(today, 7) },
    actorId,
    at,
    null,
  );
  store.create(
    { title: '備品の棚を整理しました', body: '合成データです。\n延長コードと養生テープは、入口側の棚の 2 段目に移しました。', important: false, departments: [], startsOn: null, endsOn: addDays(today, 14) },
    actorId,
    at,
    null,
  );
  store.create(
    { title: '活動報告の提出について（来週から掲載）', body: '合成データです。\n提出の様式は追って共有します。', important: false, departments: [], startsOn: addDays(today, 5), endsOn: addDays(today, 30) },
    actorId,
    at,
    null,
  );
  store.create(
    { title: '先月の清掃当番のお礼', body: '合成データです。\nご協力ありがとうございました。', important: false, departments: [], startsOn: addDays(today, -30), endsOn: addDays(today, -3) },
    actorId,
    at,
    null,
  );
}

/** The drafts a search would have found, once: as if a member had asked and the Bot had answered, and had given the last one back. Nothing after that. */
export function seedCandidatesDemo(candidates: BoardCandidates, actorId: string, at: string): void {
  if (candidates.search().state !== 'none') return;
  const today = jstDate(new Date(at));
  const ago = (hours: number) => new Date(Date.parse(at) - hours * 3_600_000).toISOString();
  const day = (days: number) => {
    const date = addDays(today, days);
    return `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`;
  };
  const drafts: BoardCandidateDraft[] = [
    {
      title: `全体会議は${day(9)}の19時から、集会室で行います`,
      body: `合成データです。\n次の全体会議のお知らせです。\n・日時：${day(9)} 19:00から21:00まで\n・場所：集会室\n出られない人は、前の日までに各部署のまとめ役へ連絡してください。`,
      important: true,
      departments: [],
      endsOn: addDays(today, 9),
      reason: '委員全員が参加する会議の日時と場所が決まったため。',
      sources: [{ kind: 'discord', label: '#全体連絡', author: '合成 連絡係', at: ago(20), excerpt: `合成データです。\n次の全体会議は${day(9)}の19時から21時まで、集会室でやります！ 来られない人は前日までにまとめ役へ連絡お願いします。`, url: null }],
    },
    {
      title: `${day(12)}から2日間、第2講義棟に入れません`,
      body: `合成データです。\n設備の点検のため、次の期間は第2講義棟に入れません。\n・期間：${day(12)}から${day(13)}まで（終日）\n荷物を置いている人は、前の日までに移してください。`,
      important: false,
      departments: [],
      endsOn: addDays(today, 13),
      reason: '学内の施設が使えなくなる知らせで、作業の予定に関わるため。',
      sources: [{ kind: 'mail', label: '委員会メール', author: '合成 施設窓口', at: ago(31), excerpt: '件名: 【お知らせ】設備点検に伴う立入制限について\n合成データです。設備の点検のため、第2講義棟への立ち入りを制限します。', url: null }],
    },
    {
      title: '備品の貸出の決まりが変わります',
      body: '合成データです。\n備品を借りるときの手続きが変わります。詳しくは物品のチャンネルを見てください。',
      important: false,
      departments: [],
      endsOn: null,
      reason: '委員全員に関わる決まりが変わったため。',
      sources: [{ kind: 'discord', label: '#物品', author: '合成 物品係', at: ago(52), excerpt: '合成データです。これからは、借りる前に貸出の表へ名前と返却日を書いてもらう形にします。', url: null }],
    },
  ];
  candidates.request(actorId);
  const order = candidates.next([]);
  if (order) candidates.take({ search: order.id, outcome: 'done', items: drafts.map((d) => ({ ...d, replaces: null })), cursor: {}, messages: 42, backlog: 0, reason: null }, []);
  const last = candidates.list('open').at(-1);
  if (!last) return;
  candidates.giveBack(last.id, '何をすればよいのかが件名で分かるようにしてください。本文には、手順と、貸出の表の置き場も入れてください。', actorId);
  const revise = candidates.nextReturn([]);
  if (!revise) return;
  const corrected: BoardCandidateDraft = {
    ...revise.draft,
    title: '備品を借りるときは、先に貸出の表へ書いてください',
    body: '合成データです。\n備品を持ち出すときは、先に貸出の表へ書いてください。\n1. 貸出の表を開く（共有ドライブの「合成の物品 › 貸出 › 備品の貸出の表」）\n2. 名前・持ち出す物・返す日を書く\n3. 返したら、同じ行に返した日を書く',
    sources: [...revise.draft.sources, { kind: 'file', label: '合成の物品/貸出/備品の貸出の表の使い方.pdf', author: '', at: ago(240), excerpt: '合成データです。借りるときは、名前・持ち出す物・返す日を書きます。返したら、同じ行に返した日を書きます。', url: null }],
  };
  candidates.takeReturn({ revise: revise.id, outcome: 'done', items: [corrected], note: '件名を、することが分かる形にしました。手順と表の置き場は「備品の貸出の表の使い方」で確かめて、本文に入れました。', reason: null }, []);
}
