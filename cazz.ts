// Facade: pipeline orchestration (tokenize -> parse ->
// optimise -> assign -> allocate -> compile -> peephole),
// the classic compile() dispatch, the CLI main() and the
// compileCazzillo() embedding API. Shared types and state
// live in src/ast.ts, instruction definitions in
// src/vocabulary.ts, parsing in src/parser.ts, the
// simulator in src/sim.ts, code generation in
// src/backend6502.ts, src/zp6502.ts and src/x86.ts;
// nothing imports
// this file. The callbacks below wire the dispatch and
// the type checker into the modules that must not import
// the facade or each other. See docs/refactor-plan.md.

import {
    S, CAZZILLO_VERSION, CazzilloCompileError, containsSyntaxType, dumpAst, exit,
    getWordDefinition, humanReadableToken, is6502Target, isAmigaTarget, isDefinitionAlias, isMacroSignature, isX86Target,
    loopBodyHasAnyJump, numberWidthForTarget,
    logError, MacroCompileError, nakedDefinitionOf, runtimePureDefinitionOf, parseMacroTraceFilter, resetCompilerState,
    splitMacroTraceEntries,
    sizeOfValueType, tokenToString, verboseLogging, VIC20_LAYOUTS, VIC20_RAM_NAMES, vic20Layout,
} from "./src/ast.ts";
import type {
    Assembly, AST, CazzilloDiagnostic, CompileProgress, CompilerLogLevel, Context, Location,
    Target, Token, VarDefinitionSpec, Vic20Ram, Vocabulary,
} from "./src/ast.ts";
import { buildLinks, createVocabulary } from "./src/vocabulary.ts";
import {
    absoluteFileName, analyzeDeadInits, bindLoopJumps, checkForUnusedCode, collectReservedHeader,
    flushProgressFiles, optimizeSecondPass, parse, prettyPrintFunctionSignature, readFile, reportProgress,
    tokenizeProgram, typeCheck, unwrapSingleChild,
} from "./src/parser.ts";
import { sim } from "./src/sim.ts";
import {
    checkVcsSubset, compileLiteral, emitters6502, optimizeAsm, pruneProgInit6502,
    scanCalledLabels,
} from "./src/backend6502.ts";
import { compileLiteralX86, emittersX86, gasComments, setX86CompileSubtree } from "./src/x86.ts";
import { compileLiteralM68k, emittersM68k, parseAmigaHunk, wrapAmigaAdf, wrapAmigaDosAdf } from "./src/m68k.ts";
import {
    allocateHotVariables, analyzeAllocation, analyzeZpByteRanges, analyzeZpStaticArrays,
    compileBlockZpCmpSwap, compileCallStatementZpRegister, compileChangeZpRegister,
    compileEitherZpRegister, compileExprToZpRegister, compileForeach, compileIfWhileZpRegister,
    compileIncZpRegister, compilePairExprToZpRegisters, compilePokeZpRegister,
    compile64Expr, compileEmitZpRegister, compilePrintZpRegister, compileRefBlockZpRegister, compileSetArrowZpRegister,
    compileSetWordZpRegister, compileStructExprToZpRegister, configureZpPool, labelNumbering,
    prepareZpFunctionCalls, printAllocReport, pruneZpProvablyDeadBranches, recordZpFallback, zpDivModCseAnalyseBlock, zpGenericCseAnalyseBlock, zpGenericCseRegister, zpGenericCseUnregister,
    zpDivModCseRegister, zpDivModCseUnregister, zpFallbackReportText, zpIsPairType,
    zpIsStructType, zpIsWide64Type, zpMultCseAnalyseBlock, zpMultCseRegister, zpMultCseUnregister, zpSequencePlan,
} from "./src/zp6502.ts";
import { setCompileNode } from "./src/zp6502.ts";
import {
    compileSharp, SHARP_DEFAULT_ORIGIN, SHARP_DEFAULT_RAM,
} from "./src/lh5801.ts";
import { assemble as assembleLh5801 } from "./src/lh5801asm.ts";
import { sharpRomRevision } from "./src/sharprom.ts";
import {
    caxxExportSnapshots, caxxSeedSnapshots, caxxSetCompilerHashOverride,
} from "./src/caxx.ts";
import { setCompileNode as setBackendCompileNode } from "./src/backend6502.ts";
import { setTypeCheck as setVocabularyTypeCheck } from "./src/vocabulary.ts";

export { CAZZILLO_VERSION, CazzilloCompileError };
export type { CazzilloDiagnostic, CompilerLogLevel, CompileProgress } from "./src/ast.ts";

// Register the classic dispatch for zp fallback/inlined
// bodies and for the two classic emitters that compile a
// nested subtree (see src/zp6502.ts, src/backend6502.ts),
// and the parser type checker for incDecInstruction.
// compile and typeCheck are hoisted/imported, so this
// runs safely at module load, before any compilation.
setCompileNode(compile);
setBackendCompileNode(compile);
setVocabularyTypeCheck(typeCheck);

function countAstNodes(token: Token): number {
    let count = 1;
    for (const child of token.childs) count += countAstNodes(child);
    return count;
}

// A definition with a Word parameter but no quoted-block
// return is not a macro: it is an ordinary function whose
// parameter has no runtime representation, so it can only
// run in the simulator. Name it at the definition/call
// site instead of failing late on a word block inside.
function checkWordParamDefinition(ast: Token, target: Target) {
    if (target === "sim") return;
    const signature = ast.functionSignature;
    if (signature?.wordParam === undefined) return;
    const { name, type } = signature.wordParam;
    logError(ast.loc, containsSyntaxType(type)
        ? `'${ast.txt}', parameter '${name}': Syntax parameters exist only at compile time, inside macros and the helpers they call while expanding`
        : `'${ast.txt}', parameter '${name}': Word and array Word parameters are only for macros`);
    exit();
}

// Syntax values are compile-time handles into the parser
// AST: a capture or a !syntax template that survives into
// the final program would reach code generation with no
// runtime representation. Macro bodies are exempt (they
// already expanded; the definition statement is data),
// as are quoted blocks and sim bodies. Everything else
// is a clear error here, before any backend analysis.
function checkSyntaxRuntime(ast: Token, target: Target) {
    if (target === "sim") return;
    const scan = (token: Token) => {
        if (token.type === "word_block" || token.simBody) return;
        if (token.type === "syntax_block" || token.type === "cast_syntax"
            || (token.type === "word" && containsSyntaxType(token.out))) {
            logError(token.loc,
                "Syntax exists only at compile time, inside macros and the helpers they call while expanding: it cannot reach runtime code");
            exit();
        }
        if (token.type === "lit_word" && token.childs[0]?.type === "ref_block") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function"
                && (token.functionSignature !== undefined
                    ? isMacroSignature(token.functionSignature)
                        || token.functionSignature.wordParam !== undefined
                    : def.signatures.every(sig => isMacroSignature(sig)
                        || sig.wordParam !== undefined))) {
                return;
            }
        }
        for (const child of token.childs) scan(child);
    };
    scan(ast);
}

const wrappingRuntimePure = new Set<Token>();

// The x86 derived-pointer preheader compiles an invariant
// subtree once through this dispatch (see src/x86.ts).
setX86CompileSubtree((token, target) => compile(S.vocabulary, token, target));

