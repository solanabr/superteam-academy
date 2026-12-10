use super::*;
use serde_json::Value;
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
    emit_value(&lib_rs(source))
}

/// The IDL of a request, read back from its JSON text.
fn emit_value(files: &Files) -> Result<Value> {
    Ok(serde_json::from_str(emit_files(files)?.get())?)
}

/// The IDL that `for_build` or `run_limited` gives, read back from its JSON text.
fn value(outcome: Outcome) -> Option<Value> {
    outcome
        .into_idl()
        .map(|idl| serde_json::from_str(idl.get()).unwrap())
}

/// Checks that the IDL step answered, and that the answer is no IDL.
fn assert_answer_is_no_idl(outcome: Outcome) {
    assert!(matches!(outcome, Outcome::Answer(None)), "{outcome:?}");
}

/// Checks that each case gives no IDL, for a reason that contains the case's text.
fn assert_no_idl<T: PartialEq + std::fmt::Debug>(
    base: &T,
    cases: Vec<(&str, T, &str)>,
    emit: impl Fn(&T) -> Result<Value>,
) {
    let mut wrong = vec![];
    for (name, input, reason) in cases {
        assert_ne!(&input, base, "{name}: the case changes nothing");
        match emit(&input) {
            Ok(_) => wrong.push(format!("{name}: gives an IDL")),
            Err(e) if !format!("{e:#}").contains(reason) => {
                wrong.push(format!("{name}: the reason is `{e:#}`, not `{reason}`"))
            }
            Err(_) => {}
        }
    }
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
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

/// `open` n times, then `middle`, then `close` n times.
fn nest(open: &str, middle: &str, close: &str, n: usize) -> String {
    format!("{}{middle}{}", open.repeat(n), close.repeat(n))
}

/// One item after the base program.
fn item(text: String) -> String {
    format!("{}{text}\n", program("", "", ""))
}

/// The base program with a PDA whose only seed is `expr`.
fn seed(expr: String) -> String {
    let field =
        format!("    #[account(seeds = [{expr}], bump)]\n    pub pda: Account<'info, Data>,");
    program("", &field, "#[account]\npub struct Data { pub x: u8 }")
}

/// The source from `make(n)` for the largest `n` whose nesting depth is at most
/// `depth`. It is within `step` levels of `depth`. Each `n` adds `levels` levels of
/// nesting, and the depth of each source tried is at least that many.
fn near_depth(
    name: &str,
    make: impl Fn(usize) -> String,
    levels: usize,
    depth: usize,
    step: usize,
) -> String {
    let mut best = None;
    for n in 1..=depth {
        let source = make(n);
        let counted = depth_of(&source);
        assert!(
            counted >= n * levels,
            "{name}: {} levels counted as {counted}",
            n * levels
        );
        if counted > depth {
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

/// A program with a const `a::SEED` and an enum variant `Kind::SEED` whose bytes differ.
/// The crate root has `import`, and `Ping` has a PDA with the seed `SEED.as_ref()`.
fn seed_import(import: &str) -> String {
    format!(
        r#"use anchor_lang::prelude::*;
declare_id!("Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS");
#[program]
pub mod p {{
    use super::*;
    pub fn ping(_ctx: Context<Ping>) -> Result<()> {{
        Ok(())
    }}
}}
pub mod a {{
    pub const SEED: &[u8] = b"fake";
}}
pub enum Kind {{
    SEED,
}}
impl AsRef<[u8]> for Kind {{
    fn as_ref(&self) -> &[u8] {{
        b"real"
    }}
}}
{import}
#[derive(Accounts)]
pub struct Ping<'info> {{
    pub signer: Signer<'info>,
    /// CHECK: test
    #[account(seeds = [SEED.as_ref()], bump)]
    pub pda: UncheckedAccount<'info>,
}}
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
        value(for_build(true, &files, slot).await),
        Some(expected("first_program"))
    );
}

#[tokio::test]
async fn a_failed_build_gets_no_idl() {
    let (_semaphore, slot) = slot();
    let files = lib_rs(&fixture("first_program", "lib.rs"));
    assert_answer_is_no_idl(for_build(false, &files, slot).await);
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
            value(for_build(true, &files, slot).await),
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
    let idl = value(for_build(true, &first_lesson_deploy(), slot).await).unwrap();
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
    let idl = emit_value(&request("module_items", &["lib.rs", "_verify.rs"])).unwrap();
    assert_eq!(idl, expected("module_items"));
    assert_eq!(idl["events"][0]["name"], "Pinged");
    assert_eq!(idl["errors"].as_array().unwrap().len(), 2);
}

/// A lesson solution with a system program CPI, PDAs, `has_one` and an `#[error_code]`,
/// plus its harness as module `_verify`. The expected IDL is from one real `idl-build`
/// run on a crate with the same two files.
#[tokio::test]
async fn golden_vault_solution() {
    let files = request("vault_solution", &["lib.rs", "_verify.rs"]);
    let lib = fixture("vault_solution", "lib.rs");
    assert!(lib.contains("use anchor_lang::system_program::{transfer, Transfer};"));
    let (_semaphore, slot) = slot();
    let idl = value(for_build(true, &files, slot).await).unwrap();
    assert_eq!(idl, expected("vault_solution"));
    assert_eq!(idl["instructions"].as_array().unwrap().len(), 3);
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
        match emit_value(&files) {
            Ok(idl) => assert_eq!(idl, expected("first_lesson_deploy"), "{name}"),
            Err(e) => panic!("{name} should give an IDL: {e:#}"),
        }
    }
}

#[test]
fn module_files_the_emitter_does_not_read_give_no_idl() {
    let base = first_lesson_deploy();
    emit_value(&base).expect("the base request has an IDL");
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

    let cases = vec![
        (
            "#[path] on the declaration",
            lib_with("#[path = \"_verify.rs\"]\nmod _verify;\n"),
            "module `_verify` has a `#[path]` attribute",
        ),
        (
            "#[r#path] on the declaration",
            lib_with("#[r#path = \"_verify.rs\"]\nmod _verify;\n"),
            "raw identifiers",
        ),
        (
            "declaration in an inline module",
            with_file(
                lib_with(&format!("{declaration}pub mod outer {{ mod inner; }}\n")),
                "/src/outer/inner.rs",
                "",
            ),
            "module `inner` is declared in a module",
        ),
        (
            "declaration in a module file",
            with_file(
                with_file(verify_with("mod inner;\n"), "/src/_verify/inner.rs", ""),
                "/src/inner.rs",
                "",
            ),
            "module `inner` is declared in a module",
        ),
        (
            "declared file not in the request",
            without_file(base.clone(), "/src/_verify.rs"),
            "/src/_verify.rs is not in the request",
        ),
        (
            "declared file also as mod.rs",
            with_file(base.clone(), "/src/_verify/mod.rs", &verify),
            "also has /src/_verify/mod.rs",
        ),
        (
            "declared twice",
            lib_with(&format!("{declaration}{declaration}")),
            "module `_verify` is declared twice",
        ),
        (
            "one path twice in the request",
            path_twice,
            "the request has /src/_verify.rs twice",
        ),
        (
            "no /src/lib.rs",
            without_file(base.clone(), "/src/lib.rs"),
            "the request has no /src/lib.rs",
        ),
        (
            "mod lib",
            lib_with(&format!("{declaration}mod lib;\n")),
            "module `lib` is /src/lib.rs itself",
        ),
        (
            "#[program] module in a file",
            program_in_a_file,
            "`#[program]` module `first_program` is in another file",
        ),
        (
            "cfg in a module file",
            verify_with("#[cfg(test)]\npub struct A;\n"),
            "/src/_verify.rs: `cfg` and `cfg_attr` attributes",
        ),
        (
            "item macro in a module file",
            verify_with("macro_rules! m { () => {}; }\n"),
            "item macro `macro_rules!`",
        ),
        (
            "nesting over the limit in a module file",
            verify_with(&format!(
                "pub const DEEP: u64 = {}1{};\n",
                "(".repeat(MAX_NESTING_DEPTH),
                ")".repeat(MAX_NESTING_DEPTH)
            )),
            "/src/_verify.rs: nesting depth",
        ),
        (
            "parse error in a module file",
            verify_with("pub fn = 1;\n"),
            "/src/_verify.rs: expected identifier",
        ),
        (
            "declare_id! in a module file",
            verify_with("declare_id!(\"11111111111111111111111111111111\");\n"),
            "`declare_id!` must appear once",
        ),
        (
            "one name in the crate root and in a module file",
            with_file(
                base.clone(),
                "/src/lib.rs",
                &format!("{lib}pub const PING: u8 = 1;\n"),
            ),
            "two items are named `PING`",
        ),
        (
            "raw identifier in a module file",
            verify_with("pub struct r#Extra;\n"),
            "/src/_verify.rs: raw identifiers",
        ),
        (
            "import through self in a module file",
            verify_with("pub mod inner { pub const X: u8 = 1; }\npub use self::inner::X;\n"),
            "import of `X` from `self::inner` is not supported",
        ),
        (
            "use .. as in a module file",
            verify_with("use crate::Ping as Other;\n"),
            "`use Ping as Other` is not supported",
        ),
    ];
    assert_no_idl(&base, cases, emit_value);
}

// --- Depth and size caps ---

/// The first lesson plus a const whose value is `depth` levels deep. The const is not
/// in the IDL, so the IDL equals the first lesson's.
fn first_program_at_depth(depth: usize) -> String {
    let base = fixture("first_program", "lib.rs");
    let source = near_depth(
        "parens",
        |n| format!("{base}pub const DEEP: u64 = {};\n", nest("(", "1", ")", n)),
        1,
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
        value(for_build(true, &files, slot).await),
        Some(expected("first_program"))
    );
}

#[tokio::test]
async fn input_one_level_past_the_depth_limit_gets_null() {
    let source = first_program_at_depth(MAX_NESTING_DEPTH + 1);
    assert!(tokens::read(&source).is_err());
    let (_semaphore, slot) = slot();
    assert_answer_is_no_idl(for_build(true, &lib_rs(&source), slot).await);
}

type Make = fn(usize) -> String;

/// A match arm with an or-pattern, whose body starts with `text`.
fn after_or_pattern(text: &str) -> String {
    format!("pub fn f() {{ let _f = match 0u8 {{ 0 | _ => {text}0u8 }}; }}")
}

/// `n` `for` loops over a struct pattern, each in the head of the one before, with
/// `unary` before each head.
fn loops_over_a_pattern(unary: &str, n: usize) -> String {
    format!(
        "pub fn f() {{ {} }}",
        nest(&format!("for S {{}} in {unary}"), "x", " {}", n)
    )
}

/// Closures and loops, with the number of levels written out: each closure or loop is
/// one level, and each unary operator before the next one is one more.
#[test]
fn the_depth_counts_each_closure_and_loop_after_a_pattern() {
    type Nested = fn(usize, usize) -> String;
    let shapes: [(&str, Nested); 3] = [
        ("closures after an or-pattern", |n, unary| {
            let closure = format!("|_a:u8,_b:u8|{}", "&".repeat(unary));
            after_or_pattern(&closure.repeat(n))
        }),
        ("closures after a bit-or", |n, unary| {
            let closure = format!("a | |_a, _b| {}", "&".repeat(unary));
            format!("pub const X: u8 = {}1;", closure.repeat(n))
        }),
        ("loops over a struct pattern", |n, unary| {
            loops_over_a_pattern(&"-".repeat(unary), n)
        }),
    ];
    for (name, make) in shapes {
        for (n, unary) in [
            (1, 0),
            (7, 0),
            (100, 0),
            (1500, 0),
            (1, 9),
            (40, 3),
            (60, 100),
        ] {
            let source = item(make(n, unary));
            syn::parse_file(&item(make(n.min(7), unary.min(3)))).unwrap();
            let levels = n * (1 + unary);
            let counted = depth_of(&source);
            assert!(
                counted >= levels,
                "{name}: {levels} levels counted as {counted}"
            );
        }
        for (n, unary) in [(MAX_NESTING_DEPTH + 1, 0), (1, MAX_NESTING_DEPTH)] {
            let source = item(make(n, unary));
            let e = tokens::read(&source).unwrap_err();
            assert!(format!("{e:#}").contains("nesting depth"), "{name}: {e:#}");
        }
    }
}

/// Each rule of `tokens::scan`, on a few tokens whose depth is counted by hand. In a run,
/// each token is one level deeper than the token before it.
#[test]
fn each_rule_of_the_depth_count_holds() {
    let cases = [
        ("a b c", 3, "each token of a run counts"),
        ("(a b)", 3, "a group adds one level to the tokens in it"),
        ("a; b c d", 3, "`;` ends a run"),
        ("a, b c d", 3, "`,` ends a run"),
        ("a < b, c d", 6, "`,` in `<..>` ends no run"),
        ("a < b > c, d e", 6, "`,` after `<..>` ends a run"),
        ("a < b -> c, d e", 9, "the `>` of `->` closes no `<`"),
        ("a | b, c d", 6, "`,` after `|` ends no run"),
        ("a => b c d", 3, "`=>` ends a run"),
        ("a | b => c, d e f g h i", 6, "a `,` after `=>` ends a run"),
        ("{} a b c", 3, "a `{..}` before a name ends a run"),
        ("{} # b c", 3, "a `{..}` before `#` ends a run"),
        ("{} - b c", 4, "a `{..}` before an operator ends no run"),
        ("{} else b c", 4, "a `{..}` before `else` ends no run"),
        ("{} as b c", 4, "a `{..}` before `as` ends no run"),
        ("{} in b c", 4, "a `{..}` before `in` ends no run"),
        ("{} where b c", 4, "a `{..}` before `where` ends no run"),
        ("a < {} b c d", 6, "a `{..}` in `<..>` ends no run"),
        ("a | {} b c d", 6, "a `{..}` after `|` ends no run"),
    ];
    let wrong: Vec<String> = cases
        .iter()
        .map(|(source, depth, rule)| (source, depth, rule, depth_of(source)))
        .filter(|(_, depth, _, counted)| counted != *depth)
        .map(|(source, depth, rule, counted)| {
            format!("{rule}: `{source}` counts {counted}, not {depth}")
        })
        .collect();
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}

/// A fixed-seed random sequence (xorshift64).
struct Random(u64);

impl Random {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }
}

