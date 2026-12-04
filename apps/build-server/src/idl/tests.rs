use super::*;
use serde_json::json;
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::Semaphore;

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/idl");

fn fixture(name: &str, file: &str) -> String {
    std::fs::read_to_string(format!("{FIXTURES}/{name}/{file}")).unwrap()
}

/// The IDL from one real `idl-build` run on the fixture.
fn expected(name: &str) -> Value {
    serde_json::from_str(&fixture(name, "expected.json")).unwrap()
}

fn emitted(name: &str) -> Value {
    emit_json(&fixture(name, "lib.rs")).unwrap()
}

/// The IDL of a request that has `source` as its only file, `/src/lib.rs`.
fn emit_json(source: &str) -> Result<Value> {
    emit_files(&lib_rs(source))
}

/// The request files `/src/<file>` for each fixture file in `files`, in that order.
fn request(name: &str, files: &[&str]) -> Files {
    files
        .iter()
        .map(|file| [format!("/src/{file}"), fixture(name, file)])
        .collect()
}

/// The first lesson as the web app sends it for a deploy: the crate root, the lesson's
/// harness as module `_verify`, and the cache nonce file that no `mod` declares.
fn first_lesson_deploy() -> Files {
    request(
        "first_lesson_deploy",
        &["lib.rs", "_verify.rs", "_nonce.rs"],
    )
}

/// `files` with the content of `path` set to `content`, or with `path` added.
fn with_file(mut files: Files, path: &str, content: &str) -> Files {
    match files.iter_mut().find(|[p, _]| p == path) {
        Some(file) => file[1] = content.into(),
        None => files.push([path.into(), content.into()]),
    }
    files
}

/// `files` without `path`.
fn without_file(files: Files, path: &str) -> Files {
    files.into_iter().filter(|[p, _]| p != path).collect()
}

/// A build slot like the one `BuildService::build` holds.
fn slot() -> (Arc<Semaphore>, OwnedSemaphorePermit) {
    let semaphore = Arc::new(Semaphore::new(1));
    let permit = semaphore.clone().try_acquire_owned().unwrap();
    (semaphore, permit)
}

fn lib_rs(source: &str) -> Files {
    vec![["/src/lib.rs".into(), source.into()]]
}

fn depth_of(source: &str) -> usize {
    tokens::scan(&source.parse().unwrap()).depth
}

/// The source from `make(n)` for the largest `n` whose nesting depth is at most
/// `depth`. It is within `step` levels of `depth`.
fn near_depth(make: impl Fn(usize) -> String, depth: usize, step: usize) -> String {
    let mut best = None;
    for n in 1..=depth {
        let source = make(n);
        if depth_of(&source) > depth {
            break;
        }
        best = Some(source);
    }
    let source = best.expect("n = 1 is already too deep");
    assert!(depth_of(&source) + step > depth, "{source}");
    source
}

/// A small valid program. `args` follows the context argument of `ping`, `accounts`
/// goes into the `Ping` struct, and `items` goes after it.
fn program(args: &str, accounts: &str, items: &str) -> String {
    format!(
        r#"use anchor_lang::prelude::*;
declare_id!("11111111111111111111111111111111");
#[program]
pub mod p {{
    use super::*;
    pub fn ping(_ctx: Context<Ping>{args}) -> Result<()> {{
        Ok(())
    }}
}}
#[derive(Accounts)]
pub struct Ping<'info> {{
    pub signer: Signer<'info>,
{accounts}
}}
{items}
"#
    )
}

// --- Golden files: one real `idl-build` run per fixture ---

#[test]
fn golden_first_program() {
    assert_eq!(emitted("first_program"), expected("first_program"));
}

#[test]
fn golden_anchor_counter() {
    assert_eq!(emitted("anchor_counter"), expected("anchor_counter"));
}

#[test]
fn golden_counter_lab() {
    assert_eq!(emitted("counter_lab"), expected("counter_lab"));
}

/// The real IDL minus the two parts the emitter leaves out on purpose.
#[test]
fn golden_traps_lab_without_constants_and_the_evaluated_pda() {
    let mut truth = expected("traps_lab");

    // 1. `constants`: the emitter never writes them.
    let constants = truth.as_object_mut().unwrap().remove("constants");
    assert_eq!(constants.unwrap().as_array().unwrap().len(), 1);

    // 2. `open_vault.vault.pda`: its seed `Vault::SEED` is an associated const, which
    //    only a run of the program gives.
    let open_vault = truth["instructions"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|ix| ix["name"] == "open_vault")
        .unwrap();
    let vault = open_vault["accounts"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|account| account["name"] == "vault")
        .unwrap();
    assert!(vault.as_object_mut().unwrap().remove("pda").is_some());

    assert_eq!(emitted("traps_lab"), truth);
}

