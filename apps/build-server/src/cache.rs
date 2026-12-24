use crate::diagnostics::Diagnostic;

use parking_lot::RwLock;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::Path;
use std::time::{Duration, Instant};

pub type Files = Vec<[String; 2]>;

#[derive(Clone, Debug, Serialize)]
pub struct CachedBuild {
    pub uuid: String,
    pub success: bool,
    pub stderr: String,
    pub diagnostics: Vec<Diagnostic>,
    /// The IDL as JSON text, as `BuildResult::idl` has it.
    pub idl: Option<Box<serde_json::value::RawValue>>,
    #[serde(skip)]
    pub created_at: Instant,
}

pub struct BuildCache {
    inner: RwLock<HashMap<[u8; 32], CachedBuild>>,
    ttl: Duration,
}

impl BuildCache {
    pub fn new(ttl_secs: u64) -> Self {
        Self {
            inner: RwLock::new(HashMap::new()),
            ttl: Duration::from_secs(ttl_secs),
        }
    }

    /// The cache key of a request's files. The length of each path and content goes before
    /// its bytes, so the key also holds where each one starts and ends.
    pub fn hash_files(files: &Files) -> [u8; 32] {
        let mut sorted: Vec<_> = files.iter().collect();
        sorted.sort_by(|a, b| a[0].cmp(&b[0]));

        let mut hasher = Sha256::new();
        for text in sorted.into_iter().flatten() {
            hasher.update((text.len() as u64).to_le_bytes());
            hasher.update(text.as_bytes());
        }
        hasher.finalize().into()
    }

    pub fn get(&self, hash: &[u8; 32], builds_dir: &str) -> Option<CachedBuild> {
        let inner = self.inner.read();
        let entry = inner.get(hash)?;

        if entry.created_at.elapsed() > self.ttl {
            return None;
        }

        if entry.success {
            let so_path = Path::new(builds_dir)
                .join(&entry.uuid)
                .join("academy_program.so");
            if !so_path.exists() {
                return None;
            }
        }

        Some(entry.clone())
    }

    pub fn insert(&self, hash: [u8; 32], build: CachedBuild) {
        self.inner.write().insert(hash, build);
    }

    pub fn evict_expired(&self) -> usize {
        let mut inner = self.inner.write();
        let before = inner.len();
        inner.retain(|_, v| v.created_at.elapsed() <= self.ttl);
        before - inner.len()
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.inner.read().is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hash_is_deterministic() {
        let files = vec![
            ["/src/lib.rs".into(), "fn main() {}".into()],
            ["/src/state.rs".into(), "struct Foo;".into()],
        ];
        let h1 = BuildCache::hash_files(&files);
        let h2 = BuildCache::hash_files(&files);
        assert_eq!(h1, h2);
    }

    #[test]
    fn hash_is_order_independent() {
        let files_a = vec![
            ["/src/lib.rs".into(), "fn main() {}".into()],
            ["/src/state.rs".into(), "struct Foo;".into()],
        ];
        let files_b = vec![
            ["/src/state.rs".into(), "struct Foo;".into()],
            ["/src/lib.rs".into(), "fn main() {}".into()],
        ];
        assert_eq!(
            BuildCache::hash_files(&files_a),
            BuildCache::hash_files(&files_b)
        );
    }

    #[test]
    fn hash_changes_with_content() {
        let files_a = vec![["/src/lib.rs".into(), "v1".into()]];
        let files_b = vec![["/src/lib.rs".into(), "v2".into()]];
        assert_ne!(
            BuildCache::hash_files(&files_a),
            BuildCache::hash_files(&files_b)
        );
    }

    #[test]
    fn hash_changes_with_the_split_into_files() {
        let two_files = vec![
            ["/src/lib.rs".into(), "X".into()],
            ["/src/m.rs".into(), "Y".into()],
        ];
        let one_file = vec![["/src/lib.rs".into(), "X\0/src/m.rs\0Y".into()]];
        assert_ne!(
            BuildCache::hash_files(&two_files),
            BuildCache::hash_files(&one_file)
        );
    }

    #[test]
    fn cache_insert_and_get() {
        let cache = BuildCache::new(60);
        let hash = [0u8; 32];
        let build = CachedBuild {
            uuid: "test".into(),
            success: false,
            stderr: "error".into(),
            diagnostics: Vec::new(),
            idl: None,
            created_at: Instant::now(),
        };
        cache.insert(hash, build);
        let result = cache.get(&hash, "/nonexistent");
        assert!(result.is_some());
        assert_eq!(result.unwrap().uuid, "test");
    }

    #[test]
    fn cache_returns_the_stored_diagnostics() {
        let diagnostics = vec![Diagnostic {
            file: "/src/lib.rs".into(),
            line: 2,
            col: 5,
            end_line: 2,
            end_col: 9,
            level: crate::diagnostics::Level::Error,
            code: Some("E0425".into()),
            message: "cannot find function `ping` in this scope".into(),
        }];
        let cache = BuildCache::new(60);
        cache.insert(
            [1u8; 32],
            CachedBuild {
                uuid: "test".into(),
                success: false,
                stderr: "error".into(),
                diagnostics: diagnostics.clone(),
                idl: None,
                created_at: Instant::now(),
            },
        );
        let cached = cache.get(&[1u8; 32], "/nonexistent").unwrap();
        assert_eq!(cached.diagnostics, diagnostics);
    }

    #[test]
    fn evict_expired_entries() {
        let cache = BuildCache::new(0);
        let hash = [0u8; 32];
        cache.insert(
            hash,
            CachedBuild {
                uuid: "old".into(),
                success: false,
                stderr: "".into(),
                diagnostics: Vec::new(),
                idl: None,
                created_at: Instant::now() - Duration::from_secs(1),
            },
        );
        let evicted = cache.evict_expired();
        assert_eq!(evicted, 1);
        assert!(cache.is_empty());
    }
}