function compile(vocabulary: Vocabulary, ast: Token, target: Target): Assembly {
    if (S.hostOnProgress) {
        S.progressNodesCompiled++;
        if (S.progressNodesCompiled % 128 === 0 || S.progressNodesCompiled === S.progressNodesTotal) {
            reportProgress({
                phase: "generating",
                nodesCompiled: S.progressNodesCompiled,
                nodesTotal: S.progressNodesTotal,
            });
        }
    }

    // Only a runtime call is an error: the definition
    // statement of a macro helper (called while a macro
    // expands, like the VCS sprite text builder) is data
    // here, and its body is dead code for code generation.
    if (ast.type === "word") {
        checkWordParamDefinition(ast, target);
    }
    if (ast.type === "lit_word"
        && ast.functionSignature?.wordParam !== undefined
        && target !== "sim") {
        return [`; macro helper '${ast.txt}' (compile-time only, no runtime body)`];
    }
    if (ast.type === "lit_word"
        && isMacroSignature(ast.functionSignature)) {
        return [`; macro definition '${ast.txt}' (expanded at compile time, no runtime body)`];
    }

    if (ast.type === "foreach" && !isX86Target(target) && !isAmigaTarget(target)) return compileForeach(vocabulary, ast, target);

    // foreach-field is simulator / compile-time only for
    // now (a phase, not a permanent rule): inside a macro it
    // already expanded away, so reaching code generation
    // means a normal function on a real target.
    if (ast.type === "foreach_field" && target !== "sim") {
        logError(ast.loc,
            `foreach-field is only available in the simulator and at compile time inside macros for now, not on target '${target}' yet`);
        exit();
    }

    // A local declaration whose literal initializer is
    // dead (every read dominated by a later assignment)
    // emits nothing: no literal push, no store.
    if (ast.deadInit && !isX86Target(target) && !isAmigaTarget(target)) {
        return [`; dead initializer of '${ast.txt}' skipped, every read is assigned first`];
    }

    // A naked definition emits nothing at the definition
    // point: no jump over the body, no address stored in a
    // slot. Live naked bodies are emitted once with the
    // runtime after END_PRG (see nakedBodiesAsm); a body no
    // generated code calls is simply not there.
    if (nakedDefinitionOf(ast) !== undefined) {
        // VIC-20 screen bodies are runtime definitions on
        // every 6502 target; off-target they emit not even
        // the comment, so C64/VCS assembly stays identical.
        if (target !== "vic20" && ast.txt.endsWith("_VIC20")) return [];
        // Stage-1 signed/2Long runtime bodies: no comment
        // either, so programs that never mention the new
        // types keep byte-identical assembly.
        if (/^(ADD64|SUB64|MUL64|DIV64|MOD64|SDIV|SMOD|BINBCD64|PRINT_SBYTE|PRINT_SNUMBER|PRINT_SLONG|PRINT_S2LONG|PRINT_2LONG|NUM2STR_S|NUM2STR_U64|PRINT_VALUE2)/.test(ast.txt)) return [];
        return [`; naked definition '${ast.txt}' (body emitted with the runtime)`];
    }

    // A pure runtime definition compiles its body here,
    // wrapped in markers: the prog pass below decides
    // liveness from the generated calls and relocates a
    // live body after END_PRG like a naked one, dropping
    // a dead one whole (see runtimePureDefinitionOf).
    if (runtimePureDefinitionOf(ast) && is6502Target(target)
        && !wrappingRuntimePure.has(ast)) {
        wrappingRuntimePure.add(ast);
        try {
            return [`; runtime-pure begin ${ast.txt}`,
                ...compile(vocabulary, ast, target),
                `; runtime-pure end ${ast.txt}`];
        } finally {
            wrappingRuntimePure.delete(ast);
        }
    }

    // A signature inlined at every call site needs no
    // standalone body: neither the classic entry nor the
    // ZPCALL duplicate is emitted, and no address is stored.
    if (ast.type === "lit_word" && ast.functionSignature !== undefined
        && S.zpInlineSuppressedSignatures.has(ast.functionSignature)) {
        return [`; zp: definition '${ast.txt}' inlined at every call site, standalone body suppressed`];
    }

    // A classic-dead signature emits only its ZPCALL body:
    // no classic copy, no address push, no slot store, since
    // every call site enters through ZPCALL or inline
    // expansion and the address is never taken.
    if (ast.type === "lit_word" && ast.functionSignature !== undefined
        && (S.zpClassicDeadSignatures.has(ast.functionSignature)
            || S.zpClassicEntryDeadSignatures.has(ast.functionSignature))
        && S.zpRegistersEnabled && is6502Target(target)) {
        return compileRefBlockZpRegister(vocabulary,
            ast.functionSignature.token.childs[0], target);
    }

    // Early return inside an inline expansion: value into
    // R0/R1, jump to the end of the expansion. The return
    // expression compiles through the register path, whose
    // support prepareZpFunctionCalls already proved.
    if (ast.type === "return" && S.zpInlineStack.length > 0
        && S.zpRegistersEnabled && is6502Target(target)) {
        const frame = S.zpInlineStack[S.zpInlineStack.length - 1];
        const expr = ast.childs[0];
        const ret: Assembly = [`; zp: inline return from inlined body`];
        if (frame.out !== "void" && expr !== undefined) {
            if (zpIsWide64Type(frame.out)) {
                ret.push(...compile64Expr(expr, 0));
            } else if (zpIsPairType(frame.out)) {
                ret.push(...compilePairExprToZpRegisters(expr, 0));
            } else if (zpIsStructType(frame.out)) {
                ret.push(...compileStructExprToZpRegister(expr, 0));
            } else {
                ret.push(...compileExprToZpRegister(expr, 0, frame.needHigh));
            }
        } else if (expr !== undefined && expr.out !== "void") {
            ret.push(...compile(vocabulary, expr, target));
        }
        ret.push(`JMP ${frame.endLabel}`);
        return ret;
    }

    // Early return inside a duplicated zp body: value into
    // R0/R1, jump to the body's end label and RTS there.
    // Eligibility (every return expression register-supported)
    // was proved by prepareZpFunctionCalls.
    if (ast.type === "return" && S.zpReturnStack.length > 0
        && S.zpRegistersEnabled && is6502Target(target)) {
        const frame = S.zpReturnStack[S.zpReturnStack.length - 1];
        const expr = ast.childs[0];
        const ret: Assembly = [`; zp: early return from duplicated zp body`];
        if (frame.out !== "void" && expr !== undefined) {
            if (zpIsWide64Type(frame.out)) {
                ret.push(...compile64Expr(expr, 0));
            } else if (zpIsPairType(frame.out)) {
                ret.push(...compilePairExprToZpRegisters(expr, 0));
            } else if (zpIsStructType(frame.out)) {
                ret.push(...compileStructExprToZpRegister(expr, 0));
            } else {
                ret.push(...compileExprToZpRegister(expr, 0));
            }
        }
        ret.push(`JMP ${frame.endLabel}`);
        return ret;
    }

    if (S.zpRegistersEnabled && is6502Target(target)) {
        if (ast.type === "ref_block") return compileRefBlockZpRegister(vocabulary, ast, target);
        const cmpSwapAsm = compileBlockZpCmpSwap(vocabulary, ast, target);
        if (cmpSwapAsm !== undefined) return cmpSwapAsm;
        const zpAsm = compileEmitZpRegister(ast) ?? compilePrintZpRegister(ast) ?? compileSetWordZpRegister(ast) ?? compileChangeZpRegister(ast) ?? compilePokeZpRegister(ast) ?? compileIncZpRegister(ast) ?? compileCallStatementZpRegister(ast) ?? compileSetArrowZpRegister(ast) ?? compileEitherZpRegister(vocabulary, ast, target) ?? compileIfWhileZpRegister(vocabulary, ast, target);
        if (zpAsm !== undefined) return zpAsm;
        recordZpFallback(ast);
    }

    // if/while on a negated condition, classic only:
    // compile the inner condition and branch
    // inverted, instead of materialising the not on the
    // stack and flipping it (+22 bytes on 6502). The zp
    // path above already branches inverted, and either
    // with a not condition is swapped to the direct form
    // by normalizeEitherForms, so this is the remaining
    // shape: a written if [c] ! and the if-not an empty
    // then branch normalises to.
    if ((ast.type === "if" || ast.type === "while") && ast.childs.length === 2
        && !(ast.type === "while" && loopBodyHasAnyJump(ast))
        && !isX86Target(target) && !isAmigaTarget(target)) {
        const condNode = unwrapSingleChild(ast.childs[0]);
        if (condNode.type === "not" && condNode.childs.length === 1
            && condNode.out === "bool") {
            const ret: Assembly = [`; ${ast.type} on a negated condition, branch inverted`];
            if (ast.type === "while") ret.push("startloop@:");
            ret.push(...compile(vocabulary, condNode.childs[0], target));
            if (is6502Target(target)) {
                ret.push(
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "BEQ trueblock@",
                    "JMP endblock@ ; if not all zero",
                    "trueblock@:",
                );
            } else {
                console.log(`target system '${target}' unknown`);
                exit();
            }
            ret.push(...compile(vocabulary, ast.childs[1], target));
            if (ast.type === "while") {
                ret.push("JMP startloop@");
            }
            ret.push("endblock@:");
            labelNumbering(ret);
            return ret;
        }
    }

    let ret: Assembly = [];
    // Emitter table by target family: the x86 table for
    // linux and freebsd, the m68k table for amiga, the
    // classic table unchanged for the 6502 targets.
    if (target === "sharp") {
        // The Sharp backend walks the AST itself (stack
        // convention in src/lh5801.ts); the pipelines call
        // compileSharp on the prog token directly.
        return compileSharp(ast, {
            origin: S.sharpOrigin ?? SHARP_DEFAULT_ORIGIN,
            ramBytes: S.sharpRam ?? SHARP_DEFAULT_RAM,
            romRevision: S.sharpRom ?? "",
            compact: S.compact,
        });
    }
    const emitter = isX86Target(target) ? emittersX86[ast.type]
        : isAmigaTarget(target) ? emittersM68k[ast.type]
        : emitters6502[ast.type];

    const loc = `${ast.loc.row}: ${ast.loc.col}`;
    const wordtype = prettyPrintFunctionSignature(ast);
    const tokenType = humanReadableToken(ast.type);
    const instructionLabel = `; ${loc} ${tokenType} ${ast.sourceTxt.substring(0, 20) + (ast.sourceTxt.length > 20 ? "..." : "")} type: ${wordtype}`;

    // PRELUDE
    if (ast.type !== "literal") {
        if (emitter.prelude) {
            ret.push("; Prelude for:");
            ret.push(instructionLabel);
            ret = ret.concat(emitter.prelude(ast, target));
        }
    }

    // Multiplication CSE across the statements of a block: the
    // first generic multiplication stores its product, identical
    // multiplications in later statements load it while the
    // operands are provably unchanged (see zpMultCseAnalyseBlock).
    const csePlan = S.zpRegistersEnabled && is6502Target(target)
        && (ast.type === "block" || ast.type === "prog") && ast.childs.length >= 2
        ? zpMultCseAnalyseBlock(ast.childs) : undefined;
    if (csePlan !== undefined) zpMultCseRegister(csePlan);
    // Divmod pairs in the same block divide once (see
    // zpDivModCseAnalyseBlock).
    const divModPlans = S.zpRegistersEnabled && is6502Target(target)
        && (ast.type === "block" || ast.type === "prog") && ast.childs.length >= 2
        ? zpDivModCseAnalyseBlock(ast.childs) : [];
    if (divModPlans.length > 0) zpDivModCseRegister(divModPlans);
    const genericPlans = S.zpRegistersEnabled && is6502Target(target)
        && (ast.type === "block" || ast.type === "prog") && ast.childs.length >= 1
        ? zpGenericCseAnalyseBlock(ast.childs) : [];
    if (genericPlans.length > 0) zpGenericCseRegister(genericPlans);

    const seqPlan = S.zpRegistersEnabled && is6502Target(target)
        && !S.zpCompilingClassicCopy
        && (ast.type === "block" || ast.type === "prog")
        ? zpSequencePlan(ast.childs) : undefined;
    for (let i = 0; i < ast.childs.length; i++) {
        let generateAssemblyChild: boolean = true;
        if (emitter.childPrelude) {
            const retAsseblyChild = emitter.childPrelude(ast, i, target);
            if (retAsseblyChild !== undefined) {
                ret = ret.concat(retAsseblyChild);
            } else {
                ret = ret.concat([
                    `; no child generation for '${ast.txt}'`
                ]);
                generateAssemblyChild = false;
            }
        }
        if (generateAssemblyChild) {
            const action = seqPlan?.get(ast.childs[i]);
            if (action !== undefined && ast.childs[i].type !== "while") {
                ret = ret.concat(action.asm);
            } else {
                S.zpPureFillXZero = action?.xZero === true;
                ret = ret.concat(compile(vocabulary, ast.childs[i], target));
                S.zpPureFillXZero = false;
            }
        }
        if (emitter.childEpilogue) {
            const retAsseblyChildEpilogue = emitter.childEpilogue(ast, i, target);
            labelNumbering(retAsseblyChildEpilogue);
            ret = ret.concat(retAsseblyChildEpilogue);
        }
    }

    if (csePlan !== undefined) zpMultCseUnregister(csePlan);
    if (divModPlans.length > 0) zpDivModCseUnregister(divModPlans);
    if (genericPlans.length > 0) zpGenericCseUnregister(genericPlans);

    // lets' compile for real
    if (ast.type === "literal") {
        ret = ret.concat(isX86Target(target)
            ? compileLiteralX86(ast, target)
            : isAmigaTarget(target)
            ? compileLiteralM68k(ast, target)
            : compileLiteral(ast, target));
    } else {
        ret.push(instructionLabel);
        if (ast.type === "prog") {
            // The prog generateAsm emits the runtime and the
            // live naked bodies. Their roots are the labels
            // the code generated so far calls: prelude/init
            // plus user code and epilogues are all in ret.
            // Save/restore around the call so a nested
            // compile(prog) could not leak roots either way;
            // today compile(prog) runs once per pipeline (CLI
            // and compileCazzillo), macro expansions never
            // generate asm.
            // Init on demand: drop prelude inits nothing
            // in the generated program references, before
            // scanning roots, so their JSRs root no body.
            // Pure runtime bodies: extract the marked
            // segments, keep exactly those the generated
            // code calls (by runtime label or ZPCALL entry,
            // transitively through live naked and pure
            // bodies -- EMIT's JMP CLS roots CLS), drop the
            // rest, and relocate live ones after END_PRG
            // like naked bodies, so an unused routine costs
            // nothing and a used one pays no jump-over.
            const pureSegments: { name: string, lines: Assembly }[] = [];
            if (is6502Target(target)) {
                const kept: Assembly = [];
                for (let i = 0; i < ret.length; i++) {
                    const begin = ret[i].match(/^; runtime-pure begin (\S+)$/);
                    if (begin === null) { kept.push(ret[i]); continue; }
                    const lines: Assembly = [];
                    i++;
                    while (i < ret.length
                        && !ret[i].startsWith("; runtime-pure end ")) {
                        lines.push(ret[i++]);
                    }
                    pureSegments.push({ name: begin[1], lines });
                }
                ret = kept;
            }
            // Prune after extraction: a pure body's own
            // screen constants must not root the CLS init.
            ret = pruneProgInit6502(ret, ast, target);
            const vic20Aliases: Record<string, string> = target === "vic20"
                ? { CLS: "CLS_VIC20", EMIT: "EMIT_VIC20", SCROLL_UP: "SCROLL_UP_VIC20" }
                : {};
            const nakedLines = new Map<string, Assembly>();
            for (const child of ast.childs) {
                if (nakedDefinitionOf(child) === undefined) continue;
                const asmToken = child.childs[0].childs.find(
                    (c: Token) => c.type === "asm");
                const codeToken = asmToken?.childs[0];
                if (codeToken === undefined) continue;
                nakedLines.set(child.txt, codeToken.type === "array_block"
                    ? codeToken.childs.map((t: Token) => t.txt)
                    : [codeToken.txt]);
            }
            // A call to a label defined inside a naked body
            // (PRINT_STRING_REG, the register entry past the
            // classic stack pops) roots that body, exactly as
            // nakedBodiesAsm decides emission: without the
            // owner map this closure never scanned EMIT for a
            // prin-string-only program and the pure SCROLL_UP
            // it calls stayed dead while EMIT was emitted.
            const nakedOwner = new Map<string, string>();
            for (const [name, lines] of nakedLines) {
                nakedOwner.set(name, name);
                for (const line of lines) {
                    const label = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*):/);
                    if (label !== null && !nakedOwner.has(label[1])) {
                        nakedOwner.set(label[1], name);
                    }
                }
            }
            const called = scanCalledLabels(ret);
            const livePure = new Set<string>();
            const liveNaked = new Set<string>();
            for (let changed = true; changed;) {
                changed = false;
                for (const name of [...called]) {
                    const nakedName = nakedOwner.get(vic20Aliases[name] ?? name);
                    if (nakedName !== undefined && !liveNaked.has(nakedName)) {
                        liveNaked.add(nakedName);
                        changed = true;
                        for (const label of scanCalledLabels(nakedLines.get(nakedName)!)) {
                            if (!called.has(label)) { called.add(label); changed = true; }
                        }
                    }
                }
                for (const segment of pureSegments) {
                    if (livePure.has(segment.name)) continue;
                    // On VIC-20 the plain label belongs to
                    // the *_VIC20 naked body; the pure body
                    // of that name is shadowed and dead.
                    const byName = called.has(segment.name)
                        && vic20Aliases[segment.name] === undefined;
                    const byEntry = segment.lines.some(line =>
                        /^ZPCALL_\d+:$/.test(line.trim())
                        && called.has(line.trim().slice(0, -1)));
                    if (byName || byEntry) {
                        livePure.add(segment.name);
                        changed = true;
                        for (const label of scanCalledLabels(segment.lines)) {
                            if (!called.has(label)) { called.add(label); changed = true; }
                        }
                    }
                }
            }
            const savedRoots = S.nakedCodegenRoots;
            S.nakedCodegenRoots = called;
            try {
                const emitted = emitter.emit(ast, target);
                const liveLines = pureSegments
                    .filter(segment => livePure.has(segment.name))
                    .flatMap(segment => {
                        const lines = segment.lines.filter(line =>
                            !/^JMP AFTER_\d+$/.test(line.trim())
                            && !/^AFTER_\d+:$/.test(line.trim()));
                        const entry = lines.findIndex(line =>
                            /^ZPCALL_\d+:$/.test(line.trim()));
                        lines.splice(entry === -1 ? 0 : entry, 0,
                            `; pure runtime routine '${segment.name}' (live: called from generated code)`,
                            `${segment.name}:`);
                        return lines;
                    });
                const endPrg = emitted.indexOf("END_PRG:");
                if (liveLines.length > 0 && endPrg !== -1) {
                    emitted.splice(endPrg + 2, 0, ...liveLines);
                } else if (liveLines.length > 0) {
                    emitted.push(...liveLines);
                }
                ret = ret.concat(emitted);
            } finally {
                S.nakedCodegenRoots = savedRoots;
            }
        } else {
            ret = ret.concat(emitter.emit(ast, target));
        }
    }

    labelNumbering(ret);

    return ret;
}

