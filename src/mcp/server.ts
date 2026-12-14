import { createInterface } from "node:readline";
import { triageTaskWithJev } from "../triage/client.js";
import { resolveStageSpec } from "../pipelines/matrix.js";
import { planExecution } from "../pipelines/planner.js";
import { resolveDelegatedClient } from "../delegation/cross-harness.js";
import { runAgentCaptured, launchStageInHerdr, nativeStageEffort, applyWorkerProfile } from "../herdr/launcher.js";
import { createHerdrClient } from "../herdr/client.js";
import { validateMcpBriefFile } from "./brief-guard.js";
import { resolveHerdrContext } from "../herdr/context.js";
import { resolvePeerStage, converseWithPeer } from "../herdr/peer.js";
import { assertDecideMode, resolveDecideMode, summarizeObjective } from "../herdr/decide-mode.js";
import { ensureSupervisorRunning } from "../herdr/supervisor.js";
import type { ClientKind, RoleKind, TaskComplexity } from "../types/index.js";

import { evaluateQuestions, evaluateConfidenceGate, type JevQuestion } from "../triage/evaluator.js";
import { checkExecutionGuard, verifyContractAdvisory, checkSignalSufficiency } from "../orchestration/execution-guard.js";
import { filterCapabilitiesWithJev, type CapabilityKind } from "../routing/capability-filter.js";
import { compileClientCapabilityLaunch, resolveCapabilityPlan } from "../routing/capabilities-config.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: any;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: string | number | null;
  result?: any;
  error?: { code: number; message: string; data?: any };
}