/// Puts a random sequence of forms around one expression. Each form puts the parser at
/// least one level deeper while it reads the expression inside it.
#[test]
fn the_depth_counts_each_level_of_random_expressions() {
    // `X` is the place of the expression inside the form. The first `NO_BRACKET` forms
    // have no bracket around it.
    const NO_BRACKET: usize = 13;
    const FORMS: [&str; 24] = [
        "-X",
        "!X",
        "&X",
        "*X",
        "&mut X",
        "|| X",
        "|a| X",
        "|a, b| X",
        "|a: u8, b: Vec<u8>| X",
        "a | |b| X",
        "a | |b, c| X",
        "for S {} in X {}",
        "for S { a, .. } in X { b(); }",
        "|_: &[u8], S { a, .. }: S| -> u8 { X }",
        "match x { 0 | _ => X, _ => 1 }",
        "match x { A | B if c => X, S {} => 1, _ => 2 }",
        "match x { S {} if X => 1, _ => 2 }",
        "match X { A | B => 1, _ => 2 }",
        "(X)",
        "{ let a = b < c; X }",
        "if c { X } else { 1 }",
        "if c { 1 } else if d { X } else { 2 }",
        "f::<Vec<u8>, B>(a, X)",
        "f(S { a: 1, b: X })",
    ];
    let source = |expr: &str| format!("pub fn f() -> u8 {{ {expr} }}");
    let innermost = depth_of(&source("x"));
    let mut random = Random(0x5eed_1395);
    let mut used = [0; FORMS.len()];
    for i in 0..400 {
        // Brackets, and forms of many tokens, can hide a level that is not counted. So
        // each expression has at most three forms, and every second one no bracket.
        let forms = [NO_BRACKET, FORMS.len()][i % 2];
        let picked: Vec<usize> = (0..1 + random.below(3))
            .map(|_| random.below(forms))
            .collect();
        let levels = 1 + random.below(60);
        let mut expr = "x".to_owned();
        for _ in 0..levels {
            let form = picked[random.below(picked.len())];
            used[form] += 1;
            expr = FORMS[form].replace('X', &expr);
        }
        let source = source(&expr);
        syn::parse_file(&source).unwrap_or_else(|e| panic!("{e}: {expr}"));
        let counted = depth_of(&source);
        assert!(
            counted >= innermost + levels,
            "{levels} levels counted as {counted}, from {innermost}: {expr}"
        );
    }
    assert!(used.iter().all(|n| *n >= 50), "{used:?}");
}

/// Each `=>` ends a run, so the arms of a `match` do not add up.
#[test]
fn a_long_match_with_or_patterns_still_gets_an_idl() {
    let arms: String = (0..60)
        .map(|i| {
            format!(
                "        {i} | {} => n + {i},\n        {} => {{ n }}\n",
                i + 64,
                i + 128
            )
        })
        .collect();
    let source = format!(
        "{}pub fn pick(n: u8) -> u8 {{\n    match n {{\n{arms}        _ => 0,\n    }}\n}}\n",
        fixture("first_program", "lib.rs")
    );
    syn::parse_file(&source).unwrap();
    assert_eq!(emit_json(&source).unwrap(), expected("first_program"));
}