function addIndent(code: Assembly) {
    for (let i = 0; i < code.length; i++) {
        const isAssignment = code[i].includes(" = ");
        if (isAssignment) continue;
        const isDeclareSpace = code[i].includes(" DS ");
        if (isDeclareSpace) continue;
        // Labelled BYTE data (trailing data in a naked body)
        // needs the label in column 0 for dasm, like DS.
        const isByteData = /^[A-Za-z_][A-Za-z0-9_]*\s+BYTE\b/.test(code[i]);
        if (isByteData) continue;
        const hasLabel = /^\S+\:/.test(code[i]);
        if (hasLabel) continue;

        code[i] = "\t" + code[i];
    }
}

type SlotOwner = {
    size: number,
    loc: Location,
    key: string,
    // Provisional sequential address: ordering key for
    // the repack, and the analysis inventory order.
    provisional: number,
    apply: (address: number) => void,
    def?: object,
    // Locals of a pure runtime routine overlay one shared
    // area (see assignAddressToLocalWords): offset within
    // that area, routines never active at once.
    pureOffset?: number,
};

function assignAddressToLocalWords(ast: Token, target: Target): SlotOwner[] {

    // Absolute variable slots live at $C100-$CFFF on the C64,
    // above the classic data-stack page at $C000-$C0FF (see
    // STACKBASE); the heap must stay below $C000. They used
    // to live at $0201-$03FF, below the screen -- straight
    // through the KERNAL keyboard buffer and variables at
    // $0277-$02FF and the RAM vectors at $0300-$0333. A
    // program whose slots crossed $0277 put live variables
    // on cells the KERNAL IRQ writes or jumps through every
    // tick (shift flag $028D, keyboard-scan vector
    // $028F/$0290): the dense struct example plus the core
    // zero-array overloads was the first to cross, and it
    // hung intermittently, IRQ-phase dependent, printing a
    // string whose pair the derailed IRQ had corrupted.
    // $C100-$CFFF is RAM the KERNAL never touches, and
    // exhaustion is a compile error instead of a silent
    // overwrite of the I/O area at $D000.
    //
    // This pass only inventories the slot owners and gives
    // each a provisional sequential address (the ordering
    // the sharing analysis and the repack preserve).
    // allocateAbsoluteSlots() below then assigns the real
    // addresses: shareable variables packed into shared
    // slots, reserved library intervals skipped, area
    // exhaustion a clear error. Provisional addresses may
    // cross a reserved range or the area end -- sharing
    // is exactly what can bring the total back inside.
    const owners: SlotOwner[] = [];
    let address = target === "c64" ? 0xC100 : target === "vcs" ? 0xC2 : target === "vic20" ? vic20Layout().slotBase : 256 * 2 + 1;
    const claimSlot = (size: number, loc: Location, key: string,
        apply: (address: number) => void, def?: object): number => {
        const claimed = address;
        address += size;
        owners.push({ size, loc, key, provisional: claimed, apply, def });
        return claimed;
    };
    // VCS: macro contexts run at compile time and claim no
    // RAM slot (the 128-byte RAM cannot pay for lib/core and
    // banner macro locals); macro signatures likewise.
    const macroContexts = new Set<Context>();
    if (target === "vcs") {
        const seen = new Set<Context>();
        const collect = (token: Token) => {
            if (token.context !== undefined && !seen.has(token.context)) {
                seen.add(token.context);
                for (const def of Object.values(token.context.varsDefinition)) {
                    if (def.type !== "function") continue;
                    for (const sig of def.signatures) {
                        if (!isMacroSignature(sig)) continue;
                        const body = sig.token.childs[0];
                        if (body?.context !== undefined) macroContexts.add(body.context);
                    }
                }
            }
            for (const child of token.childs) collect(child);
        };
        collect(ast);
    }
    const inMacroContext = (context: Context): boolean => {
        for (let c: Context | undefined = context; c !== undefined; c = c.parent) {
            if (macroContexts.has(c)) return true;
        }
        return false;
    };
    // Functions referenced only from macro contexts (banner
    // helpers) are compile-time only too: no RAM slot for
    // their signature or locals. Fixpoint, so helpers of
    // helpers qualify as well.
    const compileTimeOnlyDefs = new Set<VarDefinitionSpec>();
    if (target === "vcs") {
        let changed = true;
        while (changed) {
            changed = false;
            const seen = new Set<Context>();
            const scan = (token: Token) => {
                if (token.context !== undefined && !seen.has(token.context)) {
                    seen.add(token.context);
                    for (const def of Object.values(token.context.varsDefinition)) {
                        if (def.type !== "function" || def.isMacro || def.naked
                            || compileTimeOnlyDefs.has(def)
                            || def.reference.length === 0) continue;
                        if (def.reference.every(ref => ref.context !== undefined
                            && inMacroContext(ref.context))) {
                            compileTimeOnlyDefs.add(def);
                            for (const sig of def.signatures) {
                                const body = sig.token.childs[0];
                                if (body?.context !== undefined) macroContexts.add(body.context);
                            }
                            changed = true;
                        }
                    }
                }
                for (const child of token.childs) scan(child);
            };
            scan(ast);
        }
    }
    // Pure runtime routines (CLS, SCROLL_UP) are leaf
    // screen routines reached by JSR from naked code,
    // never nested inside one another: their locals
    // overlay one shared area instead of each claiming
    // absolute slots -- on the VCS the dead text routines
    // alone exhausted the 128-byte RAM. A pure routine
    // that calls another pure routine opts out.
    const pureNames = new Set(ast.childs
        .filter(c => runtimePureDefinitionOf(c)).map(c => c.txt));
    const pureLeaf = (token: Token): boolean => {
        let leaf = true;
        const scan = (t: Token) => {
            if (t !== token && t.type === "word" && pureNames.has(t.txt)) leaf = false;
            t.childs.forEach(scan);
        };
        scan(token);
        return leaf;
    };
    const pureOffsets = new Map<string, number>();
    // Reachability of runtime routines through asm
    // JSR/JMP labels and word references, from top-level
    // statements through definition bodies: a pure
    // routine nothing reaches (CLS/SCROLL_UP on the VCS,
    // where print/emit are excluded) claims no slot at
    // all; its compiled segment is dropped post-codegen.
    const defNames = new Set(ast.childs
        .filter(c => c.type === "lit_word" && c.childs[0]?.type === "ref_block")
        .map(c => c.txt));
    const refsOf = (token: Token): Set<string> => {
        const refs = new Set<string>();
        const scan = (t: Token) => {
            if (t.type === "word" && defNames.has(t.txt)) refs.add(t.txt);
            if (t.type === "asm") {
                const text = t.childs.map(c => c.txt).join(" ");
                for (const m of text.matchAll(/\b(?:JSR|JMP)\s+([A-Za-z_]\w*)/g)) {
                    if (defNames.has(m[1])) refs.add(m[1]);
                }
            }
            t.childs.forEach(scan);
        };
        scan(token);
        return refs;
    };
    const pureReachable = new Set<string>();
    {
        const edges = new Map<string, Set<string>>();
        for (const child of ast.childs) {
            if (child.type === "lit_word" && child.childs[0]?.type === "ref_block") {
                edges.set(child.txt, refsOf(child.childs[0]));
            }
        }
        const queue: string[] = [];
        for (const child of ast.childs) {
            if (child.type === "lit_word" && child.childs[0]?.type === "ref_block") continue;
            for (const ref of refsOf(child)) queue.push(ref);
        }
        const seen = new Set<string>();
        while (queue.length > 0) {
            const name = queue.pop()!;
            if (seen.has(name)) continue;
            seen.add(name);
            if (pureNames.has(name)) pureReachable.add(name);
            for (const ref of edges.get(name) ?? []) queue.push(ref);
        }
    }
    const traverseContext = (token: Token, pureRoutine?: string, pureDead = false) => {
        if (runtimePureDefinitionOf(token)) {
            if (!pureReachable.has(token.txt)) pureDead = true;
            else if (pureLeaf(token)) {
                pureRoutine = token.txt;
                if (!pureOffsets.has(pureRoutine)) pureOffsets.set(pureRoutine, 0);
            }
        }
        // Sim bodies allocate no codegen storage.
        if (token.simBody) return;
        const context = token.context;
        if (context === undefined) {
            logError(token.loc, `'${token.txt}' context is undefined`);
            exit();
        }

        // Struct fields are not variables: a record context's
        // definitions are field declarations whose storage is
        // the heap record at a computed offset, so they claim
        // no absolute slot. Claiming one per field wasted the
        // $0201-$03FF slot area (a 130-field struct alone took
        // 260 bytes) and pushed real variables into the screen.
        if (token.type === "block"
            || token.type === "ref_block"
            || token.type === "array_block"
            || token.type === "prog") {

            if (verboseLogging()) console.log("Traversing " + token.sourceTxt);
            const varDefs = target === "vcs" && inMacroContext(context)
                ? {} : context.varsDefinition;
            for (const key of Object.keys(varDefs)) {
                if (isDefinitionAlias(context, key)) continue;
                const varDef = varDefs[key];
                if (varDef.simOnly) continue;
                if (verboseLogging()) console.log(`${key}  ${varDef.type}`)
                if (varDef.type === "function") {
                    // Naked functions have no slot address:
                    // skipping them also keeps every other
                    // address exactly where it was. Pure
                    // runtime routines are the same: their
                    // name is the asm label, no slot holds
                    // their address.
                    if (varDef.naked
                        || varDef.signatures.some(sig => runtimePureDefinitionOf(sig.token))) continue;
                    if (target === "vcs" && compileTimeOnlyDefs.has(varDef)) continue;
                    const size = sizeOfValueType(context, "addr", target, true, 1);
                    for (let i = 0; i < varDef.signatures.length; i++) {
                        // A macro signature claims no slot;
                        // a mixed name's function signatures
                        // claim theirs like any function.
                        if (target === "vcs" && isMacroSignature(varDef.signatures[i])) continue;
                        if (varDef.signatures[i].address === -1) {
                            const signature = varDef.signatures[i];
                            signature.address = claimSlot(size, token.loc, key,
                                addr => { signature.address = addr; });
                            if (verboseLogging()) console.log(`Computed the address of ${key}, size ${size} address: ${varDef.signatures[i].address}`);
                        }
                    }
                } else if (varDef.type === "value") {
                    if (pureDead && varDef.address === -1) {
                        varDef.address = 0;
                    } else if (varDef.address === -1) {
                        const size = sizeOfValueType(context, varDef.out, target, true, 1);
                        varDef.address = claimSlot(size, token.loc, key,
                            addr => { varDef.address = addr; }, varDef);
                        if (pureRoutine !== undefined) {
                            const owner = owners[owners.length - 1];
                            owner.pureOffset = pureOffsets.get(pureRoutine)!;
                            pureOffsets.set(pureRoutine,
                                owner.pureOffset + size);
                        }
                        if (verboseLogging()) console.log(`Computed the address of ${key}, size ${size} address: ${varDef.address}`);
                    }
                }
            }

        }

        for (let i = 0; i < token.childs.length; i++) {
            const child = token.childs[i];
            traverseContext(child, pureRoutine, pureDead);
        }
    };

    traverseContext(ast);
    return owners;
}