const TOOLS = [
  {
    name: "herdr_plan",
    description: "Classify work with Jev and return the canonical AI Harness delegation decision separately from advisory model suggestions.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string" }, client: { type: "string" }, model: { type: "string" },
        availableModels: { type: "array", items: { type: "string" } },
        sourcePaneId: { type: "string" },
        role: { type: "string", enum: ["advisor", "executor", "reviewer"] },
      },
      required: ["task"],
    },
  },
  {
    name: "herdr_clink",
    description: "Execute a prompt in an isolated peer AI CLI (codex, claude, antigravity, kimi) and return the output directly into this conversation without polluting the context window. Ideal for quick code reviews, secondary opinions, and isolated lookups (inspired by PAL MCP but powered by Herdr-Jev).",
    inputSchema: {
      type: "object",
      properties: {
        client: {
          type: "string",
          enum: ["codex", "claude", "antigravity", "kimi"],
          description: "Target peer AI client to execute the prompt",
        },
        prompt: {
          type: "string",
          description: "The exact instructions or question for the peer CLI",
        },
      },
      required: ["client", "prompt"],
    },
  },
  {
    name: "herdr_spawn_subagent",
    description: "Spawn a persistent peer agent in the selected native harness. Defaults to Jev peer selection and a new Herdr tab, subject to configured cross-harness constraints; returns its handle for subsequent agent-to-agent messages. Effort defaults to Jev triage.",
    inputSchema: {
      type: "object",
      properties: {
        client: { type: "string", description: "Caller harness; defaults to source pane" },
        model: { type: "string", description: "Exact peer model ID" },
        effort: { type: "string", enum: ["standard", "high", "xhigh"] },
        profile: { type: "string", enum: ["default", "slim"], description: "Claude worker profile; slim runs a short system prompt with Bash/Read/Edit, no MCP and no settings except guard hooks" },
        briefFile: { type: "string", description: "Path of the orchestrator brief appended to the slim worker system prompt (max 64 KiB)" },
        layout: { type: "string", enum: ["tab", "split", "captured"] },
        sourcePaneId: { type: "string" },
        cwd: { type: "string" },
        agentName: { type: "string", description: "Stable peer name for retry recovery. Existing handles are retained without respawning or resubmitting prompts." },
        decide: { type: "string", enum: ["yolo", "permission"], description: "Who answers the child's questions: yolo makes the parent decide from the objective, permission makes the parent ask the user. Defaults to the parent's own permission mode." },
        prompt: {
          type: "string",
          description: "The task or prompt for the subagent",
        },
        role: {
          type: "string",
          enum: ["researcher", "implementer", "reviewer", "advisor", "reader"],
          description: "Role of the subagent (defaults to researcher)",
        },
        target: {
          type: "string",
          enum: ["codex", "claude", "antigravity", "kimi", "auto"],
          description: "Target client (default 'auto' lets Jev decide)",
        },
        split: {
          type: "boolean",
          description: "Legacy override: true requests a split, false requests captured output. Omit for the default persistent tab; layout takes precedence.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "herdr_peer_message",
    description: "Send a follow-up turn to the same peer agent and optionally wait for its response; never spawns a new process.",
    inputSchema: { type: "object", properties: { target: { type: "string" }, text: { type: "string" }, wait: { type: "boolean" }, lines: { type: "integer", minimum: 1, maximum: 100000 }, timeoutMs: { type: "integer", minimum: 1, maximum: 3600000 } }, required: ["target", "text"] },
  },
  {
    name: "herdr_peer_read",
    description: "Read the existing peer conversation, optionally waiting for completion.",
    inputSchema: { type: "object", properties: { target: { type: "string" }, wait: { type: "boolean" }, lines: { type: "integer", minimum: 1, maximum: 100000 }, timeoutMs: { type: "integer", minimum: 1, maximum: 3600000 } }, required: ["target"] },
  },
  {
    name: "herdr_consensus",
    description: "Run consensus across multiple AI models/CLIs simultaneously on an architectural decision or bug diagnosis, returning comparative findings.",
    inputSchema: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "The architectural question or code snippet to review across models",
        },
        clients: {
          type: "array",
          items: { type: "string", enum: ["claude", "codex", "antigravity", "kimi"] },
          description: "List of clients to poll for consensus (default: ['claude', 'codex'])",
        },
      },
      required: ["question"],
    },
  },
  {
    name: "herdr_triage",
    description: "Triage a task using TypeSafe Jev System One to determine complexity, required effort, and optimal pipeline stages.",
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Task description to triage",
        },
      },
      required: ["task"],
    },
  },
  {
    name: "herdr_decide",
    description: "Evaluate arbitrary typed questions (noul/choice/score) against a state text via TypeSafe Jev System One, returning typed answers without open-ended text generation (inspired by Jevbridge).",
    inputSchema: {
      type: "object",
      properties: {
        state: {
          type: "string",
          description: "Unstructured state, document, diff, or error message to evaluate",
        },
        questions: {
          type: "object",
          description: "Map of question definitions (type: noul | choice | score)",
        },
      },
      required: ["state", "questions"],
    },
  },
  {
    name: "herdr_gate",
    description: "Confidence-gate a proposed action or tool call against destructive risk and execution safety (execute | confirm | escalate | abort) (inspired by Jevbridge).",
    inputSchema: {
      type: "object",
      properties: {
        state: {
          type: "string",
          description: "Current environment context or state",
        },
        proposedAction: {
          type: "string",
          description: "The action, command, or modification to evaluate",
        },
        executeThreshold: {
          type: "number",
          description: "Confidence threshold to allow automatic execution (default 0.75)",
        },
        confirmThreshold: {
          type: "number",
          description: "Threshold below which confirmation or escalation is forced (default 0.45)",
        },
      },
      required: ["state", "proposedAction"],
    },
  },
  {
    name: "herdr_execution_guard",
    description: "Advisory complexity and canonical Harness delegation decision. Does not block native execution.",
    inputSchema: {
      type: "object",
      properties: {
        complexity: {
          type: "string",
          enum: ["trivial", "routine", "moderate", "architectural"],
          description: "Task complexity level",
        },
        agentRole: {
          type: "string",
          enum: ["coordinator", "subagent", "standalone"],
          description: "Role of the executing agent",
        },
        isCodeMutation: {
          type: "boolean",
          description: "Whether the proposed step involves creating or modifying code files",
        },
        client: { type: "string", description: "Actual client ID" },
        model: { type: "string", description: "Exact current model ID" },
        availableModels: { type: "array", items: { type: "string" }, description: "Verified available model IDs" },
      },
      required: ["complexity", "agentRole", "isCodeMutation"],
    },
  },
  {
    name: "herdr_verify_contract",
    description: "Performs advisory contract verification applying the 'Code owns acceptance' doctrine. Deterministic tests and linters govern state, while Jev provides advisory compliance analysis.",
    inputSchema: {
      type: "object",
      properties: {
        contractSpec: {
          type: "string",
          description: "Specification or requirements checklist",
        },
        testPassed: {
          type: "boolean",
          description: "Whether automated test suite passed",
        },
        deliverableSummary: {
          type: "string",
          description: "Summary of files, features, or diffs delivered",
        },
        linterClean: {
          type: "boolean",
          description: "Whether linters and typecheck passed cleanly",
        },
      },
      required: ["contractSpec", "testPassed", "deliverableSummary"],
    },
  },
  {
    name: "herdr_fit_check",
    description: "Assesses whether a task qualifies for Jev System One evaluation according to the Law of Signal Self-Sufficiency (inspired by jev-capability-atlas).",
    inputSchema: {
      type: "object",
      properties: {
        state: {
          type: "string",
          description: "Context text provided to evaluate",
        },
        question: {
          type: "string",
          description: "Question or determination requested",
        },
      },
      required: ["state", "question"],
    },
  },
  {
    name: "herdr_filter_capabilities",
    description: "Uses Jev System One (with deterministic lexical pre-filter and fail-open fallback) to rank which installed Skills and MCP servers best match a user task/query, avoiding loading hundreds of irrelevant skills.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The user request or task description to match against skills and MCP servers",
        },
        cwd: {
          type: "string",
          description: "Optional project directory to boost project-scoped skills",
        },
        kind: {
          type: "string",
          enum: ["both", "skills", "mcps"],
          description: "Which capability catalogs to filter (default: both)",
        },
        limit: {
          type: "number",
          description: "Max items per category to return (1-20, default: 5)",
        },
        client: {
          type: "string",
          description: "Optional target client (claude, codex, opencode, kimi, agy) for recommendedMcpFlags",
        },
      },
      required: ["query"],
    },
  },
];

