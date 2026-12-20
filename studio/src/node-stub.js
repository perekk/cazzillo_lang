// Empty stand-in for Node builtins ("fs", "crypto") that the old
// Emscripten glue in the npm "dasm" package require()s behind runtime
// environment checks. In the browser those code paths never run, but
// the bundler still needs something to resolve them to.
export default {};
