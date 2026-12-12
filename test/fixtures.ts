import type { Agent, Task } from "../src/types.ts";

export function task(over: Partial<Task> = {}): Task {
  return {
    id: "t1",
    url: "https://notion.so/t1",
    taskId: 1,
    name: "Research the best NZ broadband plans and summarise",
    status: "Queued",
    outcome: null,
    result: "",
    successCriteria: "Short table with prices",
    agentIds: [],
    parentIds: [],
    subTaskIds: [],
    hopCount: 0,
    attempts: 0,
    needsApproval: false,
    deadline: null,
    createdTime: "2026-12-12T00:00:00Z",
    lastEditedTime: "2026-12-12T00:00:00Z",
    ...over,
  };
}

export function agent(over: Partial<Agent> & { id: string; name: string }): Agent {
  return {
    wakeMethod: "Schedule only",
    wakesInstantly: false,
    typicalResponse: "Minutes",
    dataAllowed: "No personal data",
    goodAt: "",
    notFor: "",
    canReach: "",
    notes: "",
    ...over,
  };
}

export const AGENTS: Agent[] = [
  agent({ id: "duet", name: "Claude Duet", typicalResponse: "Hours", dataAllowed: "Anything", goodAt: "Research and reading, summaries, drafting messages, planning, editing Notion pages" }),
  agent({ id: "dot", name: "ChatGPT Dot", goodAt: "Research and source checking, comparisons, writing, summaries" }),
  agent({ id: "hermes", name: "Hermes", wakeMethod: "Webhook", wakesInstantly: true, typicalResponse: "Seconds", dataAllowed: null }),
];
