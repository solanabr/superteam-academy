mod _verify;

#[diagnostic::on_unimplemented(label = "x\nerror: y")]
pub trait Shape {}

pub struct Circle;

impl Shape for Circle {}
