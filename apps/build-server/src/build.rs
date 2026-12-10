use crate::cache::{BuildCache, CachedBuild, Files};
use crate::config::Config;
use crate::diagnostics::{read_compiler_output, Diagnostic};
use crate::error::AppError;
use crate::metrics::Metrics;

use anyhow::anyhow;
use base64::{engine::general_purpose::STANDARD, Engine};
use regex::Regex;
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tracing::info;
use uuid::Uuid;

const MAX_FILE_COUNT: usize = 64;
pub(crate) const MAX_FILE_SIZE: usize = 100 * 1024; // 100KB
const MAX_TOTAL_SIZE: usize = 500 * 1024; // 500KB
const MAX_PATH_LENGTH: usize = 128;

/// The cdylib artifact cargo-build-sbf emits for `academy-program` (dashes →
/// underscores). Written to `--sbf-out-dir` (the build dir) and read back for the
/// inline deploy response.
const SO_FILENAME: &str = "academy_program.so";

/// A build succeeded only when the compiler exited zero AND left the `.so` behind.
///
/// Fail-closed (#776 item 6): success was previously inferred from stderr
/// substrings, so a linker crash / OOM whose output matched neither pattern was
/// reported as `success: true` with no binary. The exit status plus the artifact's
/// existence are the ground truth; stderr text is not.
fn build_succeeded(exit_success: bool, so_path: &Path) -> bool {
    exit_success && so_path.exists()
}

/// The only variables the compiler chain inherits. Everything else in the
/// server's environment stays out of reach of code running at compile time.
const COMPILER_ENV_ALLOWLIST: &[&str] = &[
    "PATH",
    "HOME",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "RUSTUP_TOOLCHAIN",
    "TMPDIR",
    "LANG",
    "LC_ALL",
];

fn compiler_env(parent: impl Iterator<Item = (String, String)>) -> Vec<(String, String)> {
    parent
        .filter(|(name, _)| COMPILER_ENV_ALLOWLIST.contains(&name.as_str()))
        .collect()
}

/// The SBPF version of every artifact. Devnet refuses to deploy v0, v1 and v2
/// (SIMD-0500).
const SBPF_ARCH: &str = "v3";

/// The platform-tools version every build uses. v1.56 is the minimum Anza gives
/// for SBPF v3, and it keeps rustc 1.89.
const TOOLS_VERSION: &str = "v1.56";

/// The arguments of one `cargo-build-sbf` run. `--arch` and `--tools-version`
/// are the ones the Dockerfile pre-cache line passes, so the image already
/// holds the toolchain and the dependencies compiled for this target.
fn cargo_build_sbf_args<'a>(manifest_path: &'a str, out_dir: &'a str) -> [&'a str; 9] {
    [
        "--arch",
        SBPF_ARCH,
        "--tools-version",
        TOOLS_VERSION,
        "--manifest-path",
        manifest_path,
        "--sbf-out-dir",
        out_dir,
        "--offline",
    ]
}

const BLOCKED_PATTERNS: &[&str] = &[
    "std::process",
    "std::fs::",
    "std::net::",
    "std::env::",
    "Command::new",
    "proc_macro",
];

/// Every pattern the earlier filter matched on raw text, still applied to the
/// unstripped source, so the filter never accepts anything the earlier version
/// rejected.
const RAW_PATTERNS: &[&str] = &[
    "std::process",
    "std::fs::",
    "std::net::",
    "std::env::",
    "Command::new",
    "include_bytes!",
    "include_str!",
    "env!(",
    "option_env!",
    "proc_macro",
];

/// Names that read host files or variables while compiling. They're blocked as
/// whole identifiers, because macros can be renamed or passed to other macros.
const BLOCKED_IDENTIFIERS: &[&str] = &[
    "env",
    "option_env",
    "include",
    "include_str",
    "include_bytes",
    "path",
];

/// Part of a name that sets compiler message text. rustc prints an
/// `on_unimplemented` label as written, so a line break in it would start a line
/// of the learner's choosing in the compiler output. Matched inside a name too,
/// for `rustc_on_unimplemented`.
const BLOCKED_NAME_PART: &str = "on_unimplemented";

/// The attribute that turns on unstable compiler features. The platform rustc
/// is a development build and accepts it, and an unstable feature can build a
/// blocked name from pieces. Blocked as `feature(` in code, which covers
/// `#![feature(..)]` and `#![cfg_attr(.., feature(..))]`; a cfg check
/// (`feature = ".."`) stays allowed.
const BLOCKED_LIST_WORD: &str = "feature";

/// Whether `code` holds `word` as a whole word with `(` after it, across
/// whitespace (comments are already spaces).
fn opens_list(code: &str, word: &str) -> bool {
    let is_word = |c: char| c.is_alphanumeric() || c == '_';
    code.match_indices(word).any(|(at, _)| {
        let after = &code[at + word.len()..];
        !code[..at].chars().next_back().is_some_and(is_word)
            && !after.chars().next().is_some_and(is_word)
            && after.trim_start().starts_with('(')
    })
}

/// Characters rustc's lexer reads as whitespace that `char::is_whitespace`
/// does not: the left-to-right and right-to-left marks.
const RUSTC_ONLY_WHITESPACE: [char; 2] = ['\u{200E}', '\u{200F}'];

