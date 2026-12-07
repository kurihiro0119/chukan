/**
 * 本人の操作の受け口。Slack のボタン、Slack DM の文章、Web のボタンはすべてここに来る。
 * ここから先で AI を呼ぶのは「計画を組み直す」だけ。
 */
import {
  UserError, acceptCandidate, acceptPlan, answerEvening, boardLink, completeTask, fileToLinear, rejectCandidate,
  replan, sendNext, skipTask, startTask, swapMenu, swapOut, unhold, displayCol,
} from './flows.ts';
import { activeTasks, findOwnTask, notify, recordIncoming } from './ledger.ts';
import type { Ctx, Member, Outcome } from './types.ts';

const EVENING: Outcome[] = ['done', 'interrupted', 'misestimate', 'blocked'];

const say = (ctx: Ctx, member: Member, text: string): Promise<void> =>
  notify(ctx, member, { kind: 'reply', blocks: [{ t: 'text', text }] });

/** ボタン1つ分の操作。id は 'verb:引数' の形。 */
export async function dispatch(ctx: Ctx, member: Member, actionId: string): Promise<{ warning?: string }> {
  const [verb, arg, extra] = actionId.split(':');
  const need = (): string => {
    if (!arg) throw new UserError('対象のタスクが指定されていません。');
    return arg;
  };
  switch (verb) {
    case 'plan.ok': await acceptPlan(ctx, member); return {};
    case 'plan.swap': await swapMenu(ctx, member); return {};
    case 'replan': await replan(ctx, member); return {};
    case 'next': await sendNext(ctx, member); return {};
    case 'swapout': await swapOut(ctx, member, need()); return {};
    case 'start': {
      const r = await startTask(ctx, member, need());
      return { warning: r.warning };
    }
    case 'done': await completeTask(ctx, member, need(), true); return {};
    case 'skip': await skipTask(ctx, member, need()); return {};
    case 'accept': acceptCandidate(ctx, member, need()); return {};
    case 'reject': rejectCandidate(ctx, member, need()); return {};
    case 'file': await fileToLinear(ctx, member, need()); return {};
    case 'unhold': unhold(ctx, member, need()); return {};
    case 'ev':
      if (!EVENING.includes(extra as Outcome)) throw new UserError('不明な回答です。');
      await answerEvening(ctx, member, need(), extra as Outcome);
      return {};
    default: throw new UserError(`不明な操作です: ${verb}`);
  }
}

const HELP = '使い方: 「ENG-123 終わった」で完了報告、「次」で次の1件、「組み直す」で計画の作り直し、「ボード」でカンバンのリンクを返します。';

/** DM に書かれた文章。決まった言い回しだけをルールで読む(AI は呼ばない)。 */
export async function handleText(ctx: Ctx, member: Member, text: string): Promise<void> {
  recordIncoming(ctx, member, text);
  const key = text.match(/[A-Za-z][A-Za-z0-9]*-\d+/)?.[0];
  try {
    if (/終わ|おわ|完了|できた|done|finished/i.test(text)) {
      let ref = key;
      if (!ref) {
        const doing = activeTasks(ctx, member.id).filter((t) => displayCol(t) === 'doing');
        if (doing.length !== 1) return await say(ctx, member, 'どのタスクが終わりましたか?「ENG-123 終わった」のようにキーを付けて教えてください。');
        ref = doing[0]!.id;
      }
      if (!findOwnTask(ctx, member, ref)) return await say(ctx, member, `${ref} はあなたのタスクに見つかりませんでした。`);
      await completeTask(ctx, member, ref, true);
    } else if (/組み直|計画|replan/i.test(text)) {
      await replan(ctx, member);
    } else if (/^\s*(次|next)|次は|次の/i.test(text)) {
      await sendNext(ctx, member);
    } else if (/ボード|カンバン|board/i.test(text)) {
      await notify(ctx, member, { kind: 'reply', blocks: [{ t: 'link', url: boardLink(ctx, member), label: 'ボードを開く' }] });
    } else {
      await say(ctx, member, HELP);
    }
  } catch (e) {
    if (!(e instanceof UserError)) ctx.log('DM の処理に失敗', e);
    await say(ctx, member, e instanceof UserError ? e.message : 'うまく処理できませんでした。少し待ってからもう一度試してください。');
  }
}
