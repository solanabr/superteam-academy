#[allow(dead_code)]
mod _verify;

pub fn takes(x: u64) -> u64 {
    x
}

pub fn caller() -> u64 {
    takes("a")
}
