// The lab key and program rules of 20261201120000_lab_key_bindings.sql, run in
// pglite on every migration.
//
// What has to hold:
//   1. A lab key saves for one account. A second account that presents the
//      same key is refused.
//   2. A program counts for one account in a lesson: the claims primary key
//      refuses it for a second account, whatever key that account signs with.
//   3. A second save with the same key and program is idempotent.
//   4. Deleting an account keeps the key and program hashes, so neither counts
//      for another account later.
//   5. A wallet merge moves the shell's keys and claims to the target, also
//      when the target already has a key of its own.
//   6. Only service_role can run record_lab_deploy or read the tables.
//
// @vitest-environment node
import { createHash } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { buildFullLineage } from "./helpers/full-lineage";

const SERVICE_ON = `SELECT set_config('request.jwt.claims', '{"role":"service_role"}', false);`;
const SERVICE_OFF = `SELECT set_config('request.jwt.claims', '', false);`;

const FIRST = "a1000000-0000-4000-8000-000000000001";
const SECOND = "a2000000-0000-4000-8000-000000000002";
const TARGET = "a3000000-0000-4000-8000-000000000003";
const SHELL = "a4000000-0000-4000-8000-000000000004";
const SHELL_WALLET = "She11LabWa11et11111111111111111111111111111";

const KEY_FIRST = "LabKeyFirst1111111111111111111111111111111";
const KEY_SECOND = "LabKeySecond111111111111111111111111111111";
const KEY_TARGET = "LabKeyTarget111111111111111111111111111111";
const KEY_SHELL = "LabKeyShe11111111111111111111111111111111";
const PROGRAM = "Program1111111111111111111111111111111111";
const PROGRAM_OTHER = "Program2222222222222222222222222222222222";
const PROGRAM_SHELL = "Program3333333333333333333333333333333333";

const COURSE = "course-capstone";
const LESSON = "lesson-capstone";

const ACCOUNTS = `
  ${SERVICE_ON}
  INSERT INTO auth.users (id, email, raw_user_meta_data, raw_app_meta_data) VALUES
    ('${FIRST}', 'first@example.com', '{}', '{"provider":"google"}'),
    ('${SECOND}', 'second@example.com', '{}', '{"provider":"google"}'),
    ('${TARGET}', 'target@example.com', '{}', '{"provider":"google"}'),
    ('${SHELL}', '${SHELL_WALLET}@wallet.superteam-lms.local', '{}', '{"provider":"email"}');
  UPDATE public.profiles SET username = 'lab_first' WHERE id = '${FIRST}';
  UPDATE public.profiles SET username = 'lab_second' WHERE id = '${SECOND}';
  UPDATE public.profiles SET username = 'lab_target' WHERE id = '${TARGET}';
  UPDATE public.profiles SET username = 'lab_shell', wallet_address = '${SHELL_WALLET}'
    WHERE id = '${SHELL}';
  ${SERVICE_OFF}
`;

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

let db: PGlite;

async function record(
  userId: string,
  programId: string,
  labKey: string,
  lessonId = LESSON
): Promise<string> {
  const r = await db.query<{ outcome: string }>(
    `SELECT public.record_lab_deploy($1, $2, $3, $4, $5) AS outcome`,
    [userId, COURSE, lessonId, programId, labKey]
  );
  return r.rows[0]!.outcome;
}

async function deployedProgram(userId: string): Promise<string | null> {
  const r = await db.query<{ program_id: string }>(
    `SELECT program_id FROM public.deployed_programs
     WHERE user_id = $1 AND course_id = $2 AND lesson_id = $3`,
    [userId, COURSE, LESSON]
  );
  return r.rows[0]?.program_id ?? null;
}

async function keyOwner(labKey: string): Promise<string | null | undefined> {
  const r = await db.query<{ user_id: string | null }>(
    `SELECT user_id FROM public.lab_key_bindings WHERE key_hash = $1`,
    [sha256(labKey)]
  );
  return r.rows.length === 0 ? undefined : r.rows[0]!.user_id;
}

async function programOwner(
  programId: string
): Promise<string | null | undefined> {
  const r = await db.query<{ user_id: string | null }>(
    `SELECT user_id FROM public.deployed_program_claims
     WHERE program_hash = $1 AND course_id = $2 AND lesson_id = $3`,
    [sha256(programId), COURSE, LESSON]
  );
  return r.rows.length === 0 ? undefined : r.rows[0]!.user_id;
}

beforeAll(async () => {
  db = await buildFullLineage();
  await db.exec(ACCOUNTS);
}, 180_000);

afterAll(async () => {
  await db?.close();
});

beforeEach(async () => {
  await db.exec(`BEGIN; ${SERVICE_ON}`);
});

afterEach(async () => {
  await db.exec("ROLLBACK");
});