// --- The build path ---

#[tokio::test]
async fn a_passed_build_of_the_first_lesson_gets_its_idl() {
    let (_semaphore, slot) = slot();
    let files = lib_rs(&fixture("first_program", "lib.rs"));
    assert_eq!(
        for_build(true, &files, slot).await,
        Some(expected("first_program"))
    );
}

#[tokio::test]
async fn a_failed_build_gets_no_idl() {
    let (_semaphore, slot) = slot();
    let files = lib_rs(&fixture("first_program", "lib.rs"));
    assert_eq!(for_build(false, &files, slot).await, None);
}

#[tokio::test]
async fn a_file_that_no_mod_declares_is_not_read() {
    // rustc does not compile the file, so it cannot change the IDL. Each of these
    // would give `idl: null` in a file that the crate declares.
    for content in [
        "macro_rules! m { () => {}; }",
        "#[cfg(test)] pub struct A;",
        "fn (",
        &"(".repeat(MAX_NESTING_DEPTH + 1),
    ] {
        let (_semaphore, slot) = slot();
        let files = with_file(first_lesson_deploy(), "/src/_nonce.rs", content);
        assert_eq!(
            for_build(true, &files, slot).await,
            Some(expected("first_lesson_deploy")),
            "{content}"
        );
    }
}

#[test]
fn address_is_the_program_id_in_declare_id() {
    let id = "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS";
    let source = fixture("first_program", "lib.rs").replace("11111111111111111111111111111111", id);
    assert_eq!(emit_json(&source).unwrap()["address"], id);
}

// --- Module files: the crate is /src/lib.rs plus the files it declares ---

/// The first lesson exactly as the web app sends it for a deploy. The expected IDL is
/// from one real `idl-build` run on a crate with the same `lib.rs` and `_verify.rs`.
#[tokio::test]
async fn golden_first_lesson_deploy() {
    let (_semaphore, slot) = slot();
    let idl = for_build(true, &first_lesson_deploy(), slot).await.unwrap();
    assert_eq!(idl, expected("first_lesson_deploy"));
    // The web app writes the id of a new keypair into `declare_id!`.
    let id = "Cv7XRkh4Gmko75pqa6aoJWjCVDh8zDb5uUoMVhnvVDkX";
    assert!(fixture("first_lesson_deploy", "lib.rs").contains(&format!("declare_id!(\"{id}\")")));
    assert_eq!(idl["address"], id);
}

/// An `#[event]`, a type and an `#[error_code]` in a module file come out as the real
/// `idl-build` run gives them: that run prints the IDL parts of every module.
#[test]
fn golden_module_items() {
    let idl = emit_files(&request("module_items", &["lib.rs", "_verify.rs"])).unwrap();
    assert_eq!(idl, expected("module_items"));
    assert_eq!(idl["events"][0]["name"], "Pinged");
    assert_eq!(idl["errors"].as_array().unwrap().len(), 2);
}

#[test]
fn common_module_forms_still_get_an_idl() {
    let base = first_lesson_deploy();
    let lib = fixture("first_lesson_deploy", "lib.rs");
    let declaration = "#[allow(dead_code)]\nmod _verify;\n";
    assert!(lib.starts_with(declaration));
    let lib_with = |new: &str| {
        with_file(
            base.clone(),
            "/src/lib.rs",
            &lib.replacen(declaration, new, 1),
        )
    };
    let mut reordered = base.clone();
    reordered.reverse();
    let cases = [
        (
            "doc(hidden) on the declaration",
            lib_with("#[doc(hidden)]\n#[allow(dead_code)]\nmod _verify;\n"),
        ),
        ("pub declaration", lib_with("pub mod _verify;\n")),
        ("files in another order", reordered),
        (
            "no nonce file",
            without_file(base.clone(), "/src/_nonce.rs"),
        ),
    ];
    for (name, files) in cases {
        assert_ne!(files, base, "{name}: the case changes nothing");
        match emit_files(&files) {
            Ok(idl) => assert_eq!(idl, expected("first_lesson_deploy"), "{name}"),
            Err(e) => panic!("{name} should give an IDL: {e:#}"),
        }
    }
}