/// Each shape is as deep as `MAX_NESTING_DEPTH` allows and runs on a thread with an
/// eighth of `EMITTER_STACK_BYTES`. A stack overflow would stop this test process.
#[test]
fn deep_shapes_at_the_limit_fit_an_eighth_of_the_emitter_stack() {
    // (name, source for n, the levels of nesting each n adds, the most depth each n adds)
    let shapes: [(&str, Make, usize, usize); 41] = [
        (
            "parens",
            |n| item(format!("pub const X: u64 = {};", nest("(", "1", ")", n))),
            1,
            1,
        ),
        (
            "brackets",
            |n| item(format!("pub const X: u64 = {};", nest("[", "1", "]", n))),
            1,
            1,
        ),
        (
            "blocks",
            |n| item(format!("pub const X: u64 = {};", nest("{", "1", "}", n))),
            1,
            1,
        ),
        (
            "mixed groups",
            |n| item(format!("pub const X: i64 = {};", nest("(-", "1", ")", n))),
            2,
            2,
        ),
        (
            "negation",
            |n| item(format!("pub const X: i64 = {}1;", "- ".repeat(n))),
            1,
            1,
        ),
        (
            "not",
            |n| item(format!("pub const X: bool = {}true;", "! ".repeat(n))),
            1,
            1,
        ),
        (
            "references",
            |n| item(format!("pub const X: u8 = {}1;", "& ".repeat(n))),
            1,
            1,
        ),
        (
            "derefs",
            |n| item(format!("pub const X: u8 = {}x;", "* ".repeat(n))),
            1,
            1,
        ),
        (
            "sums",
            |n| item(format!("pub const X: u64 = 1{};", " + 1".repeat(n))),
            1,
            2,
        ),
        (
            "casts",
            |n| item(format!("pub const X: u64 = 1{};", " as u64".repeat(n))),
            1,
            2,
        ),
        (
            "fields",
            |n| item(format!("pub const X: u64 = x{};", ".a".repeat(n))),
            1,
            2,
        ),
        (
            "method calls",
            |n| item(format!("pub const X: u64 = x{};", ".a()".repeat(n))),
            1,
            3,
        ),
        (
            "closures",
            |n| item(format!("pub const X: u64 = {}1;", "|| ".repeat(n))),
            1,
            2,
        ),
        (
            "returns",
            |n| item(format!("pub fn f() {{ {}1 }}", "return ".repeat(n))),
            1,
            1,
        ),
        (
            "assignments",
            |n| item(format!("pub fn f() {{ {}1; }}", "a = ".repeat(n))),
            1,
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
            1,
            4,
        ),
        ("modules", |n| item(nest("pub mod m { ", "", "}", n)), 1, 4),
        (
            "generic types",
            |n| item(format!("pub type T = {};", nest("Option<", "u8", ">", n))),
            1,
            3,
        ),
        (
            "reference types",
            |n| item(format!("pub type T = {}u8;", "&".repeat(n))),
            1,
            1,
        ),
        (
            "fn types",
            |n| item(format!("pub type T = {}u8;", "fn() -> ".repeat(n))),
            1,
            4,
        ),
        (
            "tuple types",
            |n| item(format!("pub type T = {};", nest("(", "u8", ",)", n))),
            1,
            2,
        ),
        (
            "array types",
            |n| item(format!("pub type T = {};", nest("[", "u8", "; 1]", n))),
            1,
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
            1,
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
            1,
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
            2,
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
            1,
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
            1,
            3,
        ),
        (
            "indexes",
            |n| item(format!("pub const X: u8 = x{};", "[0]".repeat(n))),
            1,
            1,
        ),
        (
            "try operators",
            |n| item(format!("pub fn f() {{ x{}; }}", "?".repeat(n))),
            1,
            1,
        ),
        (
            "argument type",
            |n| program(&format!(", a: {}", nest("Option<", "u8", ">", n)), "", ""),
            1,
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
            1,
            3,
        ),
        (
            "seed expression",
            |n| seed(nest("(", "b\"x\"", ")", n)),
            1,
            1,
        ),
        (
            "closures after an or-pattern",
            |n| item(after_or_pattern(&"|_a: u8, _b: u8| ".repeat(n))),
            1,
            9,
        ),
        (
            "closures and references after an or-pattern",
            |n| item(after_or_pattern(&"|_a: u8, _b: u8| &".repeat(n))),
            2,
            10,
        ),
        (
            "loops over a struct pattern",
            |n| item(loops_over_a_pattern("", n)),
            1,
            5,
        ),
        (
            "loops over a struct pattern and negations",
            |n| item(loops_over_a_pattern("-", n)),
            2,
            6,
        ),
        (
            "or-pattern match arms",
            |n| {
                item(format!(
                    "pub fn f() {{ {} }}",
                    nest("match x { 0 | 1 => ", "1", ", _ => 1 }", n)
                ))
            },
            1,
            8,
        ),
        (
            "closures after a bit-or",
            |n| item(format!("pub const X: u8 = {}1;", "a | |b, c| ".repeat(n))),
            2,
            7,
        ),
        (
            "closures with typed parameters",
            |n| {
                item(format!(
                    "pub const X: u8 = {}1;",
                    "|a: u8, b: Vec<u8>| ".repeat(n)
                ))
            },
            1,
            12,
        ),
        (
            "guards after a struct pattern",
            |n| {
                item(format!(
                    "pub fn f() {{ {} }}",
                    nest("match x { S {} if ", "y", " => 1 }", n)
                ))
            },
            1,
            8,
        ),
    ];
    for (name, make, levels, step) in shapes {
        let deep = near_depth(name, make, levels, MAX_NESTING_DEPTH, step);
        let started = Instant::now();
        let thread = std::thread::Builder::new()
            .stack_size(EMITTER_STACK_BYTES / 8)
            .spawn(move || {
                // An IDL or a refusal are both fine: the test is that the thread answers.
                let _ = emit_files(&lib_rs(&deep));
            })
            .unwrap();
        assert!(thread.join().is_ok(), "{name} panicked");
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
        "-".repeat(MAX_SOURCE_BYTES - 1024)
    );
    let e = tokens::read(&source).unwrap_err();
    assert!(format!("{e:#}").contains("nesting depth"), "{e:#}");
    let (_semaphore, slot) = slot();
    assert_answer_is_no_idl(for_build(true, &lib_rs(&source), slot).await);
}

#[tokio::test]
async fn a_flat_file_at_the_size_cap_answers_in_time() {
    let mut source = fixture("first_program", "lib.rs");
    let mut i = 0;
    while source.len() < MAX_SOURCE_BYTES - 64 {
        source.push_str(&format!("pub const C{i}: u64 = {i} + 1;\n"));
        i += 1;
    }
    let (_semaphore, slot) = slot();
    let started = Instant::now();
    assert_eq!(
        value(for_build(true, &lib_rs(&source), slot).await),
        Some(expected("first_program"))
    );
    assert!(started.elapsed() < EMITTER_TIME_LIMIT);
}

#[test]
fn a_file_at_the_byte_cap_gets_an_idl_and_one_byte_more_does_not() {
    // The crate root, then a module file.
    for path in ["/src/lib.rs", "/src/_verify.rs"] {
        let base = first_lesson_deploy();
        let source = &base.iter().find(|[p, _]| p == path).unwrap()[1];
        let of_size = |bytes: usize| {
            let padding = " ".repeat(bytes - source.len());
            with_file(base.clone(), path, &format!("{source}{padding}"))
        };
        assert_eq!(
            emit_value(&of_size(MAX_SOURCE_BYTES)).unwrap(),
            emit_value(&base).unwrap()
        );
        let e = emit_files(&of_size(MAX_SOURCE_BYTES + 1)).unwrap_err();
        let reason = format!(
            "{path}: a source of {} bytes is over the limit of {MAX_SOURCE_BYTES}",
            MAX_SOURCE_BYTES + 1
        );
        assert!(format!("{e:#}").contains(&reason), "{path}: {e:#}");
    }
}

/// How many times the stack a full file needs fits in `EMITTER_STACK_BYTES`.
const FULL_FILE_STACK_MARGIN: usize = 4;

