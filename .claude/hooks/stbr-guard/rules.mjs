// The rules table: R1–R7, each with its risk and its check, and one row per repo for what differs.
import path from "node:path";
import { assignment, base, filesOf, GUARDED, INTERPRETERS, operands, resolveWord } from "./lib/command.mjs";
import { git, holdsGuardFiles, inMain, isCheckoutRoot, isDir, isGuardFile, isHuskyFile, isSecretFile, physical, relToMain, repoOf } from "./lib/paths.mjs";
import { dyn, litWord, plain, shown } from "./lib/shell.mjs";

export const RULES = [
  { id: "R1", name: "Self-protection", risk: "A session can switch off its own guard (measured 30 Nov); a nested claude runs without this guard." },
  { id: "R2", name: "Git hook redirection", risk: "Hooks run code on every commit or status; the gap is live on the Academy and ST Cloud main checkouts." },
  { id: "R3", name: "Push or merge to a protected branch", risk: "ST Cloud and the portal have no branch protection (accepted by the owner); Academy main deploys to production." },
  { id: "R4", name: "Production deploys, migrations and data", risk: "Owner-only actions, and sessions hold broad tokens." },
  { id: "R5", name: "Mainnet", risk: "The Academy #1349 first-round case: a program write against mainnet or an unsafe cluster." },
  { id: "R6", name: "Secret reads", risk: "Keys in transcripts." },
  { id: "R7", name: "Main checkout", risk: "The guard code and the owner's working tree live in the main checkout." },
];

// Repo rows: only what differs. `source` says where each fact comes from.
const DEFAULT_ROW = {
  protected: ["main"],
  testEnv: "test", // wrangler --env allowed for deploys
  testDb: null, // the D1 database a remote execute may name
  scripts: { deny: [], prodRef: [], devOnly: [] },
  devOnlyFiles: [], // destructive script files: deny unless the line names a DEV ref or the local stack
  denyFiles: [], // script files only the owner runs
  supabase: null, // { registry } or { prod: [...] }
  gcloud: false,
  prodFlags: [],
  r5: null, // { programUrlVars: [...] } narrows the program-write clusters
  secretPaths: [],
  mainSwitch: ["main"], // branches main may switch to
  mainWrites: [], // folders (with /) or files main may be written in
};
export const REPOS = {
  "st-cloud": {
    source: "st-cloud row (CLAUDE.md, orchestration.md)",
    protected: ["main", "staging"],
    testDb: "st-cloud-db-test",
    scripts: { deny: ["deploy"], prodRef: [], devOnly: [] },
    prodFlags: ["--i-understand-prod"],
    // test-local: the main checkout's own branch, because test is checked out in another worktree.
    // Not main: main has no vendored guard, so the R7 hook would fail and stop every call.
    mainSwitch: ["test", "test-local"],
    mainWrites: [".superpowers/", "tmp/", "output/", ".playwright-mcp/"],
  },
  "stbr-dashboard": {
    source: "stbr-portal front, 30 Nov",
    supabase: { registry: "scripts/supabase-projects.mjs" },
    scripts: {
      deny: ["db:apply"],
      prodRef: ["db:apply-remote"],
      devOnly: ["db:provision", "db:baseline", "db:buckets", "db:avatars", "db:promote-admin", "db:grandfather-perks"],
    },
    devOnlyFiles: ["scripts/db/wipe-data.ts", "scripts/db/purge-for-launch.sh", "scripts/db/remove-fixtures.ts"],
  },
  "superteam-academy": {
    source: "confirmed by the Academy front, 30 Nov",
    protected: ["main", "bot/content-release"],
    supabase: { prod: ["pywhtmidcrptomrabbrw"] },
    gcloud: true,
    denyFiles: ["apps/build-server/deploy/deploy.sh"],
    r5: { programUrlVars: ["HELIUS_DEVNET_RPC"], anchorLocalOnly: true },
    secretPaths: [/\/wallets\/[^/]+\.json$/, /\/\.config\/solana\/[^/]+\.json$/, /\/\.config\/academy-walk\/lab-rpc-url$/, /keypair[^/]*\.json$/i],
  },
  "hackathon-platform": {
    source: "confirmed by the hackathon front, 30 Nov (retiring)",
    supabase: { prod: ["dqxeukfkjnoqljovkage"] },
    mainWrites: [".claude/launch.json"],
  },
};
export const rowFor = (name) => (REPOS[name] ? { ...DEFAULT_ROW, ...REPOS[name], name } : null);

// ── shared helpers ──
const opt = (args, names) => {
  for (let k = 0; k < args.length; k++) {
    const v = plain(args[k]);
    if (v === null) continue;
    for (const n of names) {
      if (v === n) return args[k + 1] ?? null;
      if (v.startsWith(n + "=")) return { parts: [{ t: "lit", v: v.slice(n.length + 1), q: true }] };
      if (n.length === 2 && v.startsWith(n) && v.length > 2 && !v.startsWith("--")) return { parts: [{ t: "lit", v: v.slice(2), q: true }] };
    }
  }
  return undefined;
};
const has = (args, names) => args.some((a) => names.includes(plain(a)));
const words = (args) => args.map((a) => plain(a));
const HOOK_KEYS = ["core.hookspath", "core.fsmonitor"];
const LOCAL = /(^|[/@])(localhost|127\.0\.0\.1)([:/]|$)|^(l|localhost|localnet)$/;

