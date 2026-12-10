# main のコミットから作ったイメージへ iyakusai-app を切り替える(2026-11-05 新機能の一括反映。元は 基盤レビュー_20261103/反映/app/deploy-image.py。違いは mail.sqlite3 に message_due が足されるのを許すことだけ)。
# 議事録 α のキットの deploy.py と同じ骨格：ロック、並行配置の検出、照合済みバックアップ、停止中に全データを比べての切替、
# 健康確認、失敗時は元の版へ戻す。設定(config/)は変えない。
# 違い：候補は overlay でなく docker build で作った別のイメージなので「動いているファイルの一致」は見ない。代わりに、
#   - 候補イメージがローカルにあり、ラベル org.opencontainers.image.revision が指定のコミットであること
#   - 切り替え後に healthy になり、動いているコンテナのイメージ ID が、ラベルを確かめた候補のイメージ ID と同じであること
#   - config/ と state/ のデータが切り替えの前後で変わらないこと(受信箱の表・権限の件数も同じ)
# を見る。切り戻しは rollback-image.py(このスクリプトが書く plan.json を読む)。
# 2026-12-11(リポジトリの ops/vps/ へ移したとき)：受信箱に足される表は名前を問わず許して結果に名前を残す、
# config/ の比べから Bot の中継が書く threads.json を外す、「この版の新しいファイル」の確かめをイメージ ID の照合に替える。
# Usage (app host, compose owner): python3 deploy-image.py <compose folder> iyakusai-app:<tag> <commit sha>
import pathlib, subprocess, json, hashlib, sqlite3, fcntl, os, time, re, sys
R = pathlib.Path(__file__).resolve().parent
B = pathlib.Path(sys.argv[1]).resolve(); TAG = sys.argv[2]; COMMIT = sys.argv[3].lower(); os.chdir(B)
assert re.fullmatch(r'iyakusai-app:[A-Za-z0-9][A-Za-z0-9._-]{1,120}', TAG) and re.fullmatch(r'[0-9a-f]{12,40}', COMMIT), '引数: <compose folder> iyakusai-app:<tag> <commit sha>'
lock = (B / '.iyakusai-app-deploy.lock').open('a'); fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
sha = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()
def run(args, input=None):
    p = subprocess.run(args, input=input, text=True, capture_output=True)
    if p.returncode: raise RuntimeError('コマンドが失敗しました ' + str(args[:4]) + ' ' + p.stderr[-1500:] + p.stdout[-1500:])
    return p.stdout.strip()
def save(name, obj): (R / name).write_text(json.dumps(obj, ensure_ascii=False, indent=2) + '\n')
def inspect(): return json.loads(run(['docker', 'inspect', 'iyakusai-app']))[0]
tree = "import fs from'node:fs';import path from'node:path';import{createHash}from'node:crypto';const t={};function walk(d){for(const n of fs.readdirSync(d)){const p=path.join(d,n);if(fs.statSync(p).isDirectory())walk(p);else t[path.relative('/app/dist',p)]=createHash('sha256').update(fs.readFileSync(p)).digest('hex');}}walk('/app/dist');console.log(JSON.stringify(t));"
def runtime(): return json.loads(run(['docker', 'exec', '-i', 'iyakusai-app', 'node', '--input-type=module'], tree))
# Bot の公式LINE の中継(collectors/line-oa-relay の threadMapFile)は config/line-threads/threads.json を毎分書き直す
# (同じフォルダの一時ファイル .threads.json.<pid>.tmp から rename)。アプリの版と関係なく変わるので、config/ の比べから
# この 2 つの名前だけを外す。一時ファイルは読む前に消えることがあるので、ハッシュを取る前に名前で外す。
# ほかの config/ のファイルは、今までどおり 1 つでも変われば止まる(置き場を config/ の外へ移すのは設定の変更で別に行う)。
relay_writes = re.compile(r'line-threads/(threads\.json|\.threads\.json\.[0-9]+\.tmp)')
def config_tree(): return {str(p.relative_to(B / 'config')): sha(p) for p in sorted((B / 'config').rglob('*')) if not relay_writes.fullmatch(p.relative_to(B / 'config').as_posix()) and p.is_file()}

