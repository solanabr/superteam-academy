/* eslint-disable import/order -- vi.mock('server-only') must be hoisted above
   the route import so the `server-only` graph loads under vitest. */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { Keypair, PublicKey, type AccountInfo } from "@solana/web3.js";
import bs58 from "bs58";
import nacl from "tweetnacl";

vi.mock("server-only", () => ({}));

const {
  getUser,
  isRateLimited,
  getAccountInfo,
  getGenesisHash,
  rpc,
  academy,
  profilesRead,
  recordDeploy,
  adminFrom,
  userClientFrom,
  logEvent,
} = vi.hoisted(() => ({
  logEvent:
    vi.fn<
      (params: {
        event: string;
        level?: string;
        context?: Record<string, unknown>;
      }) => void
    >(),
  getUser: vi.fn<() => Promise<unknown>>(),
  getGenesisHash: vi.fn<() => Promise<string>>(),
  rpc: { endpoint: "https://api.devnet.solana.com" },
  // The Academy server connection. The route must leave it alone: a deploy is
  // verified on the lab RPC, whatever chain the Academy program runs on.
  academy: {
    getAccountInfo: vi.fn<() => Promise<null>>(),
    getGenesisHash: vi.fn<() => Promise<string>>(),
  },
  isRateLimited: vi.fn<
    (
      namespace: string,
      key: string,
      opts: {
        maxTokens: number;
        refillIntervalMs: number;
        failClosed?: boolean;
      }
    ) => Promise<boolean>
  >(),
  getAccountInfo:
    vi.fn<
      (
        pubkey: import("@solana/web3.js").PublicKey,
        config?: unknown
      ) => Promise<AccountInfo<Buffer> | null>
    >(),
  // The route must not read the learner's profile: a deploy is tied to the
  // lab key that signed the proof, not to a linked wallet.
  profilesRead: vi.fn<() => never>(() => {
    throw new Error("POST /api/deploy/save must not read profiles");
  }),
  // The one write: record_lab_deploy binds the key, claims the program and
  // upserts deployed_programs in one transaction.
  recordDeploy:
    vi.fn<
      (
        fn: string,
        args: Record<string, unknown>
      ) => Promise<{ data: unknown; error: { message: string } | null }>
    >(),
  // The route writes through the function only, never a table directly.
  adminFrom: vi.fn<(table: string) => never>((table: string) => {
    throw new Error(`POST /api/deploy/save must not touch ${table} directly`);
  }),
  // Spy so tests can prove POST never touches a table through the
  // user-scoped client — deployed_programs is service_role-write-only
  // (20260726121000_lockdown_deployed_programs_rls), so a user-client write
  // would be an RLS-bypass regression AND would fail in production.
  userClientFrom: vi.fn<(table: string) => never>(() => {
    throw new Error(
      "user-scoped client must not touch tables in POST /api/deploy/save"
    );
  }),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser },
    from: userClientFrom,
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) =>
      table === "profiles" ? profilesRead() : adminFrom(table),
    rpc: recordDeploy,
  }),
}));
vi.mock("@/lib/rate-limit", () => ({
  isRateLimited,
  getClientIp: () => "203.0.113.7",
}));
vi.mock("@/lib/solana/lab-server", () => ({
  getLabConnection: () => ({
    getAccountInfo,
    getGenesisHash,
    rpcEndpoint: rpc.endpoint,
  }),
}));
vi.mock("@/lib/solana/academy-program", () => ({
  getConnection: () => ({
    ...academy,
    rpcEndpoint: "https://api.mainnet-beta.solana.com",
  }),
}));
vi.mock("@/lib/logging", () => ({ logEvent }));

import { POST } from "../route";
import { CAPSTONE_CREDENTIAL } from "@/lib/credentials/capstone-gate";
import {
  LAB_DEPLOY_PROOF_WINDOW_MS,
  labDeployProofMessage,
} from "@/lib/deploy/lab-deploy-proof";
import {
  DEVNET_GENESIS_HASH,
  MAINNET_GENESIS_HASH,
} from "@/lib/solana/network";

// ---------------------------------------------------------------------------
// BPF Upgradeable Loader fixtures
// ---------------------------------------------------------------------------

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const OTHER_LOADER = new PublicKey(
  "BPFLoader2111111111111111111111111111111111"
);