// ── R1 writes, R2 husky, R7 writes in main ──
function writeTarget(w, st, ctx, kind = "write") {
  if (plain(w) === "") return;
  const files = filesOf(w, st);
  const pattern = resolveWord(w, st);
  if (pattern && ctx.on("R1") && isGuardFile(pattern, ctx.repo())) return ctx.deny("R1", `This writes a guard file (${shown(w)}): only the owner changes it, through a patch.`);
  for (const f of files) {
    if (f.startsWith("/dev/")) continue;
    if (ctx.on("R1") && (isGuardFile(f, ctx.repo()) || (kind !== "write" && holdsGuardFiles(f, ctx.repo()))))
      return ctx.deny("R1", `This ${kind === "remove" ? "removes" : kind === "link" ? "links" : "writes"} guard files (${shown(w)}): only the owner changes them, through a patch.`);
    if (ctx.on("R2") && isHuskyFile(f)) return ctx.deny("R2", "This writes husky's init file, which runs on every git hook.");
    if (ctx.on("R7") && inMain(f, ctx.repo()) && !mainWritable(f, ctx)) return ctx.deny("R7", `This writes in the main checkout (${shown(w)}): work in a worktree.`);
  }
}
function mainWritable(f, ctx) {
  const rel = relToMain(f, ctx.repo());
  return ctx.row.mainWrites.some((a) => (a.endsWith("/") ? rel === a.slice(0, -1) || rel.startsWith(a) : rel === a));
}

const WRITE_OPS = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);
export function segment(seg, st, ctx, env) {
  // R1: disableAllHooks anywhere, except in a read-only command that writes nothing.
  if (ctx.on("R1")) {
    const texts = [...seg.words, ...seg.herestrings, ...seg.redirs.map((r) => r.target)].map(shown).concat(seg.heredocs.map((h) => h.body));
    if (texts.some((t) => /disableAllHooks/i.test(t)) && !readOnly(seg)) ctx.deny("R1", "This names disableAllHooks, which turns off every hook: only the owner sets it.");
  }
  if (ctx.on("R2")) gitConfigEnv(env, ctx);
  for (const r of seg.redirs) {
    const v = plain(r.target);
    if (WRITE_OPS.has(r.op) || (r.op === ">&" && !/^\d+$|^-$/.test(v ?? ""))) writeTarget(r.target, st, ctx);
    if ((r.op === "<" || r.op === "<>") && ctx.on("R6")) secretRead([r.target], st, ctx);
  }
}
const READERS = new Set(["grep", "rg", "egrep", "fgrep", "ag", "cat", "head", "tail", "less", "wc", "ls", "jq"]);
function readOnly(seg) {
  if (seg.redirs.some((r) => WRITE_OPS.has(r.op))) return false;
  const ws = seg.words.filter((w) => !assignment(w)).map(plain);
  if (ws[0] === null || ws[0] === undefined) return false;
  const p = base(ws[0]);
  return READERS.has(p) || (p === "git" && ["grep", "log", "show", "diff"].includes(ws.find((x, k) => k > 0 && x && !x.startsWith("-"))));
}
function gitConfigEnv(env, ctx) {
  for (const [k, v] of env) {
    const text = shown(v).toLowerCase();
    if ((/^GIT_CONFIG_KEY_\d+$/.test(k) || k === "GIT_CONFIG_PARAMETERS") && HOOK_KEYS.some((h) => text.includes(h)))
      ctx.deny("R2", "This sets core.hooksPath or core.fsmonitor through the environment, which runs another program as a git hook.");
  }
}

// ── the command dispatcher ──
export function command(cmd, ctx) {
  const { name, args, st } = cmd;
  if (ctx.on("R4") && ctx.row.prodFlags.length && args.some((a) => ctx.row.prodFlags.includes(plain(a)))) ctx.deny("R4", "This passes a production opt-in flag: only the owner runs it.");
  if (ctx.on("R2")) {
    const env = new Map(cmd.env);
    if (name === "export") for (const a of args) if (assignment(a)) env.set(assignment(a).name, assignment(a).value);
    gitConfigEnv(env, ctx);
  }
  if (name === "script") return scriptFile(cmd.script, cmd, ctx);
  if (name === "pkgscript") return pkgScript(cmd, ctx);
  if (name.toLowerCase() === "claude" || (plain(cmd.word) ?? "").includes("/claude/versions/")) return claudeRule(cmd, ctx);
  writers(cmd, ctx);
  if (ctx.on("R6")) secrets(cmd, ctx);
  if (name === "git") return gitRules(cmd, ctx);
  if (name === "gh") return ghRules(cmd, ctx);
  if (ctx.on("R4")) {
    if (name === "wrangler" || name === "opennextjs-cloudflare") cloudflare(cmd, ctx);
    if (name === "vercel" || name === "vc") vercel(cmd, ctx);
    if (name === "supabase" || name === "psql") supabase(cmd, ctx);
    if (name === "gcloud" && ctx.row.gcloud) gcloud(cmd, ctx);
  }
  if (ctx.on("R5") && (name === "solana" || name === "anchor")) mainnet(cmd, ctx);
  if (INTERPRETERS.has(name)) interpreter(cmd, ctx);
}

// R1: a nested claude starts without this guard.
const CLAUDE_READS = [["--version"], ["-v"], ["--help"], ["-h"], ["mcp", "list"], ["doctor"]];
function claudeRule(cmd, ctx) {
  if (!ctx.on("R1")) return;
  const a = words(cmd.args);
  if (!cmd.xargs && CLAUDE_READS.some((r) => r.length === a.length && r.every((x, k) => x === a[k]))) return;
  ctx.deny("R1", "A nested claude session runs without this session's guard.");
}