// Real absolute slot allocation: run the sharing
// analysis (interference between contexts, see
// analyzeAllocation) and repack every owner -- value
// variables, function signature slots, macro and naked
// parameter slots the analysis does not inventory -- in
// provisional order, shareable variables sharing one
// slot per packed group. Reserved intervals declared
// by library headers are skipped (a slot never
// straddles one); exhaustion of the target's slot area
// is a clear error naming the owner that did not fit
// and the reserved ranges. Non-6502 callers (the
// simulator) keep the provisional sequential addresses.
function allocateAbsoluteSlots(ast: Token, target: Target) {
    const owners = assignAddressToLocalWords(ast, target);
    const analysis = analyzeAllocation(ast, target, S.allocReportEnabled);
    if (!is6502Target(target)) return analysis;

    // Reserved intervals: headers are collected at
    // include time; deriving again from the recorded
    // sources covers .caxx cache hits, where an included
    // file's header is never re-read (dedupe in the
    // collector makes the second pass a no-op otherwise).
    for (const [path, text] of Object.entries(S.sourceCode)) {
        collectReservedHeader(text, path, { row: 1, col: 1, filename: path });
    }
    const reserved = [...S.reservedRanges].sort((a, b) => a.start - b.start);
    const reservedNote = reserved.length === 0 ? ""
        : `; reserved ranges ${reserved.map(r =>
            `$${r.start.toString(16).toUpperCase()}-$${r.end.toString(16).toUpperCase()} (${r.source})`).join(", ")} are not available for slots`;

    const slotByDef = new Map<object, number>();
    for (const variable of analysis.vars) {
        if (variable.shareable) slotByDef.set(variable.def, variable.slot);
    }
    type Group = {
        size: number, loc: Location, key: string,
        order: number, members: SlotOwner[],
    };
    const groups: Group[] = [];
    const groupBySlot = new Map<number, Group>();
    let pureGroup: Group | undefined;
    for (const owner of owners) {
        if (owner.pureOffset !== undefined) {
            if (pureGroup === undefined) {
                pureGroup = {
                    size: 0, loc: owner.loc, key: owner.key,
                    order: owner.provisional, members: [],
                };
                groups.push(pureGroup);
            }
            pureGroup.size = Math.max(pureGroup.size,
                owner.pureOffset + owner.size);
            pureGroup.members.push(owner);
            continue;
        }
        const slot = owner.def !== undefined ? slotByDef.get(owner.def) : undefined;
        if (slot === undefined) {
            groups.push({
                size: owner.size, loc: owner.loc, key: owner.key,
                order: owner.provisional, members: [owner],
            });
            continue;
        }
        let group = groupBySlot.get(slot);
        if (group === undefined) {
            group = {
                size: analysis.slots[slot].size, loc: owner.loc,
                key: owner.key, order: owner.provisional, members: [],
            };
            groupBySlot.set(slot, group);
            groups.push(group);
        }
        group.order = Math.min(group.order, owner.provisional);
        group.members.push(owner);
    }
    groups.sort((a, b) => a.order - b.order);

    let address = target === "c64" ? 0xC100
        : target === "vcs" ? 0xC2 : vic20Layout().slotBase;
    for (const group of groups) {
        for (let moved = true; moved;) {
            moved = false;
            for (const range of reserved) {
                if (address <= range.end
                    && address + group.size - 1 >= range.start) {
                    address = range.end + 1;
                    moved = true;
                }
            }
        }
        if (target === "c64" && address + group.size > 0xD000) {
            logError(group.loc, `too many variables: the absolute slot area $C100-$CFFF is exhausted at '${group.key}' (the I/O area starts at $D000); reduce variables/functions or split the program${reservedNote}`);
            exit();
        }
        if (target === "vic20" && address + group.size > vic20Layout().stackBase) {
            logError(group.loc, `too many variables for the VIC-20 ${vic20Layout().ram} layout: the absolute slot area $${vic20Layout().slotBase.toString(16).toUpperCase()}-$${(vic20Layout().stackBase - 1).toString(16).toUpperCase()} is exhausted at '${group.key}'; reduce variables/functions or choose a larger --vic20-ram layout${reservedNote}`);
            exit();
        }
        if (target === "vcs" && address + group.size > 0xD2) {
            logError(group.loc, `too many variables for the VCS 128-byte RAM: the absolute slot area $C2-$D1 is exhausted at '${group.key}'; hot variables use the $94-$9F/$B2-$C1 pool, reduce variables/functions${reservedNote}`);
            exit();
        }
        for (const member of group.members) {
            member.apply(address + (member.pureOffset ?? 0));
        }
        address += group.size;
    }
    if (S.allocReportEnabled) {
        analysis.lines = analysis.rebuildLines();
        const base = target === "c64" ? 0xC100
            : target === "vcs" ? 0xC2 : vic20Layout().slotBase;
        const hex = (n: number) => "$" + n.toString(16).toUpperCase();
        const section = [
            "",
            `-- absolute slots: ${hex(base)}-${hex(address - 1)} (${address - base} bytes after sharing${reserved.length > 0 ? `, reserved ${reserved.map(r => `${hex(r.start)}-${hex(r.end)}`).join(", ")} skipped` : ""}) --`,
        ];
        const endIndex = analysis.lines.indexOf("=== end allocation report ===");
        if (endIndex >= 0) analysis.lines.splice(endIndex, 0, ...section);
    }
    return analysis;
}