/** The learner's lab key: it deployed the program and signs the proof. */
const labKey = Keypair.generate();
const wallet = labKey.publicKey;
const programId = Keypair.generate().publicKey;
const [programDataAddress] = PublicKey.findProgramAddressSync(
  [programId.toBuffer()],
  LOADER
);

/** Program account data: tag 2 + programdata_address. */
function programAccountData(pointer: PublicKey = programDataAddress): Buffer {
  const buf = Buffer.alloc(36);
  buf.writeUInt32LE(2, 0);
  pointer.toBuffer().copy(buf, 4);
  return buf;
}

/** ProgramData header: tag 3 + slot + Option<upgrade_authority>. */
function programDataHeader(authority: PublicKey | null): Buffer {
  const buf = Buffer.alloc(45);
  buf.writeUInt32LE(3, 0);
  buf.writeBigUInt64LE(123n, 4); // deploy slot — irrelevant to the check
  if (authority) {
    buf[12] = 1;
    authority.toBuffer().copy(buf, 13);
  }
  return buf;
}

function account(
  overrides: Partial<AccountInfo<Buffer>> = {}
): AccountInfo<Buffer> {
  return {
    executable: true,
    owner: LOADER,
    lamports: 1_000_000,
    data: Buffer.alloc(0),
    rentEpoch: 0,
    ...overrides,
  };
}

/** Register on-chain accounts the mocked RPC should answer with. */
function setAccounts(
  entries: Record<string, AccountInfo<Buffer> | null>
): void {
  getAccountInfo.mockImplementation(async (pubkey: PublicKey) => {
    const hit = entries[pubkey.toBase58()];
    return hit ?? null;
  });
}

function setHappyChain(authority: PublicKey = wallet): void {
  setAccounts({
    [programId.toBase58()]: account({ data: programAccountData() }),
    [programDataAddress.toBase58()]: account({
      executable: false,
      data: programDataHeader(authority),
    }),
  });
}

function req(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/deploy/save", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

const claim = {
  lessonId: "lesson-1",
  courseId: "course-1",
  programId: programId.toBase58(),
};

/**
 * A save request as the browser builds it: the claim, the lab public key, and
 * the lab key's signature over the claim for `userId` at `at`.
 */
function signedBody(
  overrides: Partial<typeof claim> = {},
  {
    userId = "user-1",
    signer = labKey,
    at = Date.now(),
  }: { userId?: string; signer?: Keypair; at?: number } = {}
) {
  const fields = { ...claim, ...overrides };
  const message = labDeployProofMessage({ userId, ...fields, timestamp: at });
  return {
    ...fields,
    labPublicKey: signer.publicKey.toBase58(),
    signature: bs58.encode(nacl.sign.detached(message, signer.secretKey)),
    timestamp: at,
  };
}

/** Signed when the module loads; every test runs well inside the window. */
const validBody = signedBody();

/** Solana testnet: a real cluster that is neither devnet nor mainnet. */
const TESTNET_GENESIS_HASH = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXT_PUBLIC_LEARNER_DEPLOY_ENABLED", "true");
  vi.stubEnv("NEXT_PUBLIC_SOLANA_NETWORK", "devnet");
  vi.stubEnv("NEXT_PUBLIC_SOLANA_RPC_URL", "https://api.devnet.solana.com");
  rpc.endpoint = "https://api.devnet.solana.com";
  getGenesisHash.mockResolvedValue(DEVNET_GENESIS_HASH);
  getUser.mockResolvedValue({ data: { user: { id: "user-1" } }, error: null });
  isRateLimited.mockResolvedValue(false);
  recordDeploy.mockResolvedValue({ data: "saved", error: null });
  setAccounts({});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("POST /api/deploy/save — in-lesson deploy off", () => {
  async function expectRefused(reason: "mainnet" | "disabled") {
    setHappyChain();
    const res = await POST(req(validBody));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "Deploying from the lesson is turned off on this network.",
      reason,
    });
    expect(recordDeploy).not.toHaveBeenCalled();
    expect(getAccountInfo).not.toHaveBeenCalled();
  }

  it('refuses when the flag is not "true", before reading the session', async () => {
    vi.stubEnv("NEXT_PUBLIC_LEARNER_DEPLOY_ENABLED", "");
    await expectRefused("disabled");
    expect(getUser).not.toHaveBeenCalled();
  });

  it("refuses when the server lab RPC host names mainnet", async () => {
    rpc.endpoint = "https://api.mainnet-beta.solana.com";
    await expectRefused("mainnet");
    expect(getUser).not.toHaveBeenCalled();
  });

  it("refuses when the browser lab RPC host names mainnet", async () => {
    vi.stubEnv(
      "NEXT_PUBLIC_LAB_RPC_URL",
      "https://api.mainnet-beta.solana.com"
    );
    await expectRefused("mainnet");
    expect(getUser).not.toHaveBeenCalled();
  });

  it.each([
    ["mainnet's", MAINNET_GENESIS_HASH],
    ["an unknown", TESTNET_GENESIS_HASH],
  ])(
    "refuses when the lab RPC answers with %s genesis hash",
    async (_name, hash) => {
      rpc.endpoint = "https://rpc.example.com";
      getGenesisHash.mockResolvedValue(hash);
      await expectRefused("mainnet");
      expect(getGenesisHash).toHaveBeenCalledTimes(1);
    }
  );

  it("answers 503 and saves nothing when the genesis hash can't be read", async () => {
    getGenesisHash.mockRejectedValue(new Error("rpc down"));
    setHappyChain();
    const res = await POST(req(validBody));
    expect(res.status).toBe(503);
    expect(getAccountInfo).not.toHaveBeenCalled();
    expect(recordDeploy).not.toHaveBeenCalled();
  });
});