/// Copy of `source` with comments and string, byte and char literals replaced by
/// a space, so the filter sees code and not prose. Whitespace that only rustc
/// counts as whitespace becomes a space too, so it can't split a name the
/// filter matches. `None` if a comment or literal
/// never closes: rustc would reject that anyway, and the filter can't tell what's
/// code after it.
fn code_only(source: &str) -> Option<String> {
    let chars: Vec<char> = source.chars().collect();
    let mut out = String::with_capacity(source.len());
    let mut i = 0;

    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();

        if c == '/' && next == Some('/') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            out.push(' ');
        } else if c == '/' && next == Some('*') {
            i = skip_block_comment(&chars, i)?;
            out.push(' ');
        } else if c == '"' {
            i = skip_string(&chars, i)?;
            out.push(' ');
        } else if c == '\'' {
            i = skip_char_or_lifetime(&chars, i, &mut out)?;
        } else if RUSTC_ONLY_WHITESPACE.contains(&c) {
            out.push(' ');
            i += 1;
        } else if c.is_alphanumeric() || c == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            i = after_word(&chars, i, &word, &mut out)?;
        } else {
            out.push(c);
            i += 1;
        }
    }
    Some(out)
}

/// Handles what a word can introduce: a prefixed or raw literal, or a raw identifier.
fn after_word(chars: &[char], i: usize, word: &str, out: &mut String) -> Option<usize> {
    let next = chars.get(i).copied();
    match (word, next) {
        ("b" | "c", Some('"')) => {
            out.push(' ');
            skip_string(chars, i)
        }
        ("b", Some('\'')) => {
            out.push(' ');
            let mut ignored = String::new();
            skip_char_or_lifetime(chars, i, &mut ignored)
        }
        ("r" | "br" | "cr", Some('"' | '#')) => {
            let mut hashes = 0;
            while chars.get(i + hashes) == Some(&'#') {
                hashes += 1;
            }
            if chars.get(i + hashes) == Some(&'"') {
                out.push(' ');
                return skip_raw_string(chars, i + hashes + 1, hashes);
            }
            // `r#name` is the identifier `name`.
            if word == "r" && hashes == 1 {
                return Some(i + 1);
            }
            out.push_str(word);
            Some(i)
        }
        _ => {
            out.push_str(word);
            Some(i)
        }
    }
}

fn skip_block_comment(chars: &[char], start: usize) -> Option<usize> {
    let mut i = start + 2;
    let mut depth = 1;
    while depth > 0 {
        match (chars.get(i)?, chars.get(i + 1)) {
            ('/', Some('*')) => {
                depth += 1;
                i += 2;
            }
            ('*', Some('/')) => {
                depth -= 1;
                i += 2;
            }
            _ => i += 1,
        }
    }
    Some(i)
}

fn skip_string(chars: &[char], start: usize) -> Option<usize> {
    let mut i = start + 1;
    loop {
        match chars.get(i)? {
            '\\' => i += 2,
            '"' => return Some(i + 1),
            _ => i += 1,
        }
    }
}

fn skip_raw_string(chars: &[char], start: usize, hashes: usize) -> Option<usize> {
    let mut i = start;
    loop {
        if *chars.get(i)? == '"' && (1..=hashes).all(|h| chars.get(i + h) == Some(&'#')) {
            return Some(i + 1 + hashes);
        }
        i += 1;
    }
}

/// A `'` opens a char literal or a lifetime. A lifetime leaves its name as a word.
fn skip_char_or_lifetime(chars: &[char], start: usize, out: &mut String) -> Option<usize> {
    if chars.get(start + 1) == Some(&'\\') {
        let mut i = start + 3;
        while *chars.get(i)? != '\'' {
            i += 1;
        }
        return Some(i + 1);
    }
    if chars.get(start + 2) == Some(&'\'') {
        return Some(start + 3);
    }
    out.push('\'');
    Some(start + 1)
}

#[derive(Serialize, Clone, Debug)]
pub struct BuildResult {
    pub success: bool,
    pub stderr: String,
    /// The compiler errors and warnings in the submitted files. Empty when the
    /// compiler reported none or did not run to an end.
    pub diagnostics: Vec<Diagnostic>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uuid: Option<String>,
    /// The program's IDL as JSON text, sent as it is: an IDL object or `null`.
    pub idl: Option<Box<serde_json::value::RawValue>>,
    /// Base64-encoded .so binary, included in the build response to avoid
    /// Cloud Run multi-instance routing issues with separate /deploy requests.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_b64: Option<String>,
}

/// Adds the program's IDL to a finished build. It sets `idl` only: `success`, `stderr`
/// and `diagnostics` stay as the compiler left them. `slot` is the build's permit. Also
/// says whether the IDL step answered (see `idl::Outcome`).
async fn attach_idl(
    mut result: BuildResult,
    files: &Files,
    slot: OwnedSemaphorePermit,
) -> (BuildResult, bool) {
    let outcome = crate::idl::for_build(result.success, files, slot).await;
    let answered = outcome.answered();
    result.idl = outcome.into_idl();
    (result, answered)
}

/// The cache entry for a finished build. A build whose IDL step did not answer has
/// none, so the next request with the same files builds again.
fn cache_entry(uuid: String, result: &BuildResult, idl_answered: bool) -> Option<CachedBuild> {
    idl_answered.then(|| CachedBuild {
        uuid,
        success: result.success,
        stderr: result.stderr.clone(),
        diagnostics: result.diagnostics.clone(),
        idl: result.idl.clone(),
        created_at: Instant::now(),
    })
}

/// RAII guard that decrements active_builds counter on drop.
struct ActiveBuildGuard<'a>(&'a AtomicU64);

impl<'a> ActiveBuildGuard<'a> {
    fn new(counter: &'a AtomicU64) -> Self {
        counter.fetch_add(1, Ordering::Relaxed);
        Self(counter)
    }
}

impl Drop for ActiveBuildGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

pub struct BuildService {
    config: Arc<Config>,
    cache: Arc<BuildCache>,
    metrics: Arc<Metrics>,
    semaphore: Arc<Semaphore>,
}

