/** 3行まとめ(何を / なぜ今 / 完了条件)。AI が使えないときは定型文で埋める。 */
import { patchTask } from './ledger.ts';
import type { Ranked } from './planner.ts';
import type { Ctx, Kind, SummaryOutput, Task } from './types.ts';

const DONE: Record<Kind, string> = {
  review: '承認か修正依頼を返す。まず差分の全体像を確認する',
  reply: '返信を送る。まず元のメッセージを読み直す',
  decision: '結論を依頼者に伝える。まず判断材料を一覧にする',
  impl: 'レビューに出せる状態にする。まず変更する箇所を特定する',
};

export function fallbackSummary(r: Ranked): SummaryOutput {
  const t = r.task;
  const who = t.requester_name ? `${t.requester_name}さんの依頼: ` : '';
  const verb = { review: 'レビューする', reply: '返信する', decision: '判断する', impl: '進める' }[t.kind];
  return {
    what: `${who}「${t.title}」を${verb}`,
    why: r.reasons.length ? r.reasons.join('、') : '今日の空き時間に収まり、順番が回ってきた',
    done: DONE[t.kind],
    estimate_min: null,
  };
}

export function threeLines(t: Task): string[] {
  return [`何を: ${t.sum_what ?? t.title}`, `なぜ今: ${t.sum_why ?? '計画の次の1件'}`, `完了条件: ${t.sum_done ?? DONE[t.kind]}`];
}

export function label(t: Task): string {
  return t.key ? `${t.key} ${t.title}` : t.title;
}

/**
 * 計画に入ったタスクの3行まとめを作って保存する。AI を呼ぶのは1回だけ。
 * 「なぜ今」は毎回ルールの事実から作り直す(待ち時間や期限は日々変わるため)。
 */
export async function ensureSummaries(ctx: Ctx, ranked: Ranked[], today: string): Promise<void> {
  let generated = new Map<string, SummaryOutput>();
  if (ctx.llm && ranked.length) {
    try {
      generated = await ctx.llm.summarize(
        ranked.map((r) => ({
          id: r.task.id, kind: r.task.kind, title: r.task.title, requester: r.task.requester_name,
          reasons: r.reasons, excerpt: r.task.excerpt, needEstimate: r.task.estimate_min === null,
        })),
        today,
      );
    } catch (e) {
      ctx.log('3行まとめの生成に失敗。定型文で代用します', e);
    }
  }
  for (const r of ranked) {
    const fb = fallbackSummary(r);
    const g = generated.get(r.task.id);
    const patch: Partial<Task> = {
      sum_what: g?.what ?? r.task.sum_what ?? fb.what,
      sum_why: g?.why ?? fb.why,
      sum_done: g?.done ?? r.task.sum_done ?? fb.done,
    };
    if (g?.estimate_min && r.task.estimate_min === null) {
      patch.estimate_min = Math.min(480, Math.max(5, Math.round(g.estimate_min)));
      patch.estimate_src = 'ai';
    }
    r.task = patchTask(ctx, r.task.id, patch);
  }
}