// brief help, show switches from command line
function usage() {
    console.log("USAGE:");
    console.log("    deno run --allow-all cazz.ts <target> <filename>");
    console.log("        <target> should be 'c64', 'vcs', 'vic20', 'linux', 'freebsd', 'amiga', 'sim' or 'simdebug'");
    console.log("        <action> 'run' or 'compile'");
    console.log("        <filename> must have .cazz extension");
    console.log("        [--zp-registers] zero-page register code generation (c64 default; kept for compatibility)");
    console.log("        [--classic] classic stack code generation (vic20 escape hatch only; removed on c64)");
    console.log("        [--no-inline] disable zp function inlining, automatic and forced (debug/benchmarks)");
    console.log("        [--zp-pool=START-END] zero-page hot slot pool interval, repeatable; declared intervals are the complete pool");
    console.log("        [--zp-pool-param=START-END] pool interval preferred for function parameter slots, repeatable");
    console.log("        [--vic20-ram=unexpanded|3k|8k|16k|32k] VIC-20 RAM expansion layout (default 16k)");
    console.log("        [--amiga-dos] AmigaDOS Shell command: relocatable HUNK executable instead of the bare-metal ADF (amiga target only; run boots it from a DOS ADF)");
    console.log("        [--sharp-origin=ADDR] Sharp PC-1500 load origin (default $4100, sharp target only)");
    console.log("        [--sharp-ram=BYTES] Sharp PC-1500 RAM budget in bytes (default 1792, sharp target only)");
    console.log("        --sharp-rom=REV declared Sharp PC-1500 system ROM revision (mandatory on the sharp target, e.g. A03)");
    console.log("        [--compact] optimise for space, paying speed (sharp target only for now)");
    console.log("        [--allow-selfmod] allow libraries that declare ; requires: [selfmod] (generated code in an executable RAM buffer); off by default, programs stay ROM-safe");
    console.log("        [--alloc-report] print variable sharing analysis (read-only)");
    console.log("        [--zp-fallback-report] print zp classic-fallback sites by category/file/line (read-only)");
    console.log("        [--show-macro-expansion=NAME] show step by step the rewrites of macro NAME (repeatable, comma list allowed): call site, arguments, body execution (author locals only), returned template, hygiene renaming, final expansion; unnamed nested expansions summarized indented, named ones traced in full");
    console.log("        [--show-macro-expansion=NAME:full] as above, plus the grouped body and the internal __ temporaries");
    console.log("        [--show-macro-expansion='NAME[T1,T2]'] only the overload of NAME with those parameter types (short captured type, e.g. '<[Long,Long]', or long form 'array Word Long'); suppressed expansions counted in a closing summary");
    console.log("        [--show-macro-expansion='@file:row:col'] only the macro call at that site (NAME@file:row:col also accepted, file may be a path suffix); signature, position and :full combine");
    console.log("        [--no-caxx] disable the .caxx library cache (parsed library prefix snapshots in .caxx/, CAZZ_CAXX_DIR moves them, CAZZ_CAXX=0 also disables)");
    console.log("        [--quiet] no compiler output except errors and explicitly requested reports (--alloc-report, --show-macro-expansion, --progress); simulator program output stays");
    console.log("        [--verbose] full compiler tracing for debugging (AST dumps, [PROG], macro expansion and simulator step tracing); the default prints only a four-line summary");
    console.log("        [--progress] compilation progress on stderr: one 'file NAME N macro expanded in T sec' line per file as it finishes expanding; on a terminal a live line also shows the current file and its growing macro counter (the live line is on by default when stderr is a terminal and neither --quiet nor --verbose is given; stdout never carries progress)");
}

async function executeShellCommand(cmd: string, args: string[] = [], inheritStdout: boolean = false) {
    const command = new Deno.Command(cmd, {
        args,
        stdout: inheritStdout ? "inherit" : "piped",
        stderr: "piped"
    });
    if (verboseLogging()) console.log(cmd + " " + args.join(" "));
    const ret = await command.output();
    if (!ret.success) {
        // dasm writes its errors to stdout, not stderr: report
        // both, or the failure arrives with an empty message.
        const errMsg = new TextDecoder().decode(ret.stderr);
        const outMsg = inheritStdout ? "" : new TextDecoder().decode(ret.stdout);
        console.log(`ERROR: ${cmd} returned an error: ` + errMsg + outMsg);
        exit();
    }

}

// VCS subset (declared): Byte/Number/Bool scalars, functions,
// if/while/either, poke/peek, naked asm, compile-time macros,
// and rom-array byte tables (read-only, in the ROM image, so
// at/foreach/forval over them need no heap). No heap: Long,
// arrays, structs/records, runtime strings, print/emit and
// foreach over heap data are compile errors here instead of
// silent ROM/RAM corruption. Only tokens from
// the entry file are judged: lib/core.cazz defines print and
// zero-array overloads that stay harmless while unused (DCE),
// and banner's string argument is consumed at compile time.

// The default (normal) CLI output: four lines, nothing
// else. Parsing is tokenization+grouping with macro
// expansion taken out (expansion runs inside grouping, so
// its time is accumulated separately in doMacro); compiling
// is everything after parse up to the written .asm --
// typecheck leftovers, optimisation, DCE, allocation,
// code generation. External assemblers/linkers and the
// emulator run are not counted. Seconds print with up to
// two decimals, trailing zeros dropped (2.1, not 2.10).
// Final produced file size, thousands separated with
// the Italian dot (4.096 bytes). Printed with the sober
// summary, so --quiet suppresses it and --verbose keeps
// it; the simulator produces no file and prints none.
async function printOutputSize(path: string) {
    if (S.compilerLogLevel === "quiet") return;
    try {
        const size = (await Deno.stat(path)).size;
        const grouped = String(size).replace(
            /\B(?=(\d{3})+(?!\d))/g, ".");
        console.log(`output ${path} ${grouped} bytes`);
    } catch { /* assembler already reported its failure */ }
}

// Seconds with up to two decimals, trailing zeros dropped
// (2.1, not 2.10): the summary and the per-file progress
// lines share the format.
function progressSeconds(ms: number): string {
    return String(Number((ms / 1000).toFixed(2)));
}

// CLI progress display, on stderr only: stdout keeps the
// summary (or the simulator program's output) exactly as
// before. On a terminal one live line is rewritten in
// place -- current phase, and while parsing the current
// file with its growing macro counter ("file c64.cazz 123
// macro expanded") -- throttled to ten rewrites a second
// so the display never becomes the bottleneck. A finished
// file replaces the live line with a permanent one ("file
// c64.cazz 345 macro expanded in 10.34 sec"); without a
// terminal only those permanent lines print, one per file
// as it finishes, which is the sober --progress form for
// logs and pipes.
function createCliProgress(live: boolean) {
    const encoder = new TextEncoder();
    const write = (text: string) =>
        Deno.stderr.writeSync(encoder.encode(text));
    let liveShown = false;
    let lastPhase = "";
    let lastWriteAt = 0;
    const clearLive = () => {
        if (live && liveShown) {
            write("\r\x1b[K");
            liveShown = false;
        }
    };
    const handler = (progress: CompileProgress) => {
        if (progress.fileDone) {
            clearLive();
            const name = (progress.file ?? "").split("/").pop();
            write(`file ${name} ${progress.fileMacrosExpanded ?? 0} macro expanded in ${progressSeconds(progress.fileMs ?? 0)} sec\n`);
            lastPhase = progress.phase;
            return;
        }
        if (!live) return;
        // A generic parsing update (a cache restore
        // reporting the restored counter) must not replace
        // the per-file live line it interrupts.
        if (progress.phase === "parsing" && progress.file === undefined
            && liveShown && lastPhase === "parsing") return;
        let text: string;
        switch (progress.phase) {
            case "tokenizing":
                text = "tokenizing...";
                break;
            case "parsing":
                text = progress.file !== undefined
                    ? `file ${progress.file.split("/").pop()} ${progress.fileMacrosExpanded ?? 0} macro expanded`
                    : progress.macrosExpanded !== undefined
                        ? `parsing ${progress.macrosExpanded} macro expanded`
                        : "parsing...";
                break;
            case "checking":
                text = "checking...";
                break;
            case "generating":
                text = progress.nodesTotal
                    ? `generating ${progress.nodesCompiled ?? 0}/${progress.nodesTotal} nodes`
                    : "generating...";
                break;
            case "optimizing":
                text = "optimizing...";
                break;
        }
        const now = performance.now();
        if (progress.phase === lastPhase && now - lastWriteAt < 100) return;
        lastPhase = progress.phase;
        lastWriteAt = now;
        write("\r\x1b[K" + text);
        liveShown = true;
    };
    return { handler, clearLive, finish: clearLive };
}

function printCompileSummary(parsingMs: number, compilingMs: number) {
    const seconds = progressSeconds;
    console.log(`cazzillo v. ${CAZZILLO_VERSION}`);
    console.log(`${S.macroExpansionIndex} macro expanded in ${seconds(S.macroExpansionMs)} sec`);
    console.log(`parsing ${seconds(Math.max(0, parsingMs - S.macroExpansionMs))} sec`);
    console.log(`compiling ${seconds(compilingMs)} sec`);
}