#[test]
fn module_files_the_emitter_does_not_read_give_no_idl() {
    let base = first_lesson_deploy();
    emit_files(&base).expect("the base request has an IDL");
    let lib = fixture("first_lesson_deploy", "lib.rs");
    let verify = fixture("first_lesson_deploy", "_verify.rs");
    let declaration = "#[allow(dead_code)]\nmod _verify;\n";
    assert!(lib.starts_with(declaration));
    let lib_with = |new: &str| {
        with_file(
            base.clone(),
            "/src/lib.rs",
            &lib.replacen(declaration, new, 1),
        )
    };
    let verify_with =
        |more: &str| with_file(base.clone(), "/src/_verify.rs", &format!("{verify}{more}"));

    // The `#[program]` module in its own file.
    // The header comment names both, so search from the end.
    let program_start = lib.rfind("#[program]").unwrap();
    let program_end = lib.rfind("#[derive(Accounts)]").unwrap();
    let program_in_a_file = with_file(
        with_file(
            base.clone(),
            "/src/lib.rs",
            &format!(
                "{}#[program]\npub mod first_program;\n\n{}",
                &lib[..program_start],
                &lib[program_end..]
            ),
        ),
        "/src/first_program.rs",
        "use super::*;\npub fn ping(_ctx: Context<Ping>) -> Result<()> { Ok(()) }\n",
    );

    let mut path_twice = base.clone();
    path_twice.push(["/src/_verify.rs".into(), verify.clone()]);

    let cases = [
        (
            "#[path] on the declaration",
            lib_with("#[path = \"_verify.rs\"]\nmod _verify;\n"),
        ),
        (
            "#[r#path] on the declaration",
            lib_with("#[r#path = \"_verify.rs\"]\nmod _verify;\n"),
        ),
        (
            "declaration in an inline module",
            with_file(
                lib_with(&format!("{declaration}pub mod outer {{ mod inner; }}\n")),
                "/src/outer/inner.rs",
                "",
            ),
        ),
        (
            "declaration in a module file",
            with_file(
                with_file(verify_with("mod inner;\n"), "/src/_verify/inner.rs", ""),
                "/src/inner.rs",
                "",
            ),
        ),
        (
            "declared file not in the request",
            without_file(base.clone(), "/src/_verify.rs"),
        ),
        (
            "declared file also as mod.rs",
            with_file(base.clone(), "/src/_verify/mod.rs", &verify),
        ),
        (
            "declared twice",
            lib_with(&format!("{declaration}{declaration}")),
        ),
        ("one path twice in the request", path_twice),
        ("no /src/lib.rs", without_file(base.clone(), "/src/lib.rs")),
        ("mod lib", lib_with(&format!("{declaration}mod lib;\n"))),
        ("#[program] module in a file", program_in_a_file),
        (
            "cfg in a module file",
            verify_with("#[cfg(test)]\npub struct A;\n"),
        ),
        (
            "item macro in a module file",
            verify_with("macro_rules! m { () => {}; }\n"),
        ),
        (
            "nesting over the limit in a module file",
            verify_with(&format!(
                "pub const DEEP: u64 = {}1{};\n",
                "(".repeat(MAX_NESTING_DEPTH),
                ")".repeat(MAX_NESTING_DEPTH)
            )),
        ),
        ("parse error in a module file", verify_with("pub fn = 1;\n")),
        (
            "declare_id! in a module file",
            verify_with("declare_id!(\"11111111111111111111111111111111\");\n"),
        ),
        (
            "one name in the crate root and in a module file",
            with_file(
                base.clone(),
                "/src/lib.rs",
                &format!("{lib}pub const PING: u8 = 1;\n"),
            ),
        ),
    ];
    for (name, files) in cases {
        assert_ne!(files, base, "{name}: the case changes nothing");
        assert!(emit_files(&files).is_err(), "{name} should give no IDL");
    }
}

// --- Depth and size caps ---

/// The first lesson plus a const whose value is `depth` levels deep. The const is not
/// in the IDL, so the IDL equals the first lesson's.
fn first_program_at_depth(depth: usize) -> String {
    let base = fixture("first_program", "lib.rs");
    let source = near_depth(
        |n| {
            format!(
                "{base}pub const DEEP: u64 = {}1{};\n",
                "(".repeat(n),
                ")".repeat(n)
            )
        },
        depth,
        1,
    );
    assert_eq!(depth_of(&source), depth);
    source
}