describe("POST /api/deploy/save — Academy on mainnet, lab on devnet", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_SOLANA_NETWORK", "mainnet-beta");
    vi.stubEnv(
      "NEXT_PUBLIC_SOLANA_RPC_URL",
      "https://api.mainnet-beta.solana.com"
    );
  });

  it("saves a deploy verified on the lab RPC", async () => {
    setHappyChain();
    const res = await POST(req(validBody));
    expect(res.status).toBe(200);
    expect(getGenesisHash).toHaveBeenCalledTimes(1);
    expect(getAccountInfo).toHaveBeenCalled();
    expect(recordDeploy).toHaveBeenCalledWith(
      "record_lab_deploy",
      expect.objectContaining({ p_program_id: programId.toBase58() })
    );
  });

  it("never reads the Academy connection", async () => {
    setHappyChain();
    await POST(req(validBody));
    expect(academy.getGenesisHash).not.toHaveBeenCalled();
    expect(academy.getAccountInfo).not.toHaveBeenCalled();
  });

  it("saves when the browser lab RPC is not configured", async () => {
    vi.stubEnv("NEXT_PUBLIC_LAB_RPC_URL", "");
    setHappyChain();
    const res = await POST(req(validBody));
    expect(res.status).toBe(200);
  });
});

describe("POST /api/deploy/save — on-chain verification (#560 / LX-E1)", () => {
  it("saves when the program is executable and the upgrade authority is the lab key", async () => {
    setHappyChain();

    const res = await POST(req(validBody));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(getAccountInfo).toHaveBeenCalledTimes(2);
    expect(recordDeploy).toHaveBeenCalledTimes(1);
    expect(recordDeploy).toHaveBeenCalledWith("record_lab_deploy", {
      p_user_id: "user-1",
      p_course_id: "course-1",
      p_lesson_id: "lesson-1",
      p_program_id: programId.toBase58(),
      p_lab_key: labKey.publicKey.toBase58(),
    });
  });

  it("rejects a non-executable account with the generic message", async () => {
    setAccounts({
      [programId.toBase58()]: account({
        executable: false,
        data: programAccountData(),
      }),
    });

    const res = await POST(req(validBody));

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Program verification failed"
    );
    expect(recordDeploy).not.toHaveBeenCalled();
  });

  it("rejects when the upgrade authority is not the lab key that signed", async () => {
    setHappyChain(Keypair.generate().publicKey);

    const res = await POST(req(validBody));

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Program verification failed"
    );
    expect(recordDeploy).not.toHaveBeenCalled();
  });

  it("rejects when the upgrade authority has been burned (None)", async () => {
    setHappyChain();
    setAccounts({
      [programId.toBase58()]: account({ data: programAccountData() }),
      [programDataAddress.toBase58()]: account({
        executable: false,
        data: programDataHeader(null),
      }),
    });

    const res = await POST(req(validBody));

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Program verification failed"
    );
    expect(recordDeploy).not.toHaveBeenCalled();
  });

  it("rejects an executable program owned by a non-upgradeable loader", async () => {
    setAccounts({
      [programId.toBase58()]: account({
        owner: OTHER_LOADER,
        data: programAccountData(),
      }),
    });

    const res = await POST(req(validBody));

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Program verification failed"
    );
    expect(recordDeploy).not.toHaveBeenCalled();
  });

  it("rejects a program whose ProgramData pointer is not the canonical PDA", async () => {
    const decoy = Keypair.generate().publicKey;
    setAccounts({
      [programId.toBase58()]: account({ data: programAccountData(decoy) }),
      [decoy.toBase58()]: account({
        executable: false,
        data: programDataHeader(wallet),
      }),
    });

    const res = await POST(req(validBody));

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Program verification failed"
    );
    expect(recordDeploy).not.toHaveBeenCalled();
  });

  it("rejects a missing account after one propagation-lag retry", async () => {
    vi.useFakeTimers();
    setAccounts({}); // nothing on chain

    const pending = POST(req(validBody));
    await vi.advanceTimersByTimeAsync(2_000);
    const res = await pending;

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Program verification failed"
    );
    // Two verification attempts: initial read + one retry.
    expect(getAccountInfo).toHaveBeenCalledTimes(2);
    expect(recordDeploy).not.toHaveBeenCalled();
  });

  it("saves when the account only appears on the retry (RPC propagation lag)", async () => {
    vi.useFakeTimers();
    let reads = 0;
    getAccountInfo.mockImplementation(async (pubkey: PublicKey) => {
      reads += 1;
      if (reads === 1) return null; // first attempt: account not visible yet
      if (pubkey.equals(programId)) {
        return account({ data: programAccountData() });
      }
      if (pubkey.equals(programDataAddress)) {
        return account({ executable: false, data: programDataHeader(wallet) });
      }
      return null;
    });

    const pending = POST(req(validBody));
    await vi.advanceTimersByTimeAsync(2_000);
    const res = await pending;

    expect(res.status).toBe(200);
    // Attempt 1: program read (miss). Attempt 2: program + ProgramData reads.
    expect(getAccountInfo).toHaveBeenCalledTimes(3);
    expect(recordDeploy).toHaveBeenCalledTimes(1);
  });

  it("saves for a learner with no linked wallet, without reading the profile", async () => {
    setHappyChain();

    const res = await POST(req(validBody));

    expect(res.status).toBe(200);
    expect(profilesRead).not.toHaveBeenCalled();
  });

  it("rejects malformed base58 before rate limiting or RPC reads", async () => {
    const res = await POST(
      req({ ...validBody, programId: "not-a-real-base58-key!!" })
    );

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Invalid program ID format"
    );
    expect(isRateLimited).not.toHaveBeenCalled();
    expect(getAccountInfo).not.toHaveBeenCalled();
    expect(recordDeploy).not.toHaveBeenCalled();
  });

  it("429s when rate limited, before any RPC read", async () => {
    isRateLimited.mockResolvedValue(true);

    const res = await POST(req(validBody));

    expect(res.status).toBe(429);
    expect(getAccountInfo).not.toHaveBeenCalled();
    expect(recordDeploy).not.toHaveBeenCalled();
  });

  it("503s (fail closed, retryable) when the RPC is unreachable", async () => {
    getAccountInfo.mockRejectedValue(new Error("fetch failed"));

    const res = await POST(req(validBody));

    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toMatch(
      /try again/i
    );
    expect(recordDeploy).not.toHaveBeenCalled();
  });

  it("401s without a session", async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: null });

    const res = await POST(req(validBody));

    expect(res.status).toBe(401);
    expect(getAccountInfo).not.toHaveBeenCalled();
    expect(recordDeploy).not.toHaveBeenCalled();
  });
});

