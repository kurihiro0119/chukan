/** メモリ上の Linear。デモとテストで本物の代わりに使う。 */
import { randomUUID } from 'node:crypto';
import type { LinearIssue, LinearPort, LinearState, StateType } from '../types.ts';

export const FAKE_TEAM = 'team-eng';
export const FAKE_STATES: LinearState[] = [
  { id: 'st-backlog', name: 'Backlog', type: 'backlog', position: 0 },
  { id: 'st-todo', name: 'Todo', type: 'unstarted', position: 1 },
  { id: 'st-progress', name: 'In Progress', type: 'started', position: 2 },
  { id: 'st-review', name: 'In Review', type: 'started', position: 3 },
  { id: 'st-done', name: 'Done', type: 'completed', position: 4 },
  { id: 'st-canceled', name: 'Canceled', type: 'canceled', position: 5 },
];

export class FakeLinear implements LinearPort {
  issues = new Map<string, LinearIssue>();
  users = new Map<string, string>();
  /** setState の呼び出し履歴(テストで検証する) */
  writes: { issueId: string; stateId: string }[] = [];
  failWrites = false;
  now: () => Date = () => new Date();
  private seq = 500;

  add(partial: Partial<LinearIssue> & { identifier: string; title: string; assigneeId: string; stateName?: string }): LinearIssue {
    const state = FAKE_STATES.find((s) => s.name === (partial.stateName ?? 'Todo'))!;
    const issue: LinearIssue = {
      id: `lin-${partial.identifier}`, description: null, url: `https://linear.app/demo/issue/${partial.identifier}`,
      priority: 3, estimate: null, dueDate: null, updatedAt: this.now().toISOString(), startedAt: null, completedAt: null,
      teamId: FAKE_TEAM, creator: null, labels: [], links: [],
      state: { id: state.id, name: state.name, type: state.type },
      ...partial,
    };
    this.issues.set(issue.id, issue);
    return issue;
  }

  /** Linear 側で誰かがステータスを変えた、という状況を作る。 */
  moveByKey(identifier: string, stateName: string): LinearIssue | null {
    const issue = [...this.issues.values()].find((i) => i.identifier.toLowerCase() === identifier.toLowerCase());
    const state = FAKE_STATES.find((s) => s.name.toLowerCase() === stateName.toLowerCase());
    if (!issue || !state) return null;
    this.apply(issue, state);
    return issue;
  }

  private apply(issue: LinearIssue, state: LinearState): void {
    const at = this.now().toISOString();
    issue.state = { id: state.id, name: state.name, type: state.type as StateType };
    issue.updatedAt = at;
    if (state.type === 'started' && !issue.startedAt) issue.startedAt = at;
    issue.completedAt = state.type === 'completed' ? at : null;
  }

  async resolveUserId(email: string): Promise<string | null> {
    return this.users.get(email) ?? null;
  }
  async listAssignedIssues(userId: string): Promise<LinearIssue[]> {
    return [...this.issues.values()].filter((i) => i.assigneeId === userId && i.state.type !== 'canceled').map((i) => structuredClone(i));
  }
  async getIssue(id: string): Promise<LinearIssue | null> {
    const i = this.issues.get(id);
    return i ? structuredClone(i) : null;
  }
  async listStates(): Promise<LinearState[]> {
    return FAKE_STATES;
  }
  async setState(issueId: string, stateId: string): Promise<void> {
    if (this.failWrites) throw new Error('Linear API エラー (503)');
    const issue = this.issues.get(issueId);
    const state = FAKE_STATES.find((s) => s.id === stateId);
    if (!issue || !state) throw new Error('not found');
    this.writes.push({ issueId, stateId });
    this.apply(issue, state);
  }
  async createIssue(input: { teamId: string; title: string; description: string; assigneeId: string }): Promise<LinearIssue> {
    const identifier = `ENG-${++this.seq}`;
    const issue = this.add({ identifier, title: input.title, description: input.description, assigneeId: input.assigneeId, id: `lin-${randomUUID()}` });
    return structuredClone(issue);
  }
  async defaultTeamId(): Promise<string | null> {
    return FAKE_TEAM;
  }
}