#[tokio::test]
async fn input_at_the_depth_limit_gets_an_idl() {
    let (_semaphore, slot) = slot();
    let files = lib_rs(&first_program_at_depth(MAX_NESTING_DEPTH));
    assert_eq!(
        for_build(true, &files, slot).await,
        Some(expected("first_program"))
    );
}

#[tokio::test]
async fn input_one_level_past_the_depth_limit_gets_null() {
    let source = first_program_at_depth(MAX_NESTING_DEPTH + 1);
    assert!(tokens::read(&source).is_err());
    let (_semaphore, slot) = slot();
    assert_eq!(for_build(true, &lib_rs(&source), slot).await, None);
}

/// Each shape is as deep as `MAX_NESTING_DEPTH` allows and runs on the real emitter
/// thread. A stack overflow would stop this test process.
#[tokio::test]
async fn deep_shapes_at_the_limit_fit_the_emitter_stack() {
    /// `open` n times, then `middle`, then `close` n times.
    fn nest(open: &str, middle: &str, close: &str, n: usize) -> String {
        format!("{}{middle}{}", open.repeat(n), close.repeat(n))
    }
    /// One item after the base program.
    fn item(text: String) -> String {
        format!("{}{text}\n", program("", "", ""))
    }
    type Make = fn(usize) -> String;
    // (name, source for n, the most levels one step of n adds)
    let shapes: [(&str, Make, usize); 33] = [
        (
            "parens",
            |n| item(format!("pub const X: u64 = {};", nest("(", "1", ")", n))),
            1,
        ),
        (
            "brackets",
            |n| item(format!("pub const X: u64 = {};", nest("[", "1", "]", n))),
            1,
        ),
        (
            "blocks",
            |n| item(format!("pub const X: u64 = {};", nest("{", "1", "}", n))),
            1,
        ),
        (
            "mixed groups",
            |n| item(format!("pub const X: i64 = {};", nest("(-", "1", ")", n))),
            2,
        ),
        (
            "negation",
            |n| item(format!("pub const X: i64 = {}1;", "- ".repeat(n))),
            1,
        ),
        (
            "not",
            |n| item(format!("pub const X: bool = {}true;", "! ".repeat(n))),
            1,
        ),
        (
            "references",
            |n| item(format!("pub const X: u8 = {}1;", "& ".repeat(n))),
            1,
        ),
        (
            "derefs",
            |n| item(format!("pub const X: u8 = {}x;", "* ".repeat(n))),
            1,
        ),
        (
            "sums",
            |n| item(format!("pub const X: u64 = 1{};", " + 1".repeat(n))),
            2,
        ),
        (
            "casts",
            |n| item(format!("pub const X: u64 = 1{};", " as u64".repeat(n))),
            2,
        ),
        (
            "fields",
            |n| item(format!("pub const X: u64 = x{};", ".a".repeat(n))),
            2,
        ),
        (
            "method calls",
            |n| item(format!("pub const X: u64 = x{};", ".a()".repeat(n))),
            3,
        ),
        (
            "closures",
            |n| item(format!("pub const X: u64 = {}1;", "|| ".repeat(n))),
            2,
        ),
        (
            "returns",
            |n| item(format!("pub fn f() {{ {}1 }}", "return ".repeat(n))),
            1,
        ),
        (
            "assignments",
            |n| item(format!("pub fn f() {{ {}1; }}", "a = ".repeat(n))),
            2,
        ),
        (
            "else if",
            |n| {
                item(format!(
                    "pub fn f() {{ if a {{}} {}}}",
                    "else if a {} ".repeat(n)
                ))
            },
            4,
        ),
        ("modules", |n| item(nest("pub mod m { ", "", "}", n)), 4),
        (
            "generic types",
            |n| item(format!("pub type T = {};", nest("Option<", "u8", ">", n))),
            3,
        ),
        (
            "reference types",
            |n| item(format!("pub type T = {}u8;", "&".repeat(n))),
            1,
        ),
        (
            "fn types",
            |n| item(format!("pub type T = {}u8;", "fn() -> ".repeat(n))),
            4,
        ),
        (
            "tuple types",
            |n| item(format!("pub type T = {};", nest("(", "u8", ",)", n))),
            2,
        ),
        (
            "array types",
            |n| item(format!("pub type T = {};", nest("[", "u8", "; 1]", n))),
            1,
        ),
        (
            "patterns",
            |n| {
                item(format!(
                    "pub fn f() {{ let {} = 1; }}",
                    nest("(", "x", ")", n)
                ))
            },
            1,
        ),
        (
            "struct literals",
            |n| {
                item(format!(
                    "pub const X: A = {};",
                    nest("A { a: ", "1", " }", n)
                ))
            },
            4,
        ),
        (
            "matches",
            |n| {
                item(format!(
                    "pub fn f() {{ {} }}",
                    nest("match x { _ => ", "1", " }", n)
                ))
            },
            6,
        ),
        (
            "closure blocks",
            |n| {
                item(format!(
                    "pub const X: u64 = {};",
                    nest("|| { ", "1", " }", n)
                ))
            },
            3,
        ),
        (
            "turbofish",
            |n| {
                item(format!(
                    "pub const X: u8 = f::<{}>();",
                    nest("Option<", "u8", ">", n)
                ))
            },
            3,
        ),
        (
            "where bounds",
            |n| {
                item(format!(
                    "pub fn f<T>() where T: {} {{}}",
                    nest("A<", "u8", ">", n)
                ))
            },
            3,
        ),
        (
            "indexes",
            |n| item(format!("pub const X: u8 = x{};", "[0]".repeat(n))),
            1,
        ),
        (
            "try operators",
            |n| item(format!("pub fn f() {{ x{}; }}", "?".repeat(n))),
            1,
        ),
        (
            "argument type",
            |n| program(&format!(", a: {}", nest("Option<", "u8", ">", n)), "", ""),
            3,
        ),
        (
            "account field type",
            |n| {
                let data = format!(
                    "#[account]\npub struct Data {{ pub x: {} }}",
                    nest("Vec<", "u8", ">", n)
                );
                program("", "    pub data: Account<'info, Data>,", &data)
            },
            3,
        ),
        (
            "seed expression",
            |n| {
                let field = format!(
                    "    #[account(seeds = [{}], bump)]\n    pub pda: Account<'info, Data>,",
                    nest("(", "b\"x\"", ")", n)
                );
                program("", &field, "#[account]\npub struct Data { pub x: u8 }")
            },
            1,
        ),
    ];
    for (name, make, step) in shapes {
        let deep = near_depth(make, MAX_NESTING_DEPTH, step);
        let (_semaphore, slot) = slot();
        let started = Instant::now();
        // Any answer is fine here: the test is that the thread answers.
        let _ = run_limited(lib_rs(&deep), emit_files, slot, EMITTER_TIME_LIMIT).await;
        assert!(
            started.elapsed() < EMITTER_TIME_LIMIT,
            "{name} took too long"
        );
    }
}

