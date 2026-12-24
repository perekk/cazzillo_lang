// CodeMirror 6 editor for Cazzillo Studio.
//
// This module is bundled as a separate dist/editor.js chunk and loaded
// dynamically by main.js. That isolation is deliberate: if a future
// CodeMirror upgrade breaks in some browser, the studio still opens
// with the plain textarea fallback and reports the editor failure in
// its console instead of presenting a mute page.

import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
    bracketMatching,
    defaultHighlightStyle,
    indentOnInput,
    LanguageSupport,
    StreamLanguage,
    syntaxHighlighting,
} from "@codemirror/language";
import { lintGutter, setDiagnostics } from "@codemirror/lint";
import { EditorState } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import {
    drawSelection,
    EditorView,
    highlightActiveLine,
    highlightActiveLineGutter,
    keymap,
    lineNumbers,
} from "@codemirror/view";

const KEYWORDS = new Set([
    "include", "if", "either", "while", "loop", "foreach", "forval",
    "struct", "new", "array", "rom-array", "define", "def", "asm", "naked", "sim", "infix",
    "postfix", "priority", "inline", "noinline", "local", "global", "error", "gensym",
    "change", "at",
]);
const BUILTINS = new Set([
    "print", "prin", "print-values", "prin-values", "emit", "poke", "peek", "inc", "dec",
    "drop", "nl", "and", "or", "not", "band", "bor", "bxor", "bnot", "shl", "shr",
]);
const TYPES = new Set(["Number", "Byte", "Long", "Bool", "String", "Addr", "Word", "any"]);
const WORD = "[A-Za-z_][A-Za-z0-9_?!<>=-]*";

