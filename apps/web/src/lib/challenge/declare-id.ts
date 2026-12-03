/**
 * Put a program id into a crate root's `declare_id!`.
 *
 * The build and the downloadable project both use it, so the id in the file
 * the learner downloads is the id the build was made with.
 *
 * A call written over several lines keeps its line breaks, so the lines below
 * it keep their numbers for the compiler's positions.
 */
export function setDeclareId(source: string, programId: string): string {
  return source.replace(
    /declare_id!\s*\(\s*"[^"]*"\s*\)/,
    (found) =>
      `declare_id!("${programId}")${"\n".repeat(found.split("\n").length - 1)}`
  );
}
