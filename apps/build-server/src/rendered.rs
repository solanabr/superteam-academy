//! The compiler text a learner gets, rebuilt from rustc's rendered output.
//!
//! rustc's text mixes its own layout with text a learner controls: an
//! `#[diagnostic::on_unimplemented]` message or label, a `#[deprecated]` or
//! `#[must_use]` note. Learner text can print lines that look like rustc's own
//! (a location, a gutter row, a numbered source row), so no raw line is passed
//! through. Every line here is built by this module:
//! - a header from the diagnostic's level, code and the first line of its
//!   message;
//! - locations from the file, line and column rustc printed;
//! - numbered source rows from the submitted source; rustc's row only when the
//!   submitted line explains all of it;
//! - underline and label rows, `= note:` lines and `note:`/`help:` lines, one
//!   line each and behind this module's gutter, so learner text can't add lines;
//! - a help's suggested code only when the suggestion is in a learner file;
//! - line breaks and control characters in rustc's text as spaces;
//! - cargo's summary and `rustc --explain` lines, only in their exact form.
//!
//! A diagnostic with no location of its own shows its header only: nothing
//! after the header can be tied to a file.
//!
//! Of the hidden verification file only locations are shown. A diagnostic whose
//! primary span is there keeps its header and location and nothing else. Any
//! section, note, help or label whose own span is there is left out, even under
//! a learner-file error.
//!
//! rustc's structure, which the learner can't print:
//! - A diagnostic starts at an `error` or `warning` header at column 0, and a
//!   `note:` or `help:` child at column 0. Learner text continues a header
//!   indented by at least the header's prefix (`error[E0277]: ` is 14
//!   characters), and a `= note:` line indented to its text.
//! - A `-->` or `:::` location is followed by the empty gutter row at its own
//!   indent.

use crate::cache::Files;
use crate::diagnostics::{
    is_gutter_row, parsed_part, HIDDEN_FILE, HIDDEN_SOURCE_NOTE, MAX_DIAGNOSTICS,
    MAX_MESSAGE_CHARS, MAX_PARSED_BYTES,
};

use regex::{Captures, Regex};
use std::collections::HashMap;
use std::sync::OnceLock;

/// Shown when a failed build leaves no error in the rebuilt text: a failure
/// outside the compiler's diagnostics (the toolchain, the linker).
pub const NO_ERROR_SHOWN: &str =
    "error: the build failed, and the compiler reported no error in the submitted files";
/// Ends the text when the compiler printed more than is read.
pub const OUTPUT_CUT: &str = "note: the compiler printed more than is shown here";

/// One label, note or code row: longer text is cut.
const MAX_ROW_CHARS: usize = 300;
/// Rows of one diagnostic, children included.
const MAX_ROWS_PER_DIAGNOSTIC: usize = 80;

/// The returned compiler text for `stderr` (with the build directory already
/// removed). `exited_ok` is the compiler's exit status: a failed build always
/// shows at least one error line.
pub fn render_output(stderr: &str, files: &Files, exited_ok: bool) -> String {
    let parsed = parsed_part(stderr);
    let lines: Vec<&str> = parsed.lines().collect();
    let mut sources = Sources::new(files);
    let mut out: Vec<String> = Vec::new();
    let (mut errors, mut warnings) = (0usize, 0usize);

    let mut at = 0;
    while at < lines.len() {
        let line = lines[at];
        if is_trailer(line) {
            out.push(line.to_string());
            at += 1;
            continue;
        }
        let Some(header) = header_regex().captures(line) else {
            at += 1;
            continue;
        };
        let end = block_end(&lines, at + 1);
        let level_count = match &header[1] {
            "error" => &mut errors,
            _ => &mut warnings,
        };
        if *level_count < MAX_DIAGNOSTICS {
            *level_count += 1;
            out.extend(render_block(&header, &lines[at + 1..end], &mut sources));
            out.push(String::new());
        }
        at = end;
    }

    if !exited_ok && !out.iter().any(|l| l.starts_with("error")) {
        out.push(NO_ERROR_SHOWN.to_string());
    }
    if stderr.len() > MAX_PARSED_BYTES {
        out.push(OUTPUT_CUT.to_string());
    }
    let mut text = out.join("\n");
    if !text.is_empty() {
        text.push('\n');
    }
    text
}