/// Fills a file to `MAX_SOURCE_BYTES` with each shape, skips the depth check, and runs
/// the rest of the IDL step on a thread with a part of `EMITTER_STACK_BYTES`. So the
/// file size alone keeps the emitter in its stack, also for a shape that `tokens::scan`
/// counts wrong. A stack overflow stops this test process.
///
/// The margin is the one of an optimized build. `IDL_TEST_STACK_MIB` sets another
/// stack size, to measure the need.
#[test]
#[cfg_attr(
    debug_assertions,
    ignore = "measures an optimized build: cargo test --release"
)]
fn a_full_file_of_any_shape_fits_a_quarter_of_the_emitter_stack() {
    fn constant(expr: String) -> String {
        item(format!("pub const X: u8 = {expr};"))
    }
    fn function(body: String) -> String {
        item(format!("pub fn f() {{ {body} }}"))
    }
    fn alias(ty: String) -> String {
        item(format!("pub type T = {ty};"))
    }
    /// The base program with `body` in its instruction.
    fn instruction(body: String) -> String {
        program("", "", "").replace("        Ok(())\n", &format!("        {body}\n"))
    }
    // (name, source for n)
    let shapes: [(&str, Make); 51] = [
        ("references", |n| constant(format!("{}1", "&".repeat(n)))),
        ("negation", |n| constant(format!("{}1", "-".repeat(n)))),
        ("not", |n| constant(format!("{}1", "!".repeat(n)))),
        ("derefs", |n| constant(format!("{}x", "*".repeat(n)))),
        ("try operators", |n| constant(format!("x{}", "?".repeat(n)))),
        ("sums", |n| constant(format!("1{}", "+1".repeat(n)))),
        ("casts", |n| constant(format!("1{}", " as T".repeat(n)))),
        ("fields", |n| constant(format!("x{}", ".a".repeat(n)))),
        ("method calls", |n| {
            constant(format!("x{}", ".a()".repeat(n)))
        }),
        ("calls", |n| constant(format!("x{}", "()".repeat(n)))),
        ("indexes", |n| constant(format!("x{}", "[0]".repeat(n)))),
        ("ranges", |n| constant(format!("{}1", "..".repeat(n)))),
        ("parens", |n| constant(nest("(", "1", ")", n))),
        ("brackets", |n| constant(nest("[", "1", "]", n))),
        ("blocks", |n| constant(nest("{", "1", "}", n))),
        ("blocks of statements", |n| function(nest("{", "", ";}", n))),
        ("argument lists", |n| constant(nest("f(", "1", ")", n))),
        ("struct literals", |n| constant(nest("A{a:", "1", "}", n))),
        ("turbofish", |n| {
            constant(format!("f::<{}>()", nest("A<", "u8", ">", n)))
        }),
        ("closures", |n| constant(format!("{}1", "||".repeat(n)))),
        ("closure blocks", |n| constant(nest("||{", "1", "}", n))),
        ("closures after an or-pattern", |n| {
            item(after_or_pattern(&"|a,b|".repeat(n)))
        }),
        ("closures and references after an or-pattern", |n| {
            item(after_or_pattern(&"|a,b|&".repeat(n)))
        }),
        ("loops over a struct pattern", |n| {
            function(nest("for S{}in ", "x", "{}", n))
        }),
        ("loops over a struct pattern and negations", |n| {
            function(nest("for S{}in -", "x", "{}", n))
        }),
        ("loops", |n| function(nest("loop{", "", "}", n))),
        ("assignments", |n| function(format!("{}1;", "a=".repeat(n)))),
        ("returns", |n| function(format!("{}1", "return ".repeat(n)))),
        ("else if", |n| {
            function(format!("if a{{}}{}", "else if a{}".repeat(n)))
        }),
        ("if blocks", |n| function(nest("if a{", "", "}", n))),
        ("match arms", |n| function(nest("match a{_=>", "1", "}", n))),
        ("reference patterns", |n| {
            function(format!("let {}x=1;", "&".repeat(n)))
        }),
        ("paren patterns", |n| {
            function(format!("let {}=1;", nest("(", "x", ")", n)))
        }),
        ("reference types", |n| alias(format!("{}u8", "&".repeat(n)))),
        ("generic types", |n| alias(nest("A<", "u8", ">", n))),
        ("qualified types", |n| alias(nest("<", "u8", ">::A", n))),
        ("fn types", |n| alias(format!("{}u8", "fn()->".repeat(n)))),
        ("fn argument types", |n| alias(nest("fn(", "", ")", n))),
        ("paren types", |n| alias(nest("(", "u8", ")", n))),
        ("slice types", |n| alias(nest("[", "u8", "]", n))),
        ("impl types", |n| alias(nest("impl A<", "u8", ">", n))),
        ("modules", |n| item(nest("mod m{", "", "}", n))),
        ("functions", |n| item(nest("fn f(){", "", "}", n))),
        ("instruction references", |n| {
            instruction(format!("let _x = {}1; Ok(())", "&".repeat(n)))
        }),
        ("instruction blocks", |n| {
            instruction(nest("{", "Ok(())", "}", n))
        }),
        ("argument type", |n| {
            program(&format!(", a: {}", nest("A<", "u8", ">", n)), "", "")
        }),
        ("account field type", |n| {
            let data = format!(
                "#[account]\npub struct Data {{ pub x: {} }}",
                nest("A<", "u8", ">", n)
            );
            program("", "    pub data: Account<'info, Data>,", &data)
        }),
        ("argument reference types", |n| {
            program(&format!(", a: {}u8", "&".repeat(n)), "", "")
        }),
        ("account field reference types", |n| {
            let field = format!("    pub data: {}Account<'info, Data>,", "&".repeat(n));
            program("", &field, "#[account]\npub struct Data { pub x: u8 }")
        }),
        ("seed references", |n| {
            seed(format!("{}b\"x\"", "&".repeat(n)))
        }),
        ("seed parens", |n| seed(nest("(", "b\"x\"", ")", n))),
    ];
    let stack = match std::env::var("IDL_TEST_STACK_MIB") {
        Ok(mib) => mib.parse::<usize>().unwrap() * 1024 * 1024,
        Err(_) => EMITTER_STACK_BYTES / FULL_FILE_STACK_MARGIN,
    };
    for (name, make) in shapes {
        // The largest `n` that fits. Each `n` adds at least one byte.
        let (mut n, mut over) = (0, MAX_SOURCE_BYTES);
        while over - n > 1 {
            let middle = (n + over) / 2;
            match make(middle).len() > MAX_SOURCE_BYTES {
                true => over = middle,
                false => n = middle,
            }
        }
        let source = make(n);
        let started = Instant::now();
        println!("{name}: {n} times, {} bytes", source.len());
        let thread = std::thread::Builder::new()
            .stack_size(stack)
            .spawn(move || {
                // `emit_files` without `tokens::read`.
                let tokens: proc_macro2::TokenStream = source.parse().unwrap();
                let Ok(file) = syn::parse2::<syn::File>(tokens) else {
                    return;
                };
                let mut no_module_file =
                    |name: &str| -> Result<syn::File> { bail!("no module file `{name}`") };
                let _ = emitter::emit(&file, &mut no_module_file);
            })
            .unwrap();
        assert!(thread.join().is_ok(), "{name} panicked");
        println!("{name}: {:?}", started.elapsed());
    }
}

// --- Programs the emitter does not cover get `idl: null` ---

#[tokio::test]
async fn a_generic_accounts_struct_gets_null() {
    let source = program("", "", "").replace(
        "pub struct Ping<'info> {\n    pub signer: Signer<'info>,",
        "pub struct Ping<'info, T: AccountSerialize + AccountDeserialize + Owner + Clone> {\n    pub signer: Signer<'info>,\n    pub data: Account<'info, T>,",
    );
    assert!(source.contains("Account<'info, T>"));
    let e = emit_json(&source).unwrap_err();
    assert!(
        format!("{e:#}").contains("generic accounts struct `Ping`"),
        "{e:#}"
    );
    let (_semaphore, slot) = slot();
    assert_answer_is_no_idl(for_build(true, &lib_rs(&source), slot).await);
}

