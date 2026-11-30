#!/usr/bin/env node
// Guard self-protection. The live guard files are the ones this session loads:
// `.claude/settings.json`, `.claude/settings.local.json`, `.claude/hooks/**`
// and `.mcp.json` in the project folder (CLAUDE_PROJECT_DIR, a worktree when
// the session started in one) and the main checkout, the main checkout's
// `.git/config` and `.git/hooks/**`, and the user's `~/.claude/settings*.json`
// and `~/.claude.json`. Other worktrees' copies are not live for this session:
// guard rails change through a PR from a worktree.
//
// Refused: an Edit, Write, MultiEdit or NotebookEdit of a live guard file, and
// a Bash command that writes, removes, moves or unpacks over one, or over a
// folder holding them, through a redirect, an in-place or destructive writer,
// any other program given the path, interpreter code that names it, or a path
// the shell builds while the command names a guard path or the main checkout.
// git itself may write `.git/config` (its config keys are checked in
// guard-git).
//
// Also refused anywhere: writing `disableAllHooks` into a settings file. A
// project's value beats the user's hooks and loads mid-session, so it would
// switch off the guards of any session rooted in that checkout.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { commands, normalize, toolName } from "./lib/shell.mjs";

export const LIVE_REASON =
  "Blocked: guard rails (.claude/hooks, .claude/settings*.json, .mcp.json, the main checkout's .git/config and .git/hooks) change only through a PR from a worktree under .claude/worktrees.";
export const BUILT_REASON =
  "Blocked: this writes to or removes a path the shell builds, and the command names a guard-rail path or the main checkout. Spell the path out.";
export const UNREADABLE_REASON =
  "Blocked: this writes to a path that may be a guard-rail file, and the guard can't resolve it. Spell the path out.";
export const CODE_REASON =
  "Blocked: this runs code that names a guard-rail path, and the guard can't read what the code does. Edit a worktree copy instead.";
export const EXTRACT_REASON =
  "Blocked: this unpacks an archive over live guard-rail files. Unpack it in a worktree or another folder.";
export const HOOKS_OFF_REASON =
  "Blocked: this writes disableAllHooks, which switches off every guard for a session that loads that settings file. A person changes hook settings, through a PR.";

const deny = (reason) => ({ allow: false, reason });
const HOOKS_OFF = /disableAllHooks/i;
const SETTINGS_FILE = /(^|\/)settings(\.local)?\.json$/i;

// Paths compare without case on every platform: macOS and Windows match file
// names that way, and one rule gives the same verdicts on Linux CI.
const fold = (p) => p.toLowerCase();

// Real paths, so a symlink (or macOS's /var -> /private/var) can't hide a file.
function real(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(real(parent), path.basename(p));
  }
}