/// The submitted files' lines, indexed on first use.
struct Sources<'a> {
    files: &'a Files,
    by_path: HashMap<&'a str, usize>,
    lines: HashMap<usize, Vec<&'a str>>,
}

impl<'a> Sources<'a> {
    fn new(files: &'a Files) -> Self {
        let by_path = files
            .iter()
            .enumerate()
            .map(|(at, [path, _])| (path.as_str(), at))
            .collect();
        Self {
            files,
            by_path,
            lines: HashMap::new(),
        }
    }

    /// Whether rustc's `printed` path is a submitted learner file.
    fn is_learner_file(&self, printed: &str) -> bool {
        let path = submitted_path(printed);
        path != HIDDEN_FILE && self.by_path.contains_key(path.as_str())
    }

    /// Line `number` (1-based) of a submitted learner file, as printed by rustc
    /// (`src/lib.rs`). None for the hidden file and for any file not submitted.
    fn line(&mut self, printed: &str, number: u32) -> Option<&'a str> {
        let path = submitted_path(printed);
        if path == HIDDEN_FILE {
            return None;
        }
        let &file = self.by_path.get(path.as_str())?;
        let files = self.files;
        let lines = self
            .lines
            .entry(file)
            .or_insert_with(|| files[file][1].lines().collect());
        lines.get((number as usize).checked_sub(1)?).copied()
    }
}

/// `src/lib.rs` or `./src/lib.rs` as the submitted `/src/lib.rs`.
fn submitted_path(printed: &str) -> String {
    format!(
        "/{}",
        printed.trim_start_matches("./").trim_start_matches('/')
    )
}

fn is_hidden(printed: &str) -> bool {
    submitted_path(printed) == HIDDEN_FILE
}

/// The index just past a diagnostic that starts before `from`: the next header
/// at column 0, the next summary line, or the end.
fn block_end(lines: &[&str], from: usize) -> usize {
    (from..lines.len())
        .find(|&at| header_regex().is_match(lines[at]) || is_trailer(lines[at]))
        .unwrap_or(lines.len())
}

/// The first line of learner-reachable text, cut to `max` characters.
fn one_line(text: &str, max: usize) -> String {
    text.lines()
        .next()
        .unwrap_or_default()
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '\u{2028}' | '\u{2029}') {
                ' '
            } else {
                c
            }
        })
        .take(max)
        .collect()
}

/// `text` cut to `max` characters.
fn cut(text: String, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((at, _)) => text[..at].to_string(),
        None => text,
    }
}

fn indent(line: &str) -> usize {
    line.len() - line.trim_start_matches(' ').len()
}

/// A location line that rustc's structure confirms: the gutter row follows it.
fn location<'a>(lines: &[&'a str], at: usize) -> Option<Captures<'a>> {
    let found = location_regex().captures(lines[at])?;
    let next = lines.get(at + 1)?;
    is_gutter_row(next, found[1].len()).then_some(found)
}

/// The file of the first location of the child that starts at `from`, before
/// the next child or the end of the diagnostic.
fn child_location<'a>(lines: &[&'a str], from: usize, prefix: usize) -> Option<&'a str> {
    let mut continuing = true;
    for at in from..lines.len() {
        let line = lines[at];
        if sub_header_regex().is_match(line) {
            return None;
        }
        if continuing && (line.trim().is_empty() || indent(line) >= prefix) {
            continue;
        }
        continuing = false;
        if let Some(found) = location(lines, at) {
            return Some(found.get(3)?.as_str());
        }
    }
    None
}