describe("record_lab_deploy", () => {
  it("saves a deploy and binds the key to the account", async () => {
    expect(await record(FIRST, PROGRAM, KEY_FIRST)).toBe("saved");
    expect(await deployedProgram(FIRST)).toBe(PROGRAM);
    expect(await keyOwner(KEY_FIRST)).toBe(FIRST);
    expect(await programOwner(PROGRAM)).toBe(FIRST);
  });

  it("refuses a second account that presents a key bound to the first", async () => {
    expect(await record(FIRST, PROGRAM, KEY_FIRST)).toBe("saved");
    expect(await record(SECOND, PROGRAM_OTHER, KEY_FIRST)).toBe(
      "key_bound_elsewhere"
    );
    expect(await deployedProgram(SECOND)).toBeNull();
    expect(await keyOwner(KEY_FIRST)).toBe(FIRST);
    expect(await programOwner(PROGRAM_OTHER)).toBeUndefined();
  });

  it("refuses the same program for a second account through the claims primary key", async () => {
    expect(await record(FIRST, PROGRAM, KEY_FIRST)).toBe("saved");
    expect(await record(SECOND, PROGRAM, KEY_SECOND)).toBe(
      "program_claimed_elsewhere"
    );
    expect(await deployedProgram(SECOND)).toBeNull();
    await expect(
      db.query(
        `INSERT INTO public.deployed_program_claims (program_hash, course_id, lesson_id, user_id)
         VALUES ($1, $2, $3, $4)`,
        [sha256(PROGRAM), COURSE, LESSON, SECOND]
      )
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("lets the same program count for one account in another lesson", async () => {
    expect(await record(FIRST, PROGRAM, KEY_FIRST)).toBe("saved");
    expect(await record(FIRST, PROGRAM, KEY_FIRST, "lesson-other")).toBe(
      "saved"
    );
  });

  it("is idempotent for the same key, account and program", async () => {
    expect(await record(FIRST, PROGRAM, KEY_FIRST)).toBe("saved");
    expect(await record(FIRST, PROGRAM, KEY_FIRST)).toBe("saved");
    const bindings = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.lab_key_bindings WHERE user_id = $1`,
      [FIRST]
    );
    expect(bindings.rows[0]!.n).toBe(1);
    expect(await deployedProgram(FIRST)).toBe(PROGRAM);
  });

  it("replaces the lesson's program on a redeploy by the same account", async () => {
    expect(await record(FIRST, PROGRAM, KEY_FIRST)).toBe("saved");
    expect(await record(FIRST, PROGRAM_OTHER, KEY_FIRST)).toBe("saved");
    expect(await deployedProgram(FIRST)).toBe(PROGRAM_OTHER);
  });
});

describe("account deletion", () => {
  it("keeps the key and program hashes, so neither counts for another account", async () => {
    expect(await record(FIRST, PROGRAM, KEY_FIRST)).toBe("saved");
    await db.query(`SELECT public.delete_account_data($1)`, [FIRST]);

    expect(await deployedProgram(FIRST)).toBeNull();
    expect(await keyOwner(KEY_FIRST)).toBeNull();
    expect(await programOwner(PROGRAM)).toBeNull();

    expect(await record(SECOND, PROGRAM_OTHER, KEY_FIRST)).toBe(
      "key_bound_elsewhere"
    );
    expect(await record(SECOND, PROGRAM, KEY_SECOND)).toBe(
      "program_claimed_elsewhere"
    );
    expect(await deployedProgram(SECOND)).toBeNull();
  });
});

describe("wallet merge", () => {
  it("moves the shell's key and claim to a target that has its own key", async () => {
    expect(await record(TARGET, PROGRAM, KEY_TARGET)).toBe("saved");
    expect(await record(SHELL, PROGRAM_SHELL, KEY_SHELL)).toBe("saved");

    const merged = await db.query<{
      result: { moved: Record<string, number> };
    }>(`SELECT public.merge_wallet_shell_account($1, $2, $3) AS result`, [
      TARGET,
      SHELL,
      SHELL_WALLET,
    ]);
    expect(merged.rows[0]!.result.moved).toMatchObject({
      lab_key_bindings: 1,
      deployed_program_claims: 1,
    });

    expect(await keyOwner(KEY_TARGET)).toBe(TARGET);
    expect(await keyOwner(KEY_SHELL)).toBe(TARGET);
    expect(await programOwner(PROGRAM)).toBe(TARGET);
    expect(await programOwner(PROGRAM_SHELL)).toBe(TARGET);
    expect(await record(TARGET, PROGRAM_SHELL, KEY_SHELL)).toBe("saved");
  });
});

describe("access", () => {
  it("lets only service_role run record_lab_deploy or read the tables", async () => {
    for (const role of ["anon", "authenticated"]) {
      const r = await db.query<{
        run: boolean;
        keys: boolean;
        claims: boolean;
      }>(
        `SELECT
           has_function_privilege($1, 'public.record_lab_deploy(uuid, text, text, text, text)', 'EXECUTE') AS run,
           has_table_privilege($1, 'public.lab_key_bindings', 'SELECT') AS keys,
           has_table_privilege($1, 'public.deployed_program_claims', 'SELECT') AS claims`,
        [role]
      );
      expect(r.rows[0], role).toEqual({
        run: false,
        keys: false,
        claims: false,
      });
    }
    const service = await db.query<{ run: boolean }>(
      `SELECT has_function_privilege('service_role', 'public.record_lab_deploy(uuid, text, text, text, text)', 'EXECUTE') AS run`
    );
    expect(service.rows[0]!.run).toBe(true);
  });
});