#[tokio::test]
async fn input_far_past_the_depth_limit_is_refused_before_the_parser() {
    let source = format!(
        "{}pub const X: i64 = {}1;\n",
        program("", "", ""),
        "-".repeat(90 * 1024)
    );
    assert!(tokens::read(&source).is_err());
    let (_semaphore, slot) = slot();
    assert_eq!(for_build(true, &lib_rs(&source), slot).await, None);
}

#[tokio::test]
async fn a_flat_file_at_the_size_cap_answers_in_time() {
    let mut source = fixture("first_program", "lib.rs");
    let mut i = 0;
    while source.len() < crate::build::MAX_FILE_SIZE - 64 {
        source.push_str(&format!("pub const C{i}: u64 = {i} + 1;\n"));
        i += 1;
    }
    let (_semaphore, slot) = slot();
    let started = Instant::now();
    assert_eq!(
        for_build(true, &lib_rs(&source), slot).await,
        Some(expected("first_program"))
    );
    assert!(started.elapsed() < EMITTER_TIME_LIMIT);
}

// --- Programs the emitter does not cover get `idl: null` ---

#[tokio::test]
async fn a_generic_accounts_struct_gets_null() {
    let source = program("", "", "").replace(
        "pub struct Ping<'info> {\n    pub signer: Signer<'info>,",
        "pub struct Ping<'info, T: AccountSerialize + AccountDeserialize + Owner + Clone> {\n    pub signer: Signer<'info>,\n    pub data: Account<'info, T>,",
    );
    assert!(source.contains("Account<'info, T>"));
    assert!(emit_json(&source).is_err());
    let (_semaphore, slot) = slot();
    assert_eq!(for_build(true, &lib_rs(&source), slot).await, None);
}

