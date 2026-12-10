//! Writes the IDL of an Anchor 1.1.2 program from the syntax trees of its crate: the
//! crate root and the module files the root declares.
//!
//! The parsing is anchor-syn 1.1.2's own: `parser::program`, `parser::accounts` and
//! `parser::error` are the code the `#[program]`, `#[derive(Accounts)]` and
//! `#[error_code]` macros run. The rules that turn the parsed program into an IDL are
//! ported from anchor-syn's `idl` module, which `anchor idl build` compiles into a test
//! binary and runs. Where that module runs program code to get a value (a seed, an
//! address, an array length), this file reads a literal from the source instead, or
//! returns an error. `super` lists what returns an error.

use {
    super::{MAX_ACCOUNT_ITEMS, MAX_COMPOSITE_DEPTH, MAX_IDL_BYTES, MAX_TYPE_DEPTH},
    anchor_lang_idl_spec as spec,
    anchor_syn::{AccountField, AccountsStruct, Field, SeedsExpr, SysvarTy, Ty},
    anyhow::{anyhow, bail, Result},
    quote::ToTokens,
    regex::Regex,
    sha2::{Digest, Sha256},
    std::{
        collections::{BTreeMap, BTreeSet, HashMap},
        rc::Rc,
    },
    syn::{punctuated::Punctuated, Token},
};

/// `metadata.version`: the `version` of `programs/Cargo.toml`, which every build
/// compiles. `anchor idl build` reads it from `CARGO_PKG_VERSION`.
pub const PROGRAM_VERSION: &str = "0.1.0";

/// The address `anchor idl build` gets from `<System as Id>::id()`.
const SYSTEM_PROGRAM_ID: &str = "11111111111111111111111111111111";

/// Names that the emitter reads as Anchor's or as built in, wherever they are in scope.
/// An import of one of them from another crate gives no IDL.
const ANCHOR_NAMES: &[&str] = &[
    "ID",
    "id",
    "System",
    "Clock",
    "Rent",
    "EpochSchedule",
    "Fees",
    "RecentBlockhashes",
    "SlotHashes",
    "SlotHistory",
    "StakeHistory",
    "Instructions",
    "Rewards",
    "Account",
    "AccountInfo",
    "AccountLoader",
    "Context",
    "Interface",
    "InterfaceAccount",
    "LazyAccount",
    "Migration",
    "Program",
    "Signer",
    "SystemAccount",
    "Sysvar",
    "UncheckedAccount",
    "UpgradeableLoaderState",
    "Pubkey",
    "String",
    "Vec",
    "Option",
    "Box",
];

/// Type and value names that `anchor_lang::prelude` in anchor-lang 1.1.2 brings in
/// (`src/lib.rs`, `pub mod prelude`), with the names of its glob re-exports: the
/// modules of `anchor_lang::solana_program` and the items of `anchor-lang-error`. Its
/// other globs export macros only. The list leaves out the modules `error` and `event`,
/// which the prelude also brings in, so that a crate can have `mod error;`. The emitter
/// reads no path through a module, so the two names do not change an IDL.
const PRELUDE_NAMES: &[&str] = &[
    "LazyAccount",
    "IdlBuild",
    "anchor_lang",
    "Account",
    "AccountLoader",
    "Interface",
    "InterfaceAccount",
    "Migration",
    "Program",
    "Signer",
    "SystemAccount",
    "Sysvar",
    "UncheckedAccount",
    "Context",
    "CpiContext",
    "UpgradeableLoaderState",
    "System",
    "AccountDeserialize",
    "AccountSerialize",
    "Accounts",
    "AccountsClose",
    "AccountsExit",
    "AnchorDeserialize",
    "AnchorSerialize",
    "Discriminator",
    "DuplicateMutableAccountKeys",
    "Id",
    "InitSpace",
    "Key",
    "Lamports",
    "Owner",
    "Owners",
    "ProgramData",
    "Result",
    "Space",
    "ToAccountInfo",
    "ToAccountInfos",
    "ToAccountMetas",
    "next_account_info",
    "AccountInfo",
    "AccountMeta",
    "ProgramError",
    "Pubkey",
    "account_info",
    "clock",
    "feature",
    "msg",
    "entrypoint",
    "program_error",
    "program_memory",
    "program_option",
    "program_pack",
    "pubkey",
    "system_program",
    "system_instruction",
    "instruction",
    "rent",
    "program",
    "bpf_loader_upgradeable",
    "log",
    "sysvar",
    "borsh",
    "ERROR_CODE_OFFSET",
    "ComparedValues",
    "Error",
    "ErrorCode",
    "ErrorOrigin",
    "AnchorError",
    "ProgramErrorWithOrigin",
    "Source",
    "Clock",
    "Instructions",
    "StakeHistory",
    "EpochSchedule",
    "Rent",
    "Rewards",
    "SlotHashes",
    "SlotHistory",
    "SolanaSysvar",
    "thiserror",
];

/// The crates a learner's program can name without `extern crate`: the dependencies of
/// `programs/Cargo.toml` and the standard library. A path that starts with one of them
/// is from another crate, also when the crate has a module with that name.
pub const EXTERN_CRATES: &[&str] = &["anchor_lang", "borsh", "std", "core", "alloc"];

pub struct Emitted {
    /// The IDL as JSON text.
    pub json: String,
    /// One line per PDA left out of an account, with the reason.
    pub omitted_pdas: Vec<String>,
}

/// Gives the parsed file of the module that the crate root declares with `mod name;`,
/// or the reason it cannot. The argument is `name`.
pub type ModuleFile<'a> = dyn FnMut(&str) -> Result<syn::File> + 'a;

/// The IDL of the crate whose root is `root`. `module_file` gives the files of the
/// `mod name;` declarations in `root`.
pub fn emit(root: &syn::File, module_file: &mut ModuleFile) -> Result<Emitted> {
    let mut src = Source::default();
    collect(&root.items, true, &mut src, module_file)?;
    check_names(&src)?;
    Emitter::new(&src)?.run()
}

/// The items of the crate that the IDL can use, with each module's items in one table.
/// `collect` refuses two items with one name, so a bare name always means one item.
#[derive(Default)]
struct Source {
    program_id: Option<String>,
    program: Option<anchor_syn::Program>,
    accounts_structs: BTreeMap<String, AccountsStruct>,
    structs: BTreeMap<String, syn::ItemStruct>,
    enums: BTreeMap<String, syn::ItemEnum>,
    aliases: BTreeMap<String, syn::ItemType>,
    consts: BTreeMap<String, syn::Expr>,
    error_enum: Option<(syn::ItemEnum, Option<anchor_syn::ErrorArgs>)>,
    /// Names of structs, enums, unions, type aliases, consts, statics and traits.
    item_names: BTreeSet<String>,
    /// Names of functions, which share the value namespace with consts.
    fn_names: BTreeSet<String>,
    module_names: BTreeSet<String>,
    /// The names of the `mod name;` declarations read so far.
    module_files: BTreeSet<String>,
    /// Each name that a `use` imports from another crate, with its path. `check_names`
    /// reads them when all names of the crate are known.
    imports: Vec<UsePath>,
}

/// The path of a `use`, without the imported name.
struct UsePath {
    segments: Vec<String>,
    /// The name the `use` makes. Empty for a glob.
    name: String,
}

impl UsePath {
    /// The path as written, for an error message.
    fn text(&self) -> String {
        self.segments.join("::")
    }

    /// The error for an import that the emitter refuses.
    fn refused(&self) -> anyhow::Error {
        if self.segments.is_empty() {
            anyhow!("import of the crate `{}` is not supported", self.name)
        } else {
            anyhow!(
                "import of `{}` from `{}` is not supported",
                self.name,
                self.text()
            )
        }
    }
}

impl Source {
    /// True when `name` can only mean the item Anchor's prelude or `declare_id!` gives:
    /// no item or function of the crate has the name. The import allowlist keeps it
    /// from other crates.
    fn is_anchor_name(&self, name: &str) -> bool {
        !self.item_names.contains(name) && !self.fn_names.contains(name)
    }

