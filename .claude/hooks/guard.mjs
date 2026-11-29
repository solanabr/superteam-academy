#!/usr/bin/env node
// The one PreToolUse hook. For Bash it runs on every call, with no `if`
// filter: Claude Code matches `if` patterns against each command's argv, case
// sensitively, so a heredoc or here-string body, an upper-case name or a glob
// never started the guards. It runs each guard in one node process and stops
// at the first denial. For Edit, Write, MultiEdit and NotebookEdit it refuses a
// write to a live guard file (guard-files.mjs).

import fs from "node:fs";
import { pathToFileURL } from "node:url";

import { decide as decideDeploy } from "./guard-deploy.mjs";
import { context, decideBash, decideFileTool } from "./guard-files.mjs";
import { decide as decideGit } from "./guard-git.mjs";
import { decide as decideMerge } from "./guard-merge.mjs";
import { decide as decideSolana } from "./guard-solana.mjs";
import { privilegeReason, readStdinJson } from "./lib/shell.mjs";

export const GUARDS = [decideGit, decideSolana, decideDeploy, decideMerge];

export function decide(command, deps = {}) {
  const privileged = privilegeReason(command);
  if (privileged) return { allow: false, reason: privileged };
  for (const guard of GUARDS) {
    const verdict = guard(command, deps);
    if (verdict?.allow === false) return verdict;
  }
  const files = decideBash(command, deps.files ?? context({ cwd: deps.cwd }));
  return files ?? { allow: true };
}

const UNREADABLE =
  "Blocked: the guard couldn't read the command from the hook input, so it fails closed.";

// The verdict for one PreToolUse payload.
export function decideEvent(input) {
  if (input === null) return { allow: false, reason: UNREADABLE };
  const tool = input.tool_name;
  if (tool === "Bash") {
    const command = input.tool_input?.command;
    if (typeof command !== "string")
      return { allow: false, reason: UNREADABLE };
    if (!command.trim()) return { allow: true };
    return decide(command, { cwd: input.cwd || process.cwd() });
  }
  const verdict = decideFileTool(
    tool,
    input.tool_input,
    context({ cwd: input.cwd || process.cwd() })
  );
  return verdict ?? { allow: true };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = 0;
  let verdict;
  try {
    verdict = decideEvent(readStdinJson());
  } catch (err) {
    verdict = {
      allow: false,
      reason: `Blocked: the guard failed to evaluate the call (${err?.name ?? "Error"}); it fails closed.`,
    };
  }
  if (verdict.allow === false) {
    fs.writeSync(2, `${verdict.reason}\n`);
    process.exitCode = 2;
  }
}