// A deliberately small StreamLanguage: Cazzillo syntax is word/block
// based and definitions in scope can change parsing, so this mode
// highlights the stable lexical layer (comments, strings, numbers,
// lit-words, set-words, splices, known vocabulary and types) without
// pretending to be a second parser for the language.
const cazzilloLanguage = StreamLanguage.define({
    name: "cazzillo",
    startState: () => ({}),
    token(stream) {
        if (stream.eatSpace()) return null;

        // Both comment spellings accepted by cazz.ts.
        if (stream.match(/^;.*/) || stream.match(/^\/\/.*/)) return "comment";

        // Strings, including backslash escapes.
        if (stream.match(/^"(?:\\.|[^"\\])*"?/)) return "string";

        // Macro splice: {name}. The braces are part of the token.
        if (stream.match(new RegExp(`^\\{${WORD}\\}`))) return "meta";

        // Numbers accepted by the compiler: decimal, 0x hex, 0b binary.
        // $hex is highlighted too because it appears in inline asm and
        // in C64 address comments/code copied from 6502 material.
        if (stream.match(/^-?(?:0x[0-9a-fA-F]+|0b[01]+|\d+)\b/) ||
            stream.match(/^\$[0-9a-fA-F]+\b/)) {
            return "number";
        }

        // Quoted word literal: 'name'
        if (stream.match(new RegExp(`^'${WORD}'`))) return "atom";

        // Lit-word. It is a definition when a ref-block follows
        // ('name :[ ... ]), otherwise a quoted/introduced name.
        const litWord = stream.match(new RegExp(`^'${WORD}`));
        if (litWord) {
            return stream.match(/^\s*:\[/, false) ? "variableName.definition" : "variableName.special";
        }

        // Set-word / assignment target: name:
        if (stream.match(new RegExp(`^${WORD}:`))) return "variableName.definition";

        const word = stream.match(new RegExp(`^${WORD}`));
        if (word) {
            const text = word[0];
            if (text === "true" || text === "false") return "atom";
            if (TYPES.has(text)) return "typeName";
            if (KEYWORDS.has(text)) return "keyword";
            if (BUILTINS.has(text)) return "builtin";
            return "variableName";
        }

        // Operators and punctuation, including the !<, !n, !l,
        // !bool, !str, !word and !addr casts, . joins, # length
        // and the block brackets.
        if (stream.match(/^(?:!bool|!word|!addr|!str|!<=|!<|!>=|!>|!n|!l|<=|>=|<>|!=|[+\-*/%=<>!#.:[\]{}(),])/)) {
            return "operator";
        }

        stream.next();
        return null;
    },
    languageData: {
        commentTokens: { line: ";" },
        closeBrackets: { brackets: ["(", "[", "{", '"'] },
    },
});

const studioTheme = EditorView.theme({
    "&": {
        height: "55vh",
        backgroundColor: "#0f0f1e",
        color: "#d6e4ff",
        border: "1px solid #334",
        fontSize: "13px",
    },
    ".cm-scroller": {
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        lineHeight: "1.45",
    },
    ".cm-gutters": {
        backgroundColor: "#12122a",
        color: "#7f8db3",
        borderRight: "1px solid #334",
    },
    ".cm-activeLineGutter": { backgroundColor: "#1d1d3d" },
    ".cm-activeLine": { backgroundColor: "rgba(88, 101, 242, 0.10)" },
    ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
        backgroundColor: "rgba(88, 101, 242, 0.38) !important",
    },
    ".cm-cursor": { borderLeftColor: "#d6e4ff" },
}, { dark: true });

function diagnosticRange(doc, diagnostic) {
    const row = Math.max(1, Math.min(Number(diagnostic.row) || 1, doc.lines));
    const line = doc.line(row);
    const col = Math.max(1, Number(diagnostic.col) || 1);
    const from = Math.min(line.from + col - 1, line.to);
    // Mark the token-ish span starting at the reported column when
    // there is one; otherwise mark one character (or the line end).
    const rest = doc.sliceString(from, line.to);
    const token = rest.match(/^[^\s[\]]+/);
    const to = token ? from + token[0].length : Math.min(from + 1, doc.length);
    return { from, to: Math.max(to, from) };
}

export function createEditor(parent, initialDoc, { onRun, onChange } = {}) {
    const view = new EditorView({
        parent,
        state: EditorState.create({
            doc: initialDoc,
            extensions: [
                lineNumbers(),
                lintGutter(),
                highlightActiveLineGutter(),
                history(),
                drawSelection(),
                EditorState.allowMultipleSelections.of(true),
                indentOnInput(),
                bracketMatching(),
                syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
                new LanguageSupport(cazzilloLanguage),
                oneDark,
                studioTheme,
                highlightActiveLine(),
                keymap.of([
                    {
                        key: "Mod-Enter",
                        preventDefault: true,
                        run: () => {
                            if (onRun) onRun();
                            return true;
                        },
                    },
                    indentWithTab,
                    ...defaultKeymap,
                    ...historyKeymap,
                ]),
                EditorView.updateListener.of((update) => {
                    if (update.docChanged && onChange) onChange();
                }),
            ],
        }),
    });

    return {
        view,
        getValue() {
            return view.state.doc.toString();
        },
        setValue(value) {
            view.dispatch({
                changes: { from: 0, to: view.state.doc.length, insert: value },
                selection: { anchor: 0 },
            });
            this.clearDiagnostics();
        },
        setDiagnostics(diagnostics) {
            const doc = view.state.doc;
            const mapped = diagnostics.map((diagnostic) => {
                const { from, to } = diagnosticRange(doc, diagnostic);
                return {
                    from,
                    to,
                    severity: diagnostic.warning ? "warning" : "error",
                    message: diagnostic.message,
                    source: "cazzillo",
                };
            });
            view.dispatch(setDiagnostics(view.state, mapped));
        },
        clearDiagnostics() {
            view.dispatch(setDiagnostics(view.state, []));
        },
        focus() {
            view.focus();
        },
        refresh() {
            // After a layout change (divider drag, emulator panel
            // collapse/restore) CodeMirror must re-measure; it also
            // observes resizes itself, this just makes it immediate.
            view.requestMeasure();
        },
        destroy() {
            view.destroy();
        },
    };
}
