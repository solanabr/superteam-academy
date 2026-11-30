// Path helpers: the main checkout and its worktrees (through git's common dir), the path the system opens,
// and the shapes of the guard files and the secret files.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const GUARD_HOME = "/Users/thomgabriel/Documents/STBR/stbr-guard";
const DARWIN = process.platform === "darwin";
export const fold = (p) => (DARWIN ? p.toLowerCase() : p);
export const isDir = (p) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const exists = (p) => {
  try {
    statSync(p);
    return true;
  } catch {
    return false;
  }
};
export const within = (dir, p) => {
  const rel = path.relative(fold(dir), fold(p));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

// The path the system opens: symlinks followed for the part that exists, the rest added as written.
export function physical(p) {
  const abs = path.resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const dir = path.dirname(abs);
    return dir === abs ? abs : path.join(physical(dir), path.basename(abs));
  }
}

// The git env vars of the hook's caller must not move the lookup.
const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
export function git(dir, ...args) {
  try {
    return execFileSync("git", ["-C", dir, ...args], { env: gitEnv(), encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

// The repository of a folder: its common dir, the main checkout and the toplevel of the checkout that holds it.
const repoCache = new Map();
export function repoOf(dir) {
  if (!dir || !isDir(dir)) return null;
  if (repoCache.has(dir)) return repoCache.get(dir);
  let info = null;
  const out = git(dir, "rev-parse", "--git-common-dir", "--show-toplevel");
  if (out) {
    const [common, top] = out.split("\n");
    const c = physical(path.resolve(dir, common));
    if (path.basename(c) === ".git" && top) info = { common: c, main: path.dirname(c), top: physical(top) };
  }
  repoCache.set(dir, info);
  return info;
}

// A checkout of the repo: the main checkout or one of its worktrees.
export function isCheckoutRoot(dir, repo) {
  if (!repo) return false;
  if (fold(dir) === fold(repo.main)) return true;
  try {
    const named = /^gitdir:\s*(.+)$/m.exec(readFileSync(path.join(dir, ".git"), "utf8"));
    if (!named) return false;
    const gitDir = path.resolve(dir, named[1].trim());
    const common = physical(path.resolve(gitDir, readFileSync(path.join(gitDir, "commondir"), "utf8").trim()));
    return fold(common) === fold(repo.common);
  } catch {
    return false;
  }
}

// Inside the main checkout and not in a worktree under it.
export function inMain(p, repo) {
  if (!repo) return false;
  const rel = path.relative(fold(repo.main), fold(physical(p)));
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  if (/^\.claude\/worktrees\/./.test(rel)) return false;
  for (let d = path.dirname(physical(p)); within(repo.main, d) && fold(d) !== fold(repo.main); d = path.dirname(d)) if (exists(path.join(d, ".git"))) return false;
  return true;
}
export const relToMain = (p, repo) => path.relative(fold(repo.main), fold(physical(p)));

// R1: the guard files, by the shape of the path.
const CLAUDE_GUARD = /\/\.claude\/(hooks(\/|$)|settings[^/]*\.json$)/i;
const GIT_GUARD = /\/\.git\/(config$|hooks(\/|$))/i;
export function isGuardFile(abs, repo) {
  const forms = [abs, physical(abs)];
  return forms.some(
    (f) =>
      CLAUDE_GUARD.test(f) ||
      GIT_GUARD.test(f) ||
      within(GUARD_HOME, f) ||
      (path.basename(f).toLowerCase() === ".mcp.json" && isCheckoutRoot(path.dirname(f), repo)),
  );
}
// A folder whose removal takes guard files along.
export function holdsGuardFiles(abs, repo) {
  const p = physical(abs);
  if (!isDir(p)) return false;
  if (path.basename(p).toLowerCase() === ".claude" || isDir(path.join(p, ".claude"))) return true;
  const anchors = [path.join(homedir(), ".claude"), GUARD_HOME];
  if (repo) anchors.push(repo.main, repo.common);
  return anchors.some((a) => within(p, a));
}

// R2: husky's init files run on every git hook of a husky repo.
export const isHuskyFile = (abs) => {
  const rel = path.relative(homedir(), physical(abs));
  return rel === ".huskyrc" || rel.startsWith(".config/husky/") || rel === ".config/husky";
};

// R6: secret files. PR B's 15 names, the token files, and never an *.example file.
const SECRET_NAMES = [
  /^\.env$/, /^\.env\.local$/, /^\.env\..+\.local$/, /^\.env\.production/, /^\.env\.development/, /^\.env\.staging/, /^\.env\.test/,
  /^\.dev\.vars$/, /^\.dev\.vars\.local$/, /^\.dev\.vars\..+\.local$/, /^\.dev\.vars\.production/, /^\.dev\.vars\.staging/, /^\.dev\.vars\.test/,
  /^\.dev\.vars\.e2e-backup$/, /^deploy-secrets\.env$/,
];
const TOKEN_FILES = ["/.config/gh/hosts.yml", "/.netrc", "/.git-credentials", "/com.vercel.cli/auth.json", "/.supabase/access-token", "/.config/solana/id.json"];
export const READ_DENY_NAMES = [
  ".env", ".env.local", ".env.*.local", ".env.production*", ".env.development*", ".env.staging*", ".env.test*",
  ".dev.vars", ".dev.vars.local", ".dev.vars.*.local", ".dev.vars.production*", ".dev.vars.staging*", ".dev.vars.test*",
  ".dev.vars.e2e-backup", "deploy-secrets.env",
];
export const READ_DENY_TOKENS = ["~/.config/gh/hosts.yml", "~/.netrc", "~/.git-credentials", "//**/com.vercel.cli/auth.json", "~/.supabase/access-token", "~/.config/solana/id.json"];
export function isSecretFile(p) {
  const name = path.basename(p);
  if (name.endsWith(".example")) return false;
  if (SECRET_NAMES.some((r) => r.test(name))) return true;
  return TOKEN_FILES.some((t) => p.endsWith(t));
}

// A glob in the last part of a path, matched against that folder (no dotfiles unless the pattern starts with a dot).
export function expandGlob(abs) {
  const dir = path.dirname(abs);
  const pat = path.basename(abs);
  if (/[*?[]/.test(dir)) return [];
  const re = new RegExp(
    "^" +
      pat
        .replace(/[.+^${}()|\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".")
        .replace(/\[!/g, "[^") +
      "$",
  );
  try {
    return readdirSync(dir)
      .filter((n) => re.test(n) && (pat.startsWith(".") || !n.startsWith(".")))
      .map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}