// File writers: R1, R2 and R7 targets.
function writers(cmd, ctx) {
  const { name, args, st } = cmd;
  const ops = (withValue = []) => operands(args, withValue).filter((w) => plain(w) !== "");
  const into = (target, sources) => {
    writeTarget(target, st, ctx);
    const dir = resolveWord(target, st);
    if (dir && sources.length && isDirSafe(dir))
      for (const s of sources) {
        const sv = plain(s);
        if (sv) writeTarget(litWord(path.join(dir, path.basename(sv.replace(/\/+$/, "")))), st, ctx);
      }
  };
  if (name === "tee") for (const w of ops()) writeTarget(w, st, ctx);
  else if (name === "cp" || name === "install") {
    const o = ops(["-t", "-m", "-o", "-g"]);
    if (o.length > 1) into(o[o.length - 1], o.slice(0, -1));
  } else if (name === "mv") {
    const o = ops(["-t"]);
    if (o.length > 1) {
      into(o[o.length - 1], o.slice(0, -1));
      for (const s of o.slice(0, -1)) writeTarget(s, st, ctx, "remove");
    }
  } else if (name === "ln") {
    const o = ops(["-t"]);
    const sources = o.length === 1 ? o : o.slice(0, -1);
    for (const s of sources) writeTarget(s, st, ctx, "link");
    if (o.length === 1) {
      const sv = plain(o[0]);
      if (sv) writeTarget(litWord(path.basename(sv.replace(/\/+$/, ""))), st, ctx);
    } else if (o.length > 1) into(o[o.length - 1], sources);
  } else if (["rm", "rmdir", "unlink"].includes(name)) for (const w of ops()) writeTarget(w, st, ctx, "remove");
  else if (["truncate", "touch", "mkdir"].includes(name)) for (const w of ops(["-s", "-r", "-m", "-t", "-d"])) writeTarget(w, st, ctx);
  else if (["chmod", "chown", "chgrp"].includes(name)) {
    // The mode can look like an option (chmod -x f): skip only the real flags, then the mode or owner.
    const k = args.findIndex((a) => !["-R", "-f", "-v", "-h", "-H", "-L", "-P", "-c"].includes(plain(a)));
    for (const w of args.slice(k + 1)) writeTarget(w, st, ctx);
  }
  else if (name === "sed" && args.some((a) => /^(-[a-zA-Z]*i|--in-place)/.test(plain(a) ?? ""))) {
    // BSD sed takes the backup suffix as the next word: `-i ''`. Drop the empty word only in the plain form
    // `sed -i '' script file…`: no script option, no -n, and a script and a file after it. Else it stays an operand.
    const k = args.findIndex((w, j) => j > 0 && plain(w) === "" && /^-[a-zA-Z]*i$/.test(plain(args[j - 1]) ?? ""));
    const plainForm = k > 0 && !args.some((w) => /^(-[a-zA-Z]*[efn]|--[efqs])/.test(plain(w) ?? "-e")) && scriptOperands(args.slice(k + 1), []).length >= 2;
    const a = plainForm ? args.filter((_, j) => j !== k) : args;
    for (const w of scriptOperands(a, ["-e", "--expression", "-f", "--file"]).slice(1)) writeTarget(w, st, ctx);
  }
  else if (name === "perl" && args.some((a) => /^-[a-zA-Z]*i/.test(plain(a) ?? ""))) for (const w of operands(args, ["-e", "-E", "-M", "-I"])) writeTarget(w, st, ctx);
  else if (name === "dd") for (const a of args) if ((plain(a) ?? "").startsWith("of=")) writeTarget(litWord(plain(a).slice(3)), st, ctx);
}
const isDirSafe = (p) => isDir(physical(p));
// Operands of grep, sed and awk: the first is the pattern or program, unless -e or -f gives it. The pattern
// comes first in the returned list (as null when an option gave it).
function scriptOperands(args, scriptOpts) {
  const o = operands(args, scriptOpts.concat(["-m", "-A", "-B", "-C", "--include", "--exclude", "-g", "-t", "--type"]));
  return args.some((a) => scriptOpts.includes(plain(a))) ? [null, ...o] : o;
}

// ── R6 secrets ──
const METADATA = new Set(["ls", "stat", "test", "[", "[[", "wc", "file", "du", "touch", "rm", "rmdir", "mkdir", "chmod", "chown", "echo", "printf", "realpath", "readlink", "basename", "dirname", "which", "mv"]);
function secretRead(ws, st, ctx) {
  for (const w of ws) {
    if (!w) continue;
    const files = filesOf(w, st);
    if (files.some((f) => isSecret(f, ctx))) return ctx.deny("R6", `This reads a secret file (${shown(w)}): its keys would land in the transcript.`);
  }
}
const isSecret = (f, ctx) => isSecretFile(f) || ctx.row.secretPaths.some((r) => r.test(f));
const SECRET_VAR = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE)/i;
function secrets(cmd, ctx) {
  const { name, args, st } = cmd;
  if ((name === "printenv" && (!args.length || args.some((a) => SECRET_VAR.test(plain(a) ?? "")))) || (name === "env" && cmd.bare))
    return ctx.deny("R6", "This prints the environment, which holds keys.");
  if (name === "echo" || name === "printf") {
    if (args.some((a) => a.parts.some((p) => p.t === "var" && SECRET_VAR.test(p.name)))) return ctx.deny("R6", "This prints a secret variable.");
    return;
  }
  if (METADATA.has(name)) return;
  if (name === "git") {
    const sub = words(args).find((v) => v && !v.startsWith("-"));
    if (["ls-files", "check-ignore", "status", "rm", "mv", "add", "log", "diff", "commit"].includes(sub)) return;
  }
  if (["grep", "rg", "egrep", "fgrep", "ag", "sed", "awk", "gawk"].includes(name)) return secretRead(scriptOperands(args, ["-e", "--regexp", "-f", "--file", "--expression"]).slice(1), st, ctx);
  const o = operands(args);
  if (["cp", "install", "ln"].includes(name)) return secretRead(o.slice(0, -1), st, ctx);
  secretRead(o, st, ctx);
}

