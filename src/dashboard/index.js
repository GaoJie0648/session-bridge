import fs from 'node:fs/promises';

import { listRecentAcrossProviders, lookupSession } from '../providers/registry.js';
import { openRow } from './open.js';
import { collectSnapshot } from './snapshot.js';

export { runDashboard } from './app.js';
export { openDashboardPane } from './open.js';

/** 把儀表板接到實際的任務儲存與各工具的 session 紀錄 */
export const createDashboardDeps = ({ home, registry, store, cwd }) => {
  const files = new Map();
  const transcripts = new Map();
  const fileOf = async (row) => {
    if (row.file) return row.file;
    if (!row.sessionId) return null;
    const key = `${row.provider}:${row.sessionId}`;
    if (!files.has(key)) {
      const found = (await lookupSession(registry.get(row.provider), row.sessionId))?.file ?? null;
      if (!found) return null;
      files.set(key, found);
    }
    return files.get(key);
  };
  return {
    collect: (all) => collectSnapshot({
      store, registry, cwd, all, listRecent: (options) => listRecentAcrossProviders(registry, options),
    }),
    readEntries: async (row) => {
      const file = await fileOf(row);
      if (!file) return [];
      // 檔案沒變就沿用上次解析的結果，跟看時不必每次重讀整份 transcript
      const stat = await fs.stat(file);
      const version = `${stat.mtimeMs}:${stat.size}`;
      const cached = transcripts.get(file);
      if (cached?.version === version) return cached.entries;
      const entries = await registry.get(row.provider).readEntries(file);
      transcripts.clear();
      transcripts.set(file, { version, entries });
      return entries;
    },
    open: (row, force) => openRow(row, { registry, store, home, force }),
  };
};