impl BuildService {
    pub fn new(config: Arc<Config>, cache: Arc<BuildCache>, metrics: Arc<Metrics>) -> Self {
        let semaphore = Arc::new(Semaphore::new(config.max_concurrent_builds));
        Self {
            config,
            cache,
            metrics,
            semaphore,
        }
    }

    /// Validate file paths and contents.
    fn validate_files(files: &Files) -> Result<(), AppError> {
        if files.is_empty() {
            return Err(AppError::InvalidRequest("No files provided".into()));
        }
        if files.len() > MAX_FILE_COUNT {
            return Err(AppError::InvalidRequest(format!(
                "Exceeded maximum file count ({MAX_FILE_COUNT})"
            )));
        }

        static ALLOWED_REGEX: OnceLock<Regex> = OnceLock::new();
        let allowed_regex =
            ALLOWED_REGEX.get_or_init(|| Regex::new(r"^/src/[\w/-]+\.rs$").unwrap());

        let mut total_size: usize = 0;

        for [path, content] in files {
            if path.len() > MAX_PATH_LENGTH {
                return Err(AppError::InvalidRequest(format!(
                    "Path too long: {path} ({} chars, max {MAX_PATH_LENGTH})",
                    path.len()
                )));
            }
            if !allowed_regex.is_match(path) {
                return Err(AppError::InvalidRequest(format!(
                    "Invalid path: {path} (must match /src/<name>.rs)"
                )));
            }
            if path.contains("..") || path.contains("//") {
                return Err(AppError::InvalidRequest(format!(
                    "Path contains forbidden sequence: {path}"
                )));
            }
            if content.len() > MAX_FILE_SIZE {
                return Err(AppError::InvalidRequest(format!(
                    "File too large: {path} ({}KB, max {}KB)",
                    content.len() / 1024,
                    MAX_FILE_SIZE / 1024
                )));
            }
            total_size += content.len();
        }

        if total_size > MAX_TOTAL_SIZE {
            return Err(AppError::InvalidRequest(format!(
                "Total payload too large ({}KB, max {}KB)",
                total_size / 1024,
                MAX_TOTAL_SIZE / 1024
            )));
        }

        Ok(())
    }

    /// Content filter. Compile-time macros run on the host before any SBF code
    /// exists, so the SBF target doesn't contain them; `compiler_env` is what keeps
    /// the server's variables out of the compiler.
    fn check_blocked_patterns(files: &Files) -> Result<(), AppError> {
        for [path, content] in files {
            let file = path.trim_start_matches('/');
            if let Some(pattern) = RAW_PATTERNS.iter().find(|p| content.contains(**p)) {
                return Err(AppError::InvalidRequest(format!(
                    "Blocked pattern '{pattern}' found in {file}. \
                     Solana programs cannot use host system APIs."
                )));
            }
            let code = code_only(content).ok_or_else(|| {
                AppError::InvalidRequest(format!("Unterminated comment or string found in {file}."))
            })?;

            let compact: String = code.chars().filter(|c| !c.is_whitespace()).collect();
            let pattern = BLOCKED_PATTERNS.iter().find(|p| compact.contains(**p));
            if let Some(pattern) = pattern {
                return Err(AppError::InvalidRequest(format!(
                    "Blocked pattern '{pattern}' found in {file}. \
                     Solana programs cannot use host system APIs."
                )));
            }

            if opens_list(&code, BLOCKED_LIST_WORD) {
                return Err(AppError::InvalidRequest(format!(
                    "Blocked attribute '{BLOCKED_LIST_WORD}(...)' found in {file}. \
                     Unstable compiler features are not supported here. \
                     If it's your own function, rename it."
                )));
            }

            let words = || code.split(|c: char| !(c.is_alphanumeric() || c == '_'));
            if let Some(name) = words().find(|word| word.contains(BLOCKED_NAME_PART)) {
                return Err(AppError::InvalidRequest(format!(
                    "Blocked name '{name}' found in {file}. \
                     Custom compiler messages are not supported here. \
                     If it's your own name, rename it."
                )));
            }

            let identifier = words().find(|word| BLOCKED_IDENTIFIERS.contains(word));
            if let Some(identifier) = identifier {
                return Err(AppError::InvalidRequest(format!(
                    "Blocked name '{identifier}' found in {file}. \
                     Solana programs cannot use host system APIs. \
                     If it's your own variable, rename it."
                )));
            }
        }
        Ok(())
    }

    /// Set up build directory with template Cargo.toml, pre-built target/, and student files.
    fn setup_build_dir(config: &Config, uuid: &str, files: &Files) -> Result<PathBuf, AppError> {
        let build_dir = Path::new(&config.builds_dir).join(uuid);
        let src_dir = build_dir.join("src");
        fs::create_dir_all(&src_dir)
            .map_err(|e| AppError::Internal(anyhow!("Failed to create build dir: {e}")))?;

        // Copy Cargo.toml verbatim — the template already uses path = "src/lib.rs"
        // so the copied file is byte-identical to the pre-built one, preserving
        // all cargo fingerprints for dependency crates.
        let template_manifest = Path::new(&config.programs_dir).join("Cargo.toml");
        fs::copy(&template_manifest, build_dir.join("Cargo.toml"))
            .map_err(|e| AppError::Internal(anyhow!("Failed to copy template Cargo.toml: {e}")))?;

        // Copy Cargo.lock for --offline
        let template_lock = Path::new(&config.programs_dir).join("Cargo.lock");
        if template_lock.exists() {
            fs::copy(&template_lock, build_dir.join("Cargo.lock"))?;
        }

        // Copy pre-built target/ from the template so dependency crates are
        // already compiled. Uses --reflink=auto for CoW on supported FS,
        // falling back to regular copy on tmpfs. Dependencies are then warm and
        // only the student's leaf crate is (re)compiled per request; that cost is
        // dominated by [profile.release] in programs/Cargo.toml (relaxed in #776).
        // Measure it via academy_build_duration_seconds on /metrics — do not
        // assume a fixed figure.
        let template_target = Path::new(&config.programs_dir).join("target");
        if template_target.is_dir() {
            let build_target = build_dir.join("target");
            let status = std::process::Command::new("cp")
                .args(["--reflink=auto", "-a"])
                .arg(&template_target)
                .arg(&build_target)
                .status()
                .map_err(|e| AppError::Internal(anyhow!("Failed to run cp: {e}")))?;
            if !status.success() {
                return Err(AppError::Internal(anyhow!(
                    "Failed to copy template target directory (exit {})",
                    status.code().unwrap_or(-1)
                )));
            }
        }

        // Write student files
        for [path, content] in files {
            let relative_path = path.trim_start_matches('/');
            let file_path = build_dir.join(relative_path);
            if let Some(parent) = file_path.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::write(&file_path, content)?;
        }

        Ok(build_dir)
    }

