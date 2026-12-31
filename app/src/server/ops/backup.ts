import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { BOOKS_BACKUP_TABLES } from '../books/tables.js';
import { PASS_USES_FILE, PASS_USES_TABLES } from '../pass-uses/store.js';

// Backup of the unified app's data, safe while the app runs (run inside the container):
//   docker exec iyakusai-app node dist/server/ops/backup.js
// Writes /backups/iyakusai-app-<UTC time>/ with the JSON state files (each written atomically by the
// app, so a plain read is consistent), the rental ledger, the committee mailbox and contacts through SQLite's online
// backup, the photos and mail attachments those databases reference (checked against their recorded SHA-256),
// and manifest.json. Never deletes anything.
// Restore: stop the container and copy the folder's contents back over /data (../docs/deployment.md §5).

const data = process.env.BACKUP_DATA_DIR ?? '/data';
const out = process.env.BACKUP_OUT_DIR ?? '/backups';

const sha256 = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

async function main(): Promise<void> {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const target = path.join(out, `iyakusai-app-${stamp}`);
  if (existsSync(target)) throw new Error('同じ時刻のバックアップが既にあります。');
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const manifest: { createdAt: string; files: Record<string, { bytes: number; sha256: string }>; counts: Record<string, number> } = {
    createdAt: new Date().toISOString(),
    files: {},
    counts: {},
  };
  const keep = (relative: string, buf: Buffer) => {
    const dest = path.join(target, relative);
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    writeFileSync(dest, buf, { mode: 0o600, flag: 'wx' });
    manifest.files[relative] = { bytes: buf.length, sha256: sha256(buf) };
  };

  // mailbox/line-state.json: the committee's official LINE account (2026-10-28). mailbox/signatures.json: the signature's settings (2026-11-10).
  // accounts/department-roles.json: the table of Discord roles and departments saved on the settings screen (2026-12-07).
  // accounts/member-names.json: the members' real names saved on the settings screen (2026-12-07; personal data).
  // accounts/auth-settings.json: the bulk issue's window, the shared accounts and the temporary staff range saved on the
  // settings screen (2026-12-11). The staff range decides whether accounts.json can be read: the two are restored together.
  // accounts/oidc-clients.json and accounts/site-roles.json: the sign-in provider's registered clients and the website's roles
  // (2026-12-12). The provider's keys and client secrets (SMM_OIDC_DIR) are machine secrets, not kept here.
  // mailbox/archives-access.json: who may read the past chat logs (2026-12-08). The logs themselves (mailbox/archives/) are not
  // kept here: about 430MB, and the drive keeps the original (_目録/gchat).
  // mailbox/watch-deadlines.json and mailbox/watch-state.json: 設定 › 期限と見張り's outside deadlines and notice record (2026-12-11).
  // mailbox/feature-settings.json: 設定 › 機能の設定's values (the official LINE's limit, the recordings' days, the senders
  // hidden from members) saved on the screen (2026-12-11).
  // mailbox/update-log.json and mailbox/update-runs.json: ログ › システムの更新's record of changes (placed by the host's
  // tool) and the button's runs the app recorded (2026-12-12).
  for (const relative of [
    'accounts/accounts.json',
    'accounts/department-roles.json',
    'accounts/member-names.json',
    'accounts/auth-settings.json',
    'accounts/oidc-clients.json',
    'accounts/site-roles.json',
    'mail/state.json',
    'mail/task-links.json',
    'mail/state.line.json',
    'mailbox/line-state.json',
    'mailbox/signatures.json',
    'mailbox/archives-access.json',
    'mailbox/watch-deadlines.json',
    'mailbox/watch-state.json',
    'mailbox/feature-settings.json',
    'mailbox/update-log.json',
    'mailbox/update-runs.json',
  ]) {
    const file = path.join(data, relative);
    if (!existsSync(file)) continue;
    const buf = readFileSync(file);
    JSON.parse(buf.toString('utf8')); // refuse to keep a damaged state file silently
    keep(relative, buf);
  }

  const ledger = path.join(data, 'rental', 'rental.sqlite3');
  if (existsSync(ledger)) {
    const dest = path.join(target, 'rental', 'rental.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(ledger, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('台帳の複製の整合性を確認できませんでした。');
      // A ledger copied from the Python server has no grants table until the app first opens it.
      const tables = new Set((copy.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name));
      for (const table of ['items', 'borrowers', 'operations', 'files', 'issuance', 'grants'].filter((t) => tables.has(t))) {
        manifest.counts[`rental.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
      // Photos and operation records the ledger refers to, verified before they are kept.
      for (const row of copy.prepare('SELECT path, sha256 FROM files').all() as { path: string; sha256: string }[]) {
        const relative = row.path.replaceAll('\\', '/');
        const buf = readFileSync(path.join(data, 'rental', relative));
        if (sha256(buf) !== row.sha256) throw new Error(`写真・記録ファイルの内容が台帳と一致しません: ${relative}`);
        keep(path.posix.join('rental', relative), buf);
      }
    } finally {
      copy.close();
    }
    manifest.files['rental/rental.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // Committee mailbox (SMM_MAIL_DIR=/data/mailbox): mail.sqlite3 and the attachment files it names.
  const mailDb = path.join(data, 'mailbox', 'mail.sqlite3');
  if (existsSync(mailDb)) {
    const dest = path.join(target, 'mailbox', 'mail.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(mailDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('受信箱の複製の整合性を確認できませんでした。');
      for (const table of ['messages', 'message_mailboxes', 'attachments', 'notes', 'history', 'grants']) {
        manifest.counts[`mailbox.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
      for (const row of copy.prepare('SELECT DISTINCT sha256 FROM attachments ORDER BY sha256').all() as { sha256: string }[]) {
        const relative = path.posix.join('attachments', row.sha256.slice(0, 2), row.sha256);
        const buf = readFileSync(path.join(data, 'mailbox', relative));
        if (sha256(buf) !== row.sha256) throw new Error(`添付ファイルの内容が受信箱の記録と一致しません: ${relative}`);
        keep(path.posix.join('mailbox', relative), buf);
      }
    } finally {
      copy.close();
    }
    manifest.files['mailbox/mail.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // Committee contacts (2026-10-26): contacts.sqlite3 next to mail.sqlite3, with its change history.
  const contactsDb = path.join(data, 'mailbox', 'contacts.sqlite3');
  if (existsSync(contactsDb)) {
    const dest = path.join(target, 'mailbox', 'contacts.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(contactsDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('連絡先の複製の整合性を確認できませんでした。');
      for (const table of ['contacts', 'contact_history']) {
        manifest.counts[`contacts.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
    } finally {
      copy.close();
    }
    manifest.files['mailbox/contacts.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // Mail drafts (2026-12-04): mail-drafts.sqlite3 next to mail.sqlite3 (text only; no files are kept in a draft).
  const draftsDb = path.join(data, 'mailbox', 'mail-drafts.sqlite3');
  if (existsSync(draftsDb)) {
    const dest = path.join(target, 'mailbox', 'mail-drafts.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(draftsDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('メールの下書きの複製の整合性を確認できませんでした。');
      manifest.counts['mailDrafts.drafts'] = Number((copy.prepare('SELECT count(*) AS n FROM drafts').get() as { n: number }).n);
    } finally {
      copy.close();
    }
    manifest.files['mailbox/mail-drafts.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // 差し込み送信 (2026-12-31): connect.sqlite3 next to mail.sqlite3, with every message of each batch, its result and history.
  const connectDb = path.join(data, 'mailbox', 'connect.sqlite3');
  if (existsSync(connectDb)) {
    const dest = path.join(target, 'mailbox', 'connect.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(connectDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('差し込み送信の複製の整合性を確認できませんでした。');
      for (const table of ['batches', 'batch_items', 'batch_files', 'batch_history']) {
        manifest.counts[`connect.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
    } finally {
      copy.close();
    }
    manifest.files['mailbox/connect.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // Where each person last read each official LINE conversation (2026-11-13; kept here from 2026-12-11):
  // line-reads.sqlite3 beside line-state.json (line/reads.ts). Its meta row "since" is when unread counts began.
  const lineReadsDb = path.join(data, 'mailbox', 'line-reads.sqlite3');
  if (existsSync(lineReadsDb)) {
    const dest = path.join(target, 'mailbox', 'line-reads.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(lineReadsDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('公式LINE の既読の位置の複製の整合性を確認できませんでした。');
      manifest.counts['lineReads.reads'] = Number((copy.prepare('SELECT count(*) AS n FROM reads').get() as { n: number }).n);
    } finally {
      copy.close();
    }
    manifest.files['mailbox/line-reads.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // Decision register (2026-11-03): decisions.sqlite3 next to mail.sqlite3, with its change history.
  const decisionsDb = path.join(data, 'mailbox', 'decisions.sqlite3');
  if (existsSync(decisionsDb)) {
    const dest = path.join(target, 'mailbox', 'decisions.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(decisionsDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('決定事項の複製の整合性を確認できませんでした。');
      for (const table of ['decisions', 'decision_history']) {
        manifest.counts[`decisions.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
    } finally {
      copy.close();
    }
    manifest.files['mailbox/decisions.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // Organizations (団体の台帳, 2026-11-03): organizations.sqlite3 next to contacts.sqlite3, with its history and mail batches.
  const organizationsDb = path.join(data, 'mailbox', 'organizations.sqlite3');
  if (existsSync(organizationsDb)) {
    const dest = path.join(target, 'mailbox', 'organizations.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(organizationsDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('団体の複製の整合性を確認できませんでした。');
      for (const table of ['organizations', 'organization_history', 'mail_batches']) {
        manifest.counts[`organizations.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
    } finally {
      copy.close();
    }
    manifest.files['mailbox/organizations.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // Payments (入金確認, 2026-11-03): payments.sqlite3 next to organizations.sqlite3, with its invoices, deposits and history.
  const paymentsDb = path.join(data, 'mailbox', 'payments.sqlite3');
  if (existsSync(paymentsDb)) {
    const dest = path.join(target, 'mailbox', 'payments.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(paymentsDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('会計の複製の整合性を確認できませんでした。');
      for (const table of ['invoices', 'deposits', 'allocations', 'history']) {
        manifest.counts[`payments.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
    } finally {
      copy.close();
    }
    manifest.files['mailbox/payments.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // Books (会計の帳簿, 2026-11-05): books.sqlite3 next to payments.sqlite3, and the receipts (books-receipts/) it names,
  // each checked against its recorded SHA-256. The receipts a person took off are kept too (the history names them).
  const booksDb = path.join(data, 'mailbox', 'books.sqlite3');
  if (existsSync(booksDb)) {
    const dest = path.join(target, 'mailbox', 'books.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(booksDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('会計の帳簿の複製の整合性を確認できませんでした。');
      // The tables each part of 会計 counts (books/tables.ts). A table an earlier version did not make is left out.
      const present = new Set((copy.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name));
      for (const table of BOOKS_BACKUP_TABLES.filter((t) => present.has(t))) {
        manifest.counts[`books.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
      for (const row of copy.prepare('SELECT id, sha256 FROM receipts ORDER BY id').all() as { id: string; sha256: string }[]) {
        const relative = path.posix.join('books-receipts', row.id);
        const buf = readFileSync(path.join(data, 'mailbox', relative));
        if (sha256(buf) !== row.sha256) throw new Error(`領収書の内容が帳簿の記録と一致しません: ${relative}`);
        keep(path.posix.join('mailbox', relative), buf);
      }
    } finally {
      copy.close();
    }
    manifest.files['mailbox/books.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // Meeting minutes (α 2026-11-02): minutes.sqlite3 next to mail.sqlite3. The recordings (minutes-audio/) are
  // not backed up: they are deleted a fixed number of days after confirmation.
  const minutesDb = path.join(data, 'mailbox', 'minutes.sqlite3');
  if (existsSync(minutesDb)) {
    const dest = path.join(target, 'mailbox', 'minutes.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(minutesDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('議事録の複製の整合性を確認できませんでした。');
      for (const table of ['meetings', 'meeting_history']) {
        manifest.counts[`minutes.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
    } finally {
      copy.close();
    }
    manifest.files['mailbox/minutes.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // Committee calendar (2026-11-03): calendar.sqlite3 next to mail.sqlite3, with its history and the iCal URLs' hashes
  // (the URLs themselves are never stored). Without this, a restore from this backup would lose every event.
  const calendarDb = path.join(data, 'mailbox', 'calendar.sqlite3');
  if (existsSync(calendarDb)) {
    const dest = path.join(target, 'mailbox', 'calendar.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(calendarDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('カレンダーの複製の整合性を確認できませんでした。');
      for (const table of ['events', 'event_history', 'ical_subscriptions', 'event_requests']) {
        manifest.counts[`calendar.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
    } finally {
      copy.close();
    }
    manifest.files['mailbox/calendar.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // Festival-day board (2026-11-03): dayof.sqlite3 next to mail.sqlite3 (the period, the rules, the posters, the
  // notices and their history). The decisions recorded on the day are in decisions.sqlite3 above.
  const dayofDb = path.join(data, 'mailbox', 'dayof.sqlite3');
  if (existsSync(dayofDb)) {
    const dest = path.join(target, 'mailbox', 'dayof.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(dayofDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('当日の連絡板の複製の整合性を確認できませんでした。');
      for (const table of ['posts', 'post_history', 'poster_grants', 'admin_history']) {
        manifest.counts[`dayof.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
    } finally {
      copy.close();
    }
    manifest.files['mailbox/dayof.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // Notice board (2026-11-11): bulletin.sqlite3 next to mail.sqlite3 (the notices, who has read them, their history).
  const bulletinDb = path.join(data, 'mailbox', 'bulletin.sqlite3');
  if (existsSync(bulletinDb)) {
    const dest = path.join(target, 'mailbox', 'bulletin.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(bulletinDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('掲示板の複製の整合性を確認できませんでした。');
      for (const table of ['posts', 'reads', 'post_history']) {
        manifest.counts[`bulletin.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
      // 事務 › News and お知らせの候補 (2026-12-28) share the file; their tables are there once an app with them has opened it.
      for (const table of ['news', 'news_releases', 'news_seen', 'news_history', 'board_candidates', 'board_searches', 'board_returns']) {
        if (copy.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) manifest.counts[`bulletin.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
    } finally {
      copy.close();
    }
    manifest.files['mailbox/bulletin.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // 白パスの使用報告 (2026-12-28): pass-uses.sqlite3 next to bulletin.sqlite3 (the reports and their history).
  const passUsesDb = path.join(data, 'mailbox', PASS_USES_FILE);
  if (existsSync(passUsesDb)) {
    const dest = path.join(target, 'mailbox', PASS_USES_FILE);
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(passUsesDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('白パスの使用報告の複製の整合性を確認できませんでした。');
      for (const table of PASS_USES_TABLES) {
        manifest.counts[`passUses.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
    } finally {
      copy.close();
    }
    manifest.files[`mailbox/${PASS_USES_FILE}`] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // 部署の割り振り (2026-12-04): assignments.sqlite3 next to bulletin.sqlite3 (the units, each member's place and
  // position, and their history).
  const assignmentsDb = path.join(data, 'mailbox', 'assignments.sqlite3');
  if (existsSync(assignmentsDb)) {
    const dest = path.join(target, 'mailbox', 'assignments.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(assignmentsDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('部署の割り振りの複製の整合性を確認できませんでした。');
      for (const table of ['units', 'members', 'positions', 'holders', 'history']) {
        manifest.counts[`assignments.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
    } finally {
      copy.close();
    }
    manifest.files['mailbox/assignments.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // パスワード帳 (2026-11-23): vault.sqlite3 next to mail.sqlite3 — the sealed entries, who opens each section and the
  // record. Copied as it is: the entries stay encrypted, and the key (vault.json's key file, in the configuration
  // folder) is never part of this backup.
  const vaultDb = path.join(data, 'mailbox', 'vault.sqlite3');
  if (existsSync(vaultDb)) {
    const dest = path.join(target, 'mailbox', 'vault.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(vaultDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('パスワード帳の複製の整合性を確認できませんでした。');
      for (const table of ['sections', 'members', 'entries', 'events']) {
        manifest.counts[`vault.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
    } finally {
      copy.close();
    }
    manifest.files['mailbox/vault.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // Free/busy (2026-11-20): availability.sqlite3 next to mail.sqlite3 — each member's connected calendar and choices
  // (who may see, how coarse) and pending checks. The busy periods are never in it (they stay in the app's memory).
  const availabilityDb = path.join(data, 'mailbox', 'availability.sqlite3');
  if (existsSync(availabilityDb)) {
    const dest = path.join(target, 'mailbox', 'availability.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(availabilityDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('空き具合の複製の整合性を確認できませんでした。');
      for (const table of ['connections', 'challenges']) {
        manifest.counts[`availability.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
    } finally {
      copy.close();
    }
    manifest.files['mailbox/availability.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  // Year rollover (2026-11-04): rollover.sqlite3 next to mail.sqlite3, the record of each run (who, when, what) and
  // what each copy made, which an undo needs.
  const rolloverDb = path.join(data, 'mailbox', 'rollover.sqlite3');
  if (existsSync(rolloverDb)) {
    const dest = path.join(target, 'mailbox', 'rollover.sqlite3');
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const source = new DatabaseSync(rolloverDb, { readOnly: true });
    try {
      await backup(source, dest);
    } finally {
      source.close();
    }
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (check.integrity_check !== 'ok') throw new Error('年度の切り替えの記録の複製の整合性を確認できませんでした。');
      for (const table of ['runs', 'run_items']) {
        manifest.counts[`rollover.${table}`] = Number((copy.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
      }
    } finally {
      copy.close();
    }
    manifest.files['mailbox/rollover.sqlite3'] = { bytes: readFileSync(dest).length, sha256: sha256(readFileSync(dest)) };
  }

  writeFileSync(path.join(target, 'manifest.json'), `${JSON.stringify(manifest, null, 1)}\n`, { mode: 0o600, flag: 'wx' });
  console.log(`バックアップを作りました: ${path.basename(target)}（ファイル ${Object.keys(manifest.files).length} 件）`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : 'バックアップを作れませんでした。');
  process.exitCode = 1;
});

