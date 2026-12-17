import { randomUUID } from "node:crypto";
import { harnessCommand } from "./binary.js";

export interface LearningRecord {
  sessionId?: string;
  timestamp: string;
  task: string;
  client: string;
  stages: string[];
  learnings: string[];
  status: "success" | "partial" | "failed";
  receipt: HarnessRunReceipt;
}

export interface HarnessRunReceipt {
  schemaVersion: 1;
  launchStatus: "success" | "partial" | "failed";
  completionRequested: boolean;
  completionObserved: boolean;
  completionStates: string[];
  workEvidence: "not_checked";
}

export function recordAutoImprovement(record: LearningRecord): { recorded: boolean; path?: string } {
  try {
    return harnessCommand(["usage-record", "--client", record.client, "--session", record.sessionId ?? randomUUID(),
      "--agent", "harness-operator", "--runbook", "orchestrate-agents", "--cli", "herdr-jev",
      "--outcome", record.status === "failed" ? "failure" : record.status === "partial" ? "partial" : "success_unverified"]);
  } catch {
    return { recorded: false };
  }
}
