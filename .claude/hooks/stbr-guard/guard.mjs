#!/usr/bin/env node
// The shared STBR guard: a Claude Code PreToolUse hook.
//   node guard.mjs --repo <name> [--rules r7]
// Reads one PreToolUse event on stdin and prints a deny or ask decision, or nothing. It never prints "allow".
// A command the guard cannot read is refused (a deny labelled U) with a hint on how to write it, so no prompt waits for the owner.
// "ask" is left for a fault of the guard itself: no row for the repo, an unreadable project list, an error.
// Without --rules it runs R1–R6 (the shared settings.json hook); `--rules r7` runs the main-checkout rule
// (the settings.local.json hook of the main checkout).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { walk } from "./lib/command.mjs";
import { repoOf } from "./lib/paths.mjs";
import { command, fileTool, mcpTool, rowFor, segment } from "./rules.mjs";

const argv = process.argv.slice(2);
const argOf = (n) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
const RANK = { ask: 1, refuse: 2, deny: 3 };
let decision = null;
const decide = (kind, reason) => {
  if (!decision || RANK[kind] > RANK[decision.kind]) decision = { kind, reason };
};

async function main() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const event = JSON.parse(input);
  const row = rowFor(argOf("--repo"));
  if (!row) return decide("ask", `The guard has no row for repo "${argOf("--repo")}".`);
  const enabled = new Set((argOf("--rules") ?? "r1,r2,r3,r4,r5,r6").toUpperCase().split(","));
  const cwd = event.cwd ?? process.cwd();
  const project = process.env.CLAUDE_PROJECT_DIR || cwd;
  let repo;
  const repoFn = () => (repo === undefined ? (repo = repoOf(project) ?? repoOf(cwd)) : repo);
  let refs = { prod: [], dev: [] };
  if (row.supabase?.prod) refs = { prod: row.supabase.prod, dev: row.supabase.dev ?? [] };
  else if (row.supabase?.registry) {
    try {
      const m = await import(pathToFileURL(path.join(repoFn().main, row.supabase.registry)).href);
      refs = { prod: [...m.PRODUCTION_REFS], dev: [...m.DEV_REFS] };
    } catch {
      refs = null;
    }
  }
  const ctx = {
    row,
    line: "",
    on: (id) => enabled.has(id),
    repo: repoFn,
    refs: () => refs,
    deny: (rule, reason) => decide("deny", `[stbr-guard ${rule}] ${reason}`),
    ask: (reason) => decide("ask", `[stbr-guard] ${reason}`),
    refuse: (reason, hint) => decide("refuse", `[stbr-guard U] ${reason} ${hint}`),
    rules: { segment, command },
  };
  const tool = event.tool_name;
  if (tool === "Bash") {
    ctx.line = event.tool_input?.command ?? "";
    walk(ctx.line, ctx, { cwd, vars: new Map() });
  } else if (["Edit", "Write", "MultiEdit", "NotebookEdit", "Read", "Grep"].includes(tool)) fileTool(tool, event.tool_input, cwd, ctx);
  else if (typeof tool === "string" && tool.startsWith("mcp__")) mcpTool(tool, event.tool_input, ctx);
}

try {
  await main();
} catch (e) {
  decide("ask", `[stbr-guard] The guard hit an error (${e?.message ?? e}): check this yourself.`);
}
if (process.env.STBR_GUARD_TIMING) {
  const u = process.cpuUsage();
  process.stderr.write(`cpu_ms=${Math.round((u.user + u.system) / 1000)}\n`);
}
if (decision)
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision.kind === "refuse" ? "deny" : decision.kind, permissionDecisionReason: decision.reason } }),
  );
