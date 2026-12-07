/**
 * 定期実行(設計 3章)。1分ごとに時刻を見て、メンバーごとのタイムゾーンで
 * 朝・日中の検出・夕方のジョブを1回ずつ動かす。常駐する AI はいない。
 */
import { detectJob } from './detect.ts';
import { evening, morning } from './flows.ts';
import { claimJob, listMembers } from './ledger.ts';
import { isWeekend, localDate, localHM } from './time.ts';
import type { Ctx } from './types.ts';

const toMin = (hm: string): number => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));

export async function tick(ctx: Ctx): Promise<void> {
  const now = ctx.now();
  for (const member of listMembers(ctx)) {
    const date = localDate(now, member.tz);
    if (isWeekend(date)) continue;
    const min = toMin(localHM(now, member.tz));
    const morningMin = toMin(ctx.cfg.morningAt);
    const eveningMin = toMin(ctx.cfg.eveningAt);
    try {
      // 止まっていても(手元のマシンが寝ていた等)、その日のうちなら1回だけ追いかけて実行する。
      // 朝の計画は夕方の確認の1時間前まで、夕方の確認はその日の終わりまで
      if (min >= morningMin && min < eveningMin - 60 && claimJob(ctx, member.id, 'morning', date)) await morning(ctx, member);
      if (min >= eveningMin && claimJob(ctx, member.id, 'evening', date)) await evening(ctx, member);
      if (min >= morningMin && min <= eveningMin) {
        const slot = `${date}#${Math.floor((min - morningMin) / ctx.cfg.detectEveryMin)}`;
        if (claimJob(ctx, member.id, 'detect', slot)) await detectJob(ctx, member);
      }
    } catch (e) {
      ctx.log(`定期実行に失敗: ${member.name}`, e);
    }
  }
}

export function startScheduler(ctx: Ctx): NodeJS.Timeout {
  let running = false;
  const run = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await tick(ctx);
    } finally {
      running = false;
    }
  };
  void run();
  return setInterval(run, 60_000);
}
