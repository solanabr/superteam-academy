mod _verify;

#[diagnostic::on_unimplemented(message = "x\n --> src/lib.rs:1:1\n  |\n1 | y")]
pub trait Shape {}

pub struct Circle;

impl Shape for &Circle {}