#[test]
fn programs_the_emitter_does_not_cover_get_no_idl() {
    let base = program("", "", "");
    emit_json(&base).expect("the base program has an IDL");
    let data = "#[account]\npub struct Data { pub x: u8 }";
    let big = "#[account(zero_copy)]\n#[derive(AnchorSerialize, AnchorDeserialize)]\npub struct Big { pub x: u64 }";
    let cases = vec![
        (
            "macro_rules!",
            program("", "", "macro_rules! m { () => {}; }"),
            "item macro `macro_rules!`",
        ),
        (
            "declare_program!",
            program("", "", "declare_program!(other);"),
            "item macro `declare_program!`",
        ),
        (
            "other item macro",
            program("", "", "m!(x);"),
            "item macro `m!`",
        ),
        (
            "cfg",
            program("", "", "#[cfg(feature = \"x\")]\npub const A: u8 = 1;"),
            "`cfg` and `cfg_attr` attributes",
        ),
        (
            "cfg_attr on a field",
            program(
                "",
                "    #[cfg_attr(feature = \"x\", account(mut))]\n    pub other: Signer<'info>,",
                "",
            ),
            "`cfg` and `cfg_attr` attributes",
        ),
        (
            "module in another file",
            program("", "", "mod state;"),
            "/src/state.rs is not in the request",
        ),
        (
            "zero-copy account",
            program(
                "",
                "    pub big: AccountLoader<'info, Big>,",
                "#[account(zero_copy)]\npub struct Big { pub x: u64 }",
            ),
            "account `big`: this account type is not supported",
        ),
        (
            "zero-copy account struct as an argument type",
            program(", b: Big", "", big),
            "zero-copy on `Big` are not supported",
        ),
        (
            "zero-copy account struct as a field type",
            program(
                ", w: Wrap",
                "",
                &format!("#[derive(AnchorSerialize, AnchorDeserialize)]\npub struct Wrap {{ pub big: Big }}\n{big}"),
            ),
            "zero-copy on `Big` are not supported",
        ),
        (
            "repr",
            program(
                ", a: P",
                "",
                "#[repr(C)]\n#[derive(AnchorSerialize, AnchorDeserialize)]\npub struct P { pub x: u8 }",
            ),
            "`repr` and zero-copy on `P`",
        ),
        (
            "discriminator from a const",
            program(
                "",
                "    pub data: Account<'info, Data>,",
                "pub const DISC: [u8; 1] = [1];\n#[account(discriminator = DISC)]\npub struct Data { pub x: u8 }",
            ),
            "a discriminator that is not a literal",
        ),
        (
            "account namespace",
            program(
                "",
                "    pub data: Account<'info, Data>,",
                "#[account(\"ns\")]\npub struct Data { pub x: u8 }",
            ),
            "an account namespace is not supported",
        ),
        (
            "type from another crate",
            program(", t: UnixTimestamp", "", ""),
            "type `UnixTimestamp` is not defined in the crate",
        ),
        (
            "type behind a path",
            program(
                ", c: crate::Config",
                "",
                "#[derive(AnchorSerialize, AnchorDeserialize)]\npub struct Config { pub x: u8 }",
            ),
            "a type path with more than one segment",
        ),
        (
            "tuple",
            program(", t: (u8, u8)", "", ""),
            "a type kind is not supported",
        ),
        (
            "reference",
            program(", t: &u8", "", ""),
            "a type kind is not supported",
        ),
        (
            "array length from a const",
            program(", a: [u8; N]", "", "pub const N: usize = 2;"),
            "an array length that is not a literal",
        ),
        (
            "type with no AnchorSerialize",
            program(
                ", c: Config",
                "",
                "#[derive(AnchorDeserialize)]\npub struct Config { pub x: u8 }",
            ),
            "type `Config` does not derive `AnchorSerialize`",
        ),
        (
            "generic type",
            program(
                ", c: Wrap<u8>",
                "",
                "#[derive(AnchorSerialize, AnchorDeserialize)]\npub struct Wrap<T> { pub x: T }",
            ),
            "generic arguments on `Wrap`",
        ),
        (
            "generic type alias",
            program(", a: Pair<u8>", "", "pub type Pair<T> = [T; 2];"),
            "generic type alias `Pair`",
        ),
        (
            "crate type with the name of a prelude item",
            program(
                ", s: Source",
                "",
                "#[derive(AnchorSerialize, AnchorDeserialize)]\npub struct Source { pub x: u8 }",
            ),
            "`Source` is the name of an `anchor_lang::prelude` item",
        ),
        (
            "crate account with the name of a prelude item",
            program(
                "",
                "    pub data: Account<'info, Rent>,",
                "#[account]\npub struct Rent { pub x: u8 }",
            ),
            "`Rent` is the name of an `anchor_lang::prelude` item",
        ),
        (
            "program other than System",
            program(
                "",
                "    pub other: Program<'info, Other>,",
                "#[derive(Clone)]\npub struct Other;\nimpl Id for Other { fn id() -> Pubkey { Pubkey::default() } }",
            ),
            "the id of program `Other` needs evaluation",
        ),
        (
            "System defined in the file",
            program(
                "",
                "    pub system_program: Program<'info, System>,",
                "#[derive(Clone)]\npub struct System;",
            ),
            "`System` may not be Anchor's",
        ),
        (
            "System behind a glob import from another crate",
            program(
                "",
                "    pub system_program: Program<'info, System>,",
                "use borsh::*;",
            ),
            "glob import `borsh::*` is not supported",
        ),
        (
            "System imported from anchor_lang::system_program",
            program(
                "",
                "    pub system_program: Program<'info, System>,",
                "use anchor_lang::system_program::System;",
            ),
            "import of `System` from `anchor_lang::system_program` is not supported",
        ),
        (
            "use .. as that names an account type",
            program(
                "",
                "    pub data: Account<'info, Counter>,",
                "mod real { use super::*; #[account] pub struct Real { pub a: u64 } }\nmod decoy { use super::*; #[account] pub struct Counter { pub b: bool, pub c: u8 } }\nuse real::Real as Counter;",
            ),
            "`use Real as Counter` is not supported",
        ),
        (
            "use .. as that names a const seed",
            program(
                "",
                "    /// CHECK: test\n    #[account(seeds = [SEED], bump)]\n    pub pda: UncheckedAccount<'info>,",
                "mod a { pub const SEED: &[u8] = b\"fake\"; }\nmod b { pub const REAL: &[u8] = b\"real\"; }\nuse b::REAL as SEED;",
            ),
            "`use REAL as SEED` is not supported",
        ),
        (
            "import of an enum variant",
            seed_import("use crate::Kind::SEED;"),
            "import of `SEED` from `crate::Kind` is not supported",
        ),
        (
            "glob import of enum variants",
            seed_import("use crate::Kind::*;"),
            "glob import `crate::Kind::*` is not supported",
        ),
        (
            "import of an enum variant through super",
            base.replace("    use super::*;\n", "    use super::*;\n    use super::Kind::SEED;\n"),
            "import of `SEED` from `super::Kind` is not supported",
        ),
        (
            "glob import of enum variants with self",
            program("", "", "pub enum Kind { A }\nuse self::Kind::*;"),
            "glob import `self::Kind::*` is not supported",
        ),
        (
            "import of a const through crate modules",
            seed_import("use crate::a::SEED;"),
            "import of `SEED` from `crate::a` is not supported",
        ),
        (
            "import of a module with self in a group",
            program(
                ", c: Cfg",
                "",
                "pub mod state { use super::*; pub mod inner { use super::*; #[derive(AnchorSerialize, AnchorDeserialize)] pub struct Cfg { pub x: u8 } } }\nuse crate::state::inner::{self, Cfg};",
            ),
            "import of `inner` from `crate::state` is not supported",
        ),
        (
            "import through super and modules",
            base.replace(
                "    use super::*;\n",
                "    use super::*;\n    use super::state::Cfg;\n",
            ),
            "import of `Cfg` from `super::state` is not supported",
        ),
        (
            "pub use chain of globs",
            program(
                "",
                "",
                "pub mod state { pub const X: u8 = 1; }\npub mod re { pub use crate::state::*; }\nuse crate::re::*;",
            ),
            "glob import `crate::state::*` is not supported",
        ),
        (
            "glob import from a crate module",
            program("", "", "pub mod state { pub const X: u8 = 1; }\npub use state::*;"),
            "glob import `state::*` is not supported",
        ),
        (
            "use .. as of an enum variant",
            program("", "", "pub enum Kind { SEED }\npub use Kind::SEED as _x;"),
            "`use SEED as _x` is not supported",
        ),
        (
            "import from a crate module with a prelude name",
            program(", e: Epoch", "", "").replace(
                "    use super::*;\n",
                "    use super::*;\n    use clock::Epoch;\n",
            ) + "pub mod a { pub mod clock {} }\npub mod c { use super::*; #[derive(AnchorSerialize, AnchorDeserialize)] pub struct Epoch { pub x: u8 } }\n",
            "import of `Epoch` from `clock` is not supported",
        ),
        (
            "import from a crate module with a prelude name through super",
            base.replace(
                "    use super::*;\n",
                "    use super::*;\n    use super::clock::Epoch;\n",
            ),
            "import of `Epoch` from `super::clock` is not supported",
        ),
        (
            "import from a crate module with a prelude name through crate",
            base.replace(
                "    use super::*;\n",
                "    use super::*;\n    use crate::clock::Epoch;\n",
            ),
            "import of `Epoch` from `crate::clock` is not supported",
        ),
        (
            "module with a prelude name",
            program("", "", "pub mod a { pub mod clock {} }"),
            "module `clock` has the name of a prelude or `declare_id!` item",
        ),
        (
            "module with an Anchor name",
            program("", "", "pub mod id {}"),
            "module `id` has the name of a prelude or `declare_id!` item",
        ),
        (
            "a module and an item with one name",
            program("", "", "pub mod m { pub mod Kind {} }\npub struct Kind;"),
            "a module and an item are both named `Kind`",
        ),
        (
            "crate type with the name of a built-in type",
            program(
                ", s: String",
                "",
                "#[derive(AnchorSerialize, AnchorDeserialize)]\npub struct String { pub x: u8 }",
            ),
            "`String` is the name of a built-in type",
        ),
        (
            "explicit import from the prelude",
            program("", "", "use anchor_lang::prelude::System;"),
            "import of `System` from `anchor_lang::prelude` is not supported",
        ),
        (
            "import of a prelude module name",
            program("", "", "use anchor_lang::system_program;"),
            "import of `system_program` from `anchor_lang` is not supported",
        ),
        (
            "import from a crate that is not a dependency",
            program("", "", "use solana_program::pubkey::Pubkey;"),
            "import of `Pubkey` from `solana_program::pubkey` is not supported",
        ),
        (
            "import of a crate with a prelude name",
            program("", "", "use borsh;"),
            "import of the crate `borsh` is not supported",
        ),
        (
            "import of a crate that is not a dependency",
            program("", "", "use solana_program;"),
            "import of the crate `solana_program` is not supported",
        ),
        (
            "const seed named `types`",
            program(
                "",
                "    #[account(seeds = [types], bump)]\n    pub pda: SystemAccount<'info>,",
                "#[allow(non_upper_case_globals)]\npub const types: &[u8] = b\"t\";",
            ),
            "a seed reads `types`, a parameter of the function in which `anchor idl build` runs seeds",
        ),
        (
            "const seed named `types` with as_ref",
            program(
                "",
                "    #[account(seeds = [types.as_ref()], bump)]\n    pub pda: SystemAccount<'info>,",
                "#[allow(non_upper_case_globals)]\npub const types: &[u8] = b\"t\";",
            ),
            "a seed reads `types`",
        ),
        (
            "const seed named `accounts` with as_ref",
            program(
                "",
                "    #[account(seeds = [accounts.as_ref()], bump)]\n    pub pda: SystemAccount<'info>,",
                "#[allow(non_upper_case_globals)]\npub const accounts: &[u8] = b\"a\";",
            ),
            "a seed reads `accounts`",
        ),
        (
            "seed from a function named `accounts`",
            program(
                "",
                "    #[account(seeds = [accounts()], bump)]\n    pub pda: SystemAccount<'info>,",
                "pub fn accounts() -> [u8; 1] {\n    [1]\n}",
            ),
            "a seed reads `accounts`",
        ),
        (
            "identifier over the length limit",
            program(&format!(", a: {}", "T".repeat(MAX_IDENT_BYTES + 1)), "", ""),
            "an identifier of 129 bytes is over the limit of 128",
        ),
        (
            "use .. as of a prelude item",
            program("", "", "use anchor_lang::prelude::Signer as S;"),
            "`use Signer as S` is not supported",
        ),
        (
            "ID imported from anchor_lang in a module",
            program(
                "",
                "",
                "pub mod m {\n    use super::*;\n    use anchor_lang::system_program::ID;\n}",
            ),
            "import of `ID` from `anchor_lang::system_program` is not supported",
        ),
        (
            "glob import from anchor_lang in a module",
            program(
                "",
                "",
                "pub mod m {\n    use anchor_lang::prelude::*;\n    use anchor_lang::system_program::*;\n}",
            ),
            "glob import `anchor_lang::system_program::*` is not supported",
        ),
        (
            "glob import from anchor_lang other than the prelude",
            program("", "", "use anchor_lang::*;"),
            "glob import `anchor_lang::*` is not supported",
        ),
        (
            "glob import with a leading ::",
            program("", "", "pub mod m {}\nuse ::m::*;"),
            "glob import `m::*` is not supported",
        ),
        (
            "import of a crate item name from another crate",
            program(
                "",
                "    pub data: Account<'info, Data>,",
                &format!("{data}\npub mod m {{ use borsh::Data; }}"),
            ),
            "import of `Data` from `borsh` is not supported",
        ),
        (
            "extern crate",
            program("", "", "extern crate borsh as anchor;"),
            "`extern crate borsh` is not supported",
        ),
        (
            "const seed with the name of a function",
            program(
                "",
                "    /// CHECK: test\n    #[account(seeds = [SEED], bump)]\n    pub pda: UncheckedAccount<'info>,",
                "pub const SEED: &[u8] = b\"s\";\npub mod m { #[allow(non_snake_case)] pub fn SEED() {} }",
            ),
            "`SEED` is the name of a const and of a function",
        ),
        (
            "raw identifier in an item name",
            program(
                "",
                "    pub data: Account<'info, Counter>,",
                "#[account]\npub struct r#Counter { pub n: u8 }",
            ),
            "raw identifiers",
        ),
        (
            "raw identifier in a field type",
            program(
                "",
                "    pub data: Account<'info, r#Counter>,",
                "#[account]\npub struct Counter { pub n: u8 }",
            ),
            "raw identifiers",
        ),
        (
            "raw identifier in a module name",
            program("", "", "pub mod r#type {}"),
            "raw identifiers",
        ),
        (
            "UncheckedAccount with no CHECK doc",
            program("", "    pub other: UncheckedAccount<'info>,", ""),
            "field `other` of `Ping` has no `/// CHECK:` doc",
        ),
        (
            "AccountInfo with no CHECK doc",
            program("", "    /// Any account.\n    pub other: AccountInfo<'info>,", ""),
            "field `other` of `Ping` has no `/// CHECK:` doc",
        ),
        (
            "address that needs evaluation",
            program(
                "",
                "    /// CHECK: test\n    #[account(address = Pubkey::default())]\n    pub other: UncheckedAccount<'info>,",
                "",
            ),
            "account `other`: `address` needs evaluation",
        ),
        (
            "address const that is not pubkey!",
            program(
                "",
                "    /// CHECK: test\n    #[account(address = OTHER)]\n    pub other: UncheckedAccount<'info>,",
                "pub const OTHER: Pubkey = Pubkey::new_from_array([0; 32]);",
            ),
            "account `other`: `address` needs evaluation",
        ),
        (
            "account type from another crate",
            program("", "    pub data: Account<'info, Mint>,", ""),
            "`Mint` is not an `#[account]` of the crate",
        ),
        (
            "LazyAccount",
            program("", "    pub data: LazyAccount<'info, Data>,", data),
            "account `data`: this account type is not supported",
        ),
        (
            "associated-token constraint",
            program(
                "",
                "    /// CHECK: test\n    #[account(associated_token::mint = signer, associated_token::authority = signer)]\n    pub ata: UncheckedAccount<'info>,",
                "",
            ),
            "associated-token constraints are not supported",
        ),
        (
            "event_cpi",
            base.replace(
                "#[derive(Accounts)]\npub struct Ping",
                "#[event_cpi]\n#[derive(Accounts)]\npub struct Ping",
            ),
            "`#[event_cpi]` on `Ping`",
        ),
        (
            "two items with one name",
            program(
                "",
                "",
                "pub mod a { pub const X: u8 = 1; }\npub mod b { pub const X: u8 = 2; }",
            ),
            "two items are named `X`",
        ),
        (
            "two error enums",
            program(
                "",
                "",
                "#[error_code]\npub enum A { X }\n#[error_code]\npub enum B { Y }",
            ),
            "more than one `#[error_code]` enum",
        ),
        (
            "no declare_id!",
            base.replace("declare_id!(\"11111111111111111111111111111111\");", ""),
            "no `declare_id!`",
        ),
        (
            "declare_id! in a module",
            program(
                "",
                "",
                "pub mod m { declare_id!(\"11111111111111111111111111111111\"); }",
            ),
            "`declare_id!` must appear once",
        ),
        (
            "declare_id! that is not an address",
            base.replace("11111111111111111111111111111111", "not-an-address"),
            "`not-an-address` is not base58",
        ),
        // `anchor idl build` writes these two as `ping` and `Full` (checked with one run).
        (
            "doc line that is a path",
            base.replace("    pub fn ping(", "    /// p::ping\n    pub fn ping("),
            "a doc line or error message is a path",
        ),
        (
            "error message that is a path",
            program(
                "",
                "",
                "#[error_code]\npub enum E {\n    #[msg(\"state::Full\")]\n    Full,\n}",
            ),
            "a doc line or error message is a path",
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
            "the discriminators of instructions",
        ),
        (
            "empty instruction discriminator",
            base.replace(
                "    pub fn ping(",
                "    #[instruction(discriminator = [])]\n    pub fn ping(",
            ),
            "instruction `ping` has an empty discriminator",
        ),
        (
            "account discriminator of zeros only",
            program(
                "",
                "    pub data: Account<'info, Data>,",
                "#[account(discriminator = [0, 0])]\npub struct Data { pub x: u8 }",
            ),
            "account `Data` has a discriminator of zeros only",
        ),
        (
            "account discriminator the zero constraint can take for another",
            program(
                "",
                "    pub data: Account<'info, Data>,\n    pub other: Account<'info, Other>,",
                "#[account(discriminator = [0, 1])]\npub struct Data { pub x: u8 }\n#[account(discriminator = [2])]\npub struct Other { pub x: u8 }",
            ),
            "the `zero` constraint can take account",
        ),
    ];
    assert_no_idl(&base, cases, |source| emit_json(source));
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
            "imports for a system program CPI",
            program(
                "",
                "    pub system_program: Program<'info, System>,",
                "use anchor_lang::system_program::{transfer, Transfer};",
            ),
        ),
        (
            "import from std and a module that imports the crate root",
            program(
                "",
                "",
                "use std::collections::BTreeMap;\npub mod helpers {\n    use crate::*;\n    pub fn size() -> usize { BTreeMap::<u8, u8>::new().len() }\n}",
            ),
        ),
        (
            "error enum named ErrorCode",
            program("", "", "#[error_code]\npub enum ErrorCode {\n    #[msg(\"Too big\")]\n    TooBig,\n}"),
        ),
        (
            "AccountInfo and UncheckedAccount with a CHECK doc",
            program(
                "",
                "    /// CHECK: any account\n    pub a: AccountInfo<'info>,\n    /// CHECK: any account\n    pub b: UncheckedAccount<'info>,",
                "",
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
            "seeds from a field named `accounts` and a module named `types`",
            program(
                "",
                "    pub accounts: Signer<'info>,\n    #[account(seeds = [accounts.key().as_ref(), types::SEED.as_ref()], bump)]\n    pub pda: SystemAccount<'info>,",
                "pub mod types {\n    pub const SEED: &[u8] = b\"s\";\n}",
            ),
        ),
    ];
    for (name, source) in cases {
        if let Err(e) = emit_json(&source) {
            panic!("{name} should give an IDL: {e:#}");
        }
    }
}

