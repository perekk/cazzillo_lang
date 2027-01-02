// Tokenizer, grouping, macro expansion, type checking,
// optimize() and dead-code elimination: source text in,
// typed AST out. Imports ./ast.ts, ./vocabulary.ts,
// ./sim.ts (macro expansion executes compile-time code
// through the simulator driver) and ./caxx.ts (the
// library cache snapshot store); never imports the
// facade. See docs/refactor-plan.md, stages 5 and 6.

import {
    S, adaptArrayLiteralElements, cowFunctionSpec, cowLiteralPatterns, cowSignatures, cowVarsDefinition, shareLiteralPatterns, shareSignatures, shareVarsDefinition, areTypesEqual, assertChildNumber, CAZZILLO_VERSION, CazzilloCompileError, containsSyntaxType, DERIVED_BASES, definitionKey, dumpAst, exit,
    findSuitableSignature, getAsmSignature, getLastTokenBlock, getReturnTypeOfAWord, givenTypeOfAWord,
    getVarNamesInText, getWordDefinition,
    humanReadableToken, humanReadableType, isABlock, isArraySyntaxType, isDefinitionAlias, isNumericValueType,
    isArrayLikeType, isDerivedType, isMacroSignature, isPair64Type, isParameter, isSyntaxType, isTypeToken, isUnknownExpansionType, loopBodyHasJump, printIsComposite, isSignedType, signedValue, promoteNumeric, adaptLiteralToType, logError, LONG_MASK, MacroCompileError, maskForType,
    macroTraceFilterMatches, nakedDefinitionOf, runtimePureDefinitionOf, numberMask, parseLiteralBigInt, setUnionInstantiator, signatureDisplayIns,
    resetCompilerState, tokenToString, typeToStrType, verboseLogging, widthForType,
} from "./ast.ts";
import type {
    AST, CaxxDelta, CaxxPending, CaxxScopeCheckpoint, CazzilloDiagnostic, CompileProgress, Context, ExpansionClonePlan, ExpansionDceNode, ExpansionDcePlan, ExpansionScopeNode, ExpansionSnapshotPlan, FunctionSignature,
    InstructionPosition, Location, MacroExpansionResult, MacroTraceFrame, MacroUnknownGuard, SimEnvironment, Target,
    LiteralPattern, Token, TokenType,
    ValueType, VarDefinitionDerived, VarDefinitionFunction, VarDefinitionSpec, VarDefinitionStruct, VarDefinitionValue,
    Vocabulary,
} from "./ast.ts";
import {
    addInstrData, buildLinks, createLiteralFromToken, getReturnValueByBlock,
    getReturnValueByGroup, getTokensByTypeRecur, getTokensRecur,
    resolveErrorArity,
} from "./vocabulary.ts";
import {
    bornWordMetadata, lookupWordMetadata, readNumberFromHeap, readStringFromHeap, registerSyntaxValue,
    sim, simReadVariable, syntaxValueToken, syntheticWordMetadata,
} from "./sim.ts";
import {
    CAXX_FORMAT, CAXX_PREFIX_MAX_NODES, caxxCompilerHash, caxxDebug, caxxDeserialize, caxxDiskEnabled,
    caxxDiskPath, caxxDiskRead, caxxDiskWrite, caxxEnvDisabled, caxxInProcessGet,
    caxxInProcessSet, caxxParseHeader, caxxSerialize, caxxStats, caxxStoreKey,
    sha256Hex,
} from "./caxx.ts";
import type { CaxxHeader, CaxxPrune } from "./caxx.ts";

export function prettyPrintFunctionSignature(token: Token): string {
    let ins: ValueType[] | undefined;
    let out: ValueType | undefined;
    if (token.type === "word") {
        const varDef = getWordDefinition(token.context, token.txt);
        if (varDef === undefined) return `<def not found>`;
        if (varDef.type === "function") {
            ins = varDef.signatures[0].ins;
            out = varDef.signatures[0].out;
        } else if (varDef.type === "value") {
            out = varDef.out;
        }
    } else {
        ins = token.ins;
        out = token.out;
    }
    const strIns = ins === undefined ? "undefined" : ins.map(t => humanReadableType(t)).join(",");
    const strOut = humanReadableType(out);
    return `(${strIns})=>${strOut}`;
}

function humanReadableFunction(token: Token): string {
    return token.txt + ":" + prettyPrintFunctionSignature(token);
}

function getArity(token: Token, vocabulary: Vocabulary): number {
    if (token.type === "word") {
        const varDef = getWordDefinition(token.context, token.txt);
        if (varDef === undefined) {
            // A gensym reference inside a !syntax fragment:
            // its definition sits in the outer template the
            // fragment will be spliced into, so the real
            // check happens when the expansion regroups.
            if (token.metadata?.origin === "gensym") return 0;
            if (token.syntaxBinderReference) return 0;
            logError(token.loc, `Unnkown word '${token.txt}'`);
            exit();
        }
        //return varDef.type === "function" ? varDef.arity : varDef.type === "struct" ? 1 : 0;
        if (varDef.type === "function") return varDef.arity;
        if (varDef.type === "value") return 0;
        if (varDef.type === "struct" || varDef.type === "derived") return 0;
    }
    if (token.ins !== undefined) return token.ins.length;
    if (token.expectedArity !== undefined) return token.expectedArity;
    const expectedArity = vocabulary[token.type]?.expectedArity;
    if (expectedArity !== undefined) return expectedArity;
    logError(token.loc, `cannot determine the expected arity for word '${token.txt}'`);
    exit();
}

function getTokenPosition(tokens: Token[]): InstructionPosition {
    const token = tokens[0];
    // An asm token is always in prefix form (code array
    // first, then any runtime inputs from a derived
    // signature): position is declared with the
    // infix/postfix/priority directives of a definition,
    // never with a comment inside the body.
    if (token.type === "asm") return "prefix";
    let ret = token.position ?? "prefix";
    if (token.type === "word") {
        const varDef = getWordDefinition(token.context, token.txt);
        if (varDef?.type === "function") ret = varDef.position;
    }
    return ret;
}

// function findSignature(tokenChilds: Array<Token>, signatures: Array<FunctionSignature>): FunctionSignature | undefined {

//     for (let i = 0; i < signatures.length; i++) {
//         const currentSignature = signatures[i];
//         const currentParameters = currentSignature.ins;
//         let currentSignatureOk = true;
//         for (let j = 0; j < currentParameters.length; j++) {
//             //if (!areTypesEqual(currentParameters[j], getReturnTypeOfAWord(tokenChilds[j]))) {
//             if (!areTypesCompatible(currentParameters[j], getReturnTypeOfAWord(tokenChilds[j]))) {
//                 currentSignatureOk = false;
//                 break;
//             }
//         }
//         if (currentSignatureOk) return currentSignature;
//     }

// }


function storeSignatureThatMatches(token: Token): FunctionSignature | undefined {

    // this checks if the input parameters are of the correct type
    // in case of a function it also store the correct signature in the token

    // A deferred macro call expands after the splice: its
    // signature was chosen at grouping and the real check
    // happens when it regroups there.
    if (token.deferredMacro) return token.functionSignature;

    if (token.type === "word") {
        const varDef = getWordDefinition(token.context, token.txt);
        if (varDef === undefined) {
            // Gensym reference in a !syntax fragment,
            // defined by the outer template.
            if (token.metadata?.origin === "gensym") return undefined;
            if (token.syntaxBinderReference) return undefined;
            logError(token.loc, `Unnkown word '${token.txt}'`);
            exit();
        }
        // if it's not a function then returns only one parameter configuration
        // that is the configuration with no parameters
        if (varDef.type !== "function") {
            token.functionSignature = undefined;
            return;
        }

        //const signature = findSignature(token.childs, varDef.signatures);
        const signature = findSuitableSignature(token.childs, varDef.signatures);

        if (signature) {
            token.functionSignature = signature;
            token.ins = signature.ins;
        } else {
            // no signature found !
            const strSignatures = varDef.signatures.map(
                signature => "    " + token.txt + "(" + signatureDisplayIns(signature).join(", ") + ")"
            ).join("\n");
            const actualSignature = token.txt + "(" + token.childs.map(child => humanReadableType(givenTypeOfAWord(child))).join(", ") + ")";
            if (S.ambiguousLiteralCall !== undefined) {
                logError(token.loc, `the word '${token.txt}': ${S.ambiguousLiteralCall}:\n${strSignatures}\nbut it was given:\n    ${actualSignature}`);
            } else {
                logError(token.loc, `the word '${token.txt}' expects one of the following signatures:\n${strSignatures}\nbut it was given:\n    ${actualSignature}`);
            }
            exit();

        }

    } else {
        if (token.ins === undefined) {
            logError(token.loc, `the input parameters for word '${token.txt}' are undefined`);
            exit();
        }
        for (let j = 0; j < token.ins.length; j++) {
            if (isUnknownExpansionType(token.childs[j])) continue;
            if (!areTypesCompatible(token.ins[j], getReturnTypeOfAWord(token.childs[j]))) {
                const strSignatures = token.ins.map(type => humanReadableType(type)).join(",");
                logError(token.loc, `the word '${token.txt}' expects the following signatures:\n${strSignatures}\n    the parameters at position ${j + 1} should be '${humanReadableType(token.ins[j])}' instead it's '${humanReadableType(givenTypeOfAWord(token.childs[j]))}'`);
                logError(token.childs[j].loc, `here is the parameter '${token.childs[j].txt}'`);
                exit();
            }
        }
    }

    // If there are some parameters of type Word then convert them as word literal so they are not executed
    // for (let i = 0; i < token.ins.length; i++) {
    //     const currentInType = token.ins[i];
    //     const child = token.childs[i]

    //     if (currentInType === "word") {
    //         if (child.type === "word_type") continue;
    //         if (child.type !== "word" && child.type !== "literal") {
    //             logError(child.loc, `the parameter '${child.txt}' could not be converted to a literal word because it is a '${humanReadableToken(child.type)}'`);
    //             exit();
    //         }
    //         createLiteralFromToken(child, "word");
    //         token.txt = token.sourceTxt
    //     }

    //     if (areTypesEqual(currentInType, ["array", "word"])) {
    //         if (child.type === "array_type") continue;
    //         if (child.type === "word_block") continue;
    //         if (child.type !== "block") {
    //             logError(child.loc, `the parameter '${child.txt}' could not be converted to an array of word because it is a '${humanReadableToken(child.type)}'`);
    //             exit();
    //         }
    //         child.type = "word_block";
    //     }
    // }

}

function getInstructionPosition(token: Token): InstructionPosition {
    if (token.position === undefined) {
        logError(token.loc, `the position for word '${token.txt}' is undefined`);
        exit();
    }
    return token.position;
}

function removeWordsDefinition(token: Token, flattened?: Set<Token>) {
    if (token.context === undefined) return;
    if (token.type === "lit_word") {
        const variableName = token.txt;
        const existing = token.context.varsDefinition[variableName];
        if (existing !== undefined) {
            // A naked definition already registered under
            // this name by a different token is a duplicate,
            // not a registration to clear for regrouping:
            // deleting it here would let a macro generate
            // the same naked name twice and reach dasm with
            // a duplicate label instead of the clear
            // registration error a written duplicate gets.
            // The same token flattened for a rescan still
            // clears its own registration.
            const existingTokens = existing.type === "function"
                ? existing.signatures.map(signature => signature.token)
                : [existing.token];
            const ownRegistration = flattened === undefined
                || existingTokens.some(existingToken => flattened.has(existingToken));
            if (existing.type !== "function" || !existing.naked || ownRegistration) {
                delete cowVarsDefinition(token.context)[variableName];
            }
        }
    }
    for (let i = 0; i < token.childs.length; i++) {
        removeWordsDefinition(token.childs[i], flattened);
    }
}

// A definition removed and re-registered during an expansion
// rescan gets a fresh VarDefinitionSpec; aliases pointing at
// the old one must follow.
function refreshDefinitionAliases(context: Context, name: string) {
    const aliases = S.contextAliasNames.get(context);
    if (aliases === undefined) return;
    for (const alias of aliases) {
        if (S.definitionAliasRegistry.get(alias)?.originalName === name
            && context.varsDefinition[name] !== undefined) {
            cowVarsDefinition(context)[alias] = context.varsDefinition[name];
        }
    }
}

function definitionAliasName(ownerContext: Context, name: string): string {
    let id = S.contextIds.get(ownerContext);
    if (id === undefined) {
        id = ++S.contextIdIndex;
        S.contextIds.set(ownerContext, id);
    }
    return `__d${id}_${name}`;
}

function newExpansionScopeNode(parent: ExpansionScopeNode | undefined, definition: Token | undefined): ExpansionScopeNode {
    const node: ExpansionScopeNode = {
        parent, definition, template: undefined,
        clonePlan: undefined, children: new WeakMap(),
    };
    S.expansionScopeNodes.push(node);
    return node;
}

function expansionScopeChildNode(
    node: ExpansionScopeNode, definition: Token,
): ExpansionScopeNode {
    let child = node.children.get(definition);
    if (child === undefined) {
        child = newExpansionScopeNode(node, definition);
        node.children.set(definition, child);
    }
    return child;
}

function expansionScopeNodeFor(completeCode: AST): ExpansionScopeNode {
    let node = S.expansionScopeRoot;
    for (const definition of completeCode) {
        node = expansionScopeChildNode(node, definition);
    }
    return node;
}

// Scope facts for a scope prefix, computed once per trie
// node from the parent node's facts plus this node's
// definition delta (macro step 2). The transported map
// and defined-name set an expansion needs are copies of
// these entries: the unknown guard deletes transported
// keys as it runs, and substituteExpansionDefaults adds
// parameter names to its defined set, so the cached
// facts themselves are never handed out mutably.
function expansionScopeFacts(node: ExpansionScopeNode): NonNullable<ExpansionScopeNode["scopeFacts"]> {
    if (node.scopeFacts !== undefined) return node.scopeFacts;
    const parentFacts = node.parent === undefined
        ? { transportedEntries: [], definedNames: [] }
        : expansionScopeFacts(node.parent);
    const transportedEntries = [...parentFacts.transportedEntries];
    const definedNames = [...parentFacts.definedNames];
    const definition = node.definition;
    if (definition !== undefined) {
        if (definition.type === "lit_word" && !isParameter(definition)
            && definition.childs[0]?.type !== "ref_block") {
            transportedEntries.push(
                [definitionKey(definition), { name: definition.txt }]);
        }
        if (!isParameter(definition) && definition.type !== "set_word") {
            definedNames.push(definition.txt);
        }
    }
    node.scopeFacts = { transportedEntries, definedNames };
    return node.scopeFacts;
}

function getFunctionDefinition(token: Token): VarDefinitionFunction | undefined {

    const valueDef = getWordDefinition(token.context, token.txt);
    if (valueDef === undefined) return undefined;

    if (valueDef.type !== "function") {
        logError(token.loc, `the word '${token.txt}' should refer to a function not to a value or a struct`);
        exit();
    }
    return valueDef;
}

// ---------------------------------------------------------------------------
// Host interface (Cazzillo Studio spike)
//
// The compiler engine below is host-agnostic except for a handful of
// touchpoints: reading source files (entry + includes), reporting errors,
// and stopping on a fatal error. The Deno CLI (main, at the bottom) uses
// the real filesystem and process exit. An embedding host (the browser
// studio, running in a Web Worker) instead calls compileCazzillo() with
// an in-memory virtual filesystem and receives diagnostics as data.
//
// While a host compilation is running, hostVirtualFiles/hostDiagnostics
// are non-null and logError/exit/readFile/absoluteFileName route through
// them. Outside a host compilation behaviour is exactly the CLI's.
// ---------------------------------------------------------------------------

export function reportProgress(progress: CompileProgress) {
    if (S.hostOnProgress) S.hostOnProgress(progress);
}

// Per-file expansion progress (see CompileProgress in
// ast.ts for the attribution semantics). All bookkeeping
// is gated on a host listening, so an unwatched
// compilation pays one null check per expansion and
// allocates no event objects.
function progressFileEntry(file: string) {
    let entry = S.progressFiles.get(file);
    if (entry === undefined) {
        entry = { macros: 0, ms: 0, done: false };
        S.progressFiles.set(file, entry);
    }
    return entry;
}

// An outermost expansion starts: attribute it (and every
// expansion nested inside it) to the explicit file stage
// being processed, or to the file the call is written in.
function beginOutermostExpansion(macroCall: Token) {
    if (!S.hostOnProgress) return;
    S.progressOutermostFile = S.progressStageFile ?? macroCall.loc.filename;
    progressFileEntry(S.progressOutermostFile);
}

function endOutermostExpansion(ms: number) {
    if (!S.hostOnProgress || S.progressOutermostFile === null) return;
    progressFileEntry(S.progressOutermostFile).ms += ms;
    S.progressOutermostFile = null;
}

// One expansion counted (macroExpansionIndex already
// incremented): live per-file counter event.
function noteMacroExpansion() {
    if (!S.hostOnProgress) return;
    const file = S.progressOutermostFile;
    if (file === null) {
        reportProgress({
            phase: "parsing", macrosExpanded: S.macroExpansionIndex,
        });
        return;
    }
    const entry = progressFileEntry(file);
    entry.macros++;
    // An expansion after the file's done event (a later
    // phase reopening it) owes a second done flush.
    entry.done = false;
    reportProgress({
        phase: "parsing",
        macrosExpanded: S.macroExpansionIndex,
        file,
        fileMacrosExpanded: entry.macros,
    });
}

function finishProgressFile(file: string) {
    if (!S.hostOnProgress) return;
    const entry = progressFileEntry(file);
    if (entry.done) return;
    entry.done = true;
    // A file that expanded nothing in this compilation
    // (the naked runtime definitions, a cache hit) has no
    // done line to report; a later expansion reopens it.
    if (entry.macros === 0) return;
    reportProgress({
        phase: "parsing",
        macrosExpanded: S.macroExpansionIndex,
        file,
        fileMacrosExpanded: entry.macros,
        fileMs: entry.ms,
        fileDone: true,
    });
}

// Done events for every attributed file not finished yet,
// in first-attribution order: at the end of parsing, and
// again at the end of the compilation for files a later
// phase reopened.
export function flushProgressFiles() {
    if (!S.hostOnProgress) return;
    for (const file of S.progressFiles.keys()) {
        finishProgressFile(file);
    }
}

// An explicit file stage (a .caxx chain link build):
// expansions triggered while it runs belong to that file,
// and its done event streams when the stage ends. A cache
// hit emits no stage and no file events at all.
function beginProgressStage(file: string) {
    if (!S.hostOnProgress) return;
    S.progressStageFile = file;
    progressFileEntry(file);
}

function endProgressStage(file: string) {
    if (S.progressStageFile === file) S.progressStageFile = null;
    finishProgressFile(file);
}

// Identification is a pure function of the vocabulary
// and the token text, and the vocabulary is a static
// table built once per compile and never mutated, so
// the answer is cached per vocabulary by text. The
// uncached form allocated Object.entries(vocabulary)
// and scanned its 89 entries, then ran five regexes,
// for every token the tokenizer produced -- macro
// expansion re-tokenizes its output pieces, so the x11
// compile identified the same few thousand texts
// hundreds of thousands of times (identifyToken 4.7%
// self in the quiet profile, plus its share of GC).
// The cached result is copied out: a literalType array
// becomes the token's internalValueType and must not
// be shared between tokens.
const identifyTokenCaches = new WeakMap<
    Vocabulary,
    Map<string, { type: TokenType, literalType: ValueType | undefined }>
>();

function identifyToken(vocabulary: Vocabulary, txt: string): { type: TokenType, literalType: ValueType | undefined } | undefined {
    let cache = identifyTokenCaches.get(vocabulary);
    if (cache === undefined) {
        cache = new Map();
        identifyTokenCaches.set(vocabulary, cache);
    }
    const cached = cache.get(txt);
    if (cached !== undefined) {
        return {
            type: cached.type,
            literalType: cached.literalType instanceof Array
                ? [...cached.literalType] as ValueType
                : cached.literalType,
        };
    }
    const identified = identifyTokenUncached(vocabulary, txt);
    if (identified !== undefined) cache.set(txt, identified);
    return identified === undefined ? undefined : {
        type: identified.type,
        literalType: identified.literalType instanceof Array
            ? [...identified.literalType] as ValueType
            : identified.literalType,
    };
}

function identifyTokenUncached(vocabulary: Vocabulary, txt: string): { type: TokenType, literalType: ValueType | undefined } | undefined {
    for (const [tokenType, instr] of Object.entries(vocabulary)) {
        if (txt === instr.txt) return { type: tokenType as TokenType, literalType: undefined };
    }

    // !Nome / !Base derived casts: the target name is
    // resolved at grouping, when the derive declaration
    // is known. Existing abbreviated casts (!l, !2l, ...)
    // matched the vocabulary above and keep their types.
    if (/^!([A-Z][A-Za-z0-9_-]*|2Long|S2Long)$/.test(txt)) {
        return { type: "cast_derived", literalType: undefined };
    }

    if (txt.match(/^-?\d+$/)) return { type: "literal", literalType: "number" };
    if (txt.match(/^0x[\dabcdefABCDEF]+$/)) {
        if (txt.length === 4) {
            return { type: "literal", literalType: "byte" };
        } else {
            return { type: "literal", literalType: "number" };
        }
    }
    if (txt.match(/^0b[01]+$/)) return { type: "literal", literalType: "number" };
    if (txt[0] === '"' && txt[txt.length - 1] === '"') return { type: "literal", literalType: "string" };
    if (txt[0] === "'" && txt[txt.length - 1] === "'") return { type: "literal", literalType: ["word", "any"] };
    if (txt[txt.length - 1] === ":") return { type: "set_word", literalType: undefined };
    if (txt[0] === "'") return { type: "lit_word", literalType: undefined };
    if (txt === "true" || txt === "false") return { type: "literal", literalType: "bool" };

    return { type: "word", literalType: undefined };
}

export function absoluteFileName(path: string): string {
    path = path.trim();
    if (path[0] !== "/") {
        const cwd = S.hostCwd ?? (typeof Deno !== "undefined" ? Deno.cwd() : "");
        path = cwd + "/" + path;
    }

    const parts = path.split("/").filter(part => part !== "" && part !== ".");
    for (let i = parts.length - 1; i >= 0; i--) {
        if (parts[i] === ".." && i > 0) {
            parts.splice(i - 1, 2);
            i--;
        }
    }
    return "/" + parts.join("/");
}

// The {target} placeholder in an include path expands
// to the current target name (amiga-dos under
// --amiga-dos, matching the targets header), so one
// portable program text includes the twin library of
// whichever target it is compiled for:
//   include "lib/{target}.cazz"
// reads lib/linux.cazz for target linux and
// lib/freebsd.cazz for target freebsd, with no source
// edit and no duplicated twin program to drift. The
// mechanism is generic -- the compiler substitutes a
// name it already knows and learns nothing about any
// library -- and the .caxx snapshot header already
// carries the target, so a cached prefix is never
// shared across the twins. On the simulator there is
// no lib/sim.cazz, so the include fails naming the
// expanded path: a program that needs a platform
// library is not a simulator program.
export function expandIncludeTarget(include: string): string {
    const target = S.compileTarget === "amiga" && S.amigaDos
        ? "amiga-dos" : S.compileTarget;
    return include.replaceAll("{target}", target);
}

// Resolve an include path. A relative include is tried
// against the working directory first (the historical
// behaviour, so compiling from the repo root resolves
// exactly as before), then against the directory of
// the including file (a project spread over several
// files), then against the compiler's own root (so
// include "lib/std.cazz" finds the system library when
// the compiler is invoked from anywhere). The first
// candidate that exists wins; if none exists the
// working-directory candidate is returned, so the
// not-found error names the path it always named.
let compilerRootCache: string | undefined | null = null;
function compilerRoot(): string | undefined {
    if (compilerRootCache !== null) return compilerRootCache ?? undefined;
    try {
        compilerRootCache = decodeURIComponent(
            new URL("../", import.meta.url).pathname);
    } catch {
        compilerRootCache = undefined;
    }
    return compilerRootCache;
}

function includeCandidateExists(path: string): boolean {
    if (S.hostVirtualFiles !== null) {
        return S.hostVirtualFiles.has(path);
    }
    if (typeof Deno === "undefined") return false;
    try {
        return Deno.statSync(path).isFile;
    } catch {
        return false;
    }
}

export function resolveIncludeFile(
    include: string,
    fromFile: string,
): string {
    const trimmed = expandIncludeTarget(include.trim());
    if (trimmed.startsWith("/")) return absoluteFileName(trimmed);
    const candidates = [absoluteFileName(trimmed)];
    const fromAbs = absoluteFileName(fromFile);
    const fromDir = fromAbs.slice(0, fromAbs.lastIndexOf("/"));
    candidates.push(absoluteFileName(fromDir + "/" + trimmed));
    const root = compilerRoot();
    if (root !== undefined) {
        candidates.push(absoluteFileName(root + trimmed));
    }
    for (const candidate of candidates) {
        if (includeCandidateExists(candidate)) return candidate;
    }
    return candidates[0];
}

// Synchronous on purpose: the whole parse pipeline below is sync, so a
// compilation is one straight-line computation with no promise churn in
// the hot recursion (groupFunctionToken/parseBlock run tens of thousands
// of times per program, and per-call async overhead is far higher on
// SpiderMonkey than on V8). The only real I/O is include files, read
// synchronously here; the studio's virtual filesystem is in memory.
export function readFile(filename: string): string {
    if (S.hostVirtualFiles !== null) {
        const source = S.hostVirtualFiles.get(filename);
        if (source === undefined) {
            logError({ filename, row: 1, col: 1 }, `file not found in virtual filesystem: ${filename}`);
            exit();
        }
        S.sourceCode[filename] = source;
        return source;
    }
    const source = Deno.readTextFileSync(filename);
    S.sourceCode[filename] = source;
    return source;
}

// exemptReservedWords is for macro expansion output pieces
// (step 2): generated names (__either, gensym temporaries)
// are tokenised piece by piece with their true provenance
// filename, so the reserved-prefix ban needs an explicit
// exemption instead of a pseudo-file name.
// Flat-sequence literal range validation. A literal is a
// Number by default: past the Number range it is legal
// only when the next token in the same flat sequence is
// the !l cast, and then it must fit the 32-bit Long range.
// [70000] !l does not count: the bracket breaks the
// sequence, so the literal inside is a Number literal out
// of range. Runs on the source program before grouping,
// on macro expansion flat tokens (recursing into splice
// groups), and on naked sim bodies.
function validateNumericLiterals(sequence: AST) {
    for (let i = 0; i < sequence.length; i++) {
        const token = sequence[i];
        if (token.type === "group") validateNumericLiterals(token.childs);
        if (token.type !== "literal") continue;
        if (token.internalValueType !== "number" && token.internalValueType !== "byte") continue;
        if (!/^-?\d+$|^0x[0-9a-fA-F]+$|^0b[01]+$/.test(token.txt)) continue;
        const value = parseLiteralBigInt(token.txt);
        const magnitude = value < 0n ? -value : value;
        const castType = sequence[i + 1]?.type;
        if (castType === "cast_long" || castType === "cast_slong" || castType === "cast_2long" || castType === "cast_s2long") {
            const cap = castType === "cast_2long" || castType === "cast_s2long" ? (1n << 64n) - 1n : LONG_MASK;
            if (magnitude > cap) {
                logError(token.loc, `the literal ${token.txt} does not fit in the cast target range`);
                exit();
            }
        } else if (magnitude > numberMask()) {
            logError(token.loc, `the literal ${token.txt} does not fit in a ${S.targetNumberWidth}-bit unsigned Number (0..${numberMask()}); write ${token.txt} !l for a Long literal, negative literals are modulo notation down to -${numberMask()}`);
            exit();
        }
    }
}

// Type unions are signatures, not text. A union
// declaration ('GfxColor [Byte Number]) registers a
// name for a set of types, semantic only, no code. A
// definition parameter typed by a union (named, inline
// block, or distributed over a constructor as in
// array Word Integer) makes ONE definition whose
// signature parameter is that set of types: matching is
// by membership, a macro instantiates at application
// with the concrete types the call carries, and a
// function specialises lazily, only for the
// combinations actually called, cached per combination
// and dead-code-eliminated per combination. The body
// is written, grouped, serialised in .caxx snapshots
// and diagnosed exactly once, as written: no cartesian
// clones, so diagnostic rows and columns are the
// written ones by construction.
const unionRegistry = new Map<string, string[]>([
    ["Integer", ["Byte", "SByte", "Number", "SNumber", "Long", "SLong", "2Long", "S2Long"]],
]);

// The type constructors, read from the vocabulary itself:
// a type word is exactly a grabFromStack instruction (the
// same test isTypeToken makes on grouped tokens), and it
// consumes expectedArity type arguments. That covers the
// scalar types, Word and any, so a future type word joins
// the union grammar without touching this file. The two
// exceptions are array and rom-array: in the vocabulary
// they are the value constructors (array 3 Byte), while
// the type forms (array Byte) are the synthetic array_type
// and rom_array_type tokens their preprocessors rewrite to,
// so here they are declared with their type arity, one.
// Cached per vocabulary: the vocabulary is built once
// per compilation and never mutated, while the union
// scan asked for this table per definition regrouped
// (5756 rebuilds over the vocabulary on the x11
// compile). Callers only read the map.
const typeConstructorsCache = new WeakMap<Vocabulary, Map<string, number>>();
function typeConstructors(vocabulary: Vocabulary): Map<string, number> {
    let ctors = typeConstructorsCache.get(vocabulary);
    if (ctors === undefined) {
        ctors = new Map<string, number>();
        for (const instr of Object.values(vocabulary)) {
            if (instr.grabFromStack && instr.txt) ctors.set(instr.txt, instr.expectedArity);
        }
        ctors.set("array", 1);
        ctors.set("rom-array", 1);
        typeConstructorsCache.set(vocabulary, ctors);
    }
    return ctors;
}

// Parse a type expression at token i: a type constructor
// applied to its type arguments, a union name, an inline
// union block, or a struct name (user-defined, so not in
// the vocabulary; capitalised by convention). A union in
// argument position distributes over the constructor:
// array Integer is the union of array Byte, array Number
// and so on. Returns member type texts (one for a plain
// type) and the next token index, or undefined.
function parseTypeExpr(toks: { txt: string }[], i: number, ctors: Map<string, number>):
    { members: string[], next: number, isUnion: boolean } | undefined {
    if (i >= toks.length) return undefined;
    const t = toks[i].txt;
    if (t === "[") {
        const members: string[] = [];
        i++;
        while (i < toks.length && toks[i].txt !== "]") {
            const inner = parseTypeExpr(toks, i, ctors);
            if (inner === undefined || inner.isUnion) return undefined;
            members.push(inner.members[0]);
            i = inner.next;
        }
        if (i >= toks.length || members.length === 0) return undefined;
        return { members, next: i + 1, isUnion: true };
    }
    if (unionRegistry.has(t)) {
        return { members: [...unionRegistry.get(t)!], next: i + 1, isUnion: true };
    }
    // Bare Word: the produced type of a name, when no
    // type argument follows (Syntax Word 'n ...).
    if (t === "Word") {
        const next = toks[i + 1]?.txt;
        const nextIsType = next !== undefined
            && (ctors.has(next) || unionRegistry.has(next)
                || next === "[" || /^[A-Z]/.test(next));
        if (!nextIsType) return { members: ["Word"], next: i + 1, isUnion: false };
    }
    const arity = ctors.get(t);
    if (arity !== undefined) {
        let members = [t];
        let isUnion = false;
        i++;
        for (let a = 0; a < arity; a++) {
            const arg = parseTypeExpr(toks, i, ctors);
            if (arg === undefined) return undefined;
            members = members.flatMap(m => arg.members.map(am => `${m} ${am}`));
            isUnion = isUnion || arg.isUnion;
            i = arg.next;
        }
        return { members, next: i, isUnion };
    }
    if (/^[A-Z]/.test(t)) {
        return { members: [t], next: i + 1, isUnion: false };
    }
    return undefined;
}

// One parameter declaration of a definition, as scanned
// from the flat (ungrouped) body tokens: where it sits,
// the member type texts it accepts (one for a plain
// type, several for a union), their ValueTypes, and the
// type as written for diagnostics.
type UnionParameter = {
    name: string,
    tokenIndex: number,
    tokenSpan: number,
    members: string[],
    memberTypes: ValueType[],
    isUnion: boolean,
    written: string,
};

type UnionDefinitionInfo = {
    parameters: UnionParameter[],
    body: Token[],
    scopeDefinitions: Token[],
};

// A union definition being grouped: its written body and
// parameter sets, handed from the scan (which substitutes
// the first member combination so the body groups as an
// ordinary definition) to registration (which stamps the
// sets on the signature). Keyed by the ref_block token.
const pendingUnionDefinitions = new WeakMap<Token, UnionDefinitionInfo>();

// Definition tokens of union combinations instantiated
// while grouping: they join the program being parsed at
// the next parseInner flush, so DCE, code generation and
// .caxx snapshots reach exactly the combinations used.
const unionPendingDefinitions: { token: Token, after: Token }[] = [];

// Anchor parents per program root, from earlier flush
// scans: null means the anchor is not in this root.
// Most pending combinations belong to another program
// and stay queued across flushes (x11 compile: 817
// flushes, 6689 pending entries, 261 inserted, 6428
// remaining, 4.21M tokens visited rescanning whole
// templates for anchors that are not there). A cached
// parent is used only while it still holds the anchor,
// so a dead-code splice or an inserted combination
// removed after its expansion falls back to the scan.
// The negative entry is recorded only for a descendant
// expansion template (an occurrence root): its tree is
// fixed once built, apart from the transient inserted
// combinations and dead splices a flush/expansion pair
// restores, and growing a template deletes its entry
// (buildExpansionScopeTemplate, beside the alias
// level-context cache) because an appended definition
// could hold an anchor an earlier scan did not find.
// The main program grows between flushes, so its
// anchors are never negative-cached.
const unionAnchorParents =
    new WeakMap<Token, Map<Token, Token | null>>();

function strictTypesEqual(a: ValueType, b: ValueType): boolean {
    if (typeof a === "string" || typeof b === "string") return a === b;
    return a[0] === b[0]
        && strictTypesEqual(a[1] as ValueType, b[1] as ValueType)
        && (a.length === b.length
            && (a[2] === undefined
                || strictTypesEqual(a[2] as ValueType, b[2] as ValueType)));
}

// Scan the parameter declarations at the start of a flat
// definition body. The flat tokens are read as texts for
// parseTypeExpr; a block token (an inline union) expands
// to its bracketed element texts, all pointing back at
// the block token itself.
function scanUnionParameters(
    flatChilds: Token[], vocabulary: Vocabulary, context: Context | undefined,
): UnionParameter[] {
    const ctors = typeConstructors(vocabulary);
    const entries: { txt: string, tokenIndex: number }[] = [];
    flatChilds.forEach((token, tokenIndex) => {
        if (token.type === "block") {
            entries.push({ txt: "[", tokenIndex });
            token.childs.forEach(child =>
                entries.push({ txt: child.txt, tokenIndex }));
            entries.push({ txt: "]", tokenIndex });
        } else if (token.type === "lit_word") {
            entries.push({ txt: "'" + token.txt, tokenIndex });
        } else if (token.type === "word_block") {
            entries.push({ txt: "'[", tokenIndex });
        } else if (token.type === "ref_block") {
            entries.push({ txt: ":[", tokenIndex });
        } else {
            entries.push({ txt: token.txt, tokenIndex });
        }
    });

    let j = 0;
    while (j < entries.length
        && ["infix", "postfix", "prefix", "inline", "noinline", "naked"]
            .includes(entries[j].txt)) j++;
    if (entries[j]?.txt === "priority") j += 2;

    const parameters: UnionParameter[] = [];
    while (j + 1 < entries.length
        && /^'[A-Za-z_][\w-]*$/.test(entries[j].txt)) {
        const type = parseTypeExpr(entries, j + 1, ctors);
        if (type === undefined) break;
        const memberTypes = type.members.map(member =>
            typeTextToValueType(member, context));
        if (memberTypes.some(member => member === undefined)) break;
        const tokenIndex = entries[j].tokenIndex;
        const lastTokenIndex = entries[type.next - 1].tokenIndex;
        parameters.push({
            name: entries[j].txt.slice(1),
            tokenIndex,
            tokenSpan: lastTokenIndex - tokenIndex + 1,
            members: type.members,
            memberTypes: memberTypes as ValueType[],
            isUnion: type.isUnion,
            written: entries.slice(j + 1, type.next)
                .map(entry => entry.txt).join(" ")
                .replace("[ ", "[").replace(" ]", "]"),
        });
        j = type.next;
    }
    return parameters;
}

// Replace one parameter declaration in a flat body with
// the same declaration at a concrete member type: the
// member text becomes ordinary type tokens, grouped by
// the usual machinery exactly as if written there.
function substituteUnionParameter(
    flatChilds: Token[], parameter: UnionParameter,
    member: string, vocabulary: Vocabulary,
): void {
    const declaration = flatChilds[parameter.tokenIndex];
    const typeTokens = member.split(" ").map(word => {
        const identified = identifyToken(vocabulary, word);
        const token = {
            type: identified?.type ?? "word",
            txt: word,
            sourceTxt: word,
            loc: declaration.loc,
            context: declaration.context,
            childs: [],
        } as Token;
        addInstrData(token, vocabulary);
        return token;
    });
    flatChilds.splice(parameter.tokenIndex, parameter.tokenSpan,
        declaration, ...typeTokens);
}

// A definition with a union parameter, met by the scan
// before its body groups: keep the body as written for
// later instantiation, then substitute the first member
// combination into the body about to group, so the
// definition registers with a concrete body, return type
// and macro-ness. That first combination is the template
// signature's own body; every other combination
// instantiates from the written body on first use.
function prepareUnionDefinition(
    nameToken: Token, refBlock: Token, vocabulary: Vocabulary,
    scopeDefinitions: Token[] = [],
): boolean {
    if (nameToken.type !== "lit_word") return false;
    if (pendingUnionDefinitions.has(refBlock)) return true;
    // Already grouped (a regrouped definition): its
    // parameter declarations carry their type child.
    if (refBlock.childs.some(child =>
        child.type === "lit_word" && child.childs.length > 0)) return false;

    const parameters = scanUnionParameters(
        refBlock.childs, vocabulary, nameToken.context);
    if (!parameters.some(parameter => parameter.isUnion)) return false;

    // first-style refusal: a function (not macro) reading
    // an element of a union-typed array parameter returns
    // a type that depends on the concrete member.
    const isMacro = refBlock.childs.some(child =>
        child.type === "word_block" || child.type === "cast_syntax");
    if (!isMacro) {
        for (const parameter of parameters) {
            if (!parameter.isUnion) continue;
            const readsElement = refBlock.childs.some((child, index) =>
                child.txt === parameter.name
                && refBlock.childs[index + 1]?.txt === "at");
            if (readsElement
                && parameter.members.some(member =>
                    member.startsWith("array"))) {
                logError(nameToken.loc,
                    `'${nameToken.txt}': the type of '${parameter.name} at ...' depends on the concrete member of the union; use a macro or a narrower signature`);
                exit();
            }
        }
    }

    const body = [cloneTokenTree(nameToken), cloneTokenTree(refBlock)];
    pendingUnionDefinitions.set(refBlock, { parameters, body, scopeDefinitions });

    for (const parameter of [...parameters].reverse()) {
        if (parameter.isUnion) {
            substituteUnionParameter(
                refBlock.childs, parameter, parameter.members[0], vocabulary);
        }
    }
    return true;
}

// A union declaration statement: 'Name [Type Type ...]
// at statement position. Registers the name for the
// member set and leaves no code behind. A block whose
// elements are not all type expressions, or a single
// type, is an ordinary value assignment and stays.
function registerUnionDeclaration(
    nameToken: Token, block: Token, vocabulary: Vocabulary,
): boolean {
    if (nameToken.type !== "lit_word" || block.type !== "block") return false;
    const ctors = typeConstructors(vocabulary);
    const entries = block.childs.map(child => ({ txt: child.txt }));
    const members: string[] = [];
    let j = 0;
    while (j < entries.length) {
        const inner = parseTypeExpr(entries, j, ctors);
        if (inner === undefined || inner.isUnion) return false;
        members.push(inner.members[0]);
        j = inner.next;
    }
    if (members.length < 2) return false;

    if (/^[a-z]/.test(nameToken.txt)) {
        logError(nameToken.loc,
            `union name '${nameToken.txt}' should start uppercase like other types`,
            true);
    }
    unionRegistry.set(nameToken.txt, members);
    return true;
}

// The member of a union parameter set a call argument
// selects, or undefined when the argument type is not
// concrete enough yet (a deferred expansion, a binder
// placeholder): the template then stands and validation
// happens where the code lands.
function unionMemberForArgument(
    members: ValueType[], argument: Token,
): ValueType | undefined {
    // The given type, not the return type: a capture
    // argument already converted to a word_block carries
    // the produced type stamped on it (array Word Number),
    // where getReturnTypeOfAWord reads every word_block
    // as array Word any.
    const argumentType = givenTypeOfAWord(argument);
    const exact = members.find(member =>
        strictTypesEqual(member, argumentType));
    if (exact !== undefined) return exact;

    // Capture form: an array Word T parameter takes an
    // expression producing T, quoted or not.
    const capture = members.find(member =>
        member instanceof Array && member[0] === "array"
        && member[1] instanceof Array && member[1][0] === "word"
        && member[1][1] !== "any"
        && strictTypesEqual(member[1][1] as ValueType, argumentType));
    if (capture !== undefined) return capture;
    if (argument.type === "word_block" && argument.childs.length === 1) {
        const inner = argument.childs[0];
        const innerDefinition = getWordDefinition(inner.context, inner.txt);
        const innerType = inner.out
            ?? (innerDefinition?.type === "value"
                ? innerDefinition.out : undefined);
        const quoted = members.find(member =>
            member instanceof Array && member[0] === "array"
            && member[1] instanceof Array && member[1][0] === "word"
            && innerType !== undefined
            && strictTypesEqual(member[1][1] as ValueType, innerType));
        if (quoted !== undefined) return quoted;
    }

    // A name argument for a Word any member, a block for
    // a Syntax member: the member form decides.
    if (argumentType instanceof Array && argumentType[0] === "word") {
        const wordMember = members.find(member =>
            member instanceof Array && member[0] === "word");
        if (wordMember !== undefined) return wordMember;
    }
    if (argument.type === "block" || argument.type === "syntax_block"
        || argument.type === "word_block") {
        const syntaxMember = members.find(member =>
            member instanceof Array && member[0] === "syntax");
        if (syntaxMember !== undefined) return syntaxMember;
    }

    if (argumentType === "never"
        || (argumentType as string) === "any"
        || isUnknownExpansionType(argument)) return undefined;

    // An integer literal adapts to a numeric member: the
    // first one, as the first matching clone took it
    // (an exact Number member was already chosen above).
    if (argument.type === "literal"
        && argument.internalValueType === "number") {
        return members.find(member => isNumericValueType(member));
    }
    return undefined;
}

// Specialise a union template to the combination a call
// uses. The first combination is the template itself;
// another combination clones the written body, substitutes
// the concrete parameter types and groups it as an
// ordinary definition, once, cached on the definition.
// The instantiated definition token joins the program
// being parsed, so DCE keeps exactly the combinations
// some call references.
function instantiateUnionSignature(
    vocabulary: Vocabulary,
    template: FunctionSignature,
    tokenChilds: Token[],
): FunctionSignature {
    const sets = template.insSets!;
    const combination: ValueType[] = [];
    for (let j = 0; j < sets.length; j++) {
        const member = unionMemberForArgument(sets[j], tokenChilds[j]);
        if (member === undefined) return template;
        combination.push(member);
    }
    if (combination.every((member, j) =>
        strictTypesEqual(member, template.ins[j]))) return template;

    // The spec holding this template: the call argument's
    // context chain first, because an expansion-scope
    // template signature may be shared with an ancestor
    // scope whose spec is a different object than the
    // descendant scope's, and the combination must
    // register in the spec the call resolved through.
    let definition: VarDefinitionFunction | undefined;
    let definitionContext: Context | undefined;
    for (const start of [tokenChilds[0]?.context, template.token.context]) {
        for (let context = start; context !== undefined;
            context = context.parent) {
            const candidate = context.varsDefinition[template.token.txt];
            if (candidate?.type === "function"
                && candidate.signatures.includes(template)) {
                definition = candidate;
                definitionContext = context;
                break;
            }
        }
        if (definition !== undefined) break;
    }
    if (definition === undefined || template.unionBody === undefined) {
        return template;
    }
    const cached = definition.signatures.find(signature =>
        signature.instantiatedFrom === template
        && signature.ins.length === combination.length
        && signature.ins.every((type, j) =>
            strictTypesEqual(type, combination[j])));
    if (cached !== undefined) {
        if (!unionPendingDefinitions.some(entry => entry.token === cached.token)) {
            unionPendingDefinitions.push({ token: cached.token, after: template.token });
        }
        return cached;
    }

    const [nameToken, refBlock] = template.unionBody.map(cloneTokenTree);
    const parameters = scanUnionParameters(
        refBlock.childs, vocabulary, template.token.context);
    for (let j = parameters.length - 1; j >= 0; j--) {
        const parameter = parameters[j];
        if (!parameter.isUnion) continue;
        const memberIndex = parameter.memberTypes.findIndex(member =>
            strictTypesEqual(member, combination[j]));
        substituteUnionParameter(refBlock.childs, parameter,
            parameter.members[memberIndex < 0 ? 0 : memberIndex], vocabulary);
    }

    // Contexts as groupSequence would have made them:
    // a block token owns a child context its statements
    // live in; every other token lives in the enclosing
    // one. The definition itself registers in the
    // template's context, where its name already is.
    const assignContexts = (token: Token, enclosing: Context) => {
        if (token.type === "block" || token.type === "ref_block") {
            const context = createNewContext(enclosing);
            context.element = token;
            token.context = context;
            token.childs.forEach(child => assignContexts(child, context));
        } else {
            token.context = enclosing;
            token.childs.forEach(child => assignContexts(child, enclosing));
        }
    };
    definitionContext ??= template.token.context!;
    nameToken.context = definitionContext;
    assignContexts(refBlock, definitionContext);
    nameToken.childs = [refBlock];

    // Placeholder first, so a recursive call inside the
    // body resolves to this very combination instead of
    // instantiating it again; registration fills it in.
    const placeholder: FunctionSignature = {
        index: definition.signatures.length,
        ins: combination,
        out: template.out,
        token: nameToken,
        address: -1,
        isMacro: template.isMacro,
        instantiatedFrom: template,
        unionPlaceholder: true,
    };
    cowSignatures(cowFunctionSpec(definitionContext!, template.token.txt)
        ?? definition).push(placeholder);
    nameToken.functionSignature = placeholder;

    groupByExpectedArityOutZero(
        [nameToken, refBlock], vocabulary,
        template.unionScopeDefinitions ?? [], true);
    typeCheckBlock(refBlock);
    unionPendingDefinitions.push({ token: nameToken, after: template.token });
    return placeholder;
}

// Instantiated union definitions join the program being
// parsed. Called by parseInner after grouping and again
// after type checking, when matching may have
// instantiated further combinations.
function flushUnionPendingDefinitions(
    astProgram: Token,
): { parent: Token, token: Token }[] {
    const inserted: { parent: Token, token: Token }[] = [];
    const remaining: { token: Token, after: Token }[] = [];
    if (unionPendingDefinitions.length === 0) return inserted;
    // Identity index: one targeted search for the pending
    // anchors instead of a recursive program scan per
    // combination (belongsHere + insertAfter were each
    // O(program) per entry). Parent links on tokens are
    // not usable here -- buildLinks runs only at the end
    // of an expansion, so during grouping they are absent
    // or stale. The search walks in the same DFS order the
    // scans used, keeps the first parent of a shared
    // subtree and stops once every anchor is found, so
    // insertion points do not change and no whole-program
    // map is allocated.
    const parentOf = new Map<Token, Token>();
    let anchorParents = unionAnchorParents.get(astProgram);
    if (anchorParents === undefined) {
        anchorParents = new Map();
        unionAnchorParents.set(astProgram, anchorParents);
    }
    const needed = new Set<Token>();
    for (const entry of unionPendingDefinitions) {
        const cached = anchorParents.get(entry.after);
        if (cached === null) continue;
        if (cached !== undefined && cached.childs.includes(entry.after)) {
            parentOf.set(entry.after, cached);
        } else {
            needed.add(entry.after);
        }
    }
    const findParents = (root: Token, needed: Set<Token>) => {
        const visit = (token: Token): boolean => {
            for (const child of token.childs) {
                if (needed.has(child)) {
                    parentOf.set(child, token);
                    needed.delete(child);
                    if (needed.size === 0) return true;
                }
            }
            for (const child of token.childs) {
                if (visit(child)) return true;
            }
            return false;
        };
        visit(root);
    };
    if (needed.size > 0) {
        const sought = [...needed];
        const occurrence = expansionOccurrences.get(astProgram);
        if (occurrence === undefined) {
            findParents(astProgram, needed);
        } else {
            // Descendant occurrence: the ancestor plan
            // already knows where its union anchors sit,
            // and everything else in this template is
            // either a shared statement subtree (whose
            // anchors the plan answers, or foreign) or a
            // definition this descendant appended into a
            // level container. So answer plan anchors by
            // map, then walk only the container statement
            // lists and the appended subtrees hanging
            // from them -- not the whole template, which
            // the scan above revisited per descendant
            // (446 scans, 1.94M visits on the x11
            // compile, 89% of the anchors sought foreign
            // to the template). A combination inserted
            // by this same flush is searched by the
            // insertion loop below, as before; one
            // inserted by an earlier flush left with
            // that expansion.
            const plan = occurrence.plan;
            for (const anchor of sought) {
                const planParent = plan.unionAnchorParentOf.get(anchor);
                if (planParent === undefined) continue;
                const parent = occurrence.shells.get(planParent)
                    ?? planParent;
                if (parent.childs.includes(anchor)) {
                    parentOf.set(anchor, parent);
                    needed.delete(anchor);
                }
            }
            const scanContainer = (container: Token) => {
                for (const child of container.childs) {
                    if (needed.size === 0) return;
                    if (needed.has(child)) {
                        parentOf.set(child, container);
                        needed.delete(child);
                        continue;
                    }
                    if (plan.statementTokens.has(child)) continue;
                    if (child.expansionLevelBlock) {
                        scanContainer(child);
                    } else {
                        findParents(child, needed);
                    }
                }
            };
            if (needed.size > 0) scanContainer(astProgram);
        }
        const negative = occurrence !== undefined;
        for (const anchor of sought) {
            const parent = parentOf.get(anchor);
            if (parent !== undefined) {
                anchorParents.set(anchor, parent);
            } else if (negative) {
                anchorParents.set(anchor, null);
            }
        }
    }
    for (const entry of unionPendingDefinitions) {
        // An instantiation belongs to the program holding
        // its template definition: the main program, or
        // one macro expansion scope. Entries for another
        // program stay queued for that program's flush --
        // inserting them here would execute a definition
        // in a context it does not belong to.
        const parent = parentOf.get(entry.after);
        if (parent === undefined) {
            remaining.push(entry);
            continue;
        }
        // A combination inserted into an earlier expansion
        // executed there and kept its function index; as a
        // definition statement again it must start
        // unassigned, or the simulator runs its body as a
        // call and the parameters pop an empty stack.
        const resetFunctionIndex = (token: Token) => {
            if (token.type === "ref_block") token.functionIndex = undefined;
            token.childs.forEach(resetFunctionIndex);
        };
        resetFunctionIndex(entry.token);
        // Insert right after the template definition, in
        // whatever statement list holds it: the simulator
        // executes definitions in program order to fill
        // their signature slots, so an instantiated
        // combination must execute before any call below
        // the template, not at the end of the program.
        const index = parent.childs.indexOf(entry.after);
        if (index >= 0 && !parent.childs.includes(entry.token)) {
            parent.childs.splice(index + 1, 0, entry.token);
            inserted.push({ parent, token: entry.token });
            // A later entry may anchor inside the inserted
            // definition; search it for anchors not found
            // in the program yet.
            if (!parentOf.has(entry.token)) {
                parentOf.set(entry.token, parent);
            }
            const stillNeeded = new Set<Token>();
            for (const later of unionPendingDefinitions) {
                if (!parentOf.has(later.after)) stillNeeded.add(later.after);
            }
            if (stillNeeded.size > 0) findParents(entry.token, stillNeeded);
        }
    }
    unionPendingDefinitions.length = 0;
    unionPendingDefinitions.push(...remaining);
    return inserted;
}

// Signature collision: two signatures of one name whose
// parameter type sets intersect in every position can
// match the same call. That is an error at definition
// time, naming both signatures and the overlapping
// types -- never a silent most-specific-wins. Capture
// generality is not a collision: array Word any beside
// array Word Decimal intersect in no exact type, and
// the specific capture keeps winning as before. An
// instantiated combination never collides with its own
// template.
function checkSignatureCollision(
    nameToken: Token,
    definition: VarDefinitionFunction,
    candidate: FunctionSignature,
): void {
    const setsOf = (signature: FunctionSignature): ValueType[][] =>
        signature.ins.map((type, j) => signature.insSets?.[j] ?? [type]);
    const candidateSets = setsOf(candidate);
    for (const existing of definition.signatures) {
        if (existing === candidate) continue;
        if (candidate.instantiatedFrom === existing) continue;
        if (existing.instantiatedFrom === candidate) continue;
        // The same written union definition regrouped (an
        // expansion scope, a rescan) beside a combination
        // instantiated from it: one definition, not two
        // overloads. Same site and a combination of the
        // template's sets is the tell; a written overload
        // at another site still collides.
        const sameSite = existing.token.loc.filename === candidate.token.loc.filename
            && existing.token.loc.row === candidate.token.loc.row
            && existing.token.loc.col === candidate.token.loc.col;
        const combinationOf = (signature: FunctionSignature, template: FunctionSignature) =>
            template.insSets !== undefined
            && signature.ins.length === template.ins.length
            && signature.ins.every((type, j) =>
                template.insSets![j].some(member => strictTypesEqual(type, member)));
        if (sameSite && (combinationOf(candidate, existing)
            || combinationOf(existing, candidate))) continue;
        if (existing.ins.length !== candidate.ins.length) continue;
        const existingSets = setsOf(existing);
        const overlap: ValueType[] = [];
        let collides = true;
        for (let j = 0; j < candidateSets.length; j++) {
            const common = candidateSets[j].find(type =>
                existingSets[j].some(other => strictTypesEqual(type, other)));
            if (common === undefined) { collides = false; break; }
            overlap.push(common);
        }
        if (!collides) continue;
        const show = (signature: FunctionSignature) =>
            `${nameToken.txt}(${signatureDisplayIns(signature).join(", ")})`;
        logError(nameToken.loc,
            `signature collision: '${nameToken.txt}' is already defined as ${show(existing)} and this definition ${show(candidate)} can match the same call (both accept ${overlap.map(type => humanReadableType(type)).join(", ")}); rename or remove one overload`);
        exit();
    }
}

// Library target guard: a file may declare, in its
// leading comment block,
//   ; targets: [sharp]
//   ; targets: [c64 vic20]
//   ; targets: [!sharp]
// and including it for another target is a clear
// error at the include, instead of a backend complaint
// deep inside a naked body written for that platform
// (lib/sharp-real.cazz on c64 used to die with "naked
// function real_bin must end with its own RTS"). No
// header means every target, so user files and generic
// libraries (core, std, ansi) need none. A negated
// entry [!sharp] declares every target except that
// one: a library whose cost or semantics do not fit a
// platform refuses it by name, without enumerating the
// targets it does fit (a future target is then allowed
// by default, never silently excluded). Mixing plain
// and negated entries is malformed. The
// simulator is exempt: it is the semantic reference,
// and platform libraries carry sim bodies for it.
// amiga-dos is its own header name, distinct from the
// bare-metal amiga target, matching --amiga-dos.
const KNOWN_TARGETS = [
    "c64", "vcs", "vic20", "linux", "freebsd",
    "amiga", "amiga-dos", "sharp",
];
// Reserved memory declaration, same leading comment
// block as the targets guard:
//   ; reserved: [$C400-$CFFF]
//   ; reserved: [$C400-$C7FF $CC00-$CFFF]
// End inclusive, $hex / 0xhex / decimal. A library that
// owns a fixed memory block (screen RAM, sprite data, a
// charset copy) declares it here and the absolute slot
// allocator never places a variable or signature slot
// inside: before this, the graphics library reserved
// $C400-$CFFF by convention only and a large enough
// program's slots walked into the colour cells in
// silence. The mechanism is general -- the compiler
// knows intervals, never what they are for. Overlapping
// declarations from different libraries union (the
// allocator skips the merged set); including the same
// file twice collects its ranges once.
export function collectReservedHeader(source: string, includedName: string, loc: Location) {
    for (const line of source.split("\n")) {
        const trimmed = line.trim();
        if (trimmed === "") continue;
        if (!trimmed.startsWith(";")) break;
        const match = trimmed.match(/^;\s*reserved:\s*(.*)$/);
        if (match === null) continue;
        const list = match[1].match(/^\[([^\]]*)\]\s*$/);
        const malformed = () => {
            logError(loc, `${includedName}: malformed reserved header '${trimmed}', write ; reserved: [$C400-$CFFF] with inclusive address ranges`);
            exit();
        };
        if (list === null) malformed();
        const parts = list![1].trim().split(/\s+/).filter(part => part !== "");
        if (parts.length === 0) malformed();
        const parseAddress = (text: string): number => {
            const value = text.startsWith("$")
                ? parseInt(text.slice(1), 16)
                : text.toLowerCase().startsWith("0x")
                    ? parseInt(text.slice(2), 16)
                    : /^\d+$/.test(text) ? parseInt(text, 10) : NaN;
            if (!Number.isInteger(value) || value < 0) malformed();
            return value;
        };
        for (const part of parts) {
            const range = part.match(/^(.+)-(.+)$/);
            if (range === null) malformed();
            const start = parseAddress(range![1]);
            const end = parseAddress(range![2]);
            if (end < start) malformed();
            const known = S.reservedRanges.some(r =>
                r.start === start && r.end === end
                && r.source === includedName);
            if (!known) {
                S.reservedRanges.push({ start, end, source: includedName });
            }
        }
    }
}

function checkRequiresHeader(source: string, includedName: string, loc: Location) {
    for (const line of source.split("\n")) {
        const trimmed = line.trim();
        if (trimmed === "") continue;
        if (!trimmed.startsWith(";")) break;
        const match = trimmed.match(/^;\s*requires:\s*(.*)$/);
        if (match === null) continue;
        const list = match[1].match(/^\[([^\]]*)\]\s*$/);
        if (list === null) {
            logError(loc, `${includedName}: malformed requires header '${trimmed}', write ; requires: [selfmod]`);
            exit();
        }
        const features = list[1].trim().split(/\s+/).filter(name => name !== "");
        const unknown = features.filter(name => name !== "selfmod");
        if (features.length === 0 || unknown.length > 0) {
            logError(loc, `${includedName}: unknown feature${unknown.length === 1 ? "" : "s"} ${unknown.join(" ")} in requires header, known features are selfmod`);
            exit();
        }
        if (features.includes("selfmod")) {
            if (!S.selfmodRequiredBy.includes(includedName)) {
                S.selfmodRequiredBy.push(includedName);
            }
            const current = S.compileTarget;
            if (!S.allowSelfmod && current !== "sim" && current !== "simdebug") {
                logError(loc, `${includedName} requires self-modifying code (generated loops in an executable RAM buffer), which is off by default so programs stay ROM-safe; compile with --allow-selfmod to allow it`);
                exit();
            }
        }
        return;
    }
}

function checkTargetsHeader(source: string, includedName: string, loc: Location) {
    collectReservedHeader(source, includedName, loc);
    checkRequiresHeader(source, includedName, loc);
    for (const line of source.split("\n")) {
        const trimmed = line.trim();
        if (trimmed === "") continue;
        if (!trimmed.startsWith(";")) break;
        const match = trimmed.match(/^;\s*targets:\s*(.*)$/);
        if (match === null) continue;
        const list = match[1].match(/^\[([^\]]*)\]\s*$/);
        if (list === null) {
            logError(loc, `${includedName}: malformed targets header '${trimmed}', write ; targets: [${KNOWN_TARGETS.join(" ")}] with the targets this file is for`);
            exit();
        }
        const entries = list[1].trim().split(/\s+/).filter(name => name !== "");
        const negated = entries.filter(name => name.startsWith("!"));
        const plain = entries.filter(name => !name.startsWith("!"));
        if (negated.length > 0 && plain.length > 0) {
            logError(loc, `${includedName}: malformed targets header '${trimmed}', do not mix plain and negated (!name) targets`);
            exit();
        }
        const targets = negated.length > 0
            ? negated.map(name => name.slice(1)) : plain;
        const unknown = targets.filter(name => !KNOWN_TARGETS.includes(name));
        if (targets.length === 0 || unknown.length > 0) {
            logError(loc, `${includedName}: unknown target${unknown.length === 1 ? "" : "s"} ${unknown.join(" ")} in targets header, known targets are ${KNOWN_TARGETS.join(" ")}`);
            exit();
        }
        const current = S.compileTarget === "amiga" && S.amigaDos
            ? "amiga-dos" : S.compileTarget;
        if (current !== "sim" && current !== "simdebug"
            && (negated.length > 0
                ? targets.includes(current)
                : !targets.includes(current))) {
            logError(loc, negated.length > 0
                ? `${includedName} is not for target ${current} (declared targets: [!${targets.join(" !")}])`
                : `${includedName} is for target${targets.length === 1 ? "" : "s"} ${targets.join(" ")}, but the current target is ${current}`);
            exit();
        }
        return;
    }
}

function tokenizer(source: string, filename: string, vocabulary: Vocabulary, exemptReservedWords = false, includedFiles: Set<string> = new Set()): AST {
    // Union instantiation regroups written bodies through
    // this vocabulary; matching (in ast.ts) reaches it
    // through the registered instantiator.
    setUnionInstantiator((template, tokenChilds) =>
        instantiateUnionSignature(vocabulary, template, tokenChilds));

    let index = 0;
    let tokenStart = -1;
    let colStart = -1;
    let ret: AST = [];
    let row = 1;
    let col = 1;
    let stringStart = -1;

    const isSpace = (x: string) => " \t\n\r".includes(x);
    const pushSingleToken = (tokenText: string, atCol: number) => {
        const loc = { row: row, col: atCol, filename };
        const token = identifyToken(vocabulary, tokenText);
        if (token === undefined) {
            logError(loc, `unknown token '${tokenText}'`);
            exit();
        }
        // Out-of-range numeric literal: compile-time error,
        // never a silent truncation. The tokenizer only
        // enforces the widest cap (Number or Long, whichever
        // is wider on this target); whether a literal past
        // the Number range is legal depends on a following
        // !l in the same flat sequence, which
        // validateNumericLiterals decides. Negatives are
        // modulo notation, so the magnitude may reach the
        // all-ones value of its type.
        if (token.type === "literal" && token.literalType === "number") {
            const value = parseLiteralBigInt(tokenText);
            const magnitude = value < 0n ? -value : value;
            const cap = (1n << 64n) - 1n;
            if (magnitude > cap) {
                logError(loc, `the literal ${tokenText} does not fit in a 64-bit integer`);
                exit();
            }
        }
        let txt = tokenText;
        if (token.type === "literal" && (token.literalType === "string" || token.literalType?.[0] === "word")) {
            txt = tokenText.substring(1, tokenText.length - 1);
        } else if (token.type === "set_word") {
            txt = tokenText.substring(0, tokenText.length - 1);
        } else if (token.type === "lit_word") {
            txt = tokenText.substring(1);
        }
        // Reserved __ prefix: user source may neither define
        // nor reference a word starting with __, so gensym
        // temporaries (__g1, ...) and compiler internals
        // (__either, __foreach_*) cannot be written, guessed
        // or captured by user code. Exempt are macro expansion
        // output pieces (exemptReservedWords, generated
        // definitions and references pass through here) and
        // the system library files that legitimately
        // mention internals (lib/core.cazz __either,
        // lib/std.cazz __loop-step, lib/runtime.cazz).
        // String literals
        // containing __ are not word mentions and stay legal.
        const isWordMention = token.type === "word" || token.type === "lit_word" || token.type === "set_word"
            || (token.type === "literal" && token.literalType?.[0] === "word")
            || txt.startsWith("__");
        const isExemptFile = exemptReservedWords
            || filename.endsWith("/lib/core.cazz")
            || filename.endsWith("/lib/std.cazz")
            || filename.endsWith("/lib/runtime.cazz");
        if (isWordMention && txt.startsWith("__") && !isExemptFile
            && !(token.type === "literal" && token.literalType === "string")) {
            logError(loc, `word '${txt}' starts with '__', which is reserved for compiler and macro-generated names`);
            exit();
        }
        const toPush = { type: token.type, txt, sourceTxt: tokenText, loc, internalValueType: token.literalType, childs: [] };
        ret.push(toPush);
        return toPush;
    };

    // Field path (Perekk, 2027-01-02): an attached slash
    // is a path divider, not division -- s/nome reads the
    // field, s/nome: assigns it, s/indirizzo/citta nests.
    // The component after the slash is the literal field
    // name as written, never a variable or a string, so
    // it resolves at compile time against the struct
    // definition. Division keeps its spaces (a / b);
    // mixed spacing (s/ nome, s /nome) is a clear error,
    // with one exception: a bracketed base written
    // attached, [expr]/nome, where the slash starts the
    // token right after the closing bracket. The path
    // produces the same arrow/set_arrow nodes the old
    // s -> nome form produced, at the same highest
    // priority, so code generation is unchanged. This
    // is the one declared exception to the rule that a
    // word may contain any symbol: apart from the
    // division operator itself, no defined word
    // contains a slash.
    const pushToken = (tokenText: string) => {
        const loc = { row: row, col: colStart, filename };
        const isQuoted = tokenText.startsWith('"')
            || (tokenText.startsWith("'") && tokenText.endsWith("'")
                && tokenText.length > 1);
        if (isQuoted || !tokenText.includes("/")) {
            return pushSingleToken(tokenText, colStart);
        }
        if (tokenText === "'/") {
            // The division operator itself as a binder,
            // defining an overload: '/ :[ ... ].
            return pushSingleToken(tokenText, colStart);
        }
        if (tokenText.startsWith("'")) {
            logError(loc, `'${tokenText}': a field path cannot be a binder; write the base name and the literal field, as in s/nome`);
            exit();
        }
        if (tokenText === "/") {
            return pushSingleToken(tokenText, colStart);
        }
        const assigning = tokenText.endsWith(":");
        const body = assigning
            ? tokenText.substring(0, tokenText.length - 1) : tokenText;
        const parts = body.split("/");
        const bracketBase = parts[0] === ""
            && tokenStart > 0 && source[tokenStart - 1] === "]";
        if (parts.some(part => part === "") && !bracketBase) {
            logError(loc, `'${tokenText}': a field path is written attached, as in s/nome; division keeps its spaces, as in a / b`);
            exit();
        }
        const fields = parts.slice(1);
        for (const field of fields) {
            if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(field)
                && !/^\{[A-Za-z_][A-Za-z0-9_-]*\}$/.test(field)) {
                // A number-shaped component (3/4, -3/4)
                // is not a field path at all: the whole
                // attached form is one word, which a
                // declarative literal may claim at
                // grouping (a fraction pattern) and which
                // is otherwise an unknown word there.
                if (/^-?\d+$/.test(field.replace(/:$/, ""))) {
                    return pushSingleToken(tokenText, colStart);
                }
                logError(loc, `'${tokenText}': '${field}' is not a literal field name; the component after / is the field as written, never a variable or a string`);
                exit();
            }
        }
        let last: Token | undefined = undefined;
        let atCol = colStart;
        if (!bracketBase) {
            last = pushSingleToken(parts[0], atCol);
            atCol += parts[0].length;
        }
        for (let i = 0; i < fields.length; i++) {
            const arrowLoc = { row: row, col: atCol, filename };
            ret.push({
                type: "arrow" as TokenType, txt: "/", sourceTxt: "/",
                loc: arrowLoc, childs: [],
            });
            atCol += 1;
            const isLast = i === fields.length - 1;
            last = pushSingleToken(
                isLast && assigning ? fields[i] + ":" : fields[i], atCol);
            atCol += fields[i].length;
        }
        return last!;
    };

    let previousToken: Token | undefined = undefined;
    let currentToken: Token | undefined = undefined;
    while (index < source.length) {
        const char = source[index];

        if (isSpace(char)) {
            if (tokenStart > -1) {
                // space but was parsing a word
                previousToken = currentToken;
                currentToken = pushToken(source.substring(tokenStart, index));
                tokenStart = -1;
                colStart = -1;
            }
        } else {
            // not space, start parsing a word
            if (char === "/" && tokenStart === -1 && index + 1 < source.length && source[index + 1] === "/") {
                while (index < source.length && source[index] !== "\n") index++;
                col = 0;
                row++;
            } else if (char === ";") {
                while (index < source.length && source[index] !== "\n") index++;
                col = 0;
                row++;
            } else if (char === ":" && index + 1 < source.length && source[index + 1] === "[") {
                const loc = { row: row, col, filename };
                ret.push({ type: "open_ref_brackets", txt: ":[", sourceTxt: ":[", loc, childs: [] });
                index++;
                col++;
            } else if (char === "'" && index + 1 < source.length && source[index + 1] === "[") {
                const loc = { row: row, col, filename };
                ret.push({ type: "open_lit_brackets", txt: "'[", sourceTxt: "'[", loc, childs: [] });
                index++;
                col++;
            } else if (char === "[") {
                const loc = { row: row, col, filename };
                ret.push({ type: "open_brackets", txt: "[", sourceTxt: "[", loc, childs: [] });
            } else if (char === "]") {
                if (tokenStart > -1) {
                    // space but was parsing a word
                    previousToken = currentToken;
                    currentToken = pushToken(source.substring(tokenStart, index));
                    tokenStart = -1;
                    colStart = -1;
                }
                const loc = { row: row, col, filename };
                ret.push({ type: "close_brackets", txt: "]", sourceTxt: "]", loc, childs: [] });
            } else if (char === '"' && tokenStart === -1) {
                // starting a string
                colStart = col;
                stringStart = index;
                index++;
                col++;
                let collectString = "\"";
                while (index < source.length && source[index] !== '"') {
                    if (source[index] === "\\") {
                        index++;
                        col++;
                    }
                    collectString += source[index];
                    index++;
                    col++;
                }
                collectString += "\"";
                previousToken = currentToken;
                //currentToken = pushToken(source.substring(stringStart, index + 1));
                currentToken = pushToken(collectString);
                if (previousToken?.type === "include" && currentToken.type === "literal" && currentToken.internalValueType === "string") {
                    // Include is idempotent within one
                    // program: including the same file
                    // again -- directly, through another
                    // file, or down both sides of a
                    // diamond -- is a no-op, so libraries
                    // can include what they need without
                    // the program having to know who
                    // already brought it in (sharp and
                    // sharp-real both include std). The
                    // file is marked before it is read and
                    // tokenized, so a cycle back to a file
                    // still being included is a no-op too
                    // instead of recursing forever. Paths
                    // compare after resolution and
                    // normalization, so "lib/std.cazz",
                    // "./lib/std.cazz" and
                    // "lib/../lib/std.cazz" are one file.
                    const includedPath = resolveIncludeFile(
                        currentToken.txt, filename);
                    ret.pop(); // pop the string
                    ret.pop(); // ... and "include"
                    if (!includedFiles.has(includedPath)) {
                        includedFiles.add(includedPath);
                        const source = readFile(includedPath);
                        checkTargetsHeader(source, expandIncludeTarget(currentToken.txt), previousToken.loc);
                        const included = tokenizer(source, includedPath, vocabulary, false, includedFiles);
                        ret = ret.concat(included);
                    }
                }
            } else {
                if (tokenStart === -1) {
                    colStart = col;
                    tokenStart = index;
                }
            }
        }

        index++;
        col++;
        if (char === "\n") {
            col = 1;
            row++;
        }
    }
    if (tokenStart > -1) {
        previousToken = currentToken;
        currentToken = pushToken(source.substring(tokenStart));
    }

    return ret;
}

// Tokenize a program entry point. On the C64 target the
// naked runtime definitions (lib/runtime.cazz: the print
// cluster, stack and arithmetic routines, heap helpers) are
// prepended as an implicit include, so print and the rest
// of the runtime work in a program that includes nothing,
// exactly as when those routines were part of the fixed
// runtime. They are ordinary definitions: only the ones
// the generated code calls are emitted (see
// nakedBodiesAsm). The simulator has its own print and
// FreeBSD its own runtime, so neither gets the 6502 bodies.
// Tokenizing the include separately keeps the entry file
// locations untouched.
// ---------------------------------------------------------------------------
// .caxx library cache
//
// A program that starts with library includes (the usual
// shape: the implicit runtime for the 6502 targets, then
// leading include statements) re-parses the same library
// prefix for every compilation and every probe case:
// tokenizing, grouping and macro-expanding against the
// library scope is nearly all of a small program's compile
// time. The cache stores that prefix after parse, already
// grouped -- the prog AST with its contexts and definition
// specs, the expansion-scope template for the full prefix
// with its DCE and clone plans, the alias registry, the
// derive/type registry state and the hygiene/gensym
// counters -- serialized to a .caxx file on disk (and in
// process between compilations of one host). Loading it
// leaves only the user source to tokenize, group and
// compile: the fixed library cost is the file read, the
// dependency hash check and the graph deserialize.
//
// The snapshot is taken at the one point where the prefix
// is complete and untouched by whole-program passes: after
// grouping the prefix definitions, before grouping any user
// token. Every load deserializes a fresh graph, so a case
// mutating library state (an overload added, an alias
// created, a transported definition assigned) mutates only
// its own copy; the stored text is immutable. The build
// path also continues from a deserialized copy, so build
// and hit compilations are the same code path.
//
// Anything the snapshot cannot reproduce exactly falls
// back to tokenizing and parsing the whole program as
// before: no leading includes, user code before the
// includes, a prefix statement that is not a definition, a
// first user token that continues the last library
// statement, verbose logging, macro-expansion tracing, a
// corrupt or stale cache file, a library that fails to
// parse. The cache is an optimization only; --no-caxx,
// compileCazzillo({ caxx: false }) or CAZZ_CAXX=0 turn it
// off, CAZZ_CAXX_DIR moves the disk directory (default
// .caxx/ under the working directory), CAZZ_CAXX_DEBUG=1
// reports hit/build/fallback on stderr.
//
// Invalidation is by content: the header carries the
// format version, the compiler version, a hash of the
// compiler sources, the target and Number width, and the
// sha256 of every dependency source in the include
// closure. A changed library, a changed include graph (it
// requires changing a file already in the closure), or a
// changed compiler is a miss and a rebuild.

const CAXX_COUNTERS = [
    "macroExpansionIndex", "gensymIndex", "macroGroupIndex",
    "contextIdIndex", "foreachSiteIndex", "functionIndex",
    "literalRegistrationIndex",
] as const;

type CaxxCounters = Record<string, number>;

function caxxReadCounters(): CaxxCounters {
    const counters: CaxxCounters = {};
    for (const name of CAXX_COUNTERS) counters[name] = S[name];
    return counters;
}

function caxxWriteCounters(counters: CaxxCounters) {
    for (const name of CAXX_COUNTERS) {
        if (typeof counters[name] === "number") S[name] = counters[name];
    }
}

// Checkpoint records of the templated scope nodes whose
// whole definition path belongs to the snapshot graph
// (keptTokens): the skeleton trie to those nodes, parent
// by index, templated nodes carrying their groupStart
// and delta counters. A templated node whose path holds
// a definition outside the graph -- a transient
// substitute variant the snapshot does not carry -- is
// left out: no future completeCode can name that token
// identity again, and if its template is ever rebuilt
// inside a replay batch grouping, the replay counter
// position is the original one, so the natural rebuild
// consumes exactly what the original build consumed.
function collectScopeCheckpoints(
    keptTokens: Set<Token>,
    exclude?: Set<ExpansionScopeNode>,
): CaxxScopeCheckpoint[] {
    const depths = new Map<ExpansionScopeNode, number>();
    const depthOf = (node: ExpansionScopeNode): number => {
        let depth = depths.get(node);
        if (depth === undefined) {
            depth = node.parent === undefined
                ? 0 : depthOf(node.parent) + 1;
            depths.set(node, depth);
        }
        return depth;
    };
    const included: ExpansionScopeNode[] = [];
    const skeleton = new Set<ExpansionScopeNode>();
    const candidates = [S.expansionScopeRoot, ...S.expansionScopeNodes];
    for (const node of candidates) {
        if (node.template === undefined || node.checkpoint === undefined
            || exclude?.has(node)) continue;
        const path: ExpansionScopeNode[] = [];
        let kept = true;
        for (let current: ExpansionScopeNode | undefined = node;
            current !== undefined; current = current.parent) {
            path.push(current);
            if (current.definition !== undefined
                && !keptTokens.has(current.definition)) {
                kept = false;
                break;
            }
        }
        if (!kept) continue;
        included.push(node);
        for (const ancestor of path) skeleton.add(ancestor);
    }
    if (included.length === 0) return [];
    const ordered = [...skeleton]
        .sort((a, b) => depthOf(a) - depthOf(b));
    const indexOf = new Map(ordered.map((node, i) => [node, i]));
    const includedSet = new Set(included);
    return ordered.map(node => ({
        parent: node.parent === undefined
            ? -1 : indexOf.get(node.parent)!,
        definition: node.definition,
        groupStart: includedSet.has(node)
            ? { ...node.checkpoint!.groupStart } : undefined,
        delta: includedSet.has(node)
            ? { ...node.checkpoint!.delta } : undefined,
    }));
}

// Merge snapshot checkpoint records into the trie rooted
// at root, creating skeleton nodes by definition-token
// identity and marking templated nodes restored (their
// template rebuilds on demand in replay). Existing
// nodes and checkpoint records win: merging the prebuild
// delta checkpoints over the library-end trie must not
// overwrite a record the library parse already made.
// Throws on a malformed list; the caller falls back to a
// whole parse.
function mergeScopeCheckpoints(
    entries: CaxxScopeCheckpoint[],
    root: ExpansionScopeNode,
): ExpansionScopeNode[] {
    if (!Array.isArray(entries)) {
        throw new Error("caxx: malformed scope checkpoints");
    }
    entries.forEach((entry, i) => {
        const recordOk = (entry.groupStart === undefined
            && entry.delta === undefined)
            || (typeof entry.groupStart === "object"
                && typeof entry.delta === "object"
                && CAXX_COUNTERS.every(name =>
                    typeof entry.groupStart![name] === "number"
                    && typeof entry.delta![name] === "number"));
        if (entry === null || typeof entry !== "object"
            || !Number.isInteger(entry.parent)
            || entry.parent < -1 || entry.parent >= i
            || (i === 0 && entry.parent !== -1)
            || (entry.parent === -1 && entry.definition !== undefined)
            || (entry.parent >= 0
                && (entry.definition === undefined
                    || typeof entry.definition.type !== "string"))
            || !recordOk) {
            throw new Error("caxx: malformed scope checkpoints");
        }
    });
    const merged: ExpansionScopeNode[] = [];
    entries.forEach((entry, i) => {
        if (entry.parent === -1) {
            merged.push(root);
            if (entry.groupStart !== undefined
                && root.checkpoint === undefined) {
                root.checkpoint = {
                    groupStart: { ...entry.groupStart },
                    delta: { ...entry.delta! },
                    restored: true,
                };
            }
            return;
        }
        const parent = merged[entry.parent];
        let node = parent.children.get(entry.definition!);
        if (node === undefined) {
            node = newExpansionScopeNode(parent, entry.definition);
            parent.children.set(entry.definition!, node);
        }
        if (entry.groupStart !== undefined
            && node.checkpoint === undefined) {
            node.checkpoint = {
                groupStart: { ...entry.groupStart },
                delta: { ...entry.delta! },
                restored: true,
            };
        }
        merged.push(node);
    });
    return merged;
}

// Restore a snapshot's checkpoint trie as this
// compilation's expansion scope trie.
function restoreScopeCheckpoints(entries: CaxxScopeCheckpoint[]) {
    const root: ExpansionScopeNode = {
        parent: undefined, definition: undefined,
        template: undefined, clonePlan: undefined,
        children: new WeakMap(),
    };
    S.expansionScopeNodes = [];
    const merged = mergeScopeCheckpoints(entries, root);
    S.expansionScopeRoot = root;
    if (!merged.includes(root)) S.expansionScopeNodes.push(root);
}

const builtinUnions: Array<[string, string[]]> =
    [...unionRegistry].map(([name, members]) => [name, [...members]]);

function resetUnionRegistry() {
    unionRegistry.clear();
    for (const [name, members] of builtinUnions) {
        unionRegistry.set(name, [...members]);
    }
}

// Leading include statements of the entry source: include
// tokens at the very start, separated only by whitespace
// and comments. The scan mirrors the tokenizer's comment
// and string rules; anything it does not recognize simply
// ends the prefix (or makes it empty), never an error.
function scanLeadingIncludes(source: string): string[] {
    const includes: string[] = [];
    let i = 0;
    const skipSpaceAndComments = () => {
        for (;;) {
            while (i < source.length && /\s/.test(source[i])) i++;
            if (source[i] === ";"
                || (source[i] === "/" && source[i + 1] === "/")) {
                while (i < source.length && source[i] !== "\n") i++;
                continue;
            }
            return;
        }
    };
    for (;;) {
        skipSpaceAndComments();
        if (!source.startsWith("include", i)) break;
        const after = source[i + "include".length];
        if (after === undefined || !/\s/.test(after)) break;
        i += "include".length;
        skipSpaceAndComments();
        if (source[i] !== '"') return [];
        i++;
        let path = "";
        let closed = false;
        while (i < source.length) {
            const ch = source[i];
            if (ch === "\\" && i + 1 < source.length) {
                path += source[i + 1];
                i += 2;
                continue;
            }
            if (ch === '"') {
                closed = true;
                i++;
                break;
            }
            if (ch === "\n") break;
            path += ch;
            i++;
        }
        if (!closed || path.length === 0) return [];
        includes.push(path);
    }
    return includes;
}

// Console output and host diagnostics produced while
// parsing the prefix (or prebuilding its template) are
// captured, stored in the snapshot and replayed at the
// point a compilation without the cache would produce
// them, so warnings and progress output do not depend on
// whether the library came from disk.
function captureCaxxOutput<T>(output: string[], fn: () => T): T {
    const original = { log: console.log, warn: console.warn, error: console.error };
    const record = (...args: unknown[]) => {
        output.push(args.map(arg =>
            typeof arg === "string" ? arg : String(arg)).join(" "));
    };
    console.log = record;
    console.warn = record;
    console.error = record;
    try {
        return fn();
    } finally {
        console.log = original.log;
        console.warn = original.warn;
        console.error = original.error;
    }
}

function captureCaxxDiagnostics<T>(
    diagnostics: CazzilloDiagnostic[],
    fn: () => T,
): T {
    const previous = S.hostDiagnostics;
    S.hostDiagnostics = diagnostics;
    try {
        return fn();
    } finally {
        S.hostDiagnostics = previous;
    }
}

function replayCaxxDiagnostics(diagnostics: CazzilloDiagnostic[]) {
    for (const diagnostic of diagnostics) {
        logError(
            { filename: diagnostic.filename, row: diagnostic.row, col: diagnostic.col },
            diagnostic.message, diagnostic.warning);
    }
}

// The compiler options a cache attempt must preserve
// across its fallback reset: everything the caller set on
// S before tokenizeProgram, plus the source-code registry
// and the union registry as they were.
type CaxxOptionsSnapshot = {
    zpRegistersEnabled: boolean;
    compileTarget: typeof S.compileTarget;
    vic20Ram: typeof S.vic20Ram;
    amigaDos: boolean;
    sharpOrigin: number | undefined;
    sharpRam: number | undefined;
    sharpRom: string | undefined;
    compact: boolean;
    targetNumberWidth: number;
    zpPoolConfigured: typeof S.zpPoolConfigured;
    zpNoInline: boolean;
    allocReportEnabled: boolean;
    allowSelfmod: boolean;
    zpFallbackReportEnabled: boolean;
    compilerLogLevel: typeof S.compilerLogLevel;
    showMacroExpansion: typeof S.showMacroExpansion;
    hostOnProgress: typeof S.hostOnProgress;
    hostVirtualFiles: typeof S.hostVirtualFiles;
    hostDiagnostics: typeof S.hostDiagnostics;
    hostCwd: typeof S.hostCwd;
    vocabulary: Vocabulary;
    caxxEnabled: boolean;
    caxxDisk: boolean | undefined;
    macroExpansionMs: number;
    sourceCode: Record<string, string>;
    unions: Array<[string, string[]]>;
};

function snapshotCaxxOptions(vocabulary: Vocabulary): CaxxOptionsSnapshot {
    return {
        zpRegistersEnabled: S.zpRegistersEnabled,
        compileTarget: S.compileTarget,
        vic20Ram: S.vic20Ram,
        amigaDos: S.amigaDos,
        sharpOrigin: S.sharpOrigin,
        sharpRam: S.sharpRam,
        sharpRom: S.sharpRom,
        compact: S.compact,
        targetNumberWidth: S.targetNumberWidth,
        zpPoolConfigured: S.zpPoolConfigured,
        zpNoInline: S.zpNoInline,
        allocReportEnabled: S.allocReportEnabled,
        allowSelfmod: S.allowSelfmod,
        zpFallbackReportEnabled: S.zpFallbackReportEnabled,
        compilerLogLevel: S.compilerLogLevel,
        showMacroExpansion: S.showMacroExpansion,
        hostOnProgress: S.hostOnProgress,
        hostVirtualFiles: S.hostVirtualFiles,
        hostDiagnostics: S.hostDiagnostics,
        hostCwd: S.hostCwd,
        vocabulary,
        caxxEnabled: S.caxxEnabled,
        caxxDisk: S.caxxDisk,
        macroExpansionMs: S.macroExpansionMs,
        sourceCode: { ...S.sourceCode },
        unions: [...unionRegistry].map(([name, members]) =>
            [name, [...members]] as [string, string[]]),
    };
}

function restoreCaxxOptions(snapshot: CaxxOptionsSnapshot) {
    resetCompilerState();
    S.zpRegistersEnabled = snapshot.zpRegistersEnabled;
    S.compileTarget = snapshot.compileTarget;
    S.vic20Ram = snapshot.vic20Ram;
    S.amigaDos = snapshot.amigaDos;
    S.sharpOrigin = snapshot.sharpOrigin;
    S.sharpRam = snapshot.sharpRam;
    S.sharpRom = snapshot.sharpRom;
    S.compact = snapshot.compact;
    S.targetNumberWidth = snapshot.targetNumberWidth;
    S.zpPoolConfigured = snapshot.zpPoolConfigured;
    S.zpNoInline = snapshot.zpNoInline;
    S.allocReportEnabled = snapshot.allocReportEnabled;
    S.allowSelfmod = snapshot.allowSelfmod;
    S.zpFallbackReportEnabled = snapshot.zpFallbackReportEnabled;
    S.compilerLogLevel = snapshot.compilerLogLevel;
    S.showMacroExpansion = snapshot.showMacroExpansion;
    S.hostOnProgress = snapshot.hostOnProgress;
    S.hostVirtualFiles = snapshot.hostVirtualFiles;
    S.hostDiagnostics = snapshot.hostDiagnostics;
    S.hostCwd = snapshot.hostCwd;
    S.vocabulary = snapshot.vocabulary;
    S.caxxEnabled = snapshot.caxxEnabled;
    S.caxxDisk = snapshot.caxxDisk;
    S.macroExpansionMs = 0; // hit: no expansion ran
    S.sourceCode = { ...snapshot.sourceCode };
    unionRegistry.clear();
    for (const [name, members] of snapshot.unions) {
        unionRegistry.set(name, [...members]);
    }
}

// The cache only applies to a compilation starting from
// the canonical fresh state the CLI and the probe harness
// establish with resetCompilerState: counters at zero, no
// aliases, no transported reads, no codegen state. A host
// that compiles without resetting keeps the old behavior
// (and the old numbering) untouched.
function caxxEligible(): boolean {
    return S.caxxEnabled
        && !caxxEnvDisabled()
        && S.compilerLogLevel !== "verbose"
        && S.showMacroExpansion.length === 0
        && S.caxxPending === undefined
        && S.caxxDelta === undefined
        && S.macroExpansionIndex === 0
        && S.gensymIndex === 0
        && S.macroGroupIndex === 0
        && S.contextIdIndex === 0
        && S.foreachSiteIndex === 0
        && S.functionIndex === 0
        && S.definitionAliasRegistry.size === 0
        && S.macroTransportedReads.length === 0
        && !S.multiPostfixDefined
        && S.deferMacroExpansion === 0
        && S.syntaxCaptureDepth === 0
        && S.stringTable.length === 0
        && S.romArrayTables.size === 0
        && S.printDescriptors.length === 0;
}

type CaxxSnapshotGraph = {
    prog: Token;
    completeCode: Token[];
    chain: Array<{
        parent: unknown;
        definition: Token | undefined;
        template: Token | undefined;
        clonePlan: ExpansionClonePlan | undefined;
    }>;
    dcePlans: Array<[Token, ExpansionDcePlan | null]>;
    snapshotPlans: Array<[Token, ExpansionSnapshotPlan]>;
    parameterDefaults: Array<[Token, Token]>;
    contextAliases: Array<[Context, string[]]>;
    contextIds: Array<[Context, number]>;
    aliasRegistry: Array<[string, { originalName: string; ownerContext: Context }]>;
    counters: CaxxCounters;
    multiPostfixDefined: boolean;
    transportedReads: typeof S.macroTransportedReads;
    unions: Array<[string, string[]]>;
    diagnostics: CazzilloDiagnostic[];
    output: string[];
    sourceCode: Array<[string, string]>;
    delta: CaxxDelta;
    // Checkpoint records of the templates built while
    // grouping the prefix (library-end state), and of
    // the templates the prebuild materialised on top of
    // them (merged only when the delta applies).
    scopeCheckpoints: CaxxScopeCheckpoint[];
    deltaScopeCheckpoints: CaxxScopeCheckpoint[];
};

// Build the snapshot graph for a parsed library prefix.
// The prefix prog is grouped and typechecked; diagnostics
// and output already captured from tokenizing and grouping
// it are extended with the completeCode derivation, which
// belongs to the prefix phase. The template prebuild is
// captured separately as the delta (see CaxxDelta in
// ast.ts): its counter consumption, alias creations,
// transported reads, diagnostics, output and union
// registrations are replayed when the first user macro
// expansion would have built the template lazily.
function buildCaxxSnapshotGraph(
    prog: Token,
    vocabulary: Vocabulary,
    depLoc: Location,
    diagnostics: CazzilloDiagnostic[],
    output: string[],
    depSources: Map<string, string>,
): { graph: CaxxSnapshotGraph; prune: CaxxPrune } {
    const prefixStatements = prog.childs;
    for (const statement of prefixStatements) {
        if (statement.type !== "lit_word" && statement.type !== "struct"
            && statement.type !== "derive"
            && statement.type !== "literal_decl") {
            throw new Error(
                `caxx: library prefix statement is ${statement.type}, not a definition`);
        }
    }
    let completeCode: Token[] = [];
    captureCaxxDiagnostics(diagnostics, () =>
        captureCaxxOutput(output, () => {
            completeCode = applyExpansionSubstitutePlan(
                expansionScopeCacheFor(prefixStatements).cache,
                new Set(), new Map(), vocabulary).completeCode;
        }));

    // Library-end state: what a compilation without the
    // cache holds after grouping the prefix, before any
    // user token. The snapshot restores exactly this.
    const counters = caxxReadCounters();
    const aliasRegistry = [...S.definitionAliasRegistry]
        .map(([alias, info]) => [alias, { ...info }] as
            [string, { originalName: string; ownerContext: Context }]);
    const transportedReads = [...S.macroTransportedReads];
    const unions = [...unionRegistry].map(([name, members]) =>
        [name, [...members]] as [string, string[]]);
    const multiPostfixDefined = S.multiPostfixDefined;
    const aliasNamesBefore = new Set(S.definitionAliasRegistry.keys());
    const unionsBefore = new Map(unions.map(([name, members]) =>
        [name, members.join("\0")]));

    // A prefix this large (the VCS library) cannot fit
    // the prefix graph cap once the template duplicates
    // it; abandon before the expensive prebuild. The
    // whole-program snapshot covers those compilations.
    let prefixTokens = 0;
    const countTokens = (token: Token) => {
        prefixTokens++;
        token.childs.forEach(countTokens);
        token.syntaxElements?.forEach(countTokens);
    };
    countTokens(prog);
    if (prefixTokens > 20000) {
        throw new Error(
            `caxx: library prefix too large (${prefixTokens} tokens)`);
    }

    // Checkpoint records as of library end, before the
    // prebuild: the templates grouping the prefix built,
    // which a lazy compilation would hold at this point.
    const libraryKeptTokens = new Set<Token>();
    const keepLibraryToken = (token: Token) => {
        if (libraryKeptTokens.has(token)) return;
        libraryKeptTokens.add(token);
        token.childs.forEach(keepLibraryToken);
        token.syntaxElements?.forEach(keepLibraryToken);
    };
    keepLibraryToken(prog);
    completeCode.forEach(keepLibraryToken);
    for (const token of [...libraryKeptTokens]) {
        const defaultDefinition = S.parameterDefaultCache.get(token);
        if (defaultDefinition !== undefined) {
            keepLibraryToken(defaultDefinition);
        }
    }
    const scopeCheckpoints = collectScopeCheckpoints(libraryKeptTokens);
    const templatedBeforePrebuild = new Set(
        [S.expansionScopeRoot, ...S.expansionScopeNodes]
            .filter(node => node.template !== undefined));

    // Prebuild the full-prefix expansion template and its
    // plans, as the first user macro expansion would.
    const deltaDiagnostics: CazzilloDiagnostic[] = [];
    const deltaOutput: string[] = [];
    let fullNode: ExpansionScopeNode | undefined;
    let template: Token | undefined;
    captureCaxxDiagnostics(deltaDiagnostics, () =>
        captureCaxxOutput(deltaOutput, () => {
            fullNode = expansionScopeNodeFor(completeCode);
            template = buildExpansionScopeTemplate(
                fullNode, completeCode, vocabulary, depLoc);
            registerDefinitionAliasPlaceholders(template);
            if (!S.expansionDcePlans.has(template)) {
                S.expansionDcePlans.set(
                    template, buildExpansionDcePlan(template));
            }
            if (S.expansionDcePlans.get(template) === null
                && !S.expansionSnapshotPlans.has(template)) {
                snapshotExpansionProgram(template);
            }
            if (fullNode.clonePlan === undefined) {
                fullNode.clonePlan = buildExpansionClonePlan(template);
            }
        }));
    const afterCounters = caxxReadCounters();
    const deltaCounters: CaxxCounters = {};
    for (const name of CAXX_COUNTERS) {
        deltaCounters[name] = afterCounters[name] - counters[name];
    }
    const delta: CaxxDelta = {
        counters: deltaCounters,
        aliasAdditions: [...S.definitionAliasRegistry]
            .filter(([alias]) => !aliasNamesBefore.has(alias))
            .map(([alias, info]) => ({
                alias,
                originalName: info.originalName,
                ownerContext: info.ownerContext,
                contextId: S.contextIds.get(info.ownerContext),
            })),
        transportedAdditions:
            S.macroTransportedReads.slice(transportedReads.length),
        diagnosticsAdditions: deltaDiagnostics,
        outputAdditions: deltaOutput,
        unionAdditions: [...unionRegistry]
            .filter(([name, members]) =>
                unionsBefore.get(name) !== members.join("\0"))
            .map(([name, members]) => [name, [...members]] as [string, string[]]),
        multiPostfixDefined: S.multiPostfixDefined && !multiPostfixDefined,
    };

    // The trie chain root..full, as shadow nodes: only the
    // full node carries its template and clone plan. The
    // intermediate checkpoint templates are not stored
    // either, but their checkpoint records are (above and
    // below): after a restore they rebuild on demand in
    // replay, so a divergent scope -- which discards the
    // cached full template and builds for real -- and a
    // descendant scope alike regroup exactly the batches
    // a lazy compilation would (see caxxTemplateRequest).
    const chainNodes: ExpansionScopeNode[] = [];
    for (let node: ExpansionScopeNode | undefined = fullNode;
        node !== undefined; node = node.parent) {
        chainNodes.unshift(node);
    }
    const chain: CaxxSnapshotGraph["chain"] = [];
    chainNodes.forEach((node, i) => {
        chain.push({
            parent: i === 0 ? undefined : chain[i - 1],
            definition: node.definition,
            template: node === fullNode ? template : undefined,
            clonePlan: node === fullNode ? node.clonePlan : undefined,
        });
    });

    const dcePlan = S.expansionDcePlans.get(template!);
    const dcePlans: CaxxSnapshotGraph["dcePlans"] =
        dcePlan === undefined ? [] : [[template!, dcePlan]];
    const snapshotPlan = S.expansionSnapshotPlans.get(template!);
    const snapshotPlans: CaxxSnapshotGraph["snapshotPlans"] =
        snapshotPlan === undefined ? [] : [[template!, snapshotPlan]];

    // Contexts that belong to the snapshot: reached from
    // the prog, the template, the plans and the alias
    // owners through token.context chains. A metadata.scope
    // pointing outside this set is pruned at serialization:
    // keeping it would pull the intermediate template
    // forest the scope was captured in into the graph,
    // while dropping it only loses definition-site
    // resolution for a token whose scope is not part of
    // the prefix (the splice falls back to the caller
    // context, as it does for tokens without a scope).
    const keptContexts = new Set<Context>();
    const keptTokens = new Set<Token>();
    const keepContext = (context: Context | undefined) => {
        while (context !== undefined && !keptContexts.has(context)) {
            keptContexts.add(context);
            context = context.parent;
        }
    };
    const walkToken = (token: Token) => {
        if (keptTokens.has(token)) return;
        keptTokens.add(token);
        keepContext(token.context);
        token.childs.forEach(walkToken);
        token.syntaxElements?.forEach(walkToken);
    };
    walkToken(prog);
    walkToken(template!);
    completeCode.forEach(walkToken);
    for (const [, info] of aliasRegistry) keepContext(info.ownerContext);
    for (const addition of delta.aliasAdditions) {
        keepContext(addition.ownerContext);
    }
    if (dcePlan) {
        for (const node of dcePlan.nodes) {
            walkToken(node.token);
            walkToken(node.parent);
        }
        for (const spec of dcePlan.specs) {
            if (spec.type !== "function") walkToken(spec.token);
            if (spec.type === "function") {
                for (const signature of spec.signatures) {
                    walkToken(signature.token);
                }
            }
        }
    }
    if (snapshotPlan) {
        snapshotPlan.tokens.forEach(walkToken);
        snapshotPlan.contexts.forEach(keepContext);
    }
    if (fullNode!.clonePlan) {
        fullNode!.clonePlan.tokens.forEach(walkToken);
        fullNode!.clonePlan.contexts.forEach(keepContext);
    }
    const parameterDefaults: Array<[Token, Token]> = [];
    for (const token of keptTokens) {
        const defaultDefinition = S.parameterDefaultCache.get(token);
        if (defaultDefinition !== undefined) {
            parameterDefaults.push([token, defaultDefinition]);
            walkToken(defaultDefinition);
        }
    }
    const contextAliases: Array<[Context, string[]]> = [];
    const contextIds: Array<[Context, number]> = [];
    for (const context of keptContexts) {
        const aliases = S.contextAliasNames.get(context);
        if (aliases !== undefined && aliases.size > 0) {
            contextAliases.push([context, [...aliases]]);
        }
        const id = S.contextIds.get(context);
        if (id !== undefined) contextIds.push([context, id]);
    }

    // The prog loc names the entry file in a live parse;
    // the snapshot stores a dependency location instead, so
    // the file does not depend on which entry built it.
    prog.loc = depLoc;

    const graph: CaxxSnapshotGraph = {
        prog,
        completeCode,
        chain,
        dcePlans,
        snapshotPlans,
        parameterDefaults,
        contextAliases,
        contextIds,
        aliasRegistry,
        counters,
        multiPostfixDefined,
        transportedReads,
        unions,
        diagnostics,
        output,
        sourceCode: [...depSources],
        delta,
        scopeCheckpoints,
        // Templates the prebuild materialised beyond the
        // library-end set, collected against the full
        // kept-token set of the finished graph.
        deltaScopeCheckpoints: collectScopeCheckpoints(
            keptTokens, templatedBeforePrebuild),
    };

    const blockTypes = new Set([
        "block", "ref_block", "word_block", "syntax_block",
        "array", "record", "group", "prog",
    ]);
    const prune: CaxxPrune = (object, key, value) => {
        if (key === "scope"
            && !keptContexts.has(value as Context)) {
            return undefined;
        }
        const isToken = typeof object.type === "string"
            && typeof object.txt === "string"
            && Array.isArray(object.childs);
        if (isToken) {
            // Link fields are rebuilt by buildLinks/relink;
            // auxSimValue is a simulator cache.
            if (key === "parent" || key === "sibling"
                || key === "index" || key === "auxSimValue") {
                return undefined;
            }
            // A block's txt repeats its whole subtree text,
            // which is quadratic over nested blocks. The
            // text itself is reconstructed from the childs
            // wherever it is materialised (tokenToString);
            // the one display that reads it directly is the
            // asm statement comment, which shows the first
            // 20 characters plus "..." when longer. Keeping
            // exactly that prefix reproduces the comment
            // byte for byte; an error message quoting a
            // library block shows the truncated form.
            if ((key === "txt" || key === "sourceTxt")
                && blockTypes.has(object.type as string)
                && typeof value === "string" && value.length > 23) {
                return value.slice(0, 20) + "...";
            }
        }
        // spec.reference is a derived reference list,
        // reset and recounted by checkForUnusedCode.
        if (key === "reference"
            && (object.type === "value" || object.type === "function"
                || object.type === "struct" || object.type === "derived")
            && "global" in object) {
            return [];
        }
        return value;
    };
    return { graph, prune };
}

// Restore a deserialized snapshot as the compilation's
// library prefix state and return the pending prefix for
// parse(). Throws on any shape mismatch; the caller falls
// back to a whole parse.
function restoreCaxxSnapshot(
    graph: unknown,
    entryFilename: string,
    outcome: "hit" | "build",
): CaxxPending {
    const snapshot = graph as CaxxSnapshotGraph;
    if (snapshot === null || typeof snapshot !== "object"
        || snapshot.prog?.type !== "prog"
        || !Array.isArray(snapshot.prog.childs)
        || !Array.isArray(snapshot.completeCode)
        || !Array.isArray(snapshot.chain) || snapshot.chain.length === 0
        || typeof snapshot.counters !== "object"
        || !Array.isArray(snapshot.aliasRegistry)
        || !Array.isArray(snapshot.diagnostics)
        || !Array.isArray(snapshot.output)
        || !Array.isArray(snapshot.scopeCheckpoints)
        || !Array.isArray(snapshot.deltaScopeCheckpoints)
        || snapshot.delta === undefined) {
        throw new Error("caxx: malformed snapshot");
    }
    for (const statement of snapshot.prog.childs) {
        if (statement.type !== "lit_word" && statement.type !== "struct"
            && statement.type !== "derive"
            && statement.type !== "literal_decl") {
            throw new Error("caxx: snapshot prefix is not definitions");
        }
    }
    const nodes: ExpansionScopeNode[] = snapshot.chain.map(shadow => ({
        parent: undefined,
        definition: shadow.definition,
        template: shadow.template,
        clonePlan: shadow.clonePlan,
        children: new WeakMap(),
    }));
    nodes.forEach((node, i) => {
        if (i === 0) return;
        if (snapshot.chain[i].parent !== snapshot.chain[i - 1]
            || node.definition === undefined) {
            throw new Error("caxx: malformed scope chain");
        }
        node.parent = nodes[i - 1];
        nodes[i - 1].children.set(node.definition, node);
    });
    const fullNode = nodes.at(-1)!;
    if (fullNode.template === undefined) {
        throw new Error("caxx: snapshot has no template");
    }

    S.expansionScopeRoot = nodes[0];
    S.expansionScopeNodes = [...nodes];
    // Library-end checkpoint trie over the main chain:
    // skeleton nodes merge by definition identity, so a
    // checkpoint on the chain lands on its chain node.
    mergeScopeCheckpoints(snapshot.scopeCheckpoints, nodes[0]);
    S.parameterDefaultCache = new WeakMap(snapshot.parameterDefaults);
    S.expansionDcePlans = new WeakMap(snapshot.dcePlans);
    S.expansionSnapshotPlans = new WeakMap(snapshot.snapshotPlans);
    S.definitionAliasRegistry.clear();
    for (const [alias, info] of snapshot.aliasRegistry) {
        S.definitionAliasRegistry.set(alias, info);
    }
    for (const [context, aliases] of snapshot.contextAliases) {
        S.contextAliasNames.set(context, new Set(aliases));
    }
    for (const [context, id] of snapshot.contextIds) {
        S.contextIds.set(context, id);
    }
    caxxWriteCounters(snapshot.counters);
    if (S.literalRegistrationIndex > 0) {
        S.literalPatternsDefined = true;
    }
    S.multiPostfixDefined = snapshot.multiPostfixDefined;
    S.macroTransportedReads = [...snapshot.transportedReads];
    unionRegistry.clear();
    for (const [name, members] of snapshot.unions) {
        unionRegistry.set(name, [...members]);
    }
    for (const [path, source] of snapshot.sourceCode) {
        S.sourceCode[path] = source;
    }
    S.caxxDelta = {
        fullNode, delta: snapshot.delta,
        checkpoints: snapshot.deltaScopeCheckpoints,
    };
    snapshot.prog.loc = { row: 1, col: 1, filename: entryFilename };
    reportProgress({
        phase: "parsing", macrosExpanded: S.macroExpansionIndex,
    });
    return {
        prog: snapshot.prog,
        prefixStatements: [...snapshot.prog.childs],
        diagnostics: snapshot.diagnostics,
        output: snapshot.output,
        outcome,
    };
}

// First template request after a snapshot restore. A
// request for the full prefix or a descendant scope is
// where the lazy build would have happened: apply the
// prebuild delta once, before any user definition is
// appended, so numbering continues exactly. A divergent
// or subset scope (a captured-name default substitution
// inside the prefix, a sim body scope in registration
// order) discards the cached template and delta and
// builds for real: slower, but its numbering is the lazy
// one by construction.
function caxxTemplateRequest(node: ExpansionScopeNode) {
    const pending = S.caxxDelta;
    if (pending === undefined) return;
    S.caxxDelta = undefined;
    let descendant = false;
    for (let current: ExpansionScopeNode | undefined = node;
        current !== undefined; current = current.parent) {
        if (current === pending.fullNode) {
            descendant = true;
            break;
        }
    }
    if (!descendant) {
        const template = pending.fullNode.template;
        pending.fullNode.template = undefined;
        pending.fullNode.clonePlan = undefined;
        if (template !== undefined) {
            S.expansionDcePlans.delete(template);
            S.expansionSnapshotPlans.delete(template);
        }
        caxxDebug("divergent scope: cached template discarded");
        return;
    }
    const delta = pending.delta;
    for (const name of CAXX_COUNTERS) {
        S[name] += delta.counters[name] ?? 0;
    }
    for (const addition of delta.aliasAdditions) {
        S.definitionAliasRegistry.set(addition.alias, {
            originalName: addition.originalName,
            ownerContext: addition.ownerContext,
        });
        const spec = addition.ownerContext
            .varsDefinition[addition.originalName];
        if (spec !== undefined) {
            cowVarsDefinition(addition.ownerContext)[addition.alias] = spec;
        }
        let aliases = S.contextAliasNames.get(addition.ownerContext);
        if (aliases === undefined) {
            aliases = new Set();
            S.contextAliasNames.set(addition.ownerContext, aliases);
        }
        aliases.add(addition.alias);
        if (addition.contextId !== undefined) {
            S.contextIds.set(addition.ownerContext, addition.contextId);
        }
    }
    S.macroTransportedReads.push(...delta.transportedAdditions);
    replayCaxxDiagnostics(delta.diagnosticsAdditions);
    for (const line of delta.outputAdditions) console.log(line);
    for (const [name, members] of delta.unionAdditions) {
        unionRegistry.set(name, [...members]);
    }
    if (delta.multiPostfixDefined) S.multiPostfixDefined = true;
    // The templates the prebuild materialised join the
    // trie as restored checkpoints: their consumption is
    // in the delta just applied, so rebuilding one on
    // demand replays net-zero, exactly as reusing the
    // lazy build's template would consume nothing.
    mergeScopeCheckpoints(pending.checkpoints, S.expansionScopeRoot);
    caxxDebug("prebuild delta applied");
}

// Include is a textual splice: user code could continue
// the last library statement (an infix operator, a cast,
// a postfix word). The snapshot assumes the prefix is
// complete definitions, so a first user token that could
// continue it abandons the cache for this compilation.
function caxxUserContinuesPrefix(
    first: Token | undefined,
    prog: Token,
    vocabulary: Vocabulary,
): boolean {
    if (first === undefined) return false;
    const continuationTypes = new Set([
        "infix", "postfix", "cast", "cast_derived", "cast_syntax",
        "close_brackets", "else", "elseif", "of", "do", "then",
        "comma", "colon", "dot", "question", "arrow",
    ]);
    if (continuationTypes.has(first.type)) return true;
    const position = first.position ?? vocabulary[first.type]?.position;
    if (position === "infix" || position === "postfix") {
        return true;
    }
    if (first.type === "word") {
        const definition = getWordDefinition(prog.context, first.txt);
        if (definition?.type === "function"
            && definition.position !== "prefix") {
            return true;
        }
    }
    return false;
}

function readCaxxDepSource(path: string): string | undefined {
    if (S.hostVirtualFiles !== null) {
        return S.hostVirtualFiles.get(path);
    }
    try {
        return Deno.readTextFileSync(path);
    } catch {
        return undefined;
    }
}


// ---------------------------------------------------------------------------
// .caxx whole-program cache: the same snapshot idea one
// level up. The prefix cache skips re-parsing the library,
// but the program body -- a VCS demo's declarative sprite/
// playfield DSL, a user project spread over several files
// -- still re-expands every macro on every compilation,
// and for VCS the prefix snapshot does not even fit the
// graph node cap (the expansion template duplicates the
// library), so those compilations fell back whole.
//
// A program snapshot is taken at the end of parse(): the
// grouped, typechecked prog with its contexts and specs,
// counters, alias registry, unions, transported reads,
// diagnostics and output. No expansion template or plans,
// but the checkpoint records of the templates parse
// built: downstream passes work on the grouped program,
// and a later macro expansion regroups exactly the
// batches an uncached compilation would. The key is the
// entry file plus
// every option that can change parsing; validity is the
// sha256 of the entry source and the transitive include
// closure (scanned textually, runtime included), so
// editing any file of a multi-file project invalidates
// exactly the programs that include it, and unchanged
// sources never re-expand. Corrupt/stale is a miss.

type CaxxProgramGraph = {
    prog: Token;
    counters: CaxxCounters;
    macroExpansionMs: number;
    aliasRegistry: Array<[string, { originalName: string; ownerContext: Context }]>;
    contextAliases: Array<[Context, string[]]>;
    contextIds: Array<[Context, number]>;
    parameterDefaults: Array<[Token, Token]>;
    multiPostfixDefined: boolean;
    transportedReads: typeof S.macroTransportedReads;
    unions: Array<[string, string[]]>;
    diagnostics: CazzilloDiagnostic[];
    output: string[];
    sourceCode: Array<[string, string]>;
    // Checkpoint records of every templated scope node
    // at snapshot time, so the restored trie regroups
    // exactly the batches an uncached compilation would
    // (see ExpansionScopeNode.checkpoint).
    scopeCheckpoints: CaxxScopeCheckpoint[];
};

type CaxxProgramBuild = {
    headerBase: Omit<CaxxHeader, "deps">;
    storeKey: string;
    diskPath: string | undefined;
    deps: Array<[string, string]>;
    diagnostics: CazzilloDiagnostic[];
    output: string[];
    restore: () => void;
    stale: boolean;
};

let caxxProgramPending: {
    prog: Token;
    diagnostics: CazzilloDiagnostic[];
    output: string[];
    sources: Map<string, string>;
} | undefined;
let caxxProgramBuild: CaxxProgramBuild | undefined;

function caxxProgramOptionsKey(): string {
    return JSON.stringify([
        S.compileTarget, S.zpRegistersEnabled, S.zpNoInline,
        S.vic20Ram, S.amigaDos, S.sharpOrigin ?? null,
        S.sharpRam ?? null, S.sharpRom ?? null, S.compact,
        S.targetNumberWidth, S.zpPoolConfigured ?? null,
        S.compilerLogLevel, S.allowSelfmod,
    ]);
}

// Include directives anywhere in a source, skipping
// comments and strings. A false positive (an include
// spelled inside a quoted block that never splices) only
// widens the dependency closure; a miss would be a stale
// hit, so the scan errs wide.
function scanAllIncludes(source: string): string[] {
    const includes: string[] = [];
    let i = 0;
    while (i < source.length) {
        const ch = source[i];
        if (ch === ";" || (ch === "/" && source[i + 1] === "/")) {
            while (i < source.length && source[i] !== "\n") i++;
            continue;
        }
        if (ch === '"') {
            i++;
            while (i < source.length && source[i] !== '"') {
                if (source[i] === "\\") i++;
                i++;
            }
            i++;
            continue;
        }
        if (source.startsWith("include", i)
            && (i === 0 || /[\s[\]():]/.test(source[i - 1]))
            && /\s/.test(source[i + 7] ?? "")) {
            let j = i + 7;
            while (j < source.length && /\s/.test(source[j])) j++;
            if (source[j] === '"') {
                let path = "";
                j++;
                while (j < source.length && source[j] !== '"'
                    && source[j] !== "\n") {
                    if (source[j] === "\\" && j + 1 < source.length) j++;
                    path += source[j];
                    j++;
                }
                if (path.length > 0) includes.push(path);
                i = j + 1; // past the closing quote
                continue;
            }
        }
        i++;
    }
    return includes;
}

// Entry source plus transitive include closure with
// hashes; undefined when a dependency cannot be read
// (the ordinary parse will report it properly).
function caxxProgramDeps(
    source: string,
    filename: string,
    target: string,
): { deps: Array<[string, string]>; sources: Map<string, string> } | undefined {
    const sources = new Map<string, string>();
    const entryAbs = absoluteFileName(filename);
    const queue: Array<[string, string]> = [[entryAbs, source]];
    if (target === "c64" || target === "vcs" || target === "vic20") {
        const runtimeAbs = resolveIncludeFile(
            "lib/runtime.cazz", filename);
        const runtimeSource = readCaxxDepSource(runtimeAbs);
        if (runtimeSource === undefined) return undefined;
        queue.push([runtimeAbs, runtimeSource]);
    }
    while (queue.length > 0) {
        const [path, text] = queue.shift()!;
        if (sources.has(path)) continue;
        sources.set(path, text);
        for (const include of scanAllIncludes(text)) {
            const depAbs = resolveIncludeFile(include, path);
            if (sources.has(depAbs)) continue;
            const depSource = readCaxxDepSource(depAbs);
            if (depSource === undefined) return undefined;
            queue.push([depAbs, depSource]);
        }
    }
    return {
        deps: [...sources].map(([path, text]) =>
            [path, sha256Hex(text)] as [string, string]),
        sources,
    };
}

function restoreCaxxProgram(graph: unknown): CaxxProgramGraph {
    const snapshot = graph as CaxxProgramGraph;
    if (snapshot === null || typeof snapshot !== "object"
        || snapshot.prog?.type !== "prog"
        || !Array.isArray(snapshot.prog.childs)
        || typeof snapshot.counters !== "object"
        || !Array.isArray(snapshot.aliasRegistry)
        || !Array.isArray(snapshot.diagnostics)
        || !Array.isArray(snapshot.output)
        || !Array.isArray(snapshot.scopeCheckpoints)) {
        throw new Error("caxx: malformed program snapshot");
    }
    restoreScopeCheckpoints(snapshot.scopeCheckpoints);
    S.definitionAliasRegistry.clear();
    for (const [alias, info] of snapshot.aliasRegistry) {
        S.definitionAliasRegistry.set(alias, info);
    }
    for (const [context, aliases] of snapshot.contextAliases) {
        S.contextAliasNames.set(context, new Set(aliases));
    }
    for (const [context, id] of snapshot.contextIds) {
        S.contextIds.set(context, id);
    }
    S.parameterDefaultCache = new WeakMap(snapshot.parameterDefaults);
    caxxWriteCounters(snapshot.counters);
    S.macroExpansionMs = 0; // hit: no expansion ran
    S.multiPostfixDefined = snapshot.multiPostfixDefined;
    S.macroTransportedReads = [...snapshot.transportedReads];
    unionRegistry.clear();
    for (const [name, members] of snapshot.unions) {
        unionRegistry.set(name, [...members]);
    }
    for (const [path, source] of snapshot.sourceCode) {
        S.sourceCode[path] = source;
    }
    reportProgress({
        phase: "parsing", macrosExpanded: S.macroExpansionIndex,
    });
    return snapshot;
}

// Tee capture for a program build: output and diagnostics
// are recorded for replay on a hit and forwarded live, so
// a build compilation prints exactly what an uncached one
// prints (including a fatal error, which exits the CLI).
function startCaxxProgramCapture(build: CaxxProgramBuild) {
    const original = {
        log: console.log, warn: console.warn, error: console.error,
    };
    const tee = (forward: (...args: unknown[]) => void) =>
        (...args: unknown[]) => {
            build.output.push(args.map(arg =>
                typeof arg === "string" ? arg : String(arg)).join(" "));
            forward(...args);
        };
    console.log = tee(original.log);
    console.warn = tee(original.warn);
    console.error = tee(original.error);
    const previousDiagnostics = S.hostDiagnostics;
    if (previousDiagnostics !== null) {
        const recording: CazzilloDiagnostic[] = [];
        const push = recording.push.bind(recording);
        // Non-enumerable: the array travels back through
        // worker postMessage in the compile pool, and a
        // function property would break structured clone.
        Object.defineProperty(recording, "push", {
            value: (...items: CazzilloDiagnostic[]) => {
                build.diagnostics.push(...items);
                previousDiagnostics.push(...items);
                return push(...items);
            },
        });
        S.hostDiagnostics = recording;
    }
    build.restore = () => {
        console.log = original.log;
        console.warn = original.warn;
        console.error = original.error;
        S.hostDiagnostics = previousDiagnostics;
    };
}

// Try the whole-program snapshot before tokenizing.
// Returns true when caxxProgramPending holds the parsed
// program; on a miss arms caxxProgramBuild so parse()
// stores the snapshot at its end. Any doubt: no cache.
function tryCaxxProgram(
    source: string,
    filename: string,
    target: string,
): boolean {
    caxxProgramPending = undefined;
    caxxProgramBuild = undefined;
    if (!caxxEligible()) return false;
    const closure = caxxProgramDeps(source, filename, target);
    if (closure === undefined) return false;
    const runtime = target === "c64" || target === "vcs"
        || target === "vic20";
    const compilerHash = caxxCompilerHash();
    const headerBase: Omit<CaxxHeader, "deps"> = {
        magic: "caxx",
        format: CAXX_FORMAT,
        compilerVersion: CAZZILLO_VERSION,
        compilerHash: compilerHash ?? "in-process",
        target: `${target}/${S.compileTarget}`,
        amigaDos: S.amigaDos,
        numberWidth: S.targetNumberWidth,
        runtime,
        kind: "program",
        entry: absoluteFileName(filename),
        options: caxxProgramOptionsKey(),
        leadingIncludes: [],
    };
    const diskEnabled = compilerHash !== undefined
        && caxxDiskEnabled(S.caxxDisk
            ?? (S.hostVirtualFiles === null ? true : false));
    const storeKey = caxxStoreKey(headerBase);
    const diskPath = diskEnabled ? caxxDiskPath(headerBase) : undefined;
    const cachedText = caxxInProcessGet(storeKey)
        ?? (diskPath !== undefined ? caxxDiskRead(diskPath) : undefined);
    if (cachedText !== undefined) {
        const parsed = caxxParseHeader(cachedText);
        const header = parsed?.header;
        const headerMatches = header !== undefined
            && header.kind === "program"
            && header.compilerVersion === headerBase.compilerVersion
            && header.compilerHash === headerBase.compilerHash
            && header.target === headerBase.target
            && header.amigaDos === headerBase.amigaDos
            && header.numberWidth === headerBase.numberWidth
            && header.runtime === headerBase.runtime
            && header.entry === headerBase.entry
            && header.options === headerBase.options
            && header.deps.length === closure.deps.length
            && closure.deps.every(([path, hash]) =>
                header.deps.some(([dep, depHash]) =>
                    dep === path && depHash === hash));
        if (headerMatches && parsed !== undefined) {
            try {
                const loadStart = performance.now();
                const snapshot = restoreCaxxProgram(
                    caxxDeserialize(parsed.graph));
                caxxStats.loadMs += performance.now() - loadStart;
                caxxInProcessSet(storeKey, cachedText);
                caxxProgramPending = {
                    prog: snapshot.prog,
                    diagnostics: snapshot.diagnostics,
                    output: snapshot.output,
                    sources: closure.sources,
                };
                caxxDebug(
                    `program hit ${headerBase.entry}`
                    + ` (${cachedText.length} bytes)`);
                S.caxxOutcome = "hit";
                caxxStats.hits++;
                caxxStats.programHits++;
                return true;
            } catch (e) {
                caxxDebug(
                    `program snapshot unusable: ${(e as Error).message}`);
                // State may be half-restored; the caller
                // resets before the ordinary parse.
                throw e;
            }
        }
        caxxDebug("program snapshot stale or corrupt, rebuilding");
    }
    const build: CaxxProgramBuild = {
        headerBase,
        storeKey,
        diskPath,
        deps: closure.deps,
        diagnostics: [],
        output: [],
        restore: () => {},
        stale: cachedText !== undefined,
    };
    caxxProgramBuild = build;
    startCaxxProgramCapture(build);
    return false;
}

// End of parse(): store the whole-program snapshot for
// the build armed by tryCaxxProgram. Failure to serialize
// is silent (the compilation already succeeded); the
// capture is always restored.
// Snapshot graph for a grouped prog (whole program or
// one chain link): contexts/specs reachable from the
// prog, alias registry, counters, unions, transported
// reads, diagnostics and output. metadata.scope is
// pruned: it points at definition-site contexts whose
// spec forest duplicates the program, and the grouped
// program no longer resolves names through it.
function caxxGraphFromProg(
    prog: Token,
    diagnostics: CazzilloDiagnostic[],
    output: string[],
): { graph: CaxxProgramGraph; prune: CaxxPrune } {
    const keptContexts = new Set<Context>();
    const keptTokens = new Set<Token>();
    const keepContext = (context: Context | undefined) => {
        while (context !== undefined && !keptContexts.has(context)) {
            keptContexts.add(context);
            context = context.parent;
        }
    };
    const walkToken = (token: Token) => {
        if (keptTokens.has(token)) return;
        keptTokens.add(token);
        keepContext(token.context);
        token.childs.forEach(walkToken);
        token.syntaxElements?.forEach(walkToken);
    };
    walkToken(prog);
    const aliasRegistry = [...S.definitionAliasRegistry]
        .map(([alias, info]) => [alias, { ...info }] as
            [string, { originalName: string; ownerContext: Context }]);
    for (const [, info] of aliasRegistry) keepContext(info.ownerContext);
    const parameterDefaults: Array<[Token, Token]> = [];
    for (const token of keptTokens) {
        const defaultDefinition = S.parameterDefaultCache.get(token);
        if (defaultDefinition !== undefined) {
            parameterDefaults.push([token, defaultDefinition]);
            walkToken(defaultDefinition);
        }
    }
    const contextAliases: Array<[Context, string[]]> = [];
    const contextIds: Array<[Context, number]> = [];
    for (const context of keptContexts) {
        const aliases = S.contextAliasNames.get(context);
        if (aliases !== undefined && aliases.size > 0) {
            contextAliases.push([context, [...aliases]]);
        }
        const id = S.contextIds.get(context);
        if (id !== undefined) contextIds.push([context, id]);
    }
    const graph: CaxxProgramGraph = {
        prog,
        counters: caxxReadCounters(),
        macroExpansionMs: S.macroExpansionMs,
        aliasRegistry,
        contextAliases,
        contextIds,
        parameterDefaults,
        multiPostfixDefined: S.multiPostfixDefined,
        transportedReads: [...S.macroTransportedReads],
        unions: [...unionRegistry].map(([name, members]) =>
            [name, [...members]] as [string, string[]]),
        diagnostics,
        output,
        // Reloaded from the dependency closure on a hit;
        // storing it would duplicate every source.
        sourceCode: [],
        scopeCheckpoints: collectScopeCheckpoints(keptTokens),
    };
    const prune: CaxxPrune = (object, key, value) => {
        if (key === "scope") return undefined;
        const isToken = typeof object.type === "string"
            && typeof object.txt === "string"
            && Array.isArray(object.childs);
        if (isToken) {
            if (key === "parent" || key === "sibling"
                || key === "index" || key === "auxSimValue") {
                return undefined;
            }
            // txt kept whole: asm comments quote it.
        }
        if (key === "reference"
            && (object.type === "value" || object.type === "function"
                || object.type === "struct" || object.type === "derived")
            && "global" in object) {
            return [];
        }
        return value;
    };
    return { graph, prune };
}

function finishCaxxProgramBuild(prog: Token) {
    const build = caxxProgramBuild;
    caxxProgramBuild = undefined;
    if (build === undefined) return;
    build.restore();
    try {
        const { graph, prune } = caxxGraphFromProg(
            prog, build.diagnostics, build.output);
        const header: CaxxHeader = { ...build.headerBase, deps: build.deps };
        const text = JSON.stringify(header) + "\n"
            + caxxSerialize(graph, prune);
        caxxInProcessSet(build.storeKey, text);
        if (build.diskPath !== undefined) {
            caxxDiskWrite(build.diskPath, text);
        }
        caxxStats.programBuilds++;
        if (S.caxxOutcome !== "build") caxxStats.builds++;
        S.caxxOutcome = "build";
        caxxDebug(
            `program built ${build.headerBase.entry}`
            + ` (${text.length} bytes)`);
    } catch (e) {
        caxxDebug(`program snapshot not stored: ${(e as Error).message}`);
    }
}

function abandonCaxxProgramBuild() {
    const build = caxxProgramBuild;
    caxxProgramBuild = undefined;
    build?.restore();
}

// ---------------------------------------------------------------------------
// .caxx per-file chain cache: one snapshot for every file
// of the leading-include chain (the implicit runtime
// first on the 6502 targets, then each leading include
// expanded depth-first, deduplicated as the tokenizer's
// idempotent include does). The snapshot for a file is
// the grouped state up to and including that file --
// definitions, contexts/specs, alias registry, counters,
// unions, transported reads, diagnostics and output --
// keyed by the file plus the ordered chain of its
// predecessors and validated against the sha256 of every
// link up to it. Each link is therefore reusable
// independently: it is a valid prefix for any program
// whose chain ends at that file, and a program whose
// chain continues past it starts from the longest hit
// and groups only the remaining links, then its own
// body. Editing one link invalidates that link and its
// dependents; links upstream stay hits and are the base
// the dependents rebuild from.
//
// No expansion template is stored (that was the prefix
// snapshot's bulk, and the VCS library's template did
// not fit the graph cap): the counters and registries
// restored are the library-end state before any forced
// prebuild, and the checkpoint records of the templates
// grouping the link built are restored with them, so
// the first macro expansion in the next link or the
// body regroups exactly the batches an uncached
// compilation would and consumes counters exactly as
// it does. The entry file itself keeps the
// whole-program snapshot above, so an unchanged program
// still loads in one graph; a changed body or a sibling
// program over the same chain loads the chain links and
// expands only its own code.
//
// A file whose includes are not all leading, a cycle, a
// non-definition statement in a link, a corrupt or stale
// snapshot: the chain attempt is abandoned (corrupt or
// stale links simply rebuild from the longest hit) and
// the older prefix / whole-program paths decide. The
// cache is an optimization only; --no-caxx turns it off.

type CaxxChainLink = {
    path: string;
    source: string;
    hash: string;
    headerBase: Omit<CaxxHeader, "deps">;
    storeKey: string;
    diskPath: string | undefined;
};

function restoreCaxxFile(
    graph: unknown,
    entryFilename: string,
    sources: Map<string, string>,
    outcome: "hit" | "build",
): CaxxPending {
    const snapshot = graph as CaxxProgramGraph;
    if (snapshot === null || typeof snapshot !== "object"
        || snapshot.prog?.type !== "prog"
        || !Array.isArray(snapshot.prog.childs)
        || typeof snapshot.counters !== "object"
        || !Array.isArray(snapshot.aliasRegistry)
        || !Array.isArray(snapshot.diagnostics)
        || !Array.isArray(snapshot.output)
        || !Array.isArray(snapshot.scopeCheckpoints)) {
        throw new Error("caxx: malformed file snapshot");
    }
    for (const statement of snapshot.prog.childs) {
        if (statement.type !== "lit_word" && statement.type !== "struct"
            && statement.type !== "derive"
            && statement.type !== "literal_decl") {
            throw new Error("caxx: file snapshot is not definitions");
        }
    }
    restoreScopeCheckpoints(snapshot.scopeCheckpoints);
    S.definitionAliasRegistry.clear();
    for (const [alias, info] of snapshot.aliasRegistry) {
        S.definitionAliasRegistry.set(alias, info);
    }
    for (const [context, aliases] of snapshot.contextAliases) {
        S.contextAliasNames.set(context, new Set(aliases));
    }
    for (const [context, id] of snapshot.contextIds) {
        S.contextIds.set(context, id);
    }
    S.parameterDefaultCache = new WeakMap(snapshot.parameterDefaults);
    caxxWriteCounters(snapshot.counters);
    if (S.literalRegistrationIndex > 0) {
        S.literalPatternsDefined = true;
    }
    S.multiPostfixDefined = snapshot.multiPostfixDefined;
    S.macroTransportedReads = [...snapshot.transportedReads];
    unionRegistry.clear();
    for (const [name, members] of snapshot.unions) {
        unionRegistry.set(name, [...members]);
    }
    for (const [path, source] of sources) {
        S.sourceCode[path] = source;
    }
    snapshot.prog.loc = { row: 1, col: 1, filename: entryFilename };
    reportProgress({
        phase: "parsing", macrosExpanded: S.macroExpansionIndex,
    });
    return {
        prog: snapshot.prog,
        prefixStatements: [...snapshot.prog.childs],
        diagnostics: snapshot.diagnostics,
        output: snapshot.output,
        outcome,
    };
}

function tryCaxxChain(
    source: string,
    filename: string,
    vocabulary: Vocabulary,
    target: string,
): AST | undefined {
    const leading = scanLeadingIncludes(source);
    const runtime = target === "c64" || target === "vcs"
        || target === "vic20";
    if ((leading.length === 0 && !runtime) || !caxxEligible()) {
        return undefined;
    }
    const entryAbs = absoluteFileName(filename);
    const options = snapshotCaxxOptions(vocabulary);
    try {
        // The chain: runtime first, then leading includes
        // depth-first, first occurrence wins (the
        // tokenizer's idempotent include order).
        const chainPaths: string[] = [];
        const sources = new Map<string, string>();
        const visiting = new Set<string>();
        const visit = (path: string) => {
            if (path === entryAbs || sources.has(path)) return;
            if (visiting.has(path)) {
                throw new Error(`caxx: include cycle at ${path}`);
            }
            const text = readCaxxDepSource(path);
            if (text === undefined) {
                throw new Error(`caxx: chain source unavailable: ${path}`);
            }
            const deps = scanLeadingIncludes(text)
                .map(include => resolveIncludeFile(include, path));
            const all = scanAllIncludes(text)
                .map(include => resolveIncludeFile(include, path));
            if (all.length !== deps.length
                || all.some((dep, i) => dep !== deps[i])) {
                throw new Error(
                    `caxx: ${path} has a non-leading include`);
            }
            visiting.add(path);
            for (const dep of deps) visit(dep);
            visiting.delete(path);
            sources.set(path, text);
            chainPaths.push(path);
        };
        if (runtime) {
            visit(resolveIncludeFile("lib/runtime.cazz", filename));
        }
        for (const include of leading) {
            visit(resolveIncludeFile(include, filename));
        }
        if (chainPaths.length === 0) return undefined;

        const compilerHash = caxxCompilerHash();
        const diskEnabled = compilerHash !== undefined
            && caxxDiskEnabled(S.caxxDisk
                ?? (S.hostVirtualFiles === null ? true : false));
        const links: CaxxChainLink[] = chainPaths.map((path, i) => {
            const headerBase: Omit<CaxxHeader, "deps"> = {
                magic: "caxx",
                format: CAXX_FORMAT,
                compilerVersion: CAZZILLO_VERSION,
                compilerHash: compilerHash ?? "in-process",
                target: `${target}/${S.compileTarget}`,
                amigaDos: S.amigaDos,
                numberWidth: S.targetNumberWidth,
                runtime,
                kind: "file",
                entry: path,
                options: caxxProgramOptionsKey(),
                leadingIncludes: chainPaths.slice(0, i + 1),
            };
            return {
                path,
                source: sources.get(path)!,
                hash: sha256Hex(sources.get(path)!),
                headerBase,
                storeKey: caxxStoreKey(headerBase),
                diskPath: diskEnabled
                    ? caxxDiskPath(headerBase) : undefined,
            };
        });

        resetUnionRegistry();
        // Longest hit wins; a stale or corrupt link falls
        // back to the longest usable upstream link and
        // rebuilds from there.
        let pending: CaxxPending | undefined;
        let start = 0;
        for (let i = links.length - 1; i >= 0 && pending === undefined; i--) {
            const link = links[i];
            const cachedText = caxxInProcessGet(link.storeKey)
                ?? (link.diskPath !== undefined
                    ? caxxDiskRead(link.diskPath) : undefined);
            if (cachedText === undefined) continue;
            const parsed = caxxParseHeader(cachedText);
            const header = parsed?.header;
            const headerMatches = header !== undefined
                && header.kind === "file"
                && header.compilerVersion === link.headerBase.compilerVersion
                && header.compilerHash === link.headerBase.compilerHash
                && header.target === link.headerBase.target
                && header.amigaDos === link.headerBase.amigaDos
                && header.numberWidth === link.headerBase.numberWidth
                && header.runtime === link.headerBase.runtime
                && header.entry === link.headerBase.entry
                && header.options === link.headerBase.options
                && header.leadingIncludes.length === i + 1
                && header.leadingIncludes.every(
                    (path, j) => path === chainPaths[j])
                && header.deps.length === i + 1
                && header.deps.every(([path, hash], j) =>
                    path === chainPaths[j] && hash === links[j].hash);
            if (!headerMatches || parsed === undefined) {
                caxxDebug(
                    `file snapshot stale or corrupt: ${link.path}`);
                continue;
            }
            try {
                const loadStart = performance.now();
                pending = restoreCaxxFile(
                    caxxDeserialize(parsed.graph), filename,
                    new Map(chainPaths.slice(0, i + 1)
                        .map(path => [path, sources.get(path)!])),
                    "hit");
                caxxStats.loadMs += performance.now() - loadStart;
                caxxInProcessSet(link.storeKey, cachedText);
                caxxStats.fileHits++;
                start = i + 1;
                caxxDebug(
                    `file hit ${link.path} (${cachedText.length} bytes)`);
            } catch (e) {
                caxxDebug(
                    `file snapshot unusable: ${(e as Error).message}`);
                pending = undefined;
                restoreCaxxOptions(options);
                resetUnionRegistry();
            }
        }
        if (pending === undefined) {
            pending = {
                prog: groupSequence(filename, [], vocabulary),
                prefixStatements: [],
                diagnostics: [],
                output: [],
                outcome: "build",
            };
            start = 0;
        }

        // Build the remaining links one file at a time,
        // storing each link's snapshot and continuing
        // from its deserialized copy, so build and hit
        // compilations follow the same path.
        for (let j = start; j < links.length; j++) {
            const link = links[j];
            // Progress stage: expansions this link triggers
            // belong to its file, whose done event streams
            // when the link finishes below. A throw leaves
            // the stage to the fallback reset.
            beginProgressStage(link.path);
            const buildStart = performance.now();
            const stageDiagnostics: CazzilloDiagnostic[] = [];
            const stageOutput: string[] = [];
            captureCaxxDiagnostics(stageDiagnostics, () =>
                captureCaxxOutput(stageOutput, () => {
                    checkTargetsHeader(link.source, link.path,
                        { row: 1, col: 1, filename });
                    const tokens = tokenizer(
                        link.source, link.path, vocabulary, false,
                        new Set([entryAbs, ...chainPaths.slice(0, j)]));
                    validateNumericLiterals(tokens);
                    const stage = groupSequence(
                        link.path, tokens, vocabulary,
                        pending!.prog.context);
                    prepareAsmClauses(stage);
                    groupByExpectedArityOutZero(
                        stage.childs, vocabulary,
                        pending!.prefixStatements, true);
                    for (const statement of stage.childs) {
                        if (statement.type !== "lit_word"
                            && statement.type !== "struct"
                            && statement.type !== "derive"
                            && statement.type !== "literal_decl") {
                            throw new Error(
                                `caxx: chain link ${link.path} statement`
                                + ` is ${statement.type}, not a definition`);
                        }
                    }
                    pending!.prog.childs.push(...stage.childs);
                    typeCheckBlock(pending!.prog);
                }));
            const diagnostics = [
                ...pending.diagnostics, ...stageDiagnostics];
            const output = [...pending.output, ...stageOutput];
            const { graph, prune } = caxxGraphFromProg(
                pending.prog, diagnostics, output);
            const header: CaxxHeader = {
                ...link.headerBase,
                deps: links.slice(0, j + 1).map(dep =>
                    [dep.path, dep.hash] as [string, string]),
            };
            const text = JSON.stringify(header) + "\n"
                + caxxSerialize(graph, prune);
            caxxInProcessSet(link.storeKey, text);
            if (link.diskPath !== undefined) {
                caxxDiskWrite(link.diskPath, text);
            }
            caxxStats.fileBuilds++;
            caxxStats.buildMs += performance.now() - buildStart;
            caxxDebug(
                `file built ${link.path} (${text.length} bytes)`);
            pending = restoreCaxxFile(
                caxxDeserialize(text.slice(text.indexOf("\n") + 1)),
                filename,
                new Map(chainPaths.slice(0, j + 1)
                    .map(path => [path, sources.get(path)!])),
                "build");
            endProgressStage(link.path);
        }

        const userTokens = tokenizer(
            source, filename, vocabulary, false,
            new Set([entryAbs, ...chainPaths]));
        if (caxxUserContinuesPrefix(
            userTokens[0], pending.prog, vocabulary)) {
            throw new Error("caxx: user code continues the library prefix");
        }
        S.caxxPending = pending;
        S.caxxOutcome = pending.outcome;
        if (pending.outcome === "hit") caxxStats.hits++;
        else caxxStats.builds++;
        return userTokens;
    } catch (e) {
        caxxDebug(`chain fallback: ${(e as Error).message}`);
        restoreCaxxOptions(options);
        S.caxxOutcome = "fallback";
        caxxStats.fallbacks++;
        return undefined;
    }
}

// Attempt the cache for one tokenizeProgram call.
// Returns the user tokens with S.caxxPending set for
// parse(), or undefined to tokenize the whole program the
// ordinary way (bypass or fallback; the state is restored
// either way).
function tryCaxxTokenize(
    source: string,
    filename: string,
    vocabulary: Vocabulary,
    target: string,
): AST | undefined {
    const leading = scanLeadingIncludes(source);
    const runtime = target === "c64" || target === "vcs"
        || target === "vic20";
    if ((leading.length === 0 && !runtime) || !caxxEligible()) {
        S.caxxOutcome = "off";
        caxxStats.bypasses++;
        return undefined;
    }
    const entryAbs = absoluteFileName(filename);
    const runtimeAbs = resolveIncludeFile(
        "lib/runtime.cazz", filename);
    const compilerHash = caxxCompilerHash();
    const headerBase: Omit<CaxxHeader, "deps"> = {
        magic: "caxx",
        format: CAXX_FORMAT,
        compilerVersion: CAZZILLO_VERSION,
        compilerHash: compilerHash ?? "in-process",
        target: `${target}/${S.compileTarget}`,
        amigaDos: S.amigaDos,
        numberWidth: S.targetNumberWidth,
        runtime,
        kind: "prefix",
        entry: "",
        options: "",
        leadingIncludes: leading.map(path =>
            resolveIncludeFile(path, filename)),
    };
    const diskEnabled = compilerHash !== undefined
        && caxxDiskEnabled(S.caxxDisk
            ?? (S.hostVirtualFiles === null ? true : false));
    const storeKey = caxxStoreKey(headerBase);
    const diskPath = diskEnabled ? caxxDiskPath(headerBase) : undefined;
    const options = snapshotCaxxOptions(vocabulary);
    try {
        resetUnionRegistry();
        let pending: CaxxPending | undefined;
        let depPaths: string[] = [];

        // Hit: a stored snapshot whose header matches this
        // compiler, target and dependency contents exactly.
        const cachedText = caxxInProcessGet(storeKey)
            ?? (diskPath !== undefined ? caxxDiskRead(diskPath) : undefined);
        if (cachedText !== undefined) {
            const parsed = caxxParseHeader(cachedText);
            const header = parsed?.header;
            const headerMatches = header !== undefined
                && header.compilerVersion === headerBase.compilerVersion
                && header.compilerHash === headerBase.compilerHash
                && header.target === headerBase.target
                && header.amigaDos === headerBase.amigaDos
                && header.numberWidth === headerBase.numberWidth
                && header.runtime === headerBase.runtime
                && header.leadingIncludes.length
                    === headerBase.leadingIncludes.length
                && header.leadingIncludes.every((path, i) =>
                    path === headerBase.leadingIncludes[i])
                && headerBase.leadingIncludes.every(path =>
                    path === entryAbs
                    || header.deps.some(([dep]) => dep === path))
                && (!runtime
                    || header.deps.some(([dep]) => dep === runtimeAbs))
                && header.deps.every(([path, hash]) => {
                    const depSource = readCaxxDepSource(path);
                    return depSource !== undefined
                        && sha256Hex(depSource) === hash;
                });
            if (headerMatches && parsed !== undefined) {
                try {
                    const loadStart = performance.now();
                    pending = restoreCaxxSnapshot(
                        caxxDeserialize(parsed.graph), filename, "hit");
                    caxxStats.loadMs += performance.now() - loadStart;
                    depPaths = header!.deps.map(([path]) => path);
                    caxxInProcessSet(storeKey, cachedText);
                    caxxDebug(
                        `hit ${headerBase.leadingIncludes.join(" ") || "runtime"}`
                        + ` (${cachedText.length} bytes)`);
                } catch (e) {
                    caxxDebug(`stored snapshot unusable: ${(e as Error).message}`);
                    pending = undefined;
                    restoreCaxxOptions(options);
                    resetUnionRegistry();
                }
            } else {
                caxxDebug("stored snapshot stale or corrupt, rebuilding");
            }
        }

        // Build: tokenize and group only the prefix, snapshot
        // it, then continue from a deserialized copy so the
        // build compilation follows the hit path exactly.
        if (pending === undefined) {
            const buildStart = performance.now();
            const prefixSource = [
                ...(runtime ? ['include "lib/runtime.cazz"'] : []),
                ...leading.map(path => `include ${JSON.stringify(path)}`),
            ].join("\n") + "\n";
            const diagnostics: CazzilloDiagnostic[] = [];
            const output: string[] = [];
            let prog: Token | undefined;
            let depSources = new Map<string, string>();
            captureCaxxDiagnostics(diagnostics, () =>
                captureCaxxOutput(output, () => {
                    const includedFiles = new Set([entryAbs]);
                    const prefixTokens = tokenizer(
                        prefixSource, filename, vocabulary, false,
                        includedFiles);
                    depPaths = [...includedFiles]
                        .filter(path => path !== entryAbs);
                    for (const path of depPaths) {
                        const depSource = S.sourceCode[path]
                            ?? readCaxxDepSource(path);
                        if (depSource === undefined) {
                            throw new Error(
                                `caxx: dependency source unavailable: ${path}`);
                        }
                        depSources.set(path, depSource);
                    }
                    validateNumericLiterals(prefixTokens);
                    prog = groupSequence(filename, prefixTokens, vocabulary);
                    prepareAsmClauses(prog);
                    S.macroTransportedReads = [];
                    groupByExpectedArityOutZero(
                        prog.childs, vocabulary, [], true);
                    typeCheckBlock(prog);
                }));
            const depLoc: Location = {
                row: 1, col: 1, filename: depPaths[0] ?? filename,
            };
            const { graph, prune } = buildCaxxSnapshotGraph(
                prog!, vocabulary, depLoc, diagnostics, output, depSources);
            const header: CaxxHeader = {
                ...headerBase,
                deps: depPaths.map(path =>
                    [path, sha256Hex(depSources.get(path)!)] as [string, string]),
            };
            const text = JSON.stringify(header) + "\n"
                + caxxSerialize(graph, prune, CAXX_PREFIX_MAX_NODES);
            pending = restoreCaxxSnapshot(
                caxxDeserialize(text.slice(text.indexOf("\n") + 1)),
                filename, "build");
            caxxInProcessSet(storeKey, text);
            if (diskPath !== undefined) caxxDiskWrite(diskPath, text);
            caxxStats.buildMs += performance.now() - buildStart;
            caxxDebug(
                `built ${headerBase.leadingIncludes.join(" ") || "runtime"}`
                + ` (${text.length} bytes)`);
        }

        const userTokens = tokenizer(
            source, filename, vocabulary, false,
            new Set([entryAbs, ...depPaths]));
        if (caxxUserContinuesPrefix(userTokens[0], pending.prog, vocabulary)) {
            throw new Error("caxx: user code continues the library prefix");
        }
        S.caxxPending = pending;
        S.caxxOutcome = pending.outcome;
        if (pending.outcome === "hit") caxxStats.hits++;
        else caxxStats.builds++;
        return userTokens;
    } catch (e) {
        caxxDebug(`fallback: ${(e as Error).message}`);
        restoreCaxxOptions(options);
        S.caxxOutcome = "fallback";
        caxxStats.fallbacks++;
        return undefined;
    }
}

export function tokenizeProgram(source: string, filename: string, vocabulary: Vocabulary, target: string): AST {
    // One compilation starts here: instantiated union
    // definitions still pending belong to a previous
    // compilation's programs (their template tokens are
    // in none of this one's), so they can never flush
    // and would only accumulate in a long-lived host.
    unionPendingDefinitions.length = 0;
    // The entry file may declare reserved ranges too.
    collectReservedHeader(source, filename, { row: 1, col: 1, filename });
    // .caxx library cache: when the program starts with
    // library includes, load or build the parsed prefix
    // snapshot and return only the user tokens; parse()
    // groups them into the restored prefix prog. Any
    // doubt falls back to the whole-program tokenize
    // below, unchanged.
    try {
        if (tryCaxxProgram(source, filename, target)) return [];
    } catch {
        // Half-restored program snapshot: reset to the
        // canonical state the caller established, keeping
        // its options, then parse the ordinary way.
        const options = snapshotCaxxOptions(vocabulary);
        restoreCaxxOptions(options);
        resetUnionRegistry();
        caxxProgramPending = undefined;
        S.caxxOutcome = "fallback";
        caxxStats.fallbacks++;
        S.macroExpansionMs = 0;
    }
    const cached = tryCaxxChain(source, filename, vocabulary, target)
        ?? tryCaxxTokenize(source, filename, vocabulary, target);
    if (cached !== undefined) return cached;
    // One included-files set for the whole program,
    // entry file included (a program including itself
    // is a no-op), shared with the implicit runtime
    // include below: a program that already included
    // lib/runtime.cazz explicitly does not get it a
    // second time from here. The set is local to this
    // call, so the next compilation in the same
    // process includes everything afresh.
    const includedFiles = new Set([absoluteFileName(filename)]);
    const program = tokenizer(source, filename, vocabulary, false, includedFiles);
    if (target !== "c64" && target !== "vcs" && target !== "vic20") return program;
    const runtime = tokenizer('include "lib/runtime.cazz"', filename, vocabulary, false, includedFiles);
    return runtime.concat(program);
}

function assignTopContext(token: Token, context: Context) {
    if (isABlock(token)) return;
    token.context = context;
    for (let i = 0; i < token.childs.length; i++) {
        assignTopContext(token.childs[i], context);
    }
}

function typeToDefaultValueCode(varName: String, type: ValueType): string {

    if (type === "string") return `'${varName} ""`;
    if (type === "bool") return `'${varName} false`;
    if (type === "byte") return `'${varName} 0 !<`;
    if (type === "long") return `'${varName} 0 !l`;
    if (type === "sbyte") return `'${varName} 0 !sb`;
    if (type === "snumber") return `'${varName} 0 !sn`;
    if (type === "slong") return `'${varName} 0 !sl`;
    if (type === "2long") return `'${varName} 0 !2l`;
    if (type === "s2long") return `'${varName} 0 !s2l`;
    if (type === "number") return `'${varName} 0`;
    if (type === "void" || type === "never" || type === "addr" || type === "record") {
        console.log(`Cannot get a default value for type '${humanReadableType(type)}'`);
        exit();
    }
    if (type[0] === "array") {
        const arrayType = typeToStrType(type[1]);
        return `'${varName} array 0 ${arrayType}`;
    }
    if (type[0] === "romarray") {
        return `'${varName} rom-array ${typeToStrType(type[1])} [0]`;
    }
    if (type[0] === "word") {
        // One auxiliary per variable: a macro with several
        // Word parameters fabricates a default for each in
        // the same expansion program.
        const auxName = `$$${varName}`;
        const auxDef = `'${auxName} ` + typeToStrType(type);
        return `${auxDef} '${varName} '${auxName}'`;
    }
    if (type[0] === "syntax") {
        // Fabricated default for a transported Syntax
        // definition: an empty block node. The unknown
        // guard rejects reading it when the real value is
        // not compile-time known.
        return `'${varName} '[[]]!syntax`;
    }
    if (type[0] === "derived") {
        // Zero bits of the base, wrapped with the explicit
        // representation cast.
        const zero: Record<string, string> = {
            byte: "0 !<", sbyte: "0 !sb", number: "0", snumber: "0 !sn",
            long: "0 !l", slong: "0 !sl", "2long": "0 !2l", s2long: "0 !s2l",
        };
        return `'${varName} ${zero[type[2]]} !${type[1]}`;
    }
    if (type[0] === "usertype") {
        return `'${varName} new ${typeToStrType(type)} []`;
    }
    console.log(`Cannot get a default value for type '${humanReadableType(type)}'`);
    exit();
}

// Shared empty child list for cloned leaf tokens (macro
// step 3): a leaf's childs are never pushed to (grouping
// builds new group tokens instead), so every cloned leaf
// can share one array instead of allocating its own.
// Container types (prog/block/ref_block/record/
// array_block) always get a fresh array at clone time:
// definitions are spliced into them.
const EMPTY_CHILDS: Token[] = [];

function isContainerToken(token: Token): boolean {
    return token.type === "prog" || token.type === "block"
        || token.type === "ref_block" || token.type === "record"
        || token.type === "array_block";
}

// Token shell clone (macro steps 3-4): the field list
// mirrors the Token type in ast.ts exactly -- a new Token
// field must be added here too, or clones silently lose
// it. An explicit literal beats spread measurably at
// template clone scale (2.0M shells on the x11 compile,
// cloneTokenShell 18% self time before step 4) and gives
// every clone the same core shape. Substructures
// (metadata, ins/out, syntaxElements) stay shared until a
// caller replaces them: copy-on-write at the shell level.
//
// Step 4, towards the immutable AST with side state: the
// shell materialises only the core fields every token
// carries (measured defined on 68-99% of cloned shells,
// metadata 33%). The cold mutable state -- signature,
// foreach info, range stamps, syntax marks, analysis
// flags -- is copied only when actually defined on the
// source (functionSignature 7% of shells, foreachInfo
// and the syntax/dead/range stamps ~0%), so a cloned
// occurrence pays no slot for state it does not carry;
// assigning it later materialises the field on that
// occurrence alone. A missing field reads as undefined,
// exactly as the .caxx round-trip already produces
// (undefined fields are not serialised), and no code
// tests token fields with `in` or Object.keys except
// becomeOperand, which copies own fields and is
// indifferent to absent-undefined ones. The link/sim
// caches (parent, sibling, index, functionIndex,
// auxSimValue) are cut, as before: relink rebuilds them
// on the live tree. Sharing the whole shell between
// ancestor and descendant templates stays blocked by the
// mutable context/childs/link fields -- that is the
// linked-occurrence step, not this one.
function cloneTokenShellCore(token: Token): Token {
    const cloned: Token = {
        type: token.type,
        txt: token.txt,
        sourceTxt: token.sourceTxt,
        loc: token.loc,
        context: token.context,
        expectedArity: token.expectedArity,
        expectedArityOut: token.expectedArityOut,
        grabFromStack: token.grabFromStack,
        ins: token.ins,
        out: token.out,
        position: token.position,
        priority: token.priority,
        isUserFunction: token.isUserFunction,
        childs: EMPTY_CHILDS,
        metadata: token.metadata,
    };
    return cloned;
}

function cloneTokenShell(token: Token): Token {
    const cloned = cloneTokenShellCore(token);
    if (token.internalValueType !== undefined) cloned.internalValueType = token.internalValueType;
    if (token.originalOutType !== undefined) cloned.originalOutType = token.originalOutType;
    if (token.parameterReversed !== undefined) cloned.parameterReversed = token.parameterReversed;
    if (token.functionSignature !== undefined) cloned.functionSignature = token.functionSignature;
    if (token.foreachInfo !== undefined) cloned.foreachInfo = token.foreachInfo;
    if (token.foreachFieldInfo !== undefined) cloned.foreachFieldInfo = token.foreachFieldInfo;
    if (token.zpRangeHi !== undefined) cloned.zpRangeHi = token.zpRangeHi;
    if (token.zpRangeLo !== undefined) cloned.zpRangeLo = token.zpRangeLo;
    if (token.expansionLevelBlock !== undefined) cloned.expansionLevelBlock = token.expansionLevelBlock;
    if (token.nakedBody !== undefined) cloned.nakedBody = token.nakedBody;
    if (token.structName !== undefined) cloned.structName = token.structName;
    if (token.asmIns !== undefined) cloned.asmIns = token.asmIns;
    if (token.asmOut !== undefined) cloned.asmOut = token.asmOut;
    if (token.simBody !== undefined) cloned.simBody = token.simBody;
    if (token.preGrouped !== undefined) cloned.preGrouped = token.preGrouped;
    if (token.deadInit !== undefined) cloned.deadInit = token.deadInit;
    if (token.deadStore !== undefined) cloned.deadStore = token.deadStore;
    if (token.tailCall !== undefined) cloned.tailCall = token.tailCall;
    if (token.syntaxElements !== undefined) cloned.syntaxElements = token.syntaxElements;
    if (token.syntaxSingle !== undefined) cloned.syntaxSingle = token.syntaxSingle;
    if (token.syntaxMarker !== undefined) cloned.syntaxMarker = token.syntaxMarker;
    if (token.bareWordType !== undefined) cloned.bareWordType = token.bareWordType;
    if (token.syntaxBinder !== undefined) cloned.syntaxBinder = token.syntaxBinder;
    if (token.syntaxBinderReference !== undefined) cloned.syntaxBinderReference = token.syntaxBinderReference;
    if (token.syntaxDeferredCapture !== undefined) cloned.syntaxDeferredCapture = token.syntaxDeferredCapture;
    if (token.syntaxSplice !== undefined) cloned.syntaxSplice = token.syntaxSplice;
    if (token.flatSplice !== undefined) cloned.flatSplice = token.flatSplice;
    if (token.deferredMacro !== undefined) cloned.deferredMacro = token.deferredMacro;
    if (token.syntaxExpansion !== undefined) cloned.syntaxExpansion = token.syntaxExpansion;
    if (token.groupDeferred !== undefined) cloned.groupDeferred = token.groupDeferred;
    if (token.captureFold !== undefined) cloned.captureFold = token.captureFold;
    return cloned;
}

// Deep clone of a token tree for macro expansion input: loc,
// txt, type and metadata are preserved (this is what lets
// macro body tokens keep the true location of the macro
// definition), while links into the original program
// (parent/sibling, function signature, sim caches) are cut.
// Contexts are cut too: the expansion program rebuilds a
// fresh context tree (assignExpansionContexts), otherwise
// re-registering definitions would collide with the original
// program's definitions. Captured tokens keep their scope
// identity in their metadata instead.
function cloneTokenTree(token: Token): Token {
    const cloned = cloneTokenShell(token);
    cloned.context = undefined;
    // Explicit loop, not map: a closure and a growing
    // array per internal node, at 226k cloned nodes on
    // the x11 compile.
    const childs = token.childs;
    if (childs.length > 0) {
        const clonedChilds: Token[] = new Array(childs.length);
        for (let i = 0; i < childs.length; i++) {
            clonedChilds[i] = cloneTokenTree(childs[i]);
        }
        cloned.childs = clonedChilds;
    } else {
        cloned.childs = isContainerToken(token) ? [] : EMPTY_CHILDS;
    }
    if (cloned.functionSignature !== undefined) cloned.functionSignature = undefined;
        // A cloned foreach token is regrouped in fresh
        // contexts: keeping the original foreachInfo made
        // preprocessForeach return early, so the binder
        // synthetic definitions were never inserted into
        // the clone's body context and the body regroup
        // reported the binder unknown (findcopy carried
        // into a prin expansion).
    if (cloned.foreachInfo !== undefined) cloned.foreachInfo = undefined;
    if (cloned.foreachFieldInfo !== undefined) cloned.foreachFieldInfo = undefined;
    if (cloned.preGrouped !== undefined) cloned.preGrouped = undefined;
    if (token.syntaxElements !== undefined) {
        const elements = token.syntaxElements;
        const clonedElements: Token[] = new Array(elements.length);
        for (let i = 0; i < elements.length; i++) {
            clonedElements[i] = cloneSyntaxToken(elements[i]);
        }
        cloned.syntaxElements = clonedElements;
    }
    return cloned;
}

// Clone one Syntax snapshot subtree. Unlike cloneTokenTree
// this preserves contexts and metadata: the snapshot is
// the caller code as grouped, and its names must keep
// resolving where they were written when the tree is
// spliced and regrouped. Only structural links into the
// original program are cut, so using the same node twice
// yields two independent copies.
function cloneSyntaxToken(
    token: Token,
    replaceContext?: { from: Context, to: Context },
): Token {
    // A Syntax snapshot is spliced by flattening and
    // regrouping, and the same node may be spliced twice
    // (or captured again by a later expansion of the same
    // call, as cond inside foreach-field is). Block
    // contexts inside the tree must therefore be fresh
    // per copy: sharing the original context would make
    // the second regroup redefine the binders the first
    // one registered there (the hygiene-renamed ok of a
    // String equality condition). Free references keep
    // resolving through the original parent chain, and
    // definitions whose token lives outside the tree
    // (foreach binders, definition-site aliases) are
    // carried over; definitions inside the tree register
    // again when the copy regroups.
    const treeTokens = new Set<Token>();
    const collect = (node: Token) => {
        treeTokens.add(node);
        node.childs.forEach(collect);
        node.syntaxElements?.forEach(collect);
    };
    collect(token);

    const contextClones = new Map<Context, Context>();
    // The defines-a-tree-token decision depends only on
    // (context, treeRoot) and the source contexts do not
    // mutate during the clone, so memoise it per context:
    // every token sharing a context used to rescan that
    // context's whole definition dictionary.
    const definesTreeTokenCache = new Map<Context, boolean>();
    const cloneContext = (context: Context | undefined): Context | undefined => {
        if (context === undefined) return undefined;
        if (replaceContext !== undefined && context === replaceContext.from) {
            return replaceContext.to;
        }
        const alreadyCloned = contextClones.get(context);
        if (alreadyCloned !== undefined) return alreadyCloned;
        // An element extracted from a built sequence (one
        // record field pair out of result/figli) carries
        // the sequence context, whose element is the whole
        // sequence node outside this tree: the definition
        // token itself being in the tree is enough to need
        // a fresh context for the copy.
        let definesTreeToken = definesTreeTokenCache.get(context);
        if (definesTreeToken === undefined) {
            definesTreeToken = false;
            for (const name in context.varsDefinition) {
                const def = context.varsDefinition[name];
                const defToken = def.type === "function"
                    ? def.signatures[0]?.token : def.token;
                if (defToken !== undefined && treeTokens.has(defToken)) {
                    definesTreeToken = true;
                    break;
                }
            }
            definesTreeTokenCache.set(context, definesTreeToken);
        }
        if (!definesTreeToken
            && (context.element === undefined
                || !treeTokens.has(context.element))) {
            return context;
        }
        let cloned = contextClones.get(context);
        if (cloned !== undefined) return cloned;
        cloned = {
            parent: cloneContext(context.parent),
            element: undefined,
            varsDefinition: {},
            literalPatterns: shareLiteralPatterns(
                context.literalPatterns),
            level: context.level,
        };
        contextClones.set(context, cloned);
        const aliases = S.contextAliasNames.get(context);
        for (const [name, def] of Object.entries(context.varsDefinition)) {
            const defToken = def.type === "function"
                ? def.signatures[0]?.token : def.token;
            if (defToken !== undefined && treeTokens.has(defToken)) continue;
            cowVarsDefinition(cloned)[name] = def;
            if (aliases?.has(name)) {
                let clonedAliases = S.contextAliasNames.get(cloned);
                if (clonedAliases === undefined) {
                    clonedAliases = new Set();
                    S.contextAliasNames.set(cloned, clonedAliases);
                }
                clonedAliases.add(name);
            }
        }
        return cloned;
    };

    const clone = (node: Token): Token => {
        const cloned = cloneTokenShell(node);
        cloned.context = cloneContext(node.context);
        cloned.childs = node.childs.length > 0
            ? node.childs.map(child => clone(child))
            : isContainerToken(node) ? [] : EMPTY_CHILDS;
        if (cloned.functionSignature !== undefined) cloned.functionSignature = undefined;
        if (cloned.foreachInfo !== undefined) cloned.foreachInfo = undefined;
        if (cloned.foreachFieldInfo !== undefined) cloned.foreachFieldInfo = undefined;
        if (cloned.preGrouped !== undefined) cloned.preGrouped = undefined;
        if (node.syntaxElements !== undefined) {
            cloned.syntaxElements = node.syntaxElements
                .map(element => clone(element));
        }
        if (cloned.context !== undefined && cloned.context !== node.context
            && node.context?.element === node) {
            cloned.context.element = cloned;
        }
        return cloned;
    };
    return clone(token);
}

function markCapturedTokens(token: Token, expansionId: number, inWordBlock = false) {
    // Captured tokens are source relative to this expansion
    // even when an outer template produced them (their names
    // were already renamed by the outer expansion's hygiene):
    // keep their true location, but this expansion must not
    // rename them again. A binder passed to an inner macro
    // (loop 'k' from a template) therefore stays the name
    // the outer expansion chose.
    token.metadata = {
        ...token.metadata,
        loc: token.metadata?.loc ?? token.loc,
        origin: "source",
        expansionId,
        scope: token.metadata?.scope ?? token.context,
        // A group boundary from an outer splice does not
        // travel into this expansion through capture: the
        // inner splice creates its own group.
        groupId: undefined,
        segments: undefined,
        // Capture mark: this token was captured by
        // expansion `expansionId`. It keeps any template
        // marks it already carries (a template of the
        // enclosing macro captured by an inner macro), so
        // context identity survives capture. Tokens inside
        // a nested quoted word_block are template data
        // authored by whoever wrote the captured code
        // (either branch building a result template inside
        // a macro definition): they do not receive the
        // capture mark, so materialising that template
        // gives them the template mark of the expansion
        // that materialises it and they bind to binders
        // declared in sibling templates of the same macro.
        marks: inWordBlock
            ? token.metadata?.marks
            : [...(token.metadata?.marks ?? []), `cap:${expansionId}`],
    };
    token.childs.forEach(child =>
        markCapturedTokens(child, expansionId, inWordBlock || token.type === "word_block"));
}

// Fresh context tree for the expansion program: blocks,
// ref_blocks, records and array_blocks open a child context,
// word_blocks share the enclosing one, every other token
// belongs to the enclosing context.
function assignExpansionContexts(token: Token, parent: Context) {
    if (token.type === "block" || token.type === "ref_block" || token.type === "record" || token.type === "array_block") {
        const own = createNewContext(parent);
        token.context = own;
        token.childs.forEach(child => assignExpansionContexts(child, own));
    } else if (token.type === "word_block" || token.type === "syntax_block" || token.type === "group") {
        token.context = parent;
        token.childs.forEach(child => assignExpansionContexts(child, parent));
    } else {
        token.context = parent;
        token.childs.forEach(child => assignExpansionContexts(child, parent));
    }
}

// Definition-site aliases must also resolve inside the
// expansion program: definitions in scope are re-grouped
// there, and a definition whose body contains an alias
// reference (from an earlier expansion) would otherwise fail
// with unknown word. Register each alias at the
// expansion-program context of the owner's level, as a
// placeholder pointing at the caller definition;
// refreshDefinitionAliases repoints it at the fresh
// definition when the original registers there. Called when
// a template is built (before grouping the appended
// definition) and again on each expansion's clone, so
// aliases created after the template was built are present
// too.
// Level contexts of an expansion template, cached by
// template identity: registerDefinitionAliasPlaceholders
// runs at every macro expansion on the same restored
// template, and rescanning the whole program to find the
// first context of each level was O(program) per
// expansion. The cache is demand-driven (only levels an
// alias owner actually needs are searched, with early
// exit) and invalidated whenever buildExpansionScopeTemplate
// appends a definition to the template, the one place a
// template grows; expansions restore the template before
// the next register, so a cached map stays exact.
const aliasLevelContextCache = new WeakMap<Token, {
    levels: Map<number, Context>,
    absent: Set<number>,
}>();

function registerDefinitionAliasPlaceholders(astProgram: Token) {
    if (S.definitionAliasRegistry.size === 0) return;
    const rootContext = astProgram.context!;
    let cache = aliasLevelContextCache.get(astProgram);
    if (cache === undefined) {
        cache = { levels: new Map([[0, rootContext]]), absent: new Set() };
        aliasLevelContextCache.set(astProgram, cache);
    }
    const levelContexts = cache.levels;
    const needed = new Set<number>();
    for (const info of S.definitionAliasRegistry.values()) {
        const level = info.ownerContext.level;
        if (!levelContexts.has(level) && !cache.absent.has(level)) {
            needed.add(level);
        }
    }
    if (needed.size > 0) {
        // First context per needed level, in the same DFS
        // order the full scan used; stop as soon as every
        // needed level is found. Levels a completed scan
        // did not find are remembered as absent.
        const collectLevels = (token: Token): boolean => {
            if (token.context !== undefined
                && needed.has(token.context.level)) {
                levelContexts.set(token.context.level, token.context);
                needed.delete(token.context.level);
                if (needed.size === 0) return true;
            }
            for (const child of token.childs) {
                if (collectLevels(child)) return true;
            }
            return false;
        };
        for (const child of astProgram.childs) {
            if (collectLevels(child)) break;
        }
        for (const level of needed) cache.absent.add(level);
    }
    for (const [alias, info] of S.definitionAliasRegistry) {
        const ctx = levelContexts.get(info.ownerContext.level) ?? rootContext;
        // When the expansion program already carries the
        // definition itself, the alias must point at that
        // local spec, not at the caller program's spec for
        // the same definition: references counted through
        // the alias would land on the caller spec, and
        // checkForUnusedCode would remove the local
        // definition as unused while a macro body still
        // calls it through the alias (two top-level case
        // calls lost streq this way in the second
        // expansion, whose template was cloned from the
        // first one's scope with the alias entry already
        // present). The caller spec is only a placeholder
        // for a definition not transported yet;
        // refreshDefinitionAliases repoints it when the
        // definition registers.
        const local = ctx.varsDefinition[info.originalName];
        if (local !== undefined) {
            cowVarsDefinition(ctx)[alias] = local;
        } else if (ctx.varsDefinition[alias] === undefined) {
            cowVarsDefinition(ctx)[alias] = info.ownerContext.varsDefinition[info.originalName];
        }
        let aliases = S.contextAliasNames.get(ctx);
        if (aliases === undefined) {
            aliases = new Set();
            S.contextAliasNames.set(ctx, aliases);
        }
        aliases.add(alias);
    }
}

function buildExpansionClonePlan(template: Token): ExpansionClonePlan {
    const tokens: Token[] = [];
    const contexts: Context[] = [];
    const contextIndex = new Map<Context, number>();
    const containers: ExpansionClonePlan["containers"] = [];
    const unionSignatureTokenIndices: number[] = [];
    const unionAnchorParentOf = new Map<Token, Token>();
    const indexContext = (context: Context | undefined): number => {
        if (context === undefined) return -1;
        let index = contextIndex.get(context);
        if (index === undefined) {
            index = contexts.length;
            contextIndex.set(context, index);
            contexts.push(context);
        }
        return index;
    };
    // Sibling tokens usually share one context: only a
    // context change probes the index map. The contexts
    // list keeps its first-encounter DFS order.
    let lastContext: Context | undefined;
    const walk = (token: Token, parent?: Token): number => {
        const index = tokens.length;
        tokens.push(token);
        if (token.context !== lastContext) {
            lastContext = token.context;
            indexContext(token.context);
        }
        const signature = token.functionSignature;
        if (signature !== undefined
            && (signature.insSets !== undefined
                || signature.instantiatedFrom !== undefined)) {
            unionSignatureTokenIndices.push(index);
            if (parent !== undefined
                && !unionAnchorParentOf.has(token)) {
                unionAnchorParentOf.set(token, parent);
            }
        }
        // Only the root and the level containers get a
        // shell at clone time, so only they record their
        // child indices and context index; the placeholder
        // is pushed before the children walk so containers
        // stay in DFS order.
        let container: ExpansionClonePlan["containers"][number] | undefined;
        if (index === 0 || token.expansionLevelBlock) {
            container = {
                index,
                contextIndex: indexContext(token.context),
                childIndices: [],
            };
            containers.push(container);
        }
        for (const child of token.childs) {
            const childIndex = walk(child, token);
            container?.childIndices.push(childIndex);
        }
        return index;
    };
    walk(template);
    // Ancestor contexts not carried by any token.
    for (let i = 0; i < contexts.length; i++) {
        indexContext(contexts[i].parent);
    }
    const contextParentIndex = new Int32Array(contexts.length);
    for (let i = 0; i < contexts.length; i++) {
        const parent = contexts[i].parent;
        contextParentIndex[i] = parent === undefined
            ? -1 : contextIndex.get(parent) ?? -1;
    }
    const functionSpecEntries: ExpansionClonePlan["functionSpecEntries"] = [];
    const unionFunctionSpecEntries: ExpansionClonePlan["functionSpecEntries"] = [];
    contexts.forEach((context, contextIndex) => {
        for (const name in context.varsDefinition) {
            const spec = context.varsDefinition[name];
            if (spec.type !== "function") continue;
            const entry = {
                contextIndex,
                name,
                spec,
                union: spec.signatures.some(signature =>
                    signature.insSets !== undefined
                    || signature.instantiatedFrom !== undefined),
            };
            functionSpecEntries.push(entry);
            if (entry.union) unionFunctionSpecEntries.push(entry);
        }
    });
    const statementTokens = new Set<Token>();
    for (const container of containers) {
        for (const childIndex of container.childIndices) {
            statementTokens.add(tokens[childIndex]);
        }
    }
    return {
        tokens,
        contexts,
        contextIds: contextIndex,
        contextParentIndex,
        contextElements: contexts.map(c => c.element),
        containers,
        functionSpecEntries,
        unionFunctionSpecEntries,
        unionSignatureTokenIndices,
        unionAnchorParentOf,
        statementTokens,
    };
}

function cloneExpansionProgram(
    node: ExpansionScopeNode, loc: Location,
): {
    prog: Token,
    // Materialised container shells by plan token index;
    // a missing index is the shared template token.
    shells: Map<number, Token>,
    // The same shells by ancestor template token, for
    // resolving a plan-recorded parent (union anchor)
    // to this occurrence's container.
    shellByToken: Map<Token, Token>,
    contexts: Array<Context | undefined>,
} {
    const plan = node.clonePlan!;
    // Lazy occurrence contexts (macro step 6, second
    // slice): the contexts array is a sparse overlay
    // keyed by integer context id, not a clone of every
    // ancestor context (256k context slots over 393
    // clones on the x11 compile, 3.6k materialised here,
    // the residual quadratic
    // term after template shells went shared). Only a
    // context this scope can mutate gets an occurrence
    // shell: the root and level containers, where
    // appended definitions and overload copies register,
    // and the contexts holding a union spec copy. Every
    // other context resolves through the ancestor table
    // in resolveOccurrenceDefinition, exactly as a
    // copy-on-write shared table would read before its
    // first write, and checkForUnusedCode leaves its
    // table unfiltered -- the same deliberate difference
    // the incremental DCE plan already makes, invisible
    // to the simulator run that follows. Materialising
    // a context materialises its parent chain, so a
    // lookup from an appended definition walks occurrence
    // tables up to the root, never an ancestor table a
    // descendant append must not leak into.
    const contexts: Array<Context | undefined> =
        new Array(plan.contexts.length);
    const materialisedContextIds: number[] = [];
    const materialiseContext = (i: number): Context => {
        let context = contexts[i];
        if (context !== undefined) return context;
        const source = plan.contexts[i];
        context = {
            parent: undefined,
            element: undefined,
            varsDefinition: shareVarsDefinition(source.varsDefinition),
            literalPatterns: shareLiteralPatterns(
                source.literalPatterns),
            level: source.level,
        };
        contexts[i] = context;
        materialisedContextIds.push(i);
        const parentIndex = plan.contextParentIndex[i];
        if (parentIndex >= 0) {
            context.parent = materialiseContext(parentIndex);
        }
        const aliases = S.contextAliasNames.get(source);
        if (aliases !== undefined) {
            S.contextAliasNames.set(context, new Set(aliases));
        }
        return context;
    };
    for (const container of plan.containers) {
        if (container.contextIndex >= 0) {
            materialiseContext(container.contextIndex);
        }
    }
    for (const entry of plan.unionFunctionSpecEntries) {
        materialiseContext(entry.contextIndex);
    }
    // Occurrence materialisation (immutable AST, integer
    // side table): every template token is a shared node;
    // this descendant occurrence is its plan index. Only
    // the root and the expansion level containers get a
    // fresh shell, because their child list (definitions
    // append into it), loc and context are occurrence
    // state. Definition subtrees are shared with the
    // ancestor template: the stamps a run writes on them
    // are restored by the expansion undo/snapshot or reset
    // by relink, and scope resolution goes through the
    // occurrence contexts below, keyed by integer context
    // id. This is what removes the quadratic term: a
    // descendant template used to copy every shell of the
    // ancestor (1.75M shells over 393 clones on the x11
    // compile), now it copies one shell per level.
    // The shells by plan index, and by template token for
    // context elements: a handful of containers, not a
    // sparse slice of the library-sized token list.
    const shells = new Map<number, Token>();
    const shellByToken = new Map<Token, Token>();
    for (const container of plan.containers) {
        const source = plan.tokens[container.index];
        const cloned = cloneTokenShell(source);
        cloned.context = container.contextIndex >= 0
            ? contexts[container.contextIndex] : undefined;
        cloned.loc = loc;
        shells.set(container.index, cloned);
        shellByToken.set(source, cloned);
    }
    // Fresh child lists for the materialised containers,
    // with nested level containers pointing at their own
    // occurrence shell; shared children stay shared.
    for (const container of plan.containers) {
        const childs: Token[] = new Array(container.childIndices.length);
        for (let j = 0; j < container.childIndices.length; j++) {
            const childIndex = container.childIndices[j];
            childs[j] = shells.get(childIndex) ?? plan.tokens[childIndex];
        }
        shells.get(container.index)!.childs = childs;
    }
    for (const i of materialisedContextIds) {
        const element = plan.contextElements[i];
        if (element !== undefined) {
            contexts[i]!.element = shellByToken.get(element) ?? element;
        }
    }
    return { prog: shells.get(0)!, shells, shellByToken, contexts };
}

// Clone plans whose plain signature lists this process
// already marked shared (see buildExpansionScopeTemplate).
const sharedPlainEntryPlans = new WeakSet<object>();

// Occurrence side table of a descendant template: the
// ancestor clone plan (integer token/context ids) plus
// this occurrence's sparse context overlay, parallel to
// plan.contexts with undefined slots for contexts this
// scope never mutates. Shared definition tokens still
// carry their ancestor context; resolution that must see
// this scope's appended definitions and overload copies
// goes through here, mapping each ancestor context in
// the token's chain to its occurrence context by integer
// id when one was materialised, and reading the ancestor
// table otherwise. A template restored from a .caxx
// snapshot has no entry: its tokens carry their own
// descendant contexts already, and the resolver falls
// back to them.
const expansionOccurrences = new WeakMap<Token, {
    plan: ExpansionClonePlan,
    contexts: Array<Context | undefined>,
    shells: Map<Token, Token>,
    // Epoch of the last DCE plan build for this template:
    // contexts of the ancestor clone plan carry their
    // integer id stamped under this epoch.
    dceEpoch?: number,
}>();

// The occurrence context of one shared token in this
// template, for table filtering: its ancestor context
// mapped by integer id when materialised, undefined
// when the sparse overlay has no shell for it (the
// ancestor table stays unfiltered, as in the
// incremental DCE plan), or the context it carries when
// there is no occurrence side table (root template,
// .caxx restore, new tokens).
function occurrenceContextOf(
    root: Token, context: Context | undefined,
): Context | undefined {
    if (context === undefined) return undefined;
    const occurrence = expansionOccurrences.get(root);
    if (occurrence === undefined) return context;
    const id = context.dceContextEpoch === occurrence.dceEpoch
        && occurrence.dceEpoch !== undefined
        ? context.dceContextId
        : occurrence.plan.contextIds.get(context);
    return id !== undefined ? occurrence.contexts[id] : context;
}

function resolveOccurrenceDefinition(
    root: Token, token: Token, name: string,
): VarDefinitionSpec | undefined {
    const occurrence = expansionOccurrences.get(root);
    if (occurrence === undefined) {
        return getWordDefinition(token.context, name);
    }
    const epoch = occurrence.dceEpoch;
    for (let context = token.context; context !== undefined;
        context = context.parent) {
        const id = epoch !== undefined
            && context.dceContextEpoch === epoch
            ? context.dceContextId
            : occurrence.plan.contextIds.get(context);
        const occurrenceContext = id !== undefined
            ? occurrence.contexts[id] : undefined;
        // This scope's table first: an appended overload
        // copy or a definition appended at this level
        // shadows the ancestor entry of the same name.
        // The ancestor table second: an alias placeholder
        // registered there after this occurrence's table
        // copied on write is still visible. While the
        // occurrence table is still the shared ancestor
        // object, the second probe would repeat the
        // first, so it is skipped by identity.
        let spec = occurrenceContext?.varsDefinition[name];
        if (spec === undefined
            && occurrenceContext?.varsDefinition
                !== context.varsDefinition) {
            spec = context.varsDefinition[name];
        }
        if (spec !== undefined) return spec;
    }
    return undefined;
}

type ExpansionProgramSnapshot = {
    childs: Array<[Token, Token[], boolean | undefined]>,
    vars: Array<[Context, Record<string, VarDefinitionSpec>]>,
};

function snapshotExpansionProgram(astProgram: Token): ExpansionProgramSnapshot {
    let plan = S.expansionSnapshotPlans.get(astProgram);
    if (plan === undefined) {
        const tokens: Token[] = [];
        const contexts: Context[] = [];
        const seenContexts = new Set<Context>();
        const walk = (token: Token) => {
            if (token === astProgram || token.expansionLevelBlock || token.type === "ref_block"
                || token.childs.some(child => child.type === "lit_word" || child.type === "struct")) {
                tokens.push(token);
            }
            let context = token.context;
            while (context !== undefined && !seenContexts.has(context)) {
                seenContexts.add(context);
                contexts.push(context);
                context = context.parent;
            }
            token.childs.forEach(walk);
        };
        walk(astProgram);
        // Occurrence contexts too: checkForUnusedCode
        // filters their tables, and the restore must put
        // them back even though no shared token carries
        // them as its context.
        const occurrence = expansionOccurrences.get(astProgram);
        if (occurrence !== undefined) {
            for (const context of occurrence.contexts) {
                if (context !== undefined && !seenContexts.has(context)) {
                    seenContexts.add(context);
                    contexts.push(context);
                }
            }
        }
        plan = { tokens, contexts };
        S.expansionSnapshotPlans.set(astProgram, plan);
    }
    return {
        childs: plan.tokens.map(token => [token, [...token.childs], token.parameterReversed] as [Token, Token[], boolean | undefined]),
        vars: plan.contexts.map(context => [context, context.varsDefinition] as [Context, Record<string, VarDefinitionSpec>]),
    };
}

function restoreExpansionProgram(snapshot: ExpansionProgramSnapshot) {
    for (const [token, childs, parameterReversed] of snapshot.childs) {
        token.childs = childs;
        token.parameterReversed = parameterReversed;
    }
    for (const [context, varsDefinition] of snapshot.vars) {
        context.varsDefinition = varsDefinition;
    }
}

// Build (once) the expansion-program template for a scope
// node: clone the nearest ancestor scope that already has a
// template, then append every definition between there and
// this node, grouping and typechecking each one once.
// Batching the appends matters: grouping one definition is
// cheap, cloning a library-sized template is not, so a scope
// first reached 55 definitions deep costs one clone, not 55.
// But a batch with no intermediate templates makes every
// sibling branch re-group the shared prefix, so long batches
// materialise dyadic checkpoint scopes on the way down (see
// below). Clone plans are built lazily, only for a template
// that actually becomes an ancestor. Context levels become
// nested blocks, as the old serialized form did with
// brackets: a container's trailing expansionLevelBlock holds
// the next level, and definitions are inserted before it.
function buildExpansionScopeTemplate(
    node: ExpansionScopeNode,
    completeCode: AST,
    vocabulary: Vocabulary,
    loc: Location,
): Token {
    // .caxx: the first template request after a snapshot
    // restore applies the prebuild delta (descendant scope)
    // or discards the cached template (divergent scope),
    // before the template is used or extended.
    caxxTemplateRequest(node);
    if (node.template !== undefined) return node.template;
    const checkpoint = node.checkpoint;
    if (checkpoint?.restored) {
        // Replay rebuild of a checkpoint template the
        // snapshot did not store: the batch regroups from
        // the original groupStart counters (set inside),
        // so nested expansion ids land where the original
        // build put them. The net counter effect is zero
        // at the outermost rebuild -- the snapshot
        // counters already include the original build --
        // and delta for a rebuild nested inside another
        // replay batch grouping, where the original build
        // consumed it at exactly that counter position.
        // Diagnostics, output and transported reads the
        // regrouping re-emits are already in the snapshot
        // replay, so the outermost rebuild discards them.
        const entryCounters = caxxReadCounters();
        const nested = S.caxxReplayDepth > 0;
        const transportedLength = S.macroTransportedReads.length;
        S.caxxReplayDepth++;
        try {
            const build = () => buildExpansionScopeTemplateInner(
                node, completeCode, vocabulary, loc);
            const template = nested ? build()
                : captureCaxxDiagnostics([], () =>
                    captureCaxxOutput([], build));
            checkpoint.restored = false;
            return template;
        } finally {
            S.caxxReplayDepth--;
            if (nested) {
                const advanced: CaxxCounters = {};
                for (const name of CAXX_COUNTERS) {
                    advanced[name] = entryCounters[name]
                        + (checkpoint.delta[name] ?? 0);
                }
                caxxWriteCounters(advanced);
            } else {
                caxxWriteCounters(entryCounters);
                S.macroTransportedReads.length = transportedLength;
            }
        }
    }
    const entryCounters = caxxReadCounters();
    const template = buildExpansionScopeTemplateInner(
        node, completeCode, vocabulary, loc);
    if (node.checkpoint === undefined) {
        const afterCounters = caxxReadCounters();
        const delta: CaxxCounters = {};
        for (const name of CAXX_COUNTERS) {
            delta[name] = afterCounters[name] - entryCounters[name];
        }
        node.checkpoint = {
            groupStart: node.groupStartCounters ?? entryCounters,
            delta,
            restored: false,
        };
    }
    return template;
}

function buildExpansionScopeTemplateInner(
    node: ExpansionScopeNode,
    completeCode: AST,
    vocabulary: Vocabulary,
    loc: Location,
): Token {
    if (node.parent === undefined) {
        const rootContext = createNewContext(undefined);
        const astProgram: Token = {
            type: "prog", txt: "[PROG]", sourceTxt: "[PROG]", loc,
            internalValueType: "void", ins: [], position: "prefix", priority: 0,
            childs: [], context: rootContext,
        } as Token;
        typeCheckBlock(astProgram);
        node.template = astProgram;
        return astProgram;
    }
    // Nearest ancestor with a template (the root always
    // builds immediately, so this terminates). A restored
    // checkpoint node counts as templated: its template
    // rebuilds in replay, and the batch appended here is
    // exactly the batch the original build appended.
    let ancestor = node.parent;
    let ancestorDepth = completeCode.length - 1;
    while (ancestor.template === undefined
        && !ancestor.checkpoint?.restored
        && ancestor.parent !== undefined) {
        ancestor = ancestor.parent;
        ancestorDepth--;
    }
    buildExpansionScopeTemplate(
        ancestor, completeCode.slice(0, ancestorDepth), vocabulary, loc);
    // Checkpoint halving: a long batch means intermediate
    // scope nodes have no template, so every sibling branch
    // sharing this prefix would re-group the whole batch
    // from the same distant ancestor (11250 definition
    // groupings for 45 templates on a three-line program).
    // Materialise the midpoint scope first -- recursively,
    // so checkpoints land at dyadic depths and sibling
    // branches reuse the deepest shared one -- then append
    // only the second half here. The checkpoint node is
    // the exact scope-prefix identity, so reuse needs no
    // invalidation key: a branch that diverges before the
    // midpoint simply never reaches this template, and one
    // that shares the prefix shares the grouped definitions
    // exactly as an ancestor template already shares them.
    //
    // The threshold is measured, not guessed (x11 probe,
    // --no-caxx, 858 macro expansions): at 48 the compile
    // built 405 templates and grouped 5770 appended
    // definitions for 1179 distinct ones, a factor of
    // 4.89 groupings per definition, because most batches
    // were 25-36 long and never checkpointed. At 16 it
    // builds 430 templates and groups 2643, factor 2.24,
    // with identical asm; interleaved A/B medians under
    // host contention were 12758 ms against 10986 ms.
    // Lower still (12, factor 1.90) the per-template
    // overhead -- clone plan and union spec copies, both
    // proportional to ancestor size -- eats the grouping
    // saved, and grouping a definition once at a
    // checkpoint instead of once per branch also stops
    // consuming the nested-expansion counter per branch,
    // which shifts hygiene rename ids in asm comments on
    // some programs (executable code unchanged; the same
    // already held for batches over the old threshold).
    // 16 is the measured plateau, not a semantic constant.
    if (completeCode.length - ancestorDepth > 16) {
        const midDepth = ancestorDepth
            + ((completeCode.length - ancestorDepth) >> 1);
        let midNode = node;
        for (let d = completeCode.length; d > midDepth; d--) {
            midNode = midNode.parent!;
        }
        buildExpansionScopeTemplate(
            midNode, completeCode.slice(0, midDepth), vocabulary, loc);
        ancestor = midNode;
        ancestorDepth = midDepth;
    }
    if (ancestor.clonePlan === undefined) {
        ancestor.clonePlan = buildExpansionClonePlan(ancestor.template!);
    }
    const cloned = cloneExpansionProgram(ancestor, loc);
    const astProgram = cloned.prog;
    expansionOccurrences.set(astProgram, {
        plan: ancestor.clonePlan!,
        contexts: cloned.contexts,
        shells: cloned.shellByToken,
    });

    // Function specs are shared with the ancestor
    // template (macro step 5): appending an overload
    // copies the spec shell on first mutation through
    // cowFunctionSpec, so new signatures and stamped
    // position/priority/isMacro do not leak into the
    // ancestor scope, where the overload is not in
    // scope yet -- including an overload a macro
    // expansion inside an appended definition defines.
    // The clone only marks each signatures list shared.
    //
    // A union template signature and the combinations
    // instantiated from it are cloned with the spec;
    // their token pointer stays the shared definition
    // token itself (only containers get shells, and a
    // definition name token is never one), which is the
    // identity the flush below anchors on. The
    // instantiated combination's
    // definition token is not part of the template (it
    // executes only for the expansion that needs it, then
    // leaves), so flushUnionPendingDefinitions inserts it
    // after the template definition it finds in the
    // program by identity: with the ancestor's signature
    // objects shared, that identity is the ancestor
    // template's token, absent from this clone, and the
    // combination never executes here. Ordinary
    // signatures stay shared: their definition tokens are
    // in the template and execute by index.
    {
        const plan = ancestor.clonePlan!;
        const signatureMap = new Map<FunctionSignature, FunctionSignature>();
        const specMap = new Map<VarDefinitionSpec, VarDefinitionSpec>();
        const cloneSignature = (signature: FunctionSignature) => {
            if (signature.insSets === undefined
                && signature.instantiatedFrom === undefined) {
                return signature;
            }
            let copy = signatureMap.get(signature);
            if (copy === undefined) {
                // No token remap: the definition token is
                // shared with the ancestor template, so
                // the copy points at it directly. Looking
                // its plan index up was a linear scan of
                // the template token list per union
                // signature per clone (17.7k scans, 7.34M
                // comparisons on the x11 compile) to
                // recover that same identity.
                copy = { ...signature };
                signatureMap.set(signature, copy);
            }
            return copy;
        };
        // Plain signature lists are marked shared once
        // per plan: the mark is a process-global WeakSet
        // entry on the list object, so re-marking the
        // same lists at every clone (338k visits over
        // 393 clones on the x11 compile) changed
        // nothing. The done-set is keyed by plan object
        // in a WeakSet, not stored on the plan, so a
        // .caxx-restored plan -- whose lists carry no
        // mark in this process yet -- shares on its
        // first clone here.
        if (!sharedPlainEntryPlans.has(plan)) {
            for (const entry of plan.functionSpecEntries) {
                if (!entry.union) {
                    shareSignatures(entry.spec.signatures);
                }
            }
            sharedPlainEntryPlans.add(plan);
        }
        for (const entry of plan.unionFunctionSpecEntries) {
            let copy = specMap.get(entry.spec);
            if (copy === undefined) {
                copy = {
                    ...entry.spec,
                    signatures: entry.spec.signatures.map(cloneSignature),
                };
                specMap.set(entry.spec, copy);
            }
            // Union contexts are materialised by the clone.
            cowVarsDefinition(cloned.contexts[entry.contextIndex]!)[entry.name] = copy;
        }
        for (const [signature, copy] of signatureMap) {
            if (signature.instantiatedFrom !== undefined) {
                copy.instantiatedFrom =
                    signatureMap.get(signature.instantiatedFrom)
                    ?? signature.instantiatedFrom;
            }
        }
        for (const i of plan.unionSignatureTokenIndices) {
            const token = cloned.shells.get(i) ?? plan.tokens[i];
            const copy = token.functionSignature !== undefined
                ? signatureMap.get(token.functionSignature) : undefined;
            if (copy !== undefined) token.functionSignature = copy;
        }
    }

    const touchedContainers = new Set<Token>([astProgram]);
    // Seed derived types from the definitions'
    // own contexts: a narrow expansion scope (the
    // overload set of one macro name) transports
    // definitions naming a library type without
    // transporting the derive/struct declaration itself,
    // and a template built from scratch -- the .caxx
    // chain restore leaves the scope trie empty -- would
    // regroup them with the type unknown. Types whose
    // declaration is in completeCode register by
    // appending it, as before.
    {
        // Scope facts, incremental (macro step 2): the
        // cloned ancestor template already carries the
        // seeds for every definition before ancestorDepth
        // (a derive declared there seeded rootVars when it
        // was appended, and rootVars only gains entries),
        // so only the appended batch can introduce a
        // derived type the ancestor did not know. Scanning
        // the whole scope here was 16.5M context-entry
        // visits on the x11-only compile. A context chain
        // shared by several appended definitions is scanned
        // once: rootVars entries are never removed during
        // seeding, so a second scan of the same context
        // could only re-find names already seeded or
        // already present.
        const batch = completeCode.slice(ancestorDepth);
        const inScope = new Set(batch);
        const declaredHere = new Set(batch
            .filter(token => token.type === "derive")
            .map(token => token.childs[0]?.txt));
        const rootVars = astProgram.context!.varsDefinition;
        const scannedContexts = new Set<Context>();
        for (const definition of batch) {
            for (let ctx = definition.context; ctx !== undefined;
                ctx = ctx.parent) {
                if (scannedContexts.has(ctx)) continue;
                scannedContexts.add(ctx);
                for (const [name, spec] of Object.entries(ctx.varsDefinition)) {
                    if (spec.type === "derived"
                        && !declaredHere.has(name)
                        && !inScope.has(spec.token)
                        && rootVars[name] === undefined) {
                        cowVarsDefinition(astProgram.context!)[name] = spec;
                    }
                }
            }
        }
    }
    let aliasRegistrySize = -1;
    // Scope prefix shared across the batch (macro step 2):
    // grouping definition i needs the definitions before
    // it, which is this array grown by one push per
    // appended definition, not a fresh slice(0, i) copy
    // per definition (1.19M copied elements on x11-only).
    // Grouping never mutates the definitions array it is
    // handed (it concatenates its own currentDefinitions
    // onto it), and a macro expansion inside the appended
    // definition runs synchronously before the next push.
    const scopePrefix = completeCode.slice(0, ancestorDepth);
    const scopeSignatures = new Set(completeCode
        .map(token => token.functionSignature)
        .filter(signature => signature !== undefined));
    // Batch grouping starts here: record the counter
    // state for the checkpoint record, or -- replaying a
    // restored checkpoint -- restore the original one,
    // so nested expansions in the batch allocate the
    // ids the original build allocated.
    if (node.checkpoint?.restored) {
        caxxWriteCounters(node.checkpoint.groupStart);
    } else {
        node.groupStartCounters = caxxReadCounters();
    }
    for (let i = ancestorDepth; i < completeCode.length; i++) {
        const definition = completeCode[i];
        const level = definition.context?.level ?? 0;
        // Navigate to (creating if needed) the container
        // holding this context level's definitions.
        let container = astProgram;
        for (let l = 1; l <= level; l++) {
            let nested = container.childs.at(-1);
            if (nested === undefined || !nested.expansionLevelBlock) {
                nested = {
                    type: "block", txt: "[ ]", sourceTxt: "[ ]", loc,
                    position: "prefix", priority: 10, ins: [], childs: [],
                    expansionLevelBlock: true,
                } as Token;
                nested.context = createNewContext(container.context);
                nested.context.element = nested;
                container.childs.push(nested);
            }
            container = nested;
            touchedContainers.add(container);
        }

        // Token input (metadata design step 1): the
        // definition enters as cloned, flattened tokens, not
        // serialized text, keeping its true source location.
        // A union definition enters as written, not as its
        // first member combination: the template scope must
        // register the signature with its type sets, so a
        // call there instantiates the combination it uses
        // exactly as in the main program. An instantiated
        // combination whose template is also in scope adds
        // nothing -- the template alone covers it.
        const definitionSignature = definition.functionSignature;
        if (definitionSignature?.instantiatedFrom !== undefined
            && scopeSignatures.has(definitionSignature.instantiatedFrom)) {
            scopePrefix.push(definition);
            continue;
        }
        const flattened = definitionSignature?.insSets !== undefined
            && definitionSignature.unionBody !== undefined
            ? flattenTokens(definitionSignature.unionBody.map(cloneTokenTree))
            : flattenTokens([cloneTokenTree(definition)]);
        if (definition.type === "derive") {
            // A derive declaration is a type registration,
            // not executable code: seed the registry entry
            // this token registered into the template root
            // and append no statement. Regrouping the
            // declaration here is fragile in both its
            // forms -- bare, when a macro expansion scope
            // transports it before its operands group
            // (lib/sharp.cazz before lib/sharp-real.cazz),
            // and grouped, when the library arrives
            // already grouped from a .caxx chain snapshot
            // and flattening empties its operand childs.
            // The seeded spec is what later definitions
            // naming the type resolve through.
            const entry = Object.entries(
                definition.context?.varsDefinition ?? {})
                .find((entry): entry is [string, VarDefinitionDerived] =>
                    entry[1].type === "derived"
                    && entry[1].token === definition);
            if (entry !== undefined) {
                const [name, def] = entry;
                cowVarsDefinition(astProgram.context!)[name] = def;
                flattened.length = 0;
            }
        }
        flattened.forEach(child => assignExpansionContexts(child, container.context!));
        if (S.definitionAliasRegistry.size !== aliasRegistrySize) {
            registerDefinitionAliasPlaceholders(astProgram);
            aliasRegistrySize = S.definitionAliasRegistry.size;
        }
        // Group only the appended definition. The definitions
        // argument is the scope prefix, so a macro call
        // inside the new definition expands with the same
        // scope the old whole-program regroup gave it
        // (definitions before it, plus statements accumulated
        // inside its own body).
        groupByExpectedArityOutZero(flattened, vocabulary, scopePrefix, true);
        scopePrefix.push(definition);
        const insertAt = container.childs.at(-1)?.expansionLevelBlock
            ? container.childs.length - 1
            : container.childs.length;
        container.childs.splice(insertAt, 0, ...flattened);
        // The template grew: cached alias level contexts
        // may no longer be the first of their level.
        aliasLevelContextCache.delete(astProgram);
        unionAnchorParents.delete(astProgram);
    }
    // Deepest container first: a container's type is its
    // last child's, and the nested level block is that child.
    for (const container of [...touchedContainers]
        .sort((a, b) => (b.context?.level ?? 0) - (a.context?.level ?? 0))) {
        typeCheckBlock(container);
    }
    node.template = astProgram;
    return astProgram;
}

// Hygiene phase 2 (metadata design step 3): rename the
// binders a macro template introduces, and the template
// references to them, uniquely per expansion, before the
// expansion tokens are grouped into the caller program.
// Captured (source) tokens are never renamed, so a caller's
// tmp inside a captured body is not captured by the
// template's tmp, and a binder the caller passed explicitly
// ('{var} in loop, '{v} in forval, the name in def/define)
// keeps meeting the captured references. Gensym names are
// already unique and synthetic (string-built) names are the
// macro author's responsibility (computed names are the
// deferred case of the design); both act as blocking
// declarations that shadow an outer template binder of the
// same name without being renamed themselves. Free template
// references (no template binder in scope) are left alone:
// resolving them in the macro definition context is phase 3.
//
// The walk is scope-aware over the flat expansion tokens:
// bracket sequences are scopes, declarations take effect
// from their position in their sequence (the language has
// no forward references), nested sequences inherit a
// snapshot, and a declaration in an inner sequence shadows
// the outer one with a distinct renamed name. Renamed names
// use the reserved __ prefix, which user source cannot
// write, and keep the original name as a suffix
// (__h<expansionId>_<n>_<name>) so errors mentioning them
// stay readable next to the template location they carry.
type ExpansionSeq = {
    kind: "root" | "block" | "ref_block" | "word_block" | "group",
    items: (Token | ExpansionSeq)[],
};

type TemplateBinding = {
    renamed: string | undefined, // undefined: blocking declaration
    seq: number,
    // Syntactic context marks of the declaration (see
    // WordMetadata.marks): a reference binds only when
    // these marks are a subset of its own.
    marks: string[],
};

function renameTemplateBinders(tokens: AST, expansionId: number): Token[] {
    const isTemplate = (token: Token) =>
        token.metadata?.origin === "template" && token.metadata.expansionId === expansionId;
    const isWordLiteral = (item: Token | ExpansionSeq | undefined): item is Token =>
        item !== undefined && !("items" in item) && item.type === "literal"
        && item.internalValueType instanceof Array && item.internalValueType[0] === "word";
    const isBinderToken = (item: Token | ExpansionSeq | undefined): item is Token =>
        item !== undefined && !("items" in item) && (item.type === "lit_word" || isWordLiteral(item));

    // Bracket tree over the flat tokens. Unbalanced brackets
    // are left for groupSequence to report: the rename then
    // simply sees a best-effort tree.
    const buildSeq = (flat: AST, kind: ExpansionSeq["kind"]): ExpansionSeq => {
        const seqRoot: ExpansionSeq = { kind, items: [] };
        const seqStack: ExpansionSeq[] = [seqRoot];
        for (const token of flat) {
            if (token.type === "group") {
                seqStack.at(-1)!.items.push(buildSeq(token.childs, "group"));
                continue;
            }
            if (token.type === "open_brackets" || token.type === "open_ref_brackets" || token.type === "open_lit_brackets") {
                const seq: ExpansionSeq = {
                    kind: token.type === "open_ref_brackets" ? "ref_block"
                        : token.type === "open_lit_brackets" ? "word_block" : "block",
                    items: [token],
                };
                seqStack.at(-1)!.items.push(seq);
                seqStack.push(seq);
            } else if (token.type === "close_brackets") {
                seqStack.at(-1)!.items.push(token);
                if (seqStack.length > 1) seqStack.pop();
            } else {
                seqStack.at(-1)!.items.push(token);
            }
        }
        return seqRoot;
    };
    const root = buildSeq(tokens, "root");
    let seqIndex = 0;
    let renameIndex = 0;
    const renameToken = (token: Token, renamed: string) => {
        token.txt = renamed;
        token.sourceTxt = token.type === "lit_word" ? "'" + renamed
            : token.type === "set_word" ? renamed + ":"
            : isWordLiteral(token) ? "'" + renamed + "'"
            : renamed;
    };
    // Declare `name` in `env` for sequence `seq`. A template
    // declaration gets a fresh renamed name (reused when the
    // same sequence redeclares it, e.g. function overloads);
    // any other origin blocks the name without renaming.
    const declare = (env: Map<string, TemplateBinding>, seq: number, token: Token): TemplateBinding => {
        const name = token.txt;
        if (isTemplate(token)) {
            const existing = env.get(name);
            if (existing?.renamed !== undefined && existing.seq === seq) {
                renameToken(token, existing.renamed);
                return existing;
            }
            const binding: TemplateBinding = {
                renamed: `__h${expansionId}_${++renameIndex}_${name}`,
                seq,
                marks: token.metadata?.marks ?? [],
            };
            env.set(name, binding);
            renameToken(token, binding.renamed!);
            return binding;
        }
        const binding: TemplateBinding = { renamed: undefined, seq, marks: token.metadata?.marks ?? [] };
        env.set(name, binding);
        return binding;
    };
    // Free template references (phase 3): template word /
    // set_word tokens with no template binder in scope and
    // not inside quoted code. doMacro resolves them in the
    // macro definition context.
    const freeReferences: Token[] = [];
    const renameReference = (env: Map<string, TemplateBinding>, token: Token, inWordBlock: boolean) => {
        const binding = env.get(token.txt);
        if (binding?.renamed !== undefined
            && (isTemplate(token)
                // Same syntactic context: declaration marks
                // subset of reference marks. The reference
                // was written by the macro author in a
                // template an inner macro captured (either
                // branch building a result template), so it
                // carries cap:<inner> plus tpl:<this
                // expansion>; a caller reference carries
                // cap:<this expansion>, never tpl:, and is
                // not renamed.
                || (binding.marks.includes(`tpl:${expansionId}`)
                    && binding.marks.every(mark =>
                        token.metadata?.marks?.includes(mark))))) {
            renameToken(token, binding.renamed);
        } else if (isTemplate(token) && binding === undefined && !inWordBlock
            && (token.type === "word" || token.type === "set_word")) {
            freeReferences.push(token);
        }
    };

    const walk = (seq: ExpansionSeq, env: Map<string, TemplateBinding>, inWordBlock: boolean, fields: boolean, inheritedSeqId?: number) => {
        const seqId = inheritedSeqId ?? ++seqIndex;
        const items = seq.items;
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if ("items" in item) {
                if (item.kind === "group") {
                    // A splice group is not a scope: same env,
                    // same sequence, declarations inside it
                    // stay visible after it.
                    walk(item, env, inWordBlock, fields, seqId);
                } else {
                    walk(item, new Map(env), inWordBlock || item.kind === "word_block", false);
                }
                continue;
            }
            const token = item;
            // {name} placeholders inside quoted code belong to
            // a macro generated by this template: rename them
            // with the binder they refer to.
            if (inWordBlock && isTemplate(token) && token.txt.includes("{")) {
                for (const [name, binding] of env) {
                    if (binding.renamed !== undefined) {
                        token.txt = token.txt.split("{" + name + "}").join("{" + binding.renamed + "}");
                        token.sourceTxt = token.sourceTxt.split("{" + name + "}").join("{" + binding.renamed + "}");
                    }
                }
            }
            // Field names after the path slash are not variables.
            if (token.type === "arrow" || token.type === "set_arrow") {
                i++; // skip the field name token
                continue;
            }
            // foreach arr 'i' 'v' [body]: binders scope over
            // the body block only.
            if (token.type === "foreach" && isBinderToken(items[i + 2]) && isBinderToken(items[i + 3])
                && items[i + 4] !== undefined && "items" in items[i + 4]) {
                const bodyEnv = new Map(env);
                const bodySeq = ++seqIndex;
                for (const binder of [items[i + 2] as Token, items[i + 3] as Token]) {
                    if (binder.txt !== "_") declare(bodyEnv, bodySeq, binder);
                }
                const iterable = items[i + 1];
                if (iterable !== undefined && "items" in iterable) walk(iterable, new Map(env), inWordBlock, false);
                else if (iterable !== undefined) renameReference(env, iterable, inWordBlock);
                walk(items[i + 4] as ExpansionSeq, bodyEnv, inWordBlock, false);
                i += 4;
                continue;
            }
            // loop 'k' n '[body] / forval arr 'v' '[body]: the
            // binder scopes over the quoted body only, it is
            // not a definition in the enclosing sequence.
            if (token.type === "word" && (token.txt === "loop" || token.txt === "forval")) {
                const binderAt = token.txt === "loop" ? i + 1 : i + 2;
                const binder = items[binderAt];
                let bodyAt = -1;
                for (let j = binderAt + 1; j < items.length; j++) {
                    const candidate = items[j];
                    if ("items" in candidate && candidate.kind === "word_block") { bodyAt = j; break; }
                    if ("items" in candidate) break;
                }
                if (isBinderToken(binder) && bodyAt > 0) {
                    renameReference(env, token, inWordBlock);
                    const bodyEnv = new Map(env);
                    declare(bodyEnv, ++seqIndex, binder);
                    for (let j = i + 1; j < bodyAt; j++) {
                        if (j === binderAt) continue;
                        const between = items[j];
                        if ("items" in between) walk(between, new Map(env), inWordBlock, false);
                        else renameReference(env, between, inWordBlock);
                    }
                    walk(items[bodyAt] as ExpansionSeq, bodyEnv, inWordBlock, false);
                    i = bodyAt;
                    continue;
                }
            }
            // define 'name '[body]: the defined name is a
            // binder of the enclosing sequence.
            if (token.type === "word" && token.txt === "define" && isWordLiteral(items[i + 1])) {
                renameReference(env, token, inWordBlock);
                declare(env, seqId, items[i + 1] as Token);
                i++;
                continue;
            }
            // struct Name [ 'field Type ... ]: the struct
            // name is a binder, the field names are not.
            if (token.type === "struct" && items[i + 1] !== undefined && !("items" in items[i + 1])) {
                declare(env, seqId, items[i + 1] as Token);
                const fieldSeq = items[i + 2];
                if (fieldSeq !== undefined && "items" in fieldSeq) {
                    walk(fieldSeq, new Map(env), inWordBlock, true);
                    i += 2;
                } else {
                    i++;
                }
                continue;
            }
            // new Name [ 'field value ... ]: Name is a
            // reference, field names are not variables but
            // field values are ordinary code.
            if (token.type === "new" && items[i + 1] !== undefined && !("items" in items[i + 1])) {
                renameReference(env, items[i + 1] as Token, inWordBlock);
                const fieldSeq = items[i + 2];
                if (fieldSeq !== undefined && "items" in fieldSeq) {
                    walk(fieldSeq, new Map(env), inWordBlock, true);
                    i += 2;
                } else {
                    i++;
                }
                continue;
            }
            if (token.type === "lit_word") {
                // In a struct/record field sequence a lit_word
                // is a field name, not a binder. Everywhere
                // else it defines a variable, a function or a
                // parameter of the enclosing sequence.
                if (!fields) declare(env, seqId, token);
                continue;
            }
            if (token.type === "word" || token.type === "set_word") {
                renameReference(env, token, inWordBlock);
            }
        }
    };
    walk(root, new Map(), false, false);
    return freeReferences;
}

// The definition an assignment token writes, as a
// definitionKey, or undefined when the target does not
// resolve to a value definition. Shared by the unknown
// guard's immediate scan (assignments already parsed when
// a macro expands) and its end-of-parse verification
// (assignments parsed after the expansion).
function assignmentTargetKey(token: Token): string | undefined {
    const target = token.type === "set_word" ? token
        : token.type === "inc" || token.type === "dec"
            || token.type === "change" || token.type === "set_arrow"
            ? token.childs[0]
            : undefined;
    if (target === undefined || target.type !== "word" && token.type !== "set_word") {
        return undefined;
    }
    const spec = getWordDefinition(target.context, target.txt);
    return spec?.type === "value" ? definitionKey(spec.token) : undefined;
}

// --show-macro-expansion: step-by-step rewrite display for
// the named macros. Every step is visually separated by a
// horizontal rule and the code is pretty-printed as
// indented Cazzillo source, never a flat token dump. A
// simple value stays inline after := or = when the whole
// line fits in 72 characters; a complex or multiline value
// (an accumulating template, say) keeps its indented block.
// The compact default shows the
// call site, the arguments as the macro receives them,
// each assignment to an author's body local as it executes
// (result accumulating arm by arm in case/cond; internal
// __ temporaries filtered out), the returned template, the
// hygiene renaming, and the final grouped expansion.
// NAME:full adds the grouped body (long, already expanded:
// = on String is __d1_streq there) and the internal
// temporaries. Unnamed expansions nested inside a shown
// expansion's regrouping print as a compact summary, name
// and final expansion indented under it; naming one in the
// flag gives it the complete trace, and a named recursive
// macro shows its whole descent level by level. Nothing
// here runs when the flag names no macro.
function traceIndent(depth: number): string {
    return "  ".repeat(depth);
}

function prettyToken(token: Token, indent: string): string {
    if (token === undefined) return "";
    const inline = (text: string) => text.length <= 76 && !text.includes("\n");
    if (token.type === "literal") return token.sourceTxt;
    if (token.type === "group") {
        const parts = token.childs.map(child => prettyToken(child, indent));
        const joined = parts.join(" ");
        return inline(joined) ? joined
            : parts.map(part => indent + part).join("\n").trimStart();
    }
    if (token.type === "word_block") {
        if (token.childs.length === 0) return "'[ ]";
        const rendered = prettyFlat(token.childs, indent + "  ");
        const joined = "'[ " + rendered.replaceAll("\n", " ").trim() + " ]";
        return inline(joined) ? joined
            : "'[\n" + rendered + "\n" + indent + "]";
    }
    if (token.type === "cast_syntax") {
        return prettyToken(token.childs[0], indent) + "!syntax";
    }
    if (token.type === "block" || token.type === "ref_block"
        || token.type === "array_block" || token.type === "syntax_block") {
        const prefix = token.type === "ref_block" ? ":" : "";
        if (token.childs.length === 0) return prefix + "[ ]";
        const parts = token.childs.map(child => prettyToken(child, indent + "  "));
        const joined = prefix + "[ " + parts.join(" ") + " ]";
        if (inline(joined)) return joined;
        return prefix + "[\n"
            + parts.map(part => indent + "  " + part).join("\n")
            + "\n" + indent + "]";
    }
    if (token.type === "lit_word") {
        const child = token.childs[0];
        if (child === undefined) return "'" + token.txt;
        const rendered = prettyToken(child, indent);
        return rendered.startsWith(":[") || rendered.startsWith("[")
            ? "'" + token.txt + " " + rendered
            : "'" + token.txt + " " + rendered;
    }
    if (token.type === "set_word") {
        return token.txt + ": " + prettyToken(token.childs[0], indent);
    }
    if (token.childs.length === 0) return token.sourceTxt || token.txt;
    const args = token.childs.map(child => prettyToken(child, indent));
    if (token.type === "arrow" && args.length === 2) {
        return args[0] + "/" + args[1];
    }
    if (token.type === "set_arrow" && args.length === 3) {
        return args[0] + "/" + args[1] + ": " + args[2];
    }
    if (token.position === "infix" && args.length >= 2) {
        return [args[0], token.txt, ...args.slice(1)].join(" ");
    }
    if (token.position === "postfix") {
        return [...args, token.txt].join(" ");
    }
    const joined = [token.txt, ...args].join(" ");
    if (inline(joined)) return joined;
    return token.txt + "\n"
        + args.map(arg => indent + "  " + arg).join("\n");
}

function prettySequence(tokens: AST, indent: string): string {
    return tokens.map(token => indent + prettyToken(token, indent)).join("\n");
}

// Pretty-print a flat token stream (a returned template or
// an array Word value): bracket groups become blocks,
// statement starters begin a new line, everything else
// stays on the line it belongs to.
function prettyFlat(tokens: AST, indent: string): string {
    type Item = { text: string, block: boolean, starter: boolean };
    const parseItems = (start: number, stopAtClose: boolean): { items: Item[], next: number } => {
        const items: Item[] = [];
        let i = start;
        while (i < tokens.length) {
            const token = tokens[i];
            if (token.type === "close_brackets") {
                if (stopAtClose) return { items, next: i + 1 };
                i++;
                continue;
            }
            if (token.type === "open_brackets" || token.type === "open_ref_brackets"
                || token.type === "open_lit_brackets") {
                const prefix = token.type === "open_ref_brackets" ? ":"
                    : token.type === "open_lit_brackets" ? "'" : "";
                const inner = parseItems(i + 1, true);
                const rendered = renderItems(inner.items, indent + "  ");
                const joined = prefix + "[ " + rendered.replaceAll("\n", " ").trim() + " ]";
                const text = joined.length <= 76 && !rendered.includes("\n\n")
                    ? joined
                    : prefix + "[\n" + rendered + "\n" + indent + "]";
                items.push({ text, block: true, starter: false });
                i = inner.next;
                continue;
            }
            if (token.type === "group") {
                items.push({ text: prettyToken(token, indent), block: false, starter: false });
                i++;
                continue;
            }
            const starter = token.type === "lit_word" || token.type === "set_word"
                || token.type === "if" || token.type === "while"
                || token.type === "either" || token.type === "return";
            items.push({ text: token.sourceTxt || token.txt, block: false, starter });
            i++;
        }
        return { items, next: i };
    };
    const renderItems = (items: Item[], at: string): string => {
        const lines: string[] = [];
        let line = "";
        const flush = () => {
            if (line !== "") lines.push(at + line);
            line = "";
        };
        for (const item of items) {
            if (item.starter && line !== "") flush();
            if (item.text.includes("\n")) {
                if (line !== "") line += " ";
                line += item.text;
                flush();
                continue;
            }
            if (line !== "" && line.length + item.text.length > 76) flush();
            line = line === "" ? item.text : line + " " + item.text;
            if (item.block && items.length > 3) flush();
        }
        flush();
        return lines.join("\n");
    };
    return renderItems(parseItems(0, false).items, indent);
}

function traceStep(depth: number, title: string, body: string) {
    const at = traceIndent(depth);
    const head = at + "── " + title + " ";
    console.log(head + "─".repeat(Math.max(2, 60 - head.length)));
    if (body !== "") console.log(body);
    console.log("");
}

// One line when the value is simple: pretty-printed on a
// single line and the whole "name := value" line within
// 72 characters. Otherwise undefined and the caller keeps
// the indented block form.
function traceInline(prefix: string, rendered: string): string | undefined {
    const value = rendered.trim();
    if (value === "" || value.includes("\n")) return undefined;
    const line = prefix + value;
    return line.length <= 72 ? line : undefined;
}

// A contextual marker spliced into generated code is a
// DSL keyword the macro failed to interpret: a clear
// error at the marker, never silent code. Reading it as
// a name ('{e}, '{e}, {e}:) is interpreting it and stays
// legal; only the plain {e} splice is refused.
function findSyntaxMarker(token: Token): Token | undefined {
    if (token.syntaxMarker) return token;
    for (const child of token.childs) {
        // A marker that is a parameter of a deferred
        // macro call inside the captured code belongs
        // to that macro's grammar (`cond ? [a] : [b]`
        // nested in a branch): it is interpreted when
        // the inner call expands after this splice, and
        // that expansion's own splice guard catches it
        // if the inner macro fails to interpret it.
        // The same holds for markers inside a Syntax
        // capture argument of that call: the field
        // names of a zip grammar written in a template
        // ([nome eta] defines Persona as [...] zip) are
        // elements the inner macro receives, not code
        // spliced past it.
        if (token.deferredMacro
            && (child.syntaxMarker || child.type === "syntax_block")) continue;
        const found = findSyntaxMarker(child);
        if (found !== undefined) return found;
    }
    for (const element of token.syntaxElements ?? []) {
        const found = findSyntaxMarker(element);
        if (found !== undefined) return found;
    }
    return undefined;
}

// References captured as binder references (unknown
// where written, or matching a Syntax Word binder of
// the receiving macro) resolve in the template that
// declares the binder, not in the caller context the
// captured code was grouped in.
function rebindBinderReferences(token: Token, context: Context): boolean {
    let contains = false;
    if (token.syntaxBinderReference) {
        token.context = context;
        token.out = undefined;
        if (token.metadata !== undefined) {
            token.metadata = { ...token.metadata, scope: context };
        }
        contains = true;
    }
    for (const child of token.childs) {
        if (rebindBinderReferences(child, context)) contains = true;
    }
    for (const element of token.syntaxElements ?? []) {
        if (rebindBinderReferences(element, context)) contains = true;
    }
    // A deferred macro call containing a binder reference
    // (print i in a loop body) expands where it lands.
    // Its context becomes a child of the caller context
    // it was written in -- free names keep resolving
    // there -- with the binder names registered, so the
    // expansion transports the binder declaration the
    // template registered, instead of looking the name
    // up in the caller scope where it does not exist.
    if (contains && token.deferredMacro && token.context !== undefined) {
        const childContext: Context = {
            parent: token.context,
            element: undefined,
            varsDefinition: {},
            level: token.context.level + 1,
        };
        const collect = (t: Token) => {
            if (t.syntaxBinderReference) {
                const def = context.varsDefinition[t.txt];
                if (def !== undefined) {
                    cowVarsDefinition(childContext)[t.txt] = def;
                }
                t.context = childContext;
                if (t.metadata !== undefined) {
                    t.metadata = { ...t.metadata, scope: childContext };
                }
            }
            t.childs.forEach(collect);
            t.syntaxElements?.forEach(collect);
        };
        collect(token);
        token.context = childContext;
    }
    return contains;
}

function assertNoSyntaxMarker(token: Token) {
    const marker = findSyntaxMarker(token);
    if (marker !== undefined) {
        throw new MacroCompileError(
            `marker '${marker.txt}' was spliced into the generated code: a contextual marker is not code, the macro must interpret it instead of splicing it`,
            marker.loc);
    }
}

// !syntax template construction, installed in the
// simulator by doMacro: '[ either {condizione} {corpo}
// [{result}] ]!syntax. Holes holding Syntax values enter
// as already-grouped subtrees, scalar and Word holes
// become leaves, and the rest of the template groups in
// the macro definition context with macro calls deferred,
// exactly like a captured body: either stays a call in
// the tree and expands when the expansion regroups.
// Template tokens carry template provenance and hygiene
// marks as in a quoted template; captured nodes keep
// theirs. An array Word splice inserts flat, with no
// block around it (Perekk, 2026-12-27): it is a token
// sequence, so the surrounding template regroups with
// it and its precedence can capture the spliced tokens,
// unlike a Syntax splice, which enters as one tree.
// A programmer who wants a boundary writes the brackets
// in the template, '[ [{pezzi}] * 2 ]; spliced tokens
// that do not balance against the template are a clear
// error at the splice. A nested splice captured from an
// enclosing macro stays a clear error.
function buildSyntaxTemplate(
    vocabulary: Vocabulary, sequence: AST, expansionId: number,
    definitionContext?: Context, astProgram?: Token,
): (simEnv: SimEnvironment, castToken: Token) => number {
    return (simEnv, castToken) => {
        const wordBlock = castToken.childs[0];
        if (wordBlock === undefined || wordBlock.type !== "word_block") {
            throw new MacroCompileError(
                `!syntax expects a literal quoted block template: '[ ... ]!syntax`,
                castToken.loc);
        }
        const context = castToken.context!;
        const leaf = (token: Token, type: ValueType, values: number[]): Token => {
            const synthetic = syntheticWordMetadata(simEnv, token);
            if (type === "bool") {
                const txt = values[0] === 0 ? "false" : "true";
                return {
                    type: "literal", txt, sourceTxt: txt, loc: token.loc,
                    context, childs: [], ins: [], out: "bool",
                    internalValueType: "bool", expectedArity: 0,
                    expectedArityOut: 1, position: "prefix", priority: 1000,
                    metadata: synthetic,
                } as Token;
            }
            if (type === "string") {
                const text = readStringFromHeap(simEnv, values[1], values[0]);
                return {
                    type: "literal", txt: text,
                    sourceTxt: '"' + text.replaceAll("\\", "\\\\").replaceAll('"', '\\"') + '"',
                    loc: token.loc, context, childs: [], ins: [],
                    out: "string", internalValueType: "string",
                    expectedArity: 0, expectedArityOut: 1,
                    position: "prefix", priority: 1000, metadata: synthetic,
                } as Token;
            }
            if (type instanceof Array && type[0] === "word") {
                const text = readStringFromHeap(simEnv, values[1], values[0]);
                if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(text)
                    && !/^[+\-*\/%<>=!&|]+$/.test(text)) {
                    throw new MacroCompileError(
                        `{${getVarNamesInText(token.txt)[0]}} holds the Word '${text}', which is not one name: capture the expression as Syntax to splice its tree`,
                        token.loc);
                }
                return {
                    type: "word", txt: text, sourceTxt: text,
                    loc: token.loc, context, childs: [],
                    position: "prefix", priority: 15,
                    metadata: lookupWordMetadata(simEnv, values[1], values[0]) ?? synthetic,
                } as Token;
            }
            if (isPair64Type(type)) {
                const raw = (BigInt(values[0] >>> 0) << 32n)
                    | BigInt(values[1] >>> 0);
                const txt = String(signedValue(type, raw));
                const suffix = type === "s2long" ? " !s2l" : " !2l";
                return {
                    type: "literal", txt, sourceTxt: txt + suffix,
                    loc: token.loc, context, childs: [], ins: [],
                    out: type, internalValueType: type,
                    expectedArity: 0, expectedArityOut: 1,
                    position: "prefix", priority: 1000, metadata: synthetic,
                } as Token;
            }
            if (typeof type === "string"
                && ["number", "byte", "long", "sbyte", "snumber", "slong", "addr"].includes(type)) {
                const txt = String(signedValue(type, BigInt(values[0])));
                const suffix = type === "long" ? " !l"
                    : type === "slong" ? " !sl"
                    : type === "sbyte" ? " !sb"
                    : type === "snumber" ? " !sn" : "";
                return {
                    type: "literal", txt, sourceTxt: txt + suffix,
                    loc: token.loc, context, childs: [], ins: [],
                    out: type === "addr" ? "number" : type,
                    internalValueType: type === "addr" ? "number" : type,
                    expectedArity: 0, expectedArityOut: 1,
                    position: "prefix", priority: 1000, metadata: synthetic,
                } as Token;
            }
            throw new MacroCompileError(
                `a ${humanReadableType(type)} value cannot be spliced into a !syntax template`,
                token.loc);
        };

        // The template groups under a child of the macro
        // body's context, and plain word lookup walks that
        // chain. A macro definition shared from an ancestor
        // expansion template (macro step 6) carries the
        // ancestor's contexts, whose tables do not hold the
        // definitions appended since -- a helper defined
        // after the macro, the caller's data array defined
        // after an earlier expansion -- so grouping reported
        // them unknown even though this scope's occurrence
        // tables register them. Rebuild the chain with each
        // materialised occurrence context substituted for
        // its ancestor, cloning the shells in between over
        // shared tables (the macro's parameters stay
        // visible, registrations copy on write). A chain
        // with no materialised occurrence context -- root
        // template, .caxx restore, a definition appended in
        // this scope -- already resolves where it should
        // and is used as it stands.
        const occurrenceChain = (chain: Context): Context => {
            const occurrence = astProgram === undefined
                ? undefined : expansionOccurrences.get(astProgram);
            if (occurrence === undefined) return chain;
            const materialisedOf = (ctx: Context) => {
                const id = ctx.dceContextEpoch === occurrence.dceEpoch
                    && occurrence.dceEpoch !== undefined
                    ? ctx.dceContextId
                    : occurrence.plan.contextIds.get(ctx);
                return id !== undefined
                    ? occurrence.contexts[id] : undefined;
            };
            let touchesOccurrence = false;
            for (let ctx: Context | undefined = chain;
                ctx !== undefined; ctx = ctx.parent) {
                if (materialisedOf(ctx) !== undefined) {
                    touchesOccurrence = true;
                    break;
                }
            }
            if (!touchesOccurrence) return chain;
            const mapped = new Map<Context, Context>();
            const mapContext = (ctx: Context): Context => {
                const already = mapped.get(ctx);
                if (already !== undefined) return already;
                const materialised = materialisedOf(ctx);
                if (materialised !== undefined) {
                    mapped.set(ctx, materialised);
                    return materialised;
                }
                const clone: Context = {
                    parent: ctx.parent === undefined
                        ? undefined : mapContext(ctx.parent),
                    element: ctx.element,
                    varsDefinition: shareVarsDefinition(ctx.varsDefinition),
                    literalPatterns: shareLiteralPatterns(
                        ctx.literalPatterns),
                    level: ctx.level,
                };
                mapped.set(ctx, clone);
                const aliases = S.contextAliasNames.get(ctx);
                if (aliases !== undefined) {
                    S.contextAliasNames.set(clone, new Set(aliases));
                }
                return clone;
            };
            return mapContext(chain);
        };
        const templateContext = createNewContext(occurrenceChain(context));
        const flat: AST = [];
        const bracketStack: string[] = [];
        // Flat array Word splices in this template, by
        // range in `flat`, so unbalanced spliced tokens
        // can be reported at the splice that brought them.
        const flatSplices: { name: string, loc: Location, start: number, end: number }[] = [];
        // Captured (source) tokens resolve where they were
        // written: the caller sequence this expansion
        // regroups into. Their element metadata may carry
        // no scope, so the sequence context is the fallback
        // that keeps a captured name from resolving in the
        // macro definition context instead.
        const callerContext = [...sequence].reverse()
            .find(t => t.context !== undefined)?.context;
        for (const token of wordBlock.childs) {
            const inQuoted = bracketStack.includes("word_block");
            if (token.type === "open_brackets") bracketStack.push("block");
            else if (token.type === "open_ref_brackets") bracketStack.push("ref_block");
            else if (token.type === "open_lit_brackets") bracketStack.push("word_block");
            else if (token.type === "close_brackets") bracketStack.pop();

            // A splice inside a nested quoted block is
            // how a macro generates a macro: '[ '[{n}] ]
            // builds a definition whose body returns the
            // quoted n tree (def on Syntax). It splices
            // only when the name is defined in this macro;
            // a {name} the generated macro will splice
            // itself, unknown here, stays literal quoted
            // text, as does any token that is not exactly
            // a splice form.
            const quotedSpliceCandidate = inQuoted
                && ["word", "lit_word", "set_word", "literal"].includes(token.type)
                && /^\{[A-Za-z_][A-Za-z0-9_-]*\}$/.test(token.txt);
            const varNames = inQuoted && !quotedSpliceCandidate
                ? [] : getVarNamesInText(token.txt);
            if (varNames.length === 0) {
                const clone = cloneSyntaxToken(token);
                if (clone.type !== "literal" && !isTypeToken(clone)) {
                    clone.ins = undefined;
                    clone.out = undefined;
                }
                clone.deferredMacro = undefined;
                clone.metadata = bornWordMetadata(simEnv, clone);
                flat.push(clone);
                continue;
            }
            if (varNames.length !== 1
                || token.txt !== "{" + varNames[0] + "}"
                || !["word", "lit_word", "set_word", "literal"].includes(token.type)) {
                throw new MacroCompileError(
                    `in a !syntax template a splice is written {name}, '{name}, {name}: or '{name}'`,
                    token.loc);
            }
            const name = varNames[0];
            if (token.metadata?.origin === "source"
                && token.metadata.expansionId === expansionId) {
                throw new MacroCompileError(
                    `{${name}} was captured from an enclosing macro: a nested splice cannot enter a !syntax template yet, use a quoted word template for it`,
                    token.loc);
            }
            const read = simReadVariable(simEnv, token, token.context ?? context, name);
            if (read === undefined) {
                if (inQuoted) {
                    // The generated macro's own splice:
                    // literal quoted text here.
                    const clone = cloneSyntaxToken(token);
                    clone.deferredMacro = undefined;
                    clone.metadata = bornWordMetadata(simEnv, clone);
                    flat.push(clone);
                    continue;
                }
                throw new MacroCompileError(
                    `unknown splice {${name}} in !syntax template: '${name}' is not defined where the macro is defined`,
                    token.loc);
            }
            const { type, values } = read;
            if (isArraySyntaxType(type)) {
                if (token.type !== "word") {
                    throw new MacroCompileError(
                        `{${name}} holds an array Syntax: splice it as a sequence, {${name}}, not as a name`,
                        token.loc);
                }
                for (let i = 0; i < values[0]; i++) {
                    const handle = readNumberFromHeap(simEnv, values[1] + i * 8);
                    const node = cloneSyntaxToken(syntaxValueToken(simEnv, handle, token));
                    assertNoSyntaxMarker(node);
                    rebindBinderReferences(node, templateContext);
                    node.syntaxSplice = true;
                    flat.push(node);
                }
                continue;
            }
            if (type instanceof Array && type[0] === "array"
                && type[1] instanceof Array && type[1][0] === "word") {
                if (token.type !== "word") {
                    throw new MacroCompileError(
                        `{${name}} holds an array Word: splice it as a token sequence, {${name}}, not as a name`,
                        token.loc);
                }
                // Flat splice: each element tokenises on its
                // own and enters the template sequence with
                // its own provenance, hygiene marks and
                // scope, but with no group boundary: the
                // template regroups across the splice, as
                // written. The groupId an element may carry
                // from an earlier splice is that expansion's
                // boundary, not this one's, and is dropped.
                const start = flat.length;
                const synthetic = syntheticWordMetadata(simEnv, token);
                for (let i = 0; i < values[0]; i++) {
                    const elemAddr = readNumberFromHeap(simEnv, values[1] + i * 16);
                    const elemLen = readNumberFromHeap(simEnv, values[1] + i * 16 + 8);
                    const text = readStringFromHeap(simEnv, elemAddr, elemLen);
                    const metadata = lookupWordMetadata(simEnv, elemAddr, elemLen) ?? synthetic;
                    const lines = text.split("\n");
                    for (const piece of tokenizer(text, metadata.loc.filename, vocabulary, true)) {
                        let offset = piece.loc.col - 1;
                        for (let row = 1; row < piece.loc.row; row++) {
                            offset += lines[row - 1].length + 1;
                        }
                        const nameAt = text.substring(offset, offset + piece.sourceTxt.length)
                            .search(/[A-Za-z0-9_]/);
                        if (nameAt > 0) offset += nameAt;
                        const segment = metadata.segments?.find(
                            seg => offset >= seg.start && offset < seg.end);
                        const pieceMetadata = {
                            ...(segment?.metadata ?? metadata),
                            groupId: undefined,
                        };
                        piece.loc = pieceMetadata.loc;
                        piece.metadata = pieceMetadata;
                        // Source tokens resolve where they
                        // were written; tokens authored in
                        // the macro (an accumulator built in
                        // its body) resolve where the macro
                        // is defined, like template tokens.
                        piece.context = pieceMetadata.origin === "source"
                            ? pieceMetadata.scope ?? callerContext ?? token.context
                            : definitionContext ?? token.context;
                        if (piece.type !== "literal" && !isTypeToken(piece)) {
                            piece.ins = undefined;
                            piece.out = undefined;
                        }
                        piece.deferredMacro = undefined;
                        piece.flatSplice = true;
                        if (piece.type === "asm" && pieceMetadata.asmIns !== undefined) {
                            piece.asmIns = pieceMetadata.asmIns;
                        }
                        flat.push(piece);
                    }
                }
                flatSplices.push({ name, loc: token.loc, start, end: flat.length });
                continue;
            }
            if (isSyntaxType(type)) {
                const node = cloneSyntaxToken(syntaxValueToken(simEnv, values[0], token));
                if (token.type === "word" && node.syntaxBinder) {
                    // {var} on a Syntax Word binder writes a
                    // reference to the name '{var} declares
                    // in this template, in template context.
                    flat.push({
                        ...node,
                        context: templateContext,
                        type: "word",
                        sourceTxt: node.txt,
                        childs: [],
                        ins: undefined,
                        out: undefined,
                        syntaxBinder: undefined,
                        syntaxSplice: undefined,
                    });
                } else if (token.type === "word") {
                    assertNoSyntaxMarker(node);
                    rebindBinderReferences(node, templateContext);
                    node.syntaxSplice = true;
                    flat.push(node);
                } else if (token.type === "lit_word" || token.type === "set_word") {
                    // A lit-word node (a contextual marker, a
                    // field name) already holds one name: the
                    // binder form is how the macro interprets
                    // it as that name, as in '{campo} {valore}
                    // building a record field pair.
                    const holdsName = node.type === "word"
                        || node.syntaxMarker === true
                        || (node.type === "literal"
                            && node.out instanceof Array
                            && node.out[0] === "word");
                    if (node.childs.length > 0 || !holdsName
                        || isABlock(node)) {
                        throw new MacroCompileError(
                            `{${name}} does not hold one name, so it cannot be spliced as a binder`,
                            token.loc);
                    }
                    flat.push({
                        ...node,
                        // The binder lives in the template:
                        // registering it in the captured
                        // node's caller context would define
                        // the field name there.
                        context: templateContext,
                        type: token.type,
                        txt: node.txt,
                        sourceTxt: token.type === "lit_word"
                            ? "'" + node.txt : node.txt + ":",
                        childs: [],
                        ins: undefined,
                        out: undefined,
                        syntaxSplice: undefined,
                        syntaxMarker: undefined,
                    });
                } else {
                    // '{name}' word literal form.
                    if (node.childs.length > 0 || isABlock(node)) {
                        throw new MacroCompileError(
                            `{${name}} does not hold one name, so it cannot be spliced as a word literal`,
                            token.loc);
                    }
                    flat.push({
                        type: "literal", txt: node.txt,
                        sourceTxt: "'" + node.txt + "'",
                        loc: node.loc, context, childs: [], ins: [],
                        out: ["word", "any"], internalValueType: ["word", "any"],
                        expectedArity: 0, expectedArityOut: 1,
                        position: "prefix", priority: 1000,
                        metadata: node.metadata,
                    } as Token);
                }
                continue;
            }
            const value = leaf(token, type, values);
            if (token.type === "word") {
                // A gensym reference resolves where the
                // template defines it ('{nm} :[ ... ]
                // print {nm}), like its binder form.
                if (value.metadata?.origin === "gensym") {
                    value.context = templateContext;
                } else if (value.type === "word"
                    && value.metadata?.origin === "source") {
                    // A captured Word name resolves where it
                    // was written, like a Syntax splice node
                    // and each token of a flat array Word
                    // splice: the caller's parameter or local
                    // it names is not in the template chain,
                    // and grouping it there reported it
                    // unknown. flatSplice keeps that context
                    // through the template grouping instead
                    // of taking the template context.
                    value.context = value.metadata.scope
                        ?? callerContext ?? value.context;
                    value.flatSplice = true;
                }
                flat.push(value);
            } else if (token.type === "lit_word" || token.type === "set_word") {
                if (value.type !== "word") {
                    throw new MacroCompileError(
                        `{${name}} does not hold a name, so it cannot be spliced as a binder`,
                        token.loc);
                }
                flat.push({
                    ...value,
                    context: templateContext,
                    type: token.type,
                    sourceTxt: token.type === "lit_word"
                        ? "'" + value.txt : value.txt + ":",
                });
            } else if (token.internalValueType === "string") {
                if (value.type === "literal" && value.out === "string") {
                    flat.push(value);
                } else if (value.type === "word") {
                    flat.push({
                        type: "literal", txt: value.txt,
                        sourceTxt: '"' + value.txt + '"',
                        loc: token.loc, context, childs: [], ins: [],
                        out: "string", internalValueType: "string",
                        expectedArity: 0, expectedArityOut: 1,
                        position: "prefix", priority: 1000,
                        metadata: value.metadata,
                    } as Token);
                } else {
                    throw new MacroCompileError(
                        `{${name}} cannot be spliced inside a string literal in a !syntax template`,
                        token.loc);
                }
            } else {
                // '{name}' word literal form.
                if (value.type !== "word") {
                    throw new MacroCompileError(
                        `{${name}} does not hold a name, so it cannot be spliced as a word literal`,
                        token.loc);
                }
                flat.push({
                    type: "literal", txt: value.txt,
                    sourceTxt: "'" + value.txt + "'",
                    loc: token.loc, context, childs: [], ins: [],
                    out: ["word", "any"], internalValueType: ["word", "any"],
                    expectedArity: 0, expectedArityOut: 1,
                    position: "prefix", priority: 1000,
                    metadata: value.metadata,
                } as Token);
            }
        }

        // A Syntax Word binder declared in this template
        // ('{var} 0 while ...) is in scope for captured
        // code spliced beside it (a loop body reading its
        // index): register the name in the template
        // context before grouping, so binder references
        // rebound to this context resolve, and a macro
        // expanding in the captured code transports the
        // declaration. The real registration when the
        // declaration segment groups replaces this entry
        // in its block context.
        for (let i = 0; i < flat.length; i++) {
            const token = flat[i];
            // A definition name ('{w} :[ ... ], def on
            // Syntax) is not a binder declaration: the
            // definition segment registers the function,
            // and a Number value entry here would make
            // that registration refuse the name.
            if (token.type === "lit_word" && token.syntaxBinder
                && flat[i + 1]?.type !== "open_ref_brackets"
                && templateContext.varsDefinition[token.txt] === undefined) {
                cowVarsDefinition(templateContext)[token.txt] = {
                    type: "value",
                    token,
                    internalType: "number",
                    out: "number",
                    address: 0,
                    priority: 1000,
                    reference: [],
                    global: false,
                };
            }
        }
        // A flat splice may bring brackets that do not
        // balance against the template: the template alone
        // is balanced by construction, so any imbalance
        // here came in through a splice, and the error
        // names that splice instead of surfacing as a bare
        // bracket complaint from the grouping scan.
        if (flatSplices.length > 0) {
            const spliceAt = (index: number) =>
                flatSplices.find(s => index >= s.start && index < s.end);
            const openStack: { type: string, index: number }[] = [];
            const unbalanced = (index: number): never => {
                const splice = spliceAt(index) ?? flatSplices[0];
                throw new MacroCompileError(
                    `{${splice.name}} splices unbalanced tokens into the !syntax template: an array Word splice is flat, so its brackets must balance against the template as written`,
                    splice.loc);
            };
            flat.forEach((flatToken, index) => {
                if (flatToken.type === "open_brackets"
                    || flatToken.type === "open_ref_brackets"
                    || flatToken.type === "open_lit_brackets") {
                    openStack.push({ type: flatToken.type, index });
                } else if (flatToken.type === "close_brackets") {
                    const open = openStack.pop();
                    if (open === undefined) unbalanced(index);
                }
            });
            if (openStack.length > 0) unbalanced(openStack[0].index);
        }
        // Grouping a template with a flat splice can fail
        // because of what was spliced (empty in expression
        // position, a statement sequence where a value is
        // expected, tokens that do not regroup against
        // the template): report it at the splice, with
        // the grouping diagnostic kept, instead of at a
        // library definition or a bare grouping complaint.
        const groupTemplate = () => {
            const grouped = groupSequence(castToken.loc.filename, flat,
                vocabulary, templateContext);
            S.deferMacroExpansion++;
            try {
                groupByExpectedArityOutZero(grouped.childs, vocabulary, sequence, true);
            } finally {
                S.deferMacroExpansion--;
            }
            return grouped;
        };
        let ast: Token;
        if (flatSplices.length === 0) {
            ast = groupTemplate();
        } else {
            const previousDiagnostics = S.hostDiagnostics;
            S.hostDiagnostics = [];
            try {
                ast = groupTemplate();
                const warnings = S.hostDiagnostics.filter(d => d.warning);
                S.hostDiagnostics = previousDiagnostics;
                for (const warning of warnings) {
                    logError({ filename: warning.filename, row: warning.row, col: warning.col },
                        warning.message, true);
                }
            } catch (e) {
                S.hostDiagnostics = previousDiagnostics;
                if (e instanceof CazzilloCompileError) {
                    const splice = flatSplices[0];
                    const empty = splice.end === splice.start
                        ? " (the splice is empty)" : "";
                    throw new MacroCompileError(
                        `{${splice.name}} spliced flat into the !syntax template does not regroup there${empty}: ${e.diagnostics.find(d => !d.warning)?.message ?? e.message}`,
                        splice.loc);
                }
                throw e;
            }
        }
        let node: Token;
        if (ast.childs.length === 0) {
            node = {
                type: "block", txt: "[ ]", sourceTxt: "[ ]",
                loc: castToken.loc, context: templateContext,
                childs: [], ins: [], out: "void",
                expectedArity: 0, expectedArityOut: 1,
                position: "prefix", priority: 10,
                metadata: bornWordMetadata(simEnv, castToken),
            } as Token;
        } else if (ast.childs.length === 1) {
            node = ast.childs[0];
        } else {
            node = {
                type: "group", txt: "", sourceTxt: "",
                loc: castToken.loc, context: templateContext,
                childs: ast.childs, ins: [],
                out: ast.childs.at(-1)?.out ?? "void",
                expectedArity: 0, expectedArityOut: 1,
                position: "prefix", priority: 150,
                metadata: bornWordMetadata(simEnv, castToken),
            } as Token;
        }
        // The template context belongs to this tree: when
        // the node is cloned for a splice, cloneSyntaxToken
        // gives it a fresh context, so binders the template
        // registered while grouping (a record field pair
        // '{campo} {valore}) register again in the copy
        // instead of colliding with themselves.
        if (templateContext.element === undefined) {
            templateContext.element = node;
        }
        return registerSyntaxValue(simEnv, node);
    };
}

// Flatten a returned Syntax tree to the flat token stream
// hygiene and regrouping work on, without passing through
// text: blocks become bracket tokens again, grouped
// expressions unfold by position, and a spliced subtree
// keeps its boundary as a transparent group. Provenance
// and contexts travel on the tokens themselves.
function flattenSyntaxTree(token: Token): AST {
    if (token.syntaxSplice && token.childs.length > 0
        && !isABlock(token) && token.type !== "group") {
        const inner = { ...token, syntaxSplice: undefined };
        return [{
            type: "group",
            txt: token.txt,
            sourceTxt: token.sourceTxt,
            loc: token.loc,
            context: token.context,
            position: "prefix",
            priority: 150,
            ins: [],
            expectedArity: 0,
            childs: flattenSyntaxTree(inner),
            metadata: token.metadata,
        } as Token];
    }
    if (isABlock(token) || token.type === "record") {
        const openType = token.type === "ref_block" ? "open_ref_brackets"
            : token.type === "word_block" ? "open_lit_brackets"
            : "open_brackets";
        const openTxt = token.type === "ref_block" ? ":["
            : token.type === "word_block" ? "'[" : "[";
        const bracket = (type: TokenType, txt: string): Token => ({
            type, txt, sourceTxt: txt, loc: token.loc,
            context: token.context, childs: [],
            position: "prefix", priority: 10,
            metadata: token.metadata,
        } as Token);
        return [
            bracket(openType, openTxt),
            ...token.childs.flatMap(child => flattenSyntaxTree(child)),
            bracket("close_brackets", "]"),
        ];
    }
    if (token.type === "group") {
        return [{
            ...token,
            childs: token.childs.flatMap(child => flattenSyntaxTree(child)),
            syntaxSplice: undefined,
        }];
    }
    const childs = token.childs;
    const self: Token = {
        ...token,
        childs: [],
        ins: token.type === "literal" || isTypeToken(token) ? token.ins : undefined,
        out: token.type === "literal" || isTypeToken(token) ? token.out : undefined,
        deferredMacro: undefined,
        syntaxSplice: undefined,
        flatSplice: undefined,
        syntaxElements: undefined,
    };
    if (token.position === "infix" && childs.length >= 2) {
        return [
            ...flattenSyntaxTree(childs[0]),
            self,
            ...childs.slice(1).flatMap(child => flattenSyntaxTree(child)),
        ];
    }
    if (token.position === "postfix" && childs.length >= 1) {
        return [
            ...childs.flatMap(child => flattenSyntaxTree(child)),
            self,
        ];
    }
    return [self, ...childs.flatMap(child => flattenSyntaxTree(child))];
}

// Expansion-phase timing for the CLI summary: only the
// outermost expansion accumulates, nested ones are already
// inside its elapsed time.
// The definitions a macro expansion runs against: the
// definition statements of the sequence in scope, in
// order. Assignments are runtime statements, not
// definitions: carrying a set_word into the expansion
// program made the simulator execute it there, where an
// alias target (__d1_counter from an earlier macro
// expansion) has no variable slot. A macro expansion
// needs the names and types in scope, not the runtime
// stores between them; a parameter assigned in the body
// still gets its default declaration below.
//
// A gensym local is a runtime temporary of the enclosing
// expansion, not a scope definition: transporting it
// makes the expansion program regroup the enclosing
// function with the either group that compares it, where
// the reference loses the declaration context (case in a
// function body). The captured reference keeps resolving
// in the caller context it was written in. A gensym
// function definition is a scope definition like any
// other: a later macro in the sequence (print {nm})
// expands against it.
//
// The .caxx snapshot derives the library prefix's
// completeCode with this same function, so the cached
// expansion-scope trie path is the one a user macro
// expansion would walk.
function expansionCompleteCode(sequence: AST): Token[] {
    return sequence.filter(isExpansionDefinition);
}

// Per-definition scope facts (macro step 2), cached by
// definition token identity. A definition in scope is
// fully grouped before a later macro expands against it,
// so its subtree no longer grows; the one thing that can
// still change under it is the overload set of a name its
// initializer calls, so every cached fact that read a
// function spec records that spec's signature count and
// is recomputed when an overload was appended since.
type SpecCounts = Map<VarDefinitionFunction, number>;
function specCountsCurrent(counts: SpecCounts): boolean {
    for (const [spec, count] of counts) {
        if (spec.signatures.length !== count) return false;
    }
    return true;
}

// Assignment target keys in a completed statement or
// definition subtree: the unknown guard's scan walked
// every token in scope at every expansion (3.96M token
// visits on x11-only), almost all of them re-walking
// library definition bodies that cannot change.
const assignmentKeysCache = new WeakMap<Token, string[]>();
function assignmentKeysIn(token: Token): string[] {
    let keys = assignmentKeysCache.get(token);
    if (keys === undefined) {
        keys = [];
        const walk = (current: Token) => {
            const key = assignmentTargetKey(current);
            if (key !== undefined) keys!.push(key);
            current.childs.forEach(walk);
        };
        walk(token);
        assignmentKeysCache.set(token, keys);
    }
    return keys;
}

// Sequence partition by identity (macro lever 2): what
// one expansion needs from its sequence -- the scope-trie
// node of the definition prefix and the assignment keys
// of the statement tokens after it -- computed once per
// sequence array instead of rescanning the whole visible
// sequence at every expansion. Definitions arrays are
// snapshots (nothing mutates one in place; the length is
// recorded and checked, so an appended array rescans),
// and groupByExpectedArityOutZero registers each concat
// snapshot as an extension of the previous one, so
// resolving a snapshot classifies only the tokens
// appended since the previous snapshot: statements
// accumulating between expansions cost their delta, not
// the accumulated sequence. An extension is resolved
// lazily at the first expansion against it, so token
// classification happens at expansion time as before; a
// long unresolved chain resolves eagerly instead of
// retaining every intermediate concat array. The root
// is recorded: a partition from another compilation
// (resetCompilerState replaces the root) rescans.
type SequencePartition = {
    root: ExpansionScopeNode,
    node: ExpansionScopeNode,
    length: number,
    extraAssignmentKeys: string[],
    extraAssignmentKeySet: Set<string>,
};
type PendingSequencePartition = {
    base: AST | SequencePartition,
    delta: Token[],
    length: number,
    depth: number,
};
const sequencePartitions = new WeakMap<
    AST, SequencePartition | PendingSequencePartition>();

function isExpansionDefinition(token: Token): boolean {
    return (token.type === "lit_word" || token.type === "struct"
        || token.type === "derive" || token.type === "literal_decl")
        && (!token.txt.startsWith("__g")
            || token.childs[0]?.type === "ref_block");
}

function extendSequencePartition(
    base: SequencePartition, delta: Token[],
): SequencePartition {
    let node = base.node;
    let extraAssignmentKeys = base.extraAssignmentKeys;
    let extraAssignmentKeySet = base.extraAssignmentKeySet;
    for (const token of delta) {
        if (isExpansionDefinition(token)) {
            node = expansionScopeChildNode(node, token);
        } else {
            for (const key of assignmentKeysIn(token)) {
                if (!extraAssignmentKeySet.has(key)) {
                    if (extraAssignmentKeys === base.extraAssignmentKeys) {
                        extraAssignmentKeys = [...extraAssignmentKeys];
                        extraAssignmentKeySet = new Set(extraAssignmentKeySet);
                    }
                    extraAssignmentKeySet.add(key);
                    extraAssignmentKeys.push(key);
                }
            }
        }
    }
    return {
        root: base.root, node,
        length: base.length + delta.length,
        extraAssignmentKeys, extraAssignmentKeySet,
    };
}

function scanSequencePartition(sequence: AST): SequencePartition {
    const completeCode: Token[] = [];
    const extraAssignmentKeys: string[] = [];
    const extraAssignmentKeySet = new Set<string>();
    for (const token of sequence) {
        if (isExpansionDefinition(token)) {
            completeCode.push(token);
        } else {
            for (const key of assignmentKeysIn(token)) {
                if (!extraAssignmentKeySet.has(key)) {
                    extraAssignmentKeySet.add(key);
                    extraAssignmentKeys.push(key);
                }
            }
        }
    }
    return {
        root: S.expansionScopeRoot,
        node: expansionScopeNodeFor(completeCode),
        length: sequence.length,
        extraAssignmentKeys, extraAssignmentKeySet,
    };
}

function sequencePartitionFor(sequence: AST): SequencePartition {
    const entry = sequencePartitions.get(sequence);
    if (entry !== undefined && "node" in entry
        && entry.root === S.expansionScopeRoot
        && entry.length === sequence.length) {
        return entry;
    }
    if (entry === undefined || "node" in entry
        || entry.length !== sequence.length) {
        const partition = scanSequencePartition(sequence);
        sequencePartitions.set(sequence, partition);
        return partition;
    }
    // Resolve the pending chain iteratively, oldest
    // first; each link memoises its partition.
    const links: Array<[AST, PendingSequencePartition]> = [];
    let cursor: AST | SequencePartition = sequence;
    let base: SequencePartition | undefined;
    while (true) {
        if (!Array.isArray(cursor)) { base = cursor; break; }
        const link = sequencePartitions.get(cursor);
        if (link !== undefined && "node" in link) { base = link; break; }
        if (link === undefined) {
            base = scanSequencePartition(cursor);
            sequencePartitions.set(cursor, base);
            break;
        }
        links.push([cursor, link]);
        cursor = link.base;
    }
    if (base.root !== S.expansionScopeRoot) {
        const partition = scanSequencePartition(sequence);
        sequencePartitions.set(sequence, partition);
        return partition;
    }
    let partition = base;
    for (let i = links.length - 1; i >= 0; i--) {
        partition = extendSequencePartition(partition, links[i][1].delta);
        sequencePartitions.set(links[i][0], partition);
    }
    return partition;
}

// Register a concat snapshot as base + appended delta
// (groupByExpectedArityOutZero's scopeDefinitions).
function registerSequenceExtension(
    combined: AST, base: AST, delta: Token[],
) {
    const baseEntry = sequencePartitions.get(base);
    let baseRef: AST | SequencePartition = base;
    let depth = 0;
    if (baseEntry !== undefined && "node" in baseEntry) {
        baseRef = baseEntry;
    } else if (baseEntry !== undefined) {
        depth = baseEntry.depth + 1;
        if (depth > 64) {
            baseRef = sequencePartitionFor(base);
            depth = 0;
        }
    }
    sequencePartitions.set(combined, {
        base: baseRef, delta, length: combined.length, depth,
    });
}

// The definition prefix of a scope node, in order:
// reconstructed from the trie path only when a scope
// cache is built for the node, once per prefix.
function completeCodeForNode(node: ExpansionScopeNode): Token[] {
    const completeCode: Token[] = [];
    for (let cursor: ExpansionScopeNode | undefined = node;
        cursor !== undefined && cursor.definition !== undefined;
        cursor = cursor.parent) {
        completeCode.push(cursor.definition);
    }
    return completeCode.reverse();
}

// Definition context of a macro name in a scope prefix:
// the last lit_word ref_block definition of that name,
// which the uncached form found by filtering the whole
// sequence at every expansion with free references.
// Walking the trie path upward finds the same token;
// cached per node and name.
const macroCandidateContexts = new WeakMap<
    ExpansionScopeNode, Map<string, Token | undefined>>();
function macroDefinitionContext(
    node: ExpansionScopeNode, name: string,
): Token | undefined {
    let byName = macroCandidateContexts.get(node);
    if (byName === undefined) {
        byName = new Map();
        macroCandidateContexts.set(node, byName);
    }
    if (byName.has(name)) return byName.get(name);
    let found: Token | undefined;
    for (let cursor: ExpansionScopeNode | undefined = node;
        cursor !== undefined && cursor.definition !== undefined;
        cursor = cursor.parent) {
        const token = cursor.definition;
        if (token.type === "lit_word" && token.txt === name
            && token.childs[0]?.type === "ref_block") {
            found = token;
            break;
        }
    }
    byName.set(name, found);
    return found;
}

// Initializer classification for substituteExpansionDefaults:
// asm-dependent / calls-a-user-function, walked once per
// definition instead of once per expansion per definition.
const initializerClassCache = new WeakMap<Token, {
    asmDependent: boolean,
    callsUserFunction: boolean,
    specCounts: SpecCounts,
}>();
function initializerClass(definition: Token): {
    asmDependent: boolean, callsUserFunction: boolean,
} {
    const cached = initializerClassCache.get(definition);
    if (cached !== undefined && specCountsCurrent(cached.specCounts)) {
        return cached;
    }
    const specCounts: SpecCounts = new Map();
    let asmDependent = false;
    let callsUserFunction = false;
    const walk = (token: Token) => {
        if (token.type === "asm") asmDependent = true;
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function") {
                specCounts.set(def, def.signatures.length);
                // A mixed name may call its function
                // signature here; only an all-macro name
                // certainly does not.
                if (def.signatures.some(sig => !isMacroSignature(sig))) {
                    callsUserFunction = true;
                }
                if (def.naked || def.signatures.some(sig => sig.asmMacro)) {
                    asmDependent = true;
                }
            }
        }
        token.childs.forEach(walk);
    };
    if (definition.childs[0] !== undefined) walk(definition.childs[0]);
    const facts = { asmDependent, callsUserFunction, specCounts };
    initializerClassCache.set(definition, facts);
    return facts;
}

// Initializer facts for the unknown guard: every value
// definition the initializer reads (directly or through
// a called function body) and whether it touches a
// runtime value intrinsically. Whether a read is
// transported or already unknown is scope state, applied
// by the caller per expansion; the walk itself is once
// per definition, validated against overload growth.
const initializerFactsCache = new WeakMap<Token, {
    reads: Set<string>,
    runtime: boolean,
    specCounts: SpecCounts,
}>();

// Does an initializer touch a runtime value (peek/poke/
// asm, a naked or asm-macro call, a free parameter, or a
// pure function that does any of those)? Reads of value
// definitions land in deps; function specs read record
// their signature count for cache validation.
function analyzeInitializerToken(
    token: Token, boundParams: Set<string>, visited: Set<Token>,
    deps: Set<string>, specCounts: SpecCounts,
): boolean {
    if (token.type === "syntax_block") return false;
    if (token.type === "cast_syntax") {
        // A !syntax initializer is compile-time known
        // only when every hole it splices is.
        let runtime = false;
        for (const child of token.childs[0]?.childs ?? []) {
            for (const name of getVarNamesInText(child.txt)) {
                const spec = getWordDefinition(child.context, name);
                if (spec?.type === "value") {
                    const key = definitionKey(spec.token);
                    deps.add(key);
                    if (isParameter(spec.token) && !boundParams.has(key)) runtime = true;
                }
            }
        }
        return runtime;
    }
    if (token.type === "word_block" || token.type === "ref_block") return false;
    if (token.type === "asm") return true;
    if (token.type === "peek" || token.type === "poke") {
        const compileTimeAddress = (t: Token): boolean =>
            t.type === "addr" || t.childs.some(compileTimeAddress);
        if (!compileTimeAddress(token.childs[0])) return true;
    }
    let runtime = false;
    if (token.type === "word") {
        const spec = getWordDefinition(token.context, token.txt);
        if (spec?.type === "value") {
            const key = definitionKey(spec.token);
            deps.add(key);
            if (isParameter(spec.token) && !boundParams.has(key)) runtime = true;
        } else if (spec?.type === "function") {
            specCounts.set(spec, spec.signatures.length);
            // Per signature: a mixed name's macro
            // signature expands (nothing runtime to
            // analyze), its function signature is a
            // call whose body may touch runtime
            // values, an asm macro signature is
            // target code. With no signature selected
            // yet, every function signature is a
            // candidate body.
            const signature = token.functionSignature
                ?? findSuitableSignature(token.childs, spec.signatures);
            if (spec.naked || signature?.asmMacro) {
                runtime = true;
            } else {
                const candidates = signature !== undefined
                    ? [signature]
                    : spec.signatures;
                for (const candidate of candidates) {
                    if (candidate.asmMacro) runtime = true;
                    if (isMacroSignature(candidate)) continue;
                    const body = candidate.token.childs[0];
                    if (body !== undefined && !visited.has(body)) {
                        visited.add(body);
                        const bound = new Set(boundParams);
                        body.childs.filter(isParameter).forEach(param =>
                            bound.add(definitionKey(param)));
                        if (analyzeInitializerToken(body, bound, visited, deps, specCounts)) {
                            runtime = true;
                        }
                        visited.delete(body);
                    }
                }
            }
        }
    }
    for (const child of token.childs) {
        if (analyzeInitializerToken(child, boundParams, visited, deps, specCounts)) runtime = true;
    }
    return runtime;
}

// Expansion scope cache: everything one macro expansion
// used to recompute from the whole visible definition
// prefix, computed once per scope snapshot and reused by
// every expansion against that snapshot.
//
// The key is the scope-trie node for the exact
// definition prefix: appending a definition is a child
// node, so a cached entry is invalidated exactly by the
// appended name, while statements accumulating after
// the definitions (the sequence grouping hands down
// grows with every expansion result) keep hitting the
// same entry. Assignments in those extra statement
// tokens are not part of the cached entry: the sequence
// partition carries their keys, extended by delta as
// statements accumulate (see sequencePartitionFor).
// What can still change
// under an unchanged snapshot is an overload appended to
// a function spec the cached facts read (a union
// combination instantiated, a macro inside an appended
// definition registering an overload): every such spec
// records its signature count and the entry is rebuilt
// when a count moved, the same validation the
// per-definition initializer caches already use.
//
// Per expansion the work left is proportional to what
// the call itself touches: the transported map copy
// (value definitions only), assignment/runtime unknown
// entries, captured-name candidates, and the parameter
// actions -- not to every visible definition. The
// interaction term Renato measured (getWordDefinition
// about 2.2 calls per definition x expansion pair, from
// isParameter reclassifying every definition in
// substituteExpansionDefaults at every expansion) is
// classified once here, in the substitute plan.
type ExpansionScopeCache = {
    node: ExpansionScopeNode,
    completeCode: Token[],
    transportedKeys: Set<string>,
    scopeFacts: NonNullable<ExpansionScopeNode["scopeFacts"]>,
    // Transported definitions assigned inside the
    // definition prefix itself: unknown-guard entries.
    // Assignments in statement tokens after the prefix
    // are scanned per expansion by the caller.
    assignmentUnknown: Array<{ key: string, name: string }>,
    // Transported definitions with an initializer, in
    // completeCode order, with their transported deps.
    initializer: Array<{
        key: string, name: string, deps: Set<string>, runtime: boolean,
    }>,
    dependencies: Map<string, Set<string>>,
    // Substitute plan: definitions replaced by a default
    // declaration because the initializer depends on
    // target assembler (always), because the name is
    // captured by a Word parameter and the initializer
    // calls a user function (per captured name), and
    // parameters in reverse completeCode order with
    // their splice/default action already decided.
    asmDefaults: Array<{ index: number, token: Token }>,
    capturedDefaults: Map<string, Array<{ index: number, token: Token }>>,
    parameters: Array<{ index: number, token: Token, splice: boolean }>,
    specCounts: SpecCounts,
    // Substituted completeCode variants by the captured
    // names that actually hit a candidate: the template
    // scope node for each variant, so neither the
    // substitution nor the scope-trie walk repeats.
    variants: Map<string, { completeCode: Token[], scopeNode: ExpansionScopeNode }>,
};

const expansionScopeCaches = new WeakMap<ExpansionScopeNode, ExpansionScopeCache>();

// Last scope node seen, for the common run of
// expansions against one definition prefix while
// statements accumulate after it: node identity is the
// prefix identity, no token comparison at all.
let lastScopeNode: ExpansionScopeNode | undefined;
let lastScopeCache: ExpansionScopeCache | undefined;
// The scope-trie root of the compilation the last entry
// belongs to: resetCompilerState replaces it per
// compilation, and a variant's default tokens bake in
// compilation-wide switches, so a root change misses.
let lastScopeRoot: ExpansionScopeNode | undefined;

function expansionScopeCacheFor(sequence: AST): {
    cache: ExpansionScopeCache, extraAssignmentKeys: string[],
} {
    const partition = sequencePartitionFor(sequence);
    const node = partition.node;
    const extraAssignmentKeys = partition.extraAssignmentKeys;
    if (lastScopeCache !== undefined
        && lastScopeRoot === S.expansionScopeRoot
        && lastScopeNode === node
        && specCountsCurrent(lastScopeCache.specCounts)) {
        return { cache: lastScopeCache, extraAssignmentKeys };
    }
    const cached = expansionScopeCaches.get(node);
    if (cached !== undefined && specCountsCurrent(cached.specCounts)) {
        lastScopeNode = node;
        lastScopeCache = cached;
        lastScopeRoot = S.expansionScopeRoot;
        return { cache: cached, extraAssignmentKeys };
    }
    const completeCode = completeCodeForNode(node);

    const scopeFacts = expansionScopeFacts(node);
    const transported = new Map(scopeFacts.transportedEntries);
    const specCounts: SpecCounts = new Map();
    const collectCounts = (counts: SpecCounts) => {
        for (const [spec, count] of counts) specCounts.set(spec, count);
    };

    const assignmentUnknown: ExpansionScopeCache["assignmentUnknown"] = [];
    const assignmentSeen = new Set<string>();
    for (const token of completeCode) {
        for (const key of assignmentKeysIn(token)) {
            if (transported.has(key) && !assignmentSeen.has(key)) {
                assignmentSeen.add(key);
                assignmentUnknown.push({
                    key, name: transported.get(key)!.name,
                });
            }
        }
    }

    const initializer: ExpansionScopeCache["initializer"] = [];
    const dependencies = new Map<string, Set<string>>();
    for (const token of completeCode) {
        const key = definitionKey(token);
        if (!transported.has(key) || token.childs[0] === undefined) continue;
        let facts = initializerFactsCache.get(token);
        if (facts === undefined || !specCountsCurrent(facts.specCounts)) {
            const reads = new Set<string>();
            const counts: SpecCounts = new Map();
            const runtime = analyzeInitializerToken(
                token.childs[0], new Set(), new Set(), reads, counts);
            facts = { reads, runtime, specCounts: counts };
            initializerFactsCache.set(token, facts);
        }
        collectCounts(facts.specCounts);
        const deps = new Set([...facts.reads]
            .filter(read => transported.has(read)));
        deps.delete(key);
        if (deps.size > 0) dependencies.set(key, deps);
        initializer.push({ key, name: token.txt, deps, runtime: facts.runtime });
    }

    // Substitute plan. A variable definition carried into
    // the expansion program is executed by the simulator
    // there; an initializer that calls an asm macro or a
    // naked routine has no simulator body to run, and a
    // bare word captured by a Word parameter is quoted
    // data whose initializer must not run either when it
    // calls a user function. Those definitions only need
    // name and type in scope: a default declaration.
    const asmDefaults: ExpansionScopeCache["asmDefaults"] = [];
    const capturedDefaults: ExpansionScopeCache["capturedDefaults"] = new Map();
    const parameterIndices: number[] = [];
    for (let i = 0; i < completeCode.length; i++) {
        const token = completeCode[i];
        if (token.type !== "lit_word") continue;
        if (isParameter(token)) {
            parameterIndices.push(i);
            continue;
        }
        if (token.childs[0]?.type === "ref_block"
            || token.childs[0] === undefined) continue;
        const klass = initializerClass(token);
        const klassCached = initializerClassCache.get(token);
        if (klassCached !== undefined) collectCounts(klassCached.specCounts);
        if (klass.asmDependent) {
            asmDefaults.push({ index: i, token });
        } else if (klass.callsUserFunction) {
            let candidates = capturedDefaults.get(token.txt);
            if (candidates === undefined) {
                candidates = [];
                capturedDefaults.set(token.txt, candidates);
            }
            candidates.push({ index: i, token });
        }
    }

    // Parameters: a parameter whose name is already
    // defined by an earlier definition in the expansion
    // program gets no default declaration (redefinition
    // error, and the default is irrelevant because
    // captured/quoted arguments are not executed there).
    // A set_word is not a definition and must not
    // suppress the default: scopeFacts.definedNames
    // already excludes it. Reverse order, as the
    // substitution walked: a later parameter of the same
    // name takes the default, the earlier one splices.
    const definedNames = new Set(scopeFacts.definedNames);
    const parameters: ExpansionScopeCache["parameters"] = [];
    for (let j = parameterIndices.length - 1; j >= 0; j--) {
        const index = parameterIndices[j];
        const token = completeCode[index];
        const splice = definedNames.has(token.txt);
        if (!splice) definedNames.add(token.txt);
        parameters.push({ index, token, splice });
    }

    const cache: ExpansionScopeCache = {
        node,
        completeCode,
        transportedKeys: new Set(transported.keys()),
        scopeFacts,
        assignmentUnknown,
        initializer,
        dependencies,
        asmDefaults,
        capturedDefaults,
        parameters,
        specCounts,
        variants: new Map(),
    };
    expansionScopeCaches.set(node, cache);
    lastScopeNode = node;
    lastScopeCache = cache;
    lastScopeRoot = S.expansionScopeRoot;
    return { cache, extraAssignmentKeys };
}

// The default declaration replacing a definition in the
// expansion program, cached per definition token so
// completeCode token identity is stable for the
// expansion-scope trie.
function expansionDefaultDefinition(
    token: Token, vocabulary: Vocabulary, parameter: boolean,
): Token {
    let defaultDefinition = S.parameterDefaultCache.get(token);
    if (defaultDefinition === undefined) {
        const declareCode = parameter
            ? typeToDefaultValueCode(token.txt,
                getReturnTypeOfAWord(token.childs[0]))
            : (() => {
                const childType = getReturnTypeOfAWord(token.childs[0]);
                const type = childType !== undefined && childType !== "void"
                    ? childType : token.out;
                return type === "addr"
                    ? `'${token.txt} 0`
                    : typeToDefaultValueCode(token.txt, type!);
            })();
        const tokens = tokenizer(declareCode, token.loc.filename,
            vocabulary, token.txt.startsWith("__"));
        tokens.forEach(t => { t.loc = token.loc; });
        // Group the default declaration in a child of the
        // definition's context: a default that names a user
        // type ('arr array 0 Point) must resolve that type
        // where the definition was declared, or any macro
        // in the function body fails with unknown word
        // 'Point'. The child context keeps the synthetic
        // definition out of the definition's own context.
        const definition = groupSequence(token.loc.filename, tokens, vocabulary,
            token.context ? createNewContext(token.context) : undefined);
        groupByExpectedArityOutZero(definition.childs, vocabulary, [], false);
        definition.childs[0].context = token.context;
        defaultDefinition = definition.childs[0];
        S.parameterDefaultCache.set(token, defaultDefinition);
    }
    return defaultDefinition;
}

// Apply the substitute plan for one expansion: unknown
// entries in the order the uncached substitution
// inserted them (asm/captured defaults in completeCode
// order, then parameters in reverse order), and the
// substituted completeCode variant with its scope node,
// built once per captured-name set that hits.
function applyExpansionSubstitutePlan(
    cache: ExpansionScopeCache,
    capturedNames: Set<string>,
    unknown: Map<string, { name: string, reason: string }>,
    vocabulary: Vocabulary,
): { completeCode: Token[], scopeNode: ExpansionScopeNode } {
    const captured: Array<{ index: number, token: Token }> = [];
    const hitNames: string[] = [];
    for (const name of capturedNames) {
        const candidates = cache.capturedDefaults.get(name);
        if (candidates !== undefined) {
            hitNames.push(name);
            captured.push(...candidates);
        }
    }
    captured.sort((a, b) => a.index - b.index);

    let a = 0;
    let c = 0;
    while (a < cache.asmDefaults.length || c < captured.length) {
        const takeAsm = c >= captured.length
            || (a < cache.asmDefaults.length
                && cache.asmDefaults[a].index < captured[c].index);
        const entry = takeAsm ? cache.asmDefaults[a++] : captured[c++];
        unknown.set(definitionKey(entry.token), {
            name: entry.token.txt,
            reason: takeAsm
                ? "depends on target assembler and has no compile-time value"
                : "is only captured by name here, its value is not evaluated at compile time",
        });
    }
    for (const parameter of cache.parameters) {
        unknown.set(definitionKey(parameter.token), {
            name: parameter.token.txt, reason: "is a function parameter",
        });
    }

    const variantKey = hitNames.sort().join("\0");
    let variant = cache.variants.get(variantKey);
    if (variant === undefined) {
        const completeCode = [...cache.completeCode];
        for (const entry of cache.asmDefaults) {
            completeCode[entry.index] = expansionDefaultDefinition(
                entry.token, vocabulary, false);
        }
        for (const entry of captured) {
            completeCode[entry.index] = expansionDefaultDefinition(
                entry.token, vocabulary, false);
        }
        // Parameters are in reverse index order, so
        // splices do not shift the indices still to come.
        for (const parameter of cache.parameters) {
            if (parameter.splice) {
                completeCode.splice(parameter.index, 1);
            } else {
                completeCode[parameter.index] = expansionDefaultDefinition(
                    parameter.token, vocabulary, true);
            }
        }
        variant = {
            completeCode,
            scopeNode: expansionScopeNodeFor(completeCode),
        };
        cache.variants.set(variantKey, variant);
    }
    return variant;
}

function doMacro(vocabulary: Vocabulary, sequence: AST, macroCall: Token): AST {
    if (S.macroExpansionDepth > 0) return doMacroInner(vocabulary, sequence, macroCall);
    const start = performance.now();
    S.macroExpansionDepth++;
    beginOutermostExpansion(macroCall);
    try {
        return doMacroInner(vocabulary, sequence, macroCall);
    } finally {
        S.macroExpansionDepth--;
        const ms = performance.now() - start;
        S.macroExpansionMs += ms;
        endOutermostExpansion(ms);
    }
}

function doMacroInner(vocabulary: Vocabulary, sequence: AST, macroCall: Token): AST {

    // Scope cache for this exact definition prefix:
    // completeCode, scope facts, assignment/initializer
    // unknown facts and the substitute plan, computed
    // once and reused by every expansion against the
    // prefix (see ExpansionScopeCache). Appending a
    // definition is a child scope-trie node, a new cache
    // key: invalidation is exact by appended name, and
    // overload appends under an unchanged prefix are
    // caught by signature counts.
    const { cache: scopeCache, extraAssignmentKeys } =
        expansionScopeCacheFor(sequence);

    // Names captured by a Word parameter: their
    // definitions become default declarations in the
    // substitute plan below when the initializer calls
    // a user function.
    const capturedNames = new Set<string>();
    const macroDef = getWordDefinition(macroCall.context, macroCall.txt);

    // Unknown guard (see MacroUnknownGuard in ast.ts): the
    // fabricated values below are marked unknown, and
    // reading one while this call evaluates is an error.
    const unknown = new Map<string, { name: string, reason: string }>();
    // The guard mutates its transported map (a write in
    // the expansion program deletes the entry), so it
    // gets a copy of the cached entries.
    const transported = new Map(scopeCache.scopeFacts.transportedEntries);
    // Assignments already parsed: a transported definition
    // assigned anywhere in scope (a function body defined
    // above, a statement before the call) carries only its
    // initializer into the expansion, not its runtime value.
    for (const entry of scopeCache.assignmentUnknown) {
        unknown.set(entry.key, {
            name: entry.name,
            reason: "is assigned at runtime, so its compile-time value is only its initializer",
        });
    }
    // Assignments in statement tokens after the
    // definition prefix (acc: ... between expansions):
    // the partition carries their keys deduplicated in
    // first-occurrence order, extended by delta as
    // statements accumulate, so this loop is over
    // distinct assigned names, not accumulated tokens.
    for (const key of extraAssignmentKeys) {
        if (scopeCache.transportedKeys.has(key) && !unknown.has(key)) {
            unknown.set(key, {
                name: transported.get(key)!.name,
                reason: "is assigned at runtime, so its compile-time value is only its initializer",
            });
        }
    }

    // A transported definition whose initializer touches a
    // runtime value holds a fabricated value in the
    // expansion program, however pure it looks. Its
    // initializer's transported reads are the cached
    // dependencies for the deferred check; whether a dep
    // is already unknown is per-expansion state, applied
    // here in completeCode order as before.
    const dependencies = scopeCache.dependencies;
    for (const entry of scopeCache.initializer) {
        const runtime = entry.runtime
            || [...entry.deps].some(key => unknown.has(key));
        if (runtime && !unknown.has(entry.key)) {
            unknown.set(entry.key, {
                name: entry.name,
                reason: "is initialized from a runtime value, which has no compile-time value",
            });
        }
    }

    // Scalar arguments are checked statically for the two
    // shapes the dynamic guard cannot see: a parameter
    // shadowing a global (the expansion program reads the
    // global, the caller meant the parameter) and a
    // foreach binder (its synthetic definition is not
    // transported into the expansion program at all).
    // Capture parameters (Word / array Word) are exempt:
    // they travel unevaluated.
    const macroSignature = macroCall.functionSignature
        ?? (macroDef?.type === "function"
            ? findSuitableSignature(macroCall.childs, macroDef.signatures)
            : undefined);
    const paramNames: Array<string | undefined> = macroCall.childs.map(() => undefined);
    if (macroSignature !== undefined) {
        const declared = macroSignature.token.childs[0]?.childs
            .filter(isParameter).map(token => token.txt) ?? [];
        if (declared.length === macroCall.childs.length) {
            declared.forEach((name, i) => paramNames[i] = name);
        }
        const isCapture = (type: ValueType) => containsSyntaxType(type)
            || (type instanceof Array
                && (type[0] === "word"
                    || (type[0] === "array" && type[1] instanceof Array && type[1][0] === "word")));
        macroCall.childs.forEach((child, i) => {
            if (isCapture(macroSignature.ins[i])) return;
            const walk = (token: Token) => {
                if (token.type === "word_block" || token.type === "syntax_block"
                    || token.type === "ref_block") return;
                if (token.type === "word") {
                    const spec = getWordDefinition(token.context, token.txt);
                    if (spec?.type === "value"
                        && (isParameter(spec.token) || spec.token.childs.length === 0)) {
                        const param = paramNames[i] !== undefined
                            ? ` parameter '${paramNames[i]}'` : "";
                        const reason = isParameter(spec.token)
                            ? "is a function parameter"
                            : "is a foreach binder";
                        logError(macroCall.loc,
                            `'${macroCall.txt}'${param} needs a compile-time known value, but '${token.txt}' ${reason}`);
                        exit();
                    }
                }
                token.childs.forEach(walk);
            };
            walk(child);
        });
    }
    if (macroDef?.type === "function") {
        macroCall.childs.forEach((child, i) => {
            const isWordParam = macroDef.signatures.some(sig =>
                sig.ins.length === macroCall.childs.length
                && sig.ins[i] instanceof Array && sig.ins[i][0] === "word");
            if (!isWordParam) return;
            if (child.type === "word") capturedNames.add(child.txt);
            else if (child.type === "literal"
                && child.out instanceof Array && child.out[0] === "word") {
                capturedNames.add(child.txt);
            }
        });
    }
    const scopeVariant = applyExpansionSubstitutePlan(
        scopeCache, capturedNames, unknown, vocabulary);

    // --show-macro-expansion frame (see traceStep above).
    const traceParent = S.macroTraceStack.at(-1);
    const tracePendingDepth = macroCall.metadata?.expansionId === undefined
        ? undefined
        : S.macroTracePending.get(macroCall.metadata.expansionId);
    const traceDisplayName = S.definitionAliasRegistry.get(macroCall.txt)?.originalName
        ?? macroCall.txt;
    // The filters decide: an expansion prints in full
    // when a filter selects it (name, and signature
    // and/or call-site position when given). An expansion
    // of a named macro that no filter selects is
    // suppressed and counted for the end-of-parse
    // summary, and does not even print as a nested
    // summary: the user filtered it out on purpose.
    // The signature stored on the call at grouping time
    // can be stale for capture macros: either's condition
    // capture groups a comparison on a derived type
    // before the captures know they hold that type, and
    // stores the first compatible < (Byte, Byte), while
    // the expansion itself runs the derived overload.
    // By expansion time each captured child carries its
    // refined capture type in out, so the expansion's
    // signature is
    // the one matching those types exactly; only when no
    // signature matches exactly does the ordinary choice
    // stand.
    const traceSignature = S.showMacroExpansion.length === 0
        || macroDef?.type !== "function"
        ? macroSignature
        : macroDef.signatures.find(signature =>
            signature.ins.length === macroCall.childs.length
            && signature.ins.every((type, i) =>
                macroCall.childs[i].out !== undefined
                && areTypesEqual(type, macroCall.childs[i].out)))
            ?? findSuitableSignature(macroCall.childs, macroDef.signatures)
            ?? macroSignature;
    const traceMatched = S.showMacroExpansion.filter(filter =>
        macroTraceFilterMatches(filter, macroCall.txt, traceDisplayName,
            traceSignature?.ins, macroCall.loc));
    const traceNamed = traceMatched.length > 0;
    const traceNameMatched = S.showMacroExpansion.some(filter =>
        filter.name === macroCall.txt || filter.name === traceDisplayName);
    if (!traceNamed && traceNameMatched) {
        S.macroTraceSuppressed.set(traceDisplayName,
            (S.macroTraceSuppressed.get(traceDisplayName) ?? 0) + 1);
    }
    const traceSummary = !traceNamed && !traceNameMatched
        && (tracePendingDepth !== undefined
            || (traceParent !== undefined && traceParent.shown
                && traceParent.phase === "regroup"));
    const traceFrame: MacroTraceFrame | undefined = S.showMacroExpansion.length === 0 ? undefined : {
        name: macroCall.txt,
        depth: traceParent !== undefined ? traceParent.depth + 1
            : tracePendingDepth !== undefined ? tracePendingDepth + 1 : 0,
        shown: traceNamed || traceSummary,
        full: traceMatched.some(filter => filter.full),
        summary: traceSummary,
        phase: "build" as const,
        assignments: [] as Array<{ name: string, value: string }>,
    };
    if (traceFrame !== undefined) {
        S.macroTraceStack.push(traceFrame);
        if (traceFrame.shown && !traceFrame.summary) {
            const at = traceIndent(traceFrame.depth);
            const loc = macroCall.loc;
            console.log(at + "════════════════════════════════════════════════════════════");
            console.log(at + "macro " + traceDisplayName + " — espansione");
            console.log(at + "════════════════════════════════════════════════════════════");
            console.log("");
            traceStep(traceFrame.depth, "chiamata",
                at + "  " + loc.filename + ":" + loc.row + ":" + loc.col + "\n"
                + prettySequence([macroCall], at + "  "));
            const argLines = macroCall.childs.map((child, i) => {
                const name = paramNames[i] ?? ("arg" + (i + 1));
                const rendered = child.type === "word_block"
                    ? prettyFlat(child.childs, at + "    ")
                    : child.type === "syntax_block"
                        ? prettySequence(child.syntaxElements ?? child.childs, at + "    ")
                        : prettyToken(child, at + "    ");
                return traceInline(at + "  " + name + " = ", rendered)
                    ?? at + "  " + name + " =\n"
                    + (rendered.startsWith(at) ? rendered : at + "    " + rendered);
            });
            traceStep(traceFrame.depth, "argomenti come li riceve la macro",
                argLines.join("\n"));
            const signature = traceFrame.full && macroDef?.type === "function"
                ? macroCall.functionSignature
                    ?? findSuitableSignature(macroCall.childs, macroDef.signatures)
                : undefined;
            const body = signature?.token.childs[0];
            if (body !== undefined) {
                traceStep(traceFrame.depth,
                    "corpo (raggruppato: le macro nel corpo sono già espanse, es. = su String diventa streq in case)",
                    prettySequence(body.childs, at + "  "));
            }
        }
    }

    // Incremental expansion scope: the definitions in scope
    // are one persistent structure growing with the parser
    // (see ExpansionScopeNode). The template for this exact
    // scope prefix was built by appending definitions one at
    // a time, each grouped once; this expansion runs on
    // the template and restores it. The expansion id
    // is allocated before building, as before, so macro calls
    // nested inside a definition being appended expand after
    // their outer expansion.
    const expansionId = ++S.macroExpansionIndex;
    noteMacroExpansion();
    const astProgram = buildExpansionScopeTemplate(
        scopeVariant.scopeNode, scopeVariant.completeCode, vocabulary, macroCall.loc);
    astProgram.loc = macroCall.loc;
    registerDefinitionAliasPlaceholders(astProgram);

    // Captured/quoted arguments and word literals passed by the
    // caller carry source provenance into the expansion, so
    // error can point at the exact captured token.
    macroCall.childs.forEach(child => {
        if (child.type === "word_block") child.childs.forEach(element => markCapturedTokens(element, expansionId));
        else if (child.type === "syntax_block") {
            (child.syntaxElements ?? child.childs).forEach(element =>
                markCapturedTokens(element, expansionId));
        }
        else if (child.type === "literal" && child.out instanceof Array && child.out[0] === "word") markCapturedTokens(child, expansionId);
    });
    const newCall = cloneTokenTree(macroCall);
    // A definition-site alias call executes in the expansion
    // program under the original name: the alias entry lives
    // in the caller program's contexts, not in the fresh
    // expansion-program contexts.
    const callAlias = S.definitionAliasRegistry.get(macroCall.txt);
    if (callAlias !== undefined) {
        newCall.txt = callAlias.originalName;
        newCall.sourceTxt = callAlias.originalName;
    }
    const block = getLastTokenBlock(astProgram);
    assignTopContext(newCall, block.context!);
    newCall.childs.forEach(child => {
        if (child.type === "word_block" || child.type === "syntax_block") {
            assignExpansionContexts(child, block.context!);
        }
    });
    // The call was grouped in the caller program, where
    // its signature index is that program's overload
    // order; in the expansion scope the same overloads
    // may sit in another order (a union combination
    // instantiated here before a later overload was
    // appended), and the simulator reads the signature
    // slot by index. Resolve the call against the scope
    // spec, instantiating its union combination here.
    {
        const scopeDef = getWordDefinition(newCall.context, newCall.txt);
        if (scopeDef?.type === "function"
            && newCall.childs.length === scopeDef.arity) {
            const scopeSignature = findSuitableSignature(
                newCall.childs, scopeDef.signatures);
            if (scopeSignature !== undefined) {
                newCall.functionSignature = scopeSignature;
                newCall.ins = scopeSignature.ins;
            }
        }
    }
    typeCheck(newCall, vocabulary);
    // Instantiated combinations the call needs execute
    // with this expansion, then leave the shared template
    // exactly as they found it: the template is cloned
    // for descendant scopes, and a definition token that
    // is not part of the scope trie must not ride along.
    const insertedUnionDefinitions = flushUnionPendingDefinitions(astProgram);
    // Run on the shared template, restoring it afterwards:
    // the call append, unused-definition removal, link
    // building and simulator caches must not leak into the
    // next expansion with this scope. The incremental DCE
    // plan does all three over the live tree only; shapes
    // it does not model fall back to the historical
    // snapshot + checkForUnusedCode + buildLinks walk.
    const undoExpansion = prepareExpansionProgram(astProgram, block, newCall);
    const snapshot = undoExpansion === undefined
        ? snapshotExpansionProgram(astProgram) : undefined;
    let returned: MacroExpansionResult;
    try {
        if (undoExpansion === undefined) {
            block.childs.push(newCall);
            // Expansion program: dead initializers evaluate
            // only inside a definition body, never for the
            // template's transported top-level definitions
            // (see deadInitializerMustEvaluate).
            checkForUnusedCode(astProgram, false);
        }

        if (verboseLogging()) {
            console.log("------------------------");
            console.log(tokenToString(astProgram));
        }

        if (undoExpansion === undefined) buildLinks(astProgram, undefined);
        const unknownGuard: MacroUnknownGuard = {
            active: false, macroName: macroCall.txt,
            macroCallLoc: macroCall.loc, callToken: newCall,
            paramNames, currentParam: undefined, unknown, transported, dependencies,
        };
        const traceSignature = traceFrame?.shown && !traceFrame.summary
            && macroDef?.type === "function"
            ? macroCall.functionSignature
                ?? findSuitableSignature(macroCall.childs, macroDef.signatures)
            : undefined;
        const macroTrace = traceFrame?.shown && !traceFrame.summary
            && traceSignature !== undefined
            ? {
                paramNames: paramNames.filter((name): name is string => name !== undefined),
                onAssign: (name: string, value: string) => {
                    traceFrame.assignments.push({ name, value });
                },
            }
            : undefined;
        returned = sim(vocabulary, astProgram, true, undefined, false, false, true, expansionId, macroCall.loc, unknownGuard, macroTrace,
            buildSyntaxTemplate(vocabulary, sequence, expansionId,
                macroCall.functionSignature?.token.context
                ?? (macroDef?.type === "function"
                    ? macroDef.signatures[0]?.token.context : undefined),
                astProgram));
    } catch (e) {
        if (e instanceof MacroCompileError) {
            // The macro rejected its input: report at the
            // provenance location carried by the error (the
            // exact captured token, or the macro definition).
            logError(e.loc, e.message);
            exit();
        }
        throw e;
    } finally {
        if (undoExpansion !== undefined) undoExpansion();
        else restoreExpansionProgram(snapshot!);
        for (const inserted of insertedUnionDefinitions) {
            const index = inserted.parent.childs.indexOf(inserted.token);
            if (index >= 0) inserted.parent.childs.splice(index, 1);
        }
    }

    if (traceFrame !== undefined) {
        traceFrame.phase = "regroup";
        // Compact default: only the author's own locals.
        // Internal temporaries live under the reserved __
        // prefix (hygiene __h..._ok and friends); NAME:full
        // shows them too. Hygiene renames keep their own
        // section either way.
        const shownAssignments = traceFrame.full
            ? traceFrame.assignments
            : traceFrame.assignments.filter(a => !a.name.startsWith("__"));
        if (traceFrame.shown && !traceFrame.summary && shownAssignments.length > 0) {
            const at = traceIndent(traceFrame.depth);
            const steps = shownAssignments.map(assignment => {
                const valueTokens = tokenizer(
                    assignment.value, macroCall.loc.filename, vocabulary, true);
                const rendered = valueTokens.length > 1
                    ? prettyFlat(valueTokens, at + "    ")
                    : at + "    " + assignment.value;
                return traceInline(at + "  " + assignment.name + " := ", rendered)
                    ?? at + "  " + assignment.name + " :=\n" + rendered;
            });
            // A light horizontal rule between steps, so the
            // eye can scan and count them.
            traceStep(traceFrame.depth,
                "esecuzione del corpo, passo passo",
                steps.join("\n" + at + "  " + "─".repeat(36) + "\n"));
        }
    }

    // Expansion output as word+metadata (step 2): each
    // returned word is tokenised on its own and every token
    // inherits the provenance of the segment it came from,
    // so errors in the expansion point at true locations
    // (template at the macro definition, captured tokens at
    // the caller source, synthetic words at the call site)
    // and no macro_expanded_at_... pseudo-file exists. A
    // multi-token word is tokenised as one piece and its
    // tokens inherit that word's metadata.
    const flatTokens: AST = [];
    if (returned.kind === "syntax") {
        const marker = findSyntaxMarker(returned.token);
        if (marker !== undefined) {
            logError(marker.loc,
                `marker '${marker.txt}' was spliced into the generated code: a contextual marker is not code, the macro must interpret it instead of splicing it`);
            exit();
        }
        // Syntax return: the tree flattens to tokens
        // directly, provenance and contexts intact, with
        // no text round-trip. Hygiene, free-reference
        // resolution and regrouping below are the same as
        // for a quoted template.
        flatTokens.push(...flattenSyntaxTree(cloneSyntaxToken(returned.token)));
    }
    for (const word of returned.kind === "words" ? returned.words : []) {
        const pieceTokens = tokenizer(word.text, word.metadata.loc.filename, vocabulary, true);
        if (pieceTokens.length === 0 && word.metadata.groupId !== undefined) {
            // Splice of an empty array Word: an empty group,
            // a no-op as statement and a void type error in
            // expression position.
            flatTokens.push({
                type: "group", txt: "", sourceTxt: "", loc: word.metadata.loc,
                position: "prefix", priority: 150, ins: [], out: "void",
                expectedArity: 0, expectedArityOut: 0, childs: [],
                metadata: word.metadata,
            } as Token);
            continue;
        }
        const lines = word.text.split("\n");
        for (const token of pieceTokens) {
            let offset = token.loc.col - 1;
            for (let row = 1; row < token.loc.row; row++) offset += lines[row - 1].length + 1;
            // Provenance of the token name, not of leading
            // punctuation: in '{var} the quote is a template
            // chunk but the binder name carries the passed
            // word's provenance, and hygiene must see that.
            const nameAt = word.text.substring(offset, offset + token.sourceTxt.length).search(/[A-Za-z0-9_]/);
            if (nameAt > 0) offset += nameAt;
            const segment = word.metadata.segments?.find(seg => offset >= seg.start && offset < seg.end);
            const metadata = segment?.metadata ?? word.metadata;
            token.loc = metadata.loc;
            token.metadata = metadata;
            if (token.type === "asm" && metadata.asmIns !== undefined) {
                token.asmIns = metadata.asmIns;
            }
            flatTokens.push(token);
        }
    }
    validateNumericLiterals(flatTokens);
    // Structural splice (step 4): wrap each maximal run of
    // tokens carrying the same groupId in a transparent
    // group node. The group has no scope and no context of
    // its own; it only stops priority grouping from crossing
    // the splice boundary. Duplicating a splice duplicates
    // the group (each {name} occurrence materialised with a
    // fresh groupId).
    const tokens: AST = [];
    for (let i = 0; i < flatTokens.length; i++) {
        const groupId = flatTokens[i].metadata?.groupId;
        if (groupId === undefined || flatTokens[i].type === "group") {
            tokens.push(flatTokens[i]);
            continue;
        }
        const childs: AST = [];
        while (i < flatTokens.length && flatTokens[i].metadata?.groupId === groupId
            && flatTokens[i].type !== "group") {
            childs.push(flatTokens[i]);
            i++;
        }
        i--;
        const joinFlat = (pick: (t: Token) => string) => childs
            .map((t, k) => (k > 0 && t.type !== "arrow"
                && childs[k - 1].type !== "arrow" ? " " : "")
                + pick(t)).join("");
        tokens.push({
            type: "group", txt: joinFlat(t => t.txt),
            sourceTxt: joinFlat(t => t.sourceTxt),
            loc: childs[0].loc, position: "prefix", priority: 150,
            ins: [], expectedArity: 0, childs,
            metadata: { ...childs[0].metadata!, groupId },
        } as Token);
    }
    const traceNamesBefore: string[] = [];
    if (traceFrame?.shown && !traceFrame.summary) {
        const at = traceIndent(traceFrame.depth);
        traceStep(traceFrame.depth, "template ritornato dal corpo",
            prettyFlat(tokens, at + "  "));
        const collectNames = (token: Token) => {
            traceNamesBefore.push(token.txt);
            token.childs.forEach(collectNames);
        };
        tokens.forEach(collectNames);
    }
    // Hygiene phase 2: rename template binders (and their
    // template references) uniquely for this expansion.
    const freeReferences = renameTemplateBinders(tokens, expansionId);
    // Hygiene phase 3: free template references resolve in
    // the context where the macro was defined, not at the
    // call site. Each is renamed to a reserved alias
    // registered in the owning context of the definition
    // visible there (see definitionAliasRegistry), so caller
    // shadowing of the same name does not capture the
    // template, while captured (source) references keep
    // resolving at the call site. A free template reference
    // with no definition in the definition context is an
    // error: a dependency on the caller must be passed
    // explicitly (binder-explicit principle, no introduce).
    // Resolution happens at expansion time in the definition
    // context, so a definition added to that same context
    // after the macro definition but before the call (or an
    // overload added then) is the one seen; there is no
    // snapshot at definition time.
    if (freeReferences.length > 0) {
        const macroAlias = S.definitionAliasRegistry.get(macroCall.txt);
        let definitionContext: Context | undefined;
        if (macroAlias !== undefined) {
            definitionContext = macroAlias.ownerContext;
        } else {
            definitionContext = macroDefinitionContext(
                scopeCache.node, macroCall.txt)?.context
                ?? macroCall.context;
        }
        for (const token of freeReferences) {
            const name = token.txt;
            if (name.startsWith("__")) continue;
            // A declarative literal written in the template
            // resolves where the expansion lands, not
            // where the macro was written: when a pattern
            // registered at the call site claims the word,
            // it is not a free reference. When none does
            // and the word is not a plain name either, it
            // is the unknown word it would be written
            // there, reported at the call.
            if (getWordDefinition(macroCall.context, name)
                === undefined
                && literalMatchesInScope(
                    macroCall.context, token.sourceTxt)) {
                continue;
            }
            if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)
                && getWordDefinition(macroCall.context, name)
                    === undefined) {
                logError(macroCall.loc,
                    `unknown word '${token.sourceTxt}'`);
                exit();
            }
            let ownerContext: Context | undefined = definitionContext;
            while (ownerContext !== undefined
                && ownerContext.varsDefinition[name] === undefined) {
                ownerContext = ownerContext.parent;
            }
            if (ownerContext === undefined) {
                logError(token.loc, `macro '${macroCall.txt}': template reference '${name}' is not defined where the macro is defined; pass it explicitly from the call site`);
                exit();
            }
            const alias = definitionAliasName(ownerContext, name);
            if (ownerContext.varsDefinition[alias] === undefined) {
                cowVarsDefinition(ownerContext)[alias] = ownerContext.varsDefinition[name];
                S.definitionAliasRegistry.set(alias, { originalName: name, ownerContext });
                let aliases = S.contextAliasNames.get(ownerContext);
                if (aliases === undefined) {
                    aliases = new Set();
                    S.contextAliasNames.set(ownerContext, aliases);
                }
                aliases.add(alias);
            }
            token.txt = alias;
            token.sourceTxt = token.type === "set_word" ? alias + ":" : alias;
        }
    }
    if (verboseLogging()) {
        const callStr = (macroCall.txt + " " + macroCall.childs.map(t => tokenToString(t)).join(" ")).trim();
        const expandStr = tokens.map(token => tokenToString(token)).join(" ");
        console.log(`macro ${callStr} expanded as ${expandStr}`);
    }
    if (traceFrame?.shown && !traceFrame.summary) {
        const at = traceIndent(traceFrame.depth);
        const namesAfter: string[] = [];
        const collectNames = (token: Token) => {
            namesAfter.push(token.txt);
            token.childs.forEach(collectNames);
        };
        tokens.forEach(collectNames);
        const renames = new Map<string, string>();
        traceNamesBefore.forEach((before, i) => {
            const after = namesAfter[i];
            if (after !== undefined && after !== before) renames.set(before, after);
        });
        traceStep(traceFrame.depth, "rinomina hygiene",
            renames.size === 0
                ? at + "  (nessuna)"
                : [...renames.entries()]
                    .map(([before, after]) => at + "  " + before + "  →  " + after)
                    .join("\n"));
    }
    const ast = groupSequence(macroCall.loc.filename, tokens, vocabulary, macroCall.context);
    if (traceFrame !== undefined) {
        if (traceFrame.shown && traceFrame.summary) {
            // Unnamed nested expansion: name and final
            // expansion only, a few lines. Naming the macro
            // in the flag gives it the complete trace.
            const at = traceIndent(traceFrame.depth);
            const lines = prettyFlat(flattenTokens(ast.childs), at + "  ")
                .split("\n");
            const inline = lines.length === 1
                ? traceInline(at + "↳ macro " + traceDisplayName + " → ", lines[0])
                : undefined;
            if (inline !== undefined) {
                console.log(inline);
            } else {
                console.log(at + "↳ macro " + traceDisplayName + " →");
                console.log(lines.slice(0, 6).join("\n"));
            }
            if (lines.length > 6) {
                console.log(at + "  … (" + (lines.length - 6)
                    + " righe in più; nominala: --show-macro-expansion="
                    + traceDisplayName + ")");
            }
            if (inline === undefined) console.log("");
        } else if (traceFrame.shown) {
            const at = traceIndent(traceFrame.depth);
            traceStep(traceFrame.depth,
                "espansione finale, come viene spliciata nel programma",
                prettyFlat(flattenTokens(ast.childs), at + "  "));
        }
        if (traceFrame.shown) {
            S.macroTracePending.set(expansionId, traceFrame.depth);
        }
        S.macroTraceStack.pop();
    }
    // The expansion tokens were re-tokenised from text, so
    // the parse-time asm/naked marks are gone: re-derive
    // them on the grouped expansion, exactly as parse()
    // does on the source. This is what lets a macro
    // generate a whole naked definition (or an asm macro
    // or gotoxy-form definition) that reaches
    // registration in the same shape as a written one.
    prepareAsmClauses(ast);
    if (S.syntaxCaptureDepth > 0) {
        const markExpansionBlocks = (token: Token) => {
            if (token.type === "block") token.syntaxExpansion = true;
            token.childs.forEach(markExpansionBlocks);
        };
        ast.childs.forEach(markExpansionBlocks);
    }
    return ast.childs;
}

function flattenTokens(tokens: AST): AST {
    const ret: AST = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token === undefined) continue;
        const childs = token.childs;
        token.preGrouped = undefined;
        token.ins = token.type === "literal" ? token.ins : undefined;
        // token.ins = undefined;
        // A record is block-like: its childs are the field
        // definitions, already grouped. Flattening it as a leaf
        // would empty the record and scatter the fields into the
        // surrounding sequence, where checkForUnusedCode then
        // removes them as unused definitions (new Entity inside
        // a loop macro expansion lost every field this way).
        // Flattening inside instead restores the source form
        // ('pos 1024 'life 100 ...), which regroups as fields.
        if (token.type === "block" || token.type === "ref_block" || token.type === "prog" || token.type === "array_block" || token.type === "word_block" || token.type === "syntax_block" || token.type === "record") {
            token.childs = flattenTokens(token.childs);
            if (token.type === "syntax_block") {
                // The elements are flat again: snapshots
                // taken from the grouped form are stale and
                // regrouping re-derives them.
                token.syntaxElements = undefined;
                token.out = undefined;
            }
            ret.push(token);
        } else if (token.type === "group") {
            // A group is block-like for flattening (its childs
            // are a sequence), but it is not a scope: the node
            // itself is kept so the splice boundary survives
            // a macro-expansion rescan. A simBody group is
            // opaque: its childs are grouped statements
            // analysed at registration, not a flat sequence
            // to regroup (see groupByExpectedArityOutZero).
            if (!token.simBody) token.childs = flattenTokens(token.childs);
            ret.push(token);
        } else {
            token.childs = [];
            if (token.position === "infix") {
                ret.push(...flattenTokens([childs[0]]));
                ret.push(token);
                ret.push(...flattenTokens(childs.slice(1)));
            } else if (token.position === "postfix") {
                ret.push(...flattenTokens(childs));
                ret.push(token);
            } else {
                ret.push(token);
                ret.push(...flattenTokens(childs));
            }
        }
    }
    return ret;
};

type ReturnGroupFunctionToken = {
    macroExpansion: false;
    result: Token;
} | {
    macroExpansion: true;
    result: Token[];
}

// The type a macro expansion produces, when it can be
// proved without expanding the call: Bool for "=" and
// "and", void for print, Number for a user macro whose
// template root is "+". A deferred macro call in a
// Syntax capture reads this as its node tipo, so cond
// can reject [numero x] itself instead of leaving the
// error to either after the splice. Anything that
// depends on the captured code (either branches of
// different types, a spliced body, string-built code)
// stays "any": the type is then validated where the
// expansion regroups, exactly as before. The analysis
// is lazy and cached on the signature; it never runs
// the macro, so a captured node that is discarded does
// not execute anything.
const ANY_EXPANSION_TYPE = "any" as ValueType;

function producedTypeOfCapture(type: ValueType | undefined): ValueType {
    if (type === undefined) return ANY_EXPANSION_TYPE;
    if (Array.isArray(type)
        && (type[0] === "syntax" || type[0] === "word")) {
        return type[1] === "any" ? ANY_EXPANSION_TYPE : type[1];
    }
    if (Array.isArray(type) && type[0] === "array"
        && Array.isArray(type[1])
        && (type[1][0] === "word" || type[1][0] === "syntax")) {
        return type[1][1] === "any" ? ANY_EXPANSION_TYPE : type[1][1];
    }
    return type;
}

function combineExpansionTypes(types: ValueType[]): ValueType {
    const concrete = types.filter(type => type !== "never");
    if (concrete.length === 0) return "never";
    const first = concrete[0];
    if (first === ANY_EXPANSION_TYPE) return ANY_EXPANSION_TYPE;
    return concrete.every(type => areTypesEqual(type, first))
        ? first : ANY_EXPANSION_TYPE;
}

function macroExpansionOut(signature: FunctionSignature): ValueType {
    if (signature.expansionOut !== undefined) {
        return signature.expansionOut;
    }
    // Break recursion first: a macro whose template root
    // is a call to itself reads "any" for that call, and
    // a concrete base exit can still fix the result.
    signature.expansionOut = ANY_EXPANSION_TYPE;

    const declared = producedTypeOfCapture(signature.out);
    if (declared !== ANY_EXPANSION_TYPE) {
        signature.expansionOut = declared;
        return declared;
    }
    const refBlock = signature.token.childs
        .find(child => child.type === "ref_block");
    if (refBlock === undefined) return ANY_EXPANSION_TYPE;

    // Produced types of the parameters: a capture
    // parameter splices code producing its declared
    // type, a scalar parameter splices its own type.
    const env = new Map<string, ValueType>();
    for (const child of refBlock.childs) {
        if (isParameter(child)) {
            env.set(child.txt,
                producedTypeOfCapture(child.childs[0].out));
        }
    }

    // Local assignments in the macro body, so a result
    // accumulated in a variable (cond, fattm) reads the
    // type of the templates assigned to it.
    const assignments = new Map<string, Token[]>();
    const collectAssignments = (token: Token) => {
        if (token.type === "word_block"
            || (token.type === "ref_block" && token !== refBlock)) {
            return;
        }
        if (token.type === "lit_word" && !isParameter(token)
            && token.childs.length === 1
            && !isTypeToken(token.childs[0])) {
            const list = assignments.get(token.txt) ?? [];
            list.push(token.childs[0]);
            assignments.set(token.txt, list);
        }
        if (token.type === "set_word" && token.childs.length === 1) {
            const list = assignments.get(token.txt) ?? [];
            list.push(token.childs[0]);
            assignments.set(token.txt, list);
        }
        token.childs.forEach(collectAssignments);
    };
    refBlock.childs.forEach(collectAssignments);

    type TemplateItem = {
        tokens: Token[],
        kind: "single" | "block" | "word_block" | "ref_block",
        inner: Token[],
    };

    const isNumeric = (type: ValueType) =>
        ["byte", "sbyte", "number", "snumber", "long", "slong",
            "2long", "s2long"].includes(type as string);

    const wordType = (token: Token, depth: number,
        visiting: Set<string>): ValueType => {
        const known = env.get(token.txt);
        if (known !== undefined) return known;
        const assigned = assignments.get(token.txt);
        if (assigned !== undefined && !visiting.has(token.txt)) {
            visiting.add(token.txt);
            const result = combineExpansionTypes(assigned.map(
                expr => expressionType(expr, depth + 1, visiting)));
            visiting.delete(token.txt);
            return result;
        }
        const def = getWordDefinition(token.context, token.txt);
        if (def?.type === "value") return def.out;
        if (def?.type === "function") {
            return combineExpansionTypes(def.signatures.map(sig =>
                isMacroSignature(sig) && !sig.asmMacro
                    ? macroExpansionOut(sig)
                    : producedTypeOfCapture(sig.out)));
        }
        return ANY_EXPANSION_TYPE;
    };

    const rootType = (token: Token, left: ValueType,
        right: ValueType, depth: number,
        visiting: Set<string>): ValueType => {
        if (["+", "-", "*", "/", "%"].includes(token.txt)) {
            return isNumeric(left) && isNumeric(right)
                ? promoteNumeric(left, right) : ANY_EXPANSION_TYPE;
        }
        if (["band", "bor", "bxor", "shl", "shr"].includes(token.txt)) {
            return isNumeric(left) && areTypesEqual(left, right)
                ? left : ANY_EXPANSION_TYPE;
        }
        if (["<", "<=", "=", ">", ">=", "and", "or",
            "__lt", "__lteq", "__eq", "__gt", "__gteq",
            "__and", "__or"].includes(token.txt)) {
            return "bool";
        }
        if (token.txt === "__prin") return "void";
        if (token.type.startsWith("cast_") && token.out !== undefined) {
            return token.out;
        }
        if (token.type === "word") {
            return wordType(token, depth, visiting);
        }
        if (token.out !== undefined
            && producedTypeOfCapture(token.out) !== ANY_EXPANSION_TYPE) {
            return producedTypeOfCapture(token.out);
        }
        return ANY_EXPANSION_TYPE;
    };

    const expressionType = (token: Token, depth: number,
        visiting: Set<string>): ValueType => {
        if (depth > 16) return ANY_EXPANSION_TYPE;
        switch (token.type) {
            case "word_block":
                return templateSequenceType(token.childs, new Map(env),
                    depth + 1, visiting);
            case "cast_syntax": {
                const produced = producedTypeOfCapture(token.out);
                return produced !== ANY_EXPANSION_TYPE ? produced
                    : token.childs[0] === undefined
                        ? ANY_EXPANSION_TYPE
                        : expressionType(token.childs[0], depth + 1, visiting);
            }
            case "block":
            case "group": {
                const last = token.childs.at(-1);
                return last === undefined ? "void"
                    : expressionType(last, depth + 1, visiting);
            }
            case "either":
                return combineExpansionTypes([
                    expressionType(token.childs[1], depth + 1, visiting),
                    expressionType(token.childs[2], depth + 1, visiting),
                ]);
            case "if":
            case "while":
                return "void";
            case "return":
                return token.childs[0] === undefined ? "void"
                    : expressionType(token.childs[0], depth + 1, visiting);
            case "lit_word":
            case "set_word":
                return "void";
            case "word":
                if (token.txt === "either" || token.txt === "__either") {
                    if (token.childs.length === 3) {
                        return combineExpansionTypes([
                            expressionType(token.childs[1], depth + 1, visiting),
                            expressionType(token.childs[2], depth + 1, visiting),
                        ]);
                    }
                    return ANY_EXPANSION_TYPE;
                }
                return wordType(token, depth, visiting);
            case "literal":
                return token.out ?? ANY_EXPANSION_TYPE;
            default: {
                const left = token.childs[0] === undefined
                    ? ANY_EXPANSION_TYPE
                    : expressionType(token.childs[0], depth + 1, visiting);
                const right = token.childs[1] === undefined
                    ? ANY_EXPANSION_TYPE
                    : expressionType(token.childs[1], depth + 1, visiting);
                return rootType(token, left, right, depth, visiting);
            }
        }
    };

    const topLevelItems = (tokens: Token[]): TemplateItem[] => {
        const items: TemplateItem[] = [];
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            if (token.type === "open_brackets"
                || token.type === "open_lit_brackets"
                || token.type === "open_ref_brackets") {
                let depth = 1;
                let j = i + 1;
                while (j < tokens.length && depth > 0) {
                    if (tokens[j].type.startsWith("open_")) depth++;
                    else if (tokens[j].type === "close_brackets") depth--;
                    j++;
                }
                items.push({
                    tokens: tokens.slice(i, j),
                    kind: token.type === "open_lit_brackets" ? "word_block"
                        : token.type === "open_ref_brackets" ? "ref_block"
                        : "block",
                    inner: tokens.slice(i + 1, j - 1),
                });
                i = j - 1;
            } else if (token.type === "block" || token.type === "word_block"
                || token.type === "ref_block") {
                items.push({
                    tokens: [token],
                    kind: token.type,
                    inner: token.childs,
                });
            } else {
                items.push({ tokens: [token], kind: "single", inner: [] });
            }
        }
        return items;
    };

    const itemType = (item: TemplateItem, localEnv: Map<string, ValueType>,
        depth: number, visiting: Set<string>): ValueType => {
        if (item.kind === "block") {
            return templateSequenceType(item.inner, new Map(localEnv),
                depth + 1, visiting);
        }
        if (item.kind !== "single") return ANY_EXPANSION_TYPE;
        const token = item.tokens[0];
        const splice = token.txt.match(/^'?\{([A-Za-z_][A-Za-z0-9_-]*)\}:?$/)
            ?? token.txt.match(/^'\{([A-Za-z_][A-Za-z0-9_-]*)\}'$/);
        if (splice !== null) {
            const known = localEnv.get(splice[1]) ?? env.get(splice[1]);
            if (known !== undefined) return known;
            const assigned = assignments.get(splice[1]);
            if (assigned !== undefined && !visiting.has(splice[1])) {
                visiting.add(splice[1]);
                const result = combineExpansionTypes(assigned.map(
                    expr => expressionType(expr, depth + 1, visiting)));
                visiting.delete(splice[1]);
                return result;
            }
            return ANY_EXPANSION_TYPE;
        }
        if (token.type === "word") return wordType(token, depth, visiting);
        if (token.type === "literal") {
            return token.out ?? ANY_EXPANSION_TYPE;
        }
        return rootType(token, ANY_EXPANSION_TYPE, ANY_EXPANSION_TYPE,
            depth, visiting);
    };

    const itemArity = (item: TemplateItem): { ins: number, out: number } => {
        if (item.kind !== "single") return { ins: 0, out: 1 };
        const token = item.tokens[0];
        if (token.type === "lit_word" || token.type === "set_word") {
            return { ins: 1, out: 0 };
        }
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function") {
                const produced = combineExpansionTypes(def.signatures.map(sig =>
                    isMacroSignature(sig) && !sig.asmMacro
                        ? macroExpansionOut(sig)
                        : producedTypeOfCapture(sig.out)));
                return {
                    ins: def.arity,
                    out: produced === "void" ? 0 : 1,
                };
            }
            return { ins: 0, out: 1 };
        }
        return {
            ins: token.expectedArity ?? 0,
            out: token.expectedArityOut ?? 1,
        };
    };

    const templateSequenceType = (tokens: Token[],
        localEnv: Map<string, ValueType>, depth: number,
        visiting: Set<string>): ValueType => {
        if (depth > 16 || tokens.length === 0) {
            return tokens.length === 0 ? "void" : ANY_EXPANSION_TYPE;
        }
        const items = topLevelItems(tokens);

        // Statement segmentation by arity balance, the
        // same balance grouping uses: a template with
        // several statements produces the type of its
        // last one, and a declaration binds its name for
        // the statements after it ('ok either ... ok).
        let childLeft = 0;
        let starting = true;
        for (let i = 0; i < items.length - 1; i++) {
            const { ins, out } = itemArity(items[i]);
            childLeft += ins - (starting && ins > 0 ? 0 : out);
            const token = items[i].tokens[0];
            const def = token.type === "word"
                ? getWordDefinition(token.context, token.txt) : undefined;
            const position = def?.type === "function" ? def.position
                : token.position ?? "prefix";
            if (position === "prefix" && ins > 0) {
                childLeft = Math.max(childLeft, ins);
            } else if (position === "infix" && ins > 1) {
                childLeft = Math.max(childLeft, ins - 1);
            }
            const next = items[i + 1].tokens[0];
            const nextDef = next.type === "word"
                ? getWordDefinition(next.context, next.txt) : undefined;
            const nextPosition = nextDef?.type === "function"
                ? nextDef.position : next.position ?? "prefix";
            if (childLeft <= 0 && !starting
                && nextPosition !== "infix" && nextPosition !== "postfix") {
                const head = items[0].tokens[0];
                if (items[0].kind === "single"
                    && (head.type === "lit_word" || head.type === "set_word")) {
                    localEnv.set(head.txt, templateSequenceType(
                        items.slice(1, i + 1).flatMap(item => item.tokens),
                        localEnv, depth + 1, visiting));
                }
                return templateSequenceType(
                    items.slice(i + 1).flatMap(item => item.tokens),
                    localEnv, depth + 1, visiting);
            }
            starting = false;
        }

        if (items.length === 1) {
            return itemType(items[0], localEnv, depth, visiting);
        }

        // Infix/postfix root: the lowest priority operator
        // spanning the sequence (and below =, + below =).
        let rootIndex = -1;
        let rootPriority = Infinity;
        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            if (item.kind !== "single") continue;
            const token = item.tokens[0];
            const def = token.type === "word"
                ? getWordDefinition(token.context, token.txt) : undefined;
            const position = def?.type === "function" ? def.position
                : token.position;
            if (position !== "infix" && position !== "postfix") continue;
            const priority = def?.type === "function" ? def.priority
                : token.priority ?? 10;
            if (priority <= rootPriority) {
                rootPriority = priority;
                rootIndex = i;
            }
        }
        if (rootIndex >= 0) {
            const left = rootIndex === 0 ? ANY_EXPANSION_TYPE
                : templateSequenceType(
                    items.slice(0, rootIndex).flatMap(item => item.tokens),
                    localEnv, depth + 1, visiting);
            const right = rootIndex === items.length - 1
                ? ANY_EXPANSION_TYPE
                : templateSequenceType(
                    items.slice(rootIndex + 1).flatMap(item => item.tokens),
                    localEnv, depth + 1, visiting);
            return rootType(items[rootIndex].tokens[0], left, right,
                depth, visiting);
        }

        // Prefix call spanning the sequence.
        const head = items[0].tokens[0];
        if (items[0].kind === "single"
            && (head.txt === "either" || head.txt === "__either")
            && items.length >= 4) {
            return combineExpansionTypes([
                itemType(items[2], localEnv, depth, visiting),
                itemType(items[3], localEnv, depth, visiting),
            ]);
        }
        if (items[0].kind === "single"
            && (head.type === "lit_word" || head.type === "set_word")) {
            return "void";
        }
        if (items[0].kind === "single" && head.txt === "__prin") {
            return "void";
        }
        if (items[0].kind === "single" && head.type === "word") {
            return wordType(head, depth, visiting);
        }
        return itemType(items.at(-1)!, localEnv, depth, visiting);
    };

    const exits: Token[] = [];
    const collectReturns = (token: Token) => {
        if (token.type === "word_block"
            || (token.type === "ref_block" && token !== refBlock)) {
            return;
        }
        if (token.type === "return") exits.push(token);
        token.childs.forEach(collectReturns);
    };
    refBlock.childs.forEach(collectReturns);
    const last = refBlock.childs.filter(child =>
        child.type !== "inline" && child.type !== "noinline"
        && child.type !== "infix" && child.type !== "postfix"
        && child.type !== "prefix" && child.type !== "priority"
        && !isParameter(child)).at(-1);
    if (last !== undefined && last.type !== "return") exits.push(last);
    if (exits.length === 0) return ANY_EXPANSION_TYPE;

    const result = combineExpansionTypes(exits.map(
        exit => expressionType(exit, 0, new Set())));
    signature.expansionOut = result;
    return result;
}

// Prepare one Syntax capture argument for doMacro: the
// argument block grouped into elements in the caller
// context, cloned into immutable snapshots. Grouping
// normally already happened at the parameter slot (see
// groupByExpectedArityOutZero); a capture nested inside a
// captured body or a template groups here instead, when
// the inner macro expands after the splice. Macro calls
// defer at element level exactly as inside a block
// element, so the snapshot is the call as written.
function prepareSyntaxCapture(child: Token, sequence: AST, single: boolean, binderNames: string[] = []): Token {
    // References to a Syntax Word binder of the receiving
    // macro, inside captured code, resolve where the code
    // lands (the template declaring the binder), not in
    // the caller context: mark them by name, known outer
    // variable or not, so the splice can rebind them.
    const markBinderReferences = (token: Token) => {
        if (binderNames.includes(token.txt)
            && getWordDefinition(token.context, token.txt) === undefined
            && (token.type === "word" || token.type === "set_word"
                || (token.type === "literal"
                    && token.out instanceof Array
                    && token.out[0] === "word"))) {
            token.syntaxBinderReference = true;
        }
        token.childs.forEach(markBinderReferences);
        token.syntaxElements?.forEach(markBinderReferences);
    };
    // An unknown name grouped inside the capture became a
    // binder-reference placeholder, on the chance the
    // receiving macro declares it around the captured
    // code. Now the binder names are known: a placeholder
    // that is not one of them, and does not sit inside a
    // nested capture or a deferred macro call (whose own
    // binders are not known yet and whose prepare will
    // validate it when it expands), is simply an unknown
    // word where written -- foo with an argument, els
    // inside an expression -- even if the macro would
    // have discarded the captured code.
    const validateBinderReferences = (token: Token, root = true) => {
        if (!root && (token.type === "syntax_block"
            || token.deferredMacro)) return;
        // A macro taking a Syntax Word binder may define
        // names around the captured code (def defines the
        // binder itself, and its body may refer to a name
        // defined after the def but before the use): an
        // unknown name there is deferred to where the
        // code lands, and errors there if still unknown.
        if (binderNames.length === 0
            && token.syntaxBinderReference
            && !binderNames.includes(token.txt)) {
            logError(token.loc, `unknown word '${token.txt}'`);
            exit();
        }
        token.childs.forEach(child =>
            validateBinderReferences(child, false));
        token.syntaxElements?.forEach(element =>
            validateBinderReferences(element, false));
    };
    const vocabulary = S.vocabulary;
    let block = child;
    if (block.type === "word_block") {
        // Quoted form '[ ... ]: the flat contents first
        // regain their bracket structure, then group as
        // elements in the enclosing caller context.
        const grouped = groupSequence(block.loc.filename, block.childs,
            vocabulary, block.context);
        block = {
            ...block,
            type: "syntax_block",
            sourceTxt: "[",
            childs: grouped.childs,
            syntaxElements: undefined,
            out: undefined,
        };
    } else if (block.type === "block") {
        block = { ...block, type: "syntax_block", syntaxElements: undefined };
    }
    if (block.type !== "syntax_block") {
        // Plain Syntax parameter: one grouped expression.
        // A bare variable or call sliced as one token has
        // no out yet (element grouping is what sets it in
        // the array form): fill it from the definition, so
        // tipo reads the produced type, not any.
        markBinderReferences(child);
        validateBinderReferences(child);
        const snapshot = cloneSyntaxToken(child);
        if (snapshot.out === undefined && snapshot.type === "word") {
            const def = getWordDefinition(snapshot.context, snapshot.txt);
            if (def?.type === "value") snapshot.out = def.out;
            else if (def?.type === "function") {
                snapshot.out = findSuitableSignature(
                    snapshot.childs, def.signatures)?.out;
            }
        }
        return {
            type: "syntax_block",
            txt: "",
            sourceTxt: "[",
            loc: child.loc,
            context: child.context,
            childs: [child],
            syntaxElements: [snapshot],
            syntaxSingle: true,
            ins: [],
            out: ["syntax", "any"],
            expectedArity: 0,
            expectedArityOut: 1,
            position: "prefix",
            priority: vocabulary["syntax_block"].priority,
        } as Token;
    }
    let recapture = false;
    if (block.syntaxElements !== undefined && block.context !== undefined) {
        // This capture was already prepared once and the
        // token was cloned into a new expansion (cond
        // inside foreach-field, regrouped per field): the
        // grouped elements still resolve their free names
        // in the previous expansion's context, where the
        // binder definitions are gone or stale. Flatten
        // fresh copies, reparented to the current caller
        // context, and capture them again here.
        const first = block.childs[0];
        const originalContext = first === undefined ? undefined
            : first.type === "block" || first.type === "ref_block"
                || first.type === "record"
                ? first.context?.parent : first.context;
        const replace = originalContext !== undefined
            && originalContext !== block.context
            ? { from: originalContext, to: block.context } : undefined;
        block.childs = flattenTokens(
            block.childs.map(element => cloneSyntaxToken(element, replace)));
        block.syntaxElements = undefined;
        recapture = true;
    }
    // A quoted capture '[ ... ] has no block scope of its
    // own: its tokens carry the caller context, unlike an
    // unquoted [ ... ], whose tokens carry the block's
    // child context. Grouping the quoted form in the
    // caller context registers the binder placeholder
    // (and any definition the body writes) there, where
    // it outlives the capture: a later foreach reusing
    // the binder name then keeps the placeholder alive
    // as a caller variable, and a reference after the
    // macro call resolves to it instead of being unknown.
    // Give the quoted form the same capture-owned child
    // context the unquoted form already has, so the two
    // forms differ only in spelling. A block whose
    // context already belongs to it (unquoted, or a
    // capture prepared before) keeps that context.
    const callerContext = block.context;
    const ownsContext = callerContext !== undefined
        && (callerContext.element === block
            || callerContext.element?.childs === block.childs);
    if (callerContext !== undefined && !ownsContext) {
        const captureContext = createNewContext(callerContext);
        captureContext.element = block;
        const reparent = (token: Token) => {
            // A spliced subtree resolves where it was
            // written, not in this capture.
            if (token.syntaxSplice || token.flatSplice) return;
            if (token.context === callerContext) {
                token.context = captureContext;
            } else if (token.context?.parent === callerContext
                && token.context.element === token) {
                token.context.parent = captureContext;
            }
            if (token.metadata?.scope === callerContext) {
                token.metadata = { ...token.metadata, scope: captureContext };
            }
            token.childs.forEach(reparent);
            token.syntaxElements?.forEach(reparent);
        };
        block.childs.forEach(reparent);
        block.context = captureContext;
    }
    const grouped = !recapture && block.childs.every(element =>
        element.out !== undefined
        && element.type !== "open_brackets"
        && element.type !== "close_brackets"
        && element.type !== "open_lit_brackets");
    if (!grouped) {
        // Declare the receiving macro's Syntax Word
        // binders in the capture context, so body
        // references typecheck as the binder (Number:
        // the loop index; a binder of another type is
        // validated where the expansion regroups).
        // Shadowing an outer variable of the same name
        // is the point: the body reads the binder.
        for (const name of binderNames) {
            const ctx = block.context ?? block.childs[0]?.context;
            if (ctx !== undefined && ctx.varsDefinition[name] === undefined) {
                cowVarsDefinition(ctx)[name] = {
                    type: "value",
                    // The placeholder's own name token, not
                    // the capture block: the block's txt is
                    // the whole body text, which must never
                    // become a variable name (an asm label
                    // built from it is garbage).
                    token: {
                        type: "lit_word",
                        txt: name,
                        sourceTxt: "'" + name,
                        loc: block.loc,
                        context: ctx,
                        childs: [],
                        ins: [],
                        out: "number",
                        position: "prefix",
                        priority: 1000,
                    } as Token,
                    internalType: "number",
                    out: "number",
                    address: 0,
                    priority: 1000,
                    reference: [],
                    global: false,
                };
            }
        }
        S.deferMacroExpansion++;
        S.syntaxCaptureDepth++;
        try {
            groupByExpectedArityOutZero(block.childs, vocabulary, sequence, true,
                !single, true);
        } finally {
            S.syntaxCaptureDepth--;
            S.deferMacroExpansion--;
        }
    }
    block.syntaxSingle = single || undefined;
    block.childs.forEach(element => validateBinderReferences(element));
    block.childs.forEach(markBinderReferences);
    block.syntaxElements = block.childs.map(element => {
        const snapshot = cloneSyntaxToken(element);
        // An element-level macro expands during capture
        // (x = 1 arrives as __eq), and its head token
        // carries the library position of the template
        // that produced it. The element as written sits
        // where its first caller token sits: that is the
        // position error nodo must report.
        if (snapshot.loc?.filename !== block.loc?.filename) {
            let first: Token["loc"] | undefined = undefined;
            const walk = (token: Token) => {
                if (token.loc?.filename === block.loc?.filename
                    && (first === undefined
                        || token.loc.row < first.row
                        || (token.loc.row === first.row
                            && token.loc.col < first.col))) {
                    first = token.loc;
                }
                token.childs.forEach(walk);
            };
            walk(snapshot);
            if (first !== undefined) snapshot.loc = first;
        }
        return snapshot;
    });
    block.ins = [];
    block.expectedArity = 0;
    block.expectedArityOut = 1;
    block.out = single ? ["syntax", "any"] : ["array", ["syntax", "any"]];
    block.position = "prefix";
    block.priority = vocabulary["syntax_block"].priority;
    return block;
}

function changeMacroTokensBasedBySign(functionCall: Token, funcDef: VarDefinitionFunction, sequence: AST = []): FunctionSignature {

    const signature = findSuitableSignature(functionCall.childs, funcDef.signatures);
    if (signature === undefined) {
        const strSignatures = funcDef.signatures.map(
            signature => "    " + functionCall.txt + "(" + signatureDisplayIns(signature).join(", ") + ")"
        ).join("\n");

        const actualSignature = functionCall.txt + "(" + functionCall.childs.map(child => humanReadableType(givenTypeOfAWord(child))).join(", ") + ")";
        logError(functionCall.loc, `the word '${functionCall.txt}' expects one of the following signatures:\n${strSignatures}\nbut it was given:\n    ${actualSignature}`);
        exit();
    }

    const currentParameters = signature.ins;
    // A Syntax Word argument grouped as an ordinary
    // reference (a nested loop binder inside a captured
    // body, where the slot coercion did not run) is
    // still a name by position: convert it to the
    // lit-word binder node before capturing.
    for (let i = 0; i < currentParameters.length; i++) {
        const t = currentParameters[i];
        const child = functionCall.childs[i];
        if (t instanceof Array && t[0] === "syntax"
            && t[1] instanceof Array && t[1][0] === "word" && t[1][1] === "any"
            && (child.type === "word"
                || (child.type === "literal"
                    && child.sourceTxt?.startsWith("'")))) {
            child.type = "literal";
            child.sourceTxt = `'${child.txt}'`;
            child.out = ["word", "any"];
            child.ins = [];
            child.expectedArity = 0;
            child.expectedArityOut = 1;
            child.childs = [];
            child.syntaxBinder = true;
        }
    }
    const binderNames = functionCall.childs
        .filter(child => child.syntaxBinder)
        .map(child => child.txt);

    // modify any word in literal and any block in word block
    for (let i = 0; i < currentParameters.length; i++) {
        const currentSignatureType = currentParameters[i];
        const child = functionCall.childs[i];
        const childOuputType = getReturnTypeOfAWord(child);

        if (currentSignatureType instanceof Array) {
            const [sign1, sign2] = currentSignatureType;
            if (isArraySyntaxType(currentSignatureType)
                && (child.type === "syntax_block" || child.type === "block"
                    || child.type === "word_block"
                    || !areTypesEqual(currentSignatureType, childOuputType))) {
                functionCall.childs[i] = prepareSyntaxCapture(child, sequence, false, binderNames);
            } else if (isSyntaxType(currentSignatureType)
                && (child.type === "syntax_block"
                    // A deferred macro call carries Syntax
                    // any as the unknown-expansion
                    // placeholder, not as a Syntax value:
                    // it is still code to capture, unlike a
                    // helper call returning a Syntax value.
                    || isUnknownExpansionType(child)
                    || !areTypesEqual(currentSignatureType, childOuputType))) {
                functionCall.childs[i] = prepareSyntaxCapture(child, sequence, true, binderNames);
            } else if (sign1 === "array" && sign2 instanceof Array && sign2[0] === "word" && sign2[1] !== "any"
                && !areTypesEqual(currentSignatureType, childOuputType)) {
                // Expression capture (see findSuitableSignature):
                // wrap the unevaluated expression in a word_block
                // so the macro receives it as an array of words
                // and splices it with {param}; it is not executed
                // in the expansion program. Tokens are flattened
                // so the macro can also inspect them one by one.
                if (child.type === "word_block") {
                    // already quoted: '[expr]
                    child.out = currentSignatureType;
                } else if (isABlock(child)) {
                    // cloneTokenTree, not structuredClone: tokens now
                    // carry metadata whose scope references whole
                    // context graphs, and structuredClone would
                    // drag (and blow up) that graph. Contexts are
                    // rebuilt by doMacro for captured tokens.
                    child.childs = flattenTokens(child.childs.map(cloneTokenTree));
                    child.type = "word_block";
                    child.out = currentSignatureType;
                } else {
                    functionCall.childs[i] = {
                        type: "word_block",
                        txt: "",
                        sourceTxt: "'[",
                        loc: child.loc,
                        context: child.context,
                        childs: flattenTokens([cloneTokenTree(child)]),
                        out: currentSignatureType,
                        position: "prefix",
                    } as Token;
                }
            } else if (isABlock(child)) {
                if (areTypesEqual(currentSignatureType, ["array", ["word", "any"]])) {
                    // A block that arrives already grouped (a
                    // Syntax splice, or a template block around
                    // one: cond's either branches) must flatten
                    // to words first, or the word_block would
                    // materialise only the head word of each
                    // grouped statement and lose its children.
                    if (child.syntaxSplice
                        || child.childs.some(c => c.syntaxSplice || c.deferredMacro)) {
                        child.childs = flattenTokens(
                            child.childs.map(cloneTokenTree));
                    }
                    functionCall.childs[i].type = "word_block";
                }
            } else {
                if (sign1 === "word" && (sign2 === "any" || areTypesEqual(sign2, childOuputType))) {
                    if (child.childs.length > 0 && child.type !== "literal") {
                        // A complex captured expression (a macro
                        // call, an operator tree) must travel as
                        // flattened words with a splice group
                        // boundary, like an array Word capture:
                        // as a single literal word its structure
                        // is lost and regrouping the expansion
                        // rebinds its operators (print twice
                        // g 3 + 4 doubled the wrong sum). The
                        // produced type is stamped on the
                        // word_block so a signature error can
                        // name it (givenTypeOfAWord); matching
                        // still reads a word_block as array
                        // Word any, so nothing is accepted or
                        // refused differently.
                        functionCall.childs[i] = {
                            type: "word_block",
                            txt: "",
                            sourceTxt: "'[",
                            loc: child.loc,
                            context: child.context,
                            childs: (() => {
                                // Bracket every complex subexpression:
                                // flattening g 7 + g 7 to bare words
                                // regroups as g [7 + g 7], because a
                                // prefix call grabs a whole following
                                // expression. Brackets keep the AST
                                // the caller wrote.
                                const bracket = (txt: string): Token => ({
                                    type: txt === "[" ? "open_brackets" : "close_brackets",
                                    txt, sourceTxt: txt, loc: child.loc,
                                    context: child.context, childs: [],
                                } as Token);
                                const walk = (token: Token): AST => {
                                    if (token.childs.length === 0 || token.type === "literal" || isABlock(token) || token.type === "group") {
                                        return flattenTokens([cloneTokenTree(token)]);
                                    }
                                    const parts: AST = [];
                                    const pushChild = (c: Token) => {
                                        if (c.childs.length > 0 && c.type !== "literal" && !isABlock(c)) {
                                            parts.push(bracket("["), ...walk(c), bracket("]"));
                                        } else {
                                            parts.push(...walk(c));
                                        }
                                    };
                                    const self = cloneTokenTree(token);
                                    self.childs = [];
                                    if (token.position === "infix" && token.childs.length >= 2) {
                                        pushChild(token.childs[0]);
                                        parts.push(self);
                                        token.childs.slice(1).forEach(pushChild);
                                    } else if (token.position === "postfix" && token.childs.length >= 1) {
                                        token.childs.forEach(pushChild);
                                        parts.push(self);
                                    } else {
                                        parts.push(self);
                                        token.childs.forEach(pushChild);
                                    }
                                    return parts;
                                };
                                return walk(child);
                            })(),
                            out: ["array", ["word", childOuputType]],
                            position: "prefix",
                        } as Token;
                    } else {
                        functionCall.childs[i].type = "literal";
                        functionCall.childs[i].out = ["word", childOuputType];
                    }
                }
            }
        }


    }

    return signature;
}

// The quoted body of an asm macro, in either shape it
// reaches registration: grouped (asm + code block) or
// still flat inside the word_block (asm, open bracket,
// string literals, close bracket), which is how a
// definition body is stored before its quoted block is
// ever grouped. Returns the asm token, the code lines
// and a code token holding those lines.
function asmMacroBody(wordBlock: Token): { asmToken: Token, codeLines: string[], codeToken: Token } | undefined {
    const asmToken = wordBlock.childs[0];
    if (asmToken?.type !== "asm") return undefined;
    const codeToken = wordBlock.childs[1];
    if (wordBlock.childs.length === 2 && codeToken !== undefined
        && (codeToken.type === "array_block" || codeToken.type === "block" || codeToken.type === "literal")) {
        const codeLines = codeToken.type === "literal"
            ? [codeToken.txt]
            : codeToken.childs.map(line => line.txt);
        return { asmToken, codeLines, codeToken };
    }
    if (codeToken?.type === "open_brackets"
        && wordBlock.childs.at(-1)?.type === "close_brackets"
        && wordBlock.childs.slice(2, -1).every(line => line.type === "literal")) {
        const lines = wordBlock.childs.slice(2, -1);
        return {
            asmToken,
            codeLines: lines.map(line => line.txt),
            codeToken: {
                type: "array_block",
                txt: "[" + lines.map(line => line.txt).join(" ") + "]",
                sourceTxt: "[",
                loc: asmToken.loc,
                childs: lines,
            } as Token,
        };
    }
    return undefined;
}

// Expand an asm macro call: the quoted asm block is
// inserted at the call site, with the call arguments as
// the asm token's runtime inputs. The arguments are
// never evaluated at compile time:
// the classic parameters in the definition are a runtime
// signature, exactly as in a naked definition. The asm
// token is in prefix form (code first, then inputs)
// whatever position the definition declared, because the
// call grouping has already consumed the operands in
// declaration order. The expansion counter advances as
// for an ordinary macro expansion, so hygiene names in
// later expansions keep their numbering.
function expandAsmMacro(vocabulary: Vocabulary, macroCall: Token, signature: FunctionSignature): Token {
    if (S.macroExpansionDepth === 0) {
        const start = performance.now();
        S.macroExpansionDepth++;
        beginOutermostExpansion(macroCall);
        try {
            return expandAsmMacroInner(vocabulary, macroCall, signature);
        } finally {
            S.macroExpansionDepth--;
            const ms = performance.now() - start;
            S.macroExpansionMs += ms;
            endOutermostExpansion(ms);
        }
    }
    return expandAsmMacroInner(vocabulary, macroCall, signature);
}

function expandAsmMacroInner(vocabulary: Vocabulary, macroCall: Token, signature: FunctionSignature): Token {
    const refBlock = signature.token.childs[0];
    const wordBlock = refBlock.childs.find(child => child.type === "word_block")!;
    const body = asmMacroBody(wordBlock)!;
    const asmToken = cloneTokenTree(body.asmToken);
    const codeToken = cloneTokenTree(body.codeToken);
    // The code array gets its own child context: an
    // array_block in the call context would make the
    // unused-code walk reset that context's references.
    const codeContext = createNewContext(macroCall.context);
    const assignContext = (token: Token) => {
        token.context = codeContext;
        token.childs.forEach(assignContext);
    };
    assignContext(codeToken);
    codeToken.ins = [];
    codeToken.out = "addr";
    codeToken.expectedArity = 0;
    codeToken.expectedArityOut = 1;
    codeToken.position = "prefix";
    codeToken.priority = vocabulary["array_block"].priority;
    asmToken.context = macroCall.context;
    asmToken.childs = [codeToken, ...macroCall.childs];
    asmToken.position = "prefix";
    asmToken.priority = vocabulary["asm"].priority;
    asmToken.asmIns = [...signature.ins];
    asmToken.ins = ["addr", ...signature.ins];
    asmToken.out = signature.out;
    asmToken.expectedArity = signature.ins.length + 1;
    asmToken.expectedArityOut = signature.out === "void" ? 0 : 1;
    S.macroExpansionIndex++;
    noteMacroExpansion();
    return asmToken;
}


// as-string protocol in composite print: a struct/array
// containing a user type with an as-string overload cannot
// go through the descriptor walker (it would print the
// raw fields), so __prin expands at parse time into
// ordinary prin/foreach code that formats the composite
// exactly like the walker (modes, labels, indent) and
// calls as-string at the leaves. Every target and the
// simulator inherit the same expansion; composites with
// no as-string type inside keep the descriptor path, so
// existing code and golden output are untouched.
function hasAsString(context: Context | undefined, type: ValueType): boolean {
    // Only user and derived types print through
    // as-string, never through the integer print
    // descriptors.
    if (!(type instanceof Array)
        || (type[0] !== "usertype" && type[0] !== "derived")) return false;
    const asDef = getWordDefinition(context, "as-string");
    return asDef?.type === "function" && asDef.signatures.some(sig =>
        sig.ins.length === 1 && areTypesEqual(sig.ins[0], type));
}
function containsAsString(context: Context | undefined, type: ValueType, seen = new Set<string>()): boolean {
    if (hasAsString(context, type)) return true;
    if (isArrayLikeType(type)) return containsAsString(context, type[1], seen);
    if (type instanceof Array && type[0] === "usertype" && !seen.has(type[1])) {
        seen.add(type[1]);
        const def = getWordDefinition(context, type[1]);
        if (def?.type === "struct") {
            return def.elements.some(el =>
                containsAsString(context, el.def.out ?? el.type, seen));
        }
    }
    return false;
}
function expandCompositeAsStringPrint(
    context: Context | undefined, type: ValueType, mode: number,
): string {
    let counter = S.gensymIndex;
    const labels = mode === 0 || mode === 2;
    const vertical = mode >= 2;
    const gen = (expr: string, t: ValueType, indent: number): string => {
        if (hasAsString(context, t)) return `prin as-string [${expr}] `;
        if (!containsAsString(context, t)) return `__prin [${expr}] ${printIsComposite(t) ? mode : mode & 1} `;
        const v = `__pv${counter++}`;
        let out = `'${v} ${expr} `;
        if (isArrayLikeType(t)) {
            const elem = t[1];
            const i = `__pvi${counter++}`;
            const e = `__pvv${counter++}`;
            const vertArray = vertical && printIsComposite(elem);
            const sep = !vertArray ? `prin " " `
                : elem instanceof Array && elem[0] === "usertype" ? `nl nl ` : `nl `;
            if (!vertArray) out += `prin "[" `;
            out += `foreach ${v} '${i}' '${e}' [ if ${i} > 0 [${sep}] ${gen(e, elem, indent)} ] `;
            if (!vertArray) out += `prin "]" `;
            return out;
        }
        // struct containing an as-string type
        const def = getWordDefinition(context, (t as ["usertype", string])[1]);
        if (def?.type !== "struct") return `__prin [${expr}] ${mode} `;
        const pad = indent > 0 ? `prin "${"  ".repeat(indent)}" ` : "";
        if (!vertical) {
            out += `prin "[" `;
            def.elements.forEach((el, idx) => {
                const ft = el.def.out ?? el.type;
                if (idx > 0) out += `prin " " `;
                if (labels) out += `prin "${el.name.toUpperCase()} " `;
                out += gen(`${v}/${el.name}`, ft, indent);
            });
            out += `prin "]" `;
            return out;
        }
        def.elements.forEach((el, idx) => {
            const ft = el.def.out ?? el.type;
            if (idx > 0) out += `nl `;
            if (printIsComposite(ft) && !hasAsString(context, ft)) {
                if (labels) out += `${pad}prin "${el.name.toUpperCase()}:" nl `;
                out += gen(`${v}/${el.name}`, ft, indent + 1);
            } else {
                out += pad;
                if (labels) out += `prin "${el.name.toUpperCase()}: " `;
                out += gen(`${v}/${el.name}`, ft, indent + 1);
            }
        });
        return out;
    };
    const out = gen("__PV_VALUE", type, 0) + (vertical ? "nl " : "");
    S.gensymIndex = counter;
    return out;
}

// Silent argument capture warning (Perekk, 2026-12-28).
// A default-priority (10) prefix call that returns a value
// cuts its last parameter by arity balance, so an
// arithmetic infix after the first argument token is
// swallowed into the argument: `1024 + 40 * rnd 25 +
// rnd 40` reads as `1024 + 40 * rnd [25 + rnd 40]`, not
// as the screen position the writer meant. The semantics
// stay; the compiler warns once per written call site,
// showing both readings. Brackets silence it in either
// direction: [rnd 25] + [rnd 40] if the infix belongs
// outside, rnd [25 + rnd 40] if the capture was meant.
// Excluded by construction: atomic or grouped arguments
// (no top-level arithmetic infix in the slice), Bool
// capture (the slice root is a comparison/and/or, not
// arithmetic), zero-arity calls (no slice), declared
// priorities and infix/postfix words (not default
// prefix), macros (DSL capture is their design: loop,
// either) and void statement words (print, poke), while
// a value call nested in their arguments still counts.
// Only the operand form warns (class 1 in
// captureWarningClass): a call opening the right-hand
// side (`'x h 10 + 3`, `fact n - 1`, `peek addr + i`) is
// a conscious idiom all over the corpus -- all 71 capture
// sites measured in lib+examples on 2026-12-28 were this
// form and none the operand form, some documented as
// capture in their own comments --
// while the operand form is the one that silently broke
// entities when parameter cutting by arity balance
// landed (2e017fb; before it, `40 * h 25 + h 40` grouped
// as written).
const CAPTURE_ARITHMETIC: ReadonlySet<string> = new Set([
    "plus", "minus", "mult", "div", "mod", "str_join",
]);

type CaptureWarning = { loc: Location, message: string };

function captureWarningClass(
    ast: AST, index: number, vocabulary: Vocabulary,
): 1 | 2 {
    // Class 1: the call is the right operand of an infix
    // still waiting for it (`40 * rnd ...`), so the
    // writer had already started an arithmetic
    // expression. Class 2: the call opens the right-hand
    // side (`'x h 10 + 3` is h [10 + 3]).
    const prev = ast[index - 1];
    if (prev === undefined) return 2;
    const prevDef = prev.type === "word"
        ? getWordDefinition(prev.context, prev.txt)
        : undefined;
    const position = prevDef?.type === "function"
        ? prevDef.position
        : prev.position ?? vocabulary[prev.type]?.position;
    if (position !== "infix") return 2;
    const prevArity = prevDef?.type === "function"
        ? prevDef.arity
        : prev.expectedArity ?? vocabulary[prev.type]?.expectedArity;
    // An already grouped infix is a value, not an operator
    // waiting for this call.
    if (prevArity !== undefined && prev.childs.length >= prevArity) return 2;
    const prevPriority = prevDef?.type === "function"
        ? prevDef.priority
        : prev.priority ?? vocabulary[prev.type]?.priority ?? 10;
    return prevPriority > 10 ? 1 : 2;
}

function renderCaptureSlice(slice: AST): string {
    return slice.map((token, i) => (i > 0 && token.type !== "arrow"
        && slice[i - 1].type !== "arrow" ? " " : "")
        + (token.sourceTxt || token.txt)).join("");
}

function renderCaptureNode(token: Token): string {
    if (token.captureFold !== undefined) return token.captureFold.captured;
    if (CAPTURE_ARITHMETIC.has(token.type) && token.childs.length === 2) {
        return `${renderCaptureNode(token.childs[0])} ${token.txt} ${renderCaptureNode(token.childs[1])}`;
    }
    if (token.childs.length > 0 && token.type === "word") {
        return `${token.txt} ${token.childs.map(renderCaptureNode).join(" ")}`;
    }
    return token.sourceTxt || token.txt;
}

function captureAtomText(token: Token): string | undefined {
    if (token.type === "literal" && token.captureFold === undefined) {
        return token.sourceTxt || token.txt;
    }
    if (token.type === "block" || token.type === "group"
        || (token.type === "word" && token.childs.length === 0)) {
        return renderCaptureNode(token);
    }
    return undefined;
}

function captureWarningMessage(
    call: Token, captured: string, operator: string,
    minimalCall: string | undefined,
): string {
    const fix = minimalCall !== undefined
        ? `write [${minimalCall}] if '${operator}' should apply to its result`
        : `group the call in brackets if '${operator}' should apply to its result`;
    return `'${call.txt}' captures '${captured}' as its argument, ` +
        `so this reads as ${call.txt} [${captured}]; ${fix}`;
}

function userCaptureEligible(call: Token): boolean {
    if (S.deferMacroExpansion > 0 || S.syntaxCaptureDepth > 0) return false;
    const def = getWordDefinition(call.context, call.txt);
    if (def?.type !== "function" || def.position !== "prefix"
        || def.priority !== 10 || def.arity < 1) return false;
    const sigs = def.signatures.filter(sig => sig.ins.length === def.arity);
    // A macro signature at this arity makes the capture a
    // designed DSL form; a void signature makes it a
    // statement. "never" is the recursive placeholder,
    // whose real return type is not known yet: it counts
    // as value-returning, or `2 * fact n - 1` would slip.
    if (sigs.length === 0 || sigs.some(sig => isMacroSignature(sig))) return false;
    return sigs.some(sig => sig.out !== "void");
}

// The candidate for a user word, from the raw token slice
// cut for its last parameter, before grouping folds a
// literal infix (`h 10 + 3` would otherwise arrive as
// h 13 and the capture would be invisible).
function userCaptureWarning(
    ast: AST, index: number, vocabulary: Vocabulary,
    call: Token, slice: AST,
): CaptureWarning | undefined {
    if (!userCaptureEligible(call)) return undefined;
    const def = getWordDefinition(call.context, call.txt);
    if (def?.type !== "function") return undefined;
    // The root of the captured expression is its lowest
    // priority top-level infix. Only an arithmetic root
    // warns: a comparison/and/or root is the designed
    // Bool capture, whatever arithmetic sits inside it.
    let root: Token | undefined;
    let rootPriority = Infinity;
    for (let i = 1; i < slice.length; i++) {
        const token = slice[i];
        const tokenDef = token.type === "word"
            ? getWordDefinition(token.context, token.txt)
            : undefined;
        const position = tokenDef?.type === "function"
            ? tokenDef.position
            : token.position ?? vocabulary[token.type]?.position;
        if (position !== "infix") continue;
        const priority = tokenDef?.type === "function"
            ? tokenDef.priority
            : token.priority ?? vocabulary[token.type]?.priority ?? 10;
        if (priority <= rootPriority) {
            rootPriority = priority;
            root = token;
        }
    }
    if (root === undefined || !CAPTURE_ARITHMETIC.has(root.type)) return undefined;
    if (captureWarningClass(ast, index, vocabulary) === 2) return undefined;
    const first = slice[0];
    const minimalCall = def.arity === 1 && slice[1] === root
        && (first.type === "literal" || first.type === "block"
            || first.type === "group"
            || (first.type === "word"
                && getWordDefinition(first.context, first.txt)?.type !== "function"))
        ? `${call.txt} ${first.sourceTxt || first.txt}`
        : undefined;
    return {
        loc: call.loc,
        message: captureWarningMessage(
            call, renderCaptureSlice(slice), root.txt, minimalCall),
    };
}

// The candidate when the last argument already grouped
// into an arithmetic infix node before the call claimed
// it: a vocabulary prefix word that returns a value
// (peek addr + 1 groups the + first, by priority), or a
// user call regrouping after a macro expansion flattened
// its argument. A literal infix already folded to a
// literal and is not warned about on this path; the raw
// slice path above catches the user-word form.
function groupedChildCaptureWarning(
    ast: AST, index: number, vocabulary: Vocabulary,
    call: Token, childs: AST,
): CaptureWarning | undefined {
    if (S.deferMacroExpansion > 0 || S.syntaxCaptureDepth > 0) return undefined;
    const last = childs.at(-1);
    if (last === undefined) return undefined;
    if (captureWarningClass(ast, index, vocabulary) === 2) return undefined;
    // A literal folded from an arithmetic infix keeps its
    // provenance in captureFold (`h 10 + 3` arrives as
    // h 13); a literal as written has none.
    if (last.type === "literal" && last.captureFold !== undefined) {
        const fold = last.captureFold;
        const minimalCall = childs.length === 1 && fold.left !== undefined
            ? `${call.txt} ${fold.left}`
            : undefined;
        return {
            loc: call.loc,
            message: captureWarningMessage(
                call, fold.captured, fold.operator, minimalCall),
        };
    }
    if (!CAPTURE_ARITHMETIC.has(last.type)
        || last.childs.length !== 2) return undefined;
    const leftText = captureAtomText(last.childs[0]);
    const minimalCall = childs.length === 1 && leftText !== undefined
        ? `${call.txt} ${leftText}`
        : undefined;
    return {
        loc: call.loc,
        message: captureWarningMessage(
            call, renderCaptureNode(last), last.txt, minimalCall),
    };
}

function vocabularyCaptureWarning(
    ast: AST, index: number, vocabulary: Vocabulary,
    call: Token, childs: AST,
): CaptureWarning | undefined {
    const instruction = vocabulary[call.type];
    // error never returns: its argument capture is the
    // designed form, like a statement word's.
    if (call.type === "error") return undefined;
    if (instruction === undefined || instruction.position !== "prefix"
        || instruction.priority !== 10
        || instruction.expectedArity < 1
        || instruction.expectedArityOut < 1) return undefined;
    return groupedChildCaptureWarning(ast, index, vocabulary, call, childs);
}

function emitCaptureWarning(warning: CaptureWarning | undefined): void {
    if (warning === undefined) return;
    const key = `${warning.loc.filename}:${warning.loc.row}:${warning.loc.col}`;
    if (S.captureWarningsSeen.has(key)) return;
    S.captureWarningsSeen.add(key);
    logError(warning.loc, warning.message, true);
}

function groupFunctionToken(ast: AST, index: number, vocabulary: Vocabulary, sequence: AST): ReturnGroupFunctionToken {
    const functionElement = ast[index];
    if (functionElement.type === "group" && functionElement.groupDeferred) {
        functionElement.groupDeferred = undefined;
        groupByExpectedArityOutZero(functionElement.childs, vocabulary, sequence, true);
        typeCheckGroup(functionElement);
    }
    // Stage 3 operator overloading: a user definition of a
    // core operator word (+ - * / mod inc dec) whose
    // signature matches the operand types turns the
    // operator token into an ordinary function call. Core
    // signatures are the vocabulary ones; a user signature
    // over core types only is refused at registration, so
    // existing code grouping is unchanged. A group, or a
    // token already carrying its operands, is not an
    // operator to convert: its txt is the head of the
    // spliced subtree it wraps (a Syntax label x + 1 or
    // 3 !d / 2 !d), already grouped inside.
    if (["+", "-", "*", "/", "%", "inc", "dec"].includes(functionElement.txt)
        && functionElement.type !== "word"
        && functionElement.type !== "group"
        && functionElement.childs.length === 0) {
        const def = getWordDefinition(functionElement.context, functionElement.txt);
        if (def?.type === "function") {
            const left = ast[index - 1];
            const right = ast[index + 1];
            // Field access a/raw: the operand type is
            // the field's, not the struct's; do not
            // convert on the struct type.
            if (ast[index - 2]?.type === "arrow" || ast[index + 2]?.type === "arrow") {
                // fall through to core operator
            } else {
            const types = [left, right].filter(Boolean)
                .map(t => getReturnTypeOfAWord(t!));
            // Right operand may carry a postfix user
            // conversion not yet grouped (2 !d): its type
            // is that conversion's return type.
            const postfix = ast[index + 2];
            if (postfix !== undefined && types.length === 2) {
                const pdef = getWordDefinition(postfix.context, postfix.txt);
                if (pdef?.type === "function" && pdef.position === "postfix"
                    && pdef.signatures.length > 0) {
                    types[1] = pdef.signatures[0].out;
                }
            }
            const matches = types.some(t => t instanceof Array) && def.signatures.some(sig =>
                sig.ins.length === types.length
                && sig.ins.every((t, i) => (sig.insSets?.[i] ?? [t]).some(member =>
                    areTypesEqual(member, types[i])
                    || (member instanceof Array && member[0] === "array" && member[1] instanceof Array
                        && member[1][0] === "word" && areTypesEqual(member[1][1] as ValueType, types[i])))));
            if (matches) {
                functionElement.type = "word";
                functionElement.isUserFunction = true;
                functionElement.ins = undefined;
                functionElement.out = undefined;
            }
            }
        }
    }
    if (functionElement.type === "word") {
        const funcDef = getWordDefinition(functionElement.context, functionElement.txt);
        if (funcDef?.type === "function") {
            functionElement.position = funcDef.position;
        }
    }
    let functionPosition = getInstructionPosition(functionElement);

    // asm arity is defined in the word block that follows;
    // an asm already grouped (a Syntax capture element
    // spliced into a template sequence) carries that block
    // as its first child, and the token after it belongs
    // to the following statement, not to the asm.
    if (functionElement.type === "asm") {
        const codeToken = functionElement.childs.length > 0
            ? functionElement.childs[0] : ast[index + 1];
        if (functionElement.asmIns === undefined && codeToken.type === "literal" && codeToken.out === "string") {
            functionElement.ins = ["string"];
            functionElement.expectedArity = 1;
            functionElement.out = functionElement.asmOut ?? "void";
            functionElement.expectedArityOut = functionElement.out === "void" ? 0 : 1;
        } else {
            const { ins, out } = getAsmSignature(codeToken, functionElement);
            functionElement.position = functionPosition;
            if (functionElement.nakedBody) {
                // Naked definition body: the declared
                // parameters are classic declarations before
                // the asm, not tokens for the asm to group.
                // The asm token takes only its code array;
                // the result type is the type after asm,
                // already consumed into asmOut by parse().
                functionElement.ins = ["addr"];
                functionElement.expectedArity = 1;
            } else {
                functionElement.expectedArity = ins.length;
            }
            functionElement.out = out;
            functionElement.expectedArityOut = out === "void" ? 0 : 1;
        }

    }

    // error arity depends on the form (see resolveErrorArity)
    if (functionElement.type === "error" && functionElement.childs.length === 0) {
        functionElement.expectedArity = resolveErrorArity(functionElement, ast[index + 1], ast[index + 2]);
        functionElement.expectedArityOut = 1;
        functionElement.out = "never";
    }

    let arity = getArity(functionElement, vocabulary);
    const currentNumOfChilds = isABlock(functionElement) || functionElement.type === "group" ? 0 : functionElement.childs.length;

    // already grouped
    //if (currentNumOfChilds === arity) return functionElement;

    let childs: AST = [];
    let startPos: number = index;
    // Tokens consumed from ast for the children: normally
    // one per child, more when a macro parameter is a call
    // expression grouped into a single child (below).
    let spliceCount: number | undefined = undefined;
    // Silent-capture warning candidate for this call,
    // decided while its last parameter is cut and emitted
    // once the call grouped successfully.
    let pendingCaptureWarning: CaptureWarning | undefined;
    // NB. function element could already have childs ( from one-word macro substitution )

    const arityNeeded = arity - currentNumOfChilds;

    // A grouped operand is a value already formed by
    // priority grouping: a literal, a block, a variable,
    // or a call/operator whose children are all in place.
    // A bare operator or call token is not one: its own
    // operands did not group before the operator claiming
    // it, so taking it as a child would mis-group.
    const isGroupedOperand = (operand: Token): boolean => {
        if (operand.type === "literal" || isABlock(operand)
            || operand.type === "array_block"
            || operand.type === "group") return true;
        if (operand.type === "word") {
            const def = getWordDefinition(operand.context, operand.txt);
            if (def === undefined) return false;
            if (def.type !== "function") return true;
            return def.signatures.some(
                sig => sig.ins.length === operand.childs.length);
        }
        const expected = operand.expectedArity
            ?? vocabulary[operand.type]?.expectedArity;
        return expected !== undefined
            && operand.childs.length === expected;
    };

    if (functionPosition === "infix") {
        // p1 <op> p2 p3 ... pn
        if (arityNeeded > 0 && currentNumOfChilds === 0 && index > 0) {
            // A postfix operator immediately left of this
            // infix is its left operand whole, even when
            // the postfix priority is lower (`10 3 diff
            // + 1` with diff at priority 50 is
            // (10 3 diff) + 1): the postfix operands all
            // precede it, so group it first instead of
            // taking the bare operator token as operand.
            // A high-priority postfix is already grouped
            // by the time this infix is reached.
            const left = ast[index - 1];
            const leftDef = left.type === "word"
                ? getWordDefinition(left.context, left.txt)
                : undefined;
            const leftIsUngroupedPostfix =
                (leftDef?.type === "function"
                    && leftDef.position === "postfix"
                    && left.childs.length < leftDef.arity)
                || (left.type !== "word"
                    && (left.position ?? vocabulary[left.type]?.position) === "postfix"
                    && left.childs.length < (left.expectedArity
                        ?? vocabulary[left.type]?.expectedArity ?? 0));
            if (leftIsUngroupedPostfix) {
                const ret = groupFunctionToken(ast, index - 1, vocabulary, sequence);
                if (ret.macroExpansion) return ret;
                index = ast.indexOf(functionElement);
            }
        }
        if (arityNeeded > 0) {
            if (currentNumOfChilds === 0) {
                if (index === 0) {
                    logError(functionElement.loc, `cannot find the left parameters of the operator '${functionElement.txt}'`);
                    exit();
                }
                childs = [ast[index - 1]];
                startPos = index - 1;
            }
            childs = childs.concat(ast.slice(index + 1, index + 1 + arityNeeded - childs.length));

            // Multi-parameter infix (2026-12-26, Perekk):
            // the parameters on the right behave like the
            // parameters of a prefix function and the
            // operands left of a postfix: how much of an
            // argument belongs to the operator is governed
            // by relative priority, in all three positions.
            // So at priority 70 `1 codice 2 + 100 3` groups
            // the + first and codice finds its parameters
            // ready, while at priority 80 codice groups
            // first and would slice the bare tokens 2 and +
            // as parameters, silently mis-grouping (the +
            // then steals the 2 as its left operand and the
            // trailing 3 becomes a separate statement).
            // The same holds for a prefix call in a middle
            // parameter (`1 codice doppio 3 4`). A raw
            // parameter that is not a grouped value is
            // therefore an error here, pointing at brackets
            // or a lower priority, instead of a silent
            // mis-grouping or a misleading signature error
            // on the inner call. The final parameter may
            // still be a prefix call: the recursion below
            // groups it with the tokens that follow, as for
            // a prefix function's last parameter. Capture
            // parameters (Word / array Word) of an infix
            // macro are not ordinary grouped values and are
            // left to the existing coercion.
            if (arity > 2) {
                const infixDef = functionElement.type === "word"
                    ? getWordDefinition(functionElement.context, functionElement.txt)
                    : undefined;
                const captureOrdinal = (ordinal: number): boolean =>
                    infixDef?.type === "function"
                    && infixDef.signatures.some(sig =>
                        isMacroSignature(sig)
                        && sig.ins.length === arity
                        && (containsSyntaxType(sig.ins[ordinal])
                            || (sig.ins[ordinal] instanceof Array
                                && (sig.ins[ordinal][0] === "word"
                                    || (sig.ins[ordinal][0] === "array"
                                        && sig.ins[ordinal][1] instanceof Array
                                        && sig.ins[ordinal][1][0] === "word")))));
                const isKnownUngrouped = (operand: Token): boolean => {
                    if (isGroupedOperand(operand)) return false;
                    if (operand.type === "word") {
                        const def = getWordDefinition(operand.context, operand.txt);
                        return def?.type === "function";
                    }
                    const expected = operand.expectedArity
                        ?? vocabulary[operand.type]?.expectedArity;
                    return expected !== undefined
                        && operand.childs.length < expected;
                };
                const isUngroupedOperator = (operand: Token): boolean => {
                    if (!isKnownUngrouped(operand)) return false;
                    if (operand.type === "word") {
                        const def = getWordDefinition(operand.context, operand.txt);
                        return def?.type === "function"
                            && def.position !== "prefix";
                    }
                    const position = operand.position
                        ?? vocabulary[operand.type]?.position;
                    return position === "infix" || position === "postfix";
                };
                for (let ordinal = 0; ordinal < childs.length; ordinal++) {
                    const parameter = childs[ordinal];
                    const isFinal = ordinal === childs.length - 1
                        && currentNumOfChilds + childs.length === arity;
                    const bad = isFinal
                        ? isUngroupedOperator(parameter)
                        : isKnownUngrouped(parameter);
                    if (bad && !captureOrdinal(currentNumOfChilds + ordinal)) {
                        logError(parameter.loc,
                            `'${functionElement.txt}' cannot take '${parameter.txt}' as parameter ${currentNumOfChilds + ordinal + 1}: ` +
                            `put the expression in brackets, or declare '${functionElement.txt}' with a lower priority`);
                        exit();
                    }
                }
            }

            const lastChild = childs.at(-1);
            if (lastChild === undefined) {
                logError(functionElement.loc, `'${functionElement.txt}' expects ${arity} parameter${arity === 1 ? "" : "s"}, but the sequence ends`);
                exit();
            }

            const lastParameterArity = getArity(lastChild, vocabulary);
            if (lastParameterArity > 0 && lastChild.childs.length !== lastParameterArity) {
                const ret = groupFunctionToken(ast, index + arity - 1, vocabulary, sequence);
                if (ret.macroExpansion) return ret;
            }
            if (arityNeeded !== childs.length) {
                logError(functionElement.loc, `the operator ${functionElement.txt} expects ${arity} parameters, but got ${currentNumOfChilds + childs.length}!`);
                exit();
            }
        }
    } else if (functionPosition === "postfix") {
        if (arityNeeded > 0) {
            // The operands are the arityNeeded values
            // immediately left of the operator, already
            // grouped by priority. Count the valid ones
            // from the right: an ungrouped operator or
            // call there means the operand expression did
            // not group before this operator (its priority
            // is lower, or it is a prefix call), and
            // slicing blindly would take the bare
            // operator token as a child and crash or
            // mis-group later. Report the true count and
            // point at brackets instead.
            let available = 0;
            while (available < arityNeeded
                && index - 1 - available >= 0
                && isGroupedOperand(ast[index - 1 - available])) {
                available++;
            }
            if (available < arityNeeded) {
                logError(functionElement.loc,
                    `the word ${humanReadableFunction(functionElement)} expects ${arity} parameters, but got only ${currentNumOfChilds + available}! ` +
                    `Postfix operands must be grouped values: put an expression operand in brackets, as in [2 + 3] 10 - 4 diff-post`);
                exit();
            }
            childs = ast.slice(index - arityNeeded, index)
            startPos = index - arityNeeded;
        }

    } else {
        const macroDef = functionElement.type === "word"
            ? getWordDefinition(functionElement.context, functionElement.txt)
            : undefined;
        // Parameters are grouped expressions, not single
        // tokens: `loop i fact 5 [body]` must cut fact 5
        // as the limit parameter, not slice three tokens
        // and leave the body behind (Perekk: the limit
        // can be a factorial). The same holds for an
        // ordinary function (`f helper x 10 7`) and for a
        // typed expression capture (`either x < "2" !r
        // [1] [0]`, where the comparison macro expands
        // to a plain call at the same priority as either
        // and either must not claim its head token alone
        // as the condition). Boundaries are found by
        // arity balance first; only when some parameter
        // is more than one token does this path group it,
        // otherwise the original token slicing below runs
        // unchanged (capture macros like prin rely on its
        // last-child recursion expanding the captured call).
        const macroSlices: AST[] = [];
        const macroSliceTypes: ValueType[][] = [];
        if (macroDef?.type === "function"
            && arityNeeded > 0 && currentNumOfChilds === 0) {
            let consumed = 0;
            const sigs = macroDef.signatures.filter(s => s.ins.length === arityNeeded);
            for (let ordinal = 0; ordinal < arityNeeded; ordinal++) {
                const start = index + 1 + consumed;
                if (start >= ast.length) break;
                // A name or block capture ordinal is
                // exactly one token here: an infix after
                // it belongs to the next parameter, never
                // to the name (`loop i n + 2 [body]`, plus
                // pre-grouped), and a quoted body is one
                // block token. A typed capture (array Word
                // Bool, Word Number, Syntax Bool) captures
                // an expression instead, so its extent is
                // the arity balance below, like an ordinary
                // parameter: the captured call groups whole
                // before the enclosing call claims it.
                const types = sigs.map(s => s.ins[ordinal]);
                const singleToken = types.length > 0 && types.every(t =>
                    t instanceof Array
                    && ((t[0] === "word" && t[1] === "any")
                        || (t[0] === "array" && t[1] instanceof Array
                            && ((t[1][0] === "word" && t[1][1] === "any")
                                || (t[1][0] === "syntax" && t[1][1] === "any")))));
                if (singleToken) {
                    macroSlices.push([ast[start]]);
                    macroSliceTypes.push(types);
                    consumed += 1;
                    continue;
                }
                let need = 1;
                let pos = start;
                while (pos < ast.length) {
                    const t = ast[pos];
                    const alreadyGrouped = t.childs.length > 0
                        && !isABlock(t) && t.type !== "group"
                        && t.type !== "literal";
                    const io = alreadyGrouped
                        ? { ins: 0, out: 1 }
                        : getInsOutArity([t]);
                    const out = (t.type === "either" || t.type === "error")
                        ? 1 : io.out;
                    need += io.ins - out;
                    pos++;
                    if (need <= 0) {
                        const nextPos = pos < ast.length
                            ? getTokenPosition([ast[pos]]) : "prefix";
                        if (nextPos !== "infix" && nextPos !== "postfix") break;
                    }
                }
                macroSlices.push(ast.slice(start, pos));
                macroSliceTypes.push(types);
                consumed += pos - start;
            }
            if (macroSlices.length === arityNeeded
                && macroSlices.some(slice => slice.length > 1)) {
                pendingCaptureWarning = userCaptureWarning(
                    ast, index, vocabulary, functionElement,
                    macroSlices.at(-1)!);
                childs = macroSlices.map((slice, ordinal) => {
                    if (slice.length === 1) return slice[0];
                    // A Syntax parameter captures the
                    // expression as written: macro calls
                    // inside it defer, so neg x = 1 captures
                    // the "=" node, not its __eq expansion.
                    const syntaxSlice = macroSliceTypes[ordinal]
                        .some(containsSyntaxType);
                    if (syntaxSlice) S.deferMacroExpansion++;
                    let grouped: ReturnParseBlock;
                    try {
                        grouped = parseBlock(slice, vocabulary, sequence, false);
                    } finally {
                        if (syntaxSlice) S.deferMacroExpansion--;
                    }
                    // A macro call inside the slice expands
                    // to flat tokens (`lt10 x` becomes the
                    // call `__d1_helper x 10`): regroup the
                    // expansion as the statement it is, the
                    // same rescan a macro expansion in a
                    // segment gets, or the parameter would
                    // carry the bare head token with its
                    // arguments still ungrouped beside it.
                    let result = grouped.result;
                    if (grouped.macroExpansion) {
                        result = flattenTokens(result);
                        const flattenedSet = new Set<Token>();
                        const collectFlattened = (t: Token) => {
                            flattenedSet.add(t);
                            t.childs.forEach(collectFlattened);
                        };
                        result.forEach(collectFlattened);
                        result.forEach(t =>
                            removeWordsDefinition(t, flattenedSet));
                        groupByExpectedArityOutZero(result,
                            vocabulary, sequence, false);
                    }
                    if (result.length === 1) return result[0];
                    const group: Token = {
                        type: "group", txt: "", sourceTxt: "",
                        loc: slice[0].loc, context: slice[0].context,
                        childs: result, position: "prefix",
                    } as Token;
                    typeCheckGroup(group);
                    return group;
                });
                spliceCount = consumed + 1;
            }
        }
        if (spliceCount !== undefined) {
            // children already grouped above
        } else {
            childs = ast.slice(index + 1, index + 1 + arityNeeded);
            if (arityNeeded > 0) {
                const lastChild = childs.at(-1);
                if (lastChild === undefined) {
                    logError(functionElement.loc, `'${functionElement.txt}' expects ${arityNeeded} parameter${arityNeeded === 1 ? "" : "s"}, but the sequence ends`);
                    exit();
                }
                const lastParameterArity = getArity(lastChild, vocabulary);
                if (lastParameterArity > 0 && lastChild.childs.length !== lastParameterArity) {
                    const ret = groupFunctionToken(ast, index + arity, vocabulary, sequence);
                    if (ret.macroExpansion) return ret;
                    childs = ast.slice(index + 1, index + 1 + arityNeeded);
                }
            }
        }

        if (childs.length !== arityNeeded) {
            logError(functionElement.loc, `the word ${humanReadableFunction(functionElement)} expects ${arity} parameters, but got only ${childs.length}!`);
            dumpAst(functionElement);
            exit();
        }

        if (pendingCaptureWarning === undefined && arityNeeded > 0
            && currentNumOfChilds === 0) {
            pendingCaptureWarning = functionElement.type === "word"
                ? (userCaptureEligible(functionElement)
                    ? groupedChildCaptureWarning(
                        ast, index, vocabulary, functionElement, childs)
                    : undefined)
                : vocabularyCaptureWarning(
                    ast, index, vocabulary, functionElement, childs);
        }

        startPos = index;
    }

    functionElement.childs = functionElement.childs.concat(childs);

    // Composite print containing an as-string type:
    // expand to ordinary code (see above) instead of the
    // descriptor walker, which would print raw fields.
    if (functionElement.txt === "__prin" && functionElement.childs.length === 2) {
        const valueType = getReturnTypeOfAWord(functionElement.childs[0]);
        const mode = Number(functionElement.childs[1].txt);
        if (valueType !== undefined && containsAsString(functionElement.childs[0].context, valueType)) {
            const source = expandCompositeAsStringPrint(functionElement.childs[0].context, valueType, mode);
            const tokens = groupSequence(functionElement.childs[0].loc.filename,
                tokenizer(source, functionElement.childs[0].loc.filename, vocabulary, true),
                vocabulary, functionElement.childs[0].context).childs;
            const value = functionElement.childs[0];
            const replace = (list: Token[]) => {
                for (let k = 0; k < list.length; k++) {
                    if (list[k].txt === "__PV_VALUE") {
                        list[k] = {
                            type: "group", txt: "", sourceTxt: "",
                            loc: functionElement.loc, context: functionElement.context,
                            childs: [value], position: "prefix",
                        } as Token;
                    } else replace(list[k].childs ?? []);
                }
            };
            replace(tokens);
            const stamp = (list: Token[]) => list.forEach(t => {
                if (t.type === "group") return;
                t.loc = functionElement.childs[0].loc;
                stamp(t.childs ?? []);
            });
            stamp(tokens);
            ast.splice(startPos, spliceCount ?? childs.length + 1, ...tokens);
            return { macroExpansion: true, result: ast };
        }
    }

    // old macro call was here!
    // as-string protocol: print/prin of a user type with
    // an as-string overload prints that string.
    if (functionElement.type === "word"
        && ["print", "prin"].includes(functionElement.txt)
        && functionElement.childs.length === 1) {
        const childType = getReturnTypeOfAWord(functionElement.childs[0]);
        const asDef = getWordDefinition(functionElement.context, "as-string");
        if ((childType instanceof Array
                && (childType[0] === "usertype" || childType[0] === "derived"))
            && asDef?.type === "function"
            && asDef.signatures.some(sig => sig.ins.length === 1
                && areTypesEqual(sig.ins[0], childType))) {
            const call: Token = {
                type: "word", txt: "as-string", sourceTxt: "as-string",
                loc: functionElement.loc, context: functionElement.context,
                childs: functionElement.childs, position: "prefix",
            } as Token;
            functionElement.childs = [call];
        }
    }
    if (functionElement.type === "word") {
        const wordDef = getWordDefinition(functionElement.context, functionElement.txt);
        // Macro-ness is per signature: a name may carry
        // a macro signature for one parameter type
        // beside function signatures for others (!r:
        // String expands, Number calls). The signature
        // the arguments select decides. A function
        // signature falls through to the ordinary call
        // below, stamped with its own ins/out; only a
        // macro signature (or no signature at all,
        // which the macro path reports by listing them)
        // enters the expansion paths.
        const selectedSignature = wordDef?.type === "function" && wordDef.isMacro
            ? findSuitableSignature(functionElement.childs, wordDef.signatures)
            : undefined;
        if (selectedSignature !== undefined && !isMacroSignature(selectedSignature)) {
            functionElement.functionSignature = selectedSignature;
            functionElement.ins = selectedSignature.ins;
            functionElement.out = selectedSignature.out;
            functionElement.expectedArityOut =
                selectedSignature.out === "void" ? 0 : 1;
        } else if (wordDef?.type === "function" && wordDef.isMacro
            && S.deferMacroExpansion > 0) {
            // Deferred macro call (Syntax capture body or
            // !syntax template): group it as an ordinary
            // call and expand it after the splice, when it
            // regroups in its final context. Its expansion
            // value type is not known yet, so type checking
            // of the surrounding expression defers too; an
            // asm macro keeps its concrete result type.
            const signature = selectedSignature
                ?? wordDef.signatures.find(sig =>
                    sig.ins.length === functionElement.childs.length)
                ?? wordDef.signatures[0];
            functionElement.functionSignature = signature;
            functionElement.ins = signature.ins;
            // The node tipo is the type the expansion
            // produces, proved statically from the
            // returned template when possible (Bool for
            // "=", void for print, Number for a user macro
            // rooted at "+"), without expanding the call
            // early. When it depends on the captured code
            // it stays unknown (Syntax any placeholder)
            // and validates where the expansion regroups
            // after the splice. Either is the one call-site
            // refinement: equal branch types fix its type.
            let expansionType = signature.asmMacro || !isMacroSignature(signature)
                ? signature.out : macroExpansionOut(signature);
            if (expansionType === ANY_EXPANSION_TYPE
                && (functionElement.txt === "either"
                    || functionElement.txt === "__either")
                && functionElement.childs.length === 3) {
                expansionType = combineExpansionTypes([
                    functionElement.childs[1].out ?? ANY_EXPANSION_TYPE,
                    functionElement.childs[2].out ?? ANY_EXPANSION_TYPE,
                ]);
            }
            functionElement.out = expansionType === ANY_EXPANSION_TYPE
                ? ["syntax", "any"] : expansionType;
            functionElement.expectedArityOut =
                expansionType === "void" ? 0 : 1;
            functionElement.deferredMacro =
                isMacroSignature(signature) && !signature.asmMacro;
            ast.splice(startPos, spliceCount ?? childs.length + 1, functionElement);
            functionElement.childs.forEach(token => {
                if (token.ins === undefined) token.ins = vocabulary[token.type]?.ins(token);
                if (token.out === undefined) token.out = vocabulary[token.type]?.out(token);
            });
            return {
                macroExpansion: false,
                result: functionElement
            };
        } else if (wordDef?.type === "function" && wordDef.isMacro) {
            // A Syntax value argument is not a capture:
            // the call is an ordinary compile-time function
            // call, executed by the simulator while the
            // enclosing macro expands, when the handle is
            // known. Expanding it here, while the enclosing
            // definition is only being grouped, would read
            // the parameter's fabricated default. The
            // distinction is the child's own type: an
            // actual Syntax value (a parameter, a helper
            // call returning Syntax) is a value, while a
            // grouped expression producing Bool/Number is
            // the capture form and expands, bracketed or
            // not (neg x = 1 captures the comparison).
            const valueSignature = selectedSignature;
            if (valueSignature !== undefined
                && valueSignature.ins.some(containsSyntaxType)
                && functionElement.childs.every((child, i) =>
                    !containsSyntaxType(valueSignature.ins[i])
                    || (child.type !== "block"
                        && child.type !== "word_block"
                        && child.type !== "syntax_block"
                        && containsSyntaxType(
                            getReturnTypeOfAWord(child))))) {
                functionElement.functionSignature = valueSignature;
                functionElement.ins = valueSignature.ins;
                functionElement.out = valueSignature.out;
                functionElement.expectedArityOut = 1;
                ast.splice(startPos, spliceCount ?? childs.length + 1, functionElement);
                return { macroExpansion: false, result: functionElement };
            }

            const signature = changeMacroTokensBasedBySign(functionElement, wordDef, sequence);
            if (!isMacroSignature(signature)) {
                // Unreachable through the dispatch above,
                // which routes a function signature to the
                // ordinary call; named clearly rather than
                // letting the expansion machinery read a
                // runtime value as a quoted block.
                logError(functionElement.loc,
                    `the word '${functionElement.txt}' signature (${signatureDisplayIns(signature).join(", ")}) is a function, not a macro, and cannot be expanded`);
                exit();
            }

            const tokensExpanded = signature.asmMacro
                ? [expandAsmMacro(vocabulary, functionElement, signature)]
                : doMacro(vocabulary, sequence, functionElement);
            ast.splice(startPos, spliceCount ?? childs.length + 1, ...tokensExpanded);
            return {
                macroExpansion: true,
                result: ast
            }
        }
    }

    ast.splice(startPos, spliceCount ?? childs.length + 1, functionElement);
    if (functionElement.type !== "word_block"
        && functionElement.type !== "syntax_block") {
        functionElement.childs.forEach(token => {
            if (token.ins === undefined) token.ins = vocabulary[token.type]?.ins(token);
            if (token.ins === undefined) {
                logError(token.loc, `'cannot determine the parameter list for function ${token.txt}'`);
                exit();
            }
            if (token.out === undefined) token.out = vocabulary[token.type]?.out(token);
            if (token.out === undefined) {
                logError(token.loc, `'cannot determine the return type for function ${token.txt}'`);
                exit();
            }
        });
    }
    if (functionElement.ins === undefined) functionElement.ins = vocabulary[functionElement.type]?.ins(functionElement);
    if (functionElement.ins === undefined) {
        logError(functionElement.loc, `'cannot determine the parameter list for function ${functionElement.txt}'`);
        exit();
    }

    if (functionElement.out === undefined) functionElement.out = vocabulary[functionElement.type]?.out(functionElement);
    if (functionElement.out === undefined) {
        logError(functionElement.loc, `'cannot determine the return type for function ${functionElement.txt}'`);
        exit();
    }

    emitCaptureWarning(pendingCaptureWarning);

    optimize(functionElement);

    if (functionElement.type === "lit_word") {
        setWordDefinition(functionElement);
    } else if (functionElement.type === "struct") {
        setStructDefinition(functionElement);
    } else if (functionElement.type === "derive") {
        setDeriveDefinition(functionElement);
    }

    return {
        macroExpansion: false,
        result: functionElement
    };
}

function getFunctionPositionFromARefBlock(block: Token): InstructionPosition {
    const positionToken = block.childs.filter(token => token.type === "postfix" || token.type === "prefix" || token.type === "infix");
    if (positionToken.length > 1) {
        logError(positionToken[1].loc, `position '${positionToken[1].txt}' should not be here, since '${positionToken[0].txt}' was already specified before`);
        exit();
    }
    if (positionToken.length === 0) return "prefix";
    switch (positionToken[0].type) {
        case "postfix":
            return "postfix";
        case "infix":
            return "infix";
        case "prefix":
            return "prefix";
        default:
            logError(positionToken[0].loc, `position '${positionToken[1].txt}' is not handled yet`);
            exit();
    }
}

function getPriorityFromARefBlock(block: Token): number {
    const positionToken = block.childs.filter(token => token.type === "priority");
    if (positionToken.length > 0) {
        assertChildNumber(positionToken[0], 1);
        return parseInt(positionToken[0].childs[0].txt);
    }
    // default priority for a function
    return 10;
}

function getParametersRequestedByBlock(block: Token) {

    if (block.type !== "block" && block.type !== "ref_block" && block.type !== "prog"
        && block.type !== "record" && block.type !== "word_block") {
        logError(block.loc, `the token '${block.txt}' is not a BLOCK or REF_BLOCK or PROG!`);
        exit();
    }

    let ins: ValueType[] = [];

    // let's search for something like ['x Number 'y Number] where Number accepts a value but does not have child
    ins = block.childs
        .filter(token => {
            if (token.type !== "lit_word") return false;
            if (token.childs.length !== 1) return false;
            if (!isTypeToken(token.childs[0])) return false;
            if (token.childs[0].out === undefined) {
                logError(token.childs[0].loc, `the value of '${token.childs[0].txt}' is undefined`);
                exit();
            }
            if (block.type !== "ref_block" && block.type !== "record") {
                logError(token.childs[0].loc, `'${token.childs[0].txt}' should be used only as parameter type in functions or in a struct definition`);
                exit();
            }
            return true;
        }
        ).map(token => token.childs[0].out!);

    return ins;

}

function typeCheckGroup(group: Token) {
    group.ins = [];
    group.expectedArity = 0;
    group.out = getReturnValueByGroup(group);
    group.expectedArityOut = group.out === "void" ? 0 : 1;
}

function typeCheckBlock(block: Token) {

    if (block.type !== "block" && block.type !== "ref_block" && block.type !== "prog"
        && block.type !== "record" && block.type !== "word_block" && block.type !== "syntax_block") {
        logError(block.loc, `the token '${block.txt}' is not a BLOCK or REF_BLOCK or PROG!`);
        exit();
    }

    // let's search for something like ['x Number 'y Number] where Number accepts a value but does not have child
    // this will become a function. A syntax_block holds
    // captured elements, not parameters.
    const ins = block.type === "syntax_block"
        ? [] : getParametersRequestedByBlock(block);

    block.ins = [];
    block.expectedArity = ins.length;
    block.out = block.type === "ref_block" ? "addr" : getReturnValueByBlock(block);
    block.expectedArityOut = block.out === "void" ? 0 : 1;

}

function typeCheckArrayBlock(block: Token) {
    if (block.type !== "array_block") {
        logError(block.loc, `the token '${block.txt}' is not a '${humanReadableToken("array_block")}'`);
        exit();
    }
    if (block.childs.length === 0) {
        logError(block.loc, `'${block.txt}' is empty. Cannot infer its type`);
        exit();
    }
    adaptArrayLiteralElements(block);
    let elementType;
    for (let i = 0; i < block.childs.length; i++) {
        const child = block.childs[i];
        const currentType = getReturnTypeOfAWord(child);
        if (elementType === undefined) elementType = currentType;
        if (!areTypesEqual(elementType, currentType)) {
            logError(child.loc, `'${child.txt}' should be ${humanReadableType(elementType)} but it's a ${humanReadableType(currentType)}`);
            exit();
        }
    }
}

// Constant folding, run from groupFunctionToken as each node
// is grouped (macro expansions fold when the expanded
// tokens regroup; the only later pass is the dead-branch
// elimination after parse). Folding follows the
// numeric semantics exactly: results wrap modulo 2^w at the
// target width for Number and modulo 256 for Byte, the type
// already computed by ins/out is preserved (byte op byte
// stays byte), division is integer division and division by
// zero folds to the defined RISC-V value, so a folded
// expression can never diverge from the runtime. The plus
// folds under --zp-registers too: leaving it unfolded made
// macro capture see different tokens per backend and kept
// addresses like 1024 + 24 from becoming known literals.
const CAST_SUFFIX: Record<string,string> = { byte:"!<", long:"!l", sbyte:"!sb", snumber:"!sn", slong:"!sl", "2long":"!2l", s2long:"!s2l" };
function foldToLiteral(token: Token, txt: string, outType: ValueType, sourceTxt: string = txt) {
    // Stamp the arithmetic provenance before the node
    // becomes a plain literal, for the silent-capture
    // warning (see Token.captureFold).
    if (CAPTURE_ARITHMETIC.has(token.type) && token.childs.length === 2) {
        token.captureFold = {
            operator: token.txt,
            captured: renderCaptureNode(token),
            left: captureAtomText(token.childs[0]),
        };
    }
    token.type = "literal";
    token.txt = txt;
    // A folded Long literal materialises as its !l form,
    // so re-tokenising it (macro template, C2 clone) keeps
    // the Long type past the Number range.
    token.sourceTxt = sourceTxt === txt && CAST_SUFFIX[String(outType)] ? txt + " " + CAST_SUFFIX[String(outType)] : sourceTxt;
    token.expectedArity = 0;
    token.expectedArityOut = 1;
    token.internalValueType = outType;
    token.originalOutType = token.out;
    token.out = outType;
    token.ins = [];
    token.position = "prefix";
    token.priority = 1000;
    token.isUserFunction = false;
    token.childs = [];
}

// A literal operand, unwrapping the transparent group a
// macro splice puts around a captured expression and a
// single-child block: in an expression [10] is 10, so
// after a comparison macro expands, __lt sees [{65535}]
// __lt [{1}], and a hand-written 5 * [4 * [3]] folds
// like the unbracketed form. The chain may mix group and
// block. A block with more than one child (statements,
// definitions, effects) stays opaque, and a quoted
// word_block is data, never entered. The wrapper must
// carry the literal's own type: the type reads elsewhere
// in optimize() take the operand token's out (the block
// or group), so a wrapper whose out disagrees with the
// literal inside is not seen through, and the two types
// can never be confused.
function literalOperand(token: Token): Token | undefined {
    if ((token.type === "group" || token.type === "block")
        && token.childs.length === 1) {
        const literal = literalOperand(token.childs[0]);
        if (literal === undefined || literal.out === undefined) return undefined;
        if (token.out !== undefined && !areTypesEqual(token.out, literal.out)) {
            return undefined;
        }
        return literal;
    }
    return token.type === "literal" ? token : undefined;
}

function numericLiteralValue(token: Token): bigint | undefined {
    const literal = literalOperand(token);
    if (literal === undefined) return undefined;
    if (!isNumericValueType(literal.out)) return undefined;
    if (!/^-?\d+$|^0x[0-9a-fA-F]+$|^0b[01]+$/.test(literal.txt)) return undefined;
    return parseLiteralBigInt(literal.txt) & maskForType(literal.out);
}

function boolLiteralValue(token: Token): boolean | undefined {
    const literal = literalOperand(token);
    if (literal === undefined || literal.out !== "bool") return undefined;
    return literal.txt === "true";
}

function stringLiteralValue(token: Token): string | undefined {
    const literal = literalOperand(token);
    if (literal === undefined || literal.out !== "string") return undefined;
    return literal.txt;
}

// Step B: identities, reassociation with a literal and
// discarding a pure operand. Every rewrite preserves the
// type already computed by ins/out exactly: byte op byte
// stays byte, multiplication still promotes to number (so
// byte x * 1 becomes x !n, never x), and constants combine
// modulo the result width. Reassociation only covers the
// shapes macro expansions generate in address and index
// arithmetic, (x + c1) + c2 and (x * c1) * c2 and their
// minus variants; division and modulo do not reassociate
// under integer division with a defined zero divisor.
function unwrapGroup(token: Token): Token {
    let current = token;
    while (current.type === "group" && current.childs.length === 1) {
        current = current.childs[0];
    }
    return current;
}

// The token becomes its kept operand, in place: the parent
// already holds this object, so its fields are replaced by
// the operand's. A single-child splice group is unwrapped
// so codegen shapes see the operand itself.
function becomeOperand(token: Token, operand: Token) {
    const kept = unwrapGroup(operand);
    for (const key of Object.keys(token)) {
        delete (token as Record<string, unknown>)[key];
    }
    Object.assign(token, kept);
}

function isNumericType(type: ValueType | undefined): boolean {
    return isNumericValueType(type);
}

// Conservative purity for discarding an operand: and/or are
// eager and calls have effects, so only literals, variable
// reads and pure operations over pure operands qualify.
// peek is volatile, at/change/arrow read through pointers
// whose aliasing is not proven here, string join allocates
// on the arena: all excluded, with calls, inc, assignments,
// asm, error and control flow.
function isPureExpression(token: Token): boolean {
    const node = unwrapGroup(token);
    switch (node.type) {
        case "literal":
            return true;
        case "word": {
            if (node.childs.length !== 0) return false;
            const definition = getWordDefinition(node.context, node.txt);
            return definition?.type === "value";
        }
        case "group":
            return node.childs.every(isPureExpression);
        case "plus":
        case "minus":
        case "mult":
        case "div":
        case "mod":
        case "band":
        case "bor":
        case "bxor":
        case "bnot":
        case "shl":
        case "shr":
        case "lt":
        case "lteq":
        case "eq":
        case "gt":
        case "gteq":
        case "and":
        case "or":
        case "not":
        case "cast_byte":
        case "cast_number":
        case "cast_long":
        case "lenght":
            return node.childs.every(isPureExpression);
        default:
            return false;
    }
}

// A value definition nobody reads is dead only when its
// initializer is pure: a pure initializer has no side
// effect, so its value can be discarded with the
// definition. An initializer that is not proven pure
// must still be evaluated, result discarded, exactly
// like an explicit drop -- the side effect is part of
// what the written line means. This is the root rule
// both unused-definition passes apply: the iterative
// removal in checkForUnusedCode and the incremental
// expansion DCE plan, where such a definition is exempt
// from splicing. In an expansion program the rule
// applies only inside a definition body: the template's
// top-level definitions are transported scope, not
// statements of the program being compiled, and
// evaluating their initializers again at expansion time
// would repeat (or invent) effects that belong to the
// real execution -- a macro local reading a Syntax
// capture is the shape that proves it. The final
// program pass applies the rule at every level, and
// there the transported definition's own statement is
// the one that evaluates. Purity starts from
// isPureExpression above, the conservative analysis
// already used for discarding an operand, because the
// zp backend's whole-function purity runs only later
// and for one target family, while this semantics must
// hold identically in the simulator and on every
// backend.
// In doubt the initializer evaluates. On top of
// isPureExpression, an initializer whose only effects
// are reads through pointers, an allocation nobody can
// reach, or a call to a function proven pure here has
// no observable side effect either: discarding it
// changes no program state (arena consumption of an
// unreachable allocation aside). Whole-function purity
// is proven on the body as written -- parameters and
// locals, pure expressions, either/if over pure
// branches, calls to functions proven pure the same
// way; a cycle (recursion, whose termination is not
// proven), a loop, an assignment, peek, asm, a macro
// or naked signature all answer impure. One write is
// allowed: a poke into a fresh local allocation the
// body itself allocated and never aliased to outside
// state, which is how a zero buffer is built; a poke
// anywhere else answers impure.
function isSideEffectFreeInitializer(
    token: Token, visiting: Set<object>, locals: Set<string>,
    fresh: Set<string> = new Set(),
): boolean {
    if (isPureExpression(token)) return true;
    const node = unwrapGroup(token);
    switch (node.type) {
        case "plus":
        case "minus":
        case "mult":
        case "div":
        case "mod":
        case "band":
        case "bor":
        case "bxor":
        case "bnot":
        case "shl":
        case "shr":
        case "lt":
        case "lteq":
        case "eq":
        case "gt":
        case "gteq":
        case "and":
        case "or":
        case "not":
        case "lenght":
        case "at":
        case "arrow":
        case "either":
        case "if":
        case "while":
        case "new":
        case "str_join":
        case "peek":
        case "addr":
            return node.childs.every(
                (child) => isSideEffectFreeInitializer(child, visiting, locals, fresh));
        case "array":
            return node.childs.every((child) => isTypeToken(child)
                || isSideEffectFreeInitializer(child, visiting, locals, fresh));
        case "group":
        case "block":
        case "ref_block":
        case "word_block":
        case "array_block":
            return node.childs.every(
                (child) => isSideEffectFreeStatement(child, visiting, locals, fresh));
        case "poke": {
            // A poke into a fresh local allocation (a
            // string/array the body itself allocated and
            // never aliased to outside state) writes only
            // memory nobody else can reach yet: building
            // a zero buffer this way is the motivating
            // shape. The address must be the local's own
            // !addr, optionally plus a pure offset, and
            // the value pure. A poke anywhere else --
            // global, parameter, computed address -- is
            // an observable effect.
            if (node.childs.length !== 2) return false;
            const freshBase = (t: Token): boolean => {
                const n = unwrapGroup(t);
                if (n.type === "addr" && n.childs.length === 1) {
                    const w = unwrapGroup(n.childs[0]);
                    return w.type === "word" && fresh.has(w.txt);
                }
                if (n.type === "plus" && n.childs.length === 2) {
                    return (freshBase(n.childs[0])
                        && isSideEffectFreeInitializer(n.childs[1], visiting, locals, fresh))
                        || (freshBase(n.childs[1])
                            && isSideEffectFreeInitializer(n.childs[0], visiting, locals, fresh));
                }
                return false;
            };
            return freshBase(node.childs[0])
                && isSideEffectFreeInitializer(node.childs[1], visiting, locals, fresh);
        }
        case "word": {
            if (!node.childs.every(
                (child) => isSideEffectFreeInitializer(child, visiting, locals, fresh))) {
                return false;
            }
            const definition = getWordDefinition(node.context, node.txt);
            // The array vocabulary word allocates an
            // unreachable array: no observable effect
            // beyond arena consumption, like a literal.
            if (definition === undefined && node.txt === "array") return true;
            if (definition?.type !== "function") return false;
            const signature = node.functionSignature
                ?? (definition.signatures.length === 1
                    ? definition.signatures[0] : undefined);
            if (signature === undefined || signature.isMacro
                || signature.asmMacro || signature.recursive
                || signature.token === undefined) return false;
            if (visiting.has(signature)) return false;
            // Names the body itself defines (parameters and
            // locals, not nested function bodies): writes
            // to those are not observable outside the call.
            const bodyLocals = new Set<string>();
            const collect = (t: Token) => {
                if (t.type === "lit_word") bodyLocals.add(t.txt);
                if (t.type !== "ref_block") t.childs.forEach(collect);
            };
            const body = signature.token.childs.length === 1
                && signature.token.childs[0].type === "ref_block"
                ? signature.token.childs[0].childs
                : signature.token.childs;
            body.forEach(collect);
            visiting.add(signature);
            // Fresh locals: defined in the body with an
            // allocation initializer (string/array
            // literal, str_join, new, array, or a call
            // proven pure returning a string/array --
            // such a call cannot hand back an alias to
            // outside state, since reading a global or a
            // parameter is itself impure here), and every
            // later assignment to the name also allocates
            // fresh. A poke into one writes unreachable
            // memory (see the poke case above).
            const assignments = new Map<string, Token[]>();
            const collectAssign = (t: Token) => {
                if ((t.type === "lit_word" || t.type === "set_word")
                    && t.childs.length === 1) {
                    const list = assignments.get(t.txt) ?? [];
                    list.push(t.childs[0]);
                    assignments.set(t.txt, list);
                }
                if (t.type !== "ref_block") t.childs.forEach(collectAssign);
            };
            body.forEach(collectAssign);
            const isFreshAllocation = (t: Token): boolean => {
                const n = unwrapGroup(t);
                if (n.type === "literal") return n.out === "string";
                if (n.type === "str_join" || n.type === "array"
                    || n.type === "new") {
                    return isSideEffectFreeInitializer(n, visiting, bodyLocals);
                }
                if (n.type === "word"
                    && (n.out === "string" || Array.isArray(n.out))
                    && getWordDefinition(n.context, n.txt)?.type === "function") {
                    return isSideEffectFreeInitializer(n, visiting, bodyLocals);
                }
                return false;
            };
            const freshLocals = new Set<string>();
            for (const [name, inits] of assignments) {
                if (bodyLocals.has(name)
                    && inits.every((init) => !init.grabFromStack
                        && !isTypeToken(init) && isFreshAllocation(init))) {
                    freshLocals.add(name);
                }
            }
            const pure = body.every(
                (child) => isSideEffectFreeStatement(
                    child, visiting, bodyLocals, freshLocals));
            visiting.delete(signature);
            return pure;
        }
        default:
            if (node.type.startsWith("cast_")) {
                return node.childs.every(
                    (child) => isSideEffectFreeInitializer(child, visiting, locals, fresh));
            }
            return false;
    }
}

function isSideEffectFreeStatement(
    token: Token, visiting: Set<object>, locals: Set<string>,
    fresh: Set<string> = new Set(),
): boolean {
    const node = unwrapGroup(token);
    if (node.type === "lit_word") {
        if (node.childs.length === 0) return true;
        if (node.childs.length !== 1) return false;
        const initializer = node.childs[0];
        if (initializer.grabFromStack || isTypeToken(initializer)
            || initializer.type === "rom_array"
            || initializer.type === "ref_block") return true;
        return isSideEffectFreeInitializer(initializer, visiting, locals, fresh);
    }
    if (node.type === "set_word") {
        return locals.has(node.txt) && node.childs.every(
            (child) => isSideEffectFreeInitializer(child, visiting, locals, fresh));
    }
    if (node.type === "inc" || node.type === "dec") {
        return node.childs.length === 1
            && locals.has(node.childs[0].txt);
    }
    if (node.type === "return") {
        return node.childs.every(
            (child) => isSideEffectFreeInitializer(child, visiting, locals, fresh));
    }
    return isSideEffectFreeInitializer(node, visiting, locals, fresh);
}

function deadInitializerMustEvaluate(
    token: Token, def: VarDefinitionSpec | undefined,
): boolean {
    if (token.type !== "lit_word" || def?.type !== "value") return false;
    // No initializer at all (synthetic binder definitions,
    // foreach machinery): nothing to evaluate.
    if (token.childs.length === 0) return false;
    if (token.childs.length !== 1) return true;
    const initializer = token.childs[0];
    // A parameter declaration (grab/type token) and a
    // rom-array table (constant read-only data, a root
    // only when asm names its label) have no initializer
    // effect to evaluate.
    if (initializer.grabFromStack || isTypeToken(initializer)
        || initializer.type === "rom_array"
        || initializer.type === "cast_syntax"
        || initializer.type === "gensym") return false;
    return !isSideEffectFreeInitializer(initializer, new Set(), new Set());
}

function combinedLiteral(template: Token, value: bigint, outType: ValueType): Token {
    const literal = literalOperand(template) ?? template;
    return {
        ...literal,
        type: "literal",
        txt: String(value),
        sourceTxt: CAST_SUFFIX[String(outType)] ? String(value) + " " + CAST_SUFFIX[String(outType)] : String(value),
        internalValueType: outType,
        originalOutType: undefined,
        out: outType,
        ins: [],
        expectedArity: 0,
        expectedArityOut: 1,
        position: "prefix",
        priority: 1000,
        isUserFunction: false,
        metadata: undefined,
        childs: [],
    };
}

function rewriteBinary(token: Token, type: TokenType, left: Token, right: Token) {
    token.type = type;
    token.txt = type === "plus" ? "+" : type === "minus" ? "-" : "*";
    token.sourceTxt = token.txt;
    token.childs = [left, right];
    token.ins = [getReturnTypeOfAWord(left), getReturnTypeOfAWord(right)];
    token.expectedArity = 2;
    token.expectedArityOut = 1;
    token.position = "infix";
    token.priority = type === "mult" ? 90 : 80;
    token.isUserFunction = false;
    token.internalValueType = undefined;
    token.originalOutType = undefined;
    token.functionIndex = undefined;
}

// (x +/- c1) +/- c2 and c2 + (x +/- c1) become x +/- c with
// c combined modulo the result width. The minus form is
// kept when a subtraction produced a small negative total,
// so decrement shapes survive; a wrapped sum of two plus
// constants stays a plus, so index+constant shapes survive.
function reassociateAddSub(token: Token): boolean {
    const [left, right] = token.childs;
    const a = numericLiteralValue(left);
    const b = numericLiteralValue(right);
    let inner: Token;
    let outerConstant: bigint;
    let outerTemplate: Token;
    if (b !== undefined) {
        inner = unwrapGroup(left);
        outerConstant = token.type === "plus" ? b : -b;
        outerTemplate = right;
    } else if (a !== undefined && token.type === "plus") {
        inner = unwrapGroup(right);
        outerConstant = a;
        outerTemplate = left;
    } else {
        return false;
    }
    if (inner.type !== "plus" && inner.type !== "minus") return false;
    const innerA = numericLiteralValue(inner.childs[0]);
    const innerB = numericLiteralValue(inner.childs[1]);
    let x: Token;
    let innerConstant: bigint;
    if (innerB !== undefined) {
        x = inner.childs[0];
        innerConstant = inner.type === "plus" ? innerB : -innerB;
    } else if (innerA !== undefined && inner.type === "plus") {
        x = inner.childs[1];
        innerConstant = innerA;
    } else {
        return false;
    }
    if (!isNumericType(token.out)) return false;
    const outType = token.out!;
    const mask = maskForType(outType);
    if (!isNumericType(unwrapGroup(x).out)) return false;
    const combined = (innerConstant + outerConstant) & mask;
    if (combined === 0n) {
        if (token.out !== unwrapGroup(x).out) return false;
        becomeOperand(token, x);
        return true;
    }
    const signed = combined > mask / 2n ? combined - (mask + 1n) : combined;
    const hadMinus = inner.type === "minus" || token.type === "minus";
    if (signed < 0n && hadMinus) {
        rewriteBinary(token, "minus", unwrapGroup(x),
            combinedLiteral(outerTemplate, -signed, outType));
    } else {
        rewriteBinary(token, "plus", unwrapGroup(x),
            combinedLiteral(outerTemplate, combined, outType));
    }
    return true;
}

// (x * c1) * c2 becomes x * (c1 * c2) modulo the result
// width (Number, or Long when an operand is Long). A
// combined 1 is the multiplication identity (with byte
// promotion to !n, or widening to !l), a combined 0
// discards x only when x is pure.
function reassociateMult(token: Token): boolean {
    const [left, right] = token.childs;
    const a = numericLiteralValue(left);
    const b = numericLiteralValue(right);
    let inner: Token;
    let outerConstant: bigint;
    let outerTemplate: Token;
    if (b !== undefined) {
        inner = unwrapGroup(left);
        outerConstant = b;
        outerTemplate = right;
    } else if (a !== undefined) {
        inner = unwrapGroup(right);
        outerConstant = a;
        outerTemplate = left;
    } else {
        return false;
    }
    if (inner.type !== "mult") return false;
    const innerA = numericLiteralValue(inner.childs[0]);
    const innerB = numericLiteralValue(inner.childs[1]);
    let x: Token;
    let innerConstant: bigint;
    if (innerB !== undefined) {
        x = inner.childs[0];
        innerConstant = innerB;
    } else if (innerA !== undefined) {
        x = inner.childs[1];
        innerConstant = innerA;
    } else {
        return false;
    }
    if (!isNumericType(unwrapGroup(x).out) || !isNumericType(token.out)) return false;
    const outType = token.out!;
    const combined = (innerConstant * outerConstant) & maskForType(outType);
    if (combined === 1n) {
        return multByOne(token, x);
    }
    if (combined === 0n && isPureExpression(x)) {
        foldToLiteral(token, "0", outType);
        return true;
    }
    rewriteBinary(token, "mult", unwrapGroup(x),
        combinedLiteral(outerTemplate, combined, outType));
    return true;
}

// x * 1: identity for a number, the !n promotion for a
// byte, since multiplication always promotes to number.
// x * 1: identity at the result type, the !n promotion
// for a byte multiplied into a number, the !l widening
// for a byte/number multiplied into a Long.
function multByOne(token: Token, x: Token): boolean {
    const kept = unwrapGroup(x);
    if (kept.out === token.out && isNumericType(token.out)) {
        becomeOperand(token, x);
        return true;
    }
    const castMap: Record<string, readonly [TokenType, string]> = {
        number: ["cast_number", "!n"], long: ["cast_long", "!l"],
        sbyte: ["cast_sbyte", "!sb"], snumber: ["cast_snumber", "!sn"],
        slong: ["cast_slong", "!sl"], "2long": ["cast_2long", "!2l"], s2long: ["cast_s2long", "!s2l"],
    };
    const cast = isNumericType(kept.out) && isNumericType(token.out) ? castMap[token.out as string] : undefined;
    if (cast === undefined) return false;
    token.type = cast[0];
    token.txt = cast[1];
    token.sourceTxt = cast[1];
    token.childs = [kept];
    token.ins = [kept.out!];
    token.expectedArity = 1;
    token.expectedArityOut = 1;
    token.position = "postfix";
    token.priority = 100;
    token.isUserFunction = false;
    token.internalValueType = undefined;
    token.originalOutType = undefined;
    token.functionIndex = undefined;
    return true;
}

function optimize(token: Token) {
    // A literal declaration's pattern and template are
    // data; the expansion is optimised where it lands.
    if (token.type === "literal_decl") return;
    switch (token.type) {
        case "plus":
        case "minus":
        case "mult":
        case "div":
        case "mod": {
            const a = numericLiteralValue(token.childs[0]);
            const b = numericLiteralValue(token.childs[1]);
            const outType = isNumericType(token.out) ? token.out! : "number";
            const mask = maskForType(outType);
            if (a !== undefined && b !== undefined) {
                // A Long result truncates a wider Number
                // operand modulo 2^32 before dividing, like
                // the runtime epilogue; plus/minus/mult are
                // already exact under the result mask.
                const t1 = unwrapGroup(token.childs[0]).out!, t2 = unwrapGroup(token.childs[1]).out!;
                const conv = (t: ValueType, v: bigint) => signedValue(outType, signedValue(t, v) & maskForType(outType));
                const dividend = conv(t1, a);
                const divisor = conv(t2, b);
                const aa = dividend, bb = divisor;
                let result: bigint;
                switch (token.type) {
                    case "plus": result = aa + bb; break;
                    case "minus": result = aa - bb; break;
                    case "mult": result = aa * bb; break;
                    // Division by zero folds to the defined
                    // value: quotient all ones, remainder the
                    // dividend, exactly like the runtime.
                    case "div": result = divisor === 0n ? mask : dividend / divisor; break;
                    case "mod": result = divisor === 0n ? dividend : dividend % divisor; break;
                }
                foldToLiteral(token, String(signedValue(outType, result & mask)), outType);
                break;
            }
            const [left, right] = token.childs;
            if (token.type === "plus" || token.type === "minus") {
                if (reassociateAddSub(token)) break;
                // x + 0, 0 + x, x - 0: the literal already
                // adapted to a byte operand where needed, so
                // the result type is the kept operand type.
                if (b === 0n && token.out === unwrapGroup(left).out
                    && isNumericType(token.out)) {
                    becomeOperand(token, left);
                } else if (token.type === "plus" && a === 0n
                    && token.out === unwrapGroup(right).out
                    && isNumericType(token.out)) {
                    becomeOperand(token, right);
                }
            } else if (token.type === "mult") {
                if (reassociateMult(token)) break;
                if (b === 1n) multByOne(token, left);
                else if (a === 1n) multByOne(token, right);
                else if (b === 0n && isNumericType(unwrapGroup(left).out) && isPureExpression(left)) {
                    foldToLiteral(token, "0", outType);
                } else if (a === 0n && isNumericType(unwrapGroup(right).out) && isPureExpression(right)) {
                    foldToLiteral(token, "0", outType);
                }
            } else if (token.type === "div") {
                // x / 1 keeps the dividend type (byte stays
                // byte); x / 0 is the defined all-ones value
                // and discards x only when x is pure. 0 / x
                // is not 0 in general (0 / 0 is all ones).
                if (b === 1n && token.out === unwrapGroup(left).out
                    && isNumericType(token.out)) {
                    becomeOperand(token, left);
                } else if (b === 0n && isNumericType(unwrapGroup(left).out) && isPureExpression(left)) {
                    foldToLiteral(token, String(signedValue(outType, mask)), outType);
                }
            } else if (token.type === "mod") {
                // x % 0 is x by the defined semantics, x % 1
                // is 0 discarding a pure x, and 0 % x is 0
                // for every x, zero included, discarding a
                // pure x.
                if (b === 0n && token.out === unwrapGroup(left).out
                    && isNumericType(token.out)) {
                    becomeOperand(token, left);
                } else if (b === 1n && isNumericType(unwrapGroup(left).out) && isPureExpression(left)) {
                    foldToLiteral(token, "0", outType);
                } else if (a === 0n && isNumericType(unwrapGroup(right).out) && isPureExpression(right)) {
                    foldToLiteral(token, "0", outType);
                }
            }
            break;
        }
        case "band":
        case "bor":
        case "bxor":
        case "shl":
        case "shr": {
            const a = numericLiteralValue(token.childs[0]);
            const b = numericLiteralValue(token.childs[1]);
            const outType = isNumericType(token.out) ? token.out! : "number";
            const mask = maskForType(outType);
            const width = BigInt(widthForType(outType));
            if (a !== undefined && b !== undefined) {
                let result = 0n;
                switch (token.type) {
                    case "band": result = a & b; break;
                    case "bor": result = a | b; break;
                    case "bxor": result = a ^ b; break;
                    case "shl": result = b >= width ? 0n : a << b; break;
                    case "shr": result = b >= width ? 0n : isSignedType(outType) ? signedValue(outType, a) >> b : a >> b; break;
                }
                foldToLiteral(token, String(signedValue(outType, result & mask)), outType);
                break;
            }
            const [left, right] = token.childs;
            const leftType = unwrapGroup(left).out;
            const rightType = unwrapGroup(right).out;
            if (token.type === "shl" || token.type === "shr") {
                // Shift by 0 is the identity at the left type;
                // a literal count at or past the width is the
                // defined 0, discarding a pure left operand.
                if (b === 0n && token.out === leftType && isNumericType(token.out)) {
                    becomeOperand(token, left);
                } else if (b !== undefined && b >= width
                    && isNumericType(leftType) && isPureExpression(left)) {
                    foldToLiteral(token, "0", outType);
                }
            } else if (token.type === "band") {
                // x band 0 is 0 (pure x discarded); x band
                // all-ones is x widened, kept only when the
                // result type already is the kept type.
                if ((a === 0n && isPureExpression(right)) || (b === 0n && isPureExpression(left))) {
                    foldToLiteral(token, "0", outType);
                } else if (b === mask && token.out === leftType && isNumericType(token.out)) {
                    becomeOperand(token, left);
                } else if (a === mask && token.out === rightType && isNumericType(token.out)) {
                    becomeOperand(token, right);
                }
            } else {
                // bor/bxor with 0 is the other operand widened;
                // keep it only at its own type. bor with
                // all-ones is all-ones, discarding a pure side.
                if (b === 0n && token.out === leftType && isNumericType(token.out)) {
                    becomeOperand(token, left);
                } else if (a === 0n && token.out === rightType && isNumericType(token.out)) {
                    becomeOperand(token, right);
                } else if (token.type === "bor"
                    && ((a === mask && isPureExpression(right)) || (b === mask && isPureExpression(left)))) {
                    foldToLiteral(token, String(signedValue(outType, mask)), outType);
                }
            }
            break;
        }
        case "bnot": {
            const a = numericLiteralValue(token.childs[0]);
            if (a !== undefined) {
                const outType = isNumericType(token.out) ? token.out! : "number";
                foldToLiteral(token, String(signedValue(outType, (~a) & maskForType(outType))), outType);
            }
            break;
        }
        case "lt":
        case "lteq":
        case "eq":
        case "gt":
        case "gteq": {
            const rawA = numericLiteralValue(token.childs[0]);
            const rawB = numericLiteralValue(token.childs[1]);
            if (rawA === undefined || rawB === undefined) break;
            // Mixed Number/Long truncates the Number
            // operand modulo 2^32, like the runtime.
            const ct1 = unwrapGroup(token.childs[0]).out!, ct2 = unwrapGroup(token.childs[1]).out!;
            const promoted = promoteNumeric(ct1, ct2);
            const a = signedValue(promoted, signedValue(ct1, rawA) & maskForType(promoted));
            const b = signedValue(promoted, signedValue(ct2, rawB) & maskForType(promoted));
            const result = token.type === "lt" ? a < b
                : token.type === "lteq" ? a <= b
                : token.type === "eq" ? a === b
                : token.type === "gt" ? a > b
                : a >= b;
            foldToLiteral(token, result ? "true" : "false", "bool");
            break;
        }
        case "and":
        case "or": {
            const a = boolLiteralValue(token.childs[0]);
            const b = boolLiteralValue(token.childs[1]);
            if (a !== undefined && b !== undefined) {
                const result = token.type === "and" ? a && b : a || b;
                foldToLiteral(token, result ? "true" : "false", "bool");
                break;
            }
            // Identities keep the other operand. A deciding
            // left literal discards the right operand outright
            // (short-circuit: it never runs); a deciding right
            // literal discards the left only when pure, since
            // the left always runs.
            const [left, right] = token.childs;
            const identity = token.type === "and";
            if (a === identity && unwrapGroup(right).out === "bool") {
                becomeOperand(token, right);
            } else if (b === identity && unwrapGroup(left).out === "bool") {
                becomeOperand(token, left);
            } else if (a === !identity && unwrapGroup(right).out === "bool") {
                foldToLiteral(token, identity ? "false" : "true", "bool");
            } else if (b === !identity && unwrapGroup(left).out === "bool" && isPureExpression(left)) {
                foldToLiteral(token, identity ? "false" : "true", "bool");
            }
            break;
        }
        case "not": {
            const boolValue = boolLiteralValue(token.childs[0]);
            if (boolValue !== undefined) {
                foldToLiteral(token, boolValue ? "false" : "true", "bool");
                break;
            }
            const value = numericLiteralValue(token.childs[0]);
            if (value !== undefined) {
                // ! on a number, byte or Long is 1 - x at
                // the operand width, not a bitwise NOT.
                const outType = isNumericType(token.out) ? token.out! : "number";
                foldToLiteral(token, String(signedValue(outType, (1n - signedValue(outType, value)) & maskForType(outType))), outType);
                break;
            }
            // x ! ! is x: bool flips twice, and numerically
            // 1 - (1 - x) is x modulo the operand width.
            const inner = unwrapGroup(token.childs[0]);
            if (inner.type === "not" && inner.childs.length === 1) {
                const kept = unwrapGroup(inner.childs[0]);
                if ((kept.out === "bool" || isNumericType(kept.out))
                    && token.out === kept.out) {
                    becomeOperand(token, inner.childs[0]);
                }
            }
            break;
        }
        case "cast_byte": case "cast_number": case "cast_long":
        case "cast_sbyte": case "cast_snumber": case "cast_slong":
        case "cast_2long": case "cast_s2long": {
            const outType = token.out!;
            const boolValue = boolLiteralValue(token.childs[0]);
            if (boolValue !== undefined) {
                foldToLiteral(token, boolValue ? "1" : "0", outType);
                break;
            }
            const literal = literalOperand(token.childs[0]);
            const raw = literal !== undefined && /^-?\d+$|^0x[0-9a-fA-F]+$|^0b[01]+$/.test(literal.txt)
                ? parseLiteralBigInt(literal.txt)
                : numericLiteralValue(token.childs[0]);
            if (raw === undefined) break;
            const from = unwrapGroup(token.childs[0]).out!;
            const value = literal !== undefined ? raw : signedValue(from, raw & maskForType(from));
            foldToLiteral(token, String(signedValue(outType, value & maskForType(outType))), outType,
                token.childs[0].sourceTxt + " " + (CAST_SUFFIX[String(outType)] ?? "!n"));
            break;
        }
        case "lenght": {
            const value = stringLiteralValue(token.childs[0]);
            if (value === undefined) break;
            foldToLiteral(token, String(value.length), "number");
            break;
        }
        case "str_join": {
            const a = stringLiteralValue(token.childs[0]);
            const b = stringLiteralValue(token.childs[1]);
            if (a === undefined || b === undefined) break;
            foldToLiteral(token, a + b, "string", '"' + a + b + '"');
            break;
        }
    }
}

function areTypesCompatible(signatureType: ValueType, actualParameter: ValueType): boolean {
    // never is the bottom type: an error expression is
    // compatible with any expected type, never the reverse.
    if (actualParameter === "never") return true;
    if (signatureType instanceof Array && signatureType[0] === "word") {
        if (signatureType[1] === "any" || areTypesEqual(signatureType[1], actualParameter)) return true;
    }
    if (signatureType instanceof Array && signatureType[0] === "syntax") {
        if (signatureType[1] === "any" || areTypesEqual(signatureType[1], actualParameter)) return true;
    }
    return areTypesEqual(signatureType, actualParameter);
}

function getTokenByName(name: string, tokens: Token[]): Token | undefined {
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].txt === name) return tokens[i];
    }
    return undefined;
}

export function typeCheck(token: Token, vocabulary: Vocabulary) {

    // A simBody group was typechecked at registration, in
    // the definition context where the naked name resolves
    // for recursion. A clone regrouped in a macro expansion
    // program is typechecked before that name registers
    // there, so recursing into it reported the recursive
    // call unknown (fact carried into a print expansion).
    if (token.simBody) return;

    // A Syntax subtree spliced into a !syntax template was
    // grouped and typechecked where it was captured; its
    // block contexts are fresh copies whose binders only
    // register when the expansion regroups, so recursing
    // here would report its own binder references unknown.
    // The regroup after the splice typechecks it there.
    if (token.syntaxSplice) return;

    // if some of the childs has no childs we shuld typecheck them because
    // they could be a function with lower priority not grouped and checked yet
    if (token.type !== "word_block" && token.type !== "syntax_block"
        && token.type !== "cast_syntax"
        && token.type !== "literal_decl" && !token.literalPatternBlock
        && !(token.type === "literal" && token.out instanceof Array && token.out[0] === "word")) {
        for (let i = 0; i < token.childs.length; i++) {
            typeCheck(token.childs[i], vocabulary);
        }
    }

    if (token.out === undefined || token.ins === undefined) {
        const instr = vocabulary[token.type];
        if (instr === undefined) {
            logError(token.loc, `unknown keyword '${token.txt}', can't do the typecheck`);
            exit();
        }
        if (token.ins === undefined) token.ins = instr.ins(token);
        if (token.out === undefined) token.out = instr.out(token);

    }

    const arity = getArity(token, vocabulary);
    if (isABlock(token) || token.type === "group") {
        // in block/group the number of ins is not the number of childs
    } else {
        if (arity !== token.childs.length && !(token.type === "literal" && token.out instanceof Array && token.out[0] === "word")) {
            logError(token.loc, `the word '${token.txt}' expects ${arity} parameters, but got ${token.childs.length}`);
            dumpAst(token);
            exit();
        }
    }

    storeSignatureThatMatches(token);

    if (token.type === "new") {
        assertChildNumber(token, 2);
        const childName = token.childs[0];
        // The type name may arrive by splice from the
        // caller (zip's Persona parameter): it resolves
        // where it was written, not only where the
        // template's new was written.
        const structDef = getWordDefinition(token.context, childName.txt)
            ?? (childName.context !== undefined
                ? getWordDefinition(childName.context, childName.txt)
                : undefined);
        if (structDef?.type !== "struct") {
            logError(childName.loc, `cannot find the definition for '${childName.txt}'`);
            exit();
        }

        const varDefElements = structDef.elements;
        const childRecord = token.childs[1];
        if (childRecord.context === undefined) {
            logError(childRecord.loc, `'${childRecord.txt}' does not have a context`);
            exit();
        }

        // Record entries may arrive as a spliced Syntax
        // sequence: a group of field pairs built by a macro
        // (zip accumulating '{campo} {valore}) is the entries
        // themselves, and an empty sequence is no entry.
        const flattenRecordEntries = (entries: AST): AST =>
            entries.flatMap(entry =>
                entry.type === "group"
                    ? flattenRecordEntries(entry.childs)
                    : (entry.type === "block" && entry.childs.length === 0)
                        ? []
                        : [entry]);
        childRecord.childs = flattenRecordEntries(childRecord.childs);

        // check if all of the record entries are in the struct definition
        for (let i = 0; i < childRecord.childs.length; i++) {
            const child = childRecord.childs[i];
            if (child.type !== "lit_word") {
                logError(child.loc, `'${child.txt}' should be a LIT_WORD`);
                exit();
            }
            let found = false;
            for (let j = 0; j < varDefElements.length; j++) {
                if (child.txt === varDefElements[j].name) {
                    if (adaptLiteralToType(child.childs[0], varDefElements[j].def.out, `the field '${child.txt}'`)) {
                        child.ins = [varDefElements[j].def.out];
                        const recordVarDef = childRecord.context.varsDefinition[child.txt];
                        if (recordVarDef?.type === "value") {
                            recordVarDef.out = varDefElements[j].def.out;
                            recordVarDef.internalType = varDefElements[j].def.out;
                        }
                    }
                    const childType = getReturnTypeOfAWord(child.childs[0]);
                    if (areTypesEqual(varDefElements[j].def.out, childType)) {
                        found = true;
                        break;
                    }
                    logError(child.loc, `in struct '${childName.txt}' the component '${child.txt}' is supposed to be '${humanReadableType(varDefElements[j].def.out)}' but here it is '${humanReadableType(childType)}'`);
                    exit();
                }
            }
            if (!found) {
                logError(child.loc, `'${child.txt}' is not part of '${childName.txt}' struct`);
                exit();
            }
        }

        const childNotRecognized = childRecord.childs.find(
            child => !structDef.elements
                .map(component => component.name)
                .includes(child.txt)
        );

        if (childNotRecognized) {
            logError(childNotRecognized.loc, `${childNotRecognized.txt} is not a part of '${childName.txt}'`);
            exit();
        }


    } // end check struct

}

// Labels the compiler still emits itself after END_PRG
// (END_PRG, HEAPSTART), plus the scratch data labels the
// runtime routines own at the end of their naked bodies in
// lib/runtime.cazz (BCD, ASCIIBCD, HEAPSAVE, AUXMUL). A
// naked definition emits its name as a label, so reusing
// one of these names would produce a duplicate label in
// dasm; reject it here with a clear error instead. The
// runtime routine names are not in this list: they are
// naked definitions in lib/runtime.cazz, and redefining one
// is already the duplicate-naked error.
const FIXED_RUNTIME_LABELS = new Set([
    "END_PRG", "HEAPSTART", "BCD", "ASCIIBCD", "HEAPSAVE", "AUXMUL",
    "BCD32", "ASCIIBCD32", "AUXMUL32", "LONGVAL32",
]);

// Groups and typechecks the sim '[ ... ] body of a naked
// definition, at registration time, in the definition
// context: parameters read like in a normal function and
// free names resolve at the definition site, not at the
// caller. The quoted tokens arrive flat (brackets are
// tokens, nested blocks are block tokens whose contents
// are flat sequences in child contexts); grouping them
// with the definitions in scope at this point of the
// program -- every definition registered so far, plus
// the parameters -- gives macro calls inside the body
// the same expansion scope they would have in a normal
// function body written here. The grouped statements
// replace the word_block as the sim token's single
// child, a group marked simBody: the simulator executes
// it as the function body, code generation never emits
// it. A local declared in the body registers in the
// definition context like a normal function local and
// shares the activation frame with the parameters; it
// is marked simOnly so DCE and address assignment leave
// it alone.
function processSimBody(definitionToken: Token, simToken: Token, asmOut: ValueType) {
    const functionName = definitionToken.txt;
    const refBlock = definitionToken.childs[0];
    const wordBlock = simToken.childs[0];
    validateNumericLiterals(wordBlock.childs);
    // The quoted tokens are flat, brackets included:
    // form the nested blocks first, in the definition
    // context, exactly as groupSequence formed the
    // definition body itself at parse time.
    const tokens = groupSequence(
        simToken.loc.filename, wordBlock.childs, S.vocabulary, refBlock.context).childs;

    const rejectAsm = (t: Token) => {
        if (t.type === "asm") {
            logError(t.loc, `'asm' is not allowed inside the sim body of '${functionName}': the sim body is pure Cazzillo, the assembler belongs in the asm clause`);
            exit();
        }
        for (const child of t.childs) rejectAsm(child);
    };
    tokens.forEach(rejectAsm);

    const definitions: Token[] = [];
    for (const [name, def] of Object.entries(definitionToken.context!.varsDefinition)) {
        if (isDefinitionAlias(definitionToken.context!, name)) continue;
        if (def.type === "function") {
            for (const signature of def.signatures) {
                if (signature.token !== definitionToken) definitions.push(signature.token);
            }
        } else {
            definitions.push(def.token);
        }
    }
    definitions.push(...refBlock.childs.filter(isParameter));

    const contextBefore = new Set(Object.keys(refBlock.context!.varsDefinition));
    groupByExpectedArityOutZero(tokens, S.vocabulary, definitions, true);
    for (const [name, def] of Object.entries(refBlock.context!.varsDefinition)) {
        if (!contextBefore.has(name)) def.simOnly = true;
    }

    const group: Token = {
        type: "group",
        txt: wordBlock.txt,
        sourceTxt: wordBlock.sourceTxt,
        loc: simToken.loc,
        childs: tokens,
        context: refBlock.context,
        ins: [],
        out: undefined,
        expectedArity: 0,
        expectedArityOut: 0,
        position: "prefix",
        priority: 150,
        simBody: true,
    };

    // A return inside the body must agree with the asm
    // result type; a return inside a nested function
    // definition belongs to that function.
    const checkReturns = (t: Token) => {
        if (t.type === "ref_block") return;
        if (t.type === "return") {
            const returnOut = t.childs[0]?.out ?? "void";
            if (isNumericValueType(asmOut) && t.childs[0] !== undefined) {
                adaptLiteralToType(t.childs[0], asmOut, `the sim body of '${functionName}'`);
            }
            const adaptedOut = t.childs[0]?.out ?? "void";
            if (!areTypesEqual(asmOut, adaptedOut) && adaptedOut !== "never") {
                logError(t.loc, `the sim body of '${functionName}' returns ${humanReadableType(returnOut)} but its asm clause declares ${humanReadableType(asmOut)}`);
                exit();
            }
        }
        for (const child of t.childs) checkReturns(child);
    };
    tokens.forEach(checkReturns);

    if (isNumericValueType(asmOut) && tokens.length > 0) {
        adaptLiteralToType(tokens[tokens.length - 1], asmOut, `the sim body of '${functionName}'`);
    }
    const simOut = getReturnValueByGroup(group);
    if (!areTypesEqual(asmOut, simOut) && simOut !== "never") {
        logError(simToken.loc, `the sim body of '${functionName}' has type ${humanReadableType(simOut)} but its asm clause declares ${humanReadableType(asmOut)}: the two bodies must agree on the result type`);
        exit();
    }
    group.out = simOut;
    group.expectedArityOut = simOut === "void" ? 0 : 1;
    simToken.childs = [group];
    simToken.ins = [simOut];
    simToken.out = "void";
}

// Direct recursion, stage 1: an ordinary top-level
// definition is pre-registered before its body is
// grouped, with a placeholder signature whose out is
// "never", so the body can call the function itself.
// "never" is the type that already unifies everywhere it
// must (either branches, signature matching, the exit
// check in getReturnValueByRefBlock), so expressions
// containing the self call typecheck against the other
// operands and the concrete exits fix the real type at
// registration. No return type is written in the
// signature, there are no forward declarations, and
// mutual recursion stays impossible: only the function's
// own name is registered early, nothing else, and a call
// to a function defined later is still an unknown word.
// Nested definitions are pre-registered in their own
// context (stage 2), so a nested function can call
// itself and still capture the enclosing locals
// lexically. Macros (Word capture parameters,
// quoted-block body) and naked definitions are not
// pre-registered (their sim body already resolves the
// name at registration).
function typeTextToValueType(text: string, context?: Context): ValueType | undefined {
    const scalar: Record<string, ValueType> = {
        Byte: "byte", SByte: "sbyte", Number: "number", SNumber: "snumber",
        Long: "long", SLong: "slong", "2Long": "2long", S2Long: "s2long",
        Bool: "bool", String: "string", Addr: "addr", any: "any" as ValueType,
    };
    const parts = text.split(" ");
    if (parts.length === 1) {
        if (parts[0] === "Word") return ["word", "any"] as ValueType;
        if (scalar[parts[0]] !== undefined) return scalar[parts[0]];
        const def = getWordDefinition(context, parts[0]);
        if (def?.type === "derived") return def.out;
        return /^[A-Z]/.test(parts[0]) ? ["usertype", parts[0]] as ValueType : undefined;
    }
    const inner = typeTextToValueType(parts.slice(1).join(" "), context);
    if (inner === undefined) return undefined;
    if (parts[0] === "array") return ["array", inner] as ValueType;
    if (parts[0] === "rom-array") return ["romarray", inner] as ValueType;
    if (parts[0] === "Word") return ["word", inner] as ValueType;
    if (parts[0] === "Syntax") return ["syntax", inner] as ValueType;
    return undefined;
}

function maybePreRegisterRecursiveDefinition(
    nameToken: Token, refBlock: Token, vocabulary: Vocabulary) {
    if (nameToken.type !== "lit_word") return;
    // A macro expansion rescan can delete the registration
    // (removeWordsDefinition) and regroup the definition:
    // re-register the same placeholder signature, so self
    // calls keep resolving to it.
    const existingPlaceholder = nameToken.functionSignature?.recursivePlaceholder
        ? nameToken.functionSignature : undefined;
    if (existingPlaceholder !== undefined && nameToken.context !== undefined) {
        // Same context only: a nested definition shadows an
        // outer function of the same name, it does not
        // overload it.
        const present = nameToken.context.varsDefinition[nameToken.txt];
        if (present?.type === "function"
            && present.signatures.includes(existingPlaceholder)) return;
        if (present?.type === "function") {
            existingPlaceholder.index = present.signatures.length;
            cowSignatures(cowFunctionSpec(nameToken.context, nameToken.txt)
                ?? present).push(existingPlaceholder);
        } else if (present === undefined) {
            existingPlaceholder.index = 0;
            cowVarsDefinition(nameToken.context)[nameToken.txt] = {
                type: "function",
                global: nameToken.context.parent === undefined,
                arity: existingPlaceholder.ins.length,
                arityOut: 1,
                position: "prefix",
                internalType: "addr",
                priority: 10,
                isMacro: false,
                naked: false,
                reference: [],
                signatures: [existingPlaceholder],
            };
            refreshDefinitionAliases(nameToken.context, nameToken.txt);
        }
        return;
    }
    // Any definition context: top level or nested inside
    // another function body. The body context is its child.
    if (nameToken.context === undefined) return;
    if (refBlock.context?.parent !== nameToken.context) return;
    const childs = refBlock.childs;
    if (childs.some(child => child.type === "naked" || child.type === "asm"
        || child.type === "sim")) return;
    // A quoted block as the last body element is a macro
    // template: macros are not pre-registered. A !syntax
    // template returning Syntax is a macro too.
    const last = childs.at(-1);
    if (last?.type === "word_block" || last?.type === "cast_syntax") return;
    // Only a body that actually calls itself needs the
    // placeholder: pre-registering every definition would
    // make the parameter scan below guess at bodies that
    // never recurse, where a first local can look exactly
    // like a parameter ('tab rom-array Byte [3 1 4]).
    const callsItself = (t: Token): boolean =>
        (t.type === "word" && t.txt === nameToken.txt)
        || t.childs.some(callsItself);
    if (!childs.some(callsItself)) return;
    const ctors = typeConstructors(vocabulary);
    const toks = childs.map(child => ({ txt: child.txt }));
    // lit_word txt has no quote; restore it for the scan.
    childs.forEach((child, i) => {
        if (child.type === "lit_word") toks[i].txt = "'" + child.txt;
        if (child.type === "word_block") toks[i].txt = "'[";
        if (child.type === "block") toks[i].txt = "[";
    });
    let position: InstructionPosition = "prefix";
    let priority = 10;
    let j = 0;
    while (j < toks.length) {
        const t = toks[j].txt;
        if (t === "infix" || t === "postfix" || t === "prefix") {
            position = t; j++;
        } else if (t === "inline" || t === "noinline") {
            j++;
        } else if (t === "priority") {
            priority = parseInt(toks[j + 1]?.txt ?? "10"); j += 2;
        } else break;
    }
    const ins: ValueType[] = [];
    while (j + 1 < toks.length && /^'[A-Za-z_][\w-]*$/.test(toks[j].txt)) {
        const type = parseTypeExpr(toks, j + 1, ctors);
        // Not a parameter declaration: the body proper
        // starts here (a local declaration, for instance).
        if (type === undefined || type.isUnion) break;
        const valueType = typeTextToValueType(type.members[0], nameToken.context);
        if (valueType === undefined) break;
        // A capitalised word is a user type only when it
        // resolves to a struct definition: a local whose
        // initializer starts with a capitalised constant
        // ('base COLOR00 + ...) is body, not a parameter.
        const innermost = valueType instanceof Array
            && (valueType[0] === "array" || valueType[0] === "romarray")
            ? valueType[1] : valueType;
        if (innermost instanceof Array && innermost[0] === "usertype"
            && getWordDefinition(nameToken.context, innermost[1])?.type !== "struct") break;
        // 'tab rom-array Byte [3 1 4] declares a local table:
        // an array type followed by a value block is body.
        if (valueType instanceof Array
            && (valueType[0] === "array" || valueType[0] === "romarray")
            && toks[type.next]?.txt === "[") break;
        // Word/Syntax capture parameters make it a macro.
        if (containsSyntaxType(valueType)) return;
        if (valueType instanceof Array
            && (valueType[0] === "word"
                || (valueType[0] === "array" && valueType[1] instanceof Array
                    && valueType[1][0] === "word"))) return;
        ins.push(valueType);
        j = type.next;
    }
    const functionName = nameToken.txt;
    // Same context only, as above: nested shadows outer.
    const present = nameToken.context.varsDefinition[functionName];
    if (present !== undefined && present.type !== "function") return;
    // A mixed name still pre-registers its recursive
    // function signature, although a macro signature
    // came first: the placeholder is a function
    // signature, and registration stamps the real
    // macro-ness on it either way.
    if (present?.type === "function" && present.naked) return;
    const signature: FunctionSignature = {
        index: present?.type === "function" ? present.signatures.length : 0,
        ins,
        out: "never",
        token: nameToken,
        address: -1,
        isMacro: false,
        recursivePlaceholder: true,
    };
    if (present?.type === "function") {
        cowSignatures(cowFunctionSpec(nameToken.context, functionName)
            ?? present).push(signature);
    } else {
        cowVarsDefinition(nameToken.context)[functionName] = {
            type: "function",
            global: nameToken.context.parent === undefined,
            arity: ins.length,
            arityOut: 1,
            position,
            internalType: "addr",
            priority,
            isMacro: false,
            naked: false,
            reference: [],
            signatures: [signature],
        };
        refreshDefinitionAliases(nameToken.context, functionName);
    }
    if (position === "postfix" && ins.length > 1) {
        // Recursive multi-parameter postfix: the body is
        // grouped against this placeholder, so the
        // segmentation lookahead gate opens already here.
        S.multiPostfixDefined = true;
    }
    nameToken.functionSignature = signature;
}

function setFunctionDefinition(token: Token) {

    const functionName = token.txt;
    const refBlock = token.childs[0];

    if (token.context === undefined) {
        logError(token.loc, `The token '${token.txt}' does not have a context`);
        exit();
    }

    assertChildNumber(token, [["token", "ref_block"]]);

    // Naked asm function: 'name :[ naked 'x Byte asm Byte [...] ].
    // Input parameters use the classic Cazzillo declaration
    // syntax, exactly like a normal function (the gotoxy
    // form in lib/c64.cazz, whose asm body pops its declared
    // parameters from the data stack); the result type is
    // written after the asm word (asm Byte [...], no type
    // meaning void), uniformly in naked definitions, asm
    // macros and inline asm; no comment inside the body
    // carries signature meaning. Code generation stays
    // naked: arguments are evaluated as usual (on the
    // Cazzillo data stack in the classic path) and then a
    // plain JSR, no prologue or copies; the body pops and
    // pushes exactly what its convention declares, and the
    // parameter names are signature only.
    //
    // A naked definition may also carry one sim clause,
    // sim '[ ... ], a pure Cazzillo body the simulator
    // executes in place of the assembler (the asm clause
    // is ignored there, the sim clause is ignored by code
    // generation). Besides parameters and directives the
    // definition contains uniquely the asm word and
    // optionally the sim word, in either order. The sim
    // body is grouped and typechecked here, at
    // registration, in the definition context, so an
    // error in it is a compile error even when nobody
    // simulates the program.
    const nakedTokens = refBlock.childs.filter(child => child.type === "naked");
    const naked = nakedTokens.length > 0;
    // inline/noinline directives bypassing the zp inlining
    // heuristic. Validated here, in both backends, so the
    // same source compiles everywhere; classic code
    // generation and the simulator then ignore them. A naked
    // body is one labelled routine and an asm macro is
    // already inserted at every call, so a directive on
    // either is a clear error, as on a true macro.
    const inlineTokens = refBlock.childs.filter(child => child.type === "inline");
    const noinlineTokens = refBlock.childs.filter(child => child.type === "noinline");
    if (inlineTokens.length > 1 || noinlineTokens.length > 1) {
        const dup = inlineTokens.length > 1 ? inlineTokens[1] : noinlineTokens[1];
        logError(dup.loc, `duplicate '${dup.type}' directive in the definition of '${functionName}'`);
        exit();
    }
    if (inlineTokens.length > 0 && noinlineTokens.length > 0) {
        logError(noinlineTokens[0].loc, `'${functionName}' cannot be both 'inline' and 'noinline'`);
        exit();
    }
    const inlineDirective: "inline" | "noinline" | undefined =
        inlineTokens.length > 0 ? "inline"
        : noinlineTokens.length > 0 ? "noinline" : undefined;
    if (naked && inlineDirective !== undefined) {
        logError(refBlock.childs.find(child => child.type === inlineDirective)!.loc,
            `'${inlineDirective}' does not apply to naked function '${functionName}': a naked body is emitted once and called by label`);
        exit();
    }
    if (naked) {
        if (nakedTokens.length > 1) {
            logError(nakedTokens[1].loc, `duplicate 'naked' directive in the definition of '${functionName}'`);
            exit();
        }
        if (token.context.parent !== undefined) {
            logError(token.loc, `naked function '${functionName}' must be defined at top level: its name is a global label`);
            exit();
        }
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(functionName)) {
            logError(token.loc, `naked function name '${functionName}' is not a valid assembler label`);
            exit();
        }
        if (FIXED_RUNTIME_LABELS.has(functionName)) {
            logError(token.loc, `naked function '${functionName}' would duplicate the fixed runtime label '${functionName}'`);
            exit();
        }
        const asmTokens = refBlock.childs.filter(child => child.type === "asm");
        const simTokens = refBlock.childs.filter(child => child.type === "sim");
        if (simTokens.length > 1) {
            logError(simTokens[1].loc, `duplicate 'sim' clause in the definition of '${functionName}': a naked function has at most one sim body`);
            exit();
        }
        if (simTokens.length === 1 && simTokens[0].childs[0]?.type !== "word_block"
            && simTokens[0].childs[0]?.simBody !== true) {
            logError(simTokens[0].loc, `'sim' must precede a quoted block: sim '[ ... ]`);
            exit();
        }
        // naked composes with the other definition
        // directives: infix/postfix/prefix and priority are
        // read from the ref_block exactly as for a normal
        // definition (getFunctionPositionFromARefBlock and
        // getPriorityFromARefBlock below), so a naked
        // function can be an operator. The name still has
        // to be a valid assembler label, so symbolic
        // operator names cannot be naked.
        const otherTokens = refBlock.childs.filter(child =>
            child.type !== "naked" && child.type !== "asm" && child.type !== "sim" && !isParameter(child)
            && child.type !== "infix" && child.type !== "postfix"
            && child.type !== "prefix" && child.type !== "priority"
            && child.type !== "inline" && child.type !== "noinline");
        if (asmTokens.length !== 1 || otherTokens.length > 0) {
            logError(token.loc, `naked function '${functionName}' must contain exactly one asm block and at most one sim '[ ... ] clause, plus optional classic parameter declarations and infix/postfix/priority directives`);
            exit();
        }
        const asmToken = asmTokens[0];
        const codeToken = asmToken.childs[0];
        if (codeToken === undefined || (codeToken.type !== "array_block" && codeToken.type !== "literal")) {
            logError(asmToken.loc, `naked function '${functionName}' needs an asm array of strings`);
            exit();
        }
        // Reading the signature here also rejects any
        // leftover signature comment in the body.
        getAsmSignature(codeToken, asmToken);
    }

    const ins = getParametersRequestedByBlock(refBlock);
    // Stage 3: core operator signatures cannot be
    // redefined. A user overload must mention at least
    // one non-core type (a struct such as Decimal).
    if (["+", "-", "*", "/", "%", "inc", "dec"].includes(functionName)
        && ins.every(t => typeof t === "string")) {
        logError(token.loc, `'${functionName}' with core types only would redefine the core signature; an overload must mention a user type`);
        exit();
    }

    // Asm macro: 'poke :[ 'addr Number 'val Byte '[ asm [...] ] ].
    // The same classic parameter syntax as a naked
    // definition, with the asm body quoted instead of
    // direct and no naked directive: the code is inserted
    // at every call instead of living in one place. The
    // recognition is deliberately narrow, so true macros
    // keep their compile-time semantics:
    // - the body is only parameter declarations, optional
    //   infix/postfix/priority directives and one quoted
    //   block holding a single asm;
    // - no parameter is a Word / array Word capture (dec
    //   with 'w Word Number stays a true macro);
    // - the asm text contains no {name} interpolation
    //   (a scalar parameter interpolated at compile time
    //   stays a true macro, as before).
    // Anything else is an ordinary macro or function.
    // In a recognized asm macro the parameters are a
    // runtime signature, checked at the call site like a
    // naked definition, and the result type is written
    // after the asm word.
    // Parameter names are signature only: !name / &name
    // in the body is a clear error, no hidden staging.
    let asmMacroOut: ValueType | undefined;
    if (!naked) {
        const wordBlocks = refBlock.childs.filter(child => child.type === "word_block");
        const otherTokens = refBlock.childs.filter(child =>
            child.type !== "word_block" && !isParameter(child)
            && child.type !== "infix" && child.type !== "postfix"
            && child.type !== "prefix" && child.type !== "priority"
            && child.type !== "inline" && child.type !== "noinline");
        const isWordCapture = (t: ValueType) => containsSyntaxType(t)
            || (t instanceof Array
                && (t[0] === "word" || (t[0] === "array" && t[1] instanceof Array && t[1][0] === "word")));
        if (wordBlocks.length === 1 && otherTokens.length === 0
            && !ins.some(isWordCapture)) {
            const body = asmMacroBody(wordBlocks[0]);
            if (body !== undefined) {
                const { asmToken, codeLines, codeToken } = body;
                const interpolated = codeLines.some(line => /\{[A-Za-z_][A-Za-z0-9_]*\}/.test(line));
                if (!interpolated) {
                    const parameterNames = refBlock.childs.filter(isParameter).map(child => child.txt);
                    for (const line of codeLines) {
                        const match = line.split(";")[0].match(/[!&]([A-Za-z_][A-Za-z0-9_]*)\b/);
                        if (match !== null && parameterNames.includes(match[1])) {
                            logError(asmToken.loc, `asm macro '${functionName}': parameter '${match[1]}' is signature only and is not addressable in the asm body`);
                            exit();
                        }
                    }
                    const signature = getAsmSignature(codeToken, asmToken);
                    asmMacroOut = signature.out;
                }
            }
        }
    }

    // A naked definition's result type is the type after
    // its asm word (void when absent), wherever the sim
    // clause sits: deriving it from the last child would
    // read the sim clause when it comes after the asm.
    const nakedOut: ValueType | undefined = naked
        ? refBlock.childs.find(child => child.type === "asm")!.asmOut ?? "void"
        : undefined;
    // Direct recursion: the placeholder signature
    // pre-registered before the body was grouped, and the
    // self calls that resolved to it. The return type
    // comes from the concrete exits (getReturnValueByBlock
    // skips the exits tied to the self call, whose type is
    // the placeholder "never"); no return type is written
    // in the signature.
    const placeholder = token.functionSignature?.recursivePlaceholder
        || token.functionSignature?.unionPlaceholder
        ? token.functionSignature : undefined;
    const selfCalls: Token[] = [];
    if (placeholder !== undefined) {
        const collectSelfCalls = (t: Token) => {
            if (t.type === "word" && t.functionSignature === placeholder) {
                selfCalls.push(t);
            }
            // A nested definition body is another function:
            // a call there to this name is an ordinary call,
            // not self-recursion of either.
            for (const child of t.childs) {
                if (child.type !== "ref_block") collectSelfCalls(child);
            }
        };
        refBlock.childs.forEach(collectSelfCalls);
    }
    const recursive = selfCalls.length > 0;
    const outType = asmMacroOut ?? nakedOut
        ?? getReturnValueByBlock(refBlock, recursive ? functionName : undefined);
    // A void recursive function (stage 2) has no concrete
    // value exit: its last statement is void (an if whose
    // body ends with the self call as a statement), and
    // the self calls are statements too. The placeholder
    // guessed arityOut 1 while grouping; the definition
    // arityOut is corrected below and the self calls are
    // stamped void, so callers segment them as statements.
    if (recursive && inlineDirective === "inline") {
        logError(refBlock.childs.find(child => child.type === inlineDirective)!.loc,
            `'inline' does not apply to recursive function '${functionName}': a recursive call cannot be inlined into itself`);
        exit();
    }
    if (naked && (ins.some(containsSyntaxType) || containsSyntaxType(outType))) {
        logError(token.loc, `naked function '${functionName}' cannot take or return a Syntax value: Syntax exists only during macro expansion`);
        exit();
    }
    const isMacro = asmMacroOut !== undefined
        || (!naked && (outType?.[0] === "word" || outType?.[0] === "syntax"
            || (outType?.[0] === "array" && outType?.[1][0] === "word")));
    if (inlineDirective !== undefined && isMacro) {
        logError(refBlock.childs.find(child => child.type === inlineDirective)!.loc,
            asmMacroOut !== undefined
                ? `'${inlineDirective}' does not apply to asm macro '${functionName}': its body is already inserted at every call`
                : `'${inlineDirective}' does not apply to macro '${functionName}': a macro already expands at every call`);
        exit();
    }
    const arityOut = outType === "void" ? 0 : 1;
    const position = getFunctionPositionFromARefBlock(refBlock);
    const priority = getPriorityFromARefBlock(refBlock);
    if (position === "postfix" && ins.length > 1) {
        // Open the segmentation lookahead gate (see
        // multiPostfixClaimsAcrossCut): from here on a
        // statement boundary may have to wait for a
        // postfix operator claiming operands across it.
        S.multiPostfixDefined = true;
    }

    // With a placeholder, the definition is the one in
    // this context: a nested recursive function shadows an
    // outer function of the same name instead of
    // overloading it, so do not walk to the parent. The
    // same holds for any nested definition (a local def
    // inside a function): it shadows, it does not add an
    // overload to the outer definition. Only a top-level
    // definition overloads what an include already defined
    // in the global context.
    let presentDefinition = placeholder !== undefined
        || token.context.parent !== undefined
        ? token.context.varsDefinition[functionName] as VarDefinitionFunction | undefined
        : getFunctionDefinition(token);
    // Registration stamps the spec (arityOut, position,
    // priority, isMacro) and appends the signature: copy
    // a shared shell first (macro step 5), in the
    // context that owns the entry.
    if (presentDefinition !== undefined) {
        for (let context: Context | undefined = token.context;
            context !== undefined; context = context.parent) {
            if (context.varsDefinition[functionName] === presentDefinition) {
                presentDefinition = cowFunctionSpec(context, functionName)
                    ?? presentDefinition;
                break;
            }
        }
    }
    // A placeholder that created the definition guessed
    // arityOut 1 (a recursive function returns a value);
    // a plain void function corrects it here.
    if (placeholder !== undefined && presentDefinition !== undefined
        && placeholder.index === 0 && presentDefinition.signatures.length === 1) {
        presentDefinition.arityOut = arityOut;
        presentDefinition.position = position;
        presentDefinition.priority = priority;
    }
    if (presentDefinition !== undefined && (naked || presentDefinition.naked)) {
        logError(token.loc, `naked function '${functionName}' cannot be overloaded or redefined`);
        exit();
    }
    if (presentDefinition !== undefined && asmMacroOut !== undefined
        && presentDefinition.signatures.some(sig => !isMacroSignature(sig))) {
        logError(token.loc, `asm macro '${functionName}' cannot overload a normal function`);
        exit();
    }
    if (presentDefinition !== undefined) {
        if (presentDefinition.arity !== ins.length) {
            logError(token.loc, `The function '${functionName}' needs to have arity ${presentDefinition.arity}, but currently it is ${ins.length}`);
            exit();
        }
        if (presentDefinition.arityOut !== arityOut && asmMacroOut !== undefined) {
            // The call site is segmented by arityOut before
            // a signature is chosen, so asm macro overloads
            // must agree on returning a value or not.
            logError(token.loc, `asm macro '${functionName}' overloads must agree on returning a value or not`);
            exit();
        }
        if (presentDefinition.arityOut !== arityOut && !isMacro) {
            if (arityOut === 0) {
                logError(token.loc, `The function '${functionName}' needs to return a value (as defined before)`);
                exit();
            }
            logError(token.loc, `The function '${functionName}' must not return a value (as defined before)`);
            exit();
        }
        if (presentDefinition.position !== position) {
            logError(token.loc, `The function '${functionName}' must be '${presentDefinition.position}' as the previous definition`);
            exit();
        }
    }
    const wordParamIndex = !isMacro && !naked
        ? ins.findIndex(t => containsSyntaxType(t)
            || (t instanceof Array
                && (t[0] === "word"
                    || (t[0] === "array" && t[1] instanceof Array && t[1][0] === "word"))))
        : -1;
    // The pre-registered placeholder becomes the real
    // signature in place, so the self calls that resolved
    // to it keep pointing at this signature (its own, even
    // among overloads of the same name).
    const signatureToStore: FunctionSignature = placeholder ?? {
        index: 0,
        ins,
        out: outType,
        token,
        address: -1,
    };
    signatureToStore.ins = ins;
    signatureToStore.out = outType;
    signatureToStore.isMacro = isMacro;
    signatureToStore.asmMacro = asmMacroOut !== undefined;
    signatureToStore.inlineDirective = inlineDirective;
    // Tail recursion guarantee: a direct self call in
    // tail position becomes a jump reusing the
    // activation (stage 1 simulator and x86, stage 2
    // the 6502 classic path, which also serves the zp
    // default through its recursive-call fallback;
    // Amiga and Sharp still emit an ordinary call,
    // declared stage limit). Tail position is
    // syntactic, Perekk's rule:
    // the call is the last token of the last block on
    // its path. The last body expression is tail, the
    // branches of an either/cond/if in tail position
    // are tail recursively, and the expression of a
    // return is tail wherever the return stands. A
    // call inside a child token -- n * fact n - 1, an
    // argument, an assignment -- is not tail: work
    // remains after it. This runs at registration,
    // after macro expansion, so a macro generating the
    // call in tail position counts and one burying it
    // in an expression does not.
    if (recursive) {
        const selfCallSet = new Set(selfCalls);
        const markTail = (t: Token, inTail: boolean): void => {
            if (inTail && selfCallSet.has(t)) t.tailCall = true;
            if (t.type === "ref_block" && t !== refBlock) {
                // A nested definition is another function:
                // a call there to this name is ordinary.
                t.childs.forEach(child => markTail(child, false));
                return;
            }
            if (t.type === "return") {
                t.childs.forEach(child => markTail(child, true));
                return;
            }
            if (t.type === "either") {
                markTail(t.childs[0], false);
                markTail(t.childs[1], inTail);
                markTail(t.childs[2], inTail);
                return;
            }
            if (t.type === "if") {
                markTail(t.childs[0], false);
                markTail(t.childs[1], inTail);
                return;
            }
            if (t.type === "block" || t.type === "group"
                || t.type === "ref_block") {
                const body = t.childs.filter(child =>
                    child.type !== "inline" && child.type !== "noinline"
                    && child.type !== "infix" && child.type !== "postfix"
                    && child.type !== "prefix" && child.type !== "priority");
                const last = body.at(-1);
                t.childs.forEach(child =>
                    markTail(child, inTail && child === last));
                return;
            }
            t.childs.forEach(child => markTail(child, false));
        };
        markTail(refBlock, true);
    }
    signatureToStore.recursive = recursive || undefined;
    signatureToStore.tailRecursive =
        selfCalls.some(call => call.tailCall) || undefined;
    signatureToStore.recursivePlaceholder = undefined;
    signatureToStore.unionPlaceholder = undefined;
    signatureToStore.wordParam = wordParamIndex >= 0
        ? {
            name: refBlock.childs.filter(isParameter)[wordParamIndex]?.txt ?? "?",
            type: ins[wordParamIndex],
        }
        : undefined;
    // The self calls were grouped and typechecked with
    // the placeholder out "never": now that the concrete
    // exits have fixed the type, stamp it on them.
    for (const call of selfCalls) {
        call.out = outType;
        call.expectedArityOut = outType === "void" ? 0 : 1;
    }

    // A union definition registers once, with its
    // parameter type sets and written body on the
    // signature; other combinations instantiate from it.
    const unionInfo = pendingUnionDefinitions.get(refBlock);
    if (unionInfo !== undefined) {
        signatureToStore.insSets = unionInfo.parameters
            .map(parameter => parameter.memberTypes);
        signatureToStore.insNames = unionInfo.parameters
            .map(parameter => parameter.written);
        signatureToStore.unionBody = unionInfo.body;
        signatureToStore.unionScopeDefinitions = unionInfo.scopeDefinitions;
        pendingUnionDefinitions.delete(refBlock);
    }
    if (presentDefinition !== undefined) {
        checkSignatureCollision(token, presentDefinition, signatureToStore);
        // The name-level flag only records that some
        // signature expands; this signature's own
        // isMacro, set above, decides its calls.
        presentDefinition.isMacro = presentDefinition.isMacro || isMacro;
    }
    if (placeholder !== undefined) {
        // Already in the definition's signature list.
    } else if (presentDefinition !== undefined) {
        signatureToStore.index = presentDefinition.signatures.length;
        cowSignatures(presentDefinition).push(signatureToStore);
    } else {
        cowVarsDefinition(token.context)[functionName] = {
            type: "function",
            global: token.context.parent === undefined,
            arity: ins.length,
            arityOut,
            position,
            internalType: "addr",
            priority,
            isMacro,
            naked,
            reference: [],
            signatures: [signatureToStore]
        }
    }
    refreshDefinitionAliases(token.context, functionName);
    token.functionSignature = signatureToStore;

    // The sim body is processed after the spec is stored,
    // so the body can call the function itself
    // (recursion): the signature is already known from
    // the parameters and the asm result type.
    if (naked) {
        const simToken = refBlock.childs.find(child => child.type === "sim");
        if (simToken !== undefined && simToken.childs[0]?.simBody !== true) {
            processSimBody(token, simToken, nakedOut!);
        }
    }
}

function setWordDefinition(token: Token) {

    if (token.type !== "lit_word") {
        logError(token.loc, `'${token.txt}' is not a 'LIT WORD'`);
        exit();
    }

    if (token.context === undefined) {
        logError(token.loc, `The token '${token.txt}' does not have a context`);
        exit();
    }

    assertChildNumber(token, 1);

    const child = token.childs[0];
    if (child.out === undefined) {
        logError(child.loc, `The word '${child.txt}' does not have a return value`);
        exit();
    }

    const isUserFunction = child.type === "ref_block";
    if (isUserFunction) {
        setFunctionDefinition(token);
    } else {
        // if (child.internalValueType === undefined) {
        //     logError(child.loc, `the internal type of '${child.txt}' is undefined`);
        //     exit();
        // }
        // A value in a local context shadows an outer
        // function of the same name (a loop binder named
        // like a known function: position decides, the
        // block shadows locally, Perekk 2026-12-25).
        // Redefining in the same context stays an error.
        // The check reads this context's own table directly:
        // getWordDefinition skips record contexts (field
        // names are not variables), which would hide a
        // duplicate field from it.
        const varDef = token.context.varsDefinition[token.txt];
        if (varDef !== undefined) {
            // A spec transported into this context by capture
            // or alias machinery keeps its home context and
            // does not block a definition here; only a
            // definition actually written in this context
            // (a duplicate field included) does.
            const varDefContext = varDef.type === "value"
                ? varDef.token.context
                : varDef.type === "function"
                    ? varDef.signatures[0]?.token.context
                    : undefined;
            if (varDefContext === token.context) {
                const structName = enclosingStructName(token);
                if (structName !== undefined && varDef.type === "value") {
                    logError(token.loc, `duplicate field '${token.txt}' in struct '${structName}'`);
                } else {
                    logError(token.loc, `Can't redefine the word '${token.txt}'`);
                }
                exit();
            }
        }

        cowVarsDefinition(token.context)[token.txt] = {
            type: "value",
            global: token.context.parent === undefined,
            out: child.out,
            token,
            priority: child.priority!,
            internalType: child.internalValueType ?? child.out,
            reference: [],
            address: -1
        };
        refreshDefinitionAliases(token.context, token.txt);

    }


}

function setStructDefinition(token: Token) {

    if (token.type !== "struct") {
        logError(token.loc, `'${token.txt}' is not a 'STRUCT'`);
        exit();
    }

    if (token.context === undefined) {
        logError(token.loc, `The token '${token.txt}' does not have a context`);
        exit();
    }

    assertChildNumber(token, 2);
    if (token.childs[0].internalValueType?.[0] !== "word") {
        logError(token.childs[0].loc, `struct expects the first parameters to be a 'word' but '${token.childs[0].txt}' is a ${humanReadableType(token.childs[0].internalValueType)}`);
        exit();
    }
    if (token.childs[1].type !== "record") {
        logError(token.childs[1].loc, `struct expects the second parameters to be a 'BLOCK' but '${token.childs[1].txt}' is a ${humanReadableToken(token.childs[1].type)}`);
        exit();
    }

    const name = token.childs[0].txt;
    const block = token.childs[1];

    const structDefPresent = getWordDefinition(token.context, name);
    if (structDefPresent !== undefined) {
        logError(token.childs[0].loc, `the word '${name}' was already defined`);
        exit();
    }

    if (block.context === undefined) {
        logError(block.loc, `The context for the block is undefined`);
        exit();
    }

    const elements = [];
    const structName = name;
    for (const [name, varDef] of Object.entries(block.context.varsDefinition)) {
        if (isDefinitionAlias(block.context, name)) continue;
        if (varDef.type !== "function" && containsSyntaxType(varDef.internalType)) {
            logError(varDef.token.loc, `struct '${structName}' cannot have a Syntax field '${name}': Syntax exists only during macro expansion`);
            exit();
        }
        if (varDef.type === "value" || varDef.type === "struct") {
            elements.push({
                name,
                type: varDef.internalType,
                def: varDef,
            });
        }
    }

    if (elements.length === 0) {
        logError(block.loc, `struct '${name}' must declare at least one field: empty structs are not supported`);
        exit();
    }

    const structDef: VarDefinitionStruct = {
        type: "struct",
        global: token.context.parent === undefined,
        out: ["usertype", name],
        token,
        position: "prefix",
        priority: 100,
        internalType: "addr",
        elements,
        reference: []
    };
    cowVarsDefinition(token.context)[name] = structDef;
    refreshDefinitionAliases(token.context, name);
    if (verboseLogging()) console.log("created struct word " + name);
}

function registerDeriveType(token: Token, name: string, baseName: string,
    context: Context | undefined) {
    if (context === undefined) {
        logError(token.loc, `The token '${token.txt}' does not have a context`);
        exit();
    }
    const base = DERIVED_BASES[baseName];
    if (base === undefined) {
        const why = baseName === "Bool"
            ? "Bool has logical semantics a derived type must not inherit"
            : baseName === "Addr" || baseName === "!addr"
            ? "Addr is an address, not a value representation"
            : `'${baseName}' is not a core scalar type`;
        logError(token.loc,
            `derive ${name}: ${why}; the base must be Byte, SByte, Number, SNumber, Long, SLong, 2Long or S2Long`);
        exit();
    }
    const existing = getWordDefinition(context, name);
    if (existing !== undefined) {
        // The same declaration seen again when its token
        // groups after the early registration.
        if (existing.type === "derived" && existing.token === token) return;
        logError(token.loc, `the word '${name}' was already defined`);
        exit();
    }
    const derivedDef: VarDefinitionDerived = {
        type: "derived",
        global: context.parent === undefined,
        out: ["derived", name, base],
        token,
        position: "prefix",
        priority: 100,
        internalType: "addr",
        base,
        reference: []
    };
    cowVarsDefinition(context)[name] = derivedDef;
    refreshDefinitionAliases(context, name);
    if (verboseLogging()) console.log("created derived type " + name);
}

function setDeriveDefinition(token: Token) {
    assertChildNumber(token, 2);
    registerDeriveType(token, token.childs[0].txt,
        token.childs[1].txt, token.context);
}

type ReturnParseBlock = {
    macroExpansion: boolean,
    result: AST
}

function getTokenPriority(token: Token): number {

    if (token.type === "word") {
        const wordDef = getWordDefinition(token.context, token.txt);
        if (wordDef?.type === "function") {
            return wordDef.priority;
        }
    }
    if (token.priority === undefined) {
        logError(token.loc, `'${token.txt}' does not have a priority`);
        exit();
    }

    return token.priority;
}

function parseBlock(ast: AST, vocabulary: Vocabulary, sequence: AST, doTypeCheck: boolean): ReturnParseBlock {

    // A macro with a Syntax parameter captures its
    // argument as written, so the call groups before the
    // operators inside that argument: neg x = 1 captures
    // the "=" node, although "=" outranks neg and would
    // otherwise expand first. Only when every signature
    // captures Syntax is the extent unambiguous; the
    // parameter slice itself defers its macro calls in
    // groupFunctionToken. Inside a deferred capture the
    // ordinary priority grouping already defers, and a
    // Syntax value argument groups as a plain call.
    // An infix or postfix Syntax macro is the mirror
    // image: its left operand is the expression the
    // tighter operators form (`eta >= 18 ? [...]` at
    // priority 40 captures the ">=" node, and `a and b`
    // at 60 binds into it too), so it must not group
    // before them and claim the nearest token. It
    // groups in the priority loop at its own priority,
    // and the tighter operators before it defer their
    // expansion, so the captured node is the call as
    // written, parola ">=", not its __gteq expansion.
    let syntaxInfixTarget: Token | undefined;
    let syntaxInfixPriority = -1;
    if (S.deferMacroExpansion === 0) {
        for (let j = 0; j < ast.length; j++) {
            const token = ast[j];
            if (token.type !== "word") continue;
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type !== "function" || !def.isMacro) continue;
            if (token.childs.length >= def.arity) continue;
            const sigs = def.signatures.filter(
                sig => sig.ins.length === def.arity);
            if (sigs.length === 0 || !sigs.every(sig =>
                sig.ins.some(containsSyntaxType))) continue;
            if (def.position !== "prefix") {
                if (def.priority > syntaxInfixPriority) {
                    syntaxInfixTarget = token;
                    syntaxInfixPriority = def.priority;
                }
                continue;
            }
            const ret = groupFunctionToken(ast, j, vocabulary, sequence);
            if (ret.macroExpansion) {
                // Same contract as a macro expansion in the
                // priority loop: the caller flattens and
                // regroups the whole sequence, blocks and
                // contexts included.
                return { macroExpansion: true, result: ast };
            }
        }
    }

    const priorityList = [...new Set(
        ast.filter(element => element.priority !== undefined)
            .map(element => getTokenPriority(element))
            .sort((a, b) => b - a)
    )];

    for (let i = 0; i < priorityList.length; i++) {
        const priority = priorityList[i];
        for (let j = 0; j < ast.length; j++) {
            //for (let j = ast.length - 1; j >= 0; j--) {
            const token = ast[j];
            //const tokenPosition = token.position; // save the token position since the original token could be replaced by optimization
            if (getTokenPriority(token) !== priority) continue;
            if (token.type === "literal") {
                if (token.out instanceof Array && token.out[0] === "word" && token.out[1] === "any") {
                    const varDef = getWordDefinition(token.context, token.txt);
                    if (varDef?.type === "value") {
                        token.out = ["word", varDef.out];
                    }
                }
                continue;
            }

            if (token.type === "open_brackets" || token.type === "close_brackets") {
                logError(token.loc, `found open or closed brackets in parse, compiler error`);
                exit();
            }

            // Tighter operators left of an infix Syntax
            // macro form its captured operand: group them
            // deferred, as inside a Syntax capture, so
            // the snapshot is the source call.
            const deferLeft = syntaxInfixTarget !== undefined
                && token !== syntaxInfixTarget
                && priority > syntaxInfixPriority
                && j < ast.indexOf(syntaxInfixTarget);
            if (deferLeft) S.deferMacroExpansion++;
            let group: ReturnGroupFunctionToken;
            try {
                group = groupFunctionToken(ast, j, vocabulary, sequence);
            } finally {
                if (deferLeft) S.deferMacroExpansion--;
            }
            if (group.macroExpansion) {
                return {
                    macroExpansion: true,
                    result: group.result
                }
            }

            // Grouping splices the operands into the
            // result, which can sit more than one slot
            // left of j (a postfix operator with several
            // operands): rewind to the result so the scan
            // revisits what follows it at this priority,
            // as a chained postfix needs (`2 1 somma 3
            // somma` groups the first somma, then the
            // second). The loop increment steps past the
            // result itself.
            const resultIndex = ast.indexOf(group.result);
            if (resultIndex >= 0 && resultIndex < j) j = resultIndex;
        }
    }

    if (doTypeCheck) {
        for (let i = 0; i < ast.length; i++) {
            typeCheck(ast[i], vocabulary);
            // optimize(ast[i]);
        }
    }

    return {
        macroExpansion: false,
        result: ast
    };
}

// Name of the struct whose field block contains this token, when
// the token sits in a struct declaration: through the parent
// chain once grouping has linked it, or through the context
// chain while the block is still being parsed.
function enclosingStructName(token: Token): string | undefined {
    for (let t: Token | undefined = token; t !== undefined; t = t.parent) {
        if (t.type === "record" && t.structName !== undefined) return t.structName;
        if (t.type === "record" && t.parent?.type === "struct") {
            return t.parent.childs[0]?.txt;
        }
    }
    for (let ctx = token.context; ctx !== undefined; ctx = ctx.parent) {
        const element = ctx.element;
        if (element?.type === "record" && element.structName !== undefined) {
            return element.structName;
        }
        if (element?.type === "record" && element.parent?.type === "struct") {
            return element.parent.childs[0]?.txt;
        }
    }
    return undefined;
}

function getInsOutArity(sequence: Token[]): { ins: number, out: number } {
    const token = sequence[0];
    if (token.type === "literal") return { ins: 0, out: 1 };
    // A grouped assignment or declaration sitting in a
    // template sequence (a Syntax splice element beside
    // the loop increment) owes no value: its child is
    // the assigned expression.
    if ((token.type === "set_word" || token.type === "lit_word")
        && token.childs.length > 0) {
        return { ins: 0, out: 0 };
    }
    if (token.type === "word") {
        const varDef = getWordDefinition(token.context, token.txt);
        if (varDef === undefined) {
            // Gensym temporary referenced from a !syntax
            // fragment, defined by the outer template:
            // one value, type any until the regroup.
            if (token.metadata?.origin === "gensym") {
                return { ins: 0, out: 1 };
            }
            // Inside a Syntax capture an unknown name may
            // be a binder the receiving macro declares
            // around the captured code (loop body reading
            // its index): one value, type any, resolved
            // where the code lands after the splice. A
            // name nobody binds still errors there, at
            // this position.
            if (S.syntaxCaptureDepth > 0 || token.syntaxBinderReference) {
                token.syntaxBinderReference = true;
                token.out = "any" as ValueType;
                return { ins: 0, out: 1 };
            }
            const structName = enclosingStructName(token);
            if (structName !== undefined && structName === token.txt) {
                logError(token.loc, `struct '${structName}' cannot contain a field of its own type: recursive struct types are not supported`);
            } else if (structName !== undefined) {
                logError(token.loc, `unknown type '${token.txt}' for a field of struct '${structName}': a field type must be defined before the struct that uses it`);
            } else {
                logError(token.loc, `unknown word '${token.txt}'`);
            }
            exit();
        }
        if (varDef.type === "function") {
            // A call already grouped (a Syntax splice
            // element sitting in a template sequence)
            // owes no arguments: its childs are them.
            if (token.childs.length >= varDef.arity && varDef.arity > 0) {
                return { ins: 0, out: varDef.arityOut };
            }
            return { ins: varDef.arity, out: varDef.arityOut };
        } else {
            return { ins: 0, out: varDef.out === "void" ? 0 : 1 };
        }
    }

    // asm arity is defined in the word block that follows;
    // in a naked definition body the asm takes only its
    // code array, the parameters being classic declarations.
    // An asm already grouped -- a Syntax capture element
    // spliced into a template sequence, as in a loop body --
    // carries its code array as first child and owes only
    // the operands it does not already hold, never the
    // token that happens to follow it.
    if (token.type === "asm") {
        const grouped = token.childs.length > 0;
        const { ins, out } = getAsmSignature(grouped ? token.childs[0] : sequence[1], token);
        const owed = token.nakedBody ? 1 : ins.length;
        return { ins: grouped ? Math.max(0, owed - token.childs.length) : owed, out: out === "void" ? 0 : 1 };
    }

    if (token.type === "ref_block" || token.type === "block" ||
        token.type === "record" || token.type === "word_block"
        || token.type === "syntax_block") {
        return { ins: 0, out: 1 };
    }
    if (token.type === "group") {
        // Out is known once the group childs are grouped
        // (groupByExpectedArityOutZero does that first); an
        // empty/statement group produces no value. A sim
        // body group counts as the sim clause's one child
        // even when its type is void, like the quoted
        // block it replaced: a definition carrying it can
        // be flattened and regrouped in a macro expansion
        // scope, where sim must still take its body.
        if (token.simBody) return { ins: 0, out: 1 };
        return { ins: 0, out: token.out === undefined || token.out === "void" ? 0 : 1 };
    }
    // instruction
    if (token.expectedArity === undefined) {
        logError(token.loc, `the arity of '${token.txt}' is undefined`);
        exit();
    }
    if (token.expectedArityOut === undefined) {
        logError(token.loc, `the type result of '${token.txt}' is undefined`);
        exit();
    }

    if (token.type === "either") return { ins: token.expectedArity, out: 0 };
    if (token.type === "error") return { ins: token.expectedArity ?? 1, out: 0 };
    // An instruction already grouped with its arguments
    // (a Syntax capture element spliced into a template
    // sequence) owes no further operands, exactly as a
    // grouped word call above: emit with its byte child
    // is a void statement, not a call still waiting for
    // a value from the next token.
    if (token.childs.length >= token.expectedArity
        && token.expectedArity > 0) {
        return { ins: 0, out: token.expectedArityOut };
    }
    return { ins: token.expectedArity, out: token.expectedArityOut };
}

function getWordUsedButNotDefinedInABlock(token: Token): string[] {
    if (token.type === "word_block") return [];

    const wordsUsed = getTokensRecur(token, (token) => token.type === "word" || token.type === "set_word").map(token => token.txt);

    const wordsDefined = getTokensByTypeRecur(token, "lit_word").map(token => token.txt);
    const wordsUsedButNotDefined = wordsUsed.filter(x => !wordsDefined.includes(x));
    const freeWords = wordsUsedButNotDefined.filter(name => getWordDefinition(token.context, name) === undefined);
    return freeWords;
}

// Multi-parameter postfix lookahead (2026-12-26, Perekk):
// a postfix operator with more than one parameter claims
// values that precede it, and the first of them can sit
// before what the arity balance alone would call the end
// of the current statement (`print 2 1 somma-post`: the
// balance closes after the 2, but somma-post still needs
// it). Segmentation therefore asks, at a candidate cut,
// whether a multi-parameter postfix further along the
// sequence claims operands from before the cut. The
// answer is a static simulation of the values available
// from the cut onward, never a trial parse: parseBlock
// expands macros, registers definitions and exits on
// errors, so it cannot be tried and rolled back.
//
// The gate keeps the old path exact for programs without
// the feature: until a postfix definition with more than
// one parameter is registered in this compilation, this
// returns false immediately. An invocation is recognised
// only through a definition already visible at the cut
// point, so a use before its definition stays an unknown
// word, and the scan stops at barriers (a definition, an
// assignment, an unknown word, the end of the block)
// instead of claiming across them.
function multiPostfixClaimsAcrossCut(
    sequence: AST, from: number, vocabulary: Vocabulary): boolean {
    if (!S.multiPostfixDefined) return false;

    let available = 0;
    for (let k = from; k < sequence.length; k++) {
        const token = sequence[k];

        // Barriers: what follows belongs to another
        // statement or is not yet classifiable here.
        if (token.type === "lit_word" || token.type === "set_word"
            || token.type === "asm" || token.type === "sim"
            || token.type === "open_brackets"
            || token.type === "close_brackets"
            || token.type === "open_ref_brackets"
            || token.type === "open_lit_brackets") {
            return false;
        }

        let ins: number;
        let out: number;
        let position: InstructionPosition;

        if (token.type === "literal" || isABlock(token)
            || token.type === "array_block") {
            ins = 0; out = 1; position = "prefix";
        } else if (token.type === "group") {
            ins = 0;
            out = token.out === undefined || token.out === "void" ? 0 : 1;
            position = "prefix";
        } else if (token.childs.length > 0) {
            // Already grouped node carried into this
            // sequence: one value, no operands to claim.
            ins = 0;
            out = token.out === "void" ? 0 : 1;
            position = "prefix";
        } else if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def === undefined) return false;
            if (def.type !== "function") {
                ins = 0; out = 1; position = "prefix";
            } else {
                // Overloads: the widest signature decides
                // how much the operator can claim.
                ins = Math.max(...def.signatures.map(sig => sig.ins.length));
                out = def.arityOut;
                position = def.position;
            }
        } else {
            const instr = vocabulary[token.type];
            if (instr === undefined) return false;
            const expectedArity = token.expectedArity ?? instr.expectedArity;
            if (expectedArity === undefined) return false;
            ins = expectedArity;
            out = token.expectedArityOut ?? instr.expectedArityOut;
            // either/error count as a value here: in an
            // expression they produce one, and as a
            // statement the simulation only errs toward
            // keeping the sequence open.
            if (token.type === "either" || token.type === "error") out = 1;
            position = token.position ?? instr.position;
        }

        if (position === "postfix" && ins > 1 && available < ins) {
            return true;
        }
        available += out - ins;
    }
    return false;
}

// Pure grouping predicates and the contextual-marker
// rewrite, at module level: groupByExpectedArityOutZero
// runs tens of thousands of times per compile and
// allocated these closures on every call.
const isWordAnyType = (t: ValueType) =>
    t instanceof Array && t[0] === "word" && t[1] === "any";
const isArrayWordAnyType = (t: ValueType) =>
    t instanceof Array && t[0] === "array" && t[1] instanceof Array
    && t[1][0] === "word" && t[1][1] === "any";
const isArraySyntaxAnyType = (t: ValueType) =>
    t instanceof Array && t[0] === "array" && t[1] instanceof Array
    && t[1][0] === "syntax" && t[1][1] === "any";
const isCaptureType = (t: ValueType) =>
    containsSyntaxType(t)
    || (t instanceof Array && (t[0] === "word"
        || (t[0] === "array" && t[1] instanceof Array && t[1][0] === "word")));

const convertMarker = (token: Token) => {
    token.type = "literal";
    token.sourceTxt = `'${token.txt}'`;
    token.internalValueType = ["word", "any"];
    token.out = ["word", "any"];
    token.ins = [];
    token.expectedArity = 0;
    token.expectedArityOut = 1;
    token.position = "prefix";
    token.priority = 1000;
    token.childs = [];
    token.syntaxMarker = true;
};
const isBlockElement = (token: Token | undefined) =>
    token !== undefined
    && (token.type === "block" || token.type === "syntax_block"
        || token.type === "word_block" || token.type === "ref_block"
        || token.type === "record" || token.type === "array_block"
        || token.type === "group");


// ---------------------------------------------------------------------------
// Declarative literals (Perekk, 2027-01-02, slice 1: the
// mechanism). A literal is a macro inside a single token:
// an attached unknown word (25-12-2026) is offered to the
// patterns registered in scope before the unknown-word
// error, and a defined word always wins. The declaration
// is literal plus an unquoted block -- optional priority,
// captures ('giorno Number, 'base Word) and quoted
// separators, then the quoted template. Registration is
// sequential: the pattern enters the context registry
// when the grouping scan reaches the declaration, so a
// use before it is an unknown word, while a literal in a
// macro template resolves where the expansion lands (the
// expansion tokens regroup in the caller context and the
// scan offers them there). Resolution is a list tried in
// priority then registration order; the first syntactic
// match wins and its validation -- the internal macro
// the template calls, rejecting through the error word --
// is definitive, with no fallthrough to later patterns.
// Expansion is purely syntactic: captures are pieces of
// token text, {name} splices the piece, {name #} its
// written length, and the substituted tokens are
// re-tokenised and regrouped from the start, so a/b/c
// through a path pattern becomes a -> b -> c by repeated
// expansion and a capture that is itself a literal form
// expands in turn. A rewrite that repeats a pattern+text
// pair, or nests past the depth cap, is a clear error,
// never a hung compiler.

const LITERAL_DEFAULT_PRIORITY = 50;
const LITERAL_EXPANSION_DEPTH_CAP = 64;

// Patterns visible from a context, in resolution order.
// Cached per context against the registration counter:
// registering anywhere bumps the counter and every cache
// rebuilds on next use, which keeps the common case (no
// literal declared in the program) behind the
// literalPatternsDefined gate in the scan.
const literalPatternsCache = new WeakMap<Context,
    { version: number, patterns: LiteralPattern[] }>();
function literalPatternsInScope(
    context: Context | undefined,
): LiteralPattern[] {
    if (context === undefined) return [];
    const cached = literalPatternsCache.get(context);
    if (cached !== undefined
        && cached.version === S.literalRegistrationIndex) {
        return cached.patterns;
    }
    const patterns: LiteralPattern[] = [];
    for (let ctx: Context | undefined = context;
        ctx !== undefined; ctx = ctx.parent) {
        if (ctx.literalPatterns !== undefined) {
            patterns.push(...ctx.literalPatterns);
        }
    }
    patterns.sort((a, b) =>
        b.priority - a.priority || a.order - b.order);
    literalPatternsCache.set(context, {
        version: S.literalRegistrationIndex, patterns,
    });
    return patterns;
}

// Match one pattern against a whole token text. Number
// is written integer text with optional minus (sign and
// positivity are the library's validation, not the
// pattern's); Word is everything up to the first
// occurrence of the following separator, or the rest of
// the token as the last element. An empty capture never
// matches. Number backtracks its length so a separator
// starting with a digit can still match.
//
// Adjacent captures without a separator (Perekk,
// 2027-01-02): the number is greedy, the word is the
// fallback. A Number next to a Word takes every digit
// of its run and never yields one to the word, so
// 12km is 12+km and a token of digits alone leaves the
// word empty and does not match. A Word next to a
// Number takes the shortest prefix that lets the greedy
// number start, so sprite12 is sprite+12, abc12km is
// abc+12+km and with several digit runs the first one
// wins (a1b2c3d is a+1+b2c3d). The boundary never
// splits a digit run, and the minus belongs to the
// greedy number when it can (abc-5 is abc + -5); a
// declared separator stays a separator. Number next to
// Number and Word next to Word are dead patterns and
// are refused at declaration.
function matchLiteralPattern(
    pattern: LiteralPattern, text: string,
): Map<string, string> | undefined {
    const elements = pattern.elements;
    const captures = new Map<string, string>();
    const matchFrom = (ei: number, pos: number): boolean => {
        if (ei === elements.length) return pos === text.length;
        const element = elements[ei];
        if (element.kind === "separator") {
            return text.startsWith(element.text, pos)
                && matchFrom(ei + 1, pos + element.text.length);
        }
        if (element.capture === "Number") {
            const written = /^-?\d+/.exec(text.substring(pos));
            if (written === null) return false;
            const longest = written[0].length;
            const next = elements[ei + 1];
            // Next to a Word the number is greedy and
            // keeps its whole run; backtracking the
            // length is only for a separator that starts
            // with a digit.
            const shortest = next !== undefined
                && next.kind === "capture"
                ? longest
                : written[0].startsWith("-") ? 2 : 1;
            for (let len = longest; len >= shortest; len--) {
                captures.set(element.name,
                    text.substring(pos, pos + len));
                if (matchFrom(ei + 1, pos + len)) return true;
            }
            captures.delete(element.name);
            return false;
        }
        const next = elements[ei + 1];
        if (next === undefined) {
            if (pos >= text.length) return false;
            captures.set(element.name, text.substring(pos));
            return true;
        }
        if (next.kind === "capture") {
            // Word before a greedy Number: shortest
            // prefix that lets the number start. The
            // boundary cannot split a digit run (the
            // digits belong to the number), nor leave
            // the minus to the word when the number
            // could take it as its sign.
            for (let end = pos + 1; end < text.length; end++) {
                const before = text[end - 1];
                const at = text[end];
                if (/\d/.test(at)
                    && (/\d/.test(before) || before === "-")) {
                    continue;
                }
                captures.set(element.name,
                    text.substring(pos, end));
                if (matchFrom(ei + 1, end)) return true;
            }
            captures.delete(element.name);
            return false;
        }
        const at = text.indexOf(next.text, pos);
        if (at <= pos) return false;
        captures.set(element.name, text.substring(pos, at));
        if (matchFrom(ei + 2, at + next.text.length)) return true;
        captures.delete(element.name);
        return false;
    };
    return matchFrom(0, 0) ? captures : undefined;
}

function literalPatternDisplay(pattern: LiteralPattern): string {
    return pattern.elements.map(element =>
        element.kind === "separator"
            ? JSON.stringify(element.text)
            : `'${element.name} ${element.capture}`).join(" ");
}

// Parse and register one declaration. The block childs
// are flat pattern tokens plus the quoted template; they
// are never grouped as code. Re-registering the very
// same declaration (an expansion-scope template clone or
// a snapshot restore regrouping it) is a no-op; a
// different declaration with the same pattern at the
// same priority is an error naming both, like a
// signature collision, and a different priority is
// explicit shadowing.
function registerLiteralDeclaration(token: Token, block: Token) {
    const form = `literal ['giorno Number "-" 'mese Number '[date {giorno} {mese}]]`;
    const fail = (at: Token, message: string): never => {
        logError(at.loc, `literal: ${message}; the form is ${form}`);
        exit();
    };
    const childs = block.childs;
    let i = 0;
    let priority = LITERAL_DEFAULT_PRIORITY;
    if (childs[0]?.type === "priority") {
        const value = childs[1];
        if (value === undefined || value.type !== "literal"
            || !/^-?\d+$/.test(value.txt)) {
            fail(childs[0], "priority expects an integer");
        }
        priority = parseInt(value.txt, 10);
        i = 2;
    }
    const template = childs[childs.length - 1];
    if (template === undefined || template.type !== "word_block"
        || childs.length - i < 2) {
        fail(token, "expected a pattern and a quoted template");
    }
    const elements: LiteralPattern["elements"] = [];
    const binderNames = new Set<string>();
    for (; i < childs.length - 1; i++) {
        const element = childs[i];
        if (element.type === "literal"
            && element.internalValueType === "string") {
            if (element.txt === "") {
                fail(element, "a separator cannot be empty");
            }
            elements.push({ kind: "separator", text: element.txt });
            continue;
        }
        if (element.type === "lit_word") {
            const capture = childs[i + 1];
            if (capture === undefined
                || (capture.txt !== "Number" && capture.txt !== "Word")
                || i + 1 >= childs.length - 1) {
                fail(element,
                    `capture '${element.txt}' expects Number or Word`);
            }
            if (binderNames.has(element.txt)) {
                fail(element, `capture '${element.txt}' is declared twice`);
            }
            binderNames.add(element.txt);
            elements.push({
                kind: "capture", name: element.txt,
                capture: capture.txt as "Number" | "Word",
            });
            i++;
            continue;
        }
        fail(element,
            `unexpected '${element.sourceTxt}' in the pattern`);
    }
    for (let k = 1; k < elements.length; k++) {
        const previous = elements[k - 1];
        const current = elements[k];
        if (previous.kind !== "capture"
            || current.kind !== "capture"
            || previous.capture !== current.capture) {
            continue;
        }
        // Adjacent captures of different kinds are the
        // greedy-number/fallback-word rule; the same
        // kind twice is a dead pattern: the first
        // capture takes everything and the second is
        // left empty, so it can never match.
        fail(token, previous.capture === "Number"
            ? "Number followed by Number can never match: "
                + "the first capture takes every digit and "
                + "the second is left empty; put a "
                + "separator between them"
            : "Word followed by Word can never match: "
                + "the first capture takes everything and "
                + "the second is left empty; put a "
                + "separator between them");
    }
    const templateText = template.childs
        .map(child => child.sourceTxt).join(" ");
    for (const child of template.childs) {
        for (const name of getVarNamesInText(child.txt)) {
            if (!binderNames.has(name)) {
                fail(child,
                    `the template interpolates {${name}}, which is not a capture of the pattern`);
            }
        }
    }
    const patternText = elements.map(element =>
        element.kind === "separator"
            ? JSON.stringify(element.text)
            : element.capture).join(" ");
    const context = token.context;
    if (context === undefined) return;
    for (const existing of literalPatternsInScope(context)) {
        if (existing.priority !== priority
            || existing.patternText !== patternText) continue;
        if (existing.loc.filename === token.loc.filename
            && existing.loc.row === token.loc.row
            && existing.loc.col === token.loc.col
            && existing.templateText === templateText) {
            return; // the same declaration, regrouped
        }
        logError(token.loc,
            `literal pattern ${literalPatternDisplay({ elements } as LiteralPattern)} at priority ${priority} is already declared at ${existing.loc.filename}:${existing.loc.row}:${existing.loc.col}; the same pattern at the same priority is a collision, give one declaration a different priority to shadow explicitly`);
        exit();
    }
    cowLiteralPatterns(context).push({
        priority,
        order: S.literalRegistrationIndex++,
        loc: token.loc,
        elements,
        template,
        patternText,
        templateText,
    });
    S.literalPatternsDefined = true;
}

// Expand one unknown word token through the first
// matching pattern, or return undefined when none
// matches (the unknown-word error then stands). The
// template is substituted textually -- {name} the
// capture piece, {name #} or {name#} its written length
// -- re-tokenised and regrouped in the token's context,
// exactly where the word was written or landed.
function expandLiteralToken(
    token: Token, vocabulary: Vocabulary,
): Token[] | undefined {
    const text = token.sourceTxt;
    for (const pattern of literalPatternsInScope(token.context)) {
        const captures = matchLiteralPattern(pattern, text);
        if (captures === undefined) continue;
        const key = pattern.order + "\0" + text;
        const chain = token.literalChain ?? [];
        if (chain.includes(key)
            || chain.length >= LITERAL_EXPANSION_DEPTH_CAP) {
            logError(token.loc,
                `literal expansion cycle: '${text}' rewrites itself through the pattern ${literalPatternDisplay(pattern)} declared at ${pattern.loc.filename}:${pattern.loc.row}:${pattern.loc.col}`);
            exit();
        }
        const pieces: { text: string, child: Token }[] = [];
        const templateChilds = pattern.template.childs;
        for (let i = 0; i < templateChilds.length; i++) {
            const child = templateChilds[i];
            const exact = /^\{([A-Za-z_][A-Za-z0-9_-]*)\}$/
                .exec(child.txt)
                // {name #} as written: the spaces split it
                // into '{name' and '#}' template tokens.
                ?? (/^\{([A-Za-z_][A-Za-z0-9_-]*)$/.exec(child.txt)
                    && templateChilds[i + 1]?.txt === "#}"
                    ? /^\{([A-Za-z_][A-Za-z0-9_-]*)$/.exec(child.txt)
                    : null);
            if (exact !== null && captures.has(exact[1])
                && (templateChilds[i + 1]?.txt === "#"
                    || templateChilds[i + 1]?.txt === "#}")) {
                pieces.push({
                    text: String(captures.get(exact[1])!.length),
                    child,
                });
                i++;
                continue;
            }
            let piece = child.sourceTxt;
            piece = piece.replace(
                /\{([A-Za-z_][A-Za-z0-9_-]*)#\}/g,
                (_whole, name: string) =>
                    String(captures.get(name)?.length ?? 0));
            piece = piece.replace(
                /\{([A-Za-z_][A-Za-z0-9_-]*)\}/g,
                (whole, name: string) =>
                    captures.get(name) ?? whole);
            pieces.push({ text: piece, child });
        }
        // Field-path tokens join attached, as in a macro
        // template: {base}/{campo} re-tokenises as a path.
        let source = "";
        pieces.forEach((piece, i) => {
            if (i > 0 && piece.child.type !== "arrow"
                && pieces[i - 1].child.type !== "arrow") {
                source += " ";
            }
            source += piece.text;
        });
        const tokens = tokenizer(
            source, token.loc.filename, vocabulary, true);
        const stamp = (t: Token) => {
            t.loc = token.loc;
            t.literalChain = [...chain, key];
            t.childs.forEach(stamp);
        };
        tokens.forEach(stamp);
        const ast = groupSequence(
            token.loc.filename, tokens, vocabulary, token.context);
        prepareAsmClauses(ast);
        return flattenTokens(ast.childs);
    }
    return undefined;
}

// Does this word match a literal in scope? The macro
// hygiene phase asks it about a template reference: a
// literal form resolves where the expansion lands, not
// where the macro was written, so it is not a free
// reference to resolve in the definition context.
function literalMatchesInScope(
    context: Context | undefined, text: string,
): boolean {
    if (!S.literalPatternsDefined) return false;
    return literalPatternsInScope(context).some(pattern =>
        matchLiteralPattern(pattern, text) !== undefined);
}

function groupByExpectedArityOutZero(sequence: AST, vocabulary: Vocabulary, definitions: AST, doTypeCheck: boolean, syntaxElements = false, elementSequence = false) {
    let childLeft = 0;
    let lastPointer = 0;
    let startingNewSequence = true;
    const currentDefinitions: AST = [];
    // Scope facts (macro step 2): with no definitions
    // accumulated in this sequence yet, the scope prefix
    // is handed down as-is instead of copied by concat
    // at every nested block and macro call. Nothing
    // mutates a definitions array in place (expansions
    // filter it into completeCode first), and the
    // snapshot semantics are kept: definitions added to
    // currentDefinitions later are not in the array
    // already handed down, exactly as with the copy.
    // The concat is cached by currentDefinitions length:
    // it only ever grows by push in this sequence, and
    // nothing mutates a definitions array in place, so
    // every hand-down at the same length is the same
    // snapshot the fresh concat would have made. The
    // uncached form copied the whole scope prefix at
    // every nested block and macro call once the first
    // definition landed in the sequence.
    let scopeCache: AST | undefined = undefined;
    let scopeCacheLength = -1;
    const scopeDefinitions = (): AST => {
        if (currentDefinitions.length === 0) return definitions;
        if (scopeCacheLength !== currentDefinitions.length) {
            const previous = scopeCache;
            const previousLength = scopeCacheLength;
            scopeCache = definitions.concat(currentDefinitions);
            scopeCacheLength = currentDefinitions.length;
            // Register the snapshot as the previous one
            // plus the appended delta, so an expansion
            // against it partitions only the delta
            // (see sequencePartitionFor).
            registerSequenceExtension(scopeCache,
                previous ?? definitions,
                currentDefinitions.slice(
                    previousLength < 0 ? 0 : previousLength));
        }
        return scopeCache!;
    };

    // Macro-call coercion context (2026-12-25, Perekk): a
    // stack of parameter slots still to fill in this
    // sequence. A macro token pushes one slot per ordinal,
    // carrying the parameter types of every signature of
    // that arity; any other prefix token pushes generic
    // slots. The slot on top is consulted when a parameter
    // STARTS, after the previous one has grouped normally:
    // the third parameter is the third grouped parameter,
    // not the third token (`loop i n + 2 [body]`). At an
    // ordinal where every signature says Word any, a plain
    // word is always a name (lit-word), even if already a
    // function or variable: position decides, and the
    // quoted form stays valid unchanged. At an ordinal
    // where every signature says array Word any, a literal
    // block becomes a quoted block, its body raw words.
    // Infix/postfix tokens continue the last filled slot:
    // the right operand of `n + 2` still belongs to the
    // parameter `n` started.
    type MacroSlot = { macro: string, ordinal: number, types: ValueType[] } | undefined;
    let slots: MacroSlot[] = [];
    let lastFilledSlot: MacroSlot = undefined;

    // Contextual markers: in the element sequence of an
    // array Syntax capture, an undefined word occupying a
    // whole element is a DSL keyword of the receiving
    // macro, not a name to resolve: it becomes the
    // lit-word the user could have written ('else'), a
    // Syntax node with no figli and tipo Word, and the
    // macro interprets it. Whole element is the guard:
    // nothing is waiting for an operand or argument (no
    // open slots, no child still owed -- the previous
    // element may be an expression label whose segment
    // the scan has not closed yet) and a marker is
    // followed by a block element or the end of the
    // sequence, as else is
    // followed by its body, or by another undefined bare
    // word: a name list ([nome eta] field names for a zip
    // macro) is markers all the way, and foo bar could not
    // be a valid call either way, foo being undefined. An
    // undefined word inside an
    // expression (x + els), as an operand (print els) or
    // with a value after it (foo 1, indistinguishable
    // from a call) stays the usual unknown-word error,
    // and a defined word stays an ordinary expression:
    // a user 'else 5 makes else a Number label in case,
    // and the marker is then written 'else' explicitly.
    // The bracketed form [else] is the same marker as
    // the single child of a block element.

    // Postfix macro operands precede the macro, so their
    // parameter slots cannot be pushed when the macro token
    // is reached: by then the operand blocks have grouped
    // as ordinary code and an undefined marker word has
    // already errored. A postfix DSL grammar
    // ([nome eta] defines Persona as ["davide" 57] zip)
    // therefore gets its slots from a lookahead: for each
    // postfix macro in the sequence, walk backwards over
    // the values it claims, by arity balance, and assign
    // each operand start its ordinal slot. An operator
    // tighter than the macro continues the operand
    // expression to the left (eta >= 18 and patente as one
    // operand at priority 40); a looser prefix call before
    // the claim (print ... zip) stays outside it. Only
    // capture slots coerce anything; ordinary operands
    // group exactly as before.
    const postfixSlots = new Map<Token, MacroSlot>();
    const postfixMacroTokens = new Set<Token>();
    const postfixClaims: { start: Token, macro: Token }[] = [];
    const postfixPartialClaims = new Map<Token, number>();
    const tokenIO = (token: Token):
        { ins: number, out: number, position: string, priority: number } | undefined => {
        if (token.type === "literal" || isABlock(token)
            || token.type === "array_block" || token.type === "group"
            || token.type === "record") {
            return { ins: 0, out: 1, position: "prefix", priority: 1000 };
        }
        if (token.childs.length > 0) {
            return {
                ins: 0, out: token.out === "void" ? 0 : 1,
                position: "prefix", priority: 1000,
            };
        }
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def === undefined) {
                // A marker or name operand of the postfix
                // grammar: one value, no operands.
                return { ins: 0, out: 1, position: "prefix", priority: 1000 };
            }
            if (def.type !== "function") {
                return { ins: 0, out: 1, position: "prefix", priority: 1000 };
            }
            return {
                ins: Math.max(...def.signatures.map(sig => sig.ins.length)),
                out: def.arityOut, position: def.position,
                priority: def.priority,
            };
        }
        const instr = vocabulary[token.type];
        if (instr === undefined) return undefined;
        const ins = token.expectedArity ?? instr.expectedArity;
        const out = token.expectedArityOut ?? instr.expectedArityOut;
        if (ins === undefined || out === undefined) return undefined;
        return {
            ins, out: (token.type === "either" || token.type === "error") ? 1 : out,
            position: token.position ?? instr.position,
            priority: token.priority ?? instr.priority ?? 10,
        };
    };
    const computedPostfix = new Set<Token>();
    const computePostfixClaim = (z: number) => {
        const macroToken = sequence[z];
        if (macroToken.type !== "word" || computedPostfix.has(macroToken)) return;
        const def = getWordDefinition(macroToken.context, macroToken.txt);
        // Not registered yet (its definition is earlier in
        // this same sequence): retry when the scan gets
        // closer, after that definition segment has cut.
        if (def === undefined) return;
        computedPostfix.add(macroToken);
        if (def.type !== "function" || !def.isMacro
            || def.position !== "postfix" || def.arity === 0) return;
        const sigs = def.signatures.filter(sig => sig.ins.length === def.arity);
        if (sigs.length === 0
            || !sigs.some(sig => isMacroSignature(sig)
                && sig.ins.some(isCaptureType))) return;
        const starts: number[] = [];
        let balance = 0;
        let partial = false;
        for (let k = z - 1; k >= 0 && starts.length < def.arity; k--) {
            // A definition binder or a void call before the
            // claim completes is a statement barrier: the
            // macro is missing operands (a marker omitted
            // from its grammar, say). The operands found
            // still get their slots from the first ordinal,
            // so they group as the grammar they are and
            // the arity error at the macro names the real
            // problem, instead of an unknown field name
            // inside a block nobody captured.
            if (sequence[k].type === "lit_word"
                || sequence[k].type === "set_word") {
                partial = starts.length > 0;
                break;
            }
            const io = tokenIO(sequence[k]);
            if (io === undefined) return;
            if (io.out === 0 && starts.length > 0) {
                partial = true;
                break;
            }
            balance += io.out - io.ins;
            if (balance < 0) break;
            if (balance !== starts.length + 1) continue;
            const prevToken = k > 0 ? sequence[k - 1] : undefined;
            const prev = prevToken !== undefined
                ? tokenIO(prevToken) : undefined;
            // A definition binder ('p ... zip) is not a call
            // claiming the first operand: the postfix result
            // is its initializer, so the claim starts after it.
            if (prev !== undefined && prev.priority > def.priority
                && prevToken!.type !== "lit_word"
                && prevToken!.type !== "set_word"
                && (prev.position === "infix" || prev.position === "postfix"
                    || (prev.position === "prefix" && prev.ins > 0))) {
                continue;
            }
            starts.unshift(k);
        }
        if (starts.length !== def.arity && !partial) return;
        if (partial) postfixPartialClaims.set(macroToken, starts.length);
        postfixMacroTokens.add(macroToken);
        postfixClaims.push({ start: sequence[starts[0]], macro: macroToken });
        starts.forEach((start, ordinal) => {
            if (!postfixSlots.has(sequence[start])) {
                postfixSlots.set(sequence[start], {
                    macro: macroToken.txt, ordinal,
                    types: sigs.flatMap(sig =>
                        sig.insSets?.[ordinal] ?? [sig.ins[ordinal]]),
                });
            }
        });
    };

    // Foreach iterable (2026-12-27, Perekk): an ordinary
    // value position, so any expression producing an
    // array or a string is the iterable -- a call, a
    // string join, an either, an element or field read --
    // not only a variable or a string literal. The
    // extent is cut by arity balance, infix/postfix
    // continuations included, exactly as a macro
    // parameter slice is cut in groupFunctionToken, and
    // the expression is grouped here, before the scan
    // reaches the body: preprocessForeach needs its type
    // to declare the element binder in the body context.
    // A single variable or string literal token is left
    // untouched, so the fast paths keyed on it (counted,
    // dual cursor, static, ROM) see the same token as
    // before. The grouped expression is spliced back as
    // one preGrouped token: the scan counts it as one
    // value and parseBlock claims it as the first child.
    const prepareForeachIterable = (foreachIndex: number) => {
        const foreachToken = sequence[foreachIndex];
        if (foreachToken.childs.length > 0) return;
        let need = 1;
        let pos = foreachIndex + 1;
        while (pos < sequence.length) {
            const t = sequence[pos];
            if (t.type === "lit_word" || t.type === "set_word") {
                logError(t.loc, `foreach iterable cannot contain a definition or an assignment: put the expression in brackets, as in foreach [ ... ] 'i' 'v' [ ... ]`);
                exit();
            }
            const groupedNode = t.childs.length > 0
                && !isABlock(t) && t.type !== "group"
                && t.type !== "array_block" && t.type !== "record"
                && t.type !== "literal";
            // array and error decide their arity from the
            // next token in preprocessTokens, which the
            // scan has not reached yet: array [ ... ] and
            // array Type take one parameter, array N Type
            // two; error takes one or two by form.
            const io = groupedNode
                ? { ins: 0, out: t.out === "void" ? 0 : 1 }
                : t.type === "array"
                    && (sequence[pos + 1]?.type === "block"
                        || sequence[pos + 1]?.type === "array_block"
                        || (sequence[pos + 1] !== undefined
                            && isTypeToken(sequence[pos + 1])))
                    ? { ins: 1, out: 1 }
                    : t.type === "error"
                        ? {
                            ins: resolveErrorArity(t,
                                sequence[pos + 1], sequence[pos + 2]),
                            out: 1,
                        }
                        : getInsOutArity(sequence.slice(pos));
            const out = (t.type === "either" || t.type === "error")
                ? 1 : io.out;
            if (pos === foreachIndex + 1 && out === 0) {
                logError(t.loc, `foreach iterable must be an expression producing an array or a string, but '${t.sourceTxt}' produces no value: put a statement sequence in brackets, as in foreach [ ... ] 'i' 'v' [ ... ]`);
                exit();
            }
            need += io.ins - out;
            pos++;
            if (need <= 0) {
                const nextPosition = pos < sequence.length
                    ? getTokenPosition(sequence.slice(pos)) : "prefix";
                if (nextPosition !== "infix" && nextPosition !== "postfix") break;
            }
        }
        if (need > 0 || pos === foreachIndex + 1) {
            logError(foreachToken.loc, `foreach expects an iterable expression, an index binder, an element binder and a body block: foreach arr 'i' 'v' [ ... ]`);
            exit();
        }
        const indexBinder = sequence[pos];
        const valueBinder = sequence[pos + 1];
        const body = sequence[pos + 2];
        const isBinder = (t: Token | undefined) =>
            t !== undefined && t.type === "literal"
            && t.internalValueType instanceof Array
            && t.internalValueType[0] === "word";
        if (!isBinder(indexBinder) || !isBinder(valueBinder)
            || body === undefined || body.type !== "block") {
            logError(foreachToken.loc, `foreach expects an iterable expression, then the index and element binders and a body block: foreach arr 'i' 'v' [ ... ] (the iterable expression ends where its arity balance closes)`);
            exit();
        }
        const span = sequence.slice(foreachIndex + 1, pos);
        if (span.length === 1
            && ((span[0].type === "word" && span[0].childs.length === 0
                    && getWordDefinition(span[0].context, span[0].txt)?.type === "value")
                || (span[0].type === "literal"
                    && span[0].internalValueType === "string"))) {
            return;
        }
        groupByExpectedArityOutZero(span, vocabulary,
            scopeDefinitions(), doTypeCheck);
        if (span.length !== 1) {
            logError(foreachToken.loc, `foreach iterable must be one expression producing an array or a string: put a statement sequence in brackets, as in foreach [ ... ] 'i' 'v' [ ... ]`);
            exit();
        }
        span[0].preGrouped = true;
        sequence.splice(foreachIndex + 1, pos - foreachIndex - 1, span[0]);
    };

    for (let j = 0; j < sequence.length; j++) {
        let token = sequence[j];

        // A union declaration ('GfxColor [Byte Number])
        // registers the type set and leaves no code: cut
        // both tokens from the sequence. Statement
        // position only, so a parameter or a value
        // assignment is never read as a declaration.
        // Statement position is not just the start of the
        // uncut segment: segmentation is lazy, so a bare
        // value statement (a block, a literal, a word)
        // does not cut the segment the way a definition
        // or a void call does, and a declaration after it
        // sat mid-segment and grouped as a value
        // assignment of the type block (Byte unhandled).
        // Nothing owed and no parameter slot open is the
        // position a definition could start in, whatever
        // shape the previous statement had. Element
        // sequences (Syntax captures, array literals) are
        // not statement sequences: there the same two
        // tokens are grammar elements, and only the
        // segment-start form registers, as before.
        if (token.type === "lit_word"
            && (j === lastPointer
                || (!syntaxElements && !elementSequence
                    && childLeft <= 0 && slots.length === 0))
            && sequence[j + 1]?.type === "block"
            && registerUnionDeclaration(token, sequence[j + 1], vocabulary)) {
            sequence.splice(j, 2);
            j--;
            continue;
        }

        // Bare Word in type position is the produced type
        // of a name: 'var Syntax Word declares a binder
        // capture, 'var Word a plain name parameter. Word
        // is a type constructor of arity one (Word Number,
        // Word any), so without this the bare form would
        // grab the next parameter or the body as its type
        // argument. It is bare exactly when no type
        // argument follows: the next token is another
        // parameter, the body, or the end of the sequence.
        if (token.type === "word_type" && token.childs.length === 0
            && (sequence[j - 1]?.type === "lit_word"
                || sequence[j - 1]?.type === "syntax_type")) {
            const next = sequence[j + 1];
            const nextIsType = next !== undefined
                && (next.grabFromStack === true
                    || next.type === "array" || next.type === "rom_array"
                    || next.type === "any"
                    || (next.type === "word"
                        && getWordDefinition(next.context, next.txt)?.type === "struct"));
            if (!nextIsType) {
                token.bareWordType = true;
                token.expectedArity = 0;
                token.ins = [];
                token.out = ["word", "any"];
            }
        }

        // A postfix macro later in this sequence claims
        // operands starting here or soon: compute its
        // slots before the first operand groups. Its
        // definition may register only after an earlier
        // segment of this sequence cuts, so this runs
        // lazily as the scan advances, not once up front.
        if (token.type === "block" || token.type === "word") {
            for (let z = j + 1; z < sequence.length; z++) {
                // A definition or assignment ahead belongs
                // to a later statement: a postfix macro
                // after it claims operands from there, and
                // its claim is computed when the scan
                // reaches them. The lookahead therefore
                // stays inside the current statement, the
                // same bound the multi-parameter postfix
                // segmentation simulation already uses.
                if (sequence[z].type === "lit_word"
                    || sequence[z].type === "set_word") break;
                computePostfixClaim(z);
            }
        }
        const partialOperands = postfixPartialClaims.get(token);
        if (partialOperands !== undefined) {
            const def = getWordDefinition(token.context, token.txt);
            const arity = def?.type === "function" ? def.arity : partialOperands;
            logError(token.loc,
                `the word ${token.txt} expects ${arity} parameters, but got only ${partialOperands}! ` +
                `Postfix operands must be grouped values before it: a parameter of its grammar is missing`);
            exit();
        }

        if (syntaxElements && slots.length === 0 && childLeft <= 0
            && !token.preGrouped) {
            if (token.type === "word" && !token.txt.startsWith("__")
                && getWordDefinition(token.context, token.txt) === undefined
                && (j === sequence.length - 1
                    || isBlockElement(sequence[j + 1])
                    || (sequence[j + 1].type === "word"
                        && !sequence[j + 1].txt.startsWith("__")
                        && getWordDefinition(sequence[j + 1].context,
                            sequence[j + 1].txt) === undefined))) {
                convertMarker(token);
            } else if (token.type === "block" && token.childs.length === 1
                && token.childs[0].type === "word"
                && !token.childs[0].txt.startsWith("__")
                && getWordDefinition(token.childs[0].context,
                    token.childs[0].txt) === undefined) {
                convertMarker(token.childs[0]);
            }
        }

        // A preGrouped foreach iterable is one value
        // already formed, whatever its head position was:
        // it fills the foreach slot whole.
        const tokenPosition0 = token.preGrouped
            ? "prefix" : getTokenPosition([token]);
        const fillsSlot = tokenPosition0 === "prefix";
        const postfixSlot = postfixSlots.get(token);
        const slot: MacroSlot = postfixSlot
            ?? (fillsSlot ? slots.at(-1) : lastFilledSlot);
        let coerced = false;
        if (fillsSlot && slot !== undefined && !token.preGrouped) {
            // The same contextual marker, in parameter
            // position: a Syntax any parameter of a macro
            // is a place where the receiving macro reads
            // its own grammar, so an undefined word there,
            // followed by a block as else is followed by
            // its body, arrives as the lit-word node, and
            // so does a bare ':' -- a set-word with no
            // name, which is how the tokenizer reads the
            // separator of `cond ? [vero] : [falso]`. The
            // macro validates the marker and errors on it
            // when it is not the one its grammar expects.
            // Only Syntax any admits it: a typed capture
            // (Syntax Bool) keeps the unknown-word error,
            // and a defined word stays an expression.
            const isSyntaxAnyType = (t: ValueType) =>
                t instanceof Array && t[0] === "syntax" && t[1] === "any";
            // Mixed Syntax / non-Syntax overloads, unknown
            // word: a marker for one signature, a name
            // for another, an error for a third. Declared
            // ambiguity, signatures listed, no silent
            // choice (the bracketed form chooses Syntax).
            if (token.type === "word"
                && getWordDefinition(token.context, token.txt) === undefined
                && slot.types.some(t => containsSyntaxType(t))
                && slot.types.some(t => !containsSyntaxType(t))) {
                logError(token.loc,
                    `macro '${slot.macro}' parameter ${slot.ordinal + 1} is ambiguous for the unknown word '${token.txt}': its signatures disagree (${slot.types.map(t => humanReadableType(t)).join(" / ")}); rename or remove one overload`);
                exit();
            }
            if (slot.types.length > 0
                && slot.types.every(isSyntaxAnyType)
                && (isBlockElement(sequence[j + 1])
                    // A postfix operand slot is a fixed
                    // grammar position: the marker there is
                    // followed by the next operand, a name
                    // as often as a block (defines Persona).
                    || postfixSlot !== undefined)) {
                if (token.type === "word"
                    && !token.txt.startsWith("__")
                    && getWordDefinition(token.context, token.txt) === undefined) {
                    convertMarker(token);
                    coerced = true;
                } else if (token.type === "word"
                    && getWordDefinition(token.context, token.txt)?.type === "struct") {
                    // A type name in a Syntax grammar
                    // position (Persona between defines and
                    // as) is not a value expression: it
                    // arrives as the lit-word node, parola
                    // 'Persona', tipo Word, and splicing it
                    // writes the name itself. Not a marker:
                    // the macro may splice it, into
                    // new {tipo} [...] for instance.
                    convertMarker(token);
                    token.syntaxMarker = undefined;
                    coerced = true;
                } else if (token.type === "set_word" && token.txt === "") {
                    token.txt = ":";
                    convertMarker(token);
                    coerced = true;
                }
            }
            const isSyntaxWordType = (t: ValueType) =>
                t instanceof Array && t[0] === "syntax"
                && t[1] instanceof Array && t[1][0] === "word" && t[1][1] === "any";
            const isNameCaptureType = (t: ValueType) =>
                isWordAnyType(t) || isSyntaxWordType(t);
            if (!coerced && slot.types.every(isNameCaptureType)) {
                if (token.type === "word") {
                    // Plain word at a Word or Syntax Word
                    // ordinal: a name by position, known or
                    // not, identical to the quoted form. A
                    // Syntax Word binder arrives as the
                    // lit-word node, parola 'i', tipo Word,
                    // spliceable as a binder ('{var}) or as
                    // the name itself ({var}).
                    token.type = "literal";
                    token.sourceTxt = `'${token.txt}'`;
                    token.out = ["word", "any"];
                    token.ins = [];
                    token.expectedArity = 0;
                    token.expectedArityOut = 1;
                    token.childs = [];
                    if (slot.types.some(isSyntaxWordType)) {
                        token.syntaxBinder = true;
                    }
                    coerced = true;
                } else if (token.type === "literal"
                    && token.sourceTxt.startsWith("'")) {
                    // Quoted form: unchanged (compatibility),
                    // same binder node as the plain form.
                    if (slot.types.some(isSyntaxWordType)) {
                        token.syntaxBinder = true;
                    }
                } else if (token.type === "literal" || isABlock(token)) {
                    logError(token.loc,
                        `macro '${slot.macro}' parameter ${slot.ordinal + 1} expects a word name, but got '${token.sourceTxt}'`);
                    exit();
                }
            } else if (token.type === "word"
                && getWordDefinition(token.context, token.txt) === undefined
                && ((slot.types.some(isSyntaxWordType)
                        && slot.types.some(t => !isSyntaxWordType(t)
                            && !isWordAnyType(t)))
                    || (slot.types.some(isWordAnyType)
                        && slot.types.some(t => !isCaptureType(t))))) {
                // Overloads disagree on this ordinal and the
                // word is unknown: coercing would silently
                // pick the name-capture signature. Refuse
                // clearly; the quoted form chooses explicitly.
                logError(token.loc,
                    `macro '${slot.macro}' parameter ${slot.ordinal + 1} is ambiguous for the unknown word '${token.txt}': its signatures disagree (${slot.types.map(t => humanReadableType(t)).join(" / ")}); quote it ('${token.txt}') to choose the word form`);
                exit();
            }
            if (!coerced && S.deferMacroExpansion === 0
                && slot.types.every(isArrayWordAnyType)
                && token.type === "block") {
                // Not while deferring: a captured body or a
                // !syntax template groups a macro call that
                // expands after the splice, and converting
                // its block arguments to word_block here
                // would flatten as quoted brackets and
                // regroup as a quoted block argument instead
                // of the branch block (cond either corpo).
                // Literal block at an array Word ordinal: a
                // quoted block, body raw, regrouped only
                // when the expansion is parsed as code.
                token.type = "word_block";
                if (!token.sourceTxt.startsWith("'")) {
                    token.sourceTxt = "'" + token.sourceTxt;
                }
                coerced = true;
            }
            // A quoted name at a typed Syntax ordinal is
            // the old spelling of the reference itself
            // (loop 'i' 'w2' '[...]'): the parameter
            // captures the expression w2, exactly as the
            // unquoted form does. Syntax any keeps the
            // lit-word (a marker), Syntax Word is the
            // binder branch above, and a name-capture
            // overload in the mix keeps the quoted form
            // as the explicit choice of that signature.
            const isTypedSyntaxType = (t: ValueType) =>
                t instanceof Array && t[0] === "syntax"
                && t[1] !== "any" && !isSyntaxWordType(t);
            if (!coerced && token.type === "literal"
                && token.sourceTxt.startsWith("'")
                && slot.types.some(isTypedSyntaxType)
                && !slot.types.some(isNameCaptureType)) {
                const def = getWordDefinition(token.context, token.txt);
                if (def?.type === "value") {
                    token.type = "word";
                    token.sourceTxt = token.txt;
                    token.out = def.out;
                    token.ins = [];
                    token.expectedArity = 0;
                    token.expectedArityOut = 1;
                    coerced = true;
                }
            }
            const isSyntaxBlockType = (t: ValueType) =>
                isArraySyntaxAnyType(t)
                || (t instanceof Array && t[0] === "syntax");
            if (!coerced && slot.types.some(isSyntaxBlockType)
                && (token.type === "block" || token.type === "word_block")) {
                // Literal block at a Syntax ordinal: the
                // block stays code, grouped into elements
                // in the caller context below, instead of
                // flattening to raw words. Overloads may
                // disagree as long as only the Syntax
                // signature can take a block (array Syntax
                // against Number); when another capture
                // signature can take it too (array Word),
                // the block does not choose between them.
                const others = slot.types.filter(t => !isSyntaxBlockType(t));
                if (others.some(isCaptureType)) {
                    logError(token.loc,
                        `macro '${slot.macro}' parameter ${slot.ordinal + 1} is ambiguous for a block: its signatures disagree (${slot.types.map(t => humanReadableType(t)).join(" / ")}); rename or remove one overload`);
                    exit();
                }
                if (token.type === "word_block") {
                    // Quoted form '[ ... ]: the contents are
                    // flat tokens, nested brackets included
                    // as open/close tokens. Regain the
                    // bracket structure before element
                    // grouping, exactly as prepareSyntaxCapture
                    // does for a word_block it receives
                    // directly, or a nested block inside the
                    // quoted body reaches grouping as a bare
                    // '[' with no arity.
                    token.childs = groupSequence(token.loc.filename,
                        token.childs, vocabulary, token.context).childs;
                }
                token.type = "syntax_block";
                // A plain Syntax parameter captures one
                // expression, an array Syntax parameter the
                // element sequence: only the sequence form
                // admits contextual markers, so remember
                // which one this block is before grouping.
                token.syntaxSingle = slot.types.every(t => isSyntaxType(t))
                    ? true : undefined;
                // A macro that also takes a Syntax Word
                // binder declares that name around the
                // captured code: defer element grouping
                // until prepareSyntaxCapture knows the
                // binder name and can declare it in the
                // capture context.
                const macroDef = getWordDefinition(token.context, slot.macro);
                if (!token.syntaxSingle
                    && macroDef?.type === "function"
                    && macroDef.signatures.some(sig => sig.ins.some(t =>
                        t instanceof Array && t[0] === "syntax"
                        && t[1] instanceof Array && t[1][0] === "word"
                        && t[1][1] === "any"))) {
                    token.syntaxDeferredCapture = true;
                }
                coerced = true;
            }
        }

        // A declarative literal claims an attached unknown
        // word before the unknown-word error: the first
        // matching pattern in scope expands syntactically
        // and the scan restarts on the substituted tokens,
        // exactly as an arity-zero macro expansion splices.
        // A defined word always wins, a name-capture slot
        // already coerced the word above, and inside a
        // deferred capture the form resolves where the
        // code lands, not where it was captured.
        if (!coerced && !token.preGrouped
            && (token.type === "word" || token.type === "set_word")
            && S.literalPatternsDefined
            && S.deferMacroExpansion === 0
            && S.syntaxCaptureDepth === 0
            && !token.txt.startsWith("__")
            && getWordDefinition(token.context, token.txt) === undefined
            && enclosingStructName(token) === undefined) {
            const expanded = expandLiteralToken(token, vocabulary);
            if (expanded !== undefined) {
                sequence.splice(j, 1, ...expanded);
                j--;
                continue;
            }
        }

        if (!coerced && token.type === "word" && !token.preGrouped) {
            const wordDef = getWordDefinition(token.context, token.txt);

            // preprocess macro with no params. Inside a
            // Syntax capture body or a !syntax template the
            // call stays a call, to expand after the splice.
            const arityZeroSignature = wordDef?.type === "function"
                && wordDef.arity === 0
                ? findSuitableSignature([], wordDef.signatures)
                : undefined;
            if (S.deferMacroExpansion === 0
                && isMacroSignature(arityZeroSignature)) {
                const signature = arityZeroSignature;
                const tokensExpanded = signature?.asmMacro
                    ? flattenTokens([expandAsmMacro(vocabulary, token, signature)])
                    : doMacro(vocabulary, scopeDefinitions(), token);
                // groupByExpectedArityOutZero(tokensExpanded, vocabulary, sequence, true);
                sequence.splice(j, 1, ...tokensExpanded);
                token = sequence[j];
                j--;
                continue;
            }

        }


        if (token.type === "group" && !token.simBody && !token.preGrouped) {
            // Group childs are grouped in the enclosing
            // context (no scope): definitions inside the
            // splice register where the splice sits and stay
            // visible after it, so they join currentDefinitions
            // for a later macro call in this sequence.
            // A simBody group is already grouped and
            // typechecked at registration, in the definition
            // context where the naked name itself resolves
            // for recursion: regrouping a clone carried into
            // a macro expansion program, where that name is
            // not registered yet, reported it unknown
            // (fact carried into a print expansion).
            // When a declaration earlier in this segment
            // has not parsed yet, grouping the group now
            // would expand a macro inside it before that
            // declaration registers, and a reference to it
            // inside the group would read unknown (case:
            // the gensym value declaration, then the either
            // group comparing it). Defer the group childs
            // to parseBlock, after the declaration segment
            // has cut and registered.
            const declaredHere = sequence.slice(lastPointer, j)
                .filter(t => t.type === "lit_word" && t.txt.startsWith("__g"))
                .map(t => t.txt);
            const referencesDeclared = (t: Token): boolean =>
                declaredHere.includes(t.txt)
                || t.childs.some(referencesDeclared);
            if (declaredHere.length > 0
                && token.childs.some(referencesDeclared)) {
                token.groupDeferred = true;
            } else {
                groupByExpectedArityOutZero(token.childs, vocabulary, scopeDefinitions(), doTypeCheck);
                typeCheckGroup(token);
                currentDefinitions.push(...token.childs);
            }
        }

        if (!token.preGrouped) {
            token.position = getTokenPosition(sequence.slice(j));
        }
        const startingIndex = token.preGrouped || token.position === "prefix" ? j : token.position === "infix" ? j - 1 : j - (token.expectedArity ?? 0);

        // Foreach: cut and group the iterable expression
        // before preprocess declares the binders (see
        // prepareForeachIterable above).
        if (token.type === "foreach") prepareForeachIterable(j);

        // An unknown name starting a Syntax capture
        // expression (def A B + 1, B defined later) is a
        // placeholder like inside a captured block: the
        // receiving macro may define names around the
        // code, and validation defers to where it lands.
        if (token.type === "word" && !token.preGrouped
            && slot !== undefined
            && slot.types.some(t => t instanceof Array && t[0] === "syntax"
                && !(t[1] instanceof Array && t[1][0] === "word"))
            && getWordDefinition(token.context, token.txt) === undefined) {
            token.syntaxBinderReference = true;
            token.out = "any" as ValueType;
            token.expectedArity = 0;
            token.expectedArityOut = 1;
            token.position = "prefix";
        }

        // preprocess token
        if (!token.preGrouped && !token.syntaxBinderReference) {
            changeTokenTypeOnContext(vocabulary, token, sequence.slice(startingIndex));
        }
        // A derive declaration registers as soon as the
        // scan reaches it: definition bodies later in the
        // sequence group before the top-level priority
        // loop would group the derive token itself, and a
        // cast or parameter naming the new type inside
        // those bodies must already resolve it. Not inside
        // a deferred capture: there the declaration lands
        // where the code splices, and registers then.
        if (token.type === "derive"
            && S.deferMacroExpansion === 0 && S.syntaxCaptureDepth === 0
            && sequence[j + 1] !== undefined && sequence[j + 2] !== undefined) {
            registerDeriveType(token, sequence[j + 1].txt,
                sequence[j + 2].txt, token.context);
        }
        // A literal declaration registers as soon as the
        // scan reaches it, for the same reason: bodies
        // later in the sequence group before the priority
        // loop groups the declaration itself, and a literal
        // form inside them must already resolve. A use
        // before this point in the scan stays an unknown
        // word: registration is sequential. Not inside a
        // deferred capture: there the declaration lands
        // where the code splices, and registers then.
        if (token.type === "literal_decl"
            && S.deferMacroExpansion === 0 && S.syntaxCaptureDepth === 0
            && sequence[j + 1]?.literalPatternBlock) {
            registerLiteralDeclaration(token, sequence[j + 1]);
        }
        let { ins, out } = token.preGrouped
            ? { ins: 0, out: 1 }
            : getInsOutArity(sequence.slice(j));
        token = sequence[j];

        if (token.type === "syntax_block" && !token.preGrouped) {
            if (token.syntaxDeferredCapture) {
                // A Syntax capture whose macro also takes a
                // Syntax Word binder: its elements group
                // when prepareSyntaxCapture knows the binder
                // name and can declare it in the capture
                // context. A capture nested inside a captured
                // body or a !syntax template groups its
                // elements here instead, under the defer
                // below: macro calls inside stay unexpanded
                // until the splice, but contextual markers
                // (the field names of a zip grammar written
                // in a template) convert now, or the hygiene
                // phase after flattening would read them as
                // free template references.
                token.ins = [];
                token.expectedArity = 0;
                token.out = token.syntaxSingle
                    ? ["syntax", "any"] : ["array", ["syntax", "any"]];
                token.expectedArityOut = 1;
            } else {
                // Group the element sequence in the caller
                // context. Macro calls defer at element
                // level exactly as inside a block element:
                // the snapshot is the call as written
                // (parola "=", not the __eq it expands to),
                // and expansion happens after the splice,
                // in the context where the node lands.
                S.syntaxCaptureDepth++;
                S.deferMacroExpansion++;
                try {
                    groupByExpectedArityOutZero(token.childs, vocabulary,
                        scopeDefinitions(), doTypeCheck,
                        !token.syntaxSingle, true);
                } finally {
                    S.deferMacroExpansion--;
                    S.syntaxCaptureDepth--;
                }
                typeCheckBlock(token);
            }
        }
        if (token.literalPatternBlock && !token.preGrouped) {
            // The pattern block of a literal declaration:
            // pattern text and the quoted template, read at
            // registration, never grouped or typechecked as
            // code. It counts as the declaration's one
            // operand and produces no value of its own.
            token.ins = [];
            token.expectedArity = 0;
            token.out = "void";
            token.expectedArityOut = 1;
        } else if ((token.type === "ref_block" || token.type === "block" || token.type === "record") && !token.preGrouped) {
            // Direct recursion: a top-level definition
            // ('name :[ ... ]) is pre-registered before its
            // body is grouped, so the body can call itself.
            if (token.type === "ref_block" && j > 0) {
                prepareUnionDefinition(sequence[j - 1], token, vocabulary,
                    scopeDefinitions());
                maybePreRegisterRecursiveDefinition(sequence[j - 1], token, vocabulary);
            }
            const childs = token.childs;
            if (token.syntaxSplice) {
                // Already grouped where it was captured;
                // regrouping its statements here would
                // re-register its binders in a fresh context
                // copy and lose them. It regroups for real
                // when the expansion flattens and splices.
            } else if (S.syntaxCaptureDepth > 0 && token.type === "block"
                && !token.syntaxExpansion) {
                S.deferMacroExpansion++;
                try {
                    groupByExpectedArityOutZero(childs, vocabulary, scopeDefinitions(), doTypeCheck);
                } finally {
                    S.deferMacroExpansion--;
                }
            } else {
                groupByExpectedArityOutZero(childs, vocabulary, scopeDefinitions(), doTypeCheck);
            }
            typeCheckBlock(token);
        }
        if (token.type === "array_block" && !token.preGrouped) {
            const childs = token.childs;
            groupByExpectedArityOutZero(childs, vocabulary, scopeDefinitions(), doTypeCheck, false, true);
            typeCheckArrayBlock(token);
        }
        if (token.type === "either") out = (childLeft > 0 ? 1 : 0);
        // error returns never: it counts as a value only where
        // a value is expected, as a statement it produces none.
        if (token.type === "error") out = (childLeft > 0 ? 1 : 0);

        // Advance the parameter-slot stack (see above): this
        // token fills the top slot, then pushes its own
        // parameter slots, macro ordinals when it is a macro.
        if (postfixSlot !== undefined) {
            // An operand of a postfix macro fills that
            // macro's grammar slot, not the enclosing
            // call's parameter slot: print ... zip keeps
            // print's slot for the zip result.
            lastFilledSlot = postfixSlot;
        } else if (postfixMacroTokens.has(token)) {
            if (slots.length > 0) lastFilledSlot = slots.pop();
        } else if (fillsSlot) {
            if (slots.length > 0) slots.pop();
            lastFilledSlot = slot;
        }
        if (ins > 0 && token.position !== "postfix") {
            const firstOrdinal = token.position === "infix" ? 1 : 0;
            const remaining = ins - firstOrdinal;
            if (remaining > 0) {
                const macroDef = token.type === "word"
                    ? getWordDefinition(token.context, token.txt)
                    : undefined;
                if (token.type === "foreach_field") {
                    // Binder ordinals 1..3 are plain names,
                    // like a macro Word ordinal: position
                    // decides, no quotes needed.
                    const ordinalTypes: ValueType[][] = [
                        [], [["word", "any"]], [["word", "any"]],
                        [["word", "any"]], [],
                    ];
                    for (let ordinal = ins - 1; ordinal >= firstOrdinal; ordinal--) {
                        slots.push(ordinalTypes[ordinal].length > 0
                            ? { macro: token.txt, ordinal, types: ordinalTypes[ordinal] }
                            : undefined);
                    }
                } else
                if (macroDef?.type === "function" && macroDef.isMacro) {
                    const sigs = macroDef.signatures.filter(s => s.ins.length === ins);
                    for (let ordinal = ins - 1; ordinal >= firstOrdinal; ordinal--) {
                        slots.push({
                            macro: token.txt,
                            ordinal,
                            types: sigs.flatMap(s =>
                                s.insSets?.[ordinal] ?? [s.ins[ordinal]]),
                        });
                    }
                } else {
                    for (let k = 0; k < remaining; k++) slots.push(undefined);
                    if (token.position === "infix") {
                        // Right operand continues the parameter
                        // the left operand started.
                        slots[slots.length - 1] = lastFilledSlot;
                    }
                }
            }
        }

        if (childLeft > 0 && out === 0) {
            logError(token.loc, `expected a value but '${token.txt}' returns 'void'`);
            exit();
        }

        // A field assignment whose base is itself a
        // field path (p/loc/x: 9): the arrow chain
        // already accounted the base expression, so
        // set_arrow's three operands would count it
        // twice and the value would grab the next
        // statement. Discount the base once.
        if (token.type === "set_arrow"
            && sequence[j - 2]?.type === "arrow") childLeft--;
        // at the start of a new sequence, we dont count out values
        childLeft = childLeft + ins - (startingNewSequence && ins > 0 ? 0 : out);
        if (token.position === "prefix") {
            if (ins > 0 && childLeft < ins) childLeft = ins;
        } else if (token.position === "infix") {
            if (ins > 1 && childLeft < ins - 1) childLeft = ins - 1;
        } else if (token.position === "postfix") {
            // no check for additional parameters
        }

        // naive one:
        // childLeft = childLeft + ins - out;

        //console.log(`${token.txt} ins: ${ins} out: ${out} childleft: ${childLeft}`);
        if ((childLeft <= 0 && !startingNewSequence) || j === sequence.length - 1) {
            let endOfBlock = true;
            if (j < sequence.length - 1) {
                const nextTokenPosition = getTokenPosition(sequence.slice(j + 1));
                if (nextTokenPosition === "infix" || nextTokenPosition === "postfix") {
                    // example 'a 1 + 1 and j is 1
                    endOfBlock = false;
                } else if (ins > 0 && token.position !== "postfix") {
                    endOfBlock = false;
                }

                // check if the next token is a macro call (that could return an infix or postfix operator)
                // example:
                // '++ :[ '[ + ]]
                // print 1 ++ 2
                const nextToken = sequence[j + 1];
                if (nextToken.type === "word") {
                    const wordDef = getWordDefinition(nextToken.context, nextToken.txt);
                    if (wordDef?.type === "function" && wordDef.isMacro && wordDef.position !== "prefix") {
                        endOfBlock = false;
                    }
                }

                // A multi-parameter postfix further along
                // may claim operands from before this cut
                // (`print 2 1 somma-post`): keep the
                // sequence open and let parseBlock group
                // by priority, as it already does for a
                // one-parameter postfix. Gated on a
                // multi-parameter postfix being defined,
                // so other programs segment exactly as
                // before.
                if (endOfBlock
                    && multiPostfixClaimsAcrossCut(sequence, j + 1, vocabulary)) {
                    endOfBlock = false;
                }

                // A computed postfix claim is a grammar
                // span: cutting inside it would separate
                // operands the macro has already claimed
                // by arity balance, markers included --
                // the simulation above cannot see a marker
                // operand yet, because it converts only
                // when the scan reaches it.
                if (endOfBlock && postfixClaims.some(claim => {
                    const start = sequence.indexOf(claim.start);
                    const macro = sequence.indexOf(claim.macro);
                    return start >= 0 && start <= j && j < macro;
                })) {
                    endOfBlock = false;
                }

            }
            // if there is one more token that give one result on the stack before the end
            // this could be part of current sequence as return value of the block
            if (j === sequence.length - 2) {
                const nextToken = sequence[j + 1];
                if (nextToken.type === "ref_block" || nextToken.type === "block" ||
                    nextToken.type === "record" || nextToken.type === "word_block" || nextToken.type === "word"
                    || nextToken.type === "group") {

                    const freeWords = nextToken.type === "word" ? [nextToken.txt] : getWordUsedButNotDefinedInABlock(nextToken);
                    const currentlyDefinedWords = sequence.slice(lastPointer, j + 1)
                        .filter(token => token.type === "lit_word" || token.syntaxBinder
                            || (token.type === "literal" && token.internalValueType?.[0] === "word"))
                        .map(token => token.txt);
                    const wordsInBlockDefinedCurrently = freeWords.filter(x => currentlyDefinedWords.includes(x));

                    // If there are words in the block that are defined in the current sequence
                    // we must parse it before the block.
                    // If there are not such words we can grab the last item in the sequence as child.
                    // A Syntax Word binder in the segment
                    // (def B 10) defines a name the last
                    // item may reach through a macro body
                    // defined earlier (saluta printing B):
                    // parse the segment first so the
                    // definition registers before the last
                    // item is scanned.
                    if (wordsInBlockDefinedCurrently.length === 0
                        && !sequence.slice(lastPointer, j + 1)
                            .some(token => token.syntaxBinder)) {
                        endOfBlock = false;
                    }
                } else {
                    const { ins, out } = getInsOutArity(sequence.slice(j + 1));
                    if (ins === 0 && out === 1) endOfBlock = false
                }
            }

            // we check if the remaning part of the sequence yield a value, it could be the
            // return value for the block
            // as in the example :['tio Termios syscall4 54 0 21505 tio !addr]
            // in this case we get childLeft = 0 at token "21505" but the last two tokens are needed
            // if (j < sequence.length - 2) {
            //     if (sequence[j + 2].position === "infix" || sequence[j + 2].position === "postfix") {
            //         endOfBlock = false;
            //     } else if (ins > 0 && token.position !== "postfix") {
            //         endOfBlock = false;
            //     }
            // }

            if (endOfBlock) {
                childLeft = 0;
                slots = [];
                lastFilledSlot = undefined;
                //console.log("----------");
                let toParse = sequence.slice(lastPointer, j + 1);
                const numberToParse = toParse.length;
                //dumpSequence(toParse, `from ${lastPointer} to ${j} :`);
                if (toParse.length === 1 && toParse[0].type === "block") {
                    // already parsed
                    sequence.splice(lastPointer, numberToParse, ...toParse);
                    j = lastPointer + toParse.length - 1;
                    lastPointer = lastPointer + toParse.length;
                } else {
                    const parseResult = parseBlock(toParse, vocabulary, scopeDefinitions(), doTypeCheck);
                    if (parseResult.macroExpansion) {
                        const flattenedTokens = flattenTokens(parseResult.result);
                        const flattenedSet = new Set<Token>();
                        const collectFlattened = (t: Token) => {
                            flattenedSet.add(t);
                            t.childs.forEach(collectFlattened);
                        };
                        flattenedTokens.forEach(collectFlattened);
                        for (let i = 0; i < flattenedTokens.length; i++) {
                            removeWordsDefinition(flattenedTokens[i], flattenedSet);
                        }
                        sequence.splice(lastPointer, numberToParse, ...flattenedTokens);
                        j = lastPointer - 1;
                    } else {
                        currentDefinitions.push(...toParse);
                        sequence.splice(lastPointer, numberToParse, ...toParse);
                        j = lastPointer + toParse.length - 1;
                        lastPointer = lastPointer + toParse.length;
                    }

                }
                startingNewSequence = true;
            }
        } else {
            startingNewSequence = false;
        }
    }
}

function createNewContext(parent: Context | undefined): Context {
    return {
        parent,
        element: undefined,
        varsDefinition: {},
        level: parent === undefined ? 0 : parent.level + 1
    };
}

function groupSequence(filename: string, program: AST, vocabulary: Vocabulary, startingContext?: Context): Token {

    let currentContext: Context = startingContext ? startingContext : createNewContext(undefined);
    const ast: AST = [];
    const stack: { pos: number, context: Context, loc: Location, type: TokenType }[] = [];
    let inLitBlock: "NO" | Number = "NO";
    for (let j = 0; j < program.length; j++) {
        const token = program[j];
        if (token.type === "open_brackets") {
            stack.push({ pos: ast.length, context: currentContext, loc: token.loc, type: token.type });
            if (inLitBlock !== "NO") {
                ast.push(token);
                continue;
            }
            currentContext = createNewContext(currentContext);
        } else if (token.type === "open_ref_brackets") {
            stack.push({ pos: ast.length, context: currentContext, loc: token.loc, type: token.type });
            if (inLitBlock !== "NO") {
                ast.push(token);
                continue;
            }
            currentContext = createNewContext(currentContext);
        } else if (token.type === "open_lit_brackets") {
            const pos = ast.length;
            stack.push({ pos, context: currentContext, loc: token.loc, type: token.type });
            if (inLitBlock !== "NO") {
                ast.push(token);
                continue;
            }
            // dont need new context here !
            //currentContext = createNewContext(currentContext);
            inLitBlock = pos;
        } else if (token.type === "close_brackets") {
            const state = stack.pop();
            if (state === undefined) {
                logError(token.loc, "close brackets not bilanced");
                exit();
            }
            const matchingType = state.type;
            if (matchingType === "open_lit_brackets" && inLitBlock === state.pos) inLitBlock = "NO";
            if (inLitBlock !== "NO") {
                ast.push(token);
                continue;
            }

            const matchingIndex = state.pos;
            const matchingLoc = state.loc;
            const sequence = ast.splice(matchingIndex, j - matchingIndex + 1);
            // in word block every word context is the context of the block;
            // a Syntax splice node inside quoted code (a
            // generated macro's body) keeps the context it
            // was captured in, so its names resolve where
            // they were written
            if (matchingType === "open_lit_brackets") sequence.forEach(token => {
                if (!token.syntaxSplice) token.context = currentContext;
            });
            // Flat field-path tokens join attached in the
            // block text, s/nome, never s / nome.
            const joinFlat = (pick: (t: Token) => string) => sequence
                .map((t, i) => (i > 0 && t.type !== "arrow"
                    && sequence[i - 1].type !== "arrow" ? " " : "")
                    + pick(t)).join("");
            const blockToken: Token = {
                type: matchingType === "open_ref_brackets" ? "ref_block" :
                    (matchingType === "open_lit_brackets" ? "word_block" : "block"),
                loc: matchingLoc,
                txt: (matchingType === "open_ref_brackets" ? ":" : "") + "[" + joinFlat(t => t.txt) + "]",
                sourceTxt: (matchingType === "open_ref_brackets" ? ":" : matchingType === "open_lit_brackets" ? "'" : "") + "[" + joinFlat(t => t.sourceTxt) + "]",
                childs: sequence,
                position: "prefix",
                context: currentContext,
                ins: [],
                out: undefined,
                priority: 10,
                functionIndex: undefined,
                internalValueType: undefined,
                isUserFunction: undefined
            };
            // A word_block shares the enclosing context, so
            // it does not own it: recording it as the
            // context's element would replace the enclosing
            // block/prog identity every later token in that
            // context is attributed to.
            if (matchingType !== "open_lit_brackets") {
                currentContext.element = blockToken;
            }
            ast.push(blockToken);
            currentContext = state.context;
        } else if (token.type === "group" && inLitBlock === "NO") {
            // Transparent group: childs are grouped with the
            // enclosing context (brackets inside still open
            // their own contexts), no new context for the
            // group itself. A Syntax splice group is the
            // exception: its tokens were captured in the
            // caller context and must keep resolving there,
            // not in the template context they land in (a
            // deferred "=" element is unknown in the cond
            // template context, where core definitions were
            // not transported).
            const groupContext = token.syntaxSplice
                ? token.context ?? currentContext : currentContext;
            const inner = groupSequence(filename, token.childs, vocabulary, groupContext);
            const tokenToPush = { ...token, childs: inner.childs };
            addInstrData(tokenToPush, vocabulary);
            tokenToPush.context = groupContext;
            ast.push(tokenToPush);
        } else {
            const tokenToPush = { ...token };
            if (token.syntaxSplice && token.childs.length > 0) {
                // Already grouped where it was captured:
                // keep its context, signature and type.
                // Reassigning the enclosing template context
                // would lose the caller definitions its
                // head resolves through.
            } else if (token.type === "literal") {
                createLiteralFromToken(tokenToPush, token.internalValueType);
            } else {
                addInstrData(tokenToPush, vocabulary);
            }
            tokenToPush.context = token.syntaxSplice || token.flatSplice
                ? token.context ?? currentContext : currentContext;
            ast.push(tokenToPush);
            // Register a derive declaration in the context
            // it is written in, as soon as the flat scan
            // reaches it: definition bodies later in the
            // program group before the declaration token
            // itself would, and a cast or parameter naming
            // the new type there must already resolve it.
            // Inside a quoted block it is template text,
            // registering when the expansion regroups.
            if (token.type === "derive" && inLitBlock === "NO"
                && S.deferMacroExpansion === 0 && S.syntaxCaptureDepth === 0
                && program[j + 1] !== undefined && program[j + 2] !== undefined) {
                registerDeriveType(tokenToPush, program[j + 1].txt,
                    program[j + 2].txt, currentContext);
            }
        }
    }

    const state = stack.pop();
    if (state !== undefined) {
        const token = program[state.pos];
        logError(token.loc, "open brackets not bilanced");
        exit();
    }

    const prog: Token = {
        loc: { col: 1, row: 1, filename },
        txt: "[PROG]",
        sourceTxt: "[PROG]",
        type: "prog",
        internalValueType: "void",
        ins: [],
        out: undefined,
        isUserFunction: false,
        priority: 0,
        position: "prefix",
        functionIndex: undefined,
        childs: ast,
        context: currentContext
    };

    return prog;
}

function changeTokenTypeOnContext(vocabulary: Vocabulary, token: Token, ast: AST) {
    if (ast.length === 0) return;
    const instr = vocabulary[token.type];
    if (instr === undefined) return;
    if (instr.preprocessTokens) instr.preprocessTokens(ast, vocabulary);
}

// Parse-time preparation of asm clauses and naked/sim
// placement, on the grouped-but-not-yet-regrouped token
// sequences groupSequence produces. Runs in parse() on
// the source program and again in doMacro() on a macro
// expansion, whose tokens are re-tokenised from the
// expansion text and would otherwise lose every mark
// made here (asm result type, naked body, gotoxy input
// signature): a macro may generate a whole naked
// definition, an asm macro definition or a gotoxy-form
// definition, and the generated definition must reach
// registration in the same shape as a written one.
function prepareAsmClauses(astProgram: Token) {
    // The asm result type is syntax after the asm word:
    // asm Byte [...] returns a byte, asm [...] with no
    // type is void. Consume the type token here, on the
    // flat sequences groupSequence produced (definition
    // bodies, quoted macro bodies still flat with their
    // brackets, ordinary code), before grouping needs the
    // asm arity and before the naked/gotoxy shape checks
    // below look at what follows the asm token. The type
    // token is removed from the sequence and recorded on
    // the asm token; clones and macro splices carry it.
    const asmOutTypes: Record<string, ValueType> = {
        Byte: "byte", Number: "number", Long: "long", SByte: "sbyte", SNumber: "snumber", SLong: "slong", "2Long": "2long", S2Long: "s2long", Bool: "bool", String: "string", Addr: "addr",
    };
    const consumeAsmOutTypes = (token: Token) => {
        const isCodeStart = (t: Token | undefined) => t !== undefined
            && (t.type === "block" || t.type === "array_block" || t.type === "open_brackets"
                || (t.type === "literal" && t.out === "string"));
        for (let i = 0; i < token.childs.length; i++) {
            const child = token.childs[i];
            if (child.type !== "asm") continue;
            const next = token.childs[i + 1];
            const after = token.childs[i + 2];
            if (isCodeStart(next)) continue; // asm [...] : void
            if (next !== undefined && isCodeStart(after)) {
                if (next.txt === "Void") {
                    logError(next.loc, `'asm Void' is not a result type: write asm [...] with no type for a void result`);
                    exit();
                }
                const derivedDef = getWordDefinition(next.context, next.txt);
                const out = asmOutTypes[next.txt]
                    ?? (derivedDef?.type === "derived" ? derivedDef.out : undefined);
                if (out === undefined) {
                    logError(next.loc, `unsupported asm result type '${next.txt}': use Byte, Number, Long, Bool, String, Addr or a derived type after asm, or no type for void`);
                    exit();
                }
                child.asmOut = out;
                token.childs.splice(i + 1, 1);
            } else if (next !== undefined && asmOutTypes[next.txt] !== undefined) {
                logError(child.loc, `asm ${next.txt} expects its code array after the result type: asm ${next.txt} [...]`);
                exit();
            }
            // Anything else after asm is left to the
            // existing grouping errors (missing code array).
        }
        for (const child of token.childs) consumeAsmOutTypes(child);
    };
    consumeAsmOutTypes(astProgram);
    // The naked directive is only meaningful inside a
    // function definition body: 'name :[ naked asm [...] ].
    // Anywhere else it would silently do nothing, so reject
    // it with a clear error. A macro may generate a whole
    // naked definition: inside a quoted template the
    // tokens are still flat (brackets are tokens, nothing
    // is grouped), so the definition shape is recognised
    // in the flat sequence -- a naked/sim direct child of
    // a :[ ... ] sequence preceded by the definition name,
    // at any depth. A naked/sim among the first-level
    // children of the macro body is a fragment, not a
    // definition, and stays an error: the generated
    // definition is validated at registration after the
    // expansion (top level, label name, duplicates), and
    // prepareAsmClauses runs again on the expansion
    // tokens, so the marks made here in the template are
    // only shape validation; the expansion re-derives
    // them on its own re-tokenised tokens.
    const checkQuotedPlacement = (wordBlock: Token) => {
        const flattenGroups = (seq: Token[]): Token[] =>
            seq.flatMap(t => t.type === "group" ? flattenGroups(t.childs) : [t]);
        const seq = flattenGroups(wordBlock.childs);
        const isOpen = (t: Token) => t.type === "open_brackets"
            || t.type === "open_ref_brackets" || t.type === "open_lit_brackets";
        type Frame = { definition: boolean, hasNaked: boolean };
        const stack: Frame[] = [];
        for (let i = 0; i < seq.length; i++) {
            const token = seq[i];
            if (token.type === "ref_block") {
                // Grouped definition body inside the quoted
                // sequence (captured/flattened forms): the
                // generic check with the preceding name as
                // grandparent recognises the shape.
                for (const child of token.childs) {
                    checkNakedPlacement(child, token, seq[i - 1]);
                }
                continue;
            }
            if (token.type === "block" || token.type === "word_block" || token.type === "record") {
                checkNakedPlacement(token, wordBlock, undefined);
                continue;
            }
            if (isOpen(token)) {
                const definition = token.type === "open_ref_brackets"
                    && seq[i - 1]?.type === "lit_word";
                let hasNaked = false;
                if (definition) {
                    let depth = 1;
                    for (let j = i + 1; j < seq.length && depth > 0; j++) {
                        if (isOpen(seq[j])) depth++;
                        else if (seq[j].type === "close_brackets") depth--;
                        else if (depth === 1 && seq[j].type === "naked") hasNaked = true;
                    }
                }
                stack.push({ definition, hasNaked });
                continue;
            }
            if (token.type === "close_brackets") {
                stack.pop();
                continue;
            }
            const frame = stack.at(-1);
            if (token.type === "naked" && !frame?.definition) {
                logError(token.loc, `'naked' is only allowed in a function definition: a macro may generate a whole naked definition, not a naked fragment: 'name :[ naked asm [...] ]`);
                exit();
            }
            if ((token.type === "inline" || token.type === "noinline") && !frame?.definition) {
                logError(token.loc, `'${token.type}' is only allowed in a function definition: a macro may generate a whole definition carrying it, not a fragment: 'name :[ ${token.type} 'x Number x + 1 ]`);
                exit();
            }
            if (token.type === "sim") {
                if (!frame?.definition || !frame.hasNaked) {
                    logError(token.loc, `'sim' is only allowed in a naked function definition: 'name :[ naked sim '[ ... ] asm [...] ]`);
                    exit();
                }
                if (seq[i + 1]?.type !== "open_lit_brackets") {
                    logError(token.loc, `'sim' must precede a quoted block: sim '[ ... ]`);
                    exit();
                }
            }
            if (token.type === "asm" && frame?.definition && frame.hasNaked) {
                token.nakedBody = true;
            }
        }
    };
    const checkNakedPlacement = (token: Token, parent: Token | undefined, grandparent: Token | undefined) => {
        if (token.type === "word_block") {
            checkQuotedPlacement(token);
            return;
        }
        if (token.type === "ref_block" && token.childs.some(child => child.type === "naked")) {
            for (const child of token.childs) {
                if (child.type === "asm") child.nakedBody = true;
            }
        }
        // Direct asm in a normal function definition, the
        // gotoxy form: classic parameters, one asm block,
        // then the parameter names feeding it
        // ('gotoxy :[ 'x Byte 'y Byte asm [...] x y ]).
        // The asm inputs are the declared parameters;
        // mark the asm token with the derived signature
        // before grouping needs its arity. The shape is
        // narrow on purpose: simple scalar parameter types
        // only, the trailing names exactly the parameters
        // in order, and no naked directive. This runs on
        // the flat token
        // sequence, before grouping, so parameters are
        // still lit_word + type token pairs.
        if (token.type === "ref_block" && !token.childs.some(child => child.type === "naked")) {
            const siblings = parent?.childs ?? [];
            const tokenIndex = siblings.indexOf(token);
            const definitionName = parent?.type === "lit_word" ? parent.txt
                : siblings[tokenIndex - 1]?.type === "lit_word" ? siblings[tokenIndex - 1].txt
                : undefined;
            if (definitionName !== undefined) {
                const childs = token.childs;
                let i = 0;
                while (i < childs.length
                    && (childs[i].type === "infix" || childs[i].type === "postfix" || childs[i].type === "prefix"
                        || childs[i].type === "inline" || childs[i].type === "noinline")) i++;
                if (childs[i]?.type === "priority") i += 2;
                const parameterNames: string[] = [];
                const parameterTypes: ValueType[] = [];
                while (childs[i]?.type === "lit_word"
                    && ["number", "byte", "long", "sbyte", "snumber", "slong", "2long", "s2long", "bool", "string"].includes(childs[i + 1]?.type)) {
                    parameterNames.push(childs[i].txt);
                    parameterTypes.push(childs[i + 1].type as ValueType);
                    i += 2;
                }
                const asmToken = childs[i];
                const codeToken = childs[i + 1];
                const trailing = childs.slice(i + 2);
                if (parameterNames.length > 0 && asmToken?.type === "asm"
                    && (codeToken?.type === "array_block" || codeToken?.type === "block")
                    && trailing.length === parameterNames.length
                    && trailing.every((child, j) => child.type === "word" && child.txt === parameterNames[j])) {
                    asmToken.asmIns = parameterTypes;
                }
            }
        }
        if (token.type === "sim") {
            // sim is only meaningful in a naked definition,
            // before a quoted block: 'name :[ naked
            // sim '[ ... ] asm [...] ]. The sequence is
            // still flat here, so the quoted block is the
            // next sibling; anything else (an unquoted
            // block, which would execute as a statement of
            // the definition, or no block at all) is a
            // clear error before grouping mangles it.
            const siblings = grandparent?.childs ?? [];
            const parentIndex = parent === undefined ? -1 : siblings.indexOf(parent);
            const inDefinition = parent?.type === "ref_block"
                && (grandparent?.type === "lit_word"
                    || siblings[parentIndex - 1]?.type === "lit_word");
            if (!inDefinition || !parent!.childs.some(child => child.type === "naked")) {
                logError(token.loc, `'sim' is only allowed in a naked function definition: 'name :[ naked sim '[ ... ] asm [...] ]`);
                exit();
            }
            const index = parent!.childs.indexOf(token);
            if (parent!.childs[index + 1]?.type !== "word_block") {
                logError(token.loc, `'sim' must precede a quoted block: sim '[ ... ]`);
                exit();
            }
        }
        if (token.type === "naked" || token.type === "inline" || token.type === "noinline") {
            // A definition body at this stage is a ref_block
            // either already grouped under its lit_word or
            // still sitting right after it in the sequence;
            // an anonymous ref_block is neither.
            const siblings = grandparent?.childs ?? [];
            const parentIndex = parent === undefined ? -1 : siblings.indexOf(parent);
            const inDefinition = parent?.type === "ref_block"
                && (grandparent?.type === "lit_word"
                    || siblings[parentIndex - 1]?.type === "lit_word");
            if (!inDefinition) {
                logError(token.loc, token.type === "naked"
                    ? `'naked' is only allowed in a function definition: 'name :[ naked asm [...] ]`
                    : `'${token.type}' is only allowed in a function definition: 'name :[ ${token.type} 'x Number x + 1 ]`);
                exit();
            }
        }
        for (const child of token.childs) checkNakedPlacement(child, token, parent);
    };
    checkNakedPlacement(astProgram, undefined, undefined);
}

export function parse(vocabulary: Vocabulary, program: AST, filename: string): Token {
    // .caxx whole-program hit: tokenizeProgram restored
    // the grouped program; replay its diagnostics and
    // output and hand it back untouched by grouping.
    if (caxxProgramPending !== undefined) {
        const pending = caxxProgramPending;
        caxxProgramPending = undefined;
        for (const [path, source] of pending.sources) {
            S.sourceCode[path] = source;
        }
        replayCaxxDiagnostics(pending.diagnostics);
        for (const line of pending.output) console.log(line);
        return pending.prog;
    }
    try {
        const astProgram = parseInner(vocabulary, program, filename);
        finishCaxxProgramBuild(astProgram);
        return astProgram;
    } catch (e) {
        abandonCaxxProgramBuild();
        throw e;
    }
}

function parseInner(vocabulary: Vocabulary, program: AST, filename: string): Token {

    validateNumericLiterals(program);
    // .caxx: tokenizeProgram restored a parsed library
    // prefix and returned only the user tokens. Replay the
    // prefix diagnostics and output, group the user tokens
    // with the prefix definitions in scope, and append the
    // grouped user statements to the prefix prog. The
    // transported reads the prefix expansions recorded are
    // already in S.macroTransportedReads and take part in
    // the deferred check below, exactly as if the prefix
    // had been grouped here.
    const caxxPending = S.caxxPending;
    S.caxxPending = undefined;
    let astProgram: Token;
    if (caxxPending !== undefined) {
        replayCaxxDiagnostics(caxxPending.diagnostics);
        for (const line of caxxPending.output) console.log(line);
        const userProgram = groupSequence(
            filename, program, vocabulary, caxxPending.prog.context);
        prepareAsmClauses(userProgram);
        groupByExpectedArityOutZero(
            userProgram.childs, vocabulary,
            caxxPending.prefixStatements, true);
        astProgram = caxxPending.prog;
        astProgram.childs.push(...userProgram.childs);
    } else {
        S.macroTransportedReads = [];
        astProgram = groupSequence(filename, program, vocabulary);
        prepareAsmClauses(astProgram);
        groupByExpectedArityOutZero(astProgram.childs, vocabulary, [], true);
    }
    flushUnionPendingDefinitions(astProgram);
    typeCheckBlock(astProgram);
    flushUnionPendingDefinitions(astProgram);
    // Unknown guard, deferred half: a macro expansion that
    // read a transported definition used its initializer.
    // If that definition is assigned anywhere in the final
    // program -- including after the expansion, which the
    // parser had not seen yet when it expanded -- the value
    // read was not the runtime value, so reject it at the
    // macro call site.
    if (S.macroTransportedReads.length > 0) {
        const assigned = new Set<string>();
        const collect = (token: Token) => {
            const key = assignmentTargetKey(token);
            if (key !== undefined) assigned.add(key);
            token.childs.forEach(collect);
        };
        collect(astProgram);
        for (const read of S.macroTransportedReads) {
            if (assigned.has(read.key)) {
                const param = read.paramName !== undefined
                    ? ` parameter '${read.paramName}'` : "";
                logError(read.loc,
                    `'${read.macroName}'${param} needs a compile-time known value, but '${read.name}' is assigned at runtime, so its compile-time value is only its initializer`);
                exit();
            }
        }
    }
    // --show-macro-expansion: expansions a signature or
    // position filter suppressed never vanish silently.
    if (S.macroTraceSuppressed.size > 0) {
        traceStep(0, "riepilogo trace", [...S.macroTraceSuppressed.entries()]
            .map(([name, count]) => "  " + count
                + (count === 1 ? " espansione di " : " espansioni di ")
                + name + " soppresse dai filtri")
            .join("\n"));
        S.macroTraceSuppressed.clear();
    }
    // Per-file expansion progress: files without an
    // explicit stage (whole-program grouping, the entry
    // file) finish here, with exact totals; a later phase
    // reopening one flushes again at the end of the
    // compilation.
    flushProgressFiles();
    return astProgram;
}

// Step C1: a second AST pass, run after parse() and before
// checkForUnusedCode in the two main pipelines (CLI and
// compileCazzillo), collapsing if/either/while whose
// condition is a compile-time constant. The shapes it sees
// are the post-expansion ones: `if` and `while` are
// vocabulary primitives with childs [condition, block], and
// the surface `either` is a lib/core macro over the
// __either primitive (type "either", childs [condition,
// then block, else block]). It deliberately does not run
// on a macro expansion program: those ASTs are shared
// templates restored after each expansion, and a macro
// body is already executed conditionally by the simulator
// at expansion time.
//
// The dead branch was grouped and typechecked during
// parse, so a type error or unknown word inside it stays a
// compile error, as in C; this pass only removes code
// that could never run. Definitions inside a dead branch
// cannot be referenced from outside it (the block context
// is not visible there, verified: the reference is an
// unknown word at parse time), so removing the branch
// cannot break a live reference, and checkForUnusedCode
// right after cleans the orphaned definitions up. The
// live branch keeps its block token (and its context) in
// statement position; in expression position a
// single-statement either branch is unwrapped so codegen
// shapes see the value itself. Quoted word_block contents
// are data a macro can observe, never rewritten here.

// A condition that is a compile-time constant: a bool
// literal, a comparison of numeric literals, and/or/not
// over constant conditions, or a nested either with a
// constant condition and constant branches. The bracketed
// operands the comparison/and/or macros splice in arrive
// as single-child blocks or splice groups around the
// literal; optimize() folds the comparison itself
// (literalOperand sees through the wrapper), and this
// pass is what removes the dead branch of the either.
export function unwrapSingleChild(token: Token): Token {
    let current = token;
    while ((current.type === "group" || current.type === "block") && current.childs.length === 1) {
        current = current.childs[0];
    }
    return current;
}

function constBoolCondition(token: Token): boolean | undefined {
    const node = unwrapSingleChild(token);
    switch (node.type) {
        case "literal":
            return node.out === "bool" ? node.txt === "true" : undefined;
        case "lt":
        case "lteq":
        case "eq":
        case "gt":
        case "gteq": {
            const a = numericLiteralValue(unwrapSingleChild(node.childs[0]));
            const b = numericLiteralValue(unwrapSingleChild(node.childs[1]));
            if (a === undefined || b === undefined) return undefined;
            if (node.type === "lt") return a < b;
            if (node.type === "lteq") return a <= b;
            if (node.type === "eq") return a === b;
            if (node.type === "gt") return a > b;
            return a >= b;
        }
        case "and":
        case "or": {
            const a = constBoolCondition(node.childs[0]);
            if (a === undefined) return undefined;
            // Short-circuit: a deciding left constant settles
            // the condition whatever the right side holds.
            if (node.type === "and" && !a) return false;
            if (node.type === "or" && a) return true;
            return constBoolCondition(node.childs[1]);
        }
        case "not": {
            const a = constBoolCondition(node.childs[0]);
            return a === undefined ? undefined : !a;
        }
        case "either": {
            const condition = constBoolCondition(node.childs[0]);
            if (condition === undefined) return undefined;
            return constBoolCondition(node.childs[condition ? 1 : 2]);
        }
        default:
            return undefined;
    }
}

// Either normalisation: the shapes a programmer writes
// for a one-sided or negated conditional compile to the
// same code as the direct form, on every backend.
//   either [c] ! [a] [b]  ->  either c [b] [a]
//     (the not never materialises: classic and value
//     either used to flip the stacked bool, +22 bytes)
//   either c [a] []       ->  if c [a]
//   either c [] [b]       ->  if [c] ! [b]
//     (an empty branch used to cost the jump over it;
//     the if-not form branches inverted in classic and
//     FreeBSD codegen, and already did in zp)
// The condition still evaluates exactly once, in place,
// and branch blocks keep their context. Quoted code is
// data and struct records are declarations: neither is
// rewritten. A value either never has an empty branch
// (the branch types must agree), so the if forms only
// fire on a void either.
function isEmptyBranch(token: Token): boolean {
    if (token.type !== "block" && token.type !== "group") return false;
    return token.childs.every(isEmptyBranch);
}

function normalizeEitherForms(ast: Token): boolean {
    if (ast.type === "word_block" || ast.type === "syntax_block" || ast.type === "record") return false;
    let changed = false;
    for (const child of ast.childs) {
        if (normalizeEitherForms(child)) changed = true;
    }
    if (ast.type !== "either" || ast.childs.length !== 3) return changed;
    let [condition, thenBranch, elseBranch] = ast.childs;
    const condNode = unwrapSingleChild(condition);
    if (condNode.type === "not" && condNode.childs.length === 1
        && condNode.out === "bool") {
        // Strip the not inside its wrapper, swap branches.
        // Walk the wrapper chain instead of trusting the
        // parent pointer: macro splicing leaves it stale,
        // and a missed replacement would swap the branches
        // back and forth on every pass round.
        const inner = condNode.childs[0];
        if (condition === condNode) {
            condition = inner;
            inner.parent = ast;
        } else {
            let holder = condition;
            while (holder.childs[0] !== condNode) holder = holder.childs[0];
            holder.childs[0] = inner;
            inner.parent = holder;
        }
        ast.childs = [condition, elseBranch, thenBranch];
        return true;
    }
    if (ast.out !== "void") return changed;
    const toIf = (cond: Token, branch: Token) => {
        ast.type = "if";
        ast.txt = "if";
        ast.childs = [cond, branch];
        ast.out = "void";
        ast.expectedArity = 2;
        ast.expectedArityOut = 0;
        cond.parent = ast;
        branch.parent = ast;
    };
    if (isEmptyBranch(elseBranch)) {
        toIf(condition, thenBranch);
        return true;
    }
    if (isEmptyBranch(thenBranch)) {
        const negated: Token = {
            type: "not",
            txt: "!",
            sourceTxt: "!",
            loc: condition.loc,
            context: condition.context ?? ast.context,
            out: "bool",
            childs: [condition],
            parent: ast,
        };
        toIf(negated, elseBranch);
        return true;
    }
    return changed;
}

function eliminateDeadBranches(ast: Token, inSimBody = false): boolean {
    // Quoted code is data, struct records are declarations:
    // neither is a statement sequence to rewrite.
    if (ast.type === "word_block" || ast.type === "syntax_block" || ast.type === "record") return false;
    let changed = false;
    for (let i = 0; i < ast.childs.length; i++) {
        const child = ast.childs[i];
        // Bottom-up, so a nested constant either inside a
        // condition collapses before the condition is read,
        // and nested dead branches inside the live branch
        // are already gone.
        if (eliminateDeadBranches(child, inSimBody || ast.simBody === true)) changed = true;
        if (child.type === "if" && child.childs.length === 2) {
            const condition = constBoolCondition(child.childs[0]);
            if (condition === undefined) continue;
            changed = true;
            if (condition) {
                // The live block runs inline, keeping its
                // context and the definitions inside it.
                ast.childs[i] = child.childs[1];
            } else {
                ast.childs.splice(i, 1);
                i--;
            }
        } else if (child.type === "while" && child.childs.length === 2) {
            // while true is a legitimate infinite loop and
            // stays; only while false is dead.
            if (constBoolCondition(child.childs[0]) === false) {
                changed = true;
                ast.childs.splice(i, 1);
                i--;
            }
        } else if (child.type === "either" && child.childs.length === 3) {
            const condition = constBoolCondition(child.childs[0]);
            if (condition === undefined) continue;
            changed = true;
            const branch = child.childs[condition ? 1 : 2];
            // A single-statement branch unwraps to the value
            // itself (splice group included); a branch with
            // several statements keeps its block, whose out
            // type is the branch type either already checked
            // and whose context frame the simulator and the
            // allocator reserve for its definitions. The
            // multi-statement shape is block > group >
            // statements, so a group candidate means keep
            // the block.
            const single = branch.type === "block" && branch.childs.length === 1
                ? unwrapGroup(branch.childs[0])
                : undefined;
            // Inside a sim body the branch block stays:
            // unwrapping orphans the statement tokens from
            // the block context they resolve locals
            // through, and the simulator reserves no frame
            // for a block that is no longer there.
            ast.childs[i] = !inSimBody && ast.simBody !== true && single !== undefined && single.type !== "group" ? single : branch;
        }
    }
    return changed;
}

// Step C2: constant propagation for scalar definitions,
// in the same second pass as C1. A definition whose
// initializer is a number/byte/bool literal and which is
// never assigned, incremented or address-taken anywhere
// in the program has every read replaced by the literal,
// preserving the type exactly (a byte constant stays a
// byte literal); checkForUnusedCode then removes the
// definition and its storage. This is what makes C1
// fire on configuration definitions: 'cfg true followed
// by if cfg collapses, and 'width 40 used as a loop
// bound becomes the literal bound the zp counted and
// sequential forms recognise. Strings are excluded
// (substituting would duplicate the literal and the
// arena identity of the pair is a separate question),
// as are arrays, structs and parameters.
//
// The proof is per definition spec, never per name, so
// shadowing is respected: a local cfg is a different
// spec from the global cfg and only its own reads are
// substituted, and a definition-site alias from macro
// hygiene resolves to the same spec object. Substitution
// is all-or-nothing per spec: one blocking form leaves
// every read a variable read. Blocking forms are an
// assignment (set_word), inc, !addr, a word mention
// (literal Word value, lit_word that is not the
// definition itself, the word argument of error), a
// mention inside quoted word_block data (including
// {name} interpolation) and a mention in inline asm
// text, where the name could be read or written behind
// the compiler's back. Struct field names after the path slash and
// in records are not reads of a same-named variable and
// are skipped by position. A use before the definition
// cannot exist: definitions register sequentially during
// parse, so a forward reference is an unknown word.
//
// The pass iterates to a fixed point with C1 and with
// refolding through optimize(): propagation makes
// expressions constant ('b a + 3 folds once a is a
// literal, and b then propagates in the next round) and
// makes conditions constant for C1. An assignment in a
// branch C1 has already proven dead therefore does not
// block propagation; that is sound because each step is
// sound on its own: the condition was proven constant
// without the blocked variable, the branch could never
// run, and in the remaining program the variable is
// never assigned. An assignment in a branch that is not
// yet proven dead blocks, as it must.
type ConstScalarCandidate = {
    spec: VarDefinitionValue,
    name: string,
    literal: Token,
    blocked: boolean,
    uses: Array<{ parent: Token, index: number, token: Token }>,
};

function collectConstScalars(ast: Token, candidates: Map<VarDefinitionSpec, ConstScalarCandidate>) {
    // Quoted code is data and record fields are not
    // variable definitions: no candidates inside either.
    if (ast.type === "word_block" || ast.type === "syntax_block" || ast.type === "record") return;
    if (ast.type === "lit_word" && ast.childs.length === 1 && !ast.childs[0].grabFromStack) {
        const spec = getWordDefinition(ast.context, ast.txt);
        const initializer = unwrapGroup(ast.childs[0]);
        if (spec?.type === "value" && spec.token === ast
            && (spec.out === "number" || spec.out === "byte" || spec.out === "long" || spec.out === "bool")
            && spec.internalType === spec.out
            && initializer.type === "literal" && initializer.out === spec.out) {
            candidates.set(spec, {
                spec,
                name: ast.txt,
                literal: initializer,
                blocked: false,
                uses: [],
            });
        }
    }
    for (const child of ast.childs) {
        collectConstScalars(child, candidates);
    }
}

function scanConstScalarUses(
    token: Token,
    candidates: Map<VarDefinitionSpec, ConstScalarCandidate>,
    parent: Token | undefined,
    index: number,
    inAsm: boolean,
) {
    if (token.type === "word_block" || token.type === "syntax_block") {
        // Quoted tokens are data a macro can observe and
        // asm text can reference a variable by name: a
        // mention of the name anywhere inside blocks the
        // candidate, conservatively by name, since name
        // resolution inside quoted data is not the spec
        // resolution of the surrounding program.
        const mention = (node: Token) => {
            for (const candidate of candidates.values()) {
                if (node.txt === candidate.name
                    || node.txt.includes("{" + candidate.name + "}")
                    || (inAsm && new RegExp("\\b" + candidate.name + "\\b").test(node.txt))) {
                    candidate.blocked = true;
                }
            }
            for (const child of node.childs) mention(child);
        };
        mention(token);
        return;
    }
    if (token.type === "set_word") {
        const candidate = candidates.get(getWordDefinition(token.context, token.txt)!);
        if (candidate !== undefined) candidate.blocked = true;
    } else if (token.type === "word" && token.childs.length === 0) {
        const spec = getWordDefinition(token.context, token.txt);
        const candidate = spec !== undefined ? candidates.get(spec) : undefined;
        if (candidate !== undefined && parent !== undefined) {
            // inc and !addr take the variable itself, not
            // its value: they block and are never
            // substituted. Every other position is a read.
            if (parent.type === "inc" || parent.type === "dec" || parent.type === "addr") {
                candidate.blocked = true;
            } else {
                candidate.uses.push({ parent, index, token });
            }
        }
        return;
    } else if (token.type === "literal" && token.out instanceof Array && token.out[0] === "word") {
        const name = token.txt.startsWith("'") ? token.txt.substring(1) : token.txt;
        const spec = getWordDefinition(token.context, name);
        const candidate = spec !== undefined ? candidates.get(spec) : undefined;
        if (candidate !== undefined) candidate.blocked = true;
        return;
    } else if (token.type === "lit_word") {
        // A lit_word resolving to a candidate but not
        // being its definition token is a word mention
        // (binder and parameter lit_words resolve to
        // their own spec, so they never reach this).
        const spec = getWordDefinition(token.context, token.txt);
        const candidate = spec !== undefined ? candidates.get(spec) : undefined;
        if (candidate !== undefined && token !== candidate.spec.token) {
            candidate.blocked = true;
        }
    }
    for (let i = 0; i < token.childs.length; i++) {
        // Positions that hold a name, not a read: the
        // struct field after the path slash / set_arrow, the struct
        // name in struct/new, the foreach binders, and
        // the word argument of error.
        if ((token.type === "arrow" || token.type === "set_arrow") && i === 1) continue;
        if ((token.type === "struct" || token.type === "new") && i === 0) continue;
        if (token.type === "foreach" && (i === 1 || i === 2)) continue;
        if (token.type === "foreach_field" && i >= 1 && i <= 3) continue;
        if (token.type === "error" && i === 0) {
            const child = token.childs[i];
            const spec = getWordDefinition(child.context, child.txt);
            const candidate = spec !== undefined ? candidates.get(spec) : undefined;
            if (candidate !== undefined) candidate.blocked = true;
            continue;
        }
        scanConstScalarUses(token.childs[i], candidates, token, i, inAsm || token.type === "asm");
    }
}

function propagateConstScalars(ast: Token): boolean {
    const candidates = new Map<VarDefinitionSpec, ConstScalarCandidate>();
    collectConstScalars(ast, candidates);
    if (candidates.size === 0) return false;
    scanConstScalarUses(ast, candidates, undefined, 0, false);
    let substituted = false;
    for (const candidate of candidates.values()) {
        if (candidate.blocked) continue;
        for (const use of candidate.uses) {
            use.parent.childs[use.index] = {
                ...candidate.literal,
                loc: use.token.loc,
                context: use.token.context,
                metadata: undefined,
                childs: [],
            };
            substituted = true;
        }
    }
    return substituted;
}

// Dead initializer elimination for local scalars: a
// declaration 'tmp 0 inside a function whose every read
// is dominated by a later assignment never needs its
// entry store (MixColumns declares base/t/tmp/tm and
// assigns all four inside the column loop before any
// read; the four entry stores run per call for nothing).
// Dominance here is syntactic: an assignment covers a
// read when the assignment sits in a block that is an
// ancestor of the read and precedes the child on the
// path to the read, so an assignment inside a while
// body covers reads later in the same body (each
// iteration reassigns before reading) but not reads in
// the condition or after the loop, and an assignment in
// an either branch covers only its own branch. The
// assignment never covers reads inside its own right
// hand side. Mentions in quoted data, asm text, !addr
// or a word literal block the candidate, as in the
// constant propagation above. Globals keep their
// initializer: it runs once and other contexts may
// read before any assignment the analysis can see.
// The declaration token is stamped deadInit; compile()
// and the simulator skip the store, the type and slot
// stay exactly as declared.
export function analyzeDeadInits(ast: Token): void {
    type Candidate = {
        spec: VarDefinitionValue,
        name: string,
        declaration: Token,
        blocked: boolean,
        reads: Token[],
        assigns: Token[],
    };
    const candidates = new Map<VarDefinitionSpec, Candidate>();
    const collect = (token: Token, inFunction: boolean) => {
        if (token.type === "word_block" || token.type === "syntax_block" || token.type === "record"
            || token.simBody) return;
        const inside = inFunction || token.type === "ref_block";
        if (inside && token.type === "lit_word" && token.childs.length === 1
            && !token.childs[0].grabFromStack && !isParameter(token)) {
            const spec = getWordDefinition(token.context, token.txt);
            const initializer = unwrapGroup(token.childs[0]);
            if (spec?.type === "value" && spec.token === token && !spec.global
                && (spec.out === "number" || spec.out === "byte"
                    || spec.out === "long" || spec.out === "bool")
                && spec.internalType === spec.out
                && initializer.type === "literal"
                && initializer.out === spec.out) {
                candidates.set(spec, {
                    spec, name: token.txt, declaration: token,
                    blocked: false, reads: [], assigns: [],
                });
            }
        }
        for (const child of token.childs) collect(child, inside);
    };
    collect(ast, false);
    if (candidates.size === 0) return;
    const scan = (token: Token, parent: Token | undefined, inAsm: boolean) => {
        if (token.simBody) return;
        if (token.type === "word_block" || token.type === "syntax_block") {
            const mention = (node: Token) => {
                for (const candidate of candidates.values()) {
                    if (node.txt === candidate.name
                        || node.txt.includes("{" + candidate.name + "}")) {
                        candidate.blocked = true;
                    }
                }
                for (const child of node.childs) mention(child);
            };
            mention(token);
            return;
        }
        if (inAsm) {
            for (const candidate of candidates.values()) {
                if (new RegExp("\\b" + candidate.name + "\\b").test(token.txt)) {
                    candidate.blocked = true;
                }
            }
        }
        if (token.type === "set_word") {
            const candidate = candidates.get(
                getWordDefinition(token.context, token.txt)!);
            if (candidate !== undefined) candidate.assigns.push(token);
        } else if (token.type === "word" && token.childs.length === 0) {
            const spec = getWordDefinition(token.context, token.txt);
            const candidate = spec !== undefined
                ? candidates.get(spec) : undefined;
            if (candidate !== undefined && parent !== undefined) {
                if (parent.type === "addr") candidate.blocked = true;
                else if (parent.type === "inc" || parent.type === "dec") candidate.reads.push(parent);
                else candidate.reads.push(token);
            }
            return;
        } else if (token.type === "literal"
            && token.out instanceof Array && token.out[0] === "word") {
            const name = token.txt.startsWith("'")
                ? token.txt.substring(1) : token.txt;
            const spec = getWordDefinition(token.context, name);
            const candidate = spec !== undefined
                ? candidates.get(spec) : undefined;
            if (candidate !== undefined) candidate.blocked = true;
            return;
        } else if (token.type === "lit_word") {
            const spec = getWordDefinition(token.context, token.txt);
            const candidate = spec !== undefined
                ? candidates.get(spec) : undefined;
            if (candidate !== undefined && token !== candidate.declaration) {
                candidate.blocked = true;
            }
        }
        for (let i = 0; i < token.childs.length; i++) {
            if ((token.type === "arrow" || token.type === "set_arrow")
                && i === 1) continue;
            if ((token.type === "struct" || token.type === "new")
                && i === 0) continue;
            if (token.type === "foreach" && (i === 1 || i === 2)) continue;
        if (token.type === "foreach_field" && i >= 1 && i <= 3) continue;
            if (token.type === "error" && i === 0) {
                const child = token.childs[i];
                const spec = getWordDefinition(child.context, child.txt);
                const candidate = spec !== undefined
                    ? candidates.get(spec) : undefined;
                if (candidate !== undefined) candidate.blocked = true;
                continue;
            }
            scan(token.childs[i], token, inAsm || token.type === "asm");
        }
    };
    scan(ast, undefined, false);
    const covers = (assign: Token, read: Token): boolean => {
        const block = assign.parent;
        if (block === undefined) return false;
        const assignIndex = block.childs.indexOf(assign);
        let node: Token | undefined = read;
        while (node !== undefined && node !== assign) {
            if (node.parent === block
                && block.childs.indexOf(node) > assignIndex) {
                return true;
            }
            node = node.parent;
        }
        return false;
    };
    for (const candidate of candidates.values()) {
        if (candidate.blocked || candidate.assigns.length === 0) continue;
        if (candidate.reads.every(read =>
            candidate.assigns.some(assign => covers(assign, read)))) {
            candidate.declaration.deadInit = true;
        }
    }
}

// Refolding after substitution and dead-branch removal:
// the same optimize() that ran as each node was grouped
// runs bottom-up over the whole AST, so expressions that
// became constant fold and identities apply. It is
// idempotent on untouched nodes; quoted word_block data
// is never rewritten.
function refoldConstants(ast: Token): boolean {
    if (ast.type === "word_block" || ast.type === "syntax_block"
        || ast.type === "cast_syntax") return false;
    let changed = false;
    for (const child of ast.childs) {
        if (refoldConstants(child)) changed = true;
    }
    const signature = (token: Token) =>
        token.type + "|" + token.txt + "|" + token.childs.length + "|"
        + token.childs.map(child => child.type + ":" + child.txt).join(",");
    const before = signature(ast);
    optimize(ast);
    return changed || signature(ast) !== before;
}

// The second AST pass (steps C1 and C2), run after
// parse() and before checkForUnusedCode in the CLI and
// compileCazzillo pipelines, not on macro expansion
// programs. Iterated to a fixed point: each round can
// only remove branches, replace reads with literals or
// fold nodes, so it converges; the cap is a guard, not
// an expected path.
// loop-exit / loop-next binding, run on the final
// program right after parse (macro expansion done, so
// a jump binds where the code landed, whoever wrote
// it) and before the optimising passes. A jump must
// stand in a loop body at the same function level as
// the loop: inside if/either/cond/case is fine, inside
// a nested function definition -- even one defined in
// the loop body capturing its binder -- or outside any
// loop is a clear compile error, as is a jump inside
// a record being built. Quoted code is inert data and
// is not walked: an array of Word holding loop-exit
// errors only if a splice lands it outside a loop.
// The __loop-step marker the counted-loop macro writes
// before its increment is validated in place and
// removed when no loop-next targets it, so a counted
// loop without loop-next keeps its exact old shape.
export function bindLoopJumps(ast: Token) {
    const walk = (token: Token, loopDepth: number,
        parent?: Token, index?: number, grand?: Token) => {
        if (token.type === "word_block"
            || token.type === "syntax_block") return;
        if (token.type === "loop_exit" || token.type === "loop_next") {
            if (loopDepth === 0) {
                logError(token.loc,
                    `'${token.txt}' is not inside a loop body in the same function: it exits/continues the innermost enclosing loop, and there is none here`);
                exit();
            }
            return;
        }
        if (token.type === "loop_step") {
            if (parent === undefined || grand?.type !== "while"
                || grand.childs[1] !== parent
                || index !== parent.childs.length - 2) {
                logError(token.loc,
                    `'__loop-step' is internal: the counted-loop macro writes it before its increment as the loop-next landing point`);
                exit();
            }
            return;
        }
        // A function definition and a record under
        // construction are boundaries: jumps inside bind
        // to loops inside them, never across.
        const innerDepth = token.type === "ref_block"
            || token.type === "record" ? 0 : loopDepth;
        for (let i = 0; i < token.childs.length; i++) {
            const child = token.childs[i];
            const isLoopBody = (token.type === "while" && i === 1)
                || (token.type === "foreach" && i === 3)
                || (token.type === "foreach_field" && i === 4);
            walk(child, isLoopBody ? innerDepth + 1 : innerDepth,
                token, i, parent);
        }
        // Drop an untargeted step marker from a counted
        // loop body (see the header): the body keeps
        // every other statement in place.
        if (token.type === "while" && token.childs.length === 2
            && !loopBodyHasJump(token, "loop_next")) {
            const body = token.childs[1];
            const at = body.childs.findIndex(
                child => child.type === "loop_step");
            if (at >= 0) body.childs.splice(at, 1);
        }
    };
    walk(ast, 0);
}

export function optimizeSecondPass(ast: Token) {
    for (let round = 0; round < 100; round++) {
        let changed = eliminateDeadBranches(ast);
        if (normalizeEitherForms(ast)) changed = true;
        if (propagateConstScalars(ast)) changed = true;
        if (refoldConstants(ast)) changed = true;
        if (!changed) break;
    }
}
// ---------------------------------------------------------------------------
// Dead-code elimination: reference counting, the iterative
// removal used on the final program, and the incremental
// per-template graph used inside macro expansions.
//
// The counting walk is shared verbatim between the two: what
// counts as a reference (word captures do not, {var}
// interpolations in quoted blocks do, !syntax templates do,
// sim bodies keep value/struct definitions alive and register
// function callees transitively) is one definition, in
// countReferences, and both passes consume it through hooks.
// ---------------------------------------------------------------------------

type ReferenceHooks = {
    // A counted reference to a definition spec.
    reference: (def: VarDefinitionSpec, token: Token) => void,
    // A definition a sim body references, first visit only.
    // Value/struct specs also arrive through reference();
    // function specs only here (they keep no statement alive).
    simReference?: (def: VarDefinitionSpec, token: Token) => void,
    // Visited set for sim-body scanning. checkForUnusedCode
    // passes one set for the whole pass (its historical
    // behaviour); the expansion plan leaves it undefined, so
    // each sim body scans fresh and its references attribute
    // to the definition owning that body.
    simVisited?: Set<VarDefinitionSpec>,
    // A block-like token's context, for reference resetting.
    context?: (context: Context) => void,
    // Enter/exit fire for every token the walk recurses
    // into. A childless token that is not a definition
    // statement (lit_word/struct), a record, a block-like
    // context owner or a sim body is not recursed into:
    // its reference, if any, was counted by its parent,
    // and it has no subtree to walk. Enter/exit
    // implementations therefore act only on those
    // shapes, as both callers that pass them do.
    enter?: (token: Token, parent: Token | undefined) => void,
    exit?: (token: Token) => void,
    // A !syntax template child, before its names are
    // scanned as references: the expansion DCE plan
    // build discovers definition statements in the same
    // walk (see buildExpansionDcePlan), and a definition
    // inside a template is the one shape that walk does
    // not enter, so it is reported here instead.
    castSyntax?: (token: Token) => void,
    // Definition resolution for one reference token: the
    // expansion DCE passes the occurrence resolver, so a
    // shared template token resolves in the descendant
    // scope (appended definitions, overload copies)
    // instead of the ancestor context it carries.
    resolve?: (token: Token, name: string) => VarDefinitionSpec | undefined,
    // Final program only: references inside a macro or
    // macro-helper (wordParam) body executed at compile
    // time, while the macro expanded; they keep no
    // runtime definition alive. The expansion walk
    // leaves this unset, because there the simulator is
    // about to execute those bodies.
    skipMacroBodies?: boolean,
};

function scanSimReferences(token: Token, hooks: ReferenceHooks, visited: Set<VarDefinitionSpec>) {
    if (token.type === "word_block" || token.type === "syntax_block") return;
    if (token.type === "word" || token.type === "set_word"
        || (token.type === "literal" && token.out?.[0] === "word")) {
        const def = (hooks.resolve?.(token, token.txt) ?? getWordDefinition(token.context, token.txt));
        if (def && !visited.has(def)) {
            visited.add(def);
            hooks.simReference?.(def, token);
            if (def.type !== "function") hooks.reference(def, token);
            // A sim body is a pure Cazzillo reference
            // implementation and may call library
            // helpers: their callees are sim-referenced
            // too, transitively, or the simulator loses
            // the chain when the definitions are removed.
            if (def.type === "function") {
                for (const sig of def.signatures) {
                    if (sig.token) scanSimReferences(sig.token, hooks, visited);
                }
            }
        }
    }
    for (const child of token.childs) scanSimReferences(child, hooks, visited);
}

// A word reference inside an asm block: !name or &name.
// No global flag, so exec always starts at the beginning
// and the one compiled pattern serves every scan.
const ASM_WORD_REFERENCE = /[\!\&](\w+)\b/m;

// A definition statement whose body only ever ran at
// compile time: a macro (asm macros excluded, their
// template names runtime labels) or a macro helper
// (wordParam signature, called while a macro expands).
// Code generation emits no runtime body for either.
function isCompileTimeDefinition(token: Token): boolean {
    if (token.type !== "lit_word") return false;
    const sig = token.functionSignature;
    return sig !== undefined
        && ((sig.isMacro === true && !sig.asmMacro)
            || sig.wordParam !== undefined);
}

function countReferences(token: Token, hooks: ReferenceHooks, parent?: Token) {
    // Hook fields resolved once here, not probed on the
    // hooks object per token of the walk (1.72M tokens
    // over the DCE plans of the x11 compile).
    countReferencesInner(token, parent, hooks,
        hooks.reference, hooks.resolve, hooks.enter,
        hooks.exit, hooks.context, hooks.castSyntax,
        hooks.skipMacroBodies === true, 0);
}

function countReferencesInner(
    token: Token, parent: Token | undefined,
    hooks: ReferenceHooks,
    reference: ReferenceHooks["reference"],
    resolve: ReferenceHooks["resolve"],
    enter: ReferenceHooks["enter"],
    exitHook: ReferenceHooks["exit"],
    contextHook: ReferenceHooks["context"],
    castSyntaxHook: ReferenceHooks["castSyntax"],
    skipMacroBodies: boolean,
    macroDepth: number,
) {
    enter?.(token, parent);
    try {
        if (token.type === "literal" && token.out instanceof Array && token.out[0] === "word") return;
        // A literal declaration is pattern data: its
        // binders are captures and its template {name}
        // interpolations are capture text, not references.
        // References exist only where an expansion lands.
        if (token.type === "literal_decl") return;
        if (token.simBody) {
            scanSimReferences(token, hooks, hooks.simVisited ?? new Set());
            return;
        }
        if (token.type === "block"
            || token.type === "ref_block"
            || token.type === "prog"
            || token.type === "array_block"
            // || token.type === "word_block"
        ) {
            const context = token.context;
            if (!context) {
                logError(token.loc, `'${token.txt}' does not have a context`);
                exit();
            }
            contextHook?.(context);
        }

        // Per-token facts hoisted out of the child loop:
        // this walk runs over every template token for
        // each DCE plan (384 plans on the x11 compile),
        // and capture/foreach classification depends only
        // on the parent token and the child index.
        const captureIns = token.type === "word"
            ? token.functionSignature?.ins : undefined;
        const foreachBinderIndices = token.type === "foreach"
            ? 2 : token.type === "foreach_field" ? 3 : -1;
        const parentIsAsm = token.type === "asm";
        const parentIsStruct = token.type === "struct";
        const childs = token.childs;
        for (let i = 0; i < childs.length; i++) {
            const child = childs[i];
            const childType = child.type;
            // A bare word captured by a macro Word parameter
            // is quoted data, exactly like the contents of a
            // word_block capture: it must not keep the
            // caller's definition alive in the expansion
            // program, or the simulator executes its
            // initializer there (prin pts ran the function
            // that built pts at expansion time, in a scope
            // where its locals have no slots). The name and
            // type stay in scope through the definition
            // registry; only the initializer execution goes.
            const captureType = captureIns !== undefined
                ? captureIns[i] : undefined;
            const isWordCapture = captureType !== undefined
                && captureType instanceof Array
                && (captureType[0] === "word"
                    || (captureType[0] === "syntax"
                        && captureType[1] instanceof Array
                        && captureType[1][0] === "word"));
            // A foreach binder is a declaration by position,
            // not a reference to an outer variable of the
            // same name: counting it kept that outer
            // definition (and its initializer) alive.
            const isForeachBinder = foreachBinderIndices >= 0
                && i >= 1 && i <= foreachBinderIndices;
            // The field name after the path slash is a
            // literal component, never a variable: counting
            // it kept a same-named definition alive (the
            // mouse-x accessor survived on the Retro
            // struct's mouse-x field). The other name
            // scans already skip this position.
            const isFieldName = (token.type === "arrow"
                || token.type === "set_arrow") && i === 1;
            // Inside a macro or macro-helper body on the
            // final program, references executed at compile
            // time and keep nothing runtime alive.
            const childMacroDepth = macroDepth
                + (skipMacroBodies && isCompileTimeDefinition(token) ? 1 : 0);
            const inMacroBody = childMacroDepth > 0;
            if (!isWordCapture && !isForeachBinder && !isFieldName
                && !inMacroBody && (childType === "word"
                || childType === "set_word"
                || (childType === "literal" && child.out?.[0] === "word" && !parentIsStruct)
            )) {
                const def = (resolve?.(child, child.txt) ?? getWordDefinition(child.context, child.txt));
                if (def) reference(def, child);
            }

            if (!inMacroBody && (childType === "word_block" || childType === "array_block")) {
                for (let i = 0; i < child.childs.length; i++) {
                    const wordToken = child.childs[i];
                    if (wordToken.txt.includes("{")) {
                        for (const varName of getVarNamesInText(wordToken.txt)) {
                            const varDef = (resolve?.(child, varName) ?? getWordDefinition(child.context, varName));
                            if (varDef) reference(varDef, wordToken);
                        }
                    }

                    // in case of asm block check if there is a word reference with ! prefix
                    if (parentIsAsm && (wordToken.txt.includes("!") || wordToken.txt.includes("&"))) {
                        const result = ASM_WORD_REFERENCE.exec(wordToken.txt);
                        if (result) {
                            const varName = result[1];
                            const varDef = (resolve?.(child, varName) ?? getWordDefinition(child.context, varName));
                            if (varDef) reference(varDef, child);
                        }
                    }
                }
            }

            // Quoted word_block contents are data, not
            // references: captured tokens must not keep caller
            // definitions alive in a macro expansion program
            // (interpolated {var} names are counted above).
            // A Syntax capture is the same kind of data,
            // grouped: only {var} interpolations inside
            // quoted blocks in its elements count, so a
            // captured body reading {campi} keeps that
            // definition alive for the expansion.
            if (childType === "cast_syntax" && !inMacroBody) {
                castSyntaxHook?.(child);
                // A !syntax template is grouped during the
                // expansion, so the names it writes are real
                // references there: either in cond's template
                // must keep the either definition alive in
                // the expansion program, or grouping the
                // template reports it unknown. Interpolated
                // {var} names count as in a quoted block.
                scanCastSyntaxReferences(child, hooks);
            } else if (childType === "syntax_block") {
                if (!inMacroBody) scanSyntaxInterpolations(child, hooks);
            } else if (childType !== "word_block" && !isFieldName) {
                // A childless token with no subtree to walk
                // is not recursed into (see the enter/exit
                // contract on ReferenceHooks): the walk
                // visits 1.73M tokens over the DCE plans of
                // the x11 compile and most are leaves whose
                // reference the parent loop just counted.
                // Definition statements, records, block-like
                // context owners and sim bodies still enter,
                // childless or not.
                if (child.childs.length !== 0 || child.simBody
                    || (childType !== "word"
                        && childType !== "literal"
                        && childType !== "set_word"
                        && (childType === "lit_word"
                            || childType === "struct"
                            || childType === "record"
                            || childType === "block"
                            || childType === "ref_block"
                            || childType === "prog"
                            || childType === "array_block"))) {
                    countReferencesInner(child, token, hooks, reference, resolve, enter, exitHook, contextHook, castSyntaxHook, skipMacroBodies, childMacroDepth);
                }
            }
        }
    } finally {
        exitHook?.(token);
    }
}


// Names written in a !syntax template, counted as
// references in the template child's context (the
// fallback scope), with {var} interpolations as in a
// quoted block. Top-level, not a closure allocated per
// cast_syntax child of the counting walk.
function scanCastSyntaxReferences(
    node: Token, hooks: ReferenceHooks,
    fallbackContext?: Context,
) {
    const context = fallbackContext ?? node.context;
    if (node.type === "word" || node.type === "lit_word"
        || node.type === "set_word") {
        const def = (hooks.resolve?.(node, node.txt)
            ?? getWordDefinition(context, node.txt));
        if (def) hooks.reference(def, node);
    }
    if (node.txt.includes("{")) {
        for (const name of getVarNamesInText(node.txt)) {
            const def = (hooks.resolve?.(node, name)
                ?? getWordDefinition(context, name));
            if (def) hooks.reference(def, node);
        }
    }
    for (const element of node.childs) {
        scanCastSyntaxReferences(element, hooks, context);
    }
}

// {var} interpolations inside quoted blocks in a Syntax
// capture's elements: the only references a syntax_block
// contributes to the counting walk.
function scanSyntaxInterpolations(
    node: Token, hooks: ReferenceHooks,
) {
    if (node.type === "word_block") {
        for (const wordToken of node.childs) {
            if (!wordToken.txt.includes("{")) continue;
            for (const varName of getVarNamesInText(wordToken.txt)) {
                const varDef = hooks.resolve?.(node, varName)
                    ?? getWordDefinition(node.context, varName);
                if (varDef) hooks.reference(varDef, wordToken);
            }
        }
        return;
    }
    for (const element of node.childs) {
        scanSyntaxInterpolations(element, hooks);
    }
}

// deadInitializersEvaluate is true for the final
// program, where a never-read definition with an impure
// initializer evaluates at every level, and false for a
// macro expansion program, where the rule applies only
// inside a definition body (see
// deadInitializerMustEvaluate).
export function checkForUnusedCode(
    ast: Token, deadInitializersEvaluate = true,
) {
    // Shared template nodes resolve in this occurrence's
    // scope (appended definitions, overload copies), not
    // in the ancestor context they carry.
    const resolve = (token: Token, name: string) =>
        resolveOccurrenceDefinition(ast, token, name);
    // Naked definitions are exempt from removal here: their
    // liveness is decided after code generation, by scanning
    // the generated asm for calls to their labels (see
    // nakedBodiesAsm). That covers references no word call
    // expresses -- print/emit/error and the rest of the
    // runtime are reached by JSRs the codegen emits directly,
    // and an explicit JSR in user asm lands in the generated
    // code too -- with one rule instead of a root list per
    // codegen path.
    // References from a naked definition's sim body keep
    // nothing alive for code generation: a helper used
    // only there must not reach the asm. They are not
    // ordinary references. Value and struct definitions
    // the body reads still count, so a global the
    // simulator needs stays initialised and registered;
    // function specs the body calls survive in the
    // registry (simReferencedDefs) even though their
    // definition statements are removed, and the
    // simulator calls them directly. A scalar constant
    // used only in the body has usually been propagated
    // into it by optimize() before this pass, so its
    // definition can go and the simulation stays right.
    const simReferencedDefs = new Set<VarDefinitionSpec>();
    // A spec can sit in several contexts at once: a
    // definition-site alias points at the original spec, and
    // a cloned expansion program shares specs between its
    // copied contexts. Resetting its references at every
    // context that holds it would wipe references already
    // counted from an earlier part of the walk. Reset once
    // per pass.
    const setWordRefInContexts = (token: Token) => {
        const resetSpecs = new Set<VarDefinitionSpec>();
        countReferences(token, {
            reference: (def, refToken) => { def.reference.push(refToken); },
            resolve,
            skipMacroBodies: deadInitializersEvaluate,
            simVisited: simReferencedDefs,
            context: (context) => {
                for (const def of Object.values(context.varsDefinition)) {
                    if (!resetSpecs.has(def)) {
                        resetSpecs.add(def);
                        def.reference = [];
                    }
                }
            },
        });
    };
    // Rom-array labels named from asm keep the table
    // alive; an unreferenced table with no asm label use
    // is dead like any other definition.
    const asmText: string[] = [];
    const collectAsm = (t: Token) => {
        if (t.type === "asm") asmText.push(t.childs.map(c => c.txt).join(" "));
        for (const c of t.childs) collectAsm(c);
    };
    collectAsm(ast);
    const romArrayAsmUsed = (name: string) =>
        asmText.some(text => text.includes(`${name}_table`));
    const removeUnusedWord = (
        token: Token, inNaked = false, inBody = false,
    ) => {
        if (token.type === "record" || token.type === "word_block"
            || token.type === "syntax_block" || token.simBody
            || token.type === "literal_decl"
            || (token.type === "literal" && token.out instanceof Array && token.out[0] === "word")) return 0;
        // A macro or macro-helper body on the final
        // program already ran at compile time; its
        // parameters and locals are not runtime
        // definitions to prune (or to warn about).
        if (deadInitializersEvaluate && isCompileTimeDefinition(token)) return 0;
        let ret = 0;
        // depth first
        for (let i = token.childs.length - 1; i >= 0; i--) {
            const child = token.childs[i];
            ret += removeUnusedWord(child,
                inNaked || nakedDefinitionOf(child) !== undefined,
                inBody || token.type === "ref_block");
            if (child.type === "lit_word") {
                if (child.childs.length === 1 && child.childs[0].grabFromStack) continue;
                // Naked and pure runtime definitions stay:
                // post-codegen liveness decides from the
                // generated calls (nakedBodiesAsm and the
                // runtime-pure segment pass in compile()).
                if (nakedDefinitionOf(child) !== undefined
                    || runtimePureDefinitionOf(child)) continue;
                // A rom-array declaration is a data asset,
                // like a naked table: a kernel may read the
                // emitted <name>_table label from asm with
                // no Cazzillo word referencing the variable
                // (the plasma band does exactly that), so
                // the declaration is a root.
                if (child.childs[0]?.type === "rom_array" && romArrayAsmUsed(child.txt)) continue;
                const def = resolve(child, child.txt);
                if (def === undefined) {
                    logError(child.loc, `cannot find the definition of word '${child.txt}'`);
                    exit();
                }
                // A never-read value definition whose
                // initializer is not proven pure stays:
                // the initializer evaluates and its result
                // is discarded, like an explicit drop. In
                // an expansion program only inside a
                // definition body, never for transported
                // top-level definitions.
                if ((deadInitializersEvaluate || inBody)
                    && deadInitializerMustEvaluate(child, def)) continue;
                // Signature-level DCE for overloads: a used
                // name keeps only the signatures actually
                // referenced. A reference without a resolved
                // signature (quoted word, asm label, address
                // taken) keeps every signature, as before.
                const deadOverload = def.type === "function"
                    && def.signatures.length > 1
                    && child.functionSignature !== undefined
                    && def.reference.length > 0
                    && def.reference.every(ref =>
                        ref.functionSignature !== undefined
                        && ref.functionSignature !== child.functionSignature);
                if (def.reference.length === 0 || deadOverload) {
                    if (isTypeToken(child.childs[0])) {
                        // Naked parameters are signature
                        // only: the asm reads the stack, the
                        // sim body may or may not name them.
                        if (!inNaked) {
                            logError(child.loc, `unused parameter '${child.txt}'`, true);
                        }
                    } else {
                        token.childs.splice(i, 1);
                        ret++;
                    }

                }
            }
            if (child.type === "struct") {
                const structName = child.childs[0].txt;
                const def = resolve(child, structName);
                if (def === undefined) {
                    logError(child.loc, `cannot find the definition of struct '${structName}'`);
                    exit();
                }
                if (def.reference.length === 0) {
                    token.childs.splice(i, 1);
                    ret++;
                }
            }
        }
        return ret;
    }
    const removeUnusedDefinitions = (token: Token) => {
        if (token.type === "record" || token.type === "word_block"
            || token.type === "syntax_block" || token.simBody
            || token.type === "literal_decl"
            || (token.type === "literal" && token.out instanceof Array && token.out[0] === "word")) return 0;
        if (deadInitializersEvaluate && isCompileTimeDefinition(token)) return 0;
        // Only a block-like token owns the context whose
        // definitions this pass may drop. A word token in a
        // macro expansion program still carries its caller
        // context: filtering that registry by the references
        // counted inside the expansion deleted caller
        // definitions referenced only from captured material
        // (fact in an either branch, the foreach binder idx
        // next to a comparison macro), and regrouping the
        // expansion then reported them unknown.
        const ownsContext = token.type === "prog" || token.type === "block"
            || token.type === "ref_block" || token.type === "array_block";
        // A shared template node carries its ancestor
        // context; the table this pass may filter is the
        // occurrence context of this scope, whose entries
        // are the specs references were counted on. A
        // context the sparse overlay never materialised
        // keeps its ancestor table unfiltered: a dead
        // spec stays registered, as in the incremental
        // DCE plan, and no descendant append can have
        // leaked into it.
        const context = occurrenceContextOf(ast, token.context);
        if (ownsContext && !token.context) {
            logError(token.loc, `'${token.txt}' does not have a context`);
            exit();
        }
        if (ownsContext && context) context.varsDefinition = Object.fromEntries(
            Object.entries(context.varsDefinition)
                .filter(([key, def]) => {
                    // Definition-site aliases are not variables
                    // and must survive unused-definition removal
                    // (including removal walks over expansion
                    // programs that leak into caller contexts);
                    // refreshDefinitionAliases repoints them
                    // when the original is re-registered.
                    if (isDefinitionAlias(context, key)) return true;
                    // Sim-only locals and definitions a sim
                    // body references stay registered for
                    // the simulator (see scanSimReferences).
                    if (def.simOnly || simReferencedDefs.has(def)) return true;
                    if (def.type === "function") {
                        // Naked and pure runtime definitions
                        // stay registered: post-codegen
                        // liveness decides from generated calls.
                        return def.naked || def.signatures.some(sig => runtimePureDefinitionOf(sig.token))
                            || def.reference.length > 0
                    } else {
                        // Hidden foreach scan state: no source word
                        // references it, but the loop needs the slots.
                        if (def.token.type === "foreach") return true;
                        // Rom-array declarations are roots
                        // (see removeUnusedWord).
                        if (def.token.childs[0]?.type === "rom_array" && romArrayAsmUsed(def.token.txt)) return true;
                        // A parameter declaration stays
                        // registered even when unused: its
                        // lit_word still emits the parameter
                        // store, and a struct-typed parameter
                        // is a type token without grabFromStack,
                        // unlike the scalar type words.
                        return isParameter(def.token)
                            || ((deadInitializersEvaluate
                                || (() => {
                                    for (let p = def.token.parent; p !== undefined; p = p.parent) {
                                        if (p.type === "ref_block") return true;
                                    }
                                    return false;
                                })())
                                && deadInitializerMustEvaluate(def.token, def))
                            || (def.token.childs.length === 1 && def.token.childs[0].grabFromStack) || def.reference.length > 0
                    }
                })
        );
        for (let i = token.childs.length - 1; i >= 0; i--) {
            const child = token.childs[i];
            removeUnusedDefinitions(child);
        }
    }

    let tryToRemove = true;
    while (tryToRemove) {
        setWordRefInContexts(ast);
        const numRemoved = removeUnusedWord(ast);
        tryToRemove = numRemoved > 0;
    }

    // A function only a sim body references gets no
    // codegen address either: its definition statement
    // is gone and nothing in the asm may name it.
    for (const def of simReferencedDefs) {
        if (def.type === "function" && def.reference.length === 0) def.simOnly = true;
    }
    removeUnusedDefinitions(ast);

}

// ---------------------------------------------------------------------------
// Incremental expansion DCE (see ExpansionDcePlan in ast.ts).
//
// prepareExpansionProgram replaces, for one macro expansion,
// the old sequence snapshot + checkForUnusedCode + buildLinks
// over the whole template: it splices the dead definition
// statements out of their parents, appends the call, relinks
// and cache-resets only the live tree, and returns an undo
// that restores the template. It returns undefined when the
// template or the call has a shape the graph does not model;
// the caller then runs the historical path unchanged.
//
// Two deliberate differences from checkForUnusedCode, both
// invisible to the simulator run that follows: context
// definition tables are not filtered (a dead spec stays
// registered; any live lookup of its name would have counted
// as a reference and kept the statement, and a word capture
// wants the name/type in scope anyway), and spec.reference
// arrays are not maintained (nothing reads them between
// expansions; the final program pass recounts from scratch).
// The kept statement set is the same greatest fixpoint: a
// definition referenced only by itself or by a dead cycle
// stays, as the iterative removal leaves it.
// ---------------------------------------------------------------------------

let dcePlanEpoch = 0;

// Deriving a descendant template's plan from its
// ancestor's was measured before being attempted
// (x11 compile): 384 plans, 236584 definition nodes;
// the ancestor plan was already built in 255 cases
// covering 147376 nodes, but appended names collided
// with a name the ancestor plan references in 122 of
// those, leaving 52026 nodes (22%) derivable by the
// simple no-collision condition. Even those need the
// exact registered-name diff (a macro inside an
// appended definition can register an overload whose
// name is not in the appended batch), union spec
// copies remapped, and definition parents that are
// root/level containers remapped to this occurrence's
// shells. That is not a clean slice yet; the flat
// integer representation below is the GC lever taken
// first, and reference records keyed by (context id,
// name) are the shape that would make invalidation
// exact instead of name-global. A per-build resolution
// cache on that key was measured and rejected: tables
// do not mutate during a build, so invalidation was
// exact by construction, but only 21% of reference
// resolutions (30% counting definition nodes) repeated
// a (context, name) pair within one build, and the Map
// entries cost more GC than the saved chain walks.

function buildExpansionDcePlan(astProgram: Token): ExpansionDcePlan | null {
    const epoch = ++dcePlanEpoch;
    // Stamp ancestor contexts with their integer id in
    // this occurrence, so resolution during the build
    // (and until a nested build overwrites the stamps)
    // reads a field instead of probing contextIds per
    // context level per reference.
    const occurrence = expansionOccurrences.get(astProgram);
    if (occurrence !== undefined) {
        occurrence.dceEpoch = epoch;
        const planContexts = occurrence.plan.contexts;
        for (let i = 0; i < planContexts.length; i++) {
            planContexts[i].dceContextEpoch = epoch;
            planContexts[i].dceContextId = i;
        }
    }
    const nodes: ExpansionDceNode[] = [];
    const specs: VarDefinitionSpec[] = [];
    // Spec ids by epoch stamp on the spec itself, not a
    // Map probed per reference and retained per plan
    // (227k Map entries over the 384 plans of the x11
    // compile). Builds are sequential; a stamp from an
    // earlier build fails the epoch check and is replaced.
    const specId = (spec: VarDefinitionSpec): number => {
        if (spec.dceSpecEpoch !== epoch) {
            spec.dceSpecEpoch = epoch;
            spec.dceSpecId = specs.length;
            specs.push(spec);
        }
        return spec.dceSpecId!;
    };
    let invalid = false;

    // One walk discovers the definition statements and
    // counts the references between them. The two walks
    // this fuses visited the same template tokens in the
    // same preorder -- 1.7M discover visits over the 386
    // plans of the x11 compile, on top of the counting
    // walk -- and their pruning already agreed except in
    // two places, both kept exact here:
    //
    // - a record subtree: discovery pruned it (field
    //   declarations are not statements the graph can
    //   splice), counting enters it (field values are
    //   ordinary references). Node creation is suppressed
    //   while recordDepth > 0, so references inside still
    //   attribute to the enclosing definition, as before.
    // - a !syntax template: counting scans its names as
    //   references without entering it, discovery entered
    //   it and fell back on a definition statement inside
    //   (counted as a template reference, not a statement
    //   the graph can splice). The castSyntax hook scans
    //   the template subtree with discovery's pruning for
    //   exactly that shape -- unless the template sits in
    //   a record, which discovery pruned whole.
    //
    // word_block, syntax_block, sim bodies and word
    // literals are pruned by both walks. A definition
    // token is entered before its children are counted,
    // so the owner stack top at entry is its parentNode
    // and references in its subtree attribute to it, as
    // the stamp-based owner lookup did. Node order is
    // the old discovery preorder. An invalid shape no
    // longer stops the walk early: the plan is discarded
    // whole below and the caller runs the historical
    // path, whose counting walk meets the same template.
    // References land in one flat (owner, spec id) pair
    // list, counting-sorted into the plan's Int32Array
    // below: a temporary edge array per referencing
    // owner allocated 111k arrays over the 386 plans of
    // the x11 compile, for lists averaging 2.4 entries,
    // and every reference scanned its owner's list for
    // duplicates. The sort is stable, so each owner's
    // edges keep first-reference order, and duplicates
    // are compacted out of the flat array in place.
    const pairs: number[] = [];
    const edgeCounts: number[] = [];
    const rootEdges: number[] = [];
    const simFunctionRefs: ExpansionDcePlan["simFunctionRefs"] = [];
    const ownerStack: Array<ExpansionDceNode | undefined> = [undefined];
    // What exit must undo per token entered (1 owner
    // pushed, 2 naked depth, 4 record depth), one number
    // stack, no frame object per token. The splice parent
    // comes from the walk: a shared template token's
    // parent link points at its ancestor occurrence, not
    // at this occurrence's shell.
    const frameFlags: number[] = [];
    let nakedDepth = 0;
    let recordDepth = 0;
    const scanCastSyntax = (token: Token) => {
        if (invalid || token.type === "record"
            || token.type === "word_block"
            || token.type === "syntax_block" || token.simBody
            || (token.type === "literal" && token.out instanceof Array && token.out[0] === "word")) return;
        for (const child of token.childs) {
            if (child.type === "lit_word" || child.type === "struct") {
                invalid = true;
                return;
            }
            scanCastSyntax(child);
            if (invalid) return;
        }
    };
    countReferences(astProgram, {
        resolve: (token, name) =>
            resolveOccurrenceDefinition(astProgram, token, name),
        reference: (def) => {
            const owner = ownerStack[ownerStack.length - 1];
            const id = specId(def);
            if (owner === undefined) {
                rootEdges.push(id);
            } else {
                pairs.push(owner.index, id);
                edgeCounts[owner.index]++;
            }
        },
        simReference: (def) => {
            specId(def);
            if (def.type === "function") {
                simFunctionRefs.push({ owner: ownerStack[ownerStack.length - 1], spec: def });
            }
        },
        castSyntax: (token) => {
            if (recordDepth === 0) scanCastSyntax(token);
        },
        enter: (token, parent) => {
            let flags = 0;
            if (token.type === "record") {
                recordDepth++;
                flags |= 4;
            } else if (recordDepth === 0 && parent !== undefined
                && (token.type === "lit_word" || token.type === "struct")) {
                // Discover a definition statement exactly
                // where removeUnusedWord would consider
                // splicing it.
                const spec = resolveOccurrenceDefinition(astProgram, token,
                    token.type === "lit_word"
                        ? token.txt : token.childs[0]?.txt ?? "");
                if (spec === undefined) {
                    invalid = true;
                } else {
                    const grab = token.type === "lit_word"
                        && token.childs.length === 1 && token.childs[0].grabFromStack;
                    const naked = nakedDefinitionOf(token) !== undefined;
                    const rom = token.type === "lit_word"
                        && token.childs[0]?.type === "rom_array";
                    // A never-read value definition inside
                    // a definition body whose initializer is
                    // not proven pure is a root, as in
                    // checkForUnusedCode on an expansion
                    // program: when the body executes, the
                    // initializer evaluates and its result
                    // is discarded. A top-level template
                    // definition is transported scope and
                    // gets no exemption: evaluating it here
                    // would repeat effects that belong to
                    // the real execution.
                    const exempt = !!(grab || naked || rom
                        || (ownerStack[ownerStack.length - 1] !== undefined
                            && deadInitializerMustEvaluate(token, spec)));
                    const parameter = !exempt && token.type === "lit_word"
                        && token.childs.length >= 1 && isTypeToken(token.childs[0]);
                    const parentNode = ownerStack[ownerStack.length - 1];
                    const node: ExpansionDceNode = {
                        index: nodes.length,
                        token,
                        parent,
                        spec,
                        specId: specId(spec),
                        exempt,
                        parameter,
                        inNaked: nakedDepth > 0,
                        parentNode,
                        firstChild: -1,
                        nextSibling: parentNode?.firstChild ?? -1,
                        edgeStart: 0,
                        edgeCount: 0,
                    };
                    if (parentNode !== undefined) parentNode.firstChild = node.index;
                    token.dceNodeEpoch = epoch;
                    token.dceNodeIndex = node.index;
                    nodes.push(node);
                    edgeCounts.push(0);
                    ownerStack.push(node);
                    flags |= 1;
                    if (naked) {
                        nakedDepth++;
                        flags |= 2;
                    }
                }
            }
            frameFlags.push(flags);
        },
        exit: () => {
            const flags = frameFlags.pop()!;
            if (flags & 1) ownerStack.pop();
            if (flags & 2) nakedDepth--;
            if (flags & 4) recordDepth--;
        },
    });
    if (invalid) return null;

    let edgeTotal = 0;
    for (let i = 0; i < nodes.length; i++) {
        nodes[i].edgeStart = edgeTotal;
        nodes[i].edgeCount = edgeCounts[i];
        edgeTotal += edgeCounts[i];
    }
    const rawEdges = new Int32Array(edgeTotal);
    const cursors = new Int32Array(nodes.length);
    for (let i = 0; i < nodes.length; i++) {
        cursors[i] = nodes[i].edgeStart;
    }
    for (let i = 0; i < pairs.length; i += 2) {
        rawEdges[cursors[pairs[i]]++] = pairs[i + 1];
    }
    const baseCounts = new Int32Array(specs.length);
    for (const id of rootEdges) {
        if (baseCounts[id] === 0) baseCounts[id]++;
    }
    // Compact duplicates out, owner by owner. The write
    // cursor never passes the read slice, so the flat
    // array compacts in place; baseCounts counts each
    // owner's deduplicated edges, as before.
    let write = 0;
    for (const node of nodes) {
        const start = node.edgeStart;
        const count = node.edgeCount;
        node.edgeStart = write;
        let kept = 0;
        for (let i = 0; i < count; i++) {
            const id = rawEdges[start + i];
            let duplicate = false;
            for (let j = 0; j < kept; j++) {
                if (rawEdges[write + j] === id) {
                    duplicate = true;
                    break;
                }
            }
            if (!duplicate) {
                rawEdges[write + kept++] = id;
                baseCounts[id]++;
            }
        }
        node.edgeCount = kept;
        write += kept;
    }
    const edges = rawEdges.slice(0, write);
    const specNodeHead = new Int32Array(specs.length).fill(-1);
    const nodeNextBySpec = new Int32Array(nodes.length);
    for (const node of nodes) {
        nodeNextBySpec[node.index] = specNodeHead[node.specId];
        specNodeHead[node.specId] = node.index;
    }
    return {
        nodes, specs, edges, specNodeHead, nodeNextBySpec,
        baseCounts, simFunctionRefs,
    };
}


// Prepared dead set for one DCE plan and one set of
// call-referenced spec ids: the greatest-fixpoint
// deactivation over every plan node used to run at
// every expansion against the same template, although
// the template and the call's referenced specs are
// usually the same macro name again. The cached entry
// holds the spliced child list per live parent (with
// the original list identity it was filtered from, so
// a template whose child lists changed since -- a
// union definition inserted and not removed, a restore
// that landed elsewhere -- misses and recomputes), the
// unused-parameter warnings to re-emit, and the simOnly
// specs to re-mark. Applying an entry copies each
// filtered list, so the simulator run cannot mutate
// the cached one; the undo restores originals as
// before.
type PreparedExpansion = {
    parents: Array<{ parent: Token, original: Token[], filtered: Token[] }>,
    warnings: Token[],
    simOnly: VarDefinitionSpec[],
};
const preparedExpansions = new WeakMap<
    ExpansionDcePlan, Map<string, PreparedExpansion>>();
const planSpecIds = new WeakMap<
    ExpansionDcePlan, WeakMap<VarDefinitionSpec, number>>();

function prepareExpansionProgram(
    astProgram: Token,
    block: Token,
    newCall: Token,
): (() => void) | undefined {
    // A call carrying a sim body or a definition statement
    // outside quoted material is not modelled: the graph
    // only splices template statements, and a sim body in
    // the call would register sim references of its own.
    let unmodelled = false;
    const scanCall = (token: Token) => {
        if (unmodelled) return;
        if (token.simBody) { unmodelled = true; return; }
        if (token.type === "record" || token.type === "word_block"
            || token.type === "syntax_block"
            || (token.type === "literal" && token.out instanceof Array && token.out[0] === "word")) return;
        for (const child of token.childs) {
            if (child.type === "lit_word" || child.type === "struct") {
                unmodelled = true;
                return;
            }
            scanCall(child);
        }
    };
    scanCall(newCall);
    if (unmodelled) return undefined;

    let plan = S.expansionDcePlans.get(astProgram);
    if (plan === undefined) {
        plan = buildExpansionDcePlan(astProgram);
        S.expansionDcePlans.set(astProgram, plan);
    }
    if (plan === null) return undefined;

    // References from the call itself are root references.
    const callSpecs = new Set<VarDefinitionSpec>();
    const callWrapper = {
        type: "block", txt: "[ ]", sourceTxt: "[ ]", loc: newCall.loc,
        position: "prefix", priority: 10, ins: [], childs: [newCall],
        context: block.context,
    } as Token;
    countReferences(callWrapper, {
        resolve: (token, name) =>
            resolveOccurrenceDefinition(astProgram, token, name),
        reference: (def) => { callSpecs.add(def); },
    });

    // Call spec -> plan spec id, cached per plan: the
    // build stamp when it still points at this spec in
    // this plan, else a linear scan once (a .caxx-restored
    // plan carries no live stamps, and a nested plan
    // build overwrites stamps with its own ids).
    let specIds = planSpecIds.get(plan);
    if (specIds === undefined) {
        specIds = new WeakMap();
        planSpecIds.set(plan, specIds);
    }
    const planSpecId = (spec: VarDefinitionSpec): number => {
        let id = specIds!.get(spec);
        if (id === undefined) {
            const stamped = spec.dceSpecId;
            id = stamped !== undefined && plan.specs[stamped] === spec
                ? stamped
                : plan.specs.indexOf(spec);
            specIds!.set(spec, id);
        }
        return id;
    };
    const callIds: number[] = [];
    for (const spec of callSpecs) {
        const id = planSpecId(spec);
        if (id >= 0) callIds.push(id);
    }
    callIds.sort((a, b) => a - b);
    const preparedKey = callIds.join(",");

    let preparedByKey = preparedExpansions.get(plan);
    if (preparedByKey === undefined) {
        preparedByKey = new Map();
        preparedExpansions.set(plan, preparedByKey);
    }
    let prepared = preparedByKey.get(preparedKey);
    if (prepared !== undefined
        && prepared.parents.some(entry => entry.parent.childs !== entry.original)) {
        prepared = undefined;
    }

    if (prepared === undefined) {
        const counts = plan.baseCounts.slice();
        for (const id of callIds) counts[id]++;

        // Greatest fixpoint, as the iterative removal
        // computes: deactivate a removable definition
        // whose spec nobody live references, which drops
        // its own references and deactivates everything
        // nested inside it.
        const active = new Uint8Array(plan.nodes.length).fill(1);
        const queue: ExpansionDceNode[] = [];
        const enqueueIfDead = (node: ExpansionDceNode) => {
            if (active[node.index] && !node.exempt && !node.parameter
                && counts[node.specId] === 0) queue.push(node);
        };
        for (const node of plan.nodes) enqueueIfDead(node);
        const deactivate = (node: ExpansionDceNode) => {
            if (!active[node.index]) return;
            active[node.index] = 0;
            for (let e = node.edgeStart;
                e < node.edgeStart + node.edgeCount; e++) {
                const id = plan.edges[e];
                counts[id]--;
                if (counts[id] === 0) {
                    for (let candidate = plan.specNodeHead[id];
                        candidate >= 0;
                        candidate = plan.nodeNextBySpec[candidate]) {
                        enqueueIfDead(plan.nodes[candidate]);
                    }
                }
            }
            for (let child = node.firstChild; child >= 0;
                child = plan.nodes[child].nextSibling) {
                deactivate(plan.nodes[child]);
            }
        };
        while (queue.length > 0) deactivate(queue.pop()!);

        const warnings: Token[] = [];
        for (const node of plan.nodes) {
            if (node.parameter && active[node.index] && !node.inNaked
                && counts[node.specId] === 0) {
                warnings.push(node.token);
            }
        }
        const simOnly: VarDefinitionSpec[] = [];
        for (const { owner, spec } of plan.simFunctionRefs) {
            if (owner !== undefined && !active[owner.index]) continue;
            if (callSpecs.has(spec)) continue;
            const id = planSpecId(spec);
            if (id >= 0 && counts[id] === 0) simOnly.push(spec);
        }

        const deadByParent = new Map<Token, Set<Token>>();
        for (const node of plan.nodes) {
            if (active[node.index]) continue;
            // Dead inside a dead definition: the
            // ancestor's splice already removes this
            // subtree.
            let ancestorDead = false;
            for (let a = node.parentNode; a !== undefined; a = a.parentNode) {
                if (!active[a.index]) { ancestorDead = true; break; }
            }
            if (ancestorDead) continue;
            let dead = deadByParent.get(node.parent);
            if (dead === undefined) {
                dead = new Set();
                deadByParent.set(node.parent, dead);
            }
            dead.add(node.token);
        }
        prepared = {
            parents: [...deadByParent].map(([parent, dead]) => ({
                parent,
                original: parent.childs,
                filtered: parent.childs.filter(child => !dead.has(child)),
            })),
            warnings,
            simOnly,
        };
        preparedByKey.set(preparedKey, prepared);
    }

    // Unused type-token declarations warn once per
    // expansion, cached entry or not.
    for (const token of prepared.warnings) {
        logError(token.loc, `unused parameter '${token.txt}'`, true);
    }
    // A function only a live sim body references gets no
    // codegen address, as in checkForUnusedCode.
    for (const spec of prepared.simOnly) spec.simOnly = true;

    // Splice dead statements out of live parents and
    // append the call, recording every child list
    // touched.
    const undoChilds: Array<[Token, Token[]]> = [];
    let blockSpliced = false;
    for (const entry of prepared.parents) {
        undoChilds.push([entry.parent, entry.parent.childs]);
        entry.parent.childs = entry.parent === block
            ? [...entry.filtered, newCall]
            : [...entry.filtered];
        if (entry.parent === block) blockSpliced = true;
    }
    if (!blockSpliced) {
        undoChilds.push([block, block.childs]);
        block.childs = [...block.childs, newCall];
    }

    // Relink and cache-reset the live tree only, reversing
    // ref_block parameters as buildLinks does. Dead subtrees
    // are already spliced out, so the walk never enters
    // them; links inside them are rewritten if a later
    // expansion keeps them.
    const undoReversed: Array<[Token, Token[], boolean | undefined]> = [];
    const relink = (token: Token) => {
        if (token.type === "ref_block" && !token.parameterReversed) {
            undoReversed.push([token, token.childs, token.parameterReversed]);
            const params = token.childs.filter(isParameter).reverse();
            const nonParams = token.childs.filter(t => !isParameter(t));
            token.childs = params.concat(nonParams);
            token.parameterReversed = true;
        }
        for (let i = 0; i < token.childs.length; i++) {
            const child = token.childs[i];
            child.parent = token;
            child.sibling = i < token.childs.length - 1 ? token.childs[i + 1] : undefined;
            child.index = i;
            child.functionIndex = undefined;
            child.auxSimValue = undefined;
            relink(child);
        }
    };
    astProgram.parent = undefined;
    relink(astProgram);

    return () => {
        for (const [token, childs, parameterReversed] of undoReversed) {
            token.childs = childs;
            token.parameterReversed = parameterReversed;
        }
        for (const [parent, childs] of undoChilds) {
            parent.childs = childs;
        }
    };
}