    /// Checks a name that the IDL resolves through the crate-wide tables. A module that
    /// imports only `anchor_lang::prelude` reads the prelude's item of that name, which
    /// the emitter cannot tell from the crate's.
    fn check_crate_name(&self, name: &str) -> Result<()> {
        if PRELUDE_NAMES.contains(&name) {
            bail!("`{name}` is the name of an `anchor_lang::prelude` item");
        }
        Ok(())
    }
}

/// The checks that need every name of the crate. With the import allowlist in
/// `collect_use`, a bare name in any module means an item of the crate or a name from
/// the prelude or another crate that no item of the crate has.
fn check_names(src: &Source) -> Result<()> {
    if let Some(name) = src.module_names.intersection(&src.item_names).next() {
        bail!("a module and an item are both named `{name}`");
    }
    for import in &src.imports {
        let name = import.name.as_str();
        let taken = ANCHOR_NAMES.contains(&name)
            || PRELUDE_NAMES.contains(&name)
            || src.item_names.contains(name)
            || src.module_names.contains(name);
        if taken {
            return Err(import.refused());
        }
    }
    Ok(())
}

fn last_seg_is(path: &syn::Path, name: &str) -> bool {
    path.segments.last().is_some_and(|s| s.ident == name)
}

fn find_attr<'a>(attrs: &'a [syn::Attribute], name: &str) -> Option<&'a syn::Attribute> {
    attrs.iter().find(|a| last_seg_is(a.path(), name))
}

fn derives(attrs: &[syn::Attribute]) -> Vec<syn::Path> {
    let mut paths = vec![];
    for attr in attrs.iter().filter(|a| a.path().is_ident("derive")) {
        let _ = attr.parse_nested_meta(|m| {
            paths.push(m.path);
            Ok(())
        });
    }
    paths
}

fn has_derive(attrs: &[syn::Attribute], name: &str) -> bool {
    derives(attrs).iter().any(|p| last_seg_is(p, name))
}

/// A program id as `declare_id!` and `pubkey!` accept it: base58 of 32 bytes, written
/// the way the decoder writes it back.
fn pubkey_text(text: &str) -> Result<String> {
    let bytes = bs58::decode(text)
        .into_vec()
        .map_err(|_| anyhow!("`{text}` is not base58"))?;
    if bytes.len() != 32 || bs58::encode(&bytes).into_string() != text {
        bail!("`{text}` is not a 32-byte address");
    }
    Ok(text.to_owned())
}

fn add_name(src: &mut Source, ident: &syn::Ident) -> Result<()> {
    let name = ident.to_string();
    if name == "_" {
        return Ok(());
    }
    // A crate type with the name of a built-in type hides that type, which the emitter
    // reads without a lookup.
    if primitive(&name).is_some() || matches!(name.as_str(), "Option" | "Vec" | "Box") {
        bail!("`{name}` is the name of a built-in type");
    }
    if !src.item_names.insert(name.clone()) {
        bail!("two items are named `{name}`");
    }
    Ok(())
}

fn collect(
    items: &[syn::Item],
    is_root: bool,
    src: &mut Source,
    module_file: &mut ModuleFile,
) -> Result<()> {
    for item in items {
        match item {
            syn::Item::Macro(m) if m.mac.path.is_ident("declare_id") => {
                if !is_root || src.program_id.is_some() {
                    bail!("`declare_id!` must appear once, in the crate root");
                }
                let lit: syn::LitStr = m.mac.parse_body()?;
                src.program_id = Some(pubkey_text(&lit.value())?);
            }
            // `macro_rules!`, `declare_program!` and any other item macro can make items
            // the emitter cannot see.
            syn::Item::Macro(m) => {
                let name = m.mac.path.segments.last().map(|s| s.ident.to_string());
                bail!(
                    "item macro `{}!` is not supported",
                    name.unwrap_or_default()
                );
            }
            syn::Item::Mod(m) => {
                let name = m.ident.to_string();
                // In a module that imports the prelude, a bare `clock` means the
                // prelude's module `clock` unless that module has its own `clock`. The
                // crate-wide tables cannot tell the two apart.
                if PRELUDE_NAMES.contains(&name.as_str()) || ANCHOR_NAMES.contains(&name.as_str()) {
                    bail!("module `{name}` has the name of a prelude or `declare_id!` item");
                }
                src.module_names.insert(name);
                let Some((_, content)) = &m.content else {
                    let file = read_module_file(m, is_root, src, module_file)?;
                    collect(&file.items, false, src, module_file)?;
                    continue;
                };
                if find_attr(&m.attrs, "program").is_some() {
                    if src.program.is_some() {
                        bail!("more than one `#[program]` module");
                    }
                    src.program = Some(anchor_syn::parser::program::parse(m.clone())?);
                }
                collect(content, false, src, module_file)?;
            }
            syn::Item::Struct(s) => {
                add_name(src, &s.ident)?;
                check_safety_comments(s)?;
                if has_derive(&s.attrs, "Accounts") {
                    if find_attr(&s.attrs, "event_cpi").is_some() {
                        bail!("`#[event_cpi]` on `{}` is not supported", s.ident);
                    }
                    let parsed = anchor_syn::parser::accounts::parse(s)?;
                    src.accounts_structs.insert(s.ident.to_string(), parsed);
                } else {
                    src.structs.insert(s.ident.to_string(), s.clone());
                }
            }
            syn::Item::Enum(e) => {
                add_name(src, &e.ident)?;
                if let Some(attr) = find_attr(&e.attrs, "error_code") {
                    if src.error_enum.is_some() {
                        bail!("more than one `#[error_code]` enum");
                    }
                    let args = match &attr.meta {
                        syn::Meta::List(_) => Some(attr.parse_args::<anchor_syn::ErrorArgs>()?),
                        _ => None,
                    };
                    src.error_enum = Some((e.clone(), args));
                } else {
                    src.enums.insert(e.ident.to_string(), e.clone());
                }
            }
            syn::Item::Type(t) => {
                add_name(src, &t.ident)?;
                src.aliases.insert(t.ident.to_string(), t.clone());
            }
            syn::Item::Const(c) => {
                add_name(src, &c.ident)?;
                src.consts.insert(c.ident.to_string(), (*c.expr).clone());
            }
            syn::Item::Union(u) => add_name(src, &u.ident)?,
            syn::Item::Static(s) => add_name(src, &s.ident)?,
            syn::Item::Trait(t) => add_name(src, &t.ident)?,
            syn::Item::Fn(f) => {
                src.fn_names.insert(f.sig.ident.to_string());
            }
            syn::Item::Use(u) => {
                let mut path = UsePath {
                    segments: vec![],
                    name: String::new(),
                };
                collect_use(&u.tree, &mut path, src)?;
            }
            // `extern crate name as other;` can give a crate a name the emitter reads.
            syn::Item::ExternCrate(e) => bail!("`extern crate {}` is not supported", e.ident),
            syn::Item::Impl(_) | syn::Item::ForeignMod(_) | syn::Item::TraitAlias(_) => {}
            _ => bail!("an item kind is not supported"),
        }
    }
    Ok(())
}

/// The file of `mod name;`, which rustc reads as the content of that module.
///
/// rustc looks for the file of a declaration in the crate root at `src/name.rs` (or
/// `src/name/mod.rs`, which `module_file` refuses). It looks for the file of a
/// declaration in any other module in a folder, and in the path of a `#[path]`
/// attribute. The emitter reads neither.
fn read_module_file(
    m: &syn::ItemMod,
    is_root: bool,
    src: &mut Source,
    module_file: &mut ModuleFile,
) -> Result<syn::File> {
    let name = m.ident.to_string();
    if !is_root {
        bail!("module `{name}` is declared in a module, so its file is in a folder");
    }
    if m.attrs.iter().any(|a| a.path().is_ident("path")) {
        bail!("module `{name}` has a `#[path]` attribute");
    }
    if find_attr(&m.attrs, "program").is_some() {
        bail!("`#[program]` module `{name}` is in another file");
    }
    // A second declaration is a compile error. Refusing it also reads each file once.
    if !src.module_files.insert(name.clone()) {
        bail!("module `{name}` is declared twice");
    }
    module_file(&name)
}

