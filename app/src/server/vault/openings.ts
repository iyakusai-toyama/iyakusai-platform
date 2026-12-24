import { createHash, randomBytes } from 'node:crypto';

// One opening of the password book (2026-12-24, 開くたびに2段階認証): the second factor just passed is exchanged for a
// random mark, which the page keeps in memory only and sends with every request. A reload, another browser tab or 閉じる
// has no mark, so the second factor is asked again. The marks live in this process's memory (as digests): after a
// restart of the app, everybody opens the book anew.

/** A second factor passed this long ago still opens the book once (signing in with it, then going to the tab). */
export const VAULT_PASS_MS = 2 * 60_000;
/** Far above the committee's size; the oldest go first. */
const MAX_OPENINGS = 1000;
const MARK = /^[A-Za-z0-9_-]{43}$/;

const digest = (mark: string) => createHash('sha256').update(mark).digest('base64url');

export class VaultOpenings {
  /** digest of the mark -> whose opening it is and until when (insertion order: oldest first). */
  private readonly openings = new Map<string, { userId: string; until: number }>();
  /** Second-factor passes already exchanged (person and time of the pass) -> until when they matter. */
  private readonly used = new Map<string, number>();

  private sweep(now: number): void {
    for (const [key, o] of this.openings) if (o.until <= now) this.openings.delete(key);
    for (const [key, until] of this.used) if (until < now) this.used.delete(key);
  }

  /** Exchanges the pass made at `passedAt` for a mark good until `until`; null when it is too old or was used before. */
  open(userId: string, passedAt: number | null, now: number, until: number): string | null {
    this.sweep(now);
    if (passedAt === null || passedAt > now || now - passedAt > VAULT_PASS_MS) return null;
    const pass = `${userId}:${passedAt}`;
    if (this.used.has(pass)) return null;
    this.used.set(pass, passedAt + VAULT_PASS_MS);
    while (this.openings.size >= MAX_OPENINGS) this.openings.delete(this.openings.keys().next().value!);
    const mark = randomBytes(32).toString('base64url');
    this.openings.set(digest(mark), { userId, until });
    return mark;
  }

  isOpen(userId: string, mark: string | null, now: number): boolean {
    if (mark === null || !MARK.test(mark)) return false;
    const o = this.openings.get(digest(mark));
    return !!o && o.userId === userId && o.until > now;
  }

  close(userId: string, mark: string | null): void {
    if (mark === null || !MARK.test(mark)) return;
    const key = digest(mark);
    if (this.openings.get(key)?.userId === userId) this.openings.delete(key);
  }
}