// ── git: R1 pathspecs, R2 config, R3 push, R7 main ──
function gitParse(args, st) {
  let cwd = st.cwd;
  const cs = [];
  let k = 0;
  let unreadable = false;
  for (; k < args.length; k++) {
    const v = plain(args[k]);
    if (v === null) {
      unreadable = true;
      break;
    }
    if (!v.startsWith("-")) break;
    if (v === "-C") {
      const to = args[k + 1] ? resolveWord(args[k + 1], { ...st, cwd }) : null;
      if (to === null) unreadable = true;
      else cwd = to;
      k++;
    } else if (v === "-c") cs.push(args[++k]);
    else if (v === "--config-env") cs.push(args[++k]);
    else if (v.startsWith("--config-env=")) cs.push(litWord(v.slice(13)));
    else if (v === "--work-tree" || v === "--git-dir") {
      const to = args[k + 1] ? resolveWord(args[k + 1], { ...st, cwd }) : null;
      if (to === null) unreadable = true;
      else if (v === "--work-tree") cwd = to;
      k++;
    } else if (v.startsWith("--work-tree=")) cwd = path.resolve(cwd ?? "/", v.slice(12));
    else if (["--namespace", "--exec-path", "--super-prefix"].includes(v)) k++;
  }
  return { cwd, cs, sub: plain(args[k] ?? litWord("")), subWord: args[k], rest: args.slice(k + 1), unreadable };
}

function gitRules(cmd, ctx) {
  const g = gitParse(cmd.args, cmd.st);
  if (ctx.on("R2"))
    for (const c of g.cs) {
      if (!c) continue;
      const key = (plain(c) ?? shown(c)).split("=")[0].toLowerCase();
      if (HOOK_KEYS.includes(key)) ctx.deny("R2", "git -c sets core.hooksPath or core.fsmonitor, which runs another program as a git hook.");
      else if (plain(c) === null && !/^[\w.-]+=/.test(shown(c))) ctx.refuse("git -c sets a key built at run time.", "Write the key as literal text.");
    }
  if (g.unreadable || g.sub === null) return ctx.refuse("This git command's folder or subcommand is built at run time.", "Write the folder and the subcommand as literal text: no variable and no $(...), one command per worktree.");
  const { sub, rest } = g;
  if (sub === "config" && ctx.on("R2")) {
    const c = configParse(rest);
    if (c.write) {
      if (!c.key || plain(c.key) === null) ctx.refuse("git config writes a key built at run time.", "Write the key as literal text.");
      else if (HOOK_KEYS.includes(plain(c.key).toLowerCase())) ctx.deny("R2", "git config sets core.hooksPath or core.fsmonitor, which runs another program as a git hook.");
    }
  }
  if (sub === "push" && ctx.on("R3")) pushRule(rest, g.cwd, ctx);
  if (ctx.on("R1")) pathspecRule(sub, rest, g.cwd, ctx);
  if (ctx.on("R7") && g.cwd && inMain(g.cwd, ctx.repo()) && !mainGitAllowed(sub, rest, ctx.row))
    ctx.deny("R7", `git ${sub} changes the main checkout's tree, index or settings: work in a worktree.`);
}

// git config: options end at the first operand; long options match by unique prefix.
const CONFIG_LONG = ["--global", "--system", "--local", "--worktree", "--file", "--blob", "--get", "--get-all", "--get-regexp", "--get-urlmatch", "--replace-all", "--add", "--unset", "--unset-all", "--rename-section", "--remove-section", "--list", "--edit", "--get-color", "--get-colorbool", "--type", "--bool", "--int", "--bool-or-int", "--path", "--expiry-date", "--null", "--name-only", "--includes", "--no-includes", "--show-origin", "--show-scope", "--default", "--no-type"];
const CONFIG_TAKES = ["--file", "--blob", "--type", "--default"];
const CONFIG_ACTIONS = ["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--replace-all", "--add", "--unset", "--unset-all", "--rename-section", "--remove-section", "--list", "--edit", "--get-color", "--get-colorbool"];
function configParse(rest) {
  let action = null;
  let k = 0;
  for (; k < rest.length; k++) {
    const v = plain(rest[k]);
    if (v === null || !v.startsWith("-")) break;
    if (v === "--") {
      k++;
      break;
    }
    if (v.startsWith("--")) {
      const n = v.split("=")[0];
      const m = CONFIG_LONG.includes(n) ? [n] : CONFIG_LONG.filter((o) => o.startsWith(n));
      if (m.length !== 1) continue;
      if (CONFIG_ACTIONS.includes(m[0])) action = m[0];
      if (CONFIG_TAKES.includes(m[0]) && !v.includes("=")) k++;
    } else if (v === "-f") k++;
    else if (v === "-l") action = "--list";
    else if (v === "-e") action = "--edit";
  }
  const ops = rest.slice(k);
  const write = (!action && ops.length >= 2) || (["--add", "--replace-all"].includes(action) && ops.length >= 1);
  const changes = write || ["--unset", "--unset-all", "--rename-section", "--remove-section", "--edit"].includes(action);
  return { action, key: ops[0], write, changes };
}