/// Applies the import allowlist to a `use` and records each name it imports from
/// another crate. `path` is the path down to `tree`. The allowed forms:
/// - `use anchor_lang::prelude::*;`
/// - `use super::*;` and `use crate::*;`
/// - an import of names, with no rename, from a crate in `EXTERN_CRATES`, such as
///   `use anchor_lang::system_program::{transfer, Transfer};`. `check_names` refuses a
///   name that the prelude, Anchor or the crate also has.
///
/// Every other `use` gives no IDL.
fn collect_use(tree: &syn::UseTree, path: &mut UsePath, src: &mut Source) -> Result<()> {
    let from_other_crate = |path: &UsePath, name: &str| -> Result<UsePath> {
        let import = UsePath {
            segments: path.segments.clone(),
            name: name.to_owned(),
        };
        let root = import.segments.first().unwrap_or(&import.name);
        if !EXTERN_CRATES.contains(&root.as_str()) {
            return Err(import.refused());
        }
        Ok(import)
    };
    match tree {
        syn::UseTree::Path(p) => {
            path.segments.push(p.ident.to_string());
            collect_use(&p.tree, path, src)?;
            path.segments.pop();
        }
        // `use a::b::{self}` imports module `b` from `a`.
        syn::UseTree::Name(n) if n.ident == "self" => {
            let mut parent = UsePath {
                segments: path.segments.clone(),
                name: String::new(),
            };
            let name = parent
                .segments
                .pop()
                .ok_or_else(|| anyhow!("`use self` is not supported"))?;
            let import = from_other_crate(&parent, &name)?;
            src.imports.push(import);
        }
        syn::UseTree::Name(n) => {
            let import = from_other_crate(path, &n.ident.to_string())?;
            src.imports.push(import);
        }
        syn::UseTree::Rename(r) => {
            bail!("`use {} as {}` is not supported", r.ident, r.rename)
        }
        syn::UseTree::Glob(_) => {
            let allowed = matches!(
                path.segments.iter().map(String::as_str).collect::<Vec<_>>()[..],
                ["anchor_lang", "prelude"] | ["super"] | ["crate"]
            );
            if !allowed {
                bail!("glob import `{}::*` is not supported", path.text());
            }
        }
        syn::UseTree::Group(g) => {
            for tree in &g.items {
                collect_use(tree, path, src)?;
            }
        }
    }
    Ok(())
}

/// anchor-syn 1.1.2 `CrateContext::safety_checks`, which `anchor idl build` runs on each
/// struct of the crate: in a struct that derives `Accounts`, a field whose type is
/// `UncheckedAccount` or starts with `AccountInfo` needs an attribute string that has
/// `CHECK` in it. The conditions are anchor-syn's, as written there.
fn check_safety_comments(s: &syn::ItemStruct) -> Result<()> {
    let derives_accounts = s.attrs.iter().any(|attr| {
        attr.path().is_ident("derive")
            && attr
                .parse_args_with(Punctuated::<syn::Meta, Token![,]>::parse_terminated)
                .ok()
                .is_some_and(|args| {
                    args.iter()
                        .any(|m| matches!(m, syn::Meta::Path(p) if p.is_ident("Accounts")))
                })
    });
    if !derives_accounts {
        return Ok(());
    }
    for field in &s.fields {
        let unchecked = match &field.ty {
            syn::Type::Path(syn::TypePath {
                path: syn::Path { segments, .. },
                ..
            }) => {
                (segments.len() == 1 && segments[0].ident == "UncheckedAccount")
                    || segments[0].ident == "AccountInfo"
            }
            _ => false,
        };
        let documented = field.attrs.iter().any(|attr| {
            matches!(&attr.meta, syn::Meta::NameValue(syn::MetaNameValue {
                value: syn::Expr::Lit(syn::ExprLit { lit: syn::Lit::Str(s), .. }),
                ..
            }) if s.value().contains("CHECK"))
        });
        if unchecked && !documented {
            let name = field
                .ident
                .as_ref()
                .map(|i| i.to_string())
                .unwrap_or_default();
            bail!("field `{name}` of `{}` has no `/// CHECK:` doc", s.ident);
        }
    }
    Ok(())
}

fn discriminator(namespace: &str, name: &str) -> Vec<u8> {
    Sha256::digest(format!("{namespace}:{name}").as_bytes())[..8].to_vec()
}

/// A discriminator override as `anchor_syn::Overrides` hands it on: `&[1, 2]`, `&[7]`
/// or `b"hi"`. A const or a function call needs the program to run.
fn discriminator_bytes(expr: &syn::Expr) -> Result<Vec<u8>> {
    match expr {
        syn::Expr::Reference(r) => discriminator_bytes(&r.expr),
        syn::Expr::Array(arr) => arr.elems.iter().map(byte_literal).collect(),
        syn::Expr::Lit(syn::ExprLit {
            lit: syn::Lit::ByteStr(b),
            ..
        }) => Ok(b.value()),
        _ => bail!("a discriminator that is not a literal is not supported"),
    }
}

fn byte_literal(expr: &syn::Expr) -> Result<u8> {
    match expr {
        syn::Expr::Lit(syn::ExprLit {
            lit: syn::Lit::Int(i),
            ..
        }) => Ok(i.base10_parse::<u8>()?),
        _ => bail!("not a byte literal"),
    }
}

fn override_discriminator(overrides: &anchor_syn::Overrides) -> Result<Option<Vec<u8>>> {
    overrides
        .discriminator
        .as_ref()
        .map(|ts| discriminator_bytes(&syn::parse2(ts.clone())?))
        .transpose()
}

/// `#[account(zero_copy)]` or `#[account(zero_copy(unsafe))]`.
fn is_zero_copy_account(attr: &syn::Attribute) -> bool {
    match &attr.meta {
        syn::Meta::List(list) => matches!(
            list.tokens.clone().into_iter().next(),
            Some(proc_macro2::TokenTree::Ident(i)) if i == "zero_copy"
        ),
        _ => false,
    }
}

/// The discriminator set by `#[account(..)]`, like `anchor_attribute_account::AccountArgs`.
fn account_discriminator(attr: &syn::Attribute) -> Result<Option<Vec<u8>>> {
    let list = match &attr.meta {
        syn::Meta::Path(_) => return Ok(None),
        syn::Meta::List(list) => list,
        syn::Meta::NameValue(_) => bail!("`#[account = ..]` is not supported"),
    };
    let first = list.tokens.clone().into_iter().next();
    match first {
        None => Ok(None),
        Some(proc_macro2::TokenTree::Literal(_)) => {
            bail!("an account namespace is not supported")
        }
        Some(proc_macro2::TokenTree::Ident(i)) if i == "zero_copy" => {
            bail!("zero-copy accounts are not supported")
        }
        Some(_) => override_discriminator(&syn::parse2(list.tokens.clone())?),
    }
}

fn event_discriminator(attr: &syn::Attribute) -> Result<Option<Vec<u8>>> {
    match &attr.meta {
        syn::Meta::Path(_) => Ok(None),
        syn::Meta::List(list) => override_discriminator(&syn::parse2(list.tokens.clone())?),
        syn::Meta::NameValue(_) => bail!("`#[event = ..]` is not supported"),
    }
}

fn docs(attrs: &[syn::Attribute]) -> Vec<String> {
    anchor_syn::parser::docs::parse(attrs).unwrap_or_default()
}

/// The JSON of an IDL type node without its inner type or name.
const OPTION_JSON: &str = r#"{"option":}"#;
const VEC_JSON: &str = r#"{"vec":}"#;
const ARRAY_JSON: &str = r#"{"array":[,]}"#;
const DEFINED_JSON: &str = r#"{"defined":{"name":""}}"#;