describe("POST /api/deploy/save — adversarial account layouts", () => {
  async function expectGenericReject(): Promise<void> {
    const res = await POST(req(validBody));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Program verification failed"
    );
    expect(recordDeploy).not.toHaveBeenCalled();
  }

  it("rejects a program account with truncated data (< 36 bytes)", async () => {
    setAccounts({
      [programId.toBase58()]: account({ data: Buffer.alloc(10) }),
    });

    await expectGenericReject();
    // Malformed program account never triggers the ProgramData read.
    expect(getAccountInfo).toHaveBeenCalledTimes(1);
  });

  it("rejects a program account with the wrong state tag", async () => {
    const data = programAccountData();
    data.writeUInt32LE(1, 0); // tag 1 = Buffer, not Program

    setAccounts({ [programId.toBase58()]: account({ data }) });

    await expectGenericReject();
    expect(getAccountInfo).toHaveBeenCalledTimes(1);
  });

  it("rejects a ProgramData account with a truncated header (< 45 bytes)", async () => {
    setAccounts({
      [programId.toBase58()]: account({ data: programAccountData() }),
      [programDataAddress.toBase58()]: account({
        executable: false,
        data: programDataHeader(wallet).subarray(0, 20),
      }),
    });

    await expectGenericReject();
  });

  it("rejects a ProgramData account with the wrong state tag", async () => {
    const header = programDataHeader(wallet);
    header.writeUInt32LE(2, 0); // tag 2 = Program, not ProgramData

    setAccounts({
      [programId.toBase58()]: account({ data: programAccountData() }),
      [programDataAddress.toBase58()]: account({
        executable: false,
        data: header,
      }),
    });

    await expectGenericReject();
  });

  it("rejects a ProgramData account owned by a non-loader program", async () => {
    setAccounts({
      [programId.toBase58()]: account({ data: programAccountData() }),
      [programDataAddress.toBase58()]: account({
        executable: false,
        owner: OTHER_LOADER,
        data: programDataHeader(wallet),
      }),
    });

    await expectGenericReject();
  });

  it("rejects regex-passing base58 that fails PublicKey construction", async () => {
    // 44 valid base58 chars, but decodes to 33 bytes — the regex passes and
    // `new PublicKey()` throws. Must reject before rate limiting / RPC.
    const res = await POST(req({ ...validBody, programId: "z".repeat(44) }));

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Invalid program ID format"
    );
    expect(isRateLimited).not.toHaveBeenCalled();
    expect(getAccountInfo).not.toHaveBeenCalled();
    expect(recordDeploy).not.toHaveBeenCalled();
  });
});

