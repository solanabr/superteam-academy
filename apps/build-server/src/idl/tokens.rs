//! The checks on the tokens of each source file that run before the parser.
//!
//! syn parses by recursion and has no depth limit, and a stack overflow stops the whole
//! server process, not only the thread. `scan` measures how deep syn, anchor-syn and the
//! emitter can recurse on the tokens, without recursion of its own, and `read` refuses
//! input deeper than `MAX_NESTING_DEPTH`. proc-macro2 tokenizes and drops token trees
//! without recursion.

use super::{MAX_IDENT_BYTES, MAX_NESTING_DEPTH};
use anyhow::{anyhow, bail, Result};
use proc_macro2::{Delimiter, Spacing, TokenStream, TokenTree};

/// The tokens of `source`, or the reason the IDL step refuses it.
pub fn read(source: &str) -> Result<TokenStream> {
    let text = source.strip_prefix('\u{feff}').unwrap_or(source);
    if let Some(rest) = text.strip_prefix("#!") {
        if !rest.trim_start().starts_with('[') {
            bail!("a shebang line is not supported");
        }
    }
    let tokens: TokenStream = text
        .parse()
        .map_err(|_| anyhow!("the source does not tokenize"))?;
    let scan = scan(&tokens);
    if scan.depth > MAX_NESTING_DEPTH {
        bail!(
            "nesting depth {} is over the limit of {MAX_NESTING_DEPTH}",
            scan.depth
        );
    }
    if scan.cfg_attribute {
        bail!("`cfg` and `cfg_attr` attributes are not supported");
    }
    // `anchor idl build` names a type by its full path. Its path rewrite does not match
    // a path with `r#`, so the IDL would keep the full path where the emitter writes the
    // name.
    if scan.raw_identifier {
        bail!("raw identifiers (`r#name`) are not supported");
    }
    if scan.longest_identifier > MAX_IDENT_BYTES {
        bail!(
            "an identifier of {} bytes is over the limit of {MAX_IDENT_BYTES}",
            scan.longest_identifier
        );
    }
    Ok(tokens)
}

pub struct Scan {
    /// The largest nesting depth of a token.
    pub depth: usize,
    /// An attribute names `cfg` or `cfg_attr`.
    pub cfg_attribute: bool,
    /// A name is a raw identifier, such as `r#type`.
    pub raw_identifier: bool,
    /// The length in bytes of the longest identifier.
    pub longest_identifier: usize,
}

/// One bracket group, or the whole file, while `scan` reads it.
struct Level {
    trees: Vec<TokenTree>,
    next: usize,
    /// The depth of the group token around this level.
    base: usize,
    /// Tokens read since the run started.
    run: usize,
    /// `<` minus `>` since the run started.
    angle: usize,
    /// `|` since the run started.
    pipes: usize,
}

impl Level {
    fn new(stream: TokenStream, base: usize) -> Self {
        Self {
            trees: stream.into_iter().collect(),
            next: 0,
            base,
            run: 0,
            angle: 0,
            pipes: 0,
        }
    }
}

/// Measures the nesting depth of every token, with a stack in place of recursion.
///
/// The parser goes one level deeper for each bracket pair. It can also go one level
/// deeper for each token with no bracket: `- - - x`, `a.b.c`, `a + b + c`, `A<B<C>>`,
/// `|| || x`, `if a {} else if b {}`. So the depth of a token is the depth of the
/// bracket group around it plus the number of tokens before it in its run, itself
/// included. A run ends at `;`, at a `,` outside `<..>` and closure parameters, and
/// after a `{..}` group when the next token starts a new item or statement (a name
/// other than `else` and `as`, or `#`). A `<` that is a comparison only makes runs
/// longer, so the count stays an upper bound.
pub fn scan(tokens: &TokenStream) -> Scan {
    let mut out = Scan {
        depth: 0,
        cfg_attribute: false,
        raw_identifier: false,
        longest_identifier: 0,
    };
    let mut stack = vec![Level::new(tokens.clone(), 0)];
    while let Some(level) = stack.last_mut() {
        let Some(tree) = level.trees.get(level.next).cloned() else {
            stack.pop();
            continue;
        };
        let at = level.next;
        level.next += 1;
        level.run += 1;
        let depth = level.base + level.run;
        out.depth = out.depth.max(depth);

        let mut inner = None;
        match &tree {
            TokenTree::Punct(p) => match p.as_char() {
                ';' => {
                    level.run = 0;
                    level.angle = 0;
                    level.pipes = 0;
                }
                ',' if level.angle == 0 && level.pipes % 2 == 0 => {
                    level.run = 0;
                    level.pipes = 0;
                }
                '<' => level.angle += 1,
                '>' if !follows_arrow_start(&level.trees, at) => {
                    level.angle = level.angle.saturating_sub(1);
                }
                '|' => level.pipes += 1,
                _ => {}
            },
            TokenTree::Group(g) => {
                if is_attribute(&level.trees, at) && names_cfg(g.stream()) {
                    out.cfg_attribute = true;
                }
                if g.delimiter() == Delimiter::Brace
                    && level.angle == 0
                    && level.pipes % 2 == 0
                    && starts_new_run(level.trees.get(at + 1))
                {
                    level.run = 0;
                }
                inner = Some(Level::new(g.stream(), depth));
            }
            TokenTree::Ident(i) => {
                let text = i.to_string();
                if text.starts_with("r#") {
                    out.raw_identifier = true;
                }
                out.longest_identifier = out.longest_identifier.max(text.len());
            }
            TokenTree::Literal(_) => {}
        }
        if let Some(inner) = inner {
            stack.push(inner);
        }
    }
    out
}

/// The `>` at `at` closes `->` or `=>`.
fn follows_arrow_start(trees: &[TokenTree], at: usize) -> bool {
    at.checked_sub(1)
        .and_then(|before| trees.get(before))
        .is_some_and(|t| {
            matches!(t, TokenTree::Punct(p)
                if matches!(p.as_char(), '-' | '=') && p.spacing() == Spacing::Joint)
        })
}

/// The token after a `{..}` group starts a new item or statement.
fn starts_new_run(next: Option<&TokenTree>) -> bool {
    match next {
        Some(TokenTree::Ident(i)) => i != "else" && i != "as",
        Some(TokenTree::Punct(p)) => p.as_char() == '#',
        _ => false,
    }
}

/// The group at `at` is the `[..]` of `#[..]` or `#![..]`.
fn is_attribute(trees: &[TokenTree], at: usize) -> bool {
    let punct = |i: Option<usize>, c: char| {
        i.and_then(|i| trees.get(i))
            .is_some_and(|t| matches!(t, TokenTree::Punct(p) if p.as_char() == c))
    };
    let bracket = matches!(&trees[at], TokenTree::Group(g) if g.delimiter() == Delimiter::Bracket);
    bracket
        && (punct(at.checked_sub(1), '#')
            || (punct(at.checked_sub(1), '!') && punct(at.checked_sub(2), '#')))
}

/// An attribute's tokens hold the name `cfg` or `cfg_attr` at their top level.
fn names_cfg(stream: TokenStream) -> bool {
    stream.into_iter().any(|t| {
        matches!(t, TokenTree::Ident(i)
            if matches!(i.to_string().as_str(), "cfg" | "cfg_attr" | "r#cfg" | "r#cfg_attr"))
    })
}
