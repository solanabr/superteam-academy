"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { transform as sucraseTransform } from "sucrase";
import { useTranslations } from "next-intl";
import { Play, CircleNotch } from "@phosphor-icons/react";
import { CONSOLE_FORMAT_SOURCE, type TestCase } from "@superteam-lms/types";
import { Keypair } from "@solana/web3.js";
import { setCachedBinary } from "@superteam-lms/deploy";
import { executeRustCode } from "@/lib/rust/execute";
import { buildProgram } from "@/lib/build-server/client";
import type { BuildServiceFailure } from "@/lib/build-server/failure";
import { analyzeCompilerError } from "@/lib/challenge/compiler-error";
import { toEditorMarkers } from "@/lib/challenge/diagnostic-position";
import { buildGradeFiles, LIB_PATH } from "@/lib/challenge/harness";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import type {
  ChallengeRunnerProps,
  ExecutionResult,
  TestResult,
} from "./types";

/** The `lesson`-namespace translator, threaded into module-level orchestrators
 * that run outside the component (so they can't call `useTranslations` themselves). */
type Translator = ReturnType<typeof useTranslations>;

// ---------------------------------------------------------------------------
// Web Worker sandbox — all user code executes in a separate thread with no
// DOM access.  The worker can be terminated to kill infinite loops.
// ---------------------------------------------------------------------------

/** Plain-JS source that runs inside the Worker.  No TypeScript, no imports. */
export const WORKER_SOURCE = `
"use strict";

/* ── Mock Solana SDK ─────────────────────────────────────────────────── */

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function toBase58(bytes) {
  let result = "";
  for (const byte of bytes) result += BASE58_ALPHABET[byte % 58];
  return result;
}

let seededByte = null;

function randomBytes(n) {
  const buf = new Uint8Array(n);
  if (seededByte) {
    for (let i = 0; i < n; i++) buf[i] = seededByte();
  } else {
    crypto.getRandomValues(buf);
  }
  return buf;
}

/* The same seed gives the same fixtures, so a test can build a second copy for
   its assertion. Mirrors buildFixtures in the server executor. */
function withSeed(seed, build) {
  let state = seed | 0;
  seededByte = function() {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) & 255;
  };
  try {
    return build();
  } finally {
    seededByte = null;
  }
}

class MockPublicKey {
  constructor(value) {
    if (typeof value === "string") {
      // Validate base58: 32-44 chars, only base58 alphabet
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) {
        throw new Error("Invalid public key input");
      }
      this._bytes = new Uint8Array(32);
    } else {
      this._bytes = value ?? randomBytes(32);
    }
  }
  toBase58() { return toBase58(this._bytes); }
  toString() { return this.toBase58(); }
  toJSON()   { return this.toBase58(); }
  toBytes()  { return this._bytes; }
  equals(other) {
    if (!other || !other._bytes) return false;
    return this.toBase58() === other.toBase58();
  }
  // CAT-21: the fabricated findProgramAddressSync / isOnCurve mock retired with
  // the legacy web3.js-v1 exercises. Kept as loud stubs so browser grading stays
  // identical to the server executor — a block reaching for them fails with an
  // explicit message, never a silent fabricated "pass". See executor.ts.
  static isOnCurve() {
    throw new Error(
      "PublicKey.isOnCurve is not available in the grading sandbox (CAT-21: the " +
      "web3.js-v1 PDA mock was retired; PB-1 grades challenges as pure functions " +
      "over injected fixtures).",
    );
  }
  static findProgramAddressSync() {
    throw new Error(
      "PublicKey.findProgramAddressSync is not available in the grading sandbox " +
      "(CAT-21: the web3.js-v1 PDA mock was retired; PB-1 grades challenges as " +
      "pure functions over injected fixtures).",
    );
  }
}

class MockKeypair {
  constructor() {
    this.secretKey = randomBytes(64);
    this.publicKey = new MockPublicKey(this.secretKey.slice(32));
  }
  static generate() { return new MockKeypair(); }
  static fromSecretKey(sk) {
    const kp = new MockKeypair();
    kp.secretKey = sk;
    kp.publicKey = new MockPublicKey(sk.slice(32));
    return kp;
  }
}

class MockTransaction {
  constructor() { this.instructions = []; }
  add() {
    for (let i = 0; i < arguments.length; i++) this.instructions.push(arguments[i]);
    return this;
  }
}

class MockConnection {
  constructor() {}
  async requestAirdrop()      { return "mock-airdrop-sig"; }
  async confirmTransaction()  {}
  async getBalance()          { return 2000000000; }
}

const MockSystemProgram = {
  transfer: function(params) {
    return Object.assign({ programId: "11111111111111111111111111111111" }, params);
  },
};

const LAMPORTS_PER_SOL = 1000000000;
async function mockCreateMint() { return new MockPublicKey(); }

Object.freeze(MockPublicKey.prototype);
Object.freeze(MockKeypair.prototype);
Object.freeze(MockTransaction.prototype);
Object.freeze(MockConnection.prototype);

const __modules__ = {
  "@solana/web3.js": {
    Keypair: MockKeypair,
    PublicKey: MockPublicKey,
    Connection: MockConnection,
    Transaction: MockTransaction,
    SystemProgram: MockSystemProgram,
    LAMPORTS_PER_SOL: LAMPORTS_PER_SOL,
    sendAndConfirmTransaction: async function() { return "mock-tx-signature"; },
  },
  "@solana/spl-token": {
    createMint: mockCreateMint,
    getOrCreateAssociatedTokenAccount: async function() {
      return { address: new MockPublicKey() };
    },
  },
};

/* ── Console mock ────────────────────────────────────────────────────── */

${CONSOLE_FORMAT_SOURCE}

function makeMockConsole() {
  var logs = [];
  var fmt = __formatLogArg__;
  return {
    logs: logs,
    mock: {
      log:   function() { var a=[]; for(var i=0;i<arguments.length;i++) a.push(fmt(arguments[i])); logs.push(a.join(" ")); },
      error: function() { var a=[]; for(var i=0;i<arguments.length;i++) a.push(fmt(arguments[i])); logs.push("[error] "+a.join(" ")); },
      warn:  function() { var a=[]; for(var i=0;i<arguments.length;i++) a.push(fmt(arguments[i])); logs.push("[warn] "+a.join(" ")); },
      info:  function() { var a=[]; for(var i=0;i<arguments.length;i++) a.push(fmt(arguments[i])); logs.push(a.join(" ")); },
    },
  };
}

/* ── Message handler ─────────────────────────────────────────────────── */

self.onmessage = async function(e) {
  var code = e.data.code;
  var mc = makeMockConsole();
  try {
    var fn = new Function("__mockConsole__", "__modules__", "__stringify__", "__withSeed__", code);
    var result = await fn(mc.mock, __modules__, __stringify__, withSeed);
    self.postMessage({ result: result, output: mc.logs.join("\\n") });
  } catch (err) {
    self.postMessage({ error: (err && err.message) || String(err), output: mc.logs.join("\\n") });
  }
};
`;

