import { z } from 'zod';
import type { MCPTool } from '../mcp';

// Linear Connector Tools
// Requires: LINEAR_API_KEY in .env

const linearGQL = async (query: string, variables: Record<string, any> = {}) => {
  const token = process.env.LINEAR_API_KEY;
  if (!token) throw new Error('Missing LINEAR_API_KEY');
  const res = await fetch('https://api.linear.app/graphql', {
    method: 'POST',
    headers: {
      Authorization: token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`Linear API error: ${await res.text()}`);
  const envelope = await res.json();
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('Invalid Linear GraphQL response');
  }
  if ('errors' in envelope && (!Array.isArray(envelope.errors) || envelope.errors.length > 0)) {
    throw new Error('Linear GraphQL response contains errors');
  }
  return envelope;
};

const linearListIssuesToolInputSchema = z.object({
  first: z.number().int().min(1).max(100).optional().default(20),
  states: z.array(z.string()).optional(),
});

export const linearListIssuesTool: MCPTool = {
  name: 'linear_list_issues',
  retrySafe: true,
  description: 'List your assigned Linear issues',
  inputSchema: linearListIssuesToolInputSchema,
  outputSchema: z.object({
    issues: z.array(z.any()),
    count: z.number(),
    error: z.string().nullable(),
  }),
  handler: async (raw) => {
    const input = linearListIssuesToolInputSchema.parse(raw);
    try {
      const data = await linearGQL(`
        query($first: Int) {
          viewer {
            assignedIssues(first: $first) {
              nodes {
                id title state { name } priority url createdAt updatedAt
                team { name }
              }
            }
          }
        }
      `, { first: input.first });
      const issues = data?.data?.viewer?.assignedIssues?.nodes;
      if (!Array.isArray(issues)) throw new Error('Missing Linear assigned issue nodes');
      return { issues, count: issues.length, error: null };
    } catch (e: any) {
      return { issues: [], count: 0, error: e.message };
    }
  },
};

const linearCreateIssueToolInputSchema = z.object({
  teamId: z.string(),
  title: z.string(),
  description: z.string().optional(),
  priority: z.number().min(0).max(4).optional().default(0),
});

export const linearCreateIssueTool: MCPTool = {
  name: 'linear_create_issue',
  description: 'Create a new issue in a Linear team',
  inputSchema: linearCreateIssueToolInputSchema,
  outputSchema: z.object({
    success: z.boolean(),
    issueId: z.string().nullable(),
    url: z.string().nullable(),
    error: z.string().nullable(),
  }),
  handler: async (raw) => {
    const input = linearCreateIssueToolInputSchema.parse(raw);
    try {
      const data = await linearGQL(`
        mutation($teamId: String!, $title: String!, $description: String, $priority: Int) {
          issueCreate(input: { teamId: $teamId, title: $title, description: $description, priority: $priority }) {
            success
            issue { id url }
          }
        }
      `, input);
      const result = data?.data?.issueCreate;
      if (result?.success !== true || typeof result.issue?.id !== 'string' ||
          !result.issue.id || typeof result.issue?.url !== 'string' || !result.issue.url) {
        throw new Error('Linear issue creation not confirmed');
      }
      return { success: true, issueId: result.issue.id, url: result.issue.url, error: null };
    } catch (e: any) {
      return { success: false, issueId: null, url: null, error: e.message };
    }
  },
};