/// The IDL type of a built-in type name: `u8`, `String`, `Pubkey`, ..
fn primitive(name: &str) -> Option<spec::IdlType> {
    use spec::IdlType as T;
    Some(match name {
        "bool" => T::Bool,
        "u8" => T::U8,
        "i8" => T::I8,
        "u16" => T::U16,
        "i16" => T::I16,
        "u32" => T::U32,
        "i32" => T::I32,
        "f32" => T::F32,
        "u64" => T::U64,
        "i64" => T::I64,
        "f64" => T::F64,
        "u128" => T::U128,
        "i128" => T::I128,
        "String" | "str" => T::String,
        "Pubkey" => T::Pubkey,
        _ => return None,
    })
}

/// The one segment of a plain type path (`Counter`, not `state::Counter`).
fn single_segment(path: &syn::TypePath) -> Option<&syn::PathSegment> {
    match path.qself {
        None if path.path.segments.len() == 1 => path.path.segments.first(),
        _ => None,
    }
}

/// anchor-syn's `the_only_segment_is`.
fn the_only_segment_is(ty: &syn::Type, name: &str) -> bool {
    match ty {
        syn::Type::Path(p) => p.path.segments.len() == 1 && p.path.segments[0].ident == name,
        _ => false,
    }
}

fn first_type_arg(seg: &syn::PathSegment) -> Result<&syn::Type> {
    match &seg.arguments {
        syn::PathArguments::AngleBracketed(ab) => ab
            .args
            .iter()
            .find_map(|a| match a {
                syn::GenericArgument::Type(t) => Some(t),
                _ => None,
            })
            .ok_or_else(|| anyhow!("`{}` needs a type argument", seg.ident)),
        _ => bail!("`{}` needs a type argument", seg.ident),
    }
}

/// What reading one seed gives.
enum Seed {
    Read(spec::IdlSeed),
    /// The seed needs the program to run, or `anchor idl build` would not read it either.
    /// The account then has no `pda`.
    Omit(String),
}

/// The names that a seed of one accounts struct can use.
struct Scope {
    /// The arguments of `#[instruction(..)]`.
    args: HashMap<String, String>,
    fields: Vec<String>,
}

struct Emitter<'a> {
    src: &'a Source,
    program: &'a anchor_syn::Program,
    program_id: String,
    used_types: BTreeSet<String>,
    used_accounts: BTreeSet<String>,
    omitted_pdas: Vec<String>,
    /// Account items written so far, for `MAX_ACCOUNT_ITEMS`.
    account_items: usize,
    /// JSON bytes written so far, for `MAX_IDL_BYTES`. `count_bytes` refuses the IDL as
    /// soon as the count passes the bound.
    ///
    /// The parts that can grow faster than the source are counted at their full JSON
    /// size before they are built:
    /// - a type node at each use, also through an alias (`idl_type_at`): a `defined`
    ///   node holds the whole name, at most `MAX_IDENT_BYTES`;
    /// - an account item at each use of its accounts struct (`accounts`): its docs, each
    ///   PDA seed (a const seed can be long) and each relation name before they are
    ///   built, the rest of the item right after;
    /// - a composite item before its inner items.
    ///
    /// Docs and error messages appear once each, but a character can take 6 bytes of
    /// JSON, so they are counted too. The other parts (names, discriminators, keys,
    /// flags) appear once per source item, at most a few times its source size, so the
    /// request caps bound them. The final check in `run` measures the whole JSON.
    written_bytes: usize,
    scopes: HashMap<String, Rc<Scope>>,
}

impl<'a> Emitter<'a> {
    fn new(src: &'a Source) -> Result<Self> {
        Ok(Self {
            src,
            program: src
                .program
                .as_ref()
                .ok_or_else(|| anyhow!("no `#[program]` module"))?,
            program_id: src
                .program_id
                .clone()
                .ok_or_else(|| anyhow!("no `declare_id!`"))?,
            used_types: BTreeSet::new(),
            used_accounts: BTreeSet::new(),
            omitted_pdas: vec![],
            account_items: 0,
            written_bytes: 0,
            scopes: HashMap::new(),
        })
    }

    /// The scope of `s`, read once per accounts struct.
    fn scope(&mut self, s: &AccountsStruct) -> Rc<Scope> {
        self.scopes
            .entry(s.ident.to_string())
            .or_insert_with(|| {
                Rc::new(Scope {
                    args: s.instruction_args().unwrap_or_default(),
                    fields: s.field_names(),
                })
            })
            .clone()
    }

    /// Counts one more account item against `MAX_ACCOUNT_ITEMS`.
    fn count_account_item(&mut self) -> Result<()> {
        self.account_items += 1;
        if self.account_items > MAX_ACCOUNT_ITEMS {
            bail!("the IDL has more than {MAX_ACCOUNT_ITEMS} account items");
        }
        Ok(())
    }

    /// `value`, after its JSON size is counted against `MAX_IDL_BYTES`.
    fn counted<V: serde::Serialize>(&mut self, value: V) -> Result<V> {
        self.count_bytes(serde_json::to_string(&value)?.len())?;
        Ok(value)
    }

    /// Counts `bytes` more JSON bytes against `MAX_IDL_BYTES`.
    fn count_bytes(&mut self, bytes: usize) -> Result<()> {
        self.written_bytes += bytes;
        if self.written_bytes > MAX_IDL_BYTES {
            bail!("the IDL grows past {MAX_IDL_BYTES} bytes");
        }
        Ok(())
    }

