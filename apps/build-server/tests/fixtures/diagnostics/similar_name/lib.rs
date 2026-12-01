#[allow(dead_code)]
mod _verify;

pub fn ping() -> u64 {
    1
}

pub fn caller() -> u64 {
    pong()
}
