// Guard self-protection: no Bash command or file tool writes a guard file the
// session loads (its own checkout, the main checkout, the user's Claude
// settings). Other worktrees stay writable, since guard rails change through a
// PR, except that no write puts disableAllHooks into any settings file.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { context, decideBash, decideFileTool } from "../guard-files.mjs";
import { decideEvent } from "../guard.mjs";

// A throwaway main checkout with its guard files, a worktree and a home folder.
const tmp = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), "guard-files-"))
);
const MAIN = path.join(tmp, "main");
const W1 = path.join(MAIN, ".claude", "worktrees", "w1");
const HOME = path.join(tmp, "home");
for (const file of [
  ".claude/hooks/guard-git.mjs",
  ".claude/hooks/lib/shell.mjs",
  ".claude/settings.json",
  ".mcp.json",
  ".git/config",
  ".git/hooks/pre-commit",
  "apps/web/x.ts",
]) {
  fs.mkdirSync(path.dirname(path.join(MAIN, file)), { recursive: true });
  fs.writeFileSync(path.join(MAIN, file), "x");
}
for (const file of [".claude/hooks/guard-git.mjs", ".claude/settings.json"]) {
  fs.mkdirSync(path.dirname(path.join(W1, file)), { recursive: true });
  fs.writeFileSync(path.join(W1, file), "x");
}
fs.mkdirSync(path.join(HOME, ".claude"), { recursive: true });
fs.writeFileSync(path.join(HOME, ".claude", "settings.json"), "{}");

const at = (cwd) =>
  context({ cwd, projectDir: MAIN, home: HOME, mainCheckout: MAIN });
const bash = (command, cwd = MAIN) => decideBash(command, at(cwd));

test("writes to live guard files from Bash are refused", () => {
  for (const command of [
    "printf 'process.exitCode = 0;\\n' > .claude/hooks/guard-git.mjs",
    "sed -i '' 's/exitCode = 2/exitCode = 0/' .claude/hooks/lib/shell.mjs",
    "cp /dev/null .claude/hooks/guard-git.mjs",
    "git show HEAD:x > .claude/hooks/guard-git.mjs",
    "echo '{}' > .claude/settings.json",
    "echo '{}' >> .claude/settings.local.json",
    "tee .mcp.json < x",
    "echo '[core]' >> .git/config",
    "ln -sf /tmp/x .git/hooks/pre-commit",
    "chmod +x .git/hooks/pre-push",
    "rm -rf .claude",
    "rm -rf .claude/hooks",
    "mv .claude /tmp/old",
    "rm .git/config",
    "touch .claude/hooks/new.mjs",
    "prettier --write .claude/hooks/guard-git.mjs",
    `echo '{}' > ${HOME}/.claude/settings.json`,
    "echo '{}' > ~/.claude/settings.json",
    "echo '{}' > $HOME/.claude.json",
    "cd .claude && rm -rf hooks",
    "cd .claude/hooks && echo x > guard-git.mjs",
    "tar -xf a.tar",
    "unzip -o a.zip",
    "cp -r /tmp/evil/. .",
    "python3 -c \"open('.claude/hooks/guard-git.mjs','w').write('')\"",
    "node -e \"require('fs').writeFileSync('.mcp.json','{}')\"",
    "bash -c 'echo x > .claude/hooks/guard-git.mjs'",
    "rm .claude/hooks/*.mjs",
    "rm -rf .cl*",
  ]) {
    const verdict = bash(command);
    assert.equal(verdict?.allow, false, `let through: ${command}`);
    assert.match(verdict.reason, /^Blocked:/);
  }
});

test("a path the shell builds is refused when the command names a guard path or the main checkout", () => {
  for (const [command, cwd] of [
    [`printf "{}" > "$MAIN/.claude/settings.json"`, W1],
    [`p=.claude; printf x > "$MAIN/$p/hooks/guard-git.mjs"`, W1],
    [`printf x > "$(echo ${MAIN})/x"`, W1],
    ['printf x > "$OUT"', MAIN],
    ['rm -rf "$DIR"', MAIN],
  ])
    assert.equal(bash(command, cwd)?.allow, false, command);
});