    /// Run cargo-build-sbf with timeout. Returns (success, stderr, diagnostics).
    /// Diagnostics come only from a compiler run that ended on its own.
    async fn run_cargo_build_sbf(
        config: &Config,
        build_dir: &Path,
        files: &Files,
    ) -> (bool, String, Vec<Diagnostic>) {
        use tokio::io::AsyncReadExt;

        let manifest_path = build_dir.join("Cargo.toml");
        let manifest_str = match manifest_path.to_str() {
            Some(s) => s.to_owned(),
            None => {
                return (
                    false,
                    "Build path contains non-UTF8 characters".into(),
                    Vec::new(),
                )
            }
        };
        let build_dir_str = match build_dir.to_str() {
            Some(s) => s.to_owned(),
            None => {
                return (
                    false,
                    "Build path contains non-UTF8 characters".into(),
                    Vec::new(),
                )
            }
        };

        // cargo prints the directory in its resolved form.
        let resolved_dir = tokio::fs::canonicalize(build_dir).await.ok();
        let resolved_dir_str = resolved_dir.as_deref().and_then(Path::to_str);

        let parent_env = std::env::vars_os().filter_map(|(name, value)| {
            Some((name.into_string().ok()?, value.into_string().ok()?))
        });
        let mut child = match Command::new("cargo-build-sbf")
            .env_clear()
            .envs(compiler_env(parent_env))
            .args(cargo_build_sbf_args(&manifest_str, &build_dir_str))
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                return (
                    false,
                    format!("Failed to start cargo-build-sbf: {e}"),
                    Vec::new(),
                )
            }
        };

        // Read stderr concurrently to prevent pipe buffer deadlock
        let stderr_pipe = child.stderr.take();
        let stderr_task = tokio::spawn(async move {
            let mut buf = Vec::new();
            if let Some(mut pipe) = stderr_pipe {
                let _ = pipe.read_to_end(&mut buf).await;
            }
            String::from_utf8_lossy(&buf).to_string()
        });

        let timeout_duration = Duration::from_secs(config.build_timeout_secs);

        match tokio::time::timeout(timeout_duration, child.wait()).await {
            Ok(Ok(status)) => {
                let (stderr, diagnostics) = read_compiler_output(
                    &stderr_task.await.unwrap_or_default(),
                    &[&build_dir_str, resolved_dir_str.unwrap_or_default()],
                    files,
                    status.success(),
                )
                .await;
                // Trust the compiler's exit status AND require the artifact — never
                // infer success from stderr text, which fails OPEN on a linker
                // crash / OOM that matches no known pattern (#776 item 6).
                let so_path = build_dir.join(SO_FILENAME);
                (
                    build_succeeded(status.success(), &so_path),
                    stderr,
                    diagnostics,
                )
            }
            Ok(Err(e)) => (false, format!("Error waiting for build: {e}"), Vec::new()),
            Err(_) => {
                let _ = child.kill().await;
                let _ = stderr_task.await;
                (
                    false,
                    format!(
                        "Build timed out after {} seconds. \
                         Your program may be too complex or have circular dependencies.",
                        config.build_timeout_secs
                    ),
                    Vec::new(),
                )
            }
        }
    }

    /// Main build entry point.
    pub async fn build(
        &self,
        files: Files,
        existing_uuid: Option<String>,
    ) -> Result<BuildResult, AppError> {
        // 1. Validate
        Self::validate_files(&files)?;
        Self::check_blocked_patterns(&files)?;

        // 2. Check cache
        let file_hash = BuildCache::hash_files(&files);
        if let Some(cached) = self.cache.get(&file_hash, &self.config.builds_dir) {
            self.metrics.cache_hits.fetch_add(1, Ordering::Relaxed);
            info!(uuid = %cached.uuid, "Cache hit");
            // Include binary for cache hits too (binary is on the same instance)
            let binary_b64 = if cached.success {
                let so_path = Path::new(&self.config.builds_dir)
                    .join(&cached.uuid)
                    .join(SO_FILENAME);
                tokio::fs::read(&so_path)
                    .await
                    .ok()
                    .map(|bytes| STANDARD.encode(&bytes))
            } else {
                None
            };
            return Ok(BuildResult {
                success: cached.success,
                stderr: cached.stderr,
                diagnostics: cached.diagnostics,
                uuid: Some(cached.uuid),
                idl: cached.idl,
                binary_b64,
            });
        }
        self.metrics.cache_misses.fetch_add(1, Ordering::Relaxed);

        // 3. Resolve UUID
        let (uuid, respond_with_uuid) = match existing_uuid {
            Some(ref u) => {
                Uuid::try_parse(u).map_err(|_| AppError::InvalidRequest("Invalid UUID".into()))?;
                (u.clone(), false)
            }
            None => (Uuid::new_v4().to_string(), true),
        };

        // 4. Acquire semaphore. The permit is held through the IDL step.
        let permit = self
            .semaphore
            .clone()
            .try_acquire_owned()
            .map_err(|_| AppError::QueueFull)?;

        // 5. Setup build directory (synchronous FS work in spawn_blocking)
        let config = self.config.clone();
        let files_clone = files.clone();
        let uuid_clone = uuid.clone();
        let builds_dir = config.builds_dir.clone();
        let build_dir = tokio::task::spawn_blocking(move || {
            match Self::setup_build_dir(&config, &uuid_clone, &files_clone) {
                Ok(dir) => Ok(dir),
                Err(e) => {
                    // Clean up partial directory on setup failure
                    let partial = Path::new(&builds_dir).join(&uuid_clone);
                    let _ = fs::remove_dir_all(&partial);
                    Err(e)
                }
            }
        })
        .await
        .map_err(|e| AppError::Internal(anyhow!("Setup task panicked: {e}")))??;

        // 6. Run build (async subprocess — no spawn_blocking needed)
        let _active_guard = ActiveBuildGuard::new(&self.metrics.active_builds);
        let start = Instant::now();

        let (success, stderr, diagnostics) =
            Self::run_cargo_build_sbf(&self.config, &build_dir, &files).await;
        let duration = start.elapsed().as_secs_f64();

        // 7. Record metrics
        self.metrics.record_build_duration(duration);
        if success {
            self.metrics.builds_success.fetch_add(1, Ordering::Relaxed);
        } else if stderr.contains("timed out") {
            self.metrics.builds_timeout.fetch_add(1, Ordering::Relaxed);
        } else {
            self.metrics.builds_error.fetch_add(1, Ordering::Relaxed);
        }

        info!(uuid = %uuid, success, duration_secs = duration, "Build completed");

        // 8. Read binary before any cleanup (same instance has the file)
        let binary_b64 = if success {
            let so_path = build_dir.join(SO_FILENAME);
            match tokio::fs::read(&so_path).await {
                Ok(bytes) => Some(STANDARD.encode(&bytes)),
                Err(e) => {
                    tracing::warn!(uuid = %uuid, error = %e, "Failed to read .so for inline response");
                    None
                }
            }
        } else {
            None
        };

        // 9. Clean up build directory on failure
        if !success {
            let dir = build_dir.clone();
            let _ = tokio::task::spawn_blocking(move || fs::remove_dir_all(&dir)).await;
        }

        // 10. Read the IDL of a passed build, inside the same concurrency slot
        let (result, idl_answered) = attach_idl(
            BuildResult {
                success,
                stderr,
                diagnostics,
                uuid: respond_with_uuid.then(|| uuid.clone()),
                idl: None,
                binary_b64,
            },
            &files,
            permit,
        )
        .await;

        // 11. Cache result
        if let Some(entry) = cache_entry(uuid, &result, idl_answered) {
            self.cache.insert(file_hash, entry);
        }

        Ok(result)
    }

    /// Read compiled .so binary for deployment.
    pub async fn get_binary(&self, uuid: &str) -> Result<Vec<u8>, AppError> {
        Uuid::try_parse(uuid).map_err(|_| AppError::InvalidRequest("Invalid UUID".into()))?;

        let binary_path = Path::new(&self.config.builds_dir)
            .join(uuid)
            .join(SO_FILENAME);

        tokio::fs::read(&binary_path)
            .await
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::NotFound => {
                    AppError::NotFound("Program not built or build artifacts expired".into())
                }
                _ => AppError::Internal(e.into()),
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_files(paths_and_contents: &[(&str, &str)]) -> Files {
        paths_and_contents
            .iter()
            .map(|(p, c)| [p.to_string(), c.to_string()])
            .collect()
    }

    #[test]
    fn validate_rejects_empty_files() {
        assert!(BuildService::validate_files(&vec![]).is_err());
    }

    #[test]
    fn validate_rejects_too_many_files() {
        let files: Files = (0..65)
            .map(|i| [format!("/src/f{i}.rs"), "// ok".into()])
            .collect();
        assert!(BuildService::validate_files(&files).is_err());
    }

    #[test]
    fn validate_rejects_path_traversal() {
        assert!(
            BuildService::validate_files(&make_files(&[("/src/../etc/passwd", "bad")])).is_err()
        );
    }

    #[test]
    fn validate_rejects_double_slash() {
        assert!(BuildService::validate_files(&make_files(&[("/src//lib.rs", "ok")])).is_err());
    }

    #[test]
    fn validate_rejects_non_rs_files() {
        assert!(BuildService::validate_files(&make_files(&[("/src/lib.toml", "ok")])).is_err());
    }

    #[test]
    fn validate_rejects_oversized_file() {
        let big = "x".repeat(MAX_FILE_SIZE + 1);
        assert!(BuildService::validate_files(&make_files(&[("/src/lib.rs", &big)])).is_err());
    }

    #[test]
    fn validate_accepts_valid_files() {
        let files = make_files(&[
            ("/src/lib.rs", "use solana_program;"),
            ("/src/state.rs", "struct Foo;"),
        ]);
        assert!(BuildService::validate_files(&files).is_ok());
    }

    #[test]
    fn blocked_pattern_std_process() {
        let files = make_files(&[("/src/lib.rs", "use std::process::Command;")]);
        let result = BuildService::check_blocked_patterns(&files);
        assert!(result.is_err());
        assert!(format!("{}", result.unwrap_err()).contains("std::process"));
    }

    #[test]
    fn blocked_pattern_std_fs() {
        assert!(BuildService::check_blocked_patterns(&make_files(&[(
            "/src/lib.rs",
            "use std::fs::read;"
        )]))
        .is_err());
    }

    fn is_blocked(source: &str) -> bool {
        BuildService::check_blocked_patterns(&make_files(&[("/src/lib.rs", source)])).is_err()
    }

    #[test]
    fn host_read_macros_are_blocked_however_they_are_spelled() {
        for source in [
            r#"const K: &str = env!("KEY");"#,
            r#"const K: &str = env ! ("KEY");"#,
            r#"const K: &str = env
                !("KEY");"#,
            r#"const K: &str = env /* gap */ ! ("KEY");"#,
            r#"const K: &str = core::env!["KEY"];"#,
            r#"const K: Option<&str> = option_env ! ("KEY");"#,
            r#"const F: &str = include_str ! ("/etc/hostname");"#,
            r#"const F: &[u8] = include_bytes ! ("/etc/hostname");"#,
            r#"include!("/etc/hostname");"#,
            r#"const K: &str = r#env!("KEY");"#,
        ] {
            assert!(is_blocked(source), "should block: {source}");
        }
    }

    #[test]
    fn host_read_macros_cannot_be_renamed_or_passed_along() {
        for source in [
            r#"use std::env as read; const K: &str = read!("KEY");"#,
            r#"use std::{env as read}; const K: &str = read!("KEY");"#,
            r#"macro_rules! call { ($m:ident) => { $m!("KEY") } } const K: &str = call!(env);"#,
        ] {
            assert!(is_blocked(source), "should block: {source}");
        }
    }

    #[test]
    fn compiler_message_attributes_are_blocked_however_they_are_spelled() {
        for source in [
            r#"#[diagnostic::on_unimplemented(label = "x")] pub trait T {}"#,
            r#"# [ diagnostic :: on_unimplemented ( label = "x" ) ] pub trait T {}"#,
            r#"#[cfg_attr(all(), diagnostic::on_unimplemented(label = "x"))] pub trait T {}"#,
            r#"#[diagnostic::r#on_unimplemented(label = "x")] pub trait T {}"#,
            r#"macro_rules! m { ($a:ident, $b:ident) => { #[$a::$b(label = "x")] pub trait T {} } } m!(diagnostic, on_unimplemented);"#,
            r#"#![feature(rustc_attrs)] #[rustc_on_unimplemented(label = "x")] pub trait T {}"#,
        ] {
            assert!(is_blocked(source), "should block: {source}");
        }
    }

    // rustc prints an `on_unimplemented` label as written, so a line break in it
    // starts a line of the learner's choosing at column 0. Both fixtures were
    // built with the real toolchain.
    #[test]
    fn the_label_line_break_fixtures_are_refused_before_the_build() {
        for source in [
            include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/fixtures/diagnostics/label_forged_header/lib.rs"
            )),
            include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/tests/fixtures/diagnostics/label_fake_rows/lib.rs"
            )),
        ] {
            assert!(is_blocked(source), "should block: {source}");
        }
    }

    #[test]
    fn unstable_feature_gates_are_blocked_however_they_are_spelled() {
        for source in [
            "#![feature(rustc_attrs)]\npub fn f() {}",
            "#! [ feature ( rustc_attrs ) ]",
            "#![cfg_attr(all(), feature(rustc_attrs))]",
            "#![feature /* gap */ (rustc_attrs)]",
            "#![r#feature(rustc_attrs)]",
            r#"#![feature(macro_metavar_expr_concat)]
macro_rules! m { ($a:ident, $b:ident) => { const F: &str = ${concat($a, $b)}!("/etc/hostname"); } }
m!(inc, lude_str);"#,
            r#"#![feature(macro_metavar_expr_concat)]
macro_rules! m { ($a:ident, $b:ident) => { #[diagnostic::${concat($a, $b)}(label = "x")] pub trait T {} } }
m!(on_, unimplemented);"#,
        ] {
            assert!(is_blocked(source), "should block: {source}");
        }
    }

    // rustc's lexer counts U+200E and U+200F as whitespace; char::is_whitespace
    // does not.
    #[test]
    fn rustc_only_whitespace_does_not_split_a_blocked_name() {
        for gap in ['\u{200E}', '\u{200F}'] {
            for source in [
                format!("#![feature{gap}(rustc_attrs)]"),
                format!("#![feature{gap}{gap}(macro_metavar_expr_concat)]"),
                format!("use std{gap}::process::Command;"),
                format!("use std::{gap}fs::read;"),
            ] {
                assert!(is_blocked(&source), "should block: {source:?}");
            }
        }
    }

    #[test]
    fn module_path_attributes_are_blocked() {
        for source in [
            r#"#[path = "/etc/hostname"] mod m;"#,
            r#"# [ path = "/etc/hostname" ] mod m;"#,
            r#"#[cfg_attr(all(), path = "/etc/hostname")] mod m;"#,
        ] {
            assert!(is_blocked(source), "should block: {source}");
        }
    }

    #[test]
    fn blocked_paths_are_matched_across_whitespace() {
        assert!(is_blocked("use std :: process :: Command;"));
        assert!(is_blocked("use std::\n  fs::read;"));
    }

    #[test]
    fn hiding_code_behind_a_quote_or_comment_marker_does_not_work() {
        for source in [
            r#"const Q: char = '"'; const K: &str = env ! ("KEY");"#,
            r#"const S: &str = "//"; const K: &str = env ! ("KEY");"#,
            r#"const S: &str = "/*"; const K: &str = env ! ("KEY");"#,
            r##"const S: &str = r#"a"#; const K: &str = env ! ("KEY");"##,
            r#"const S: &[u8] = b"a\""; const K: &str = env ! ("KEY");"#,
            r#"fn f<'a>(x: &'a str) -> &'a str { x } const K: &str = env ! ("KEY");"#,
            "/* a /* nested */ b */ const K: &str = env ! (\"KEY\");",
            r#"/* never closed env ! ("KEY")"#,
            r#"const S: &str = "never closed env ! ("#,
        ] {
            assert!(is_blocked(source), "should block: {source}");
        }
    }

    #[test]
    fn ordinary_programs_are_not_blocked_by_words_in_comments_or_strings() {
        for source in [
            "// include the rent and read env vars\nstruct A;",
            "/* see the env! macro and #[path = \"x\"] */ struct A;",
            r#"const NOTE: &str = "include this env! macro, path = x";"#,
            r##"const NOTE: &str = r#"include the file"#;"##,
            "let environment = 1; let include_fee = 2; let env_name = 3; let path_len = 4;",
            "// on_unimplemented is not used here\nstruct A;",
            "#![cfg_attr(not(feature = \"std\"), no_std)]\n#[cfg(not(feature = \"no-entrypoint\"))] struct A;",
            "let feature_flag = 1; let features = [0u8; 2]; // a feature(x) note",
            r#"const S: &str = "diagnostic::on_unimplemented";"#,
            "fn f<'a>(x: &'a str) -> &'a str { x } const Q: char = '\\''; const N: u8 = b'x';",
        ] {
            assert!(!is_blocked(source), "should allow: {source}");
        }
    }

    #[test]
    fn earlier_raw_patterns_still_reject_even_inside_comments() {
        assert!(is_blocked(
            r#"// env!("KEY")
struct A;"#
        ));
        assert!(is_blocked(r#"const S: &str = "include_str!";"#));
    }

    #[test]
    fn compiler_env_keeps_only_the_toolchain_variables() {
        let parent = [
            ("PATH", "/bin"),
            ("HOME", "/home/academy"),
            ("CARGO_HOME", "/home/academy/.cargo"),
            ("RUSTUP_HOME", "/home/academy/.rustup"),
            ("ACADEMY_API_KEY", "dummy-marker"),
            ("ALLOWED_ORIGIN", "https://example.test"),
            ("K_SERVICE", "svc"),
            ("SOME_FUTURE_SECRET", "dummy-marker"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()));
        let kept = compiler_env(parent.into_iter());
        let names: Vec<&str> = kept.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(names, ["PATH", "HOME", "CARGO_HOME", "RUSTUP_HOME"]);
        assert!(kept.iter().all(|(_, v)| v != "dummy-marker"));
    }

    #[test]
    fn build_command_targets_sbpf_v3_like_the_dockerfile_pre_cache() {
        assert_eq!(
            cargo_build_sbf_args("/b/Cargo.toml", "/b"),
            [
                "--arch",
                "v3",
                "--tools-version",
                "v1.56",
                "--manifest-path",
                "/b/Cargo.toml",
                "--sbf-out-dir",
                "/b",
                "--offline",
            ]
        );

        let dockerfile = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/Dockerfile"));
        let pre_cache = format!(
            "RUN cargo-build-sbf --arch {SBPF_ARCH} --tools-version {TOOLS_VERSION} \
             --manifest-path programs/Cargo.toml"
        );
        assert!(
            dockerfile.lines().any(|line| line == pre_cache),
            "the Dockerfile pre-cache line must be: {pre_cache}"
        );
    }

    #[test]
    fn allowed_content_passes() {
        let files = make_files(&[(
            "/src/lib.rs",
            "use anchor_lang::prelude::*;\ndeclare_id!(\"...\");",
        )]);
        assert!(BuildService::check_blocked_patterns(&files).is_ok());
    }

    #[test]
    fn build_result_always_carries_a_diagnostics_array() {
        let result = BuildResult {
            success: true,
            stderr: String::new(),
            diagnostics: Vec::new(),
            uuid: None,
            idl: None,
            binary_b64: None,
        };
        let json = serde_json::to_value(&result).unwrap();
        assert_eq!(json["diagnostics"], serde_json::json!([]));
    }

    #[test]
    fn the_idl_field_keeps_its_name_and_shape() {
        let idl = serde_json::json!({
            "address": "Cv7XRkh4Gmko75pqa6aoJWjCVDh8zDb5uUoMVhnvVDkX",
            "metadata": { "name": "first_program", "version": "0.1.0", "spec": "0.1.0" },
            "instructions": [{ "name": "ping", "args": [{ "name": "n", "type": "u8" }] }],
        });
        let result = |idl| BuildResult {
            success: true,
            stderr: String::new(),
            diagnostics: Vec::new(),
            uuid: None,
            idl,
            binary_b64: None,
        };
        let text = serde_json::value::RawValue::from_string(idl.to_string()).unwrap();
        let with_idl = serde_json::to_value(result(Some(text))).unwrap();
        assert_eq!(with_idl["idl"], idl);
        let without_idl = serde_json::to_value(result(None)).unwrap();
        assert!(without_idl.as_object().unwrap().contains_key("idl"));
        assert_eq!(without_idl["idl"], serde_json::Value::Null);
    }

    #[tokio::test]
    async fn the_idl_step_never_changes_the_build_outcome() {
        let first_lesson = include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/idl/first_program/lib.rs"
        ));
        let no_idl = format!("{first_lesson}macro_rules! m {{ () => {{}}; }}\n");
        // The first lesson as the web app sends it for a deploy.
        let deploy = vec![
            (
                "/src/lib.rs",
                include_str!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/tests/fixtures/idl/first_lesson_deploy/lib.rs"
                )),
            ),
            (
                "/src/_verify.rs",
                include_str!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/tests/fixtures/idl/first_lesson_deploy/_verify.rs"
                )),
            ),
            (
                "/src/_nonce.rs",
                include_str!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/tests/fixtures/idl/first_lesson_deploy/_nonce.rs"
                )),
            ),
        ];
        let compiled = |success: bool| BuildResult {
            success,
            stderr: "warning: unused variable: `x`".into(),
            diagnostics: vec![Diagnostic {
                file: "/src/lib.rs".into(),
                line: 7,
                col: 9,
                end_line: 7,
                end_col: 10,
                level: crate::diagnostics::Level::Warning,
                code: None,
                message: "unused variable: `x`".into(),
            }],
            uuid: Some("8d2f1c1e-1d0a-4c55-9a43-0d1e1b6a0c11".into()),
            idl: None,
            binary_b64: success.then(|| "AAEC".into()),
        };
        // (request files, build passed, IDL expected)
        for (files, success, has_idl) in [
            (vec![("/src/lib.rs", first_lesson)], true, true),
            (vec![("/src/lib.rs", no_idl.as_str())], true, false),
            (vec![("/src/lib.rs", first_lesson)], false, false),
            (deploy.clone(), true, true),
            (deploy.clone(), false, false),
        ] {
            let before = compiled(success);
            let slot = Arc::new(Semaphore::new(1)).try_acquire_owned().unwrap();
            let files = make_files(&files);
            let (after, idl_answered) = attach_idl(before.clone(), &files, slot).await;
            assert!(idl_answered, "success = {success}");
            assert_eq!(after.success, before.success);
            assert_eq!(after.stderr, before.stderr);
            assert_eq!(after.diagnostics, before.diagnostics);
            assert_eq!(after.uuid, before.uuid);
            assert_eq!(after.binary_b64, before.binary_b64);
            assert_eq!(after.idl.is_some(), has_idl, "success = {success}");
            // The JSON text is an IDL object.
            if let Some(idl) = &after.idl {
                let idl: serde_json::Value = serde_json::from_str(idl.get()).unwrap();
                assert!(idl["instructions"].is_array());
            }
        }
    }

    #[test]
    fn a_build_whose_idl_step_did_not_answer_is_not_cached() {
        let idl = serde_json::value::RawValue::from_string("{}".into()).unwrap();
        let result = |idl| BuildResult {
            success: true,
            stderr: String::new(),
            diagnostics: Vec::new(),
            uuid: None,
            idl,
            binary_b64: None,
        };
        assert!(cache_entry("a".into(), &result(None), false).is_none());
        // An answer of no IDL is kept.
        let entry = cache_entry("a".into(), &result(None), true).unwrap();
        assert!(entry.idl.is_none());
        let entry = cache_entry("a".into(), &result(Some(idl)), true).unwrap();
        assert_eq!(entry.idl.unwrap().get(), "{}");
    }

    /// A cached build answers with the IDL in its cache entry.
    #[tokio::test]
    async fn a_cache_hit_carries_the_cached_idl() {
        let uuid = Uuid::new_v4().to_string();
        let builds_dir = std::env::temp_dir().join(format!("idl-cache-{uuid}"));
        let build_dir = builds_dir.join(&uuid);
        fs::create_dir_all(&build_dir).unwrap();
        fs::write(build_dir.join(SO_FILENAME), b"elf").unwrap();

        let config = Config {
            api_key: "test".into(),
            allowed_origin: "http://localhost".into(),
            port: 0,
            max_concurrent_builds: 1,
            build_timeout_secs: 1,
            cache_ttl_secs: 60,
            log_format: crate::config::LogFormat::Json,
            programs_dir: "programs".into(),
            builds_dir: builds_dir.to_str().unwrap().into(),
        };
        let cache = Arc::new(BuildCache::new(60));
        let files = make_files(&[("/src/lib.rs", "use anchor_lang::prelude::*;")]);
        let idl = serde_json::value::RawValue::from_string(r#"{"address":"x"}"#.into()).unwrap();
        let built = BuildResult {
            success: true,
            stderr: String::new(),
            diagnostics: Vec::new(),
            uuid: None,
            idl: Some(idl),
            binary_b64: None,
        };
        let entry = cache_entry(uuid, &built, true).unwrap();
        cache.insert(BuildCache::hash_files(&files), entry);

        let metrics = Arc::new(Metrics::new());
        let service = BuildService::new(Arc::new(config), cache, metrics.clone());
        let result = service.build(files, None).await.unwrap();
        fs::remove_dir_all(&builds_dir).unwrap();

        assert_eq!(metrics.cache_hits.load(Ordering::Relaxed), 1);
        assert!(result.success);
        assert_eq!(result.binary_b64.unwrap(), STANDARD.encode(b"elf"));
        assert_eq!(result.idl.unwrap().get(), r#"{"address":"x"}"#);
    }

    // --- #776 item 6: success is exit-status + artifact, never stderr inference ---

    /// A path guaranteed to exist during the test (this crate's own manifest).
    fn existing_path() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml")
    }

    #[test]
    fn build_succeeds_only_on_zero_exit_with_artifact() {
        assert!(build_succeeded(true, &existing_path()));
    }

    #[test]
    fn build_fails_closed_on_nonzero_exit_even_with_artifact() {
        // The exact regression: a failing build whose stderr matched no known
        // pattern used to report success. A non-zero exit is now always a failure,
        // regardless of any leftover .so.
        assert!(!build_succeeded(false, &existing_path()));
    }

    #[test]
    fn build_fails_closed_on_zero_exit_without_artifact() {
        // A "clean" exit that produced no binary (e.g. a silent linker/OOM abort)
        // is a failure — we never report success without the .so.
        let missing = Path::new("/nonexistent/academy_program.so");
        assert!(!build_succeeded(true, missing));
    }

    #[test]
    fn build_fails_closed_on_nonzero_exit_without_artifact() {
        let missing = Path::new("/nonexistent/academy_program.so");
        assert!(!build_succeeded(false, missing));
    }
}