async function main() {

    if (Deno.args.length < 2) {
        usage();
        exit();
    }

    if (Deno.args[0] !== "c64" && Deno.args[0] !== "vcs" && Deno.args[0] !== "vic20" && Deno.args[0] !== "linux" && Deno.args[0] !== "freebsd" && Deno.args[0] !== "amiga" && Deno.args[0] !== "sharp" && Deno.args[0] !== "sim" && Deno.args[0] !== "simdebug") {
        console.error(`ERROR: in the first parameter you need to specify the target 'c64', 'vcs', 'vic20', 'linux', 'freebsd', 'amiga', 'sharp', 'sim', 'simdebug' : ${Deno.args[0]} is not a valid target`);
        usage();
        exit();
    }

    if (Deno.args[0] !== "sim" && Deno.args[0] !== "simdebug" && (Deno.args[1] !== "run" && Deno.args[1] !== "compile")) {
        console.error(`ERROR: in the second parameter you need to specify the action 'run' or 'compile': ${Deno.args[1]} is not a valid argument`);
        usage();
        exit();
    }

    const optionStart = (Deno.args[0] === "sim" || Deno.args[0] === "simdebug") ? 2 : 3;
    const zpPoolSpecs: string[] = [];
    const zpPoolParamSpecs: string[] = [];
    let zpRegistersChoice: boolean | undefined;
    let amigaDosChoice = false;
    let progressChoice = false;
    for (const option of Deno.args.slice(optionStart)) {
        if (option === "--zp-registers") {
            zpRegistersChoice = true;
        } else if (option === "--classic") {
            zpRegistersChoice = false;
        } else if (option === "--no-inline") {
            S.zpNoInline = true;
        } else if (option.startsWith("--zp-pool-param=")) {
            zpPoolParamSpecs.push(option.slice("--zp-pool-param=".length));
        } else if (option.startsWith("--zp-pool=")) {
            zpPoolSpecs.push(option.slice("--zp-pool=".length));
        } else if (option.startsWith("--vic20-ram=")) {
            const ram = option.slice("--vic20-ram=".length);
            if (!(ram in VIC20_LAYOUTS)) {
                console.error(`ERROR: unknown VIC-20 RAM layout '${ram}', supported layouts are ${VIC20_RAM_NAMES.join(", ")}`);
                usage();
                exit();
            }
            S.vic20Ram = ram as Vic20Ram;
        } else if (option === "--amiga-dos") {
            amigaDosChoice = true;
        } else if (option.startsWith("--sharp-origin=")) {
            const value = option.slice("--sharp-origin=".length);
            S.sharpOrigin = parseInt(value.replace(/^\$/, ""), value.startsWith("$") ? 16 : 10);
            if (!Number.isInteger(S.sharpOrigin) || S.sharpOrigin < 0x4000 || S.sharpOrigin > 0x6fff) {
                console.error(`ERROR: '--sharp-origin=${value}' is not a RAM address $4000-$6FFF`);
                usage(); exit();
            }
        } else if (option.startsWith("--sharp-rom=")) {
            S.sharpRom = option.slice("--sharp-rom=".length);
        } else if (option === "--compact") {
            S.compact = true;
        } else if (option.startsWith("--sharp-ram=")) {
            S.sharpRam = Number(option.slice("--sharp-ram=".length));
            if (!Number.isInteger(S.sharpRam) || S.sharpRam <= 0) {
                console.error(`ERROR: '--sharp-ram' wants a positive byte count`);
                usage(); exit();
            }
        } else if (option === "--allow-selfmod") {
            S.allowSelfmod = true;
        } else if (option === "--alloc-report") {
            S.allocReportEnabled = true;
        } else if (option === "--zp-fallback-report") {
            S.zpFallbackReportEnabled = true;
        } else if (option.startsWith("--show-macro-expansion=")) {
            const value = option.slice("--show-macro-expansion=".length);
            for (const entry of splitMacroTraceEntries(value)) {
                if (entry.trim() === "") continue;
                const filter = parseMacroTraceFilter(entry);
                if (filter === undefined) {
                    console.error(`ERROR: '--show-macro-expansion' wants NAME, NAME[T1,T2], NAME@file:row:col or @file:row:col, each optionally followed by :full, got '${entry}'`);
                    usage(); exit();
                }
                S.showMacroExpansion.push(filter);
            }
        } else if (option === "--no-caxx") {
            S.caxxEnabled = false;
        } else if (option === "--quiet") {
            S.compilerLogLevel = "quiet";
        } else if (option === "--verbose") {
            S.compilerLogLevel = "verbose";
        } else if (option === "--progress") {
            progressChoice = true;
        } else {
            console.error(`ERROR: unknown option '${option}', supported options are '--zp-registers', '--classic', '--no-inline', '--zp-pool=START-END', '--zp-pool-param=START-END', '--vic20-ram=LAYOUT', '--amiga-dos', '--sharp-origin=ADDR', '--sharp-ram=BYTES', '--sharp-rom=REV', '--compact', '--allow-selfmod', '--alloc-report', '--zp-fallback-report', '--show-macro-expansion=NAME', '--no-caxx', '--quiet', '--verbose' and '--progress'`);
            usage();
            exit();
        }
    }

    S.compileTarget = Deno.args[0];
    if (S.compileTarget === "sharp") {
        try {
            sharpRomRevision(S.sharpRom);
        } catch (e) {
            console.error(`ERROR: ${(e as Error).message}`);
            usage(); exit();
        }
    } else if (S.sharpRom !== undefined) {
        console.error("ERROR: '--sharp-rom' is a sharp target option");
        usage(); exit();
    }
    if (S.compact && S.compileTarget !== "sharp") {
        console.error("ERROR: '--compact' optimises for space on the sharp target only for now");
        usage(); exit();
    }
    // The zp register backend is the only C64 backend:
    // --classic was removed there once the zp audit reached
    // zero fallback on the examples. It remains the VIC-20
    // escape hatch. The VCS has no classic-stack room to
    // spare: there zp is the target, not an option, and
    // --classic keeps being overridden exactly as before.
    // Removing the C64 entry point does not remove the
    // classic machinery: the zp dispatch still falls back
    // per statement to the classic stack path, functions
    // whose classic entry is still reachable keep that copy
    // next to the register body, and the naked runtime
    // helpers keep their data-stack ABI (STACKACCESS/PUSH16/
    // POP16 over the $C000-$C0FF page on C64). Only the
    // whole-program classic compile is gone on C64.
    if (S.compileTarget === "c64" && zpRegistersChoice === false) {
        console.error("ERROR: '--classic' was removed for the c64 target: zp registers are the only C64 backend (the classic escape hatch remains on vic20)");
        usage();
        exit();
    }
    S.zpRegistersEnabled = S.compileTarget === "vcs" || S.compileTarget === "c64" || S.compileTarget === "vic20"
        ? (zpRegistersChoice ?? true)
        : false;
    if (S.compileTarget === "vcs") S.zpRegistersEnabled = true;
    if (S.compileTarget === "amiga" && zpRegistersChoice !== undefined) {
        console.error("ERROR: '--zp-registers' and '--classic' are 6502 options; the amiga backend has no zero-page mode");
        usage();
        exit();
    }
    if (amigaDosChoice && S.compileTarget !== "amiga") {
        console.error("ERROR: '--amiga-dos' is an amiga option: it makes the amiga target emit an AmigaDOS HUNK command instead of the bare-metal ADF");
        usage();
        exit();
    }
    S.amigaDos = amigaDosChoice;
    try {
        configureZpPool(zpPoolSpecs, zpPoolParamSpecs);
    } catch (e) {
        console.error(`ERROR: ${(e as Error).message}`);
        usage();
        exit();
    }

    const target: Target = Deno.args[0] as Target;
    // Number width of the target; the standalone simulator
    // predicts the C64, so it stays 16 bit.
    S.targetNumberWidth = numberWidthForTarget(target);
    const action = Deno.args[0] === "sim" || Deno.args[0] === "simdebug" ? Deno.args[0] : Deno.args[1];
    const argFilename = Deno.args[0] === "sim" || Deno.args[0] === "simdebug" ? Deno.args[1] : Deno.args[2];

    const basename = argFilename.substring(0, argFilename.lastIndexOf('.')) || argFilename;
    const filename = absoluteFileName(basename + ".cazz");

    if (verboseLogging()) console.log("Cazzillo Lang: ", target);

    // Progress on stderr: --progress asks for it outright
    // (it is an explicitly requested report, so it survives
    // --quiet and --verbose); otherwise a terminal gets
    // the live line by default at the normal log level,
    // and a pipe or log file gets nothing, so captured
    // output stays exactly what it was.
    const progressEnabled = progressChoice
        || (Deno.stderr.isTerminal() && S.compilerLogLevel === "normal");
    const cliProgress = progressEnabled
        ? createCliProgress(Deno.stderr.isTerminal()) : undefined;
    if (cliProgress) {
        S.hostOnProgress = cliProgress.handler;
        S.progressClearLine = cliProgress.clearLive;
    }

    S.macroExpansionMs = 0;
    S.macroExpansionDepth = 0;
    const parseStart = performance.now();
    S.vocabulary = createVocabulary();
    reportProgress({ phase: "tokenizing" });
    const source = readFile(filename);
    const program = tokenizeProgram(source, filename, S.vocabulary, Deno.args[0]);
    reportProgress({
        phase: "parsing", tokens: program.length,
        macrosExpanded: S.macroExpansionIndex,
    });
    const astProgram = parse(S.vocabulary, program, filename);
    const parsingMs = performance.now() - parseStart;
    const compileStart = performance.now();
    reportProgress({ phase: "checking", macrosExpanded: S.macroExpansionIndex });
    if (target === "vcs") checkVcsSubset(astProgram, filename);
    bindLoopJumps(astProgram);
    optimizeSecondPass(astProgram);
    // Interval-proven dead branches (on-screen graphics
    // paths above all): prune before the single unused
    // pass, which then drops callees only the dead branch
    // referenced. Parameter intervals join only call
    // sites in reachable functions, so dead library code
    // does not widen them.
    if (S.zpRegistersEnabled && is6502Target(target)) {
        analyzeZpByteRanges(astProgram);
        pruneZpProvablyDeadBranches(astProgram);
    }
    checkForUnusedCode(astProgram);
    checkSyntaxRuntime(astProgram, target);
    buildLinks(astProgram, undefined);
    analyzeDeadInits(astProgram);
    // x86 and m68k frame offsets are assigned inside
    // their backends; the fixed-address assignment is
    // 6502 only.
    if (!isX86Target(target) && !isAmigaTarget(target) && target !== "sharp") {
        const analysis = allocateAbsoluteSlots(astProgram, target);
        if (S.zpRegistersEnabled && is6502Target(target)) {
            allocateHotVariables(analysis);
            analyzeZpByteRanges(astProgram);
            analyzeZpStaticArrays(astProgram);
        }
        if (S.allocReportEnabled) printAllocReport(analysis);
    }
    dumpAst(astProgram);

    if (verboseLogging()) console.log(tokenToString(astProgram));

    if (action === "sim" || action === "simdebug") {
        // Progress ends before the program runs: its
        // stdout is the program's own output, and the
        // stderr live line must not sit under it.
        flushProgressFiles();
        cliProgress?.finish();
        // The simulator's stdout is the program's output:
        // the summary would pollute it, so it prints only
        // in verbose (debug) mode, before the run.
        if (verboseLogging()) {
            printCompileSummary(parsingMs, performance.now() - compileStart);
        }
        try {
            sim(S.vocabulary, astProgram, false, undefined, false, action === "simdebug");
        } catch (e) {
            if (e instanceof MacroCompileError) {
                // Runtime error trap (or error misuse) in a
                // plain simulator program: report at its own
                // location with the author's message.
                logError(e.loc, e.message);
                exit();
            }
            throw e;
        }
        Deno.exit(0);
    }

    if (S.zpRegistersEnabled && is6502Target(target)) prepareZpFunctionCalls(astProgram);
    S.progressNodesCompiled = 0;
    S.progressNodesTotal = S.hostOnProgress ? countAstNodes(astProgram) : 0;
    reportProgress({
        phase: "generating", nodesCompiled: 0,
        nodesTotal: S.progressNodesTotal,
    });
    const compiled = compile(S.vocabulary, astProgram, target);
    const asm = isX86Target(target) ? gasComments(compiled) : compiled;
    if (S.zpFallbackReportEnabled) console.log(zpFallbackReportText());
    if (S.selfmodRequiredBy.length > 0 && S.compilerLogLevel !== "quiet") {
        console.log(`selfmod: executable RAM buffer required by ${S.selfmodRequiredBy.join(", ")} (--allow-selfmod)`);
    }
    if (S.zpAllocationComments.length > 0) asm.unshift(...S.zpAllocationComments);
    if (is6502Target(target)) {
        reportProgress({ phase: "optimizing" });
        optimizeAsm(asm, target);
        addIndent(asm);
    }
    // Files a checking/generating expansion reopened get
    // their second done line now, and the live line clears
    // before the summary and the external assembler.
    flushProgressFiles();
    cliProgress?.finish();

    await Deno.writeTextFile(basename + ".asm", asm.join("\n"));
    if (S.compilerLogLevel !== "quiet") {
        printCompileSummary(parsingMs, performance.now() - compileStart);
    }

    if (is6502Target(target)) {
        const args = target === "vcs"
            ? [basename + ".asm", "-f3", "-o" + basename + ".bin", "-s" + basename + ".sym"]
            : [basename + ".asm", "-o" + basename + ".prg", "-s" + basename + ".sym"];
        await executeShellCommand("dasm", args);
        await printOutputSize(
            basename + (target === "vcs" ? ".bin" : ".prg"));

        if (action === "run") {
            if (target === "vic20") {
                const memory = S.vic20Ram === "unexpanded" ? "none" : S.vic20Ram === "32k" ? "all" : S.vic20Ram;
                await executeShellCommand("xvic",
                    ["-memory", memory, "-autostart", basename + ".prg"]);
            } else {
                // x64sc PAL, not x64: the cycle-exact
                // emulator at the frame rate the C64
                // libraries time against (wait-blank,
                // raster sprite multiplexing). The old
                // x64 with a default NTSC config shows
                // multiplexed sprites collapsing to one
                // row with multi-second pauses.
                await executeShellCommand(target === "vcs" ? "stella" : "x64sc",
                    target === "vcs" ? [basename + ".bin"]
                        : ["-pal", "-model", "c64", "-autostartprgmode", "1",
                           "-autostart", basename + ".prg"]);
            }
        }
        if (verboseLogging()) console.log("Done");
    } else if (isX86Target(target)) {
        // GNU as (Intel syntax, in the generated source)
        // plus GNU ld: a pure static executable, no libc.
        // For freebsd the same commands cross-link here:
        // the generated source carries the FreeBSD brand
        // note, and the generic ELF the local ld produces
        // is declared as such (docs/x86-plan.md stage 4);
        // on a FreeBSD host the base as/ld link it natively.
        await executeShellCommand("as", ["-o", basename + ".o", basename + ".asm"]);
        await executeShellCommand("ld", ["-o", basename, basename + ".o"]);
        await printOutputSize(basename);

        if (action === "run") {
            if (target !== Deno.build.os) {
                console.error(
                    `ERROR: cannot run a ${target} binary on this ${Deno.build.os} host; ` +
                    `${basename} was assembled and linked, run it on ${target}`);
                exit();
            }
            const runPath = basename.startsWith("/") ? basename : "./" + basename;
            await executeShellCommand(runPath, [], true);
        }
        if (verboseLogging()) console.log("Done");
    } else if (isAmigaTarget(target)) {
        // vasm Motorola syntax to a raw image at $20000,
        // wrapped with the trackdisk bootblock loader
        // into a bootable 880K ADF (docs/amiga-plan.md
        // decisions 1-2). Tool paths come from the
        // environment cache setup; absent tools are a
        // clear error naming the cache, never a skip.
        const vasm = Deno.env.get("VASM");
        if (vasm === undefined || vasm === "") {
            console.error("ERROR: VASM is not set; source ~/workspace/cazzillo-amiga-env/setup.sh first (vasm and FS-UAE live in that cache)");
            exit();
        }
        // The DOS mode assembles the same source to a
        // relocatable HUNK executable (the command file
        // itself, no extension, as AmigaDOS commands
        // are named) and validates its structure; the
        // bare-metal mode keeps the raw image + ADF.
        // Run boots either ADF: the DOS one carries the
        // command in C: and a startup-sequence that
        // runs it and echoes its return code.
        let adfSuffix = ".adf";
        if (S.amigaDos) {
            await executeShellCommand(vasm,
                ["-Fhunkexe", "-kick1hunks", "-nosym", "-m68000",
                    "-o", basename, basename + ".asm"]);
            await printOutputSize(basename);
            const executable = await Deno.readFile(basename);
            const hunks = parseAmigaHunk(executable);
            const relocations = hunks.reduce(
                (sum, hunk) => sum + hunk.relocations.reduce(
                    (inner, group) => inner + group.offsets.length, 0),
                0);
            if (verboseLogging()) {
                console.log(
                    `HUNK: ${basename} (${executable.length} bytes, ` +
                    hunks.map(hunk => `${hunk.type} ${hunk.size}`).join(", ") +
                    `, ${relocations} RELOC32)`);
            }
            if (action === "run") {
                const commandName = basename.split("/").pop() ?? basename;
                if (commandName.length > 30) {
                    console.error(
                        `ERROR: '${commandName}' is past the 30-char AmigaDOS name limit; rename the source to run it from the DOS ADF`);
                    exit();
                }
                const startup = new TextEncoder().encode(
                    `${commandName}\necho "RC=$RC"\n`);
                await Deno.writeFile(basename + "-dos.adf",
                    wrapAmigaDosAdf([
                        { path: `C/${commandName}`, data: executable },
                        { path: "S/startup-sequence", data: startup },
                    ]));
                adfSuffix = "-dos.adf";
                if (verboseLogging()) {
                    console.log(`DOS ADF: ${basename}-dos.adf (C/${commandName} + startup-sequence)`);
                }
            }
        } else {
            await executeShellCommand(vasm,
                ["-Fbin", "-m68000", "-o", basename + ".bin", basename + ".asm"]);
            const image = await Deno.readFile(basename + ".bin");
            await Deno.writeFile(basename + ".adf", wrapAmigaAdf(image));
            await printOutputSize(basename + ".adf");
            if (verboseLogging()) {
                console.log(`ADF: ${basename}.adf (${image.length} byte image)`);
            }
        }

        if (action === "run") {
            const fsUae = Deno.env.get("FS_UAE");
            const adfPath = basename.startsWith("/")
                ? basename + adfSuffix
                : Deno.cwd() + "/" + basename + adfSuffix;
            if (fsUae === undefined || fsUae === "") {
                if (S.compilerLogLevel !== "quiet") {
                console.log(`FS_UAE is not set; boot ${adfPath} with:`);
                console.log("  . ~/workspace/cazzillo-amiga-env/setup.sh");
                console.log(`  fs-uae --amiga_model=A500 --chip_memory=512 --slow_memory=0 --floppy_drive_0=${adfPath}`);
                }
            } else {
                const configPath = basename + ".fs-uae";
                await Deno.writeTextFile(configPath, [
                    "[fs-uae]",
                    "amiga_model = A500",
                    "chip_memory = 512",
                    "slow_memory = 0",
                    "fast_memory = 0",
                    `floppy_drive_0 = ${adfPath}`,
                    "floppy_drive_speed = 800",
                    "video_format = pal",
                    "window_width = 800",
                    "window_height = 600",
                    "",
                ].join("\n"));
                await executeShellCommand(fsUae, [configPath], true);
            }
        }
        if (verboseLogging()) console.log("Done");
    } else if (target === "sharp") {
        // Assemble with the internal LH5801 assembler to a
        // flat binary at the origin; refuse clearly past
        // the RAM budget (code+runtime+data+slots).
        const origin = S.sharpOrigin ?? SHARP_DEFAULT_ORIGIN;
        const budget = S.sharpRam ?? SHARP_DEFAULT_RAM;
        let assembled;
        try {
            assembled = assembleLh5801(asm.join("\n"), origin);
        } catch (e) {
            console.error(`ERROR: LH5801 assembly failed: ${(e as Error).message}`);
            exit();
        }
        if (assembled.bytes.length > budget) {
            console.error(
                `ERROR: program is ${assembled.bytes.length} bytes, past the Sharp PC-1500 RAM budget of ${budget} bytes at $${origin.toString(16).toUpperCase()} (code+runtime+data+slots); reduce the program or raise --sharp-ram for an expanded machine`);
            exit();
        }
        await Deno.writeFile(basename + ".bin", assembled.bytes);
        await printOutputSize(basename + ".bin");
        if (verboseLogging()) {
            console.log(
                `Sharp: ${basename}.bin (${assembled.bytes.length} bytes at $${origin.toString(16).toUpperCase()}, ${budget - assembled.bytes.length} of ${budget} free)`);
        }
        if (action === "run" && S.compilerLogLevel !== "quiet") {
            console.log(
                `Run it in the PC-1500 emulator (inject ${basename}.bin at $${origin.toString(16).toUpperCase()}) or CALL &${origin.toString(16).toUpperCase()} from BASIC on the real machine`);
        }
        if (verboseLogging()) console.log("Done");
    }
}