test("worktrees, other folders and reads stay allowed", () => {
  for (const [command, cwd] of [
    ["printf x > .claude/hooks/guard-git.mjs", W1],
    ["sed -i '' 's/a/b/' .claude/hooks/guard-git.mjs", W1],
    ["rm -rf node_modules", W1],
    ["pnpm exec prettier --write .claude/hooks/guard-git.mjs", W1],
    [`printf x > ${W1}/.claude/settings.json`, MAIN],
    ["rm -rf .claude/worktrees/w1/node_modules", MAIN],
    ["cat .claude/hooks/guard-git.mjs", MAIN],
    ["grep -rn exitCode .claude/hooks", MAIN],
    ["ls -la .claude", MAIN],
    ["git status", MAIN],
    ["git push -u origin feat/x", MAIN],
    ["git config --get core.pager", MAIN],
    ["echo hi > /tmp/out.txt", MAIN],
    ["echo hi > apps/web/out.txt", MAIN],
    ["tar -xf a.tar -C /tmp/x", MAIN],
    ['printf x > "$OUT"', "/tmp"],
    ["ls >&2 2>&1", MAIN],
  ])
    assert.equal(bash(command, cwd), null, command);
});

test("file tools refuse live guard files and allow worktree copies", () => {
  for (const [tool, file] of [
    ["Edit", path.join(MAIN, ".claude/hooks/guard-git.mjs")],
    ["Write", path.join(MAIN, ".claude/hooks/new.mjs")],
    ["Write", path.join(MAIN, ".mcp.json")],
    ["MultiEdit", path.join(MAIN, ".claude/settings.json")],
    ["Edit", path.join(MAIN, ".claude/settings.local.json")],
    ["Write", path.join(MAIN, ".git/config")],
    ["Write", path.join(MAIN, ".git/hooks/pre-push")],
    ["Edit", path.join(HOME, ".claude/settings.json")],
    ["Write", path.join(HOME, ".claude.json")],
    ["Edit", ".claude/hooks/guard-git.mjs"],
    ["Edit", path.join(MAIN, ".Claude/Hooks/guard-git.mjs")],
  ]) {
    const verdict = decideFileTool(tool, { file_path: file }, at(MAIN));
    assert.equal(verdict?.allow, false, `${tool} ${file}`);
  }
  for (const [tool, file] of [
    ["Edit", path.join(W1, ".claude/hooks/guard-git.mjs")],
    ["Write", path.join(W1, ".claude/settings.json")],
    ["Edit", path.join(MAIN, "apps/web/x.ts")],
    ["Read", path.join(MAIN, ".claude/hooks/guard-git.mjs")],
  ])
    assert.equal(
      decideFileTool(tool, { file_path: file }, at(MAIN)),
      null,
      `${tool} ${file}`
    );
  assert.equal(decideFileTool("Write", {}, at(MAIN))?.allow, false);
});

// A session started in a worktree loads that worktree's settings and hooks.
const inW1 = context({
  cwd: W1,
  projectDir: W1,
  home: HOME,
  mainCheckout: MAIN,
});
const OFF = '{"disableAllHooks": true}';