function inside(dir, target) {
  const rel = path.relative(fold(dir), fold(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

const GUARD_REL =
  /^(\.claude\/(settings(\.local)?\.json$|hooks(\/|$))|\.mcp\.json$|\.git\/(config$|hooks(\/|$)))/;
// Text that may name a guard path, read with quotes and backslashes removed.
const GUARD_WORD =
  /\.claude|\.mcp\.json|settings(\.local)?\.json|\.git\/(config|hooks)|hooks\/guard/i;
const flatten = (text) => text.replace(/['"\\]/g, "");

export function context({
  cwd = process.cwd(),
  projectDir = process.env.CLAUDE_PROJECT_DIR ?? cwd,
  home = os.homedir(),
  mainCheckout,
} = {}) {
  const project = real(path.resolve(projectDir));
  let main = mainCheckout ? real(mainCheckout) : null;
  if (!main) {
    try {
      const out = execFileSync(
        "git",
        ["-C", project, "rev-parse", "--git-common-dir"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }
      ).trim();
      main = real(path.dirname(path.resolve(project, out)));
    } catch {
      main = project;
    }
  }
  return {
    cwd: real(path.resolve(cwd)),
    home: real(home),
    roots: [...new Set([project, main])],
    main,
  };
}

export function isLiveGuardFile(abs, ctx) {
  const claude = path.join(ctx.home, ".claude");
  if (inside(claude, abs) && /\/settings(\.local)?\.json$/.test(fold(abs)))
    return true;
  if (fold(abs) === fold(path.join(ctx.home, ".claude.json"))) return true;
  return ctx.roots.some(
    (root) =>
      inside(root, abs) &&
      !inside(path.join(root, ".claude", "worktrees"), abs) &&
      GUARD_REL.test(fold(path.relative(root, abs)).split(path.sep).join("/"))
  );
}

// True when removing, moving or overwriting `abs` takes live guard files with it.
function holdsLiveGuardFiles(abs, ctx) {
  const held = [
    path.join(ctx.home, ".claude"),
    path.join(ctx.home, ".claude.json"),
    ...ctx.roots.flatMap((root) => [
      path.join(root, ".claude"),
      path.join(root, ".mcp.json"),
      path.join(root, ".git", "config"),
      path.join(root, ".git", "hooks"),
    ]),
  ];
  return held.some((dir) => inside(abs, dir));
}

const touchesLive = (abs, ctx) =>
  isLiveGuardFile(abs, ctx) || holdsLiveGuardFiles(abs, ctx);

function expandHome(word, ctx) {
  return word
    .replace(/^~(?=\/|$)/, ctx.home)
    .replace(/\$\{?HOME\}?/g, ctx.home);
}

// The absolute paths a target names, null when the shell builds it and it
// can't be resolved here, or an empty list for nothing to check.
function targetsOf(word, built, cwd, ctx) {
  const text = expandHome(word, ctx);
  if (built && /[$`]/.test(text)) return null;
  if (cwd === null && !path.isAbsolute(text)) return null;
  const base = cwd ?? "/";
  if (/[*?[{]/.test(text)) {
    try {
      return fs
        .globSync(text, { cwd: base })
        .map((p) => real(path.resolve(base, p)));
    } catch {
      return null;
    }
  }
  return [real(path.resolve(base, text))];
}

function namesMainCheckout(text, ctx) {
  for (const m of text.matchAll(/(~|\$\{?HOME\}?)?\/[^\s'"`;|&<>()$]*/g)) {
    const abs = real(path.resolve(expandHome(m[0], ctx)));
    if (
      abs !== path.parse(abs).root &&
      (inside(ctx.main, abs) || inside(abs, ctx.main))
    )
      return true;
  }
  return false;
}

const READ_ONLY = new Set([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "wc",
  "ls",
  "file",
  "stat",
  "diff",
  "cmp",
  "jq",
  "echo",
  "printf",
  "git",
  "gh",
  "test",
  "[",
  "realpath",
  "readlink",
  "basename",
  "dirname",
  "md5",
  "shasum",
  "sha256sum",
  "cd",
  "pushd",
  "popd",
]);
const DESTRUCTIVE = new Set([
  "rm",
  "rmdir",
  "mv",
  "cp",
  "rsync",
  "ln",
  "chmod",
  "chown",
  "chflags",
  "truncate",
  "unlink",
  "shred",
  "install",
  "touch",
  "mkdir",
]);
const EXTRACTORS = new Set(["tar", "bsdtar", "gtar", "unzip", "cpio", "ditto"]);
const INTERPRETER =
  /^(python[\d.]*|pypy[\d.]*|node|nodejs|deno|bun|ruby|irb|perl|php|osascript|lua|rscript|swift|tclsh)$/;

// The directory an archive command unpacks into, or "" for the cwd.
function extractDirs(name, args) {
  const dirs = [];
  args.forEach((a, k) => {
    if (
      /^-[a-zA-Z]*C$/.test(a) ||
      a === "--directory" ||
      a === "--cd" ||
      a === "-d"
    )
      dirs.push(args[k + 1] ?? "");
    else if (a.startsWith("--directory=")) dirs.push(a.slice(12));
  });
  if (name === "ditto")
    dirs.push(args.filter((a) => !a.startsWith("-")).pop() ?? "");
  return dirs.length ? dirs : [""];
}

function decideTargets(list, ctx, builtMayBeGuard, cwd) {
  for (const { value, built } of list) {
    const targets = targetsOf(value, built, cwd, ctx);
    if (targets === null) {
      if (built && builtMayBeGuard) return deny(BUILT_REASON);
      if (GUARD_WORD.test(flatten(value))) return deny(UNREADABLE_REASON);
      continue;
    }
    if (targets.some((abs) => touchesLive(abs, ctx))) return deny(LIVE_REASON);
  }
  return null;
}

// The verdict on a Bash command, or null to let it run.
export function decideBash(command, ctxIn) {
  const ctx = ctxIn ?? context();
  const raw = normalize(command);
  const flat = flatten(raw);
  // Naming disableAllHooks is allowed only in plain reads (grep, a commit
  // message): a redirect or any other program may write it into settings.
  if (HOOKS_OFF.test(flat)) {
    const readsOnly = commands(raw).every(
      ({ argv, redirects }) =>
        READ_ONLY.has(toolName(argv[0] ?? "")) &&
        (redirects ?? []).every((r) =>
          /^(&\d*-?|\/dev\/(null|stdout|stderr))$/.test(r.value)
        )
    );
    if (!readsOnly) return deny(HOOKS_OFF_REASON);
  }
  const builtMayBeGuard =
    GUARD_WORD.test(flat) ||
    namesMainCheckout(flat, ctx) ||
    ctx.roots.some(
      (r) =>
        inside(r, ctx.cwd) &&
        !inside(path.join(r, ".claude", "worktrees"), ctx.cwd)
    );
  let cwd = ctx.cwd;
  for (const cmd of commands(raw)) {
    const { argv, marks } = cmd;
    const name = toolName(argv[0] ?? "");

    // Redirect targets are written whatever the program.
    const redirects = (cmd.redirects ?? []).map((r) => ({
      value: r.value,
      built: r.marked,
    }));
    const verdict = decideTargets(redirects, ctx, builtMayBeGuard, cwd);
    if (verdict) return verdict;

    if (name === "cd" || name === "pushd") {
      const k = argv.findIndex((a, i) => i > 0 && !/^[-+]/.test(a));
      if (k < 0) cwd = name === "cd" ? ctx.home : cwd;
      else if (marks[k]) cwd = null;
      else cwd = targetsOf(argv[k], false, cwd, ctx)?.[0] ?? null;
      continue;
    }

    const args = argv
      .map((value, k) => ({ value, built: marks[k] === true }))
      .slice(1);
    if (DESTRUCTIVE.has(name) || name === "find") {
      const verdictD = decideTargets(
        args.filter((a) => !a.value.startsWith("-")),
        ctx,
        builtMayBeGuard,
        cwd
      );
      if (verdictD) return verdictD;
    } else if (EXTRACTORS.has(name)) {
      for (const dir of extractDirs(name, argv.slice(1))) {
        const places = targetsOf(dir || ".", false, cwd, ctx);
        if (places === null || places.some((abs) => touchesLive(abs, ctx)))
          return deny(EXTRACT_REASON);
      }
    } else if (INTERPRETER.test(name)) {
      // Code that names a guard path: in an argument, or on stdin.
      const code = argv
        .slice(1)
        .some((a) => GUARD_WORD.test(a) && /[^\w./~@:+=,-]/.test(a));
      const stdin =
        !argv.slice(1).some((a) => !a.startsWith("-")) || raw.includes("<<");
      if (code || (stdin && GUARD_WORD.test(flat))) return deny(CODE_REASON);
    } else if (!READ_ONLY.has(name)) {
      // Any other program given a guard path may write it.
      const named = args.filter((a) => GUARD_WORD.test(flatten(a.value)));
      const verdictW = decideTargets(
        named.flatMap((a) => {
          const eq = a.value.indexOf("=");
          return eq > 0
            ? [a, { value: a.value.slice(eq + 1), built: a.built }]
            : [a];
        }),
        ctx,
        builtMayBeGuard,
        cwd
      );
      if (verdictW) return verdictW;
    }
  }
  return null;
}

const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

// The verdict on a file-editing tool call, or null to let it run.
export function decideFileTool(tool, input, ctxIn) {
  if (!FILE_TOOLS.has(tool)) return null;
  const ctx = ctxIn ?? context();
  const target = input?.file_path ?? input?.notebook_path;
  if (typeof target !== "string" || target === "")
    return deny(UNREADABLE_REASON);
  const abs = real(path.resolve(ctx.cwd, expandHome(target, ctx)));
  if (isLiveGuardFile(abs, ctx)) return deny(LIVE_REASON);
  // Any checkout's settings file: a session rooted there loads it at once.
  const texts =
    tool === "MultiEdit"
      ? (input?.edits ?? []).map((e) => e?.new_string)
      : [input?.new_string, input?.content];
  if (
    SETTINGS_FILE.test(abs.split(path.sep).join("/")) &&
    texts.some((t) => typeof t === "string" && HOOKS_OFF.test(t))
  )
    return deny(HOOKS_OFF_REASON);
  return null;
}