// ---------------------------------------------------------------------------
// Embedding API (Cazzillo Studio spike)
//
// compileCazzillo() runs the same pipeline as `cazz.ts c64 compile`, but
// over an in-memory virtual filesystem: `files` maps paths ("/main.cazz",
// "/lib/core.cazz", ...) to source text, `entry` is the program to compile
// and include directives resolve against the same map, relative to the
// virtual root. Returns the dasm assembly text plus any diagnostics
// (warnings included); on a fatal error it throws CazzilloCompileError
// carrying the diagnostics collected up to that point.
//
// The compiler keeps mutable global state (label/string/function indexes,
// zp allocation, gensym and macro-expansion counters), so every call
// resets it first. Callers that also need isolation from compile-time
// macro execution (timeouts, crashes) should run each compilation in a
// fresh worker/process, as the studio does.
// ---------------------------------------------------------------------------

export interface CompileCazzilloOptions {
    files: Record<string, string>;
    entry: string;
    target?: Target;
    // Zero-page register backend: default on for c64/vic20/vcs.
    // Pass false for the classic stack escape hatch on vic20
    // only: on c64 false throws, the classic whole-program
    // backend was removed there (the internal zp fallback
    // and the naked runtime helpers keep the classic
    // data-stack ABI regardless). On vcs false is overridden
    // to true, as before; on amiga/sharp/x86 it is the
    // ordinary no-zp value.
    zpRegisters?: boolean;
    // Disable zp function inlining, automatic and forced
    // (the CLI --no-inline flag): debug and honest call-cost
    // benchmarks. A noinline directive is respected either way.
    noInline?: boolean;
    // Zero-page hot slot pool intervals ("START-END", $hex/0xhex/
    // decimal, inclusive), the CLI --zp-pool/--zp-pool-param flags.
    // Declared intervals are the complete pool; omitted means the
    // default pool. Invalid intervals throw.
    zpPool?: string[];
    // VIC-20 RAM expansion layout (the CLI --vic20-ram flag);
    // default "16k". Unknown names throw.
    vic20Ram?: Vic20Ram;
    // AmigaDOS command mode (the CLI --amiga-dos flag):
    // target "amiga" emits sectioned source for a
    // relocatable HUNK executable instead of the
    // bare-metal image. Other targets throw.
    amigaDos?: boolean;
    // Sharp PC-1500 load origin (CLI --sharp-origin),
    // default $4100; RAM budget (CLI --sharp-ram),
    // default 1792 bytes. Sharp target only.
    sharpOrigin?: number;
    sharpRam?: number;
    // Declared Sharp system ROM revision (CLI
    // --sharp-rom), mandatory on the sharp target,
    // compact or not. Unknown or missing throws.
    sharpRom?: string;
    // Space optimisation switch (CLI --compact):
    // one on/off switch, whole program, speed paid.
    // Sharp target only for now; other targets throw.
    compact?: boolean;
    // Self-modifying code permission (the CLI
    // --allow-selfmod flag): libraries declaring
    // ; requires: [selfmod] (generated loops in an
    // executable RAM buffer) are a compile error
    // unless this is true, so programs stay ROM-safe
    // by default. The permission belongs to whoever
    // compiles; a source cannot grant it to itself.
    allowSelfmod?: boolean;
    zpPoolParam?: string[];
    // Allocation analysis (the CLI --alloc-report flag): the
    // report lines come back in the result instead of being
    // printed. The analysis also runs for a vic20 classic
    // compile, as in the CLI; with zpRegisters the report
    // shows the actual hot-variable assignment.
    allocReport?: boolean;
    // Zp fallback report (the CLI --zp-fallback-report flag):
    // statement sites the zp dispatch emitted through the
    // classic stack path, by category/file/line. Read-only;
    // the report lines come back in the result.
    zpFallbackReport?: boolean;
    // .caxx library cache (default on): a program starting
    // with library includes loads the parsed prefix
    // snapshot instead of re-parsing the library. caxxDisk
    // also stores snapshots on disk under .caxx/ (default
    // only for real-file compilations, so an embedding host
    // with virtual files gets the in-process cache unless
    // it opts in; CAZZ_CAXX_DISK forces either way).
    caxx?: boolean;
    caxxDisk?: boolean;
    // Prebuilt .caxx snapshot texts to seed the
    // in-process cache with before compiling (the
    // Studio ships the library snapshots its build
    // precompiled, so a fresh worker's first Run is a
    // hit). Never trusted: each snapshot's header is
    // validated against this compiler, target, options
    // and the dependency sources in `files`, exactly
    // like a disk cache entry; anything stale or
    // malformed is a miss and the library is parsed.
    caxxSeed?: string[];
    // Hash of the compiler sources this host was built
    // from, for hosts that bundle the compiler and
    // cannot read its sources back (the Studio build
    // stamps it into the worker bundle). Snapshots
    // built or seeded under a different hash miss.
    // Unset: the compiler hashes its own sources when
    // it can read them (Deno), else in-process only.
    caxxCompilerHash?: string;
    // Return every snapshot text in the in-process
    // store in the result (caxxSnapshots), for a host
    // harvesting prebuilt snapshots to ship or persist.
    caxxExport?: boolean;
    // Compiler tracing level (default "normal"): at "verbose" the
    // engine's AST dumps, macro-expansion tracing and simulator
    // step tracing are emitted; below that they are not even
    // formatted. The studio compiles at "quiet".
    logLevel?: CompilerLogLevel;
    // Whatever the engine still prints (simulator program output,
    // error-ish notices) is captured and forwarded here, one call
    // per line; without onLog it is swallowed. Diagnostics proper
    // come back as data either way.
    onLog?: (line: string) => void;
    // Pipeline progress, called synchronously from inside the
    // compilation (throttle in the host if forwarding over a
    // worker boundary, as the studio does).
    onProgress?: (progress: CompileProgress) => void;
}