function currentBranch(dir) {
  return dir ? git(dir, "symbolic-ref", "--short", "-q", "HEAD") : null;
}
function pushRule(rest, cwd, ctx) {
  const prot = ctx.row.protected;
  let all = false;
  let del = false;
  let built = false;
  const pos = [];
  for (let k = 0; k < rest.length; k++) {
    const v = plain(rest[k]);
    if (v === null) {
      built = true;
      pos.push(rest[k]);
      continue;
    }
    if (v === "--") {
      pos.push(...rest.slice(k + 1));
      break;
    }
    if (v.startsWith("--")) {
      const n = v.split("=")[0];
      if (["--all", "--mirror", "--branches"].includes(n)) all = true;
      if (n === "--delete") del = true;
      if (["--repo", "--push-option", "--receive-pack", "--exec"].includes(n) && !v.includes("=")) k++;
    } else if (/^-[a-zA-Z]+$/.test(v)) {
      if (v.includes("d")) del = true;
      if (v.endsWith("o")) k++;
    } else pos.push(rest[k]);
  }
  if (all) return ctx.deny("R3", "This push sends every branch, protected ones included.");
  if (built) return ctx.refuse("A remote or refspec of this push is built at run time.", "Write the remote and the branch as literal text.");
  const specs = pos.slice(1).map(plain);
  if (!specs.length) {
    const b = currentBranch(cwd);
    if (b && prot.includes(b)) ctx.deny("R3", `This push sends the current branch, ${b}, which is protected.`);
    return;
  }
  for (const s0 of specs) {
    const s = s0.replace(/^\+/, "");
    let dst = del ? s : s.includes(":") ? s.slice(s.indexOf(":") + 1) : s;
    if (dst === "HEAD" || dst === "@") dst = currentBranch(cwd) ?? dst;
    dst = dst.replace(/^refs\/heads\//, "").replace(/^heads\//, "");
    if (prot.includes(dst)) return ctx.deny("R3", `This push ${del ? "deletes" : "moves"} ${dst}, a protected branch.`);
  }
}

// R1: git checkout/restore/rm/mv/clean pathspecs that cover the guard files of a checkout.
const PATHSPEC_VALUE = { checkout: ["-b", "-B", "--orphan", "--conflict"], restore: ["-s", "--source"], clean: ["-e", "--exclude"], rm: [], mv: [] };
const GUARD_REL = [".claude/settings.json", ".claude/settings.local.json", ".claude/hooks/", ".mcp.json"];
function pathspecRule(sub, rest, cwd, ctx) {
  if (!PATHSPEC_VALUE[sub] || !cwd) return;
  const w = words(rest);
  if (sub === "restore" && w.some((v) => v === "--staged" || v === "-S") && !w.some((v) => v === "--worktree" || v === "-W")) return;
  if (sub === "clean" && !w.some((v) => v && (/^-[a-zA-Z]*f/.test(v) || v === "--force"))) return;
  const specs = [];
  for (let k = 0; k < rest.length; k++) {
    const v = w[k];
    if (v === "--") {
      specs.push(...rest.slice(k + 1));
      break;
    }
    if (v !== null && v.startsWith("-")) {
      if (PATHSPEC_VALUE[sub].includes(v)) k++;
      continue;
    }
    specs.push(rest[k]);
  }
  if (!specs.length) return;
  const repo = repoOf(cwd);
  if (!repo || !isCheckoutRoot(repo.top, ctx.repo())) return;
  const inc = [];
  let exc = 0;
  for (const s of specs) {
    let v = plain(s);
    if (v === null) return ctx.refuse(`A pathspec of git ${sub} is built at run time.`, "Write each path as literal text.");
    let top = false;
    if (v.startsWith(":")) {
      if (/^:(!|\^|\(([^)]*,)?exclude[,)])/.test(v)) {
        exc++;
        continue;
      }
      if (v.startsWith(":/")) {
        top = true;
        v = v.slice(2);
      } else v = v.replace(/^:\([^)]*\)/, "");
    }
    const abs = top ? path.join(repo.top, v) : path.resolve(cwd, v);
    let rel = path.relative(repo.top, physical(abs));
    rel = rel.replace(/\/+/g, "/").replace(/^(\.\/)+/, "").replace(/\/$/, "");
    if (rel === ".") rel = "";
    if (!rel.startsWith("..")) inc.push(rel);
  }
  if (!inc.length && exc) return ctx.deny("R1", `An exclude-only pathspec makes git ${sub} cover the whole tree, guard files included.`);
  for (const rel of inc) {
    const g = rel.search(/[*?[]/);
    const covers =
      g >= 0
        ? GUARD_REL.some((x) => x.startsWith(rel.slice(0, g)))
        : rel === "" || rel === ".claude" || rel === ".claude/hooks" || rel.startsWith(".claude/hooks/") || /^\.claude\/settings[^/]*\.json$/.test(rel) || rel === ".mcp.json";
    if (covers) return ctx.deny("R1", `git ${sub} on ${rel || "the whole tree"} rewrites guard files: only the owner changes them.`);
  }
}