#[test]
fn an_identifier_at_the_length_limit_gets_an_idl() {
    let name = format!("T{}", "x".repeat(MAX_IDENT_BYTES - 1));
    let source = program(
        &format!(", a: {name}"),
        "",
        &format!(
            "#[derive(AnchorSerialize, AnchorDeserialize)]\npub struct {name} {{ pub x: u8 }}"
        ),
    );
    let idl = emit_json(&source).unwrap();
    assert_eq!(idl["types"][0]["name"], name.as_str());
    let longer = source.replace(&name, &format!("{name}x"));
    let e = emit_json(&longer).unwrap_err();
    assert!(
        format!("{e:#}").contains("an identifier of 129 bytes is over the limit of 128"),
        "{e:#}"
    );
}

// --- Output bounds ---

/// A program whose `Ping` holds a chain of `composites` nested composite structs:
/// `Ping { n: C1 }`, `C1 { n: C2 }`, .., and the last one holds a signer.
fn composite_chain(composites: usize) -> String {
    let mut items = String::new();
    for i in 1..composites {
        items.push_str(&format!(
            "#[derive(Accounts)]\npub struct C{i}<'info> {{ pub n: C{}<'info> }}\n",
            i + 1
        ));
    }
    items.push_str(&format!(
        "#[derive(Accounts)]\npub struct C{composites}<'info> {{ pub s: Signer<'info> }}\n"
    ));
    program("", "    pub n: C1<'info>,", &items)
}

#[test]
fn composite_nesting_at_the_bound_gets_an_idl_and_one_more_level_does_not() {
    let idl = emit_json(&composite_chain(MAX_COMPOSITE_DEPTH)).unwrap();
    let mut item = &idl["instructions"][0]["accounts"][1];
    for _ in 1..MAX_COMPOSITE_DEPTH {
        item = &item["accounts"][0];
    }
    assert_eq!(item["accounts"][0]["name"], "s");
    let e = emit_json(&composite_chain(MAX_COMPOSITE_DEPTH + 1)).unwrap_err();
    assert!(
        format!("{e:#}").contains("composite accounts nest more than 16 levels deep"),
        "{e:#}"
    );
}

/// A program whose `ping` has `1 + extra` signers in `Ping` and 31 uses of a composite
/// struct with 32 signers: `MAX_ACCOUNT_ITEMS + extra` account items.
fn program_with_items(extra: usize) -> String {
    let mut accounts = String::new();
    for i in 0..31 {
        accounts.push_str(&format!("    pub c{i}: Inner<'info>,\n"));
    }
    for i in 0..extra {
        accounts.push_str(&format!("    pub extra{i}: Signer<'info>,\n"));
    }
    let signers: String = (0..32)
        .map(|i| format!("    pub s{i}: Signer<'info>,\n"))
        .collect();
    let inner = format!("#[derive(Accounts)]\npub struct Inner<'info> {{\n{signers}}}");
    program("", &accounts, &inner)
}

#[test]
fn account_items_at_the_bound_get_an_idl_and_one_more_does_not() {
    assert_eq!(MAX_ACCOUNT_ITEMS, 1 + 31 + 31 * 32);
    assert!(emit_json(&program_with_items(0)).is_ok());
    let e = emit_json(&program_with_items(1)).unwrap_err();
    assert!(
        format!("{e:#}").contains("the IDL has more than 1024 account items"),
        "{e:#}"
    );
}

