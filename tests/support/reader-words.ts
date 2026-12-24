// What "readers forget" takes on the command line, pinned for
// ./setup.sh (tests/quickstart.test.ts) and for the command of the
// image (tests/readers.test.ts): both take exactly these.
//
// A link: "default", the name of a named link, or "instance.tag:link"
// as list prints it. Lower case letters, digits, "-", "." and ":",
// starting with a letter or a digit.
// A reader: 1 to 32 letters, digits, "-" or "_", starting with a
// letter or a digit, in any case of letters.
export const WORDS: { taken: string[][]; refused: string[][] } = {
  taken: [
    ["default"],
    ["claude", "digest"],
    ["my-link", "my_task"],
    ["friend-a.0a1b2c:default", "Claude"],
    ["personal.ffffff:claude", "a-1_b"],
    ["0", "0"],
    ["claude", "a".repeat(32)]
  ],
  refused: [
    [""], ["-x"], ["--help"], [".x"], [":x"], ["Claude"], ["a_b"],
    ["a b"], ["a;b"], ["a/b"], ["a$b"], ["*"],
    ["claude", ""], ["claude", "-x"], ["claude", "_x"], ["claude", "a.b"],
    ["claude", "a:b"], ["claude", "a b"], ["claude", "a".repeat(33)]
  ]
};