    fn run(mut self) -> Result<Emitted> {
        let src = self.src;
        let program = self.program;

        let mut instructions = vec![];
        for ix in &program.ixs {
            let name = ix.ident.to_string();
            let disc = match &ix.overrides {
                Some(ov) => override_discriminator(ov)?,
                None => None,
            }
            .unwrap_or_else(|| discriminator("global", &name));
            let accounts_name = ix.anchor_ident.to_string();
            src.check_crate_name(&accounts_name)?;
            let accounts_struct = src
                .accounts_structs
                .get(&accounts_name)
                .ok_or_else(|| anyhow!("accounts struct `{accounts_name}` not found"))?;
            let args = ix
                .args
                .iter()
                .map(|arg| {
                    Ok(spec::IdlField {
                        name: arg.name.to_string(),
                        docs: self.counted(docs(&arg.raw_arg.attrs))?,
                        ty: self.idl_type(&arg.raw_arg.ty)?,
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            // `anchor idl build` writes no `returns` for `()` and for types it cannot
            // read. Here any other type must be readable.
            let returns = match &ix.returns.ty {
                syn::Type::Tuple(t) if t.elems.is_empty() => None,
                ty => Some(self.idl_type(ty)?),
            };
            instructions.push(spec::IdlInstruction {
                name,
                docs: self.counted(ix.docs.clone().unwrap_or_default())?,
                discriminator: disc,
                accounts: self.accounts(accounts_struct, 0)?,
                args,
                returns,
            });
        }

        // Accounts: the `#[account]` types the instructions use, like `anchor idl build`.
        let mut accounts = vec![];
        for name in self.used_accounts.clone() {
            let attr = find_attr(&src.structs[&name].attrs, "account")
                .ok_or_else(|| anyhow!("`{name}` has no `#[account]`"))?;
            accounts.push(spec::IdlAccount {
                discriminator: account_discriminator(attr)?
                    .unwrap_or_else(|| discriminator("account", &name)),
                name: name.clone(),
            });
            self.used_types.insert(name);
        }

        // Events: every `#[event]` struct, like `anchor idl build`.
        let mut events = vec![];
        for (name, item) in &src.structs {
            if let Some(attr) = find_attr(&item.attrs, "event") {
                events.push(spec::IdlEvent {
                    name: name.clone(),
                    discriminator: event_discriminator(attr)?
                        .unwrap_or_else(|| discriminator("event", name)),
                });
                self.used_types.insert(name.clone());
            }
        }

        let mut errors = vec![];
        if let Some((item, args)) = &src.error_enum {
            let offset = match args {
                Some(a) => a.offset.base10_parse::<u32>()?,
                None => 6000,
            };
            let parsed = anchor_syn::parser::error::parse(&mut item.clone(), None)?;
            for code in parsed.codes {
                errors.push(spec::IdlErrorCode {
                    code: offset
                        .checked_add(code.id)
                        .ok_or_else(|| anyhow!("error code out of range"))?,
                    name: code.ident.to_string(),
                    msg: self.counted(code.msg)?,
                });
            }
        }

        // Types: everything the instructions, accounts and events reach.
        let mut types = BTreeMap::new();
        loop {
            let todo = self
                .used_types
                .iter()
                .filter(|n| !types.contains_key(*n))
                .cloned()
                .collect::<Vec<_>>();
            if todo.is_empty() {
                break;
            }
            for name in todo {
                let def = self.type_def(&name)?;
                types.insert(name, def);
            }
        }

        instructions.sort_by(|a, b| a.name.cmp(&b.name));
        let idl = spec::Idl {
            address: self.program_id.clone(),
            metadata: spec::IdlMetadata {
                name: program.name.to_string(),
                version: PROGRAM_VERSION.into(),
                spec: spec::IDL_SPEC.into(),
                description: None,
                repository: None,
                dependencies: vec![],
                contact: None,
                deployments: None,
            },
            docs: self.counted(program.docs.clone().unwrap_or_default())?,
            instructions,
            accounts,
            events,
            errors,
            types: types.into_values().collect(),
            // Left out on purpose: the call panel does not read `#[constant]` items.
            constants: vec![],
        };
        let json = serde_json::to_string(&idl)?;
        if json.len() > MAX_IDL_BYTES {
            bail!("the IDL is larger than {MAX_IDL_BYTES} bytes");
        }
        after_join(&idl, &json)?;
        Ok(Emitted {
            json,
            omitted_pdas: self.omitted_pdas,
        })
    }

    /// Port of anchor-syn's `idl::defined::gen_idl_type`, without generics.
    fn idl_type(&mut self, ty: &syn::Type) -> Result<spec::IdlType> {
        self.idl_type_at(ty, 0)
    }

    /// `idl_type` for a type `steps` steps into the type the IDL writes: each `Option`,
    /// `Vec`, `Box`, array and type alias above it is one step.
    fn idl_type_at(&mut self, ty: &syn::Type, steps: usize) -> Result<spec::IdlType> {
        use spec::IdlType as T;
        if steps > MAX_TYPE_DEPTH {
            bail!("a type has more than {MAX_TYPE_DEPTH} steps");
        }
        let src = self.src;
        // Each node is counted at its JSON size, without its inner type, before it is
        // built. `Box` and an alias write no node.
        Ok(match ty {
            syn::Type::Path(path) => {
                let Some(seg) = single_segment(path) else {
                    bail!("a type path with more than one segment is not supported");
                };
                let name = seg.ident.to_string();
                if let Some(leaf) = primitive(&name) {
                    self.count_bytes(serde_json::to_string(&leaf)?.len())?;
                    return Ok(leaf);
                }
                match name.as_str() {
                    "Option" => {
                        self.count_bytes(OPTION_JSON.len())?;
                        T::Option(Box::new(self.idl_type_at(first_type_arg(seg)?, steps + 1)?))
                    }
                    "Vec" => {
                        let arg = first_type_arg(seg)?;
                        // anchor-syn checks the written type, not what an alias means.
                        if the_only_segment_is(arg, "u8") {
                            self.count_bytes(serde_json::to_string(&T::Bytes)?.len())?;
                            T::Bytes
                        } else {
                            self.count_bytes(VEC_JSON.len())?;
                            T::Vec(Box::new(self.idl_type_at(arg, steps + 1)?))
                        }
                    }
                    "Box" => return self.idl_type_at(first_type_arg(seg)?, steps + 1),
                    _ if src.aliases.contains_key(&name) => {
                        src.check_crate_name(&name)?;
                        let alias = &src.aliases[&name];
                        if !alias.generics.params.is_empty() || !seg.arguments.is_none() {
                            bail!("generic type alias `{name}` is not supported");
                        }
                        return self.idl_type_at(&alias.ty, steps + 1);
                    }
                    _ if src.structs.contains_key(&name) || src.enums.contains_key(&name) => {
                        src.check_crate_name(&name)?;
                        if !seg.arguments.is_none() {
                            bail!("generic arguments on `{name}` are not supported");
                        }
                        // An identifier needs no JSON escape.
                        self.count_bytes(DEFINED_JSON.len() + name.len())?;
                        self.used_types.insert(name.clone());
                        T::Defined {
                            name,
                            generics: vec![],
                        }
                    }
                    _ => bail!("type `{name}` is not defined in the crate"),
                }
            }
            syn::Type::Array(arr) => {
                let len = match &arr.len {
                    syn::Expr::Lit(syn::ExprLit {
                        lit: syn::Lit::Int(i),
                        ..
                    }) => i.base10_parse::<usize>()?,
                    _ => bail!("an array length that is not a literal is not supported"),
                };
                self.count_bytes(ARRAY_JSON.len() + len.to_string().len())?;
                T::Array(
                    Box::new(self.idl_type_at(&arr.elem, steps + 1)?),
                    spec::IdlArrayLen::Value(len),
                )
            }
            _ => bail!("a type kind is not supported"),
        })
    }

    fn fields(&mut self, fields: &syn::Fields) -> Result<Option<spec::IdlDefinedFields>> {
        Ok(match fields {
            syn::Fields::Unit => None,
            syn::Fields::Named(named) => Some(spec::IdlDefinedFields::Named(
                named
                    .named
                    .iter()
                    .map(|f| {
                        Ok(spec::IdlField {
                            name: f
                                .ident
                                .as_ref()
                                .ok_or_else(|| anyhow!("a named field has no name"))?
                                .to_string(),
                            docs: self.counted(docs(&f.attrs))?,
                            ty: self.idl_type(&f.ty)?,
                        })
                    })
                    .collect::<Result<_>>()?,
            )),
            syn::Fields::Unnamed(unnamed) => Some(spec::IdlDefinedFields::Tuple(
                unnamed
                    .unnamed
                    .iter()
                    .map(|f| self.idl_type(&f.ty))
                    .collect::<Result<_>>()?,
            )),
        })
    }

    /// Port of anchor-syn's `gen_idl_type_def`, for the types `anchor idl build` can
    /// describe without running code: Borsh, no `repr`, no generics.
    fn type_def(&mut self, name: &str) -> Result<spec::IdlTypeDef> {
        let src = self.src;
        let (attrs, generics, ty) = if let Some(s) = src.structs.get(name) {
            let fields = self.fields(&s.fields)?;
            (&s.attrs, &s.generics, spec::IdlTypeDefTy::Struct { fields })
        } else if let Some(e) = src.enums.get(name) {
            let variants = e
                .variants
                .iter()
                .map(|v| {
                    Ok(spec::IdlEnumVariant {
                        name: v.ident.to_string(),
                        fields: self.fields(&v.fields)?,
                    })
                })
                .collect::<Result<_>>()?;
            (&e.attrs, &e.generics, spec::IdlTypeDefTy::Enum { variants })
        } else {
            bail!("type `{name}` not found");
        };
        if !generics.params.is_empty() {
            bail!("generic type `{name}` is not supported");
        }
        if attrs.iter().any(|a| {
            a.path()
                .segments
                .first()
                .is_some_and(|s| s.ident == "repr" || s.ident == "zero_copy")
        }) || find_attr(attrs, "account").is_some_and(is_zero_copy_account)
        {
            bail!("`repr` and zero-copy on `{name}` are not supported");
        }
        let derived = derives(attrs);
        if derived
            .iter()
            .any(|p| p.to_token_stream().to_string().contains("bytemuck"))
        {
            bail!("bytemuck serialization on `{name}` is not supported");
        }
        // `AnchorSerialize` is what gives a type its IDL entry; `#[account]` and
        // `#[event]` add it.
        let described = derived.iter().any(|p| last_seg_is(p, "AnchorSerialize"))
            || find_attr(attrs, "account").is_some()
            || find_attr(attrs, "event").is_some();
        if !described {
            bail!("type `{name}` does not derive `AnchorSerialize`");
        }
        Ok(spec::IdlTypeDef {
            name: name.into(),
            docs: self.counted(docs(attrs))?,
            serialization: spec::IdlSerialization::Borsh,
            repr: None,
            generics: vec![],
            ty,
        })
    }

    /// Port of anchor-syn's `gen_idl_build_impl_accounts_struct`. `depth` counts the
    /// composite structs around this one.
    fn accounts(
        &mut self,
        s: &AccountsStruct,
        depth: usize,
    ) -> Result<Vec<spec::IdlInstructionAccountItem>> {
        // A loop of composite structs also stops here.
        if depth > MAX_COMPOSITE_DEPTH {
            bail!("composite accounts nest more than {MAX_COMPOSITE_DEPTH} levels deep");
        }
        if s.generics.type_params().next().is_some() || s.generics.const_params().next().is_some() {
            bail!("generic accounts struct `{}` is not supported", s.ident);
        }
        let scope = self.scope(s);
        let mut items = vec![];
        for field in &s.fields {
            self.count_account_item()?;
            items.push(match field {
                AccountField::Field(f) => {
                    // `account` counts the docs, seeds and relations before it builds
                    // them. The rest of the item (name, flags, address) is small.
                    let before = self.written_bytes;
                    let account = self.account(f, s, &scope)?;
                    let counted = self.written_bytes - before;
                    let item = serde_json::to_string(&account)?.len();
                    self.count_bytes(item.saturating_sub(counted))?;
                    spec::IdlInstructionAccountItem::Single(account)
                }
                AccountField::CompositeField(c) => {
                    let syn::Type::Path(path) = &c.raw_field.ty else {
                        bail!("composite field `{}` is not a path", c.ident);
                    };
                    let Some(seg) = single_segment(path) else {
                        bail!("composite field `{}`: a path with more than one segment is not supported", c.ident);
                    };
                    let inner_name = seg.ident.to_string();
                    self.src.check_crate_name(&inner_name)?;
                    let inner = self
                        .src
                        .accounts_structs
                        .get(&inner_name)
                        .ok_or_else(|| anyhow!("composite accounts `{inner_name}` not found"))?;
                    let name = c.ident.to_string();
                    // `{"name":"..","accounts":[..]}` without the inner items.
                    self.count_bytes(r#"{"name":"","accounts":[]}"#.len() + name.len())?;
                    spec::IdlInstructionAccountItem::Composite(spec::IdlInstructionAccounts {
                        name,
                        accounts: self.accounts(inner, depth + 1)?,
                    })
                }
            });
        }
        Ok(items)
    }

    fn account(
        &mut self,
        f: &Field,
        s: &AccountsStruct,
        scope: &Scope,
    ) -> Result<spec::IdlInstructionAccount> {
        match &f.ty {
            Ty::Account(t) => {
                let is_loader_state = t
                    .account_type_path
                    .to_token_stream()
                    .to_string()
                    .contains("UpgradeableLoaderState");
                // anchor-syn skips this type, so it adds no account and no type.
                if !is_loader_state {
                    let name = single_segment(&t.account_type_path)
                        .filter(|seg| seg.arguments.is_none())
                        .map(|seg| seg.ident.to_string())
                        .ok_or_else(|| anyhow!("account `{}`: type path not supported", f.ident))?;
                    // `anchor idl build` lists the type when `owner() == crate::ID`:
                    // here, when it is an `#[account]` struct of the crate.
                    self.src.check_crate_name(&name)?;
                    match self.src.structs.get(&name) {
                        Some(item) if find_attr(&item.attrs, "account").is_some() => {
                            self.used_accounts.insert(name);
                        }
                        _ => bail!(
                            "account `{}`: `{name}` is not an `#[account]` of the crate",
                            f.ident
                        ),
                    }
                }
            }
            Ty::LazyAccount(_)
            | Ty::AccountLoader(_)
            | Ty::InterfaceAccount(_)
            | Ty::Migration(_) => {
                bail!("account `{}`: this account type is not supported", f.ident)
            }
            _ => {}
        }
        // A doc of the field repeats at each use of the struct: count it before the copy.
        let docs = f.docs.as_deref().unwrap_or_default();
        if !docs.is_empty() {
            self.count_bytes(serde_json::to_string(docs)?.len())?;
        }
        Ok(spec::IdlInstructionAccount {
            name: f.ident.to_string(),
            docs: docs.to_vec(),
            writable: f.constraints.is_mutable(),
            signer: matches!(f.ty, Ty::Signer) || f.constraints.is_signer(),
            optional: f.is_optional,
            address: self.address(f)?,
            pda: self.pda(f, s, scope)?,
            relations: self.relations(f, s)?,
        })
    }

    /// Port of anchor-syn's `idl::accounts::get_relations`: one entry per `has_one` on
    /// another account that names this one. Counts each name before it adds it.
    fn relations(&mut self, acc: &Field, s: &AccountsStruct) -> Result<Vec<String>> {
        let mut out = vec![];
        for field in &s.fields {
            let AccountField::Field(f) = field else {
                continue;
            };
            for c in &f.constraints.has_one {
                if let syn::Expr::Path(p) = &c.join_target {
                    if p.path
                        .segments
                        .first()
                        .is_some_and(|seg| seg.ident == acc.ident)
                    {
                        let name = f.ident.to_string();
                        // `"name"`
                        self.count_bytes(name.len() + 2)?;
                        out.push(name);
                    }
                }
            }
        }
        Ok(out)
    }

    /// Port of anchor-syn's `idl::accounts::get_address`. Where it calls `id()` or reads
    /// a const, this reads a known id or a `pubkey!` literal, or returns an error.
    fn address(&self, f: &Field) -> Result<Option<String>> {
        let known = |name: &str, id: &str| -> Result<Option<String>> {
            if !self.src.is_anchor_name(name) {
                bail!("account `{}`: `{name}` may not be Anchor's", f.ident);
            }
            Ok(Some(id.to_owned()))
        };
        match &f.ty {
            Ty::Program(p) => {
                let written = p.account_type_path.to_token_stream().to_string();
                if written.is_empty() || written == "__SolanaProgramUnitType" {
                    return Ok(None);
                }
                match single_segment(&p.account_type_path) {
                    Some(seg) if seg.ident == "System" && seg.arguments.is_none() => {
                        known("System", SYSTEM_PROGRAM_ID)
                    }
                    _ => bail!(
                        "account `{}`: the id of program `{written}` needs evaluation",
                        f.ident
                    ),
                }
            }
            Ty::Sysvar(s) => {
                let (name, id) = match s {
                    SysvarTy::Clock => ("Clock", "SysvarC1ock11111111111111111111111111111111"),
                    SysvarTy::Rent => ("Rent", "SysvarRent111111111111111111111111111111111"),
                    SysvarTy::EpochSchedule => (
                        "EpochSchedule",
                        "SysvarEpochSchedu1e111111111111111111111111",
                    ),
                    SysvarTy::Fees => ("Fees", "SysvarFees111111111111111111111111111111111"),
                    SysvarTy::RecentBlockhashes => (
                        "RecentBlockhashes",
                        "SysvarRecentB1ockHashes11111111111111111111",
                    ),
                    SysvarTy::SlotHashes => {
                        ("SlotHashes", "SysvarS1otHashes111111111111111111111111111")
                    }
                    SysvarTy::SlotHistory => {
                        ("SlotHistory", "SysvarS1otHistory11111111111111111111111111")
                    }
                    SysvarTy::StakeHistory => (
                        "StakeHistory",
                        "SysvarStakeHistory1111111111111111111111111",
                    ),
                    SysvarTy::Instructions => (
                        "Instructions",
                        "Sysvar1nstructions1111111111111111111111111",
                    ),
                    SysvarTy::Rewards => ("Rewards", "SysvarRewards111111111111111111111111111111"),
                };
                known(name, id)
            }
            _ => {
                let Some(constraint) = &f.constraints.address else {
                    return Ok(None);
                };
                let unread = || anyhow!("account `{}`: `address` needs evaluation", f.ident);
                match &constraint.address {
                    // anchor-syn reads a path whose last segment looks like a constant.
                    syn::Expr::Path(p) => {
                        let looks_const = p.path.segments.last().is_some_and(|seg| {
                            seg.ident
                                .to_string()
                                .chars()
                                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
                        });
                        if !looks_const {
                            return Ok(None);
                        }
                        if p.qself.is_some() {
                            return Err(unread());
                        }
                        let segs = p
                            .path
                            .segments
                            .iter()
                            .map(|s| s.ident.to_string())
                            .collect::<Vec<_>>();
                        match segs.iter().map(String::as_str).collect::<Vec<_>>()[..] {
                            ["ID"] | ["crate", "ID"] if p.path.leading_colon.is_none() => {
                                known("ID", &self.program_id)
                            }
                            [name] if p.path.leading_colon.is_none() => self
                                .crate_const(name)?
                                .and_then(pubkey_macro)
                                .map(Some)
                                .ok_or_else(unread),
                            _ => Err(unread()),
                        }
                    }
                    // anchor-syn reads a call with no arguments, e.g. `crate::id()`.
                    syn::Expr::Call(c) if c.args.is_empty() => match &*c.func {
                        syn::Expr::Path(p)
                            if p.qself.is_none()
                                && p.path.leading_colon.is_none()
                                && (p.path.is_ident("id")
                                    || (p.path.segments.len() == 2
                                        && p.path.segments[0].ident == "crate"
                                        && p.path.segments[1].ident == "id")) =>
                        {
                            known("id", &self.program_id)
                        }
                        _ => Err(unread()),
                    },
                    _ => Ok(None),
                }
            }
        }
    }

    /// Port of anchor-syn's `idl::accounts::get_pda`. A seed that needs evaluation
    /// leaves the PDA out of the account.
    fn pda(
        &mut self,
        f: &Field,
        s: &AccountsStruct,
        scope: &Scope,
    ) -> Result<Option<spec::IdlPda>> {
        let Some(group) = &f.constraints.seeds else {
            // anchor-syn derives a PDA from associated-token constraints.
            let ata = f.constraints.associated_token.is_some()
                || f.constraints.init.as_ref().is_some_and(|init| {
                    matches!(init.kind, anchor_syn::InitKind::AssociatedToken { .. })
                });
            if ata {
                bail!(
                    "account `{}`: associated-token constraints are not supported",
                    f.ident
                );
            }
            return Ok(None);
        };
        let mut seeds = vec![];
        let mut omitted = None;
        match &group.seeds {
            SeedsExpr::List(list) => {
                for expr in list {
                    match self.seed(expr, s, scope)? {
                        // A seed can be a long const, and it repeats at each use of the
                        // struct: count it before it joins the PDA.
                        Seed::Read(seed) => {
                            self.count_bytes(serde_json::to_string(&seed)?.len())?;
                            seeds.push(seed);
                        }
                        Seed::Omit(why) => {
                            omitted = Some(why);
                            break;
                        }
                    }
                }
            }
            SeedsExpr::Expr(_) => omitted = Some("seeds that are not a list".into()),
        }
        let program = match (&omitted, &group.program_seed) {
            (None, Some(expr)) => match self.seed(expr, s, scope)? {
                Seed::Read(seed) => {
                    self.count_bytes(serde_json::to_string(&seed)?.len())?;
                    Some(seed)
                }
                Seed::Omit(why) => {
                    omitted = Some(why);
                    None
                }
            },
            _ => None,
        };
        if let Some(why) = omitted {
            self.omitted_pdas
                .push(format!("account `{}`: PDA left out: {why}", f.ident));
            return Ok(None);
        }
        Ok(Some(spec::IdlPda { seeds, program }))
    }

    /// Port of anchor-syn's `idl::accounts::parse_seed`, on the syntax tree.
    fn seed(&self, expr: &syn::Expr, s: &AccountsStruct, scope: &Scope) -> Result<Seed> {
        let needs_evaluation = || Seed::Omit("a seed needs evaluation".into());
        Ok(match expr {
            syn::Expr::Reference(r) => self.seed(&r.expr, s, scope)?,
            syn::Expr::Lit(l) => match &l.lit {
                syn::Lit::ByteStr(b) => const_seed(b.value()),
                syn::Lit::Str(st) => const_seed(st.value().into_bytes()),
                _ => needs_evaluation(),
            },
            syn::Expr::Path(p) => match p.path.get_ident().map(|i| i.to_string()) {
                Some(name) if scope.args.contains_key(&name) => {
                    Seed::Read(spec::IdlSeed::Arg(spec::IdlSeedArg { path: name }))
                }
                Some(name) if scope.fields.contains(&name) => {
                    Seed::Read(spec::IdlSeed::Account(spec::IdlSeedAccount {
                        path: name,
                        account: None,
                    }))
                }
                Some(name) => {
                    check_seed_names(expr)?;
                    match self.const_bytes(&name)? {
                        Some(bytes) => const_seed(bytes),
                        None => needs_evaluation(),
                    }
                }
                None => needs_evaluation(),
            },
            // anchor-syn runs a call with no arguments, such as `System::id()`.
            syn::Expr::Call(c) if c.args.is_empty() => {
                check_seed_names(expr)?;
                needs_evaluation()
            }
            syn::Expr::MethodCall(_) => self.method_seed(expr, s, scope)?,
            _ => needs_evaluation(),
        })
    }

    /// A seed such as `user.key().as_ref()`, `id.to_le_bytes()` or `vault.owner.as_ref()`.
    ///
    /// anchor-syn reads it from the printed tokens: the name is the text before the
    /// first `.`, and the path adds the fields up to the first `()`. A single field
    /// named `key` is dropped from the path.
    fn method_seed(&self, expr: &syn::Expr, s: &AccountsStruct, scope: &Scope) -> Result<Seed> {
        // anchor-syn runs each seed here that is not an argument or a field.
        let needs_evaluation = || {
            check_seed_names(expr)?;
            Ok(Seed::Omit("a seed needs evaluation".into()))
        };
        let mut chain = vec![];
        let mut cur = expr;
        let base = loop {
            match cur {
                syn::Expr::MethodCall(m) => {
                    if !m.args.is_empty() || m.turbofish.is_some() {
                        return needs_evaluation();
                    }
                    chain.push((m.method.to_string(), true));
                    cur = &m.receiver;
                }
                syn::Expr::Field(f) => {
                    chain.push((f.member.to_token_stream().to_string(), false));
                    cur = &f.base;
                }
                other => break other,
            }
        };
        chain.reverse();
        let mut subfields = chain
            .iter()
            .take_while(|(_, is_call)| !is_call)
            .map(|(name, _)| name.clone())
            .collect::<Vec<_>>();
        if subfields.len() == 1 && subfields[0] == "key" {
            subfields.clear();
        }
        let only_byte_views = chain
            .iter()
            .all(|(name, is_call)| *is_call && matches!(name.as_str(), "as_ref" | "as_bytes"));

        match base {
            syn::Expr::Path(p) => {
                let Some(name) = p.path.get_ident().map(|i| i.to_string()) else {
                    return needs_evaluation();
                };
                let path = if subfields.is_empty() {
                    name.clone()
                } else {
                    format!("{name}.{}", subfields.join("."))
                };
                if scope.args.contains_key(&name) {
                    return Ok(Seed::Read(spec::IdlSeed::Arg(spec::IdlSeedArg { path })));
                }
                if let Some(field) = s.fields.iter().find(|f| field_ident(f) == name) {
                    let account = field.ty_name().filter(|_| !subfields.is_empty());
                    return Ok(Seed::Read(spec::IdlSeed::Account(spec::IdlSeedAccount {
                        path,
                        account,
                    })));
                }
                // anchor-syn runs the expression. Read it only when it gives the bytes
                // of a const of the crate. Check the calls first, so no bytes are read
                // for a seed that is left out.
                if !only_byte_views {
                    return needs_evaluation();
                }
                check_seed_names(expr)?;
                match self.const_bytes(&name)? {
                    Some(bytes) => Ok(const_seed(bytes)),
                    None => needs_evaluation(),
                }
            }
            // anchor-syn takes the literal's text between the quotes. That text equals
            // the value when it has no escape and no `.`.
            syn::Expr::Lit(l) => {
                let text = l.lit.to_token_stream().to_string();
                let plain = !text.contains(['\\', '.'])
                    && (text.starts_with('"') || text.starts_with("b\""))
                    && text.ends_with('"');
                match &l.lit {
                    syn::Lit::ByteStr(b) if plain => Ok(const_seed(b.value())),
                    syn::Lit::Str(st) if plain => Ok(const_seed(st.value().into_bytes())),
                    _ => needs_evaluation(),
                }
            }
            _ => needs_evaluation(),
        }
    }

    /// The value of the crate's `const name`, if there is one.
    fn crate_const(&self, name: &str) -> Result<Option<&'a syn::Expr>> {
        let Some(expr) = self.src.consts.get(name) else {
            return Ok(None);
        };
        self.src.check_crate_name(name)?;
        // Consts and functions share one namespace. In a module that sees only the
        // function, the name means the function.
        if self.src.fn_names.contains(name) {
            bail!("`{name}` is the name of a const and of a function");
        }
        Ok(Some(expr))
    }

    /// The bytes of a `const` of the crate whose value is a literal: `b"note"`,
    /// `"note"` or `[1, 2]`.
    fn const_bytes(&self, name: &str) -> Result<Option<Vec<u8>>> {
        fn literal(expr: &syn::Expr) -> Option<Vec<u8>> {
            match expr {
                syn::Expr::Reference(r) => literal(&r.expr),
                syn::Expr::Lit(syn::ExprLit { lit, .. }) => match lit {
                    syn::Lit::ByteStr(b) => Some(b.value()),
                    syn::Lit::Str(s) => Some(s.value().into_bytes()),
                    _ => None,
                },
                syn::Expr::Array(arr) => arr.elems.iter().map(|e| byte_literal(e).ok()).collect(),
                _ => None,
            }
        }
        Ok(self.crate_const(name)?.and_then(literal))
    }
}

/// anchor-syn runs a seed that is not an argument or a field inside
/// `__anchor_private_gen_idl_accounts(accounts, types)` (anchor-syn 1.1.2
/// `idl/accounts.rs`). There a bare `accounts` or `types` means the function's
/// parameter, so `anchor idl build` writes no IDL. A name after `.`, `::` or `'`, or
/// before `:` or `!`, is a field, a path segment, a label or a macro, not the parameter.
fn check_seed_names(expr: &syn::Expr) -> Result<()> {
    use proc_macro2::{TokenStream, TokenTree};
    fn find(tokens: TokenStream) -> Option<String> {
        let tokens: Vec<TokenTree> = tokens.into_iter().collect();
        let punct = |i: Option<usize>| match i.and_then(|i| tokens.get(i)) {
            Some(TokenTree::Punct(p)) => Some(p.as_char()),
            _ => None,
        };
        for (i, token) in tokens.iter().enumerate() {
            match token {
                TokenTree::Group(g) => {
                    if let Some(name) = find(g.stream()) {
                        return Some(name);
                    }
                }
                TokenTree::Ident(ident) if ident == "accounts" || ident == "types" => {
                    let after = matches!(punct(i.checked_sub(1)), Some('.' | ':' | '\''));
                    let before = matches!(punct(Some(i + 1)), Some(':' | '!'));
                    if !after && !before {
                        return Some(ident.to_string());
                    }
                }
                _ => {}
            }
        }
        None
    }
    match find(expr.to_token_stream()) {
        Some(name) => bail!(
            "a seed reads `{name}`, a parameter of the function in which `anchor idl build` runs seeds"
        ),
        None => Ok(()),
    }
}

/// The steps `anchor idl build` runs on the IDL after it joins the parts: anchor-lang-idl
/// 0.1.4 `convert_module_paths`, then `verify`. `json` is `idl` serialized.
fn after_join(idl: &spec::Idl, json: &str) -> Result<()> {
    // `convert_module_paths` writes each JSON string that is a whole path (`a::b::Name`)
    // as `Name`, unless another path ends in `Name`. In its input, each type has its full
    // path as its name, which the emitter does not know. The emitter's own names never
    // have `::`, so a match is a doc line or an error message.
    if Regex::new(r#""(\w+::)+(\w+)""#)?.is_match(json) {
        bail!("a doc line or error message is a path, which `anchor idl build` rewrites");
    }
    verify(idl)
}

/// anchor-lang-idl 0.1.4 `verify`. When it fails, `anchor idl build` writes no IDL.
fn verify(idl: &spec::Idl) -> Result<()> {
    let accounts: Vec<(&str, &[u8])> = idl
        .accounts
        .iter()
        .map(|a| (a.name.as_str(), a.discriminator.as_slice()))
        .collect();
    let events: Vec<(&str, &[u8])> = idl
        .events
        .iter()
        .map(|e| (e.name.as_str(), e.discriminator.as_slice()))
        .collect();
    let instructions: Vec<(&str, &[u8])> = idl
        .instructions
        .iter()
        .map(|i| (i.name.as_str(), i.discriminator.as_slice()))
        .collect();
    let kinds = [
        ("account", &accounts),
        ("event", &events),
        ("instruction", &instructions),
    ];
    for (kind, items) in kinds {
        if let Some((name, _)) = items.iter().find(|(_, disc)| disc.is_empty()) {
            bail!("{kind} `{name}` has an empty discriminator");
        }
    }
    for (kind, items) in kinds {
        for (outer, outer_disc) in items {
            let inner = items
                .iter()
                .find(|(inner, inner_disc)| inner != outer && outer_disc.starts_with(inner_disc));
            if let Some((inner, _)) = inner {
                bail!("the discriminators of {kind}s `{outer}` and `{inner}` are ambiguous");
            }
        }
    }
    if let Some((name, _)) = accounts
        .iter()
        .find(|(_, disc)| disc.iter().all(|b| *b == 0))
    {
        bail!("account `{name}` has a discriminator of zeros only");
    }
    // The `zero` constraint checks that the first bytes of an account are zero.
    for (name, disc) in &accounts {
        let zeros = disc.iter().take_while(|b| **b == 0).count();
        if let Some((other, _)) = accounts.iter().find(|(_, d)| d.len() <= zeros) {
            bail!("the `zero` constraint can take account `{name}` for `{other}`");
        }
    }
    Ok(())
}

fn const_seed(value: Vec<u8>) -> Seed {
    Seed::Read(spec::IdlSeed::Const(spec::IdlSeedConst { value }))
}

/// The address in `const X: Pubkey = pubkey!("...")`.
fn pubkey_macro(expr: &syn::Expr) -> Option<String> {
    match expr {
        syn::Expr::Macro(m) if last_seg_is(&m.mac.path, "pubkey") => m
            .mac
            .parse_body::<syn::LitStr>()
            .ok()
            .and_then(|l| pubkey_text(&l.value()).ok()),
        _ => None,
    }
}

fn field_ident(f: &AccountField) -> String {
    match f {
        AccountField::Field(f) => f.ident.to_string(),
        AccountField::CompositeField(c) => c.ident.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The sizes the emitter counts for type nodes and composite items are the sizes
    /// `serde_json` writes.
    #[test]
    fn counted_sizes_match_the_json() {
        use spec::IdlType as T;
        fn json<V: serde::Serialize>(value: &V) -> usize {
            serde_json::to_string(value).unwrap().len()
        }
        let u8_len = json(&T::U8);
        assert_eq!(
            json(&T::Option(Box::new(T::U8))),
            OPTION_JSON.len() + u8_len
        );
        assert_eq!(json(&T::Vec(Box::new(T::U8))), VEC_JSON.len() + u8_len);
        assert_eq!(
            json(&T::Array(Box::new(T::U8), spec::IdlArrayLen::Value(32))),
            ARRAY_JSON.len() + "32".len() + u8_len
        );
        let defined = T::Defined {
            name: "Config".into(),
            generics: vec![],
        };
        assert_eq!(json(&defined), DEFINED_JSON.len() + "Config".len());
        let composite = spec::IdlInstructionAccountItem::Composite(spec::IdlInstructionAccounts {
            name: "inner".into(),
            accounts: vec![],
        });
        assert_eq!(
            json(&composite),
            r#"{"name":"","accounts":[]}"#.len() + "inner".len()
        );
    }
}