/// One diagnostic's lines. Each row is built here: rustc's structural prefix
/// (spaces, a line number, the `|` gutter, a `-->` sign) is kept, since it
/// carries no learner text, and what follows it is rebuilt.
fn render_block<'a>(
    header: &Captures<'a>,
    lines: &[&'a str],
    sources: &mut Sources<'a>,
) -> Vec<String> {
    let level = header.get(1).map_or("error", |m| m.as_str());
    let message = one_line(header.get(3).map_or("", |m| m.as_str()), MAX_MESSAGE_CHARS);
    let mut rows = vec![match header.get(2) {
        Some(code) => format!("{level}[{}]: {message}", code.as_str()),
        None => format!("{level}: {message}"),
    }];

    // Lines indented at least this far continue the text above them.
    let text_start = header.get(3).map_or(0, |m| m.start());
    let first = lines
        .iter()
        .position(|line| !line.trim().is_empty() && indent(line) < text_start);
    if first.is_none_or(|at| location(lines, at).is_none()) {
        // No location of its own: nothing after the header can be tied to a
        // file, so none of it is shown.
        return rows;
    }
    let mut continuation = Some(text_start);
    let mut primary: Option<&str> = None;
    let mut in_child = false;
    // A child with no location of its own draws a suggestion for the primary file.
    let mut child_located = false;
    // A child whose own span is in the hidden file is left out with every row.
    let mut child_visible = true;
    let mut section: Option<&'a str> = None;
    let mut visible = true;
    let mut skip_marks = false;

    for at in 0..lines.len() {
        if rows.len() >= MAX_ROWS_PER_DIAGNOSTIC {
            break;
        }
        let line = lines[at];
        if let Some(threshold) = continuation {
            if line.trim().is_empty() || indent(line) >= threshold {
                continue;
            }
            continuation = None;
        }

        if let Some(child) = sub_header_regex().captures(line) {
            let kind = child.get(1).map_or("note", |m| m.as_str());
            let own = child_location(lines, at + 1, child.get(2).map_or(0, |m| m.start()));
            in_child = true;
            child_located = own.is_some();
            // A hidden primary returned above, so only the child's own file
            // can hide it.
            let file = own.or(primary);
            visible = !file.is_some_and(is_hidden);
            child_visible = visible;
            section = file;
            skip_marks = false;
            if visible {
                let text = one_line(child.get(2).map_or("", |m| m.as_str()), MAX_ROW_CHARS);
                rows.push(format!("{kind}: {text}"));
            }
            continuation = Some(child.get(2).map_or(0, |m| m.start()));
            continue;
        }

        if let Some(found) = location(lines, at) {
            let file = found.get(3).map_or("", |m| m.as_str());
            let (Ok(number), Ok(col)) = (found[4].parse::<u32>(), found[5].parse::<u32>()) else {
                continue;
            };
            let row = format!("{}{} {file}:{number}:{col}", &found[1], &found[2]);
            if primary.is_none() && !in_child {
                primary = Some(file);
                rows.push(row);
                if is_hidden(file) {
                    // Header and location only: the editor turns a harness
                    // error into a sentence of its own.
                    rows.push(HIDDEN_SOURCE_NOTE.to_string());
                    return rows;
                }
                section = Some(file);
                visible = true;
            } else {
                visible = !is_hidden(file) && (!in_child || child_visible);
                section = Some(file);
                if visible {
                    rows.push(row);
                }
            }
            skip_marks = false;
            continue;
        }

        if !visible {
            continue;
        }

        if let Some(inner) = inner_regex().captures(line) {
            let kind = &inner[2];
            let text = one_line(inner.get(3).map_or("", |m| m.as_str()), MAX_ROW_CHARS);
            rows.push(format!("{}= {kind}: {text}", &inner[1]));
            continuation = Some(inner.get(3).map_or(0, |m| m.start()));
            continue;
        }

        if gutter_regex().is_match(line) {
            if rows.last().map(String::as_str) != Some(line) {
                rows.push(line.to_string());
            }
            continue;
        }

        if let Some(source) = source_regex().captures(line) {
            let Ok(number) = source[1].trim().parse::<u32>() else {
                continue;
            };
            let prefix = &source[1];
            let shown = source.get(2).map_or("", |m| m.as_str());
            let text = if in_child && !child_located {
                // A suggestion drawn on the primary file: its row shows the
                // suggested code, so only for a learner file.
                section
                    .is_some_and(|file| sources.is_learner_file(file))
                    .then(|| one_line(shown, MAX_ROW_CHARS))
            } else {
                section
                    .and_then(|file| sources.line(file, number))
                    .map(|text| {
                        cut(
                            source_text(shown, &text.replace('\t', "    ")),
                            MAX_ROW_CHARS,
                        )
                    })
            };
            skip_marks = text.is_none();
            match text {
                Some(text) if text.is_empty() => rows.push(format!("{prefix}|")),
                Some(text) => rows.push(format!("{prefix}| {text}")),
                None => {}
            }
            continue;
        }

        if let Some(suggestion) = suggestion_regex().captures(line) {
            let (prefix, sign) = (&suggestion[1], &suggestion[2]);
            skip_marks = !section.is_some_and(|file| sources.is_learner_file(file));
            if skip_marks {
                continue;
            }
            match suggestion
                .get(3)
                .map(|m| one_line(m.as_str(), MAX_ROW_CHARS))
            {
                Some(text) => rows.push(format!("{prefix}{sign} {text}")),
                None => rows.push(format!("{prefix}{sign}")),
            }
            continue;
        }

        if let Some(mark) = mark_regex().captures(line) {
            if !skip_marks {
                let text = one_line(mark.get(2).map_or("", |m| m.as_str()), MAX_ROW_CHARS);
                rows.push(format!("{}| {text}", &mark[1]));
            }
            continue;
        }

        if line.trim() == "..." {
            rows.push("...".to_string());
        }
    }
    rows
}

