/** Linear の GraphQL API。タスクの正はここにある。 */
import { hmacHex, safeEqual } from '../crypto.ts';
import type { LinearIssue, LinearPort, LinearState, StateType } from '../types.ts';

const ISSUE = `id identifier title description url priority estimate dueDate updatedAt startedAt completedAt
  assignee { id } team { id } state { id name type } creator { id name }
  labels { nodes { name } } attachments { nodes { url } }`;

interface RawIssue {
  id: string; identifier: string; title: string; description: string | null; url: string;
  priority: number; estimate: number | null; dueDate: string | null; updatedAt: string;
  startedAt: string | null; completedAt: string | null;
  assignee: { id: string } | null; team: { id: string };
  state: { id: string; name: string; type: StateType };
  creator: { id: string; name: string } | null;
  labels: { nodes: { name: string }[] }; attachments: { nodes: { url: string }[] };
}

const toIssue = (r: RawIssue): LinearIssue => ({
  id: r.id, identifier: r.identifier, title: r.title, description: r.description, url: r.url,
  priority: r.priority, estimate: r.estimate, dueDate: r.dueDate, updatedAt: r.updatedAt,
  startedAt: r.startedAt, completedAt: r.completedAt,
  assigneeId: r.assignee?.id ?? null, teamId: r.team.id, state: r.state, creator: r.creator,
  labels: r.labels.nodes.map((l) => l.name), links: r.attachments.nodes.map((a) => a.url),
});

export class LinearClient implements LinearPort {
  private apiKey: string;
  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  private async gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await fetch('https://api.linear.app/graphql', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // 個人 API キーはそのまま、OAuth トークンは Bearer を付ける
        authorization: this.apiKey.startsWith('lin_api_') ? this.apiKey : `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ query, variables }),
    });
    const json = (await res.json().catch(() => null)) as { data?: T; errors?: { message: string }[] } | null;
    if (!res.ok || !json || json.errors?.length || !json.data) {
      throw new Error(`Linear API エラー (${res.status}): ${json?.errors?.map((e) => e.message).join('; ') ?? '応答を読めません'}`);
    }
    return json.data;
  }

  async resolveUserId(email: string): Promise<string | null> {
    const d = await this.gql<{ users: { nodes: { id: string }[] } }>(
      'query($filter: UserFilter) { users(filter: $filter) { nodes { id } } }',
      { filter: { email: { eq: email } } },
    );
    return d.users.nodes[0]?.id ?? null;
  }

  /** 未完了の全チケットと、直近7日に完了したもの。 */
  async listAssignedIssues(userId: string): Promise<LinearIssue[]> {
    const filter = {
      assignee: { id: { eq: userId } },
      or: [{ state: { type: { nin: ['completed', 'canceled'] } } }, { completedAt: { gt: '-P7D' } }],
    };
    const out: LinearIssue[] = [];
    let after: string | null = null;
    do {
      const d: { issues: { nodes: RawIssue[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } = await this.gql(
        `query($filter: IssueFilter, $after: String) { issues(first: 100, after: $after, filter: $filter) { nodes { ${ISSUE} } pageInfo { hasNextPage endCursor } } }`,
        { filter, after },
      );
      out.push(...d.issues.nodes.map(toIssue));
      after = d.issues.pageInfo.hasNextPage ? d.issues.pageInfo.endCursor : null;
    } while (after);
    return out;
  }

  async getIssue(id: string): Promise<LinearIssue | null> {
    try {
      const d = await this.gql<{ issue: RawIssue | null }>(`query($id: String!) { issue(id: $id) { ${ISSUE} } }`, { id });
      return d.issue ? toIssue(d.issue) : null;
    } catch (e) {
      if (String(e).includes('not found') || String(e).includes('Entity not found')) return null;
      throw e;
    }
  }

  async listStates(teamId: string): Promise<LinearState[]> {
    const d = await this.gql<{ workflowStates: { nodes: LinearState[] } }>(
      'query($filter: WorkflowStateFilter) { workflowStates(filter: $filter) { nodes { id name type position } } }',
      { filter: { team: { id: { eq: teamId } } } },
    );
    return d.workflowStates.nodes;
  }

  async setState(issueId: string, stateId: string): Promise<void> {
    const d = await this.gql<{ issueUpdate: { success: boolean } }>(
      'mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }',
      { id: issueId, input: { stateId } },
    );
    if (!d.issueUpdate.success) throw new Error('Linear のステータスを更新できませんでした');
  }

  async createIssue(input: { teamId: string; title: string; description: string; assigneeId: string }): Promise<LinearIssue> {
    const d = await this.gql<{ issueCreate: { success: boolean; issue: RawIssue | null } }>(
      `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${ISSUE} } } }`,
      { input },
    );
    if (!d.issueCreate.success || !d.issueCreate.issue) throw new Error('Linear に起票できませんでした');
    return toIssue(d.issueCreate.issue);
  }

  async defaultTeamId(userId: string): Promise<string | null> {
    const d = await this.gql<{ user: { teams: { nodes: { id: string }[] } } | null }>(
      'query($id: String!) { user(id: $id) { teams(first: 1) { nodes { id } } } }',
      { id: userId },
    );
    return d.user?.teams.nodes[0]?.id ?? null;
  }
}

/** Webhook の署名検証。生のボディに対する HMAC-SHA256(hex)。 */
export function verifyLinearSignature(secret: string, rawBody: Buffer, signature: string | undefined): boolean {
  return !!signature && safeEqual(signature, hmacHex(secret, rawBody));
}
