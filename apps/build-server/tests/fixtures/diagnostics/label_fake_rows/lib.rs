mod _verify;

#[diagnostic::on_unimplemented(label = "x\nhelp: y\n  |\n4 |     fake // HX")]
pub trait Shape {}

pub struct Circle;

fn needs<T: Shape>(_t: T) {}

pub fn go() {
    needs(Circle);
}