/// The text of a numbered source row: rustc's own row when the submitted
/// `line` explains all of it, else the submitted line. rustc's row can add the
/// columns that draw a span over several lines (`/ `, `| `, blanks) and can cut
/// a long or deeply indented line with `...`; its underline marks follow that
/// text, so it is kept when nothing in it is foreign to the line.
fn source_text(shown: &str, line: &str) -> String {
    let line = line.trim_end();
    let shown = shown.trim_end();
    let drawing = |c: char| matches!(c, ' ' | '|' | '/' | '\\' | '_');
    let lead = shown.len() - shown.trim_start_matches(drawing).len();
    if (0..=lead).any(|cut| explained(&shown[cut..], line)) {
        shown.to_string()
    } else {
        line.to_string()
    }
}

/// `body` is `line`, or a piece of it with `...` where rustc cut it.
fn explained(body: &str, line: &str) -> bool {
    let (cut_start, rest) = match body.strip_prefix("...") {
        Some(rest) => (true, rest),
        None => (false, body),
    };
    let (cut_end, piece) = match rest.strip_suffix("...") {
        Some(piece) => (true, piece),
        None => (false, rest),
    };
    match (cut_start, cut_end) {
        (false, false) => piece == line,
        (true, false) => !piece.is_empty() && line.ends_with(piece),
        (false, true) => !piece.is_empty() && line.starts_with(piece),
        (true, true) => !piece.is_empty() && line.contains(piece),
    }
}

/// Cargo's and rustc's summary lines, kept only in their exact form.
fn is_trailer(line: &str) -> bool {
    static TRAILERS: OnceLock<Vec<Regex>> = OnceLock::new();
    TRAILERS
        .get_or_init(|| {
            [
                r"^For more information about this error, try `rustc --explain E\d{4}`\.$",
                r"^For more information about an error, try `rustc --explain E\d{4}`\.$",
                r"^Some errors have detailed explanations: E\d{4}(?:, E\d{4})*\.$",
                r#"^error: could not compile `[A-Za-z0-9_-]+` \((?:lib|lib test|bin "[A-Za-z0-9_-]+")\) due to \d+ previous errors?(?:; \d+ warnings? emitted)?$"#,
                r#"^warning: `[A-Za-z0-9_-]+` \((?:lib|lib test|bin "[A-Za-z0-9_-]+")\) generated \d+ warnings?(?: \(run `cargo fix --lib -p [A-Za-z0-9_-]+` to apply \d+ suggestions?\))?$"#,
                r"^error: aborting due to \d+ previous errors?(?:; \d+ warnings? emitted)?$",
                r"^warning: \d+ warnings? emitted$",
            ]
            .iter()
            .map(|pattern| Regex::new(pattern).unwrap())
            .collect()
        })
        .iter()
        .any(|trailer| trailer.is_match(line))
}

fn header_regex() -> &'static Regex {
    static HEADER: OnceLock<Regex> = OnceLock::new();
    HEADER.get_or_init(|| Regex::new(r"^(error|warning)(?:\[([^\]]+)\])?: (.+)$").unwrap())
}

fn sub_header_regex() -> &'static Regex {
    static SUB: OnceLock<Regex> = OnceLock::new();
    SUB.get_or_init(|| Regex::new(r"^(note|help)(?:\[[^\]]+\])?: (.*)$").unwrap())
}

fn location_regex() -> &'static Regex {
    static LOCATION: OnceLock<Regex> = OnceLock::new();
    LOCATION.get_or_init(|| Regex::new(r"^( *)(-->|:::) (.+):(\d+):(\d+)$").unwrap())
}

fn inner_regex() -> &'static Regex {
    static INNER: OnceLock<Regex> = OnceLock::new();
    INNER.get_or_init(|| Regex::new(r"^( *)= (note|help): (.*)$").unwrap())
}