#[test]
fn types_at_the_step_bound_get_an_idl_and_one_more_step_does_not() {
    fn nest(open: &str, close: &str, steps: usize) -> String {
        format!("{}u8{}", open.repeat(steps), close.repeat(steps))
    }
    /// `type A{steps} = A{steps - 1}`, .., `type A1 = u8`, and an argument of type
    /// `A{steps}`: one step per alias.
    fn alias_chain(steps: usize) -> String {
        let aliases: String = (2..=steps)
            .map(|i| format!("pub type A{i} = A{};\n", i - 1))
            .collect();
        program(
            &format!(", a: A{steps}"),
            "",
            &format!("pub type A1 = u8;\n{aliases}"),
        )
    }
    type Make = fn(usize) -> String;
    let shapes: [(&str, Make); 4] = [
        ("Option", |n| {
            program(&format!(", a: {}", nest("Option<", ">", n)), "", "")
        }),
        ("Box", |n| {
            program(&format!(", a: {}", nest("Box<", ">", n)), "", "")
        }),
        ("array", |n| {
            program(&format!(", a: {}", nest("[", "; 1]", n)), "", "")
        }),
        ("alias", alias_chain),
    ];
    for (name, make) in shapes {
        // Arrays nest two JSON levels per step: the deepest IDL JSON the bounds allow.
        if let Err(e) = emit_json(&make(MAX_TYPE_DEPTH)) {
            panic!("{name} at the bound should give an IDL: {e:#}");
        }
        match emit_json(&make(MAX_TYPE_DEPTH + 1)) {
            Ok(_) => panic!("{name} past the bound should give no IDL"),
            Err(e) => assert!(
                format!("{e:#}").contains("a type has more than 32 steps"),
                "{name}: {e:#}"
            ),
        }
    }
}

/// A program whose IDL repeats a doc of `doc` bytes 64 times, through 64 uses of one
/// composite struct, and has an instruction doc of `extra` bytes. Each byte of `doc`
/// adds 64 bytes to the IDL, and each byte of `extra` adds one.
fn program_with_docs(doc: usize, extra: usize) -> String {
    let uses: String = (0..64)
        .map(|i| format!("    pub c{i}: Inner<'info>,\n"))
        .collect();
    let inner = format!(
        "#[derive(Accounts)]\npub struct Inner<'info> {{\n    /// {}\n    pub s: Signer<'info>,\n}}",
        "x".repeat(doc)
    );
    program("", &uses, &inner).replace(
        "    pub fn ping(",
        &format!("    /// {}\n    pub fn ping(", "y".repeat(extra)),
    )
}

#[test]
fn an_idl_at_the_size_bound_gets_through_and_one_byte_more_does_not() {
    let size = |doc, extra| {
        emit_files(&lib_rs(&program_with_docs(doc, extra)))
            .unwrap()
            .get()
            .len()
    };
    let gap = MAX_IDL_BYTES - size(1, 1);
    let (doc, extra) = (1 + gap / 64, 1 + gap % 64);
    assert_eq!(size(doc, extra), MAX_IDL_BYTES);
    let source = program_with_docs(doc, extra + 1);
    assert!(source.len() < MAX_SOURCE_BYTES);
    let e = emit_json(&source).unwrap_err();
    assert!(
        format!("{e:#}").contains("the IDL is larger than 65536 bytes"),
        "{e:#}"
    );
}

#[test]
fn repeated_docs_stop_at_the_size_bound_early() {
    // Four levels of 8 uses repeat one 8 KB doc 4096 times: a 32 MB IDL.
    let mut items = format!(
        "#[derive(Accounts)]\npub struct L0<'info> {{\n    /// {}\n    pub s: Signer<'info>,\n}}\n",
        "x".repeat(8 * 1024)
    );
    for level in 1..=4 {
        let uses: String = (0..8)
            .map(|i| format!("    pub u{i}: L{}<'info>,\n", level - 1))
            .collect();
        items.push_str(&format!(
            "#[derive(Accounts)]\npub struct L{level}<'info> {{\n{uses}}}\n"
        ));
    }
    let source = program("", "    pub top: L4<'info>,", &items);
    assert!(source.len() < MAX_SOURCE_BYTES);
    let started = Instant::now();
    let e = emit_json(&source).unwrap_err();
    assert!(started.elapsed() < EMITTER_TIME_LIMIT);
    assert!(format!("{e:#}").contains("the IDL grows past"), "{e:#}");
}

/// Each case is a source under `MAX_SOURCE_BYTES` whose IDL would be more than 5 times
/// `MAX_IDL_BYTES`, because one part repeats or expands. The count stops each one while
/// it writes.
#[test]
fn each_part_that_repeats_stops_at_the_size_bound() {
    let long_name = format!("T{}", "x".repeat(MAX_IDENT_BYTES - 1));
    let alias_uses: String = (0..1_200).map(|i| format!("a{i}:A,")).collect();
    let seed_bytes = "a".repeat(4_000);
    let one_pda = format!(
        "    /// CHECK: test\n    #[account(seeds = [{}], bump)]\n    pub pda: UncheckedAccount<'info>,",
        "SEED, ".repeat(30)
    );
    let many_pdas: String = (0..60)
        .map(|i| {
            format!("    /// CHECK: test\n    #[account(seeds = [SEED], bump)]\n    pub p{i}: UncheckedAccount<'info>,\n")
        })
        .collect();
    let cases = [
        (
            "a long type name at each use of an alias",
            program(
                ", s: S",
                "",
                &format!(
                    "#[derive(AnchorSerialize, AnchorDeserialize)]\npub struct {long_name} {{}}\npub type A = {long_name};\n#[derive(AnchorSerialize, AnchorDeserialize)]\npub struct S {{ {alias_uses} }}"
                ),
            ),
        ),
        (
            "one long const seed many times in one PDA",
            program("", &one_pda, &format!("pub const SEED: &[u8] = b\"{seed_bytes}\";")),
        ),
        (
            "one long const seed in many PDAs",
            program(
                "",
                &many_pdas,
                &format!("pub const SEED: &[u8] = b\"{seed_bytes}\";"),
            ),
        ),
    ];
    for (name, source) in cases {
        assert!(source.len() < MAX_SOURCE_BYTES, "{name}");
        let started = Instant::now();
        match emit_json(&source) {
            Ok(idl) => panic!("{name} gives an IDL of {} bytes", idl.to_string().len()),
            Err(e) => assert!(
                format!("{e:#}").contains("the IDL grows past 65536 bytes"),
                "{name}: {e:#}"
            ),
        }
        assert!(
            started.elapsed() < EMITTER_TIME_LIMIT,
            "{name} took {:?}",
            started.elapsed()
        );
    }
}

/// 1024 PDAs whose seed is a const of 8 KB. anchor-syn runs `SEED.to_vec()`, so the
/// emitter leaves each PDA out and does not read the const. `SEED.as_ref()` gives the
/// bytes of the const, so the count stops it.
#[test]
fn a_large_const_in_many_seeds_answers_in_time() {
    const FIELDS: usize = 64;
    const LEN: usize = 4_000;
    let source = |call: &str| {
        let fields: String = (0..FIELDS)
            .map(|i| {
                format!("#[account(seeds=[SEED.{call}()],bump)]pub a{i}:SystemAccount<'info>,\n")
            })
            .collect();
        let instructions: String = (0..MAX_ACCOUNT_ITEMS / FIELDS)
            .map(|i| format!("pub fn i{i}(_c:Context<Big>)->Result<()>{{Ok(())}}\n"))
            .collect();
        let bytes = "1,".repeat(LEN);
        format!(
            "use anchor_lang::prelude::*;\ndeclare_id!(\"11111111111111111111111111111111\");\n\
             #[program]\npub mod p {{\nuse super::*;\n{instructions}}}\n\
             #[derive(Accounts)]\npub struct Big<'info> {{\n{fields}}}\n\
             pub const SEED: [u8; {LEN}] = [{bytes}];\n"
        )
    };
    for call in ["to_vec", "as_ref"] {
        let source = source(call);
        assert!(source.len() < MAX_SOURCE_BYTES, "{call}");
        let started = Instant::now();
        let result = emit_json(&source);
        assert!(
            started.elapsed() < EMITTER_TIME_LIMIT,
            "{call} took {:?}",
            started.elapsed()
        );
        match (call, result) {
            ("to_vec", Ok(idl)) => {
                let accounts = &idl["instructions"][0]["accounts"];
                assert_eq!(accounts.as_array().unwrap().len(), FIELDS);
                assert!(accounts[0].get("pda").is_none(), "{accounts}");
            }
            ("as_ref", Err(e)) => assert!(
                format!("{e:#}").contains("the IDL grows past 65536 bytes"),
                "{e:#}"
            ),
            (call, result) => panic!("{call}: {:?}", result.map(|_| "an IDL")),
        }
    }
}

/// A struct with a name of `name_len` bytes, an alias `A` for it, and structs `S2` and
/// `S3` with a field of type `A` for each 8 bytes of a file. Each of the four is in a
/// module file that the crate root reads with `pub use m*::*`.
fn long_name_alias_request(name_len: usize) -> Files {
    let long = format!("L{}", "x".repeat(name_len - 1));
    let derive = "#[derive(AnchorSerialize, AnchorDeserialize)]\n";
    let lib = program(
        ", a: S2, b: S3",
        "",
        "mod m0;\nmod m1;\nmod m2;\nmod m3;\npub use m0::*;\npub use m1::*;\npub use m2::*;\npub use m3::*;",
    );
    let m0 = format!("use super::*;\n{derive}pub struct {long} {{}}\n");
    let m1 = format!("use super::*;\npub type A = {long};\n");
    let fields = |name: &str| {
        let mut file = format!("use super::*;\n{derive}pub struct {name} {{\n");
        let mut i = 0;
        while file.len() + 40 < MAX_SOURCE_BYTES {
            file.push_str(&format!("a{i}:A,"));
            i += 1;
        }
        file.push_str("}\n");
        file
    };
    vec![
        ["/src/lib.rs".into(), lib],
        ["/src/m0.rs".into(), m0],
        ["/src/m1.rs".into(), m1],
        ["/src/m2.rs".into(), fields("S2")],
        ["/src/m3.rs".into(), fields("S3")],
    ]
}