#[test]
fn programs_the_emitter_does_not_cover_get_no_idl() {
    let base = program("", "", "");
    emit_json(&base).expect("the base program has an IDL");
    let data = "#[account]\npub struct Data { pub x: u8 }";
    let cases = [
        ("macro_rules!", program("", "", "macro_rules! m { () => {}; }")),
        ("declare_program!", program("", "", "declare_program!(other);")),
        ("other item macro", program("", "", "m!(x);")),
        (
            "cfg",
            program("", "", "#[cfg(feature = \"x\")]\npub const A: u8 = 1;"),
        ),
        (
            "cfg_attr on a field",
            program(
                "",
                "    #[cfg_attr(feature = \"x\", account(mut))]\n    pub other: Signer<'info>,",
                "",
            ),
        ),
        ("module in another file", program("", "", "mod state;")),
        (
            "zero-copy account",
            program(
                "",
                "    pub big: AccountLoader<'info, Big>,",
                "#[account(zero_copy)]\npub struct Big { pub x: u64 }",
            ),
        ),
        (
            "repr",
            program(
                ", a: P",
                "",
                "#[repr(C)]\n#[derive(AnchorSerialize, AnchorDeserialize)]\npub struct P { pub x: u8 }",
            ),
        ),
        (
            "discriminator from a const",
            program(
                "",
                "    pub data: Account<'info, Data>,",
                "pub const DISC: [u8; 1] = [1];\n#[account(discriminator = DISC)]\npub struct Data { pub x: u8 }",
            ),
        ),
        (
            "account namespace",
            program(
                "",
                "    pub data: Account<'info, Data>,",
                "#[account(\"ns\")]\npub struct Data { pub x: u8 }",
            ),
        ),
        ("type from another crate", program(", t: UnixTimestamp", "", "")),
        (
            "type behind a path",
            program(
                ", c: crate::Config",
                "",
                "#[derive(AnchorSerialize, AnchorDeserialize)]\npub struct Config { pub x: u8 }",
            ),
        ),
        ("tuple", program(", t: (u8, u8)", "", "")),
        ("reference", program(", t: &u8", "", "")),
        (
            "array length from a const",
            program(", a: [u8; N]", "", "pub const N: usize = 2;"),
        ),
        (
            "type with no AnchorSerialize",
            program(
                ", c: Config",
                "",
                "#[derive(AnchorDeserialize)]\npub struct Config { pub x: u8 }",
            ),
        ),
        (
            "generic type",
            program(
                ", c: Wrap<u8>",
                "",
                "#[derive(AnchorSerialize, AnchorDeserialize)]\npub struct Wrap<T> { pub x: T }",
            ),
        ),
        (
            "generic type alias",
            program(", a: Pair<u8>", "", "pub type Pair<T> = [T; 2];"),
        ),
        (
            "program other than System",
            program(
                "",
                "    pub other: Program<'info, Other>,",
                "#[derive(Clone)]\npub struct Other;\nimpl Id for Other { fn id() -> Pubkey { Pubkey::default() } }",
            ),
        ),
        (
            "System defined in the file",
            program(
                "",
                "    pub system_program: Program<'info, System>,",
                "#[derive(Clone)]\npub struct System;",
            ),
        ),
        (
            "System behind a glob import from another crate",
            program(
                "",
                "    pub system_program: Program<'info, System>,",
                "use borsh::*;",
            ),
        ),
        (
            "address that needs evaluation",
            program(
                "",
                "    /// CHECK: test\n    #[account(address = Pubkey::default())]\n    pub other: UncheckedAccount<'info>,",
                "",
            ),
        ),
        (
            "address const that is not pubkey!",
            program(
                "",
                "    /// CHECK: test\n    #[account(address = OTHER)]\n    pub other: UncheckedAccount<'info>,",
                "pub const OTHER: Pubkey = Pubkey::new_from_array([0; 32]);",
            ),
        ),
        (
            "account type from another crate",
            program("", "    pub data: Account<'info, Mint>,", ""),
        ),
        (
            "LazyAccount",
            program("", "    pub data: LazyAccount<'info, Data>,", data),
        ),
        (
            "associated-token constraint",
            program(
                "",
                "    #[account(associated_token::mint = signer, associated_token::authority = signer)]\n    pub ata: UncheckedAccount<'info>,",
                "",
            ),
        ),
        (
            "event_cpi",
            base.replace(
                "#[derive(Accounts)]\npub struct Ping",
                "#[event_cpi]\n#[derive(Accounts)]\npub struct Ping",
            ),
        ),
        (
            "two items with one name",
            program(
                "",
                "",
                "pub mod a { pub const X: u8 = 1; }\npub mod b { pub const X: u8 = 2; }",
            ),
        ),
        (
            "two error enums",
            program(
                "",
                "",
                "#[error_code]\npub enum A { X }\n#[error_code]\npub enum B { Y }",
            ),
        ),
        (
            "no declare_id!",
            base.replace("declare_id!(\"11111111111111111111111111111111\");", ""),
        ),
        (
            "declare_id! in a module",
            program(
                "",
                "",
                "pub mod m { declare_id!(\"11111111111111111111111111111111\"); }",
            ),
        ),
        (
            "declare_id! that is not an address",
            base.replace("11111111111111111111111111111111", "not-an-address"),
        ),
        // `anchor idl build` writes these two as `ping` and `Full` (checked with one run).
        (
            "doc line that is a path",
            base.replace("    pub fn ping(", "    /// p::ping\n    pub fn ping("),
        ),
        (
            "error message that is a path",
            program(
                "",
                "",
                "#[error_code]\npub enum E {\n    #[msg(\"state::Full\")]\n    Full,\n}",
            ),
        ),
        // `anchor idl build` refuses these discriminators (checked with one run for the
        // first case). The program builds.
        (
            "instruction discriminator that starts another",
            base.replace(
                "    use super::*;\n",
                "    use super::*;\n    #[instruction(discriminator = [1])]\n    pub fn pong(_ctx: Context<Ping>) -> Result<()> {\n        Ok(())\n    }\n",
            )
            .replace(
                "    pub fn ping(",
                "    #[instruction(discriminator = [1, 2])]\n    pub fn ping(",
            ),
        ),
        (
            "empty instruction discriminator",
            base.replace(
                "    pub fn ping(",
                "    #[instruction(discriminator = [])]\n    pub fn ping(",
            ),
        ),
        (
            "account discriminator of zeros only",
            program(
                "",
                "    pub data: Account<'info, Data>,",
                "#[account(discriminator = [0, 0])]\npub struct Data { pub x: u8 }",
            ),
        ),
        (
            "account discriminator the zero constraint can take for another",
            program(
                "",
                "    pub data: Account<'info, Data>,\n    pub other: Account<'info, Other>,",
                "#[account(discriminator = [0, 1])]\npub struct Data { pub x: u8 }\n#[account(discriminator = [2])]\npub struct Other { pub x: u8 }",
            ),
        ),
    ];
    for (name, source) in cases {
        assert_ne!(source, base, "{name}: the case changes nothing");
        assert!(emit_json(&source).is_err(), "{name} should give no IDL");
    }
}

