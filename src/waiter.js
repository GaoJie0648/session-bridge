import { watch as watchDirectory } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const pause = (ms, signal) => delay(ms, undefined, { signal });

export const waitForMessages = async ({
  messaging, mailbox, address, isAbandoned, sleep = pause, watch = watchDirectory,
  pollMs = 20_000, maxWaitMs = 6 * 60 * 60 * 1000, maxPolls = Infinity, now = Date.now,
}) => {
  const deadline = now() + maxWaitMs;
  const token = await mailbox.claimWaiter(address);
  const dir = mailbox.newDir(address);
  await mkdir(dir, { recursive: true });
  let wake;
  let watcher;
  try {
    try {
      watcher = watch(dir, () => wake?.());
      watcher.on('error', () => wake?.());
    } catch {
      // 網路磁碟可能不支援監看，仍可由保底輪詢接收訊息。
    }
    let polls = 0;
    while (polls < maxPolls && now() < deadline) {
      let changed = false;
      const event = new Promise((resolve) => {
        wake = () => { changed = true; resolve(); };
      });
      if (isAbandoned() || (await mailbox.waiterToken(address)) !== token) return [];
      const messages = await messaging.takeNew(address);
      if (messages.length) return messages;
      const remaining = deadline - now();
      if (remaining <= 0) break;
      if (changed) continue;
      const timer = new AbortController();
      try {
        await Promise.race([event, sleep(Math.min(pollMs, remaining), timer.signal)]);
        if (!changed) polls += 1;
      } finally {
        timer.abort();
      }
    }
    return [];
  } finally {
    watcher?.close();
  }
};