#[tokio::test]
async fn a_long_name_through_an_alias_gets_null_fast() {
    // 15,000 bytes: a name that nearly fills a file. MAX_IDENT_BYTES: the longest name
    // the token check lets through. The `pub use` globs stop it. In one file, the count
    // stops it: see `each_part_that_repeats_stops_at_the_size_bound`.
    for (name_len, reason) in [
        (
            15_000,
            "an identifier of 15000 bytes is over the limit of 128",
        ),
        (MAX_IDENT_BYTES, "glob import `m0::*` is not supported"),
    ] {
        let files = long_name_alias_request(name_len);
        assert!(files.iter().all(|[_, c]| c.len() < MAX_SOURCE_BYTES));
        let started = Instant::now();
        let e = emit_files(&files).unwrap_err();
        assert!(
            started.elapsed() < EMITTER_TIME_LIMIT,
            "{name_len}: {:?}",
            started.elapsed()
        );
        assert!(format!("{e:#}").contains(reason), "{name_len}: {e:#}");
        let (_semaphore, slot) = slot();
        assert_answer_is_no_idl(for_build(true, &files, slot).await);
    }
}

/// Each level of composite structs uses the next level twice, so the IDL doubles at
/// each level. 17 levels are 1.7 KB of source for a 20.7 MB IDL.
fn composite_tree(levels: usize) -> String {
    let mut items = String::new();
    for i in 0..levels {
        items.push_str(&format!(
            "#[derive(Accounts)]\npub struct C{i}<'info> {{ pub a: C{n}<'info>, pub b: C{n}<'info> }}\n",
            n = i + 1
        ));
    }
    items.push_str(&format!(
        "#[derive(Accounts)]\npub struct C{levels}<'info> {{ pub s: Signer<'info> }}\n"
    ));
    program("", "    pub a: C0<'info>,\n    pub b: C0<'info>,", &items)
}

#[test]
fn a_composite_tree_stops_early() {
    for (levels, reason) in [
        (17, "composite accounts nest more than"),
        // The deepest tree within MAX_COMPOSITE_DEPTH: 65536 signers.
        (
            MAX_COMPOSITE_DEPTH - 1,
            "the IDL has more than 1024 account items",
        ),
    ] {
        let source = composite_tree(levels);
        let started = Instant::now();
        let e = emit_json(&source).unwrap_err();
        assert!(
            started.elapsed() < EMITTER_TIME_LIMIT,
            "{levels} levels took {:?}",
            started.elapsed()
        );
        assert!(format!("{e:#}").contains(reason), "{levels} levels: {e:#}");
    }
}

/// The crate root and `module_files` module files, each near `MAX_SOURCE_BYTES`, filled
/// with one long chain of `shape(i)` items. The root reads each module file with
/// `pub use m*::*`. `last` ends the chain. Gives the files and the length of the chain.
fn chain_in_files(
    root: &str,
    module_files: usize,
    shape: fn(usize) -> String,
    last: fn(usize) -> String,
) -> (Files, usize) {
    let mut lib = root.to_owned();
    for m in 0..module_files {
        lib.push_str(&format!("mod m{m};\npub use m{m}::*;\n"));
    }
    let mut i = 0;
    let mut modules = vec![];
    for m in 0..module_files {
        let mut file = String::from("use super::*;\n");
        while file.len() + 100 < MAX_SOURCE_BYTES {
            file.push_str(&shape(i));
            i += 1;
        }
        modules.push([format!("/src/m{m}.rs"), file]);
    }
    while lib.len() + 200 < MAX_SOURCE_BYTES {
        lib.push_str(&shape(i));
        i += 1;
    }
    lib.push_str(&last(i));
    let mut files = vec![["/src/lib.rs".to_owned(), lib]];
    files.extend(modules);
    (files, i)
}

/// Checks that a chain in one file stops at `bound`, and a chain over five files at
/// the first `pub use` glob.
async fn assert_chain_gets_null(
    root: &str,
    shape: fn(usize) -> String,
    last: fn(usize) -> String,
    bound: &str,
) {
    for (module_files, reason) in [(0, bound), (4, "glob import `m0::*` is not supported")] {
        let (files, length) = chain_in_files(root, module_files, shape, last);
        assert!(length > 150 * files.len(), "{module_files}: {length}");
        let started = Instant::now();
        let e = emit_files(&files).unwrap_err();
        assert!(
            started.elapsed() < EMITTER_TIME_LIMIT,
            "{module_files}: {:?}",
            started.elapsed()
        );
        assert!(format!("{e:#}").contains(reason), "{module_files}: {e:#}");
        let (_semaphore, slot) = slot();
        assert_answer_is_no_idl(for_build(true, &files, slot).await);
    }
}

#[tokio::test]
async fn a_long_composite_chain_gets_null() {
    assert_chain_gets_null(
        &program("", "    pub n: C0<'info>,", ""),
        |i| {
            format!(
                "#[derive(Accounts)]pub struct C{i}<'info>{{pub n:C{}<'info>}}\n",
                i + 1
            )
        },
        |i| format!("#[derive(Accounts)]pub struct C{i}<'info>{{pub s:Signer<'info>}}\n"),
        "composite accounts nest more than",
    )
    .await;
}

#[tokio::test]
async fn a_long_alias_chain_gets_null() {
    assert_chain_gets_null(
        &program(", a: A0", "", ""),
        |i| format!("pub type A{i}=Option<A{}>;\n", i + 1),
        |i| format!("pub type A{i}=u8;\n"),
        "a type has more than 32 steps",
    )
    .await;
}

// --- Panics and the time limit ---

#[tokio::test]
async fn a_panic_in_the_emitter_gives_null_and_frees_the_slot() {
    let (semaphore, slot) = slot();
    let panics =
        |_: &Files| -> Result<Box<RawValue>> { panic!("test panic in the emitter thread") };
    let outcome = run_limited(
        Files::new(),
        panics,
        slot,
        EMITTER_STACK_BYTES,
        EMITTER_TIME_LIMIT,
    )
    .await;
    // The panic happens each time, so it is an answer and the build is cached.
    assert_answer_is_no_idl(outcome);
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
    assert_answer_is_no_idl(for_build(true, &lib_rs(source), slot).await);
}

#[tokio::test]
async fn an_emitter_past_the_time_limit_gives_no_answer_and_holds_the_slot() {
    let (semaphore, slot) = slot();
    // The emitter runs until `finish` is dropped.
    let (finish, finished) = std::sync::mpsc::channel::<()>();
    let slow = move |_: &Files| -> Result<Box<RawValue>> {
        let _ = finished.recv();
        Ok(RawValue::from_string("{}".into())?)
    };
    let time_limit = Duration::from_millis(50);
    let outcome = run_limited(Files::new(), slow, slot, EMITTER_STACK_BYTES, time_limit).await;
    // The same files can get their IDL another time, so the build is not cached.
    assert!(matches!(outcome, Outcome::NoAnswer), "{outcome:?}");
    assert!(!outcome.answered());
    // The thread runs on and still holds the build's slot.
    assert_eq!(semaphore.available_permits(), 0);
    // It gives the slot back when it ends.
    drop(finish);
    let permit = tokio::time::timeout(EMITTER_TIME_LIMIT, semaphore.acquire()).await;
    assert!(permit.unwrap().is_ok());
}

#[tokio::test]
async fn an_emitter_that_does_not_start_gives_no_answer_and_frees_the_slot() {
    let (semaphore, slot) = slot();
    let emit = |_: &Files| -> Result<Box<RawValue>> { Ok(RawValue::from_string("{}".into())?) };
    // More than the address space, so the thread cannot start.
    let stack = 1 << 48;
    let outcome = run_limited(Files::new(), emit, slot, stack, EMITTER_TIME_LIMIT).await;
    assert!(matches!(outcome, Outcome::NoAnswer), "{outcome:?}");
    assert!(!outcome.answered());
    assert_eq!(semaphore.available_permits(), 1);
}

/// The longest build and the IDL step have to fit in one request. `deploy/cloudbuild.yaml`
/// gives the request 300 s and the build 240 s of them. The time left is also for the
/// start of an instance, the copy of the template and the answer, so the IDL step takes
/// at most a tenth of it.
#[test]
fn the_time_limit_fits_in_the_request_after_the_longest_build() {
    let deploy = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/deploy/cloudbuild.yaml"
    ));
    let seconds = |before: &str| -> Duration {
        let text = deploy.split(before).nth(1).expect(before);
        let digits: String = text.chars().take_while(|c| c.is_ascii_digit()).collect();
        Duration::from_secs(digits.parse().unwrap())
    };
    let request = seconds("- '--timeout'\n      - '");
    let build = seconds("BUILD_TIMEOUT_SECS=");
    assert!(
        EMITTER_TIME_LIMIT * 10 <= request - build,
        "{EMITTER_TIME_LIMIT:?} of {request:?} - {build:?}"
    );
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

    // A path that starts with a dependency of the template names another crate.
    let dependencies = template
        .split("[dependencies]")
        .nth(1)
        .unwrap()
        .lines()
        .take_while(|l| !l.starts_with('['))
        .filter(|l| !l.starts_with('#'))
        .filter_map(|l| l.split_once(" = ").map(|(name, _)| name.replace('-', "_")))
        .collect::<Vec<_>>();
    assert!(!dependencies.is_empty());
    for name in dependencies {
        assert!(
            emitter::EXTERN_CRATES.contains(&name.as_str()),
            "{name} is not in EXTERN_CRATES"
        );
    }
}
