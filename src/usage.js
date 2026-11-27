import { lookupSession } from './providers/registry.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultHome } from './config.js';
import { atomicJson, logError, orElse, readJsonOr } from './util.js';

const DAY_MS = 24 * 60 * 60 * 1000;

const emptyTotals = () => ({
  sessions: 0,
  turns: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  latestModel: null,
  latestRateLimits: null,
});

const readCached = async (provider, file, cache) => {
  if (!provider.readUsage) return {};
  const stat = await fs.stat(file).catch(() => null);
  const saved = cache?.[file];
  if (stat && saved?.size === stat.size && saved.mtimeMs === stat.mtimeMs && saved.usage) {
    return { usage: saved.usage };
  }
  const usage = await orElse(provider.readUsage, null)(file);
  const entry = stat && usage ? [file, { size: stat.size, mtimeMs: stat.mtimeMs, usage }] : null;
  return { usage, entry };
};

const summarize = async (provider, cutoff, cache) => {
  const sessions = (await orElse(provider.listSessions, [])())
    .filter((item) => Date.parse(item.updatedAt) >= cutoff)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  let totals = emptyTotals();
  const changes = [];
  for (const session of sessions) {
    const { usage, entry } = await readCached(provider, session.file, cache);
    if (entry) changes.push(entry);
    if (!usage) continue;
    totals = {
      sessions: totals.sessions + 1,
      turns: totals.turns + Number(usage.turns ?? 0),
      inputTokens: totals.inputTokens + Number(usage.inputTokens ?? 0),
      outputTokens: totals.outputTokens + Number(usage.outputTokens ?? 0),
      cacheReadTokens: totals.cacheReadTokens + Number(usage.cacheReadTokens ?? 0),
      latestModel: totals.latestModel || usage.model || null,
      latestRateLimits: totals.latestRateLimits || usage.rateLimits || null,
    };
  }
  return { totals, changes };
};

const readCache = (file) => readJsonOr(file, {}).catch((error) => {
  if (error instanceof SyntaxError) return {};
  throw error;
});

const mergeCache = async (file, changes) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const lock = file + '.lock';
  const deadline = Date.now() + 1000;
  while (true) {
    try {
      await fs.mkdir(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST' || Date.now() >= deadline) throw error;
      await delay(20);
    }
  }
  try {
    const latest = await readCache(file);
    await atomicJson(file, { ...latest, ...Object.fromEntries(changes) });
  } finally {
    await fs.rmdir(lock);
  }
};

const getSummary = async (registry, home, source, days) => {
  const cutoff = Date.now() - Math.max(1, Math.min(90, days)) * DAY_MS;
  const providers = source && source !== 'all' ? [registry.get(source)] : registry.all();
  const file = path.join(home, 'cache', 'usage.json');
  const cache = await readCache(file).catch(() => ({}));
  const results = [];
  for (const provider of providers) {
    results.push({ name: provider.name, ...await summarize(provider, cutoff, cache) });
  }
  const changes = results.flatMap((result) => result.changes);
  if (changes.length) {
    await mergeCache(file, changes).catch(logError);
  }
  const summary = Object.fromEntries(results.map(({ name, totals }) => [name, totals]));
  return {
    scope: 'summary',
    days,
    providers: summary,
  };
};

/**
 * 輕量用量查詢：支援查單一 task、單一 session，或近期各 provider 彙總
 */
export const createUsageTools = ({ registry, taskStore, home = defaultHome() }) => {
  const getUsage = async ({ task_id, source, id, days = 7 } = {}) => {
    if (task_id) {
      const task = await taskStore.read(task_id);
      let liveUsage = task.usage;
      const sessionId = task.sessions?.[task.provider];
      if (sessionId && registry.has(task.provider)) {
        const provider = registry.get(task.provider);
        const found = await lookupSession(provider, sessionId);
        if (found && provider.readUsage) {
          liveUsage = await orElse(provider.readUsage, task.usage)(found.file);
        }
      }
      return {
        scope: 'task',
        taskId: task.id,
        provider: task.provider,
        status: task.status,
        model: liveUsage?.model ?? task.model,
        effort: task.effort,
        usage: liveUsage ?? null,
      };
    }

    if (source && id) {
      const provider = registry.get(source);
      const found = await lookupSession(provider, id);
      if (!found) throw new Error(`找不到 ${source} session：${id}`);
      const usage = provider.readUsage ? await provider.readUsage(found.file) : null;
      return {
        scope: 'session',
        source,
        id: found.id,
        title: found.title,
        updatedAt: found.updatedAt,
        usage,
      };
    }

    return getSummary(registry, home, source, days);
  };

  return { getUsage };
};