describe("POST /api/deploy/save — rate limiting", () => {
  it("passes failClosed to both limiters (store error must deny, not allow)", async () => {
    setHappyChain();

    await POST(req(validBody));

    expect(isRateLimited).toHaveBeenCalledWith(
      "deploy:save",
      "user-1",
      expect.objectContaining({ failClosed: true })
    );
    expect(isRateLimited).toHaveBeenCalledWith(
      "deploy:save:ip",
      "203.0.113.7",
      expect.objectContaining({ failClosed: true })
    );
  });

  it("429s when only the per-user limit trips, without consulting the IP limiter", async () => {
    setHappyChain();
    isRateLimited.mockImplementation(async (namespace) => {
      return namespace === "deploy:save";
    });

    const res = await POST(req(validBody));

    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toMatch(
      /try again later/i
    );
    expect(isRateLimited).toHaveBeenCalledTimes(1);
    expect(getAccountInfo).not.toHaveBeenCalled();
    expect(recordDeploy).not.toHaveBeenCalled();
  });

  it("429s when only the per-IP limit trips, even for an unthrottled user", async () => {
    setHappyChain();
    isRateLimited.mockImplementation(async (namespace) => {
      return namespace === "deploy:save:ip";
    });

    const res = await POST(req(validBody));

    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: string }).error).toMatch(/network/i);
    expect(isRateLimited).toHaveBeenCalledTimes(2);
    expect(getAccountInfo).not.toHaveBeenCalled();
    expect(recordDeploy).not.toHaveBeenCalled();
  });

  it("429s (denies) when the limiter store errors in fail-closed mode", async () => {
    setHappyChain();
    // The real limiter returns `true` (deny) on a store error when
    // failClosed is set — the route must translate that into a 429, never
    // an unmetered RPC read.
    isRateLimited.mockResolvedValue(true);

    const res = await POST(req(validBody));

    expect(res.status).toBe(429);
    expect(getAccountInfo).not.toHaveBeenCalled();
    expect(recordDeploy).not.toHaveBeenCalled();
  });
});

