use super::*; // HX
fn needs<T: Shape>(_t: T) {} // HX
pub fn check() { // HX
    needs(&Circle); // HX
} // HX
