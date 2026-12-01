#[allow(dead_code)]
mod _verify;

pub fn show() -> String {
    format!("{:?}", _verify::Secret { level: 7 })
}
