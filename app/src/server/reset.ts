import path from 'node:path';
import { loadConfig } from './config.js';
import { createSeedState } from './domain/seed.js';
import { createFullDemoSeedState } from './demo-extras/index.js';
import { StateStore } from './domain/store.js';
import { createLineSeedState } from './line/seed.js';
import { openLineReads } from './line/reads.js';
import { LineStore } from './line/store.js';

// Overwrites the local demo data file with fresh synthetic sample data.
// Demo mode only: sample reset is disabled whenever trusted-proxy mode is configured.
const config = loadConfig(process.env, { demoData: 'full' });
if (config.auth.mode !== 'demo') {
  console.error('サンプルの初期化はデモモード専用です。trusted-proxy モードの設定では実行できません。');
  process.exit(1);
}
// The demo's full data (SMM_DEMO_DATA=full, the default) keeps its extra layer: the persona with every permission and its mail.
const fresh = config.demoData === 'full' ? createFullDemoSeedState : createSeedState;
const store = new StateStore(await fresh(new Date().toISOString()), config.dataFile);
store.replace(store.current);
if (config.line.mode === 'mock') {
  const lineSeed = createLineSeedState(new Date().toISOString(), { replyGrants: true });
  new LineStore(lineSeed, config.line.dataFile).replace(lineSeed);
  // Where each person read up to goes with the conversations it pointed into.
  const reads = openLineReads(path.dirname(config.line.dataFile), new Date().toISOString());
  reads?.clear(new Date().toISOString());
  reads?.close();
}
console.log('合成サンプルデータを初期化しました。');
