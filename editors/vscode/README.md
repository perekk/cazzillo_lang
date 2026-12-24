# Cazzillo Lang for VS Code

Syntax highlighting for `.cazz` files: comments, strings with macro
splices, lit-words and definitions, set-words, numbers, types
(including the signed types and `2Long`), keywords, the core library
words, casts and operators. It is a lexical grammar, like the one in
Cazzillo Studio: it colours the stable surface of the language and
does not pretend to be a second parser, so words you define yourself
are coloured as ordinary variables, while the name in a definition
(`'name :[ ... ]`) stands out.

## Install

Download `cazzillo-0.1.0.vsix`, then in VS Code (or OSS Code) open
the Extensions view, choose **Install from VSIX...** from the `...`
menu and pick the file. From a terminal:

```sh
code --install-extension cazzillo-0.1.0.vsix
```

## Build the .vsix yourself

```sh
sh editors/vscode/package.sh
```

No npm dependency: a `.vsix` is a zip with a manifest, and the
script assembles it with `zip`.

## Regenerate the grammar

The word lists in `syntaxes/cazzillo.tmLanguage.json` are generated
from the compiler, not maintained by hand: types and casts come from
the vocabulary, library words from `lib/core.cazz` and
`lib/std.cazz`. When the language grows, rerun:

```sh
deno run --allow-read --allow-write editors/vscode/generate.ts
```

and commit the regenerated grammar with the language change.