/** Lazily-created Blob URL for the sandbox worker. */
let workerBlobUrl: string | null = null;

function getWorkerBlobUrl(): string {
  if (!workerBlobUrl) {
    const blob = new Blob([WORKER_SOURCE], { type: "application/javascript" });
    workerBlobUrl = URL.createObjectURL(blob);
  }
  return workerBlobUrl;
}

/** Max execution time (ms) before we terminate the worker. */
const EXEC_TIMEOUT_MS = 5_000;

/**
 * Run a wrapped code string inside a disposable Web Worker.
 * The worker is terminated on timeout OR after the result arrives.
 */
function runInWorker(
  t: Translator,
  wrappedCode: string,
  timeoutMs: number = EXEC_TIMEOUT_MS
): Promise<{ result?: unknown; output: string; error?: string }> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(getWorkerBlobUrl());

    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error(t("executionTimeout", { seconds: timeoutMs / 1000 })));
    }, timeoutMs);

    worker.onmessage = (e: MessageEvent) => {
      clearTimeout(timer);
      worker.terminate();
      resolve(e.data);
    };

    worker.onerror = (e: ErrorEvent) => {
      clearTimeout(timer);
      worker.terminate();
      reject(new Error(e.message));
    };

    worker.postMessage({ code: wrappedCode });
  });
}

// ---------------------------------------------------------------------------
// Import transformation — runs on the MAIN thread (needs sucrase).
// The result is plain JS that gets sent to the worker.
// ---------------------------------------------------------------------------

// `export` has no meaning inside the worker's wrapper function, so sucrase
// rewrites it onto a local `exports`. Mirrors the server executor.
function transformImports(t: Translator, code: string): string {
  // F-46: Block dynamic import() syntax to prevent module loading bypass
  if (/import\s*\(/.test(code)) {
    throw new Error(t("dynamicImportBlocked"));
  }

  let transformed = code;

  // import { X, Y } from 'module';
  transformed = transformed.replace(
    /import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]\s*;?/g,
    (_match, imports: string, mod: string) => {
      const names = imports
        .split(",")
        .map((s: string) => s.trim())
        .filter(Boolean);
      return `const { ${names.join(", ")} } = __modules__[${JSON.stringify(mod)}] || {};`;
    }
  );

  // import X from 'module';
  transformed = transformed.replace(
    /import\s+(\w+)\s+from\s*['"]([^'"]+)['"]\s*;?/g,
    (_match, name: string, mod: string) => {
      return `const ${name} = (__modules__[${JSON.stringify(mod)}] || {}).default || __modules__[${JSON.stringify(mod)}] || {};`;
    }
  );

  // const { X } = require('module');
  transformed = transformed.replace(
    /(?:const|let|var)\s*\{([^}]+)\}\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)\s*;?/g,
    (_match, imports: string, mod: string) => {
      const names = imports
        .split(",")
        .map((s: string) => s.trim())
        .filter(Boolean);
      return `const { ${names.join(", ")} } = __modules__[${JSON.stringify(mod)}] || {};`;
    }
  );

  // Strip all TypeScript syntax via sucrase
  const hasExport = /\bexport\b/.test(transformed);
  try {
    const result = sucraseTransform(transformed, {
      transforms: hasExport ? ["typescript", "imports"] : ["typescript"],
      disableESTransforms: true,
    });
    transformed = result.code;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(t("syntaxError", { message }));
  }

  return hasExport ? `var exports = {};\n${transformed}` : transformed;
}