fn gutter_regex() -> &'static Regex {
    static GUTTER: OnceLock<Regex> = OnceLock::new();
    GUTTER.get_or_init(|| Regex::new(r"^ *\|$").unwrap())
}

fn source_regex() -> &'static Regex {
    static SOURCE: OnceLock<Regex> = OnceLock::new();
    SOURCE.get_or_init(|| Regex::new(r"^( *\d+ *)\|(?: (.*))?$").unwrap())
}

fn suggestion_regex() -> &'static Regex {
    static SUGGESTION: OnceLock<Regex> = OnceLock::new();
    SUGGESTION.get_or_init(|| Regex::new(r"^( *\d+ )([+~-])(?: (.*))?$").unwrap())
}

fn mark_regex() -> &'static Regex {
    static MARK: OnceLock<Regex> = OnceLock::new();
    MARK.get_or_init(|| Regex::new(r"^( *)\| (.*)$").unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Fixtures: the stderr of `cargo-build-sbf --tools-version v1.54 --offline`
    // (a few from host rustc 1.97.1) for the crates stored next to them, with
    // the build path in the `Compiling` line normalized. Harness lines in the
    // probe crates end with `// HX`, so any leak shows as "HX".
    macro_rules! fixture {
        ($case:literal, $file:literal) => {
            include_str!(concat!("../tests/fixtures/diagnostics/", $case, "/", $file))
        };
    }

    fn lib_only(lib: &str) -> Files {
        vec![["/src/lib.rs".to_string(), lib.to_string()]]
    }

    fn with_harness(lib: &str, harness: &str) -> Files {
        vec![
            ["/src/lib.rs".to_string(), lib.to_string()],
            ["/src/_verify.rs".to_string(), harness.to_string()],
        ]
    }

    /// rustc's text without cargo's progress lines (`Compiling`, `Finished`).
    fn without_progress(stderr: &str) -> String {
        stderr
            .lines()
            .filter(|line| {
                let line = line.trim_start();
                !line.starts_with("Compiling ") && !line.starts_with("Finished ")
            })
            .map(|line| format!("{line}\n"))
            .collect()
    }

    fn assert_shows(text: &str, kept: &[&str]) {
        for line in kept {
            assert!(text.contains(line), "missing {line:?} in\n{text}");
        }
    }

    fn assert_hides(text: &str, hidden: &[&str]) {
        for line in hidden {
            assert!(!text.contains(line), "{line:?} shown in\n{text}");
        }
    }

    #[test]
    fn learner_file_errors_read_exactly_as_rustc_prints_them() {
        for (stderr, lib) in [
            (
                fixture!("missing_item", "stderr.txt"),
                fixture!("missing_item", "lib.rs"),
            ),
            (
                fixture!("type_mismatch", "stderr.txt"),
                fixture!("type_mismatch", "lib.rs"),
            ),
            (
                fixture!("warning_only", "stderr.txt"),
                fixture!("warning_only", "lib.rs"),
            ),
            (
                fixture!("non_ascii", "stderr.txt"),
                fixture!("non_ascii", "lib.rs"),
            ),
            (
                fixture!("overlapping_labels", "stderr.txt"),
                fixture!("overlapping_labels", "lib.rs"),
            ),
            (
                fixture!("warning_then_error", "stderr.txt"),
                fixture!("warning_then_error", "lib.rs"),
            ),
            (
                fixture!("type_mismatch_label", "stderr.txt"),
                fixture!("type_mismatch_label", "lib.rs"),
            ),
            (
                fixture!("similar_name", "stderr.txt"),
                fixture!("similar_name", "lib.rs"),
            ),
            // rustc cuts the 40-space indent to `...` and draws its marks
            // under the cut row.
            (
                fixture!("deep_indent", "stderr.txt"),
                fixture!("deep_indent", "lib.rs"),
            ),
        ] {
            let exited_ok = !stderr.contains("could not compile");
            assert_eq!(
                render_output(stderr, &lib_only(lib), exited_ok),
                without_progress(stderr)
            );
        }
    }

    #[test]
    fn a_note_over_several_lines_keeps_its_first_line() {
        // rustc continues this help with a list on the lines below it. A
        // learner's note continues the same way, so only the first line of any
        // note, help or label is shown.
        let stderr = fixture!("macro_expansion", "stderr.txt");
        let expected: String = without_progress(stderr)
            .lines()
            .filter(|line| !line.starts_with("             `"))
            .map(|line| format!("{line}\n"))
            .collect();
        let text = render_output(
            stderr,
            &lib_only(fixture!("macro_expansion", "lib.rs")),
            false,
        );
        assert_eq!(text, expected);
        assert_shows(
            &text,
            &[
                "3  |         $value + \"two\"",
                "10 |     double!(n)",
                "   = help: the following other types implement trait `Add<Rhs>`:",
            ],
        );
    }

    // (a) The round-3 form: `#[diagnostic::on_unimplemented(message = "x\n -->
    // src/lib.rs:1:1\n  |\n1 | y")]` prints a fake location, gutter row and
    // numbered row, and the harness call's help redraws harness line 4.
    #[test]
    fn forged_rows_in_a_message_never_reach_the_output() {
        let text = render_output(
            fixture!("hidden_on_unimplemented_fake_rows", "stderr.txt"),
            &with_harness(
                fixture!("hidden_on_unimplemented_fake_rows", "lib.rs"),
                fixture!("hidden_on_unimplemented_fake_rows", "_verify.rs"),
            ),
            false,
        );
        assert_hides(&text, &["HX", "1 | y", "src/lib.rs:1:1", "needs(", "help:"]);
        assert_shows(
            &text,
            &[
                "error[E0277]: x\n --> src/_verify.rs:4:11\n",
                HIDDEN_SOURCE_NOTE,
                "error: could not compile `academy-program` (lib) due to 1 previous error",
            ],
        );
    }

    // A label that holds a line break: rustc prints the text after it at
    // column 0, where `error: y` reads as a new diagnostic with no location.
    // The harness help after it must not count as the learner's. The scan
    // refuses this source; the text is safe without the scan too.
    #[test]
    fn a_label_that_starts_a_new_line_shows_no_harness_text() {
        let text = render_output(
            fixture!("label_forged_header", "stderr.txt"),
            &with_harness(
                fixture!("label_forged_header", "lib.rs"),
                fixture!("label_forged_header", "_verify.rs"),
            ),
            false,
        );
        assert_hides(
            &text,
            &[
                "HX",
                "needs(",
                "required by a bound",
                "leading `&`-reference",
            ],
        );
        assert_shows(
            &text,
            &[
                "error[E0277]: the trait bound `&Circle: Shape` is not satisfied\n --> src/_verify.rs:4:11\n",
                HIDDEN_SOURCE_NOTE,
                "\nerror: y\n\nFor more information",
            ],
        );
    }

    #[test]
    fn a_diagnostic_with_no_location_shows_its_header_only() {
        let stderr = "error: y\n  |     |\n  |     required by a bound\n  |\n  = help: z\nhelp: w\n  |\n4 -     a\n4 +     b\n  |\n";
        let text = render_output(stderr, &with_harness("fn a() {}\n", "// HX\n"), false);
        assert_eq!(text, "error: y\n\n");
    }

    #[test]
    fn line_breaks_and_control_characters_in_a_label_become_spaces() {
        assert_eq!(
            one_line("a\u{2028}b\u{2029}c\u{85}d\re\u{1b}f", 50),
            "a b c d e f"
        );
        assert_eq!(one_line("x\ny", 50), "x");
    }

    // (b) A learner-file error whose help points into the harness.
    #[test]
    fn a_help_that_points_into_the_harness_shows_no_harness_text() {
        let text = render_output(
            fixture!("learner_primary_harness_help", "stderr.txt"),
            &with_harness(
                fixture!("learner_primary_harness_help", "lib.rs"),
                fixture!("learner_primary_harness_help", "_verify.rs"),
            ),
            false,
        );
        assert_hides(
            &text,
            &[
                "HX",
                "src/_verify.rs",
                "consider annotating",
                "#[derive(Debug)]\n",
            ],
        );
        assert_shows(
            &text,
            &[
                "error[E0277]: `Secret` doesn't implement `Debug`",
                " --> src/lib.rs:5:21",
                "5 |     format!(\"{:?}\", _verify::Secret { level: 7 })",
                "`Secret` cannot be formatted using `{:?}` because it doesn't implement `Debug`",
                "required by this formatting parameter",
                "  = help: the trait `Debug` is not implemented for `Secret`",
            ],
        );
    }

    #[test]
    fn a_note_that_points_into_the_harness_is_left_out_and_the_learner_help_stays() {
        let text = render_output(
            fixture!("learner_primary_harness_note", "stderr.txt"),
            &with_harness(
                fixture!("learner_primary_harness_note", "lib.rs"),
                fixture!("learner_primary_harness_note", "_verify.rs"),
            ),
            false,
        );
        assert_hides(
            &text,
            &["HX", "src/_verify.rs", "note: function defined here"],
        );
        assert_shows(
            &text,
            &[
                "5 |     _verify::helper(1u32)",
                "expected `u64`, found `u32`",
                "help: change the type of the numeric literal from `u32` to `u64`",
                "5 -     _verify::helper(1u32)\n5 +     _verify::helper(1u64)\n",
            ],
        );
    }

    // (c)
    #[test]
    fn a_type_mismatch_keeps_its_labels_and_note() {
        let text = render_output(
            fixture!("type_mismatch_label", "stderr.txt"),
            &lib_only(fixture!("type_mismatch_label", "lib.rs")),
            false,
        );
        assert_shows(
            &text,
            &[
                "  |     ----- ^^^ expected `u64`, found `&str`",
                "  |     arguments to this function are incorrect",
                "note: function defined here\n --> src/lib.rs:4:8\n",
                "4 | pub fn takes(x: u64) -> u64 {",
            ],
        );
    }

    // (d)
    #[test]
    fn a_missing_name_keeps_its_similar_name_help() {
        let text = render_output(
            fixture!("similar_name", "stderr.txt"),
            &lib_only(fixture!("similar_name", "lib.rs")),
            false,
        );
        assert_shows(
            &text,
            &[
                "  |     ^^^^ help: a function with a similar name exists: `ping`",
                "  | -------------------- similarly named function `ping` defined here",
                "4 | pub fn ping() -> u64 {",
                "...\n9 |     pong()\n",
            ],
        );
    }

    #[test]
    fn a_harness_error_keeps_its_header_and_location_only() {
        let text = render_output(
            fixture!("second_file", "stderr.txt"),
            &with_harness(
                fixture!("second_file", "lib.rs"),
                fixture!("second_file", "_verify.rs"),
            ),
            false,
        );
        assert_hides(
            &text,
            &[
                "crate::ping() + crate::pong()",
                "similar name",
                "src/lib.rs",
            ],
        );
        assert_shows(
            &text,
            &[
                "error[E0425]: cannot find function `pong` in the crate root\n --> src/_verify.rs:2:28\n",
                HIDDEN_SOURCE_NOTE,
                "due to 1 previous error",
            ],
        );
        assert_eq!(text.matches(HIDDEN_SOURCE_NOTE).count(), 1);
    }

    #[test]
    fn harness_probes_from_the_release_review_leak_nothing() {
        for (stderr, files) in [
            (
                fixture!("hidden_must_use_blank", "stderr.txt"),
                with_harness(
                    fixture!("hidden_must_use_blank", "lib.rs"),
                    fixture!("hidden_must_use_blank", "_verify.rs"),
                ),
            ),
            (
                fixture!("hidden_must_use_fake_location", "stderr.txt"),
                with_harness(
                    fixture!("hidden_must_use_fake_location", "lib.rs"),
                    fixture!("hidden_must_use_fake_location", "_verify.rs"),
                ),
            ),
            (
                fixture!("hidden_on_unimplemented", "stderr.txt"),
                with_harness(
                    fixture!("hidden_on_unimplemented", "lib.rs"),
                    fixture!("hidden_on_unimplemented", "_verify.rs"),
                ),
            ),
            (fixture!("hidden_e0061", "stderr.txt"), Vec::new()),
            (fixture!("hidden_dep_loc_i1", "stderr.txt"), Vec::new()),
        ] {
            let text = render_output(stderr, &files, false);
            assert_hides(
                &text,
                &[
                    "HX",
                    "crate::ping()",
                    "hidden_harness_secret",
                    "fn needs_shape",
                    "src/lib.rs:1:1",
                ],
            );
            assert!(text.contains(" --> src/_verify.rs:"), "{text}");
            assert!(text.contains(HIDDEN_SOURCE_NOTE), "{text}");
        }
    }

    #[test]
    fn a_hidden_secondary_span_under_a_learner_error_is_left_out() {
        let stderr = "error[E0308]: mismatched types\n --> src/lib.rs:2:5\n  |\n2 |     ping()\n\
  |     ^^^^^^ expected `u32`, found `u64`\n  |\n ::: src/_verify.rs:7:9\n  |\n7 |     let secret = 42;\n\
  |         ------ expected due to this\n\n";
        let text = render_output(stderr, &lib_only("fn a() {}\n    ping()\n"), false);
        assert_shows(&text, &["2 |     ping()", "expected `u32`, found `u64`"]);
        assert_hides(
            &text,
            &["_verify", "let secret = 42", "expected due to this"],
        );
    }

    #[test]
    fn a_numbered_row_is_taken_from_the_submitted_source() {
        // rustc's row says something else: the submitted line is shown.
        let stderr = "error[E0425]: cannot find value `x` in this scope\n --> src/lib.rs:1:1\n  |\n1 | forged text\n  | ^ not found in this scope\n\n";
        let text = render_output(stderr, &lib_only("x\n"), false);
        assert_shows(&text, &["1 | x\n", "  | ^ not found in this scope"]);
        assert_hides(&text, &["forged text"]);
    }

    #[test]
    fn a_row_is_kept_only_when_the_submitted_line_explains_it() {
        let line = "        let x = 1;";
        for (shown, kept) in [
            ("        let x = 1;", true),
            ("/       let x = 1;", false),
            ("/         let x = 1;", true),
            ("...  let x = 1;", true),
            ("        let x...", true),
            ("...let x...", true),
            ("...  let y = 1;", false),
            ("x       let x = 1;", false),
            ("...", false),
        ] {
            let text = source_text(shown, line);
            assert_eq!(text == shown, kept, "{shown:?} gave {text:?}");
            if !kept {
                assert_eq!(text, line);
            }
        }
    }

    #[test]
    fn a_row_for_a_line_the_file_does_not_have_is_left_out_with_its_marks() {
        let stderr = "error: oops\n --> src/lib.rs:9:1\n  |\n9 | anything\n  | ^ label\n\n";
        let text = render_output(stderr, &lib_only("one line\n"), false);
        assert_hides(&text, &["anything", "label"]);
        assert_shows(&text, &["error: oops\n --> src/lib.rs:9:1\n"]);
    }

    #[test]
    fn progress_lines_go_and_summary_lines_stay_only_in_their_exact_form() {
        let stderr = "   Compiling academy-program v0.1.0 (/tmp/x)\n\
[2026-12-01T00:00:00Z INFO  cargo_build_sbf] preamble\n\
error: could not compile `academy-program` (lib) due to 2 previous errors\n\
error: could not compile `academy-program` (lib) due to 2 previous errors and a secret\n";
        let text = render_output(stderr, &Vec::new(), false);
        assert_eq!(
            text,
            "error: could not compile `academy-program` (lib) due to 2 previous errors\n\
error: could not compile `academy-program` (lib) due to 2 previous errors and a secret\n\n"
        );
    }

    #[test]
    fn a_failed_build_with_no_error_says_so() {
        let text = render_output("Error: linker crashed\n", &Vec::new(), false);
        assert_eq!(text, format!("{NO_ERROR_SHOWN}\n"));
        assert_eq!(render_output("Finished\n", &Vec::new(), true), "");
    }

    #[test]
    fn output_past_the_parse_cap_ends_with_a_note() {
        let mut stderr = String::from("warning: unused\n");
        stderr.push_str(&"x\n".repeat(MAX_PARSED_BYTES));
        let text = render_output(&stderr, &Vec::new(), true);
        assert!(text.ends_with(&format!("{OUTPUT_CUT}\n")), "{text}");
    }

    #[test]
    fn at_most_twenty_diagnostics_of_each_level() {
        let stderr: String = (0..30)
            .map(|n| format!("error: e{n}\n\nwarning: w{n}\n\n"))
            .collect();
        let text = render_output(&stderr, &Vec::new(), false);
        assert_eq!(text.matches("error: e").count(), 20);
        assert_eq!(text.matches("warning: w").count(), 20);
    }

    #[test]
    fn a_long_label_is_cut() {
        let long = "y".repeat(1000);
        let stderr = format!("error: e\n --> src/lib.rs:1:1\n  |\n1 | x\n  | ^ {long}\n\n");
        let text = render_output(&stderr, &lib_only("x\n"), false);
        assert!(text.contains(&"y".repeat(MAX_ROW_CHARS - 2)), "{text}");
        assert!(!text.contains(&"y".repeat(MAX_ROW_CHARS)), "{text}");
    }
}