export interface CompileCazzilloResult {
    asm: string;
    // Sharp target only: the flat binary at the origin,
    // assembled with the internal LH5801 assembler.
    binary?: Uint8Array;
    sharpOrigin?: number;
    sharpBytes?: number;
    sharpFree?: number;
    diagnostics: CazzilloDiagnostic[];
    // Present only when the allocReport option was set.
    allocReport?: string;
    // Present only when the zpFallbackReport option was set.
    zpFallbackReport?: string;
    // How the .caxx library cache served this compilation:
    // "hit" loaded a snapshot, "build" parsed the library
    // prefix and stored one, "fallback" abandoned the cache
    // and parsed whole, "off" did not apply.
    caxx?: "hit" | "build" | "fallback" | "off";
    // Present only when the caxxExport option was set:
    // the snapshot texts in the in-process store after
    // this compilation (seeded plus built).
    caxxSnapshots?: string[];
}

export async function compileCazzillo(options: CompileCazzilloOptions): Promise<CompileCazzilloResult> {
    const target: Target = options.target ?? "c64";
    if (target === "c64" && options.zpRegisters === false) {
        throw new Error(
            "zpRegisters: false (classic) was removed for the c64 target: zp registers are the only C64 backend (the classic escape hatch remains on vic20)");
    }
    resetCompilerState();
    S.compileTarget = target;
    S.compilerLogLevel = options.logLevel ?? "normal";
    S.zpRegistersEnabled = target === "vcs" ? true
        : isX86Target(target) || isAmigaTarget(target) ? false
        : (options.zpRegisters ?? (target === "c64" || target === "vic20"));
    if (target === "vic20" && options.vic20Ram !== undefined && !(options.vic20Ram in VIC20_LAYOUTS)) {
        throw new Error(`unknown VIC-20 RAM layout '${options.vic20Ram}', supported layouts are ${VIC20_RAM_NAMES.join(", ")}`);
    }
    S.vic20Ram = options.vic20Ram !== undefined && options.vic20Ram in VIC20_LAYOUTS
        ? options.vic20Ram : "16k";
    if (options.amigaDos && target !== "amiga") {
        throw new Error(
            "amigaDos is an amiga option: it makes the amiga target emit an AmigaDOS HUNK command instead of the bare-metal ADF");
    }
    S.amigaDos = options.amigaDos ?? false;
    S.sharpOrigin = options.sharpOrigin;
    S.sharpRam = options.sharpRam;
    S.sharpRom = options.sharpRom;
    S.compact = options.compact ?? false;
    S.allowSelfmod = options.allowSelfmod ?? false;
    if (target === "sharp") sharpRomRevision(S.sharpRom);
    else if (S.sharpRom !== undefined) {
        throw new Error("sharpRom is a sharp target option");
    }
    if (S.compact && target !== "sharp") {
        throw new Error(
            "compact optimises for space on the sharp target only for now");
    }
    S.zpNoInline = options.noInline ?? false;
    S.caxxEnabled = options.caxx ?? true;
    S.caxxDisk = options.caxxDisk;
    caxxSetCompilerHashOverride(options.caxxCompilerHash);
    if (options.caxxSeed !== undefined && S.caxxEnabled) {
        caxxSeedSnapshots(options.caxxSeed);
    }
    S.allocReportEnabled = options.allocReport ?? false;
    S.zpFallbackReportEnabled = options.zpFallbackReport ?? false;
    configureZpPool(options.zpPool ?? [], options.zpPoolParam ?? []);
    S.targetNumberWidth = numberWidthForTarget(target);
    S.hostCwd = "";
    S.hostVirtualFiles = new Map();
    for (const [path, text] of Object.entries(options.files)) {
        S.hostVirtualFiles.set(absoluteFileName(path), text);
    }
    S.hostDiagnostics = [];
    const savedConsole = { log: console.log, warn: console.warn, error: console.error };
    const capture = options.onLog
        ? (...args: unknown[]) => {
            options.onLog!(args.map(a => typeof a === "string" ? a : JSON.stringify(a) ?? String(a)).join(" "));
        }
        : () => { };
    console.log = capture;
    console.warn = capture;
    console.error = capture;
    S.hostOnProgress = options.onProgress ?? null;
    try {
        const filename = absoluteFileName(options.entry);
        S.vocabulary = createVocabulary();
        reportProgress({ phase: "tokenizing" });
        const source = readFile(filename);
        const program = tokenizeProgram(source, filename, S.vocabulary, target);
        reportProgress({ phase: "parsing", tokens: program.length, macrosExpanded: 0 });
        const astProgram = parse(S.vocabulary, program, filename);
        if (target === "vcs") checkVcsSubset(astProgram, filename);
        reportProgress({ phase: "checking", macrosExpanded: S.macroExpansionIndex });
        bindLoopJumps(astProgram);
        optimizeSecondPass(astProgram);
        if (S.zpRegistersEnabled && is6502Target(target)) {
            analyzeZpByteRanges(astProgram);
            pruneZpProvablyDeadBranches(astProgram);
        }
        checkForUnusedCode(astProgram);
        checkSyntaxRuntime(astProgram, target);
        buildLinks(astProgram, undefined);
        analyzeDeadInits(astProgram);
        let allocReport: string | undefined;
        if (!isX86Target(target) && !isAmigaTarget(target) && target !== "sharp") {
            const analysis = allocateAbsoluteSlots(astProgram, target);
            if (S.zpRegistersEnabled && is6502Target(target)) {
                allocateHotVariables(analysis);
                analyzeZpByteRanges(astProgram);
                analyzeZpStaticArrays(astProgram);
            }
            if (S.allocReportEnabled) allocReport = analysis.lines.join("\n");
        }
        if (S.zpRegistersEnabled && is6502Target(target)) prepareZpFunctionCalls(astProgram);
        S.progressNodesCompiled = 0;
        S.progressNodesTotal = S.hostOnProgress ? countAstNodes(astProgram) : 0;
        reportProgress({ phase: "generating", nodesCompiled: 0, nodesTotal: S.progressNodesTotal });
        const compiled = compile(S.vocabulary, astProgram, target);
        const asm = isX86Target(target) ? gasComments(compiled) : compiled;
        if (S.zpAllocationComments.length > 0) asm.unshift(...S.zpAllocationComments);
        if (is6502Target(target)) {
            reportProgress({ phase: "optimizing" });
            optimizeAsm(asm, target);
            addIndent(asm);
        }
        let binary: Uint8Array | undefined;
        let sharpOrigin: number | undefined;
        let sharpBytes: number | undefined;
        let sharpFree: number | undefined;
        if (target === "sharp") {
            sharpOrigin = options.sharpOrigin ?? SHARP_DEFAULT_ORIGIN;
            const budget = options.sharpRam ?? SHARP_DEFAULT_RAM;
            const assembled = assembleLh5801(asm.join("\n"), sharpOrigin);
            if (assembled.bytes.length > budget) {
                throw new Error(
                    `program is ${assembled.bytes.length} bytes, past the Sharp PC-1500 RAM budget of ${budget} bytes at $${sharpOrigin.toString(16).toUpperCase()} (code+runtime+data+slots)`);
            }
            binary = assembled.bytes;
            sharpBytes = assembled.bytes.length;
            sharpFree = budget - assembled.bytes.length;
        }
        // Files a checking/generating expansion reopened
        // after their parse-end done event flush their new
        // totals before the host sees the result.
        flushProgressFiles();
        return {
            asm: asm.join("\n"), binary, sharpOrigin, sharpBytes, sharpFree,
            diagnostics: S.hostDiagnostics, allocReport,
            zpFallbackReport: S.zpFallbackReportEnabled
                ? zpFallbackReportText() : undefined,
            caxx: S.caxxOutcome,
            caxxSnapshots: options.caxxExport
                ? caxxExportSnapshots() : undefined,
        };
    } catch (e) {
        if (e instanceof MacroCompileError) {
            // Compile-time macro error / error word: report at its own
            // location, like the CLI does for the simulator target.
            logError(e.loc, e.message);
            throw new CazzilloCompileError(S.hostDiagnostics);
        }
        throw e;
    } finally {
        console.log = savedConsole.log;
        console.warn = savedConsole.warn;
        console.error = savedConsole.error;
        S.hostVirtualFiles = null;
        S.hostDiagnostics = null;
        S.hostCwd = null;
        S.hostOnProgress = null;
    }
}


// Run the CLI only when executed directly under Deno; importing this
// module (browser worker, tests) must not start main().
if (typeof Deno !== "undefined" && import.meta.main) {
    await main();
}
