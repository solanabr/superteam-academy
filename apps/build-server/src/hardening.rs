//! Process hardening, applied once at start before the server reads any request.

/// Makes this process non-dumpable, so its `/proc/<pid>` files belong to root.
#[cfg(target_os = "linux")]
pub fn make_non_dumpable() -> std::io::Result<()> {
    // SAFETY: PR_SET_DUMPABLE takes integer arguments only and touches no memory.
    let result = unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) };
    if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

/// Local development on macOS has no `/proc`.
#[cfg(not(target_os = "linux"))]
pub fn make_non_dumpable() -> std::io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn main_makes_the_process_non_dumpable_before_anything_else() {
        let main = include_str!("main.rs");
        let body = &main[main.find("async fn main() {").expect("main")..];
        let hardening = body
            .find("hardening::make_non_dumpable()")
            .expect("main calls hardening::make_non_dumpable()");
        let config = body.find("Config::from_env()").expect("main reads config");
        assert!(hardening < config, "make the process non-dumpable first");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_process_is_not_dumpable_after_the_call() {
        super::make_non_dumpable().unwrap();
        // SAFETY: PR_GET_DUMPABLE takes integer arguments only.
        let dumpable = unsafe { libc::prctl(libc::PR_GET_DUMPABLE, 0, 0, 0, 0) };
        assert_eq!(dumpable, 0);
    }
}
