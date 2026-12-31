// Makes the sign-in provider's keys and client secrets (2026-12-12) in the folder SMM_OIDC_DIR points at, each file
// readable by its owner only (src/server/oidc/secrets.ts reads them). Run where the machine's secrets are kept, never in
// the repository.
//
//   node scripts/oidc-keys.mjs init <dir> [--alg A]    a first signing key (made active) and subject.key
//   node scripts/oidc-keys.mjs add-key <dir> [--alg A] one more signing key, published but not signing yet
//   node scripts/oidc-keys.mjs activate <dir> <kid>    sign with <kid> from the next start
//   node scripts/oidc-keys.mjs remove-key <dir> <kid>  takes an old key out (never the active one)
//   node scripts/oidc-keys.mjs client <dir> <id>       a client's secret: clients/<id>.secret
//
// --alg is how the new key signs: ML-DSA-87 (post-quantum, the default since 2026-12-31), ES384 or ES256. The clients
// must be able to check it before the key is made active (docs/oidc.md §4). ML-DSA needs the image's Node (26).
//
// Nothing is overwritten and no secret is printed: copy a client's secret file to the client's own secrets as it is.
// subject.key is made once and never replaced (every member's subject at every client comes from it).
import { createPrivateKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const usage = () => {
  console.error('使い方: node scripts/oidc-keys.mjs init|add-key|activate|remove-key|client <フォルダ> [kid か クライアントの ID] [--alg ML-DSA-87|ES384|ES256]');
  process.exit(2);
};
const readArgs = () => {
  try {
    return parseArgs({ allowPositionals: true, options: { alg: { type: 'string', default: 'ML-DSA-87' } } });
  } catch {
    return usage();
  }
};
const { positionals, values } = readArgs();
const [command, dir, arg] = positionals;
if (!command || !dir) usage();
/** How to make a key of each way of signing. */
const MAKE = {
  'ML-DSA-87': () => generateKeyPairSync('ml-dsa-87'),
  ES384: () => generateKeyPairSync('ec', { namedCurve: 'secp384r1' }),
  ES256: () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' }),
};
if (!Object.hasOwn(MAKE, values.alg)) usage();
const signing = path.join(dir, 'signing');
const write = (file, text) => {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
};
const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
const newKey = () => {
  const kid = `k${today}-${randomBytes(3).toString('hex')}`;
  let privateKey;
  try {
    ({ privateKey } = MAKE[values.alg]());
  } catch (err) {
    if (values.alg !== 'ML-DSA-87') throw err;
    console.error(`この Node（${process.version}）では ML-DSA の鍵を作れません。アプリのイメージと同じ Node 26 で流してください。`);
    process.exit(1);
  }
  write(path.join(signing, `${kid}.pem`), privateKey.export({ format: 'pem', type: 'pkcs8' }));
  return kid;
};
const kids = () => (existsSync(signing) ? readdirSync(signing).filter((n) => n.endsWith('.pem')).map((n) => n.slice(0, -4)) : []);
const active = () => (existsSync(path.join(signing, 'active')) ? readFileSync(path.join(signing, 'active'), 'utf8').trim() : null);
/** How the key of this kid signs, for the messages; '?' for one this Node cannot read. */
const algOf = (kid) => {
  try {
    const key = createPrivateKey(readFileSync(path.join(signing, `${kid}.pem`), 'utf8'));
    return { 'ml-dsa-87': 'ML-DSA-87', secp384r1: 'ES384', prime256v1: 'ES256' }[key.asymmetricKeyDetails?.namedCurve ?? key.asymmetricKeyType] ?? '?';
  } catch {
    return '?';
  }
};
/** Replaces the small `active` file through a temporary file (the keys themselves are never rewritten). */
const setActive = (kid) => {
  const temp = path.join(signing, `.active-${process.pid}`);
  writeFileSync(temp, `${kid}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(temp, path.join(signing, 'active'));
};

switch (command) {
  case 'init': {
    if (kids().length > 0 || existsSync(path.join(dir, 'subject.key'))) {
      console.error(`${dir} にはもう鍵があります。作り直しません（subject.key を替えると、全員がほかのサイトで別人になります）。`);
      process.exit(1);
    }
    const kid = newKey();
    setActive(kid);
    write(path.join(dir, 'subject.key'), `${randomBytes(32).toString('base64url')}\n`);
    console.log(`署名の鍵 ${kid}（${values.alg}）と subject.key を作りました（${kid} で署名します）。`);
    break;
  }
  case 'add-key': {
    const kid = newKey();
    console.log(`署名の鍵 ${kid}（${values.alg}）を足しました。アプリを起動し直すと公開され、activate で署名に使うようになります。`);
    break;
  }
  case 'activate': {
    if (!arg || !kids().includes(arg)) {
      console.error('その kid の鍵がありません。');
      process.exit(1);
    }
    setActive(arg);
    console.log(`次の起動から ${arg}（${algOf(arg)}）で署名します。`);
    break;
  }
  case 'remove-key': {
    if (!arg || !kids().includes(arg)) {
      console.error('その kid の鍵がありません。');
      process.exit(1);
    }
    if (arg === active()) {
      console.error('署名に使っている鍵は外せません。先に別の鍵を activate してください。');
      process.exit(1);
    }
    renameSync(path.join(signing, `${arg}.pem`), path.join(dir, `removed-${arg}.pem.old`));
    console.log(`${arg} を外しました（removed-${arg}.pem.old に残しました。確かめたら消してください）。`);
    break;
  }
  case 'client': {
    if (!arg || !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(arg)) {
      console.error('クライアントの ID は、英小文字・数字・- の 1〜40 文字にしてください。');
      process.exit(2);
    }
    const file = path.join(dir, 'clients', `${arg}.secret`);
    if (existsSync(file)) {
      console.error(`${file} はもうあります。上書きしません。`);
      process.exit(1);
    }
    write(file, `${randomBytes(32).toString('base64url')}\n`);
    console.log(`クライアント ${arg} の秘密を作りました: ${file}（中身はクライアントの秘密の置き場へそのまま写してください）。`);
    break;
  }
  default:
    usage();
}