#[test]
fn common_program_forms_still_get_an_idl() {
    let cases = [
        (
            "allow attribute",
            format!("#![allow(unexpected_cfgs)]\n{}", program("", "", "")),
        ),
        (
            "doc comment that names cfg",
            program("", "", "/// Not behind #[cfg(test)].\npub const A: u8 = 1;"),
        ),
        (
            "doc line and error message with a path in a sentence",
            program(
                "",
                "",
                "#[error_code]\npub enum E {\n    /// Set by p::ping.\n    #[msg(\"Use state::Full first\")]\n    Full,\n}",
            )
            .replace("    pub fn ping(", "    /// Calls p::ping once.\n    pub fn ping("),
        ),
        (
            "custom discriminators that do not collide",
            program(
                "",
                "    pub data: Account<'info, Data>,",
                "#[account(discriminator = [1])]\npub struct Data { pub x: u8 }",
            )
            .replace(
                "    pub fn ping(",
                "    #[instruction(discriminator = [7])]\n    pub fn ping(",
            ),
        ),
        (
            "System imported from anchor_lang",
            program(
                "",
                "    pub system_program: Program<'info, System>,",
                "use anchor_lang::system_program::System;",
            ),
        ),
        (
            "address from ID and a pubkey! const",
            program(
                "",
                "    /// CHECK: test\n    #[account(address = crate::ID)]\n    pub me: UncheckedAccount<'info>,\n    /// CHECK: test\n    #[account(address = ADMIN)]\n    pub admin: UncheckedAccount<'info>,",
                "pub const ADMIN: Pubkey = pubkey!(\"Vote111111111111111111111111111111111111111\");",
            ),
        ),
        (
            "types in an inline module",
            program(
                ", c: Config",
                "",
                "pub mod state {\n    use super::*;\n    #[derive(AnchorSerialize, AnchorDeserialize)]\n    pub struct Config { pub x: u8 }\n}\npub use state::*;",
            ),
        ),
    ];
    for (name, source) in cases {
        if let Err(e) = emit_json(&source) {
            panic!("{name} should give an IDL: {e:#}");
        }
    }
}

