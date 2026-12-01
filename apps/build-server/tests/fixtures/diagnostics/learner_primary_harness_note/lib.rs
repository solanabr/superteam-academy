#[allow(dead_code)]
mod _verify;

pub fn caller() -> u64 {
    _verify::helper(1u32)
}