import { createToolSpan, finishToolSpan, recordTraceSpan } from "../orchestration/trace.js";

export async function handleToolCall(name: string, args: any): Promise<string> {
  if (!TOOLS.some(tool => tool.name === name)) return dispatchTool(name, args);
  const span = createToolSpan({ tool: name, client: "mcp" });
  const record = () => {
    try { recordTraceSpan(span); }
    catch { process.stderr.write("MCP trace unavailable\n"); }
  };
  record();
  let completed = false;
  try {
    const output = await dispatchTool(name, args);
    completed = true;
    return output;
  } finally {
    finishToolSpan(span, { status: completed ? "ok" : "error" });
    record();
  }
}

async function dispatchTool(name: string, args: any): Promise<string> {
  if (name === "herdr_plan") {
    const context = await resolveHerdrContext({ client: args.client, model: args.model,
      availableModels: args.availableModels, sourcePaneId: args.sourcePaneId });
    const triage = await triageTaskWithJev(args.task || "");
    return JSON.stringify(planExecution(args.task || "", context.client, triage, {
      requestDelegation: true, delegation: { ...context.delegation, role: args.role },
    }), null, 2);
  }
  if (name === "herdr_triage") {
    const decision = await triageTaskWithJev(args.task || "");
    return JSON.stringify(decision, null, 2);
  }

  if (name === "herdr_decide") {
    const questions = (args.questions || {}) as Record<string, JevQuestion>;
    const res = await evaluateQuestions(args.state || "", questions);
    return JSON.stringify(res, null, 2);
  }

  if (name === "herdr_gate") {
    const res = await evaluateConfidenceGate({
      state: args.state || "",
      proposedAction: args.proposedAction || "",
      executeThreshold: args.executeThreshold,
      confirmThreshold: args.confirmThreshold,
    });
    return JSON.stringify(res, null, 2);
  }

  if (name === "herdr_execution_guard") {
    const res = checkExecutionGuard({
      complexity: (args.complexity || "routine") as TaskComplexity,
      agentRole: args.agentRole || "coordinator",
      isCodeMutation: Boolean(args.isCodeMutation),
      client: args.client,
      delegation: { model: args.model, availableModels: args.availableModels },
    });
    return JSON.stringify(res, null, 2);
  }

  if (name === "herdr_verify_contract") {
    const res = verifyContractAdvisory({
      contractSpec: args.contractSpec || "",
      testPassed: Boolean(args.testPassed),
      deliverableSummary: args.deliverableSummary || "",
      linterClean: args.linterClean !== false,
    });
    return JSON.stringify(res, null, 2);
  }

  if (name === "herdr_fit_check") {
    const res = checkSignalSufficiency(args.state || "", args.question || "");
    return JSON.stringify(res, null, 2);
  }

  if (name === "herdr_filter_capabilities") {
    const query = String(args.query || "");
    const cwd = typeof args.cwd === "string" ? args.cwd : undefined;
    const kind = (args.kind === "skills" || args.kind === "mcps" ? args.kind : "both") as CapabilityKind;
    const limit = typeof args.limit === "number" ? args.limit : 5;
    const res = await filterCapabilitiesWithJev({
      query,
      cwd,
      kind,
      limit,
    });
    const clientArg = typeof args.client === "string" && args.client.trim() ? (args.client.trim() as ClientKind) : undefined;
    const plan = await resolveCapabilityPlan({
      query,
      cwd,
      client: clientArg,
      limit,
      prefetchedJev: res,
      useJev: false,
    });
    const compiled = compileClientCapabilityLaunch({
      client: plan.client,
      plan,
    });
    return JSON.stringify(
      {
        ...res,
        recommendedMcpFlags: {
          client: compiled.client,
          flags: compiled.flags,
          env: compiled.env,
          mcps: plan.mcp.selected,
          skills: plan.skills.selected,
          notes: compiled.notes,
        },
      },
      null,
      2,
    );
  }

  if (name === "herdr_clink") {
    const targetClient = (args.client || "codex") as ClientKind;
    const stage = resolveStageSpec(targetClient, "implementer", "standard");
    const res = runAgentCaptured({
      client: targetClient,
      stage,
      promptText: args.prompt || "",
    });
    if (!res.ok) {
      return `[herdr_clink error: exit code ${res.exitCode}]\n${res.error || ""}\n${res.output}`;
    }
    return res.output;
  }

  if (name === "herdr_spawn_subagent") {
    const role = (args.role || "researcher") as RoleKind;
    const explicitTarget = args.target && args.target !== "auto" ? (args.target as ClientKind) : undefined;
    const context = await resolveHerdrContext({ client: args.client, sourcePaneId: args.sourcePaneId });
    const resolvedPeer = await resolvePeerStage({ prompt: args.prompt, source: context.client,
      target: explicitTarget, role, model: args.model, effort: args.effort });
    const { client: targetClient, triage } = resolvedPeer;
    let stage = resolvedPeer.stage;
    const slimInput = {
      profile: args.profile,
      briefFile: args.briefFile === undefined ? undefined : validateMcpBriefFile(args.briefFile, { cwd: args.cwd ?? context.cwd ?? process.cwd() }),
    };

    const isHerdr = process.env.HERDR_ENV === "1";
    const layout = args.layout ?? (args.split === true ? "split" : args.split === false ? "captured" : "tab");
    if (!["tab", "split", "captured"].includes(layout)) throw new Error("Invalid peer layout");
    if (args.agentName && layout === "captured") throw new Error("Stable peer names require a Herdr tab or split");
    if (layout !== "captured" && !isHerdr) throw new Error("Peer tabs and splits require Herdr; use layout captured explicitly");
    if (args.decide !== undefined) {
      assertDecideMode(args.decide, "decide");
      if (layout === "captured") throw new Error("decide requires a Herdr tab or split");
    }
    if (layout !== "captured") {
      const decision = await resolveDecideMode({ explicit: args.decide, parentPane: context.sourcePaneId });
      const herdr = createHerdrClient();
      const res = await launchStageInHerdr({
        client: targetClient,
        stage,
        workerProfile: slimInput,
        handoffPrompt: args.prompt || "",
        herdr,
        layout, triage, sourcePaneId: context.sourcePaneId, workspaceId: context.workspaceId, cwd: args.cwd ?? context.cwd,
        agentName: args.agentName, reuseExisting: !!args.agentName,
        supervision: { decide: decision.mode, objective: summarizeObjective(args.prompt || "") },
      });
      if (!res.ok) {
        throw new Error(JSON.stringify(res));
      }
      const supervisor = context.sourcePaneId ? await ensureSupervisorRunning() : undefined;
      return JSON.stringify({ ...res, client: targetClient, model: stage.model, effort: nativeStageEffort(targetClient, stage.effort) ?? null,
        recommendedEffort: stage.effort, effortApplied: nativeStageEffort(targetClient, stage.effort) !== undefined,
        decide: decision.mode, decideSource: decision.source, ...(supervisor ? { supervisor } : {}) });
    }

    // Default inline / captured execution
    stage = applyWorkerProfile(targetClient, stage, slimInput);
    const res = runAgentCaptured({
      client: targetClient,
      stage,
      promptText: args.prompt || "",
      cwd: args.cwd ?? context.cwd,
    });
    if (!res.ok) {
      return `[herdr_subagent error: exit code ${res.exitCode}]\n${res.error || ""}\n${res.output}`;
    }
    return res.output;
  }

  if (name === "herdr_peer_message" || name === "herdr_peer_read") {
    if (name === "herdr_peer_message" && typeof args.text !== "string") throw new Error("Message text required");
    return converseWithPeer({ target: args.target, text: name === "herdr_peer_message" ? args.text : undefined, wait: args.wait, lines: args.lines, timeoutMs: args.timeoutMs });
  }

  if (name === "herdr_consensus") {
    const clients: ClientKind[] = Array.isArray(args.clients) && args.clients.length > 0 ? args.clients : ["claude", "codex"];
    const question = args.question || "";

    const promises = clients.map(async (client) => {
      const stage = resolveStageSpec(client, "reviewer", "standard");
      const res = runAgentCaptured({
        client,
        stage,
        promptText: `Consensus question: ${question}`,
      });
      return {
        client,
        model: stage.model,
        ok: res.ok,
        output: res.output,
      };
    });

    const results = await Promise.all(promises);
    let compiled = `# Herdr Consensus Across ${results.length} Models\n\n**Question**: ${question}\n\n`;
    for (const r of results) {
      compiled += `### Client: ${r.client.toUpperCase()} (${r.model})\n`;
      compiled += `${r.output}\n\n---\n`;
    }
    return compiled;
  }

  throw new Error(`Unknown tool: ${name}`);
}

export function startMcpServer() {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false,
  });

  const send = (res: JsonRpcResponse) => {
    process.stdout.write(JSON.stringify(res) + "\n");
  };

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let id: JsonRpcRequest["id"] = null;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      id = req.id ?? null;

      if (req.method === "initialize") {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "herdr-jev-mcp", version: "1.1.0" },
          },
        });
        return;
      }

      if (req.method === "notifications/initialized") {
        return;
      }

      if (req.method === "tools/list") {
        send({
          jsonrpc: "2.0",
          id,
          result: { tools: TOOLS },
        });
        return;
      }

      if (req.method === "tools/call") {
        const { name, arguments: args } = req.params || {};
        try {
          const textResult = await handleToolCall(name, args || {});
          send({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: textResult }],
            },
          });
        } catch (err) {
          send({
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: `Tool error: ${err instanceof Error ? err.message : String(err)}` }],
            },
          });
        }
        return;
      }

      if (req.method === "ping") {
        send({ jsonrpc: "2.0", id, result: {} });
        return;
      }

      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      });
    } catch (err) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32700, message: "Parse error" },
      });
    }
  });
}