describe("POST /api/deploy/save — service_role-only writes (RLS lockdown)", () => {
  it("records through the admin (service_role) client, never the user-scoped client", async () => {
    setHappyChain();

    const res = await POST(req(validBody));

    expect(res.status).toBe(200);
    expect(recordDeploy).toHaveBeenCalledTimes(1);
    // deployed_programs has no client INSERT/UPDATE policies — a write
    // through the user-scoped client would bypass on-chain verification in
    // this suite and fail RLS in production.
    expect(userClientFrom).not.toHaveBeenCalled();
  });

  // deployed_programs must be service_role-write-only: authenticated users
  // could otherwise insert rows from devtools with anyone's program id,
  // skipping the on-chain verification above entirely. RLS itself cannot be
  // exercised in unit tests, so pin the SQL artifacts that enforce it.
  const repoRoot = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../../../../../.."
  );
  const INSERT_POLICY = `"Users can insert their own deployments"`;
  const UPDATE_POLICY = `"Users can update their own deployments"`;
  const SELECT_POLICY = `"Users can view their own deployments"`;

  it("migration drops the client INSERT and UPDATE policies on deployed_programs", () => {
    const migration = readFileSync(
      resolve(
        repoRoot,
        "supabase/migrations/20260726121000_lockdown_deployed_programs_rls.sql"
      ),
      "utf8"
    );

    expect(migration).toContain(
      `DROP POLICY IF EXISTS ${INSERT_POLICY} ON deployed_programs;`
    );
    expect(migration).toContain(
      `DROP POLICY IF EXISTS ${UPDATE_POLICY} ON deployed_programs;`
    );
    // Keep SELECT: the migration must not touch the read policy.
    expect(migration).not.toContain(`DROP POLICY IF EXISTS ${SELECT_POLICY}`);
  });

  it("schema.sql end-state has no client INSERT/UPDATE policies on deployed_programs, keeps SELECT", () => {
    const schema = readFileSync(
      resolve(repoRoot, "supabase/schema.sql"),
      "utf8"
    );

    expect(schema).not.toContain(`CREATE POLICY ${INSERT_POLICY}`);
    expect(schema).not.toContain(`CREATE POLICY ${UPDATE_POLICY}`);
    expect(schema).toContain(`CREATE POLICY ${SELECT_POLICY}`);
    expect(schema).toContain(
      "ALTER TABLE deployed_programs ENABLE ROW LEVEL SECURITY;"
    );
  });
});