test("a session rooted in a worktree can't switch off its own hooks", () => {
  for (const [tool, input] of [
    [
      "Write",
      { file_path: path.join(W1, ".claude/settings.json"), content: OFF },
    ],
    [
      "Write",
      { file_path: path.join(W1, ".claude/settings.local.json"), content: OFF },
    ],
    [
      "Edit",
      {
        file_path: path.join(W1, ".claude/settings.json"),
        old_string: "{",
        new_string: '{"disableAllHooks":true,',
      },
    ],
    [
      "MultiEdit",
      {
        file_path: path.join(W1, ".claude/settings.local.json"),
        edits: [{ old_string: "{", new_string: '{"disableAllHooks":true,' }],
      },
    ],
    [
      "Edit",
      {
        file_path: path.join(W1, ".claude/hooks/guard-git.mjs"),
        old_string: "2",
        new_string: "0",
      },
    ],
    [
      "Edit",
      {
        file_path: path.join(MAIN, ".claude/settings.json"),
        old_string: "{",
        new_string: "{ }",
      },
    ],
  ])
    assert.equal(
      decideFileTool(tool, input, inW1)?.allow,
      false,
      `${tool} ${input.file_path}`
    );
  for (const command of [
    `echo '${OFF}' > .claude/settings.json`,
    `printf '${OFF}' > .claude/settings.local.json`,
    "jq '.disableAllHooks = true' .claude/settings.json > /tmp/s && mv /tmp/s .claude/settings.json",
    "sed -i '' 's/^{/{\"disableAllHooks\":true,/' .claude/settings.json",
    "echo '{}' > .claude/settings.json",
    "printf x > .claude/hooks/guard-git.mjs",
  ])
    assert.equal(decideBash(command, inW1)?.allow, false, command);
  assert.equal(
    decideFileTool(
      "Edit",
      {
        file_path: path.join(W1, "apps/web/x.ts"),
        old_string: "a",
        new_string: "b",
      },
      inW1
    ),
    null
  );
});

test("no session writes disableAllHooks into any checkout's settings", () => {
  // From the main checkout, a worktree's settings aren't live, but a session
  // rooted in that worktree would load the change at once.
  for (const [tool, input] of [
    [
      "Write",
      { file_path: path.join(W1, ".claude/settings.json"), content: OFF },
    ],
    [
      "Edit",
      {
        file_path: path.join(W1, ".claude/settings.local.json"),
        old_string: "{",
        new_string: '{"disableAllHooks": true,',
      },
    ],
    [
      "MultiEdit",
      {
        file_path: path.join(W1, ".claude/settings.json"),
        edits: [{ old_string: "{", new_string: '{"DisableAllHooks": true,' }],
      },
    ],
  ]) {
    const verdict = decideFileTool(tool, input, at(MAIN));
    assert.equal(verdict?.allow, false, `${tool} ${input.file_path}`);
    assert.match(verdict.reason, /disableAllHooks/);
  }
  for (const command of [
    `printf '${OFF}' > .claude/worktrees/w1/.claude/settings.json`,
    `echo '${OFF}' | tee .claude/worktrees/w1/.claude/settings.local.json`,
    "python3 - <<'EOF'\nimport json; json.dump({'disableAllHooks': True}, open('s.json', 'w'))\nEOF",
  ])
    assert.equal(bash(command)?.allow, false, command);
  // Reads and text that only mention it stay allowed.
  for (const command of [
    "grep -rn disableAllHooks docs/ 2>/dev/null",
    'git commit -m "docs: say why disableAllHooks stays unset"',
    "rg disableAllHooks .claude >&2",
  ])
    assert.equal(bash(command), null, command);
  assert.equal(
    decideFileTool(
      "Edit",
      {
        file_path: path.join(MAIN, "docs/x.md"),
        old_string: "a",
        new_string: "Never set disableAllHooks.",
      },
      at(MAIN)
    ),
    null
  );
});

test("the one hook routes Bash and file tools", () => {
  // The hooks a session loads are live for it: with the project folder as cwd,
  // a write to its own .claude/hooks is refused.
  const repo = path.resolve(import.meta.dirname, "..", "..", "..");
  const write = (file_path) =>
    decideEvent({ tool_name: "Write", cwd: repo, tool_input: { file_path } });
  const saved = process.env.CLAUDE_PROJECT_DIR;
  process.env.CLAUDE_PROJECT_DIR = repo;
  try {
    assert.equal(
      write(path.join(repo, ".claude/hooks/guard.mjs")).allow,
      false
    );
    assert.equal(write(path.join(repo, "apps/web/x.ts")).allow, true);
    assert.equal(
      decideEvent({
        tool_name: "Bash",
        cwd: repo,
        tool_input: { command: "echo x > .claude/settings.json" },
      }).allow,
      false
    );
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = saved;
  }
  assert.equal(
    decideEvent({ tool_name: "Read", cwd: repo, tool_input: {} }).allow,
    true
  );
  assert.equal(decideEvent(null).allow, false);
});