# 候補イメージ：ローカルにあり、ラベルのコミットが一致すること(main から作った証拠)
image = json.loads(run(['docker', 'image', 'inspect', TAG]))[0]
label = (image['Config'].get('Labels') or {}).get('org.opencontainers.image.revision', '')
assert label.lower().startswith(COMMIT) or COMMIT.startswith(label.lower()) and len(label) >= 12, 'イメージのラベル revision(' + label + ')が指定のコミットと違います'
c = inspect(); baseline = c['Config']['Image']; assert baseline != TAG, '既にこの版が動いています'
P = {'base': str(B), 'baseline': baseline, 'baselineId': c['Image'], 'tag': TAG, 'tagId': image['Id'], 'commit': COMMIT,
     'envHash': sha(B / '.env'), 'composeHash': sha(B / 'compose.yaml'), 'runtimeBefore': runtime(), 'configBefore': config_tree()}
save('plan.json', P)

def guard():
    c = inspect(); assert c['Config']['Image'] == P['baseline'] and c['Image'] == P['baselineId'], '反映の途中で動いている版が変わりました(ほかの反映と重なっています)'
    assert sha(B / '.env') == P['envHash'] and sha(B / 'compose.yaml') == P['composeHash'], '反映の途中で .env か compose.yaml が変わりました(ほかの反映と重なっています)'
    assert runtime() == P['runtimeBefore'], '反映の途中で動いているファイルが変わりました(ほかの反映と重なっています)'
    assert config_tree() == P['configBefore'], '反映の途中で config/ が変わりました(ほかの作業と重なっています)'
def healthy(tag):
    for _ in range(45):
        c = inspect()
        if c['Config']['Image'] == tag and c['State'].get('Health', {}).get('Status') == 'healthy': return c
        time.sleep(1)
    raise RuntimeError('アプリが正常(healthy)になりませんでした')
def snapshot():
    result = {'files': {}, 'databases': {}}; data = B / 'state'
    for p in data.rglob('*'):
        if not p.is_file() or p.name.endswith(('-shm', '-wal')): continue
        rel = str(p.relative_to(data))
        if p.suffix != '.sqlite3': result['files'][rel] = sha(p); continue
        db = sqlite3.connect(p.as_uri() + '?mode=ro', uri=True); assert db.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'; tables = {}
        for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"):
            rows = db.execute('SELECT * FROM "' + name.replace('"', '""') + '"').fetchall(); raw = '\n'.join(sorted(json.dumps(row, ensure_ascii=False, default=lambda x: x.hex()) for row in rows)); tables[name] = {'rows': len(rows), 'sha256': hashlib.sha256(raw.encode()).hexdigest()}
        db.close(); result['databases'][rel] = tables
    return result