// #725 — the save path had silent deny/exception paths (incl. an empty
// `catch {}`), so a broken write looked identical to the gate correctly
// withholding. Every non-success path must now emit a structured, greppable
// event; every success must too (0 prod rows ever — the first real run must be
// visible).
describe("POST /api/deploy/save — observability logging (#725)", () => {
  function loggedEvents(): string[] {
    return logEvent.mock.calls.map((c) => c[0].event);
  }

  it("logs a saved event (info) with the row keys on success", async () => {
    setHappyChain();

    await POST(req(validBody));

    expect(logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "deploy-save.saved",
        level: "info",
        context: expect.objectContaining({
          userId: "user-1",
          courseId: "course-1",
          lessonId: "lesson-1",
          programId: programId.toBase58(),
        }),
      })
    );
  });

  it("logs a rejected event carrying the on-chain reason (not leaked to client)", async () => {
    setHappyChain(Keypair.generate().publicKey); // authority mismatch

    const res = await POST(req(validBody));

    expect(((await res.json()) as { error: string }).error).toBe(
      "Program verification failed"
    );
    expect(logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "deploy-save.rejected",
        context: expect.objectContaining({
          reason: "verification:authority-mismatch",
        }),
      })
    );
  });

  it("logs an error event when the RPC is unreachable (fail-closed 503)", async () => {
    getAccountInfo.mockRejectedValue(new Error("fetch failed"));

    const res = await POST(req(validBody));

    expect(res.status).toBe(503);
    expect(logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "deploy-save.rpc-unavailable",
        level: "error",
      })
    );
  });

  it.each([
    ["key_bound_elsewhere", "This lab key belongs to another account."],
    [
      "program_claimed_elsewhere",
      "This program is already recorded for another account.",
    ],
  ])("answers 409 when the record is %s", async (outcome, message) => {
    setHappyChain();
    recordDeploy.mockResolvedValue({ data: outcome, error: null });

    const res = await POST(req(validBody));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: message, code: outcome });
    expect(logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "deploy-save.rejected",
        context: expect.objectContaining({ reason: outcome }),
      })
    );
    expect(logEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: "deploy-save.saved" })
    );
  });

  it("answers 500 when the record function returns an unknown outcome", async () => {
    setHappyChain();
    recordDeploy.mockResolvedValue({ data: "something-else", error: null });

    const res = await POST(req(validBody));

    expect(res.status).toBe(500);
    expect(logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "deploy-save.write-failed",
        level: "error",
      })
    );
  });

  it("logs an error event when the verified row fails to write", async () => {
    setHappyChain();
    recordDeploy.mockResolvedValue({
      data: null,
      error: { message: "insert failed" },
    });

    const res = await POST(req(validBody));

    expect(res.status).toBe(500);
    expect(logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "deploy-save.write-failed",
        level: "error",
      })
    );
  });

  it("logs an unhandled event instead of swallowing an unexpected throw", async () => {
    getUser.mockRejectedValue(new Error("auth exploded"));

    const res = await POST(req(validBody));

    expect(res.status).toBe(500);
    expect(logEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "deploy-save.unhandled",
        level: "error",
      })
    );
  });

  it("does not log a rejection on the happy path", async () => {
    setHappyChain();

    await POST(req(validBody));

    expect(loggedEvents()).not.toContain("deploy-save.rejected");
  });
});

// The gate reads a `deployed_programs` row keyed by (user_id, course_id,
// lesson_id). This proves the WRITE side stamps exactly the keys the READ side
// (checkCapstoneCredentialGate) queries — a mismatch would silently deny every
// legitimate capstone credential. Pinned to the real capstone constants, so a
// content rename that moves the gate also breaks this test.
describe("POST /api/deploy/save — writes the keys the capstone gate reads (#721/#725)", () => {
  it("records a row scoped to the capstone course + deploy lesson", async () => {
    setHappyChain();

    const res = await POST(
      req(
        signedBody({
          courseId: CAPSTONE_CREDENTIAL.courseId,
          lessonId: CAPSTONE_CREDENTIAL.deployLessonId,
        })
      )
    );

    expect(res.status).toBe(200);
    expect(recordDeploy).toHaveBeenCalledWith(
      "record_lab_deploy",
      expect.objectContaining({
        p_user_id: "user-1",
        p_course_id: CAPSTONE_CREDENTIAL.courseId,
        p_lesson_id: CAPSTONE_CREDENTIAL.deployLessonId,
        p_program_id: programId.toBase58(),
      })
    );
  });
});