// ---------------------------------------------------------------------------
// Code analysis helpers — run on the main thread
// ---------------------------------------------------------------------------

/**
 * Blank out comment TEXT before any code analysis. detectFunctionName takes the
 * first declaration-shaped match, so prose could name the entry point: a
 * starter whose docblock read "keep it a plain top-level function declaration
 * (no export, no imports)" made the runner call declaration(...) and failed a
 * correct submission on every case. String and template literals are copied
 * through untouched — a // inside a URL is not a comment. Each comment leaves a
 * space behind so it cannot glue two tokens together. The result is used ONLY
 * to read identifiers; the code that RUNS is always the original source.
 * Mirrors stripComments in @superteam-lms/challenge-executor.
 */
function stripComments(code: string): string {
  let out = "";
  let i = 0;
  const n = code.length;
  while (i < n) {
    const c = code.charAt(i);
    if (c === "/" && code.charAt(i + 1) === "/") {
      while (i < n && code.charAt(i) !== "\n") i++;
      out += " ";
      continue;
    }
    if (c === "/" && code.charAt(i + 1) === "*") {
      i += 2;
      while (i < n && !(code.charAt(i) === "*" && code.charAt(i + 1) === "/"))
        i++;
      i += 2;
      out += " ";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      out += c;
      i++;
      while (i < n) {
        const d = code.charAt(i);
        out += d;
        i++;
        if (d === "\\") {
          out += code.charAt(i);
          i++;
          continue;
        }
        if (d === c) break;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function detectFunctionName(code: string): string | null {
  const fnMatch = stripComments(code).match(
    /(?:function\s+(\w+)\s*\(|(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?\()/
  );
  return fnMatch ? (fnMatch[1] ?? fnMatch[2] ?? null) : null;
}

function functionHasParams(code: string, fnName: string): boolean {
  const re = new RegExp(
    `(?:function\\s+${fnName}\\s*\\(([^)]*?)\\)|(?:const|let|var)\\s+${fnName}\\s*=\\s*(?:async\\s*)?\\(([^)]*?)\\))`
  );
  const m = stripComments(code).match(re);
  if (!m) return false;
  const params = (m[1] ?? m[2] ?? "").trim();
  return params.length > 0;
}

// Names that map to Keypair.generate() in buildArgSetup
const KEYPAIR_NAMES = new Set([
  "payer",
  "sender",
  "recipient",
  "owner",
  "authority",
  "mint",
  "senderKeypair",
  "recipientKeypair",
  "userKeypair",
]);
// Names that map to Keypair.generate().publicKey in buildArgSetup
const PUBKEY_NAMES = new Set([
  "programId",
  "userPubkey",
  "recipientPubkey",
  "senderPublicKey",
  "expectedOwner",
  "tokenProgramId",
  "systemProgramId",
  "dataAccount",
]);

function buildArgSetup(input: string): string {
  if (!input.trim()) return "";
  const args = input.split(",").map((a) => a.trim());
  const lines: string[] = [];
  for (const arg of args) {
    if (/^\d/.test(arg) || /^-?\d*\.?\d+$/.test(arg)) continue;
    if (/^['"]/.test(arg) || /^true$|^false$|^null$/.test(arg)) continue;
    if (arg === "connection")
      lines.push(
        `const ${arg} = new (__modules__["@solana/web3.js"].Connection)("https://api.devnet.solana.com");`
      );
    else if (KEYPAIR_NAMES.has(arg))
      lines.push(
        `const ${arg} = __modules__["@solana/web3.js"].Keypair.generate();`
      );
    else if (PUBKEY_NAMES.has(arg))
      lines.push(
        `const ${arg} = __modules__["@solana/web3.js"].Keypair.generate().publicKey;`
      );
    else if (arg === "wallets")
      lines.push(
        `const wallets = [__modules__["@solana/web3.js"].Keypair.generate().publicKey, __modules__["@solana/web3.js"].Keypair.generate().publicKey, __modules__["@solana/web3.js"].Keypair.generate().publicKey];`
      );
    else if (arg === "data" || arg === "buffer")
      lines.push(
        `const ${arg} = new Uint8Array([1, 5, 0, 0, 0, 6, 0, 0, 0, 83, 111, 108, 68, 101, 118]);`
      );
    else if (arg === "expectedSeeds")
      lines.push(`const expectedSeeds = [new TextEncoder().encode("user")];`);
    else if (arg === "account")
      lines.push(
        `const account = { owner: __modules__["@solana/web3.js"].Keypair.generate().publicKey, publicKey: __modules__["@solana/web3.js"].Keypair.generate().publicKey, lamports: 1000000, data: new Uint8Array([1,2,3]), executable: false };`
      );
    else if (arg === "position")
      lines.push(
        `const position = { collateral: 100, debt: 50, threshold: 1.5 };`
      );
    else lines.push(`const ${arg} = {};`);
  }
  return lines.join("\n");
}

/** The names buildArgSetup binds, in order. */
function fixtureNames(input: string): string[] {
  if (!input.trim()) return [];
  return input
    .split(",")
    .map((a) => a.trim())
    .filter(
      (arg) =>
        !/^\d/.test(arg) &&
        !/^-?\d*\.?\d+$/.test(arg) &&
        !/^['"]/.test(arg) &&
        !/^true$|^false$|^null$/.test(arg)
    );
}

function buildCallArgs(input: string): string {
  if (!input.trim()) return "";
  return input
    .split(",")
    .map((a) => {
      const t = a.trim();
      if (KEYPAIR_NAMES.has(t)) return `${t}.publicKey ?? ${t}`;
      return t;
    })
    .join(", ");
}

function isTypeShape(expected: string): Record<string, string> | null {
  const match = expected.match(/^\{\s*(.+)\s*\}$/);
  if (!match?.[1]) return null;
  const pairs: Record<string, string> = {};
  for (const part of match[1].split(",")) {
    const kv = part.split(":").map((s) => s.trim());
    const key = kv[0];
    const type = kv[1];
    if (
      kv.length === 2 &&
      key &&
      type &&
      /^(string|number|boolean|object)$/.test(type)
    ) {
      pairs[key] = type;
    } else {
      return null;
    }
  }
  return Object.keys(pairs).length > 0 ? pairs : null;
}

// ---------------------------------------------------------------------------
// Execution orchestrators — build code strings, send to Worker
// ---------------------------------------------------------------------------

async function captureConsoleOutput(
  t: Translator,
  code: string,
  firstTest?: TestCase
): Promise<{
  output: string;
  error?: string;
}> {
  const transformed = transformImports(t, code);
  const fnName = detectFunctionName(transformed);

  try {
    const hasParams = fnName && functionHasParams(transformed, fnName);

    let argSetup = "";
    let callArgs = "";
    let autoCall = "";
    if (fnName && !hasParams) {
      autoCall = `
const __res__ = await ${fnName}();
if (__res__ !== undefined) console.log(typeof __res__ === "object" ? __stringify__(__res__, 2) : __res__);`;
    } else if (fnName && hasParams && firstTest) {
      argSetup = buildArgSetup(firstTest.input);
      callArgs = firstTest.input.trim() ? buildCallArgs(firstTest.input) : "";
      autoCall = `
const __res__ = await ${fnName}(...__args__);
if (__res__ !== undefined) {
  console.log(${JSON.stringify(t("returnValueLabel"))});
  console.log(typeof __res__ === "object" ? __stringify__(__res__, 2) : __res__);
}`;
    }

    const wrappedCode = `
      return (async () => {
        "use strict";
        const console = __mockConsole__;
        ${argSetup}
        const __args__ = [${callArgs}];
        return await (async () => {
          ${transformed}
          ;
          ${autoCall}
        })();
      })();
    `;

    const { output, error } = await runInWorker(t, wrappedCode);
    return { output, error };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { output: "", error: message };
  }
}

export async function runTestCase(
  t: Translator,
  code: string,
  testCase: TestCase
): Promise<TestResult> {
  const transformed = transformImports(t, code);
  const fnName = detectFunctionName(transformed);

  if (!fnName) {
    return {
      testCase,
      passed: false,
      actualOutput: "",
      error: t("noFunctionFound"),
    };
  }

  try {
    const argSetup = buildArgSetup(testCase.input);
    const callArgs = testCase.input.trim() ? buildCallArgs(testCase.input) : "";

    const typeShape = isTypeShape(testCase.expectedOutput);

    let assertionCode: string;
    if (typeShape) {
      const checks = Object.entries(typeShape)
        .map(([key, type]) => `typeof __result__["${key}"] === "${type}"`)
        .join(" && ");
      assertionCode = `return (${checks}) ? "pass" : "fail: got " + __stringify__(__result__);`;
    } else {
      assertionCode = `
        const result = __result__;
        const transaction = __result__;
        if (typeof __result__ === "object" && __result__ !== null) {
          var publicKey = __result__.publicKey;
          var isValid = __result__.isValid;
          var lamports = __result__.instructions?.[0]?.lamports;
          var mintInfo = { decimals: 9 };
        }
        try {
          const __assertion__ = ${testCase.expectedOutput};
          if (typeof __assertion__ === "boolean") {
            return __assertion__ ? "pass" : "fail: assertion false";
          }
          return "fail: expected a boolean, got " + String(__assertion__);
        } catch(e) {
          const msg = e instanceof Error ? e.message : String(e);
          return "fail: " + msg;
        }
      `;
    }

    // Same shape as the server. Fixtures sit outside the learner's scope, so a
    // learner's own `data` shadows the fixture rather than clashing with it. The
    // assertion runs after that scope has ended, over a second copy of the
    // fixtures from the same seed and a copy of the mock SDK's exports, both
    // taken before any learner code. Fixtures shadow SDK names and the
    // assertion's own locals shadow fixtures, in that order, as on the server.
    // Learner code can still reach this outer scope, so the browser verdict
    // is a preview; the server's is the one that counts.
    //
    // Anything other than the wrapped result means the learner's code returned
    // from the top level, reported below as a syntax error. A top-level return
    // of an object shaped like either wrapper still counts as a result here; the
    // server rejects it as a syntax error, and the server's verdict is the one
    // that completes a lesson.
    const fixtures = fixtureNames(testCase.input);
    const names = fixtures.join(", ");
    const seed = Math.floor(Math.random() * 2 ** 32);
    const expectedList = fixtures
      .map((_, i) => `__expected__[${i}]`)
      .join(", ");
    const argList = testCase.input.trim()
      ? testCase.input
          .split(",")
          .map((_, i) => `__args__[${i}]`)
          .join(", ")
      : "";
    const wrappedCode = `
      return (async () => {
        "use strict";
        const console = __mockConsole__;
        const __build__ = () => __withSeed__(${seed}, () => {
          ${argSetup}
          return [[${callArgs}], [${names}]];
        });
        const __expected__ = __build__()[1];
        const __sdk__ = { ...__modules__["@solana/web3.js"] };
        const [__args__, [${names}]] = __build__();
        const __run__ = await (async () => {
          ${transformed}
          ;
          return { __value__: await ${fnName}(${argList}) };
        })();
        if (
          __run__ === null ||
          typeof __run__ !== "object" ||
          !("__value__" in __run__)
        ) {
          return __run__;
        }
        const __result__ = __run__.__value__;
        return {
          __verdict__: (({ Keypair, PublicKey, Connection, Transaction, SystemProgram, LAMPORTS_PER_SOL }) =>
            ((${names}) => (() => {
              ${assertionCode}
            })())(${expectedList}))(__sdk__),
        };
      })();
    `;

    const { result, error } = await runInWorker(t, wrappedCode);

    if (error) {
      return { testCase, passed: false, actualOutput: "", error };
    }

    const verdict = (result as { __verdict__?: unknown } | null | undefined)
      ?.__verdict__;
    if (verdict === undefined) {
      return {
        testCase,
        passed: false,
        actualOutput: "",
        error: t("syntaxError", { message: "return outside a function" }),
      };
    }

    const passed = verdict === "pass";
    const actualOutput = passed ? "pass" : String(verdict);

    return { testCase, passed, actualOutput };
  } catch (err) {
    return {
      testCase,
      passed: false,
      actualOutput: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// Rust execution — routes code through the /api/rust/execute proxy
// ---------------------------------------------------------------------------

const ANSI_REGEX = /\x1b\[[0-9;]*m/g;

function stripAnsi(str: string): string {
  return str.replace(ANSI_REGEX, "");
}

function buildRustTestHarness(userCode: string, tests: TestCase[]): string {
  // Match top-level fn declarations (start of line, no indentation), with an
  // optional visibility modifier — `pub fn` is the natural Rust spelling and
  // must grade. This skips methods inside impl blocks which are always
  // indented. Mirrors detectFunctionName in lib/challenge/rust-executor.ts.
  const topLevelFns = [
    ...userCode.matchAll(/^(?:pub(?:\s*\([^)]*\))?\s+)?fn\s+(\w+)\s*\(/gm),
  ];
  const lastMatch = topLevelFns[topLevelFns.length - 1];
  const fnName = lastMatch?.[1] ?? null;

  if (!fnName || fnName === "main") {
    return userCode;
  }

  const testCalls = tests.map((tc, index) => {
    const args = tc.input.trim();
    const expected = tc.expectedOutput.trim();

    if (expected.includes("__result__")) {
      // Capture debug repr before the test expression, which may move __result__
      return `
    let __result__ = ${fnName}(${args});
    let __dbg__ = format!("{:?}", &__result__);
    if ${expected} {
        println!("TEST_${index}_PASS");
    } else {
        println!("TEST_${index}_FAIL: got {}", __dbg__);
    }`;
    }

    return `
    let __result__ = ${fnName}(${args});
    let __expected__ = ${expected};
    if __result__ == __expected__ {
        println!("TEST_${index}_PASS");
    } else {
        println!("TEST_${index}_FAIL: expected {:?}, got {:?}", __expected__, __result__);
    }`;
  });

  const codeWithoutMain = userCode.replace(
    /fn\s+main\s*\(\s*\)\s*\{[\s\S]*?\n\}/,
    ""
  );

  return `${codeWithoutMain}

fn main() {
${testCalls.join("\n")}
}`;
}

function parseRustTestResults(
  t: Translator,
  stdout: string,
  stderr: string,
  tests: TestCase[],
  success: boolean
): { testResults: TestResult[]; output: string; error?: string } {
  const cleanStdout = stripAnsi(stdout);
  const cleanStderr = stripAnsi(stderr);

  const testResults: TestResult[] = tests.map((tc, index) => {
    const passPattern = `TEST_${index}_PASS`;
    const failPattern = new RegExp(`TEST_${index}_FAIL:?\\s*(.*)`);

    if (cleanStdout.includes(passPattern)) {
      return { testCase: tc, passed: true, actualOutput: "pass" };
    }

    const failMatch = cleanStdout.match(failPattern);
    if (failMatch) {
      return {
        testCase: tc,
        passed: false,
        actualOutput: failMatch[1]?.trim() ?? t("rustAssertionFailed"),
      };
    }

    return {
      testCase: tc,
      passed: false,
      actualOutput: "",
      error: success ? t("rustNoOutput") : t("rustCompilationFailed"),
    };
  });

  const cleanOutput = cleanStdout
    .split("\n")
    .filter((line) => !line.match(/^TEST_\d+_(PASS|FAIL)/))
    .join("\n")
    .trim();

  return {
    testResults,
    output: cleanOutput,
    error: !success ? cleanStderr || t("rustCompilationFailed") : undefined,
  };
}

async function runRustChallenge(
  t: Translator,
  code: string,
  tests: TestCase[]
): Promise<ExecutionResult> {
  const harnessCode = buildRustTestHarness(code, tests);
  const result = await executeRustCode(harnessCode);

  const { testResults, output, error } = parseRustTestResults(
    t,
    result.stdout,
    result.stderr,
    tests,
    result.success
  );

  const displayError = result.error ?? error;

  return {
    success: testResults.every((r) => r.passed) && result.success,
    output,
    error: displayError,
    testResults,
  };
}

// ---------------------------------------------------------------------------
// Build Server execution — compiles Anchor/Solana programs via Cloud Run
// ---------------------------------------------------------------------------

/** A build that ended without a verdict, for a reason that isn't the code. */
interface BuildServiceOutcome {
  serviceFailure: BuildServiceFailure;
}

async function runBuildChallenge(
  t: Translator,
  code: string,
  tests: TestCase[],
  starter: string
): Promise<ExecutionResult | BuildServiceOutcome> {
  // Compile exactly what the server grader will compile: the learner's work with
  // the lesson's canonical verification harness as its own module. Without this
  // an in-editor "Compilar" would go green on a submission the server then fails.
  const graded = buildGradeFiles(code, starter);

  // Generate a program keypair BEFORE building so we can inject the correct
  // declare_id!() into the source. Anchor validates that the invoked program
  // address matches declare_id at runtime — without this, every deployment
  // fails with DeclaredProgramIdMismatch (error 4100).
  const programKeypair = Keypair.generate();
  const programId = programKeypair.publicKey.toBase58();

  // Replace any existing declare_id!("...") with the actual program pubkey.
  // The student's placeholder value doesn't matter — we always override it. Only
  // the crate root can carry it; the harness module is sent verbatim.
  const files = graded.map(([path, content]) => ({
    path,
    content:
      path === LIB_PATH
        ? content.replace(
            /declare_id!\s*\(\s*"[^"]*"\s*\)/,
            // A call written over several lines keeps its line breaks, so the
            // lines below it keep their numbers for the compiler's positions.
            (found) =>
              `declare_id!("${programId}")${"\n".repeat(found.split("\n").length - 1)}`
          )
        : content,
  }));

  // The build server uses content-addressable caching (SHA256 of all files).
  // A nonce file busts the cache so we always get a fresh binary for deployment.
  // Without this, the cached UUID may point to a binary that was cleaned up by TTL.
  // The build server only accepts paths matching /src/<name>.rs
  const result = await buildProgram({
    files: [
      ...files,
      { path: "/src/_nonce.rs", content: `// ${crypto.randomUUID()}` },
    ],
  });

  // Cache the binary on the client side so deployProgram() can skip the
  // separate /api/deploy/:uuid HTTP fetch (which fails on Cloud Run routing misses).
  if (result.success && result.uuid && result.binaryB64) {
    try {
      const raw = atob(result.binaryB64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      setCachedBinary(result.uuid, bytes);
    } catch {
      // Non-critical — fetchBinary falls back to HTTP
    }
  }

  // The service gave no verdict: nothing was compiled, so no test is failed.
  if (result.kind && result.kind !== "rejected") {
    return { serviceFailure: result.kind };
  }

  // A refused request (a blocked name, say) carries a message the learner can
  // act on, so it reads like a build error.
  if (result.error) {
    return {
      success: false,
      output: "",
      error: result.error,
      testResults: tests.map((tc) => ({
        testCase: tc,
        passed: false,
        actualOutput: "",
        error: result.error,
      })),
    };
  }

  // Parse compiler stderr for warnings/errors
  const stderr = result.stderr ?? "";
  const hasErrors = !result.success;
  // Stripped once here for the Output tab; firstCompilerErrorLine strips
  // internally, so it takes the raw stderr directly below.
  const cleanStderr = stripAnsi(stderr);

  // The compiler's errors and warnings that sit in the learner's own lines, as
  // editor positions. One in the hidden harness module has no place there and
  // its message is not shown: test 0 below says what it means.
  const markers = toEditorMarkers(result.diagnostics ?? [], { code, starter });

  // An error inside the hidden harness module is rewritten into what it means
  // for the learner. The sentence is kept on the result too: it is the only
  // text about that module that may leave the Output tab.
  const firstError = hasErrors ? analyzeCompilerError(stderr, 300) : null;
  const harnessNotice = firstError?.fromHarness
    ? firstError.symbol
      ? t("harnessMissingSymbol", { symbol: firstError.symbol })
      : t("harnessMismatch")
    : undefined;

  // For build challenges, "tests" are compilation checks:
  // - Test 0 always checks: "Program compiles successfully"
  // - Additional tests check for absence of warnings, etc.
  const testResults: TestResult[] = tests.map((tc, index) => {
    if (index === 0) {
      // First test: compilation success
      return {
        testCase: tc,
        passed: result.success,
        // On failure show the compiler diagnostic, not the head of stderr —
        // that is always cargo-build-sbf's INFO/WARN preamble. A harness error
        // reads as its sentence; the raw diagnostic stays in `error` for the
        // Output tab.
        actualOutput: firstError
          ? (harnessNotice ?? firstError.raw)
          : "Compilation successful",
      };
    }
    // Additional tests: pass if build succeeded (future: check for specific patterns)
    return {
      testCase: tc,
      passed: result.success,
      actualOutput: result.success ? "pass" : "Compilation failed",
    };
  });

  return {
    success: result.success && testResults.every((r) => r.passed),
    output: result.success
      ? `Program compiled successfully!\nBuild UUID: ${result.uuid}`
      : "",
    error: hasErrors ? cleanStderr : undefined,
    testResults,
    ...(markers.length > 0 ? { markers } : {}),
    ...(harnessNotice ? { harnessNotice } : {}),
    buildUuid: result.uuid,
    programKeypairSecret: Array.from(programKeypair.secretKey),
    programIdl: result.idl,
  };
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function ChallengeRunner({
  getCode,
  tests,
  language,
  buildType,
  isDeployable,
  starter,
  onResult,
  onRunStart,
  onRunEnd,
  onServiceFailure,
  resetCount = 0,
  onSubmit,
  isComplete,
  isJudging,
  readOnly = false,
  xpReward,
  runButtonRef,
  className,
}: ChallengeRunnerProps) {
  const t = useTranslations("lesson");
  const [isRunning, setIsRunning] = useState(false);
  const [allPassed, setAllPassed] = useState(false);
  const [deployComplete, setDeployComplete] = useState(false);

  // Read when a run ends. A Reset click renders before any later network
  // answer lands, so a run can tell that a Reset overtook it.
  const resetCountRef = useRef(resetCount);
  resetCountRef.current = resetCount;
  // A Reset puts the starter code back: no pass on record, so no Submit.
  const [resetSeen, setResetSeen] = useState(resetCount);
  if (resetSeen !== resetCount) {
    setResetSeen(resetCount);
    setAllPassed(false);
  }

  // Listen for deploy-complete events (deployable challenges only)
  useEffect(() => {
    if (!isDeployable) return;
    const handler = () => setDeployComplete(true);
    window.addEventListener("superteam:deploy-complete", handler);
    return () =>
      window.removeEventListener("superteam:deploy-complete", handler);
  }, [isDeployable]);

  const handleRun = useCallback(() => {
    // A completed challenge is read-only (owner, 18-09): re-running it after
    // the accepted verdict is pointless and invites a second submit attempt.
    // Guarded here as well as on the button, so a programmatic click (the
    // attempt-gate nudge focuses this ref) can't re-enter either.
    if (isComplete) return;
    // A course preview is read-only: nothing in it runs, builds or submits.
    if (readOnly) return;
    const code = getCode();
    const startedAtReset = resetCountRef.current;
    // A Reset during the run: its result is about code that is gone, so the
    // run ends without one (no verdict, no Submit, no build for the deploy).
    const overtaken = () => resetCountRef.current !== startedAtReset;
    setIsRunning(true);
    onRunStart?.();

    // Use setTimeout to allow UI to update before executing
    setTimeout(async () => {
      try {
        if (language === "rust" && buildType === "buildable") {
          // Build path: compile Anchor/Solana program via build server
          const result = await runBuildChallenge(t, code, tests, starter ?? "");
          if (overtaken()) return;
          if ("serviceFailure" in result) {
            // No verdict on what is in the editor now, so an earlier pass no
            // longer offers Submit. Still not a failed run. An expired session
            // leaves the last verdict standing: Submit sends the code on
            // screen, which the server grades again once the learner is back.
            if (result.serviceFailure !== "session") setAllPassed(false);
            onServiceFailure?.(result.serviceFailure);
            return;
          }
          setAllPassed(result.success);
          onResult(result);

          // Notify deploy panel that a build completed successfully
          if (result.buildUuid) {
            window.dispatchEvent(
              new CustomEvent("superteam:build-complete", {
                detail: {
                  buildUuid: result.buildUuid,
                  programKeypairSecret: result.programKeypairSecret,
                  programIdl: result.programIdl,
                },
              })
            );
          }
        } else if (language === "rust") {
          // Rust path: remote execution via proxy API
          const result = await runRustChallenge(t, code, tests);
          if (overtaken()) return;
          setAllPassed(result.success);
          onResult(result);
        } else {
          // JS/TS path: Web Worker sandbox (unchanged)
          const { output, error } = await captureConsoleOutput(
            t,
            code,
            tests[0]
          );
          const testResults: TestResult[] = await Promise.all(
            tests.map((tc) => runTestCase(t, code, tc))
          );
          const success = testResults.every((r) => r.passed);
          if (overtaken()) return;

          setAllPassed(success);

          onResult({
            success,
            output,
            error,
            testResults,
          });
        }
      } catch (err) {
        if (overtaken()) return;
        // A run that threw is no pass on the code now in the editor.
        setAllPassed(false);
        onResult({
          success: false,
          output: "",
          error: err instanceof Error ? err.message : String(err),
          testResults: [],
        });
      } finally {
        setIsRunning(false);
        onRunEnd?.();
      }
    }, 50);
  }, [
    getCode,
    tests,
    language,
    buildType,
    starter,
    onResult,
    onRunStart,
    onRunEnd,
    onServiceFailure,
    isComplete,
    readOnly,
    t,
  ]);

  const showSubmit =
    allPassed &&
    !isComplete &&
    !isJudging &&
    !readOnly &&
    (!isDeployable || deployComplete);
  const locked = isComplete || readOnly;

  return (
    <div className={cn("flex items-center gap-2", className)}>
      <Button
        ref={runButtonRef}
        onClick={handleRun}
        disabled={isRunning}
        // Soft-disabled once complete rather than `disabled`: the button keeps
        // its focus-visible ring and stays reachable, and the reason is
        // announced instead of the control silently vanishing from the tab
        // order (WCAG 4.1.2).
        aria-disabled={isRunning || locked || undefined}
        title={
          readOnly
            ? t("previewReadOnly")
            : isComplete
              ? t("challengeLocked")
              : undefined
        }
        size="sm"
        variant={showSubmit ? "pushOutline" : "push"}
        className={cn("gap-1.5", locked && "cursor-not-allowed opacity-50")}
      >
        {isRunning ? (
          <CircleNotch
            size={14}
            weight="bold"
            className="animate-spin"
            aria-hidden="true"
          />
        ) : (
          <Play size={14} weight="duotone" aria-hidden="true" />
        )}
        {buildType === "buildable" ? t("buildProgram") : t("runCode")}
      </Button>

      {showSubmit && (
        // Disabled, not hidden, while a run is in flight: the toolbar keeps its
        // shape, and a Submit can't race the run it would grade.
        <Button
          onClick={onSubmit}
          disabled={isRunning}
          size="sm"
          variant="push"
          className="gap-1.5"
        >
          {t("submitSolution")}
          <span className="ml-1 rounded-full px-1.5 py-0.5 text-[10px] font-bold [background:rgba(255,255,255,0.20)]">
            +{xpReward} XP
          </span>
        </Button>
      )}

      {isComplete && (
        <span className="whitespace-nowrap text-sm font-medium text-success">
          {t("lessonComplete")}
        </span>
      )}

      {readOnly && (
        <span className="text-sm text-muted-foreground">
          {t("previewReadOnly")}
        </span>
      )}
    </div>
  );
}