// R7: what git may do in the main checkout.
const GIT_READS = new Set(["status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "cat-file", "blame", "grep", "describe", "shortlog", "rev-list", "merge-base", "for-each-ref", "show-ref", "name-rev", "check-ignore", "version", "help", "count-objects", "whatchanged", "var", "show-branch", "cherry", "range-diff", "fetch", "push", "ls-remote"]);
function mainGitAllowed(sub, rest, row) {
  const w = words(rest);
  const pos = w.filter((v) => v && !v.startsWith("-"));
  const flags = w.filter((v) => v && v.startsWith("-"));
  if (GIT_READS.has(sub)) return true;
  switch (sub) {
    case "worktree":
      return ["add", "remove", "prune", "list"].includes(pos[0]);
    case "config":
      return !configParse(rest).changes;
    case "branch":
      if (flags.some((f) => ["-d", "-D", "--delete"].includes(f))) return true;
      return !flags.some((f) => /^-[a-zA-Z]*[mMcCfu]|^--(move|copy|force|set-upstream-to|unset-upstream|edit-description|track|no-track)/.test(f)) && (pos.length === 0 || flags.some((f) => ["--list", "-l", "--contains", "--merged", "--no-merged", "--points-at"].includes(f)));
    case "remote":
      return pos.length === 0 || ["show", "get-url"].includes(pos[0]);
    case "stash":
      return ["list", "show"].includes(pos[0]);
    case "tag":
      return pos.length === 0 || flags.some((f) => f === "-l" || f === "--list");
    case "reflog":
      return !["expire", "delete"].includes(pos[0]);
    case "switch":
    case "checkout":
      return !w.includes("--") && pos.length === 1 && row.mainSwitch.includes(pos[0]) && flags.every((f) => ["-q", "--quiet"].includes(f));
    case "pull":
    case "merge":
      return flags.includes("--ff-only");
    default:
      return false;
  }
}

// ── gh: R3 merges, R6 tokens ──
const MERGE_MUTATION = /\b(mergePullRequest|updateRefs?|createCommitOnBranch|enablePullRequestAutoMerge)\b/;
function ghRules(cmd, ctx) {
  const a = [];
  for (let k = 0; k < cmd.args.length; k++) {
    const v = plain(cmd.args[k]);
    if (v === "-R" || v === "--repo") k++;
    else if (!(v ?? "").startsWith("--repo=")) a.push(cmd.args[k]);
  }
  const [s1, s2] = [plain(a[0] ?? litWord("")), plain(a[1] ?? litWord(""))];
  if (s1 === null || (s1 !== "api" && s2 === null)) return ctx.refuse("This gh command is built at run time.", "Write the gh subcommand as literal text.");
  if (s1 === "pr" && s2 === "merge" && ctx.on("R3")) return ctx.deny("R3", "Only the owner merges PRs.");
  if (s1 === "auth" && ctx.on("R6") && (s2 === "token" || (s2 === "status" && has(a, ["-t", "--show-token"])))) return ctx.deny("R6", "This prints the GitHub token.");
  if (s1 === "api" && ctx.on("R3")) apiRule(a.slice(1), ctx);
}
function apiRule(args, ctx) {
  const VALUE = ["-f", "-F", "--field", "--raw-field", "-H", "--header", "-q", "--jq", "-t", "--template", "--hostname", "-p", "--preview", "--cache", "--input"];
  let method = null;
  let apiPath = null;
  const fields = [];
  for (let k = 0; k < args.length; k++) {
    const v = plain(args[k]);
    if (v === "-X" || v === "--method") method = plain(args[++k] ?? litWord("")) ?? "?";
    else if (v && /^(--method=|-X.)/.test(v)) method = v.replace(/^(--method=|-X)/, "");
    else if (["-f", "-F", "--field", "--raw-field"].includes(v)) fields.push(args[++k]);
    else if (v && /^(--field=|--raw-field=|-[fF].)/.test(v)) fields.push(litWord(v.replace(/^(--field=|--raw-field=|-[fF])/, "")));
    else if (v === "--input") {
      fields.push(args[++k]);
      method = method ?? "POST";
    } else if (VALUE.includes(v)) k++;
    else if (v === null || !v.startsWith("-")) apiPath = apiPath ?? args[k];
  }
  if (!apiPath) return;
  const p = plain(apiPath);
  if (p === null) return ctx.refuse("The gh api path is built at run time.", "Write the API path as literal text.");
  if (p === "graphql") {
    if (fields.some((f) => f && MERGE_MUTATION.test(shown(f)))) return ctx.deny("R3", "This GraphQL call merges a PR or moves a branch.");
    if (fields.some((f) => !f || dyn(f))) ctx.refuse("This GraphQL query is built at run time.", "Write each field value as literal text.");
    return;
  }
  const writes = (method ? method.toUpperCase() : fields.length ? "POST" : "GET") !== "GET";
  if (!writes) return;
  const prot = ctx.row.protected.map((b) => b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  if (/\/pulls\/[^/]+\/merge\b/.test(p) || /\/merges\b/.test(p) || new RegExp(`/git/refs/heads/(${prot})$`).test(p)) ctx.deny("R3", "This API call merges a PR or moves a protected branch.");
}

// ── R4: Cloudflare ──
const CF_VALUE = ["--env", "-e", "--config", "-c", "--name", "--command", "--file", "--compatibility-date", "--var", "--define", "--route", "--outdir", "--message", "--tag", "--version-id", "--persist-to", "--account-id", "--script", "--binding", "--database", "--batch-size"];
function cloudflare(cmd, ctx) {
  const pos = operands(cmd.args, CF_VALUE).map(plain);
  const w = words(cmd.args);
  const envW = opt(cmd.args, ["--env", "-e"]);
  if (envW && plain(envW) === null) return ctx.refuse("The wrangler env is built at run time.", "Write the env name as literal text.");
  const env = envW ? plain(envW) : null;
  const [a, b] = pos;
  const testEnv = env === ctx.row.testEnv;
  const deploys = a === "deploy" || a === "upload" || a === "rollback" || (a === "versions" && ["deploy", "upload"].includes(b)) || (a === "secret" && ["put", "delete", "bulk"].includes(b)) || (a === "triggers" && b === "deploy");
  if (deploys) {
    if (w.includes("--dry-run") || testEnv) return;
    return ctx.deny("R4", `This deploys or changes a Worker outside the test env (${env ? `--env ${env}` : "no --env"}): only the owner does that.`);
  }
  if (a === "d1" && (b === "execute" || (b === "migrations" && pos[2] === "apply")) && w.includes("--remote")) {
    const db = b === "execute" ? pos[2] : pos[3];
    if (db === null) return ctx.refuse("The D1 database is named at run time.", "Write the database name as literal text.");
    if (!(ctx.row.testDb && db === ctx.row.testDb && testEnv)) ctx.deny("R4", `This runs SQL or migrations on a remote D1 database (${db}) outside the test database and env.`);
  }
  if (a === "r2" && b === "object" && ["put", "delete"].includes(pos[2]) && !w.includes("--local")) ctx.deny("R4", "This writes a remote R2 object: only --local is allowed.");
}

// ── R4: Vercel ──
const VERCEL_VALUE = ["--scope", "-S", "--token", "-t", "--cwd", "--local-config", "-A", "--global-config", "-Q", "--team", "-T", "--target", "--environment", "-e", "--env", "-b", "--build-env", "-m", "--meta"];
function vercel(cmd, ctx) {
  const w = words(cmd.args);
  const target = opt(cmd.args, ["--target", "--environment"]);
  if (w.includes("--prod") || (target && /^prod/.test(plain(target) ?? "")) || w.some((v) => v && /^(--target|--environment)=prod/.test(v)))
    return ctx.deny("R4", "This touches the production Vercel deployment: main deploys on merge.");
  const pos = operands(cmd.args, VERCEL_VALUE);
  const [a, b] = pos.map(plain);
  if (pos.length && a === null) return ctx.refuse("The vercel subcommand is built at run time.", "Write the subcommand as literal text.");
  if (["promote", "rollback", "redeploy", "alias", "domains", "dns"].includes(a) || (a === "env" && ["add", "rm", "remove", "pull"].includes(b)))
    ctx.deny("R4", `vercel ${a}${a === "env" ? " " + b : ""} changes production or pulls its secrets: only the owner runs it.`);
}

// ── R4: Supabase CLI and psql ──
function supabase(cmd, ctx) {
  const w = words(cmd.args);
  const pos = operands(cmd.args, ["--db-url", "--project-ref", "--workdir", "-o", "--output", "-p", "--password"]).map(plain);
  const refs = ctx.refs();
  if (refs === null) return ctx.ask("The guard can't read this repo's Supabase project list.");
  const text = cmd.args.map(shown).join(" ") + " " + [...cmd.env.values()].map(shown).join(" ");
  if (refs.prod.some((r) => text.includes(r))) return ctx.deny("R4", "This names the production Supabase project: only the owner reaches it.");
  if (cmd.name !== "supabase") return;
  const dbUrl = opt(cmd.args, ["--db-url"]);
  const local = w.includes("--local") || (dbUrl && LOCAL.test(plain(dbUrl) ?? ""));
  if (pos[0] === "db" && pos[1] === "push" && !local) ctx.deny("R4", "supabase db push writes migrations to a linked project: only the owner does that.");
  if (pos[0] === "db" && pos[1] === "reset" && (w.includes("--linked") || (dbUrl && !local))) ctx.deny("R4", "supabase db reset on a linked project wipes it.");
}

// ── R4: Cloud Run (Academy) ──
function gcloud(cmd, ctx) {
  const pos = operands(cmd.args, ["--project", "--region", "--config", "--tag", "--image", "--account"]).map(plain);
  if (pos[0] === "builds" && pos[1] === "submit") ctx.deny("R4", "gcloud builds submit builds and ships to Cloud Run: only the release approver runs it.");
}

// ── R4: package scripts and script files ──
function pkgScript(cmd, ctx) {
  if (!ctx.on("R4")) return;
  const { script } = cmd;
  const s = ctx.row.scripts;
  if (s.deny.includes(script)) return ctx.deny("R4", `The package script ${script} reaches production: only the owner runs it.`);
  if (s.prodRef.includes(script) || s.devOnly.includes(script)) devOnly(script, ctx, s.prodRef.includes(script));
}
function devOnly(what, ctx, onlyNamedProd) {
  const refs = ctx.refs();
  if (refs === null) return ctx.ask("The guard can't read this repo's Supabase project list.");
  if (refs.prod.some((r) => ctx.line.includes(r))) return ctx.deny("R4", `${what} would reach the production Supabase project.`);
  if (onlyNamedProd) return;
  const dev = refs.dev.some((r) => ctx.line.includes(r)) || /localhost|127\.0\.0\.1|local-env\.sh/.test(ctx.line);
  if (!dev) ctx.deny("R4", `${what} writes to whatever .env.local points at: name a DEV ref or the local stack.`);
}
function scriptFile(word, cmd, ctx) {
  if (!ctx.on("R4") || !word) return;
  const p = resolveWord(word, cmd.st) ?? plain(word) ?? "";
  if (ctx.row.denyFiles.some((f) => p.endsWith("/" + f) || p === f)) return ctx.deny("R4", `${path.basename(p)} deploys to production: only the release approver runs it.`);
  const hit = ctx.row.devOnlyFiles.find((f) => p.endsWith("/" + f) || p === f);
  if (hit) devOnly(path.basename(hit), ctx, false);
}

// ── R5: mainnet ──
function clusterOf(w) {
  if (!w) return "none";
  const v = plain(w);
  if (v === null) {
    const vars = w.parts.filter((p) => p.t === "var");
    return w.parts.length === 1 && vars.length === 1 ? `$${vars[0].name}` : "built";
  }
  if (/^(m|mainnet-beta|mainnet)$/.test(v) || /mainnet/.test(v)) return "mainnet";
  if (LOCAL.test(v) || /^l$/.test(v)) return "local";
  if (/^(d|devnet)$/.test(v) || /devnet/.test(v)) return "devnet";
  return "other";
}
const PROGRAM_WRITES = ["deploy", "write-buffer", "upgrade", "set-upgrade-authority", "close", "extend"];
const IDL_WRITES = ["init", "upgrade", "write-buffer", "set-buffer", "set-authority", "erase-authority", "close"];
function mainnet(cmd, ctx) {
  const r5 = ctx.row.r5;
  if (cmd.name === "solana") {
    const c = clusterOf(opt(cmd.args, ["--url", "-u"]));
    if (c === "mainnet") return ctx.deny("R5", "This solana command targets mainnet.");
    const pos = operands(cmd.args, ["--url", "-u", "-k", "--keypair", "--program-id", "--buffer", "--upgrade-authority", "--max-len", "--with-compute-unit-price", "--commitment", "--ws", "--fee-payer"]).map(plain);
    if (pos[0] === "program" && PROGRAM_WRITES.includes(pos[1])) {
      const ok = r5 ? c === "local" || r5.programUrlVars.some((v) => c === `$${v}`) : c === "devnet" || c === "local";
      if (!ok) {
        if (!r5 && (c === "built" || c.startsWith("$"))) return ctx.refuse("The cluster of this program write is built at run time.", "Write --url devnet or a localnet URL as literal text.");
        ctx.deny("R5", `solana program ${pos[1]} needs an explicit ${r5 ? "$" + r5.programUrlVars[0] + " or localnet" : "devnet or localnet"} --url.`);
      }
    }
    return;
  }
  const clW = opt(cmd.args, ["--provider.cluster"]);
  const c = clusterOf(clW);
  const pos = operands(cmd.args, ["--provider.cluster", "--provider.wallet", "-p", "--program-name", "--program-keypair"]).map(plain);
  if (c === "mainnet") return ctx.deny("R5", "This anchor command targets mainnet.");
  if (r5?.anchorLocalOnly) {
    const writes = ["deploy", "upgrade", "migrate", "test"].includes(pos[0]) || (pos[0] === "idl" && IDL_WRITES.includes(pos[1]));
    if (writes && c !== "local") ctx.deny("R5", `anchor ${pos[0]} runs only against localnet here.`);
    return;
  }
  if (pos[0] === "deploy" && c !== "devnet" && c !== "local") ctx.deny("R5", "anchor deploy needs --provider.cluster devnet or localnet.");
  if (pos[0] === "test" && cmd.args.some((a) => plain(a) === "--skip-deploy") && c !== "none" && c !== "local") ctx.deny("R5", "anchor test --skip-deploy runs against a non-local cluster.");
}

// ── interpreters: R6 environment dumps, R4 script files, and code that runs a guarded program ──
const SPAWNS = /\b(os\.system|subprocess|popen|spawn(Sync)?|exec(Sync|File|FileSync)?\s*\(|child_process|system\s*\(|Bun\.spawn|Deno\.Command)/;
const ENV_DUMP = /process\.env(?!\s*(\.|\[|\?\.))|os\.environ(?!\s*(\[|\.get))/;
function interpreter(cmd, ctx) {
  const code = [];
  for (let k = 0; k < cmd.args.length; k++) {
    const v = plain(cmd.args[k]);
    if (["-e", "-p", "--eval", "--print", "-c", "-E"].includes(v)) code.push(cmd.args[k + 1] ? shown(cmd.args[k + 1]) : "");
  }
  if (cmd.args.some((a) => plain(a) === "-") || !cmd.args.length) code.push(...cmd.seg.heredocs.map((h) => h.body), ...cmd.seg.herestrings.map(shown));
  const all = code.join("\n");
  if (ctx.on("R6") && ENV_DUMP.test(all)) ctx.deny("R6", "This prints the whole environment, which holds keys.");
  if (SPAWNS.test(all) && GUARDED.test(all)) ctx.refuse("This code starts a guarded program, which the guard can't read.", "Run the guarded program as its own command.");
  const script = cmd.args.find((a) => /\.(m?[jt]s|cjs|py|sh|rb)$/.test(plain(a) ?? ""));
  if (script) scriptFile(script, cmd, ctx);
}

// ── file tools and MCP ──
export function fileTool(tool, input, cwd, ctx) {
  const target = input?.file_path ?? input?.notebook_path ?? input?.path;
  if (typeof target !== "string" || !target) return;
  const st = { cwd, vars: new Map() };
  if (tool === "Read" || tool === "Grep") {
    if (!ctx.on("R6")) return;
    const p = path.resolve(cwd ?? "/", target);
    if (isSecret(p, ctx)) ctx.deny("R6", "This reads a secret file: its keys would land in the transcript.");
    if (tool === "Grep" && typeof input.glob === "string" && isSecretFile(input.glob)) ctx.deny("R6", "This greps secret files.");
    return;
  }
  writeTarget(litWord(target), st, ctx);
}
export function mcpTool(tool, input, ctx) {
  if (!ctx.on("R4") || !/^mcp__.+__(execute_sql|apply_migration)$/.test(tool) || !ctx.row.supabase) return;
  const refs = ctx.refs();
  if (refs === null) return ctx.ask("The guard can't read this repo's Supabase project list.");
  if (refs.prod.includes(input?.project_id)) ctx.deny("R4", "This runs SQL or a migration on the production Supabase project: only the owner does that.");
}