describe("POST /api/deploy/save — proof of the upgrade authority key", () => {
  async function expectRefused(body: unknown): Promise<void> {
    const res = await POST(req(body));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Program verification failed"
    );
    // A bad proof costs no rate-limit token and no RPC read.
    expect(isRateLimited).not.toHaveBeenCalled();
    expect(getGenesisHash).not.toHaveBeenCalled();
    expect(getAccountInfo).not.toHaveBeenCalled();
    expect(recordDeploy).not.toHaveBeenCalled();
  }

  function loggedReasons(): unknown[] {
    return logEvent.mock.calls
      .filter((c) => c[0].event === "deploy-save.rejected")
      .map((c) => c[0].context?.reason);
  }

  beforeEach(() => {
    setHappyChain();
  });

  it("saves a deploy whose proof is signed by the upgrade authority key", async () => {
    const res = await POST(req(signedBody()));
    expect(res.status).toBe(200);
    expect(recordDeploy).toHaveBeenCalledTimes(1);
  });

  it.each(["labPublicKey", "signature", "timestamp"] as const)(
    "400s when %s is missing",
    async (field) => {
      const body: Record<string, unknown> = signedBody();
      delete body[field];
      const res = await POST(req(body));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(
        /required/
      );
      expect(isRateLimited).not.toHaveBeenCalled();
      expect(getAccountInfo).not.toHaveBeenCalled();
      expect(recordDeploy).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["a signature that is not base58", { signature: "not base58 !!" }],
    ["a signature of the wrong length", { signature: bs58.encode([1, 2, 3]) }],
    ["a signature that is not a string", { signature: 12345 }],
    ["a public key that does not decode", { labPublicKey: "0OIl" }],
    ["a timestamp that is not a number", { timestamp: "yesterday" }],
  ])("refuses %s", async (_name, change) => {
    await expectRefused({ ...signedBody(), ...change });
    expect(loggedReasons()).toEqual(["proof:malformed"]);
  });

  it("refuses a signature by a different key than the one named", async () => {
    const other = Keypair.generate();
    await expectRefused({
      ...signedBody({}, { signer: other }),
      labPublicKey: labKey.publicKey.toBase58(),
    });
    expect(loggedReasons()).toEqual(["proof:bad-signature"]);
  });

  it("refuses a proof signed by a key that is not the upgrade authority", async () => {
    // The signature is good, so the request reaches the chain read, and the
    // chain says another key controls the program.
    const other = Keypair.generate();
    const res = await POST(req(signedBody({}, { signer: other })));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Program verification failed"
    );
    expect(recordDeploy).not.toHaveBeenCalled();
    expect(loggedReasons()).toEqual(["verification:authority-mismatch"]);
  });

  it("refuses a proof made for another lesson", async () => {
    await expectRefused({ ...signedBody(), lessonId: "lesson-2" });
  });

  it("refuses a proof made for another course", async () => {
    await expectRefused({ ...signedBody(), courseId: "course-2" });
  });

  it("refuses a proof made for another program", async () => {
    const otherProgram = Keypair.generate().publicKey.toBase58();
    await expectRefused({ ...signedBody(), programId: otherProgram });
  });

  it("refuses a proof made for another user", async () => {
    await expectRefused(signedBody({}, { userId: "user-2" }));
    expect(loggedReasons()).toEqual(["proof:bad-signature"]);
  });

  it("takes the user from the session, not from the body", async () => {
    const body = { ...signedBody({}, { userId: "user-2" }), userId: "user-2" };
    await expectRefused(body);
  });

  it("does not let another account replay a captured request", async () => {
    const captured = signedBody();
    // The owner's request saves.
    expect((await POST(req(captured))).status).toBe(200);
    expect(recordDeploy).toHaveBeenCalledTimes(1);

    // The same bytes sent from another signed-in account do not.
    vi.clearAllMocks();
    isRateLimited.mockResolvedValue(false);
    getUser.mockResolvedValue({
      data: { user: { id: "user-2" } },
      error: null,
    });
    await expectRefused(captured);
  });

  it("refuses a proof older than the window", async () => {
    await expectRefused(
      signedBody({}, { at: Date.now() - LAB_DEPLOY_PROOF_WINDOW_MS - 1_000 })
    );
    expect(loggedReasons()).toEqual(["proof:outside-window"]);
  });

  it("refuses a proof dated further ahead than the window", async () => {
    await expectRefused(
      signedBody({}, { at: Date.now() + LAB_DEPLOY_PROOF_WINDOW_MS + 1_000 })
    );
    expect(loggedReasons()).toEqual(["proof:outside-window"]);
  });

  it("accepts a proof a few minutes old, inside the window", async () => {
    const res = await POST(
      req(signedBody({}, { at: Date.now() - LAB_DEPLOY_PROOF_WINDOW_MS / 2 }))
    );
    expect(res.status).toBe(200);
  });

  it("checks the chain for the key that signed, through the lab connection", async () => {
    // A program whose authority is some other key: only that key's proof saves.
    const other = Keypair.generate();
    setHappyChain(other.publicKey);
    expect((await POST(req(signedBody()))).status).toBe(400);
    expect((await POST(req(signedBody({}, { signer: other })))).status).toBe(
      200
    );
    expect(academy.getAccountInfo).not.toHaveBeenCalled();
  });

  it("never logs the signature", async () => {
    const body = signedBody();
    await POST(req(body));
    await POST(req({ ...body, lessonId: "lesson-2" }));
    expect(JSON.stringify(logEvent.mock.calls)).not.toContain(body.signature);
  });
});
