// The command walker: reads a Bash line segment by segment, tracks cd and simple assignments, unwraps the
// common wrappers, reads shell strings again, and hands each command that runs to the rules.
import { homedir } from "node:os";
import path from "node:path";
import { expandGlob } from "./paths.mjs";
import { dyn, hasGlob, lex, plain, shown, subsOf, Unreadable } from "./shell.mjs";

const MAX_DEPTH = 6;
export const GUARDED = /(^|[\s;&|('"`=/])(git|gh|wrangler|opennextjs-cloudflare|vercel|vc|supabase|solana|anchor|claude|psql|gcloud)(?=$|[\s;&|)'"`])/;
export const namesGuarded = (text) => GUARDED.test(text);
export const base = (v) => v.slice(v.lastIndexOf("/") + 1);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
export const INTERPRETERS = new Set(["node", "python", "python3", "ruby", "perl", "bun", "deno", "tsx", "ts-node"]);
// Package-manager words that run a bin of the same name instead of a script.
const BINS = new Set(["wrangler", "opennextjs-cloudflare", "vercel", "vc", "supabase", "claude", "gcloud", "solana", "anchor", "tsx", "node"]);

// An assignment word NAME=value: the name and the value word.
export function assignment(w) {
  let prefix = "";
  let k = 0;
  while (k < w.parts.length && w.parts[k].t === "lit" && !w.parts[k].q) prefix += w.parts[k++].v;
  const m = /^([A-Za-z_]\w*)\+?=/.exec(prefix);
  if (!m) return null;
  const rest = prefix.slice(m[0].length);
  return { name: m[1], value: { parts: [...(rest ? [{ t: "lit", v: rest, q: false }] : []), ...w.parts.slice(k)] } };
}

// A word as a path from the command's folder, or null when the shell builds it in a way the guard can't follow.
export function resolveWord(w, st) {
  let s = "";
  const parts = w.parts;
  for (let k = 0; k < parts.length; k++) {
    const p = parts[k];
    if (p.t === "lit") {
      if (k === 0 && !p.q && p.v === "~" && (parts.length === 1 || (parts[1].t === "lit" && parts[1].v.startsWith("/")))) s += homedir();
      else s += p.v;
    } else if (p.t === "var" && !p.complex) {
      const v = p.name === "HOME" ? homedir() : p.name === "PWD" ? st.cwd : st.vars.has(p.name) ? st.vars.get(p.name) : p.name === "CLAUDE_PROJECT_DIR" ? process.env.CLAUDE_PROJECT_DIR : null;
      if (typeof v !== "string") return null;
      s += v;
    } else return null;
  }
  if (path.isAbsolute(s)) return path.normalize(s);
  return st.cwd ? path.resolve(st.cwd, s) : null;
}
// The files a word names: the path, or the matches of a glob in its last part.
export function filesOf(w, st) {
  const p = resolveWord(w, st);
  if (p === null) return [];
  return hasGlob(w) ? expandGlob(p) : [p];
}

const isOpt = (w) => {
  const v = plain(w);
  return v !== null && v.startsWith("-") && v !== "-";
};
// The words after the options, where `withValue` lists the options that take the next word.
export function operands(args, withValue = []) {
  const out = [];
  for (let k = 0; k < args.length; k++) {
    const v = plain(args[k]);
    if (v === "--") return out.concat(args.slice(k + 1));
    if (v !== null && v.startsWith("-") && v !== "-") {
      if (withValue.includes(v)) k++;
      continue;
    }
    out.push(args[k]);
  }
  return out;
}

// Wrappers: each returns the words of the command it runs, or null when it was read in another way.
function skipOpts(args, withValue = [], stopAt = null) {
  let k = 0;
  while (k < args.length) {
    const v = plain(args[k]);
    if (v === null || !v.startsWith("-") || v === "-") break;
    k++;
    if (v === "--") break;
    if (withValue.includes(v)) k++;
    if (stopAt && stopAt(v)) break;
  }
  return args.slice(k);
}

export function walk(src, ctx, st, depth = 0) {
  if (depth > MAX_DEPTH) return ctx.refuse("The command nests shells too deeply to read.", "Run the inner command directly.");
  let items;
  try {
    items = lex(src);
  } catch (e) {
    if (!(e instanceof Unreadable)) throw e;
    if (namesGuarded(src)) ctx.refuse(`The guard can't read this line (${e.message}), and it names a guarded program.`, "Write it as one plain command; for a commit or PR text, use -m with plain double quotes, or a file with -F or --body-file.");
    return;
  }
  const saved = [];
  for (const it of items) {
    if (it.open) saved.push({ cwd: st.cwd, vars: new Map(st.vars) });
    else if (it.close) Object.assign(st, saved.pop() ?? {});
    else segment(it, ctx, st, depth);
  }
}

function segment(seg, ctx, st, depth) {
  const all = [...seg.words, ...seg.redirs.map((r) => r.target), ...seg.herestrings];
  for (const w of all) for (const s of subsOf(w)) walk(s, ctx, { cwd: st.cwd, vars: new Map(st.vars) }, depth + 1);
  let words = seg.words;
  // Shell keywords lead into the command, before any assignment (`do p=$(…)`).
  while (words.length && KEYWORDS.has(plain(words[0]))) words = words.slice(1);
  const env = new Map();
  while (words.length && assignment(words[0])) {
    const a = assignment(words[0]);
    env.set(a.name, a.value);
    words = words.slice(1);
  }
  ctx.rules.segment(seg, st, ctx, env);
  if (!words.length) {
    for (const [k, v] of env) st.vars.set(k, plain(v) ?? resolveDyn(v, st));
    return;
  }
  // A for, select or case header, or a function header, runs nothing itself.
  if (HEADERS.has(plain(words[0]))) return;
  run(words, env, seg, ctx, st, depth, false);
}
const resolveDyn = (w, st) => resolveWord(w, st);
const KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "}", "done", "fi", "esac"]);
const HEADERS = new Set(["for", "select", "case", "function"]);

// One command, unwrapped until the program that runs.
function run(words, env, seg, ctx, st, depth, xargs) {
  for (let guard = 0; guard < 12 && words.length; guard++) {
    const v = plain(words[0]);
    if (v === null) {
      ctx.refuse(`The program ${shown(words[0])} is built at run time, so the guard can't read what runs.`, "Write the program's name as literal text.");
      return;
    }
    const name = base(v);
    const args = words.slice(1);
    if (name === "env") {
      let k = 0;
      for (; k < args.length; k++) {
        const a = plain(args[k]);
        const as = assignment(args[k]);
        if (as) env.set(as.name, as.value);
        else if (a === "-u" || a === "--unset") k++;
        else if (a === "--") {
          k++;
          break;
        } else if (a === null || !a.startsWith("-")) break;
      }
      if (k >= args.length) return ctx.rules.command({ name: "env", word: words[0], args: [], env, seg, st, xargs, bare: true }, ctx);
      words = args.slice(k);
    } else if (["nohup", "time", "nice", "exec", "command", "timeout", "stdbuf"].includes(name)) {
      if (name === "command" && args.some((a) => ["-v", "-V"].includes(plain(a)))) return;
      let rest = skipOpts(args, ["-n", "-a", "-s", "-k", "--signal", "--kill-after", "-i", "-o", "-e"]);
      if (name === "timeout") rest = rest.slice(1);
      words = rest;
    } else if (name === "xargs") {
      words = skipOpts(args, ["-I", "-L", "-n", "-P", "-s", "-E", "-d", "-a"]);
      if (!words.length) return;
      xargs = true;
    } else if (SHELLS.has(name)) {
      let k = 0;
      let cflag = false;
      for (; k < args.length; k++) {
        const a = plain(args[k]);
        if (a === null || !/^[-+]/.test(a) || a === "-" ) break;
        if (a === "--") {
          k++;
          break;
        }
        if (/^-[a-zA-Z]*c/.test(a)) cflag = true;
        if (a === "-o" || a === "+o") k++;
      }
      const rest = args.slice(k);
      if (cflag) {
        const s = rest.length ? plain(rest[0]) : null;
        if (s === null) return ctx.refuse("A shell runs a string built at run time, so the guard can't read it.", "Run the command directly, or write its full text inside the quotes.");
        return walk(s, ctx, { cwd: st.cwd, vars: new Map(st.vars) }, depth + 1);
      }
      if (!rest.length || plain(rest[0]) === "-") return fedShell(seg, ctx, st, depth);
      ctx.rules.command({ name: "script", script: rest[0], word: rest[0], args: rest.slice(1), env, seg, st, xargs }, ctx);
      words = innerOf(rest.slice(1));
    } else if (name === "eval") {
      const texts = args.map(plain);
      if (texts.includes(null)) return ctx.refuse("eval runs a string built at run time, so the guard can't read it.", "Write the command itself, without eval.");
      return walk(texts.join(" "), ctx, { cwd: st.cwd, vars: new Map(st.vars) }, depth + 1);
    } else if (["npx", "pnpx", "bunx"].includes(name) || (["pnpm", "yarn", "npm"].includes(name) && ["dlx", "exec", "x"].includes(plain(skipOpts(args, PM_VALUE)[0] ?? { parts: [] }) ?? ""))) {
      let rest = ["npx", "pnpx", "bunx"].includes(name) ? args : skipOpts(args, PM_VALUE).slice(1);
      const ci = rest.findIndex((a) => plain(a) === "-c" || plain(a) === "--call");
      if (ci >= 0 && ci < rest.length - 1) {
        const s = plain(rest[ci + 1]);
        if (s === null) return ctx.refuse("A package runner runs a string built at run time.", "Write the command's full text after -c.");
        return walk(s, ctx, { cwd: st.cwd, vars: new Map(st.vars) }, depth + 1);
      }
      rest = skipOpts(rest, ["-p", "--package"]);
      if (!rest.length) return;
      const pkg = plain(rest[0]);
      if (pkg === null) return ctx.refuse("A package runner runs a package named at run time.", "Write the package name as literal text.");
      words = [{ parts: [{ t: "lit", v: pkgBin(pkg), q: true }] }, ...rest.slice(1)];
    } else if (["pnpm", "npm", "yarn", "bun"].includes(name)) {
      const rest = skipOpts(args, PM_VALUE);
      const sub = rest.length ? plain(rest[0]) : "";
      if (sub === null) return ctx.refuse("A package script is named at run time.", "Write the script name as literal text.");
      if (sub === "run" || sub === "run-script") {
        const script = skipOpts(rest.slice(1), PM_VALUE)[0];
        if (!script) return;
        const sv = plain(script);
        if (sv === null) return ctx.refuse("A package script is named at run time.", "Write the script name as literal text.");
        return ctx.rules.command({ name: "pkgscript", pm: name, script: sv, word: words[0], args: skipOpts(rest.slice(1), PM_VALUE).slice(1), env, seg, st, xargs }, ctx);
      }
      if (BINS.has(sub)) {
        words = rest;
        continue;
      }
      if (name !== "npm" && sub && !PM_BUILTINS.has(sub) && name !== "bun")
        return ctx.rules.command({ name: "pkgscript", pm: name, script: sub, word: words[0], args: rest.slice(1), env, seg, st, xargs }, ctx);
      return ctx.rules.command({ name, word: words[0], args, env, seg, st, xargs }, ctx);
    } else if (/\.(sh|bash|zsh)$/.test(v)) {
      // A script run by its path: the script, then the command its arguments name (heavy.sh <command>).
      ctx.rules.command({ name: "script", script: words[0], word: words[0], args, env, seg, st, xargs }, ctx);
      words = innerOf(args);
    } else {
      const cmd = { name, word: words[0], args, env, seg, st, xargs };
      ctx.rules.command(cmd, ctx);
      if ((name === "cd" || name === "pushd") && !seg.piped && !seg.pipesOut) {
        const to = args.find((a) => !isOpt(a));
        st.cwd = to ? resolveWord(to, st) : homedir();
      }
      if (name === "export")
        for (const a of args) {
          const as = assignment(a);
          if (as) st.vars.set(as.name, plain(as.value) ?? resolveWord(as.value, st));
        }
      if (name === "find") {
        // find … -exec <command> ; runs that command.
        const k = args.findIndex((a) => ["-exec", "-execdir", "-ok", "-okdir"].includes(plain(a)));
        if (k >= 0) {
          const end = args.findIndex((a, j) => j > k && [";", "+"].includes(plain(a)));
          run(args.slice(k + 1, end < 0 ? undefined : end), new Map(), seg, ctx, st, depth, true);
        }
      }
      return;
    }
  }
}
// The command a script's arguments name: from the first word that is not an option.
function innerOf(args) {
  const k = args.findIndex((a) => !isOpt(a));
  if (k < 0) return [];
  const v = plain(args[k]);
  return v !== null && /^[\w@./~-]+$/.test(v) && !/\.(json|txt|md|log|csv|so)$/.test(v) ? args.slice(k) : [];
}
const PM_VALUE = ["-C", "--dir", "-F", "--filter", "--prefix", "-w", "--workspace", "--reporter", "--cwd"];
const PM_BUILTINS = new Set(["install", "i", "add", "remove", "rm", "update", "up", "outdated", "list", "ls", "why", "link", "unlink", "prune", "store", "audit", "licenses", "publish", "pack", "rebuild", "init", "create", "config", "set", "get", "patch", "patch-commit", "env", "root", "bin", "import", "fetch", "help", "info", "view", "test", "t", "start", "approve-builds", "setup", "self-update", "cache", "dedupe", "workspace", "workspaces", "upgrade", "global"]);
export const pkgBin = (pkg) => {
  const name = pkg.replace(/(.)@[^/]*$/, "$1");
  return name === "@anthropic-ai/claude-code" ? "claude" : base(name);
};

// A shell fed by a heredoc, a here-string or a pipe.
function fedShell(seg, ctx, st, depth) {
  for (const h of seg.heredocs) walk(h.body, ctx, { cwd: st.cwd, vars: new Map(st.vars) }, depth + 1);
  for (const w of seg.herestrings) {
    const s = plain(w);
    if (s === null) ctx.refuse("A shell reads a string built at run time.", "Run the commands directly, or write them as literal text.");
    else walk(s, ctx, { cwd: st.cwd, vars: new Map(st.vars) }, depth + 1);
  }
  if (seg.piped && !seg.heredocs.length && !seg.herestrings.length && namesGuarded(ctx.line)) ctx.refuse("A shell reads its commands from a pipe, and the line names a guarded program.", "Run the guarded program as its own command, not through a piped shell.");
}
export { dyn, plain, shown };