// --- Panics and the time limit ---

#[tokio::test]
async fn a_panic_in_the_emitter_gives_null_and_frees_the_slot() {
    let (semaphore, slot) = slot();
    let panics = |_: &Files| -> Result<Value> { panic!("test panic in the emitter thread") };
    assert_eq!(
        run_limited(Files::new(), panics, slot, EMITTER_TIME_LIMIT).await,
        None
    );
    assert_eq!(semaphore.available_permits(), 1);
}

/// anchor-syn's instruction parser calls `Vec::remove(0)` on the arguments of every
/// function in the `#[program]` module, so a function with none panics. (The macro
/// panics the same way, so such a program never builds.)
#[tokio::test]
async fn a_panic_inside_anchor_syn_gives_null() {
    let source = "use anchor_lang::prelude::*;\n\
                  declare_id!(\"11111111111111111111111111111111\");\n\
                  #[program]\n\
                  pub mod p {\n    pub fn helper() {}\n}\n";
    assert!(std::panic::catch_unwind(|| emit_json(source)).is_err());
    let (_semaphore, slot) = slot();
    assert_eq!(for_build(true, &lib_rs(source), slot).await, None);
}

#[tokio::test]
async fn an_emitter_past_the_time_limit_gives_null_and_holds_the_slot() {
    let (semaphore, slot) = slot();
    let slow = |_: &Files| -> Result<Value> {
        std::thread::sleep(Duration::from_millis(500));
        Ok(json!({}))
    };
    let started = Instant::now();
    assert_eq!(
        run_limited(Files::new(), slow, slot, Duration::from_millis(50)).await,
        None
    );
    assert!(started.elapsed() < Duration::from_millis(500));
    // The thread runs on and still holds the build's slot.
    assert_eq!(semaphore.available_permits(), 0);
    // It gives the slot back when it ends.
    let permit = tokio::time::timeout(Duration::from_secs(5), semaphore.acquire()).await;
    assert!(permit.unwrap().is_ok());
}

// --- Versions ---

/// The versions of `name` in a Cargo.lock.
fn locked_versions(lock: &str, name: &str) -> Vec<String> {
    let mut lines = lock.lines();
    let mut versions = vec![];
    while let Some(line) = lines.next() {
        if line == format!("name = \"{name}\"") {
            let version = lines.next().unwrap();
            versions.push(
                version
                    .trim_start_matches("version = \"")
                    .trim_end_matches('"')
                    .to_owned(),
            );
        }
    }
    versions
}

/// The `features = [..]` of the dependency line that starts with `name = `.
fn dependency_features(manifest: &str, name: &str) -> String {
    let line = manifest
        .lines()
        .find(|l| l.starts_with(&format!("{name} = ")))
        .unwrap();
    line[line.find("features").unwrap()..].to_owned()
}

#[test]
fn anchor_syn_moves_with_the_template_anchor_lang() {
    let server_lock = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.lock"));
    let template_lock = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/programs/Cargo.lock"));
    let anchor_syn = locked_versions(server_lock, "anchor-syn");
    let anchor_lang = locked_versions(template_lock, "anchor-lang");
    assert_eq!(anchor_syn.len(), 1);
    assert_eq!(anchor_syn, anchor_lang);

    // The parser reads `init_if_needed` only with the feature the template enables.
    let server = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml"));
    let template = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/programs/Cargo.toml"));
    assert_eq!(
        dependency_features(server, "anchor-syn"),
        dependency_features(template, "anchor-lang")
    );

    // `metadata.version` is the version of the template package.
    let package_version = template
        .split("[package]")
        .nth(1)
        .unwrap()
        .lines()
        .find_map(|l| l.strip_prefix("version = \""))
        .unwrap()
        .trim_end_matches('"');
    assert_eq!(package_version, emitter::PROGRAM_VERSION);
}