def mail_tables():
    db = sqlite3.connect((B / 'state/mailbox/mail.sqlite3').as_uri() + '?mode=ro', uri=True)
    names = sorted(n for (n,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"))
    counts = {n: db.execute('SELECT count(*) FROM "' + n + '"').fetchone()[0] for n in ('send_grants', 'outgoing', 'grants', 'department_grants') if n in names}
    schema = db.execute("SELECT value FROM meta WHERE key='schema'").fetchone()[0]; db.close()
    return names, counts, schema
def staff_count():
    accounts = json.loads((B / 'state/accounts/accounts.json').read_text())['accounts'].values()
    return sum(a.get('accountType') == 'temporary_staff' and a['status'] == 'active' for a in accounts), len(accounts)
guard(); bk = run(['docker', 'exec', 'iyakusai-app', 'node', '--disable-warning=ExperimentalWarning', 'dist/server/ops/backup.js']); (R / 'backup.log').write_text(bk + '\n'); m = re.search(r'iyakusai-app-\d{8}T\d{6}Z', bk); assert m
folder = B / 'backups' / m[0]; manifest = json.loads((folder / 'manifest.json').read_text())
for name, f in manifest['files'].items(): assert sha(folder / name) == f['sha256'] and (folder / name).stat().st_size == f['bytes']
save('backup-verified.json', {'backup': m[0], 'verifiedFiles': len(manifest['files']), 'counts': manifest['counts']})
guard(); raw = (B / '.env').read_bytes(); old = ('IYAKUSAI_APP_TAG=' + P['baseline'].split(':', 1)[1]).encode(); new = ('IYAKUSAI_APP_TAG=' + P['tag'].split(':', 1)[1]).encode(); assert raw.splitlines().count(old) == 1, '.env の IYAKUSAI_APP_TAG が動いている版と違います'
new_raw = b''.join(new + line[len(old):] if line.rstrip(b'\r\n') == old else line for line in raw.splitlines(keepends=True))
(R / '.env.before').write_bytes(raw); (R / '.env.before').chmod(0o600)
changed = False; stopped = False
try:
    staff_before = staff_count()
    run(['docker', 'compose', 'stop', 'iyakusai-app']); stopped = True
    before = snapshot(); save('state-before.json', before)
    tables_before = mail_tables()
    assert (B / '.env').read_bytes() == raw and sha(B / 'compose.yaml') == P['composeHash']
    (B / '.env').write_bytes(new_raw); changed = True
    run(['docker', 'compose', 'create', '--force-recreate', '--no-build', '--pull', 'never', 'iyakusai-app'])
    between = snapshot(); assert before == between, '止めて切り替えている間にデータが変わりました'; save('state-after-create.json', between)
    made = inspect(); assert made['Config']['Image'] == P['tag'] and made['Image'] == P['tagId'], '作り直したコンテナのイメージが、ラベルを確かめた候補と違います'
    run(['docker', 'compose', 'start', 'iyakusai-app']); c = healthy(P['tag'])
    after = runtime()
    assert c['Image'] == P['tagId'], '動いているコンテナのイメージが、ラベルを確かめた候補と違います(別のイメージ?)'
    assert sha(B / 'compose.yaml') == P['composeHash'] and (B / '.env').read_bytes() == new_raw and config_tree() == P['configBefore']
    names, counts, schema = mail_tables()
    # 再開直後の送信(outgoing)は失敗ではない。比べるのは前からある権限の表だけ(足された表には前の件数が無い)
    grants = lambda c: {k: v for k, v in c.items() if k != 'outgoing' and k in tables_before[1]}
    # mail.sqlite3 に足された表は名前を問わず許し、結果の mailTablesAdded に名前を残す(2026-12-11。それまでは message_due・
    # reply_targets だけを許し、表が増える版のたびに道具を直していた)。既存の表が消えない・meta の schema が同じ・
    # 前からある権限の表の件数が同じ、は今までどおり確かめる。
    added = set(names) - set(tables_before[0]); missing = set(tables_before[0]) - set(names)
    assert schema == tables_before[2] and not missing and grants(counts) == grants(tables_before[1]), '受信箱の表か権限の件数が切り替えで変わりました ' + str(sorted(added)) + str(sorted(missing))
    staff_after = staff_count()
    result = {'deployed': True, 'tag': P['tag'], 'imageId': c['Image'], 'commit': COMMIT, 'healthy': True, 'restarts': c['RestartCount'], 'runtimeFiles': len(after), 'changedOrAddedRuntimeFiles': sum(1 for p, h in after.items() if P['runtimeBefore'].get(p) != h), 'removedRuntimeFiles': sorted(set(P['runtimeBefore']) - set(after)), 'grantsKept': counts, 'mailTablesAdded': sorted(set(names) - set(tables_before[0])), 'allStateUnchangedWhileSwitching': True, 'verifiedTables': sum(len(v) for v in before['databases'].values()), 'verifiedOtherFiles': len(before['files']), 'temporaryStaffActiveBefore': staff_before[0], 'temporaryStaffActiveAfter': staff_after[0], 'totalAccounts': staff_after[1], 'backup': m[0], 'rollbackImage': P['baseline']}
    P['runtimeAfter'] = after; save('plan.json', P)
    save('deployment-result.json', result); print(json.dumps(result, ensure_ascii=False))
except Exception as error:
    # 元の版へ戻す。.env は自分が書いたままのときだけ戻す。データの形式は変えていないので、台帳・写真・アカウントは戻さない。
    if changed and (B / '.env').read_bytes() == new_raw and sha(B / 'compose.yaml') == P['composeHash']: (B / '.env').write_bytes(raw)
    if stopped:
        run(['docker', 'compose', 'up', '-d', '--no-deps', 'iyakusai-app']); healthy(P['baseline'])
        save('rollback.json', {'image': P['baseline'], 'dataRestored': False, 'error': str(error)})
    raise
