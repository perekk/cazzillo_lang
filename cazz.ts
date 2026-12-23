// Facade: the classic compile() dispatch, the simulator
// driver sim() and its remaining helpers (stage 6
// extracts src/sim.ts), the VCS subset check, the CLI
// main() and the compileCazzillo() embedding API.
// Instruction definitions live in src/vocabulary.ts,
// parsing in src/parser.ts, code generation in
// src/backend6502.ts and src/zp6502.ts, shared types and
// state in src/ast.ts; nothing imports this file. The
// callbacks below wire the dispatch, the simulator and
// the type checker into the modules that must not import
// the facade or each other. See docs/refactor-plan.md,
// stage 5.

import {
    S, CazzilloCompileError, dumpAst, exit, getLongFromLiteral, getNumberFromLiteral,
    humanReadableToken, humanReadableType, is6502Target, isArrayLikeType, isDefinitionAlias,
    isRomArrayType, logError, MacroCompileError, nakedDefinitionOf, resetCompilerState,
    sizeOfValueType, tokenToString, verboseLogging,
} from "./src/ast.ts";
import type {
    Assembly, AST, CazzilloDiagnostic, CompileProgress, CompilerLogLevel, Context, Location,
    MacroExpansionWord, SimEnvironment, Target, Token, ValueType, VarDefinitionSpec, Vocabulary,
    WordMetadata,
} from "./src/ast.ts";
import {
    bornWordMetadata, buildLinks, createVocabulary, emit, lookupWordMetadata, readNumberFromHeap,
    readStringFromHeap, registerWordMetadata, SIM_MEMORY_INITIAL, stackPop, storeStringOnHeap,
} from "./src/vocabulary.ts";
import {
    absoluteFileName, analyzeDeadInits, checkForUnusedCode, getLastTokenBlock,
    optimizeSecondPass, parse, prettyPrintFunctionSignature, readFile, reportProgress,
    tokenizeProgram, typeCheck, unwrapSingleChild,
} from "./src/parser.ts";
import {
    compileLiteral, CTX_PAGE, emitters6502, optimizeAsm, scanCalledLabels,
} from "./src/backend6502.ts";
import {
    allocateHotVariables, analyzeAllocation, analyzeZpByteRanges, analyzeZpStaticArrays,
    compileBlockZpCmpSwap, compileCallStatementZpRegister, compileChangeZpRegister,
    compileEitherZpRegister, compileExprToZpRegister, compileForeach, compileIfWhileZpRegister,
    compileIncZpRegister, compilePairExprToZpRegisters, compilePokeZpRegister,
    compilePrintZpRegister, compileRefBlockZpRegister, compileSetArrowZpRegister,
    compileSetWordZpRegister, compileStructExprToZpRegister, configureZpPool, labelNumbering,
    prepareZpFunctionCalls, printAllocReport, recordZpFallback, zpDivModCseAnalyseBlock,
    zpDivModCseRegister, zpDivModCseUnregister, zpFallbackReportText, zpIsPairType,
    zpIsStructType, zpMultCseAnalyseBlock, zpMultCseRegister, zpMultCseUnregister,
} from "./src/zp6502.ts";
import { setCompileNode } from "./src/zp6502.ts";
import { setCompileNode as setBackendCompileNode } from "./src/backend6502.ts";
import { setSim as setParserSim } from "./src/parser.ts";
import { setSim as setVocabularySim, setTypeCheck as setVocabularyTypeCheck } from "./src/vocabulary.ts";

export { CazzilloCompileError };
export type { CazzilloDiagnostic, CompilerLogLevel, CompileProgress } from "./src/ast.ts";

// Register the classic dispatch for zp fallback/inlined
// bodies and for the two classic emitters that compile a
// nested subtree (see src/zp6502.ts, src/backend6502.ts),
// the simulator driver for macro expansion and the one
// nested sim body in the vocabulary, and the parser type
// checker for incDecInstruction. compile, sim and
// typeCheck are hoisted/imported, so this runs safely at
// module load, before any compilation.
setCompileNode(compile);
setBackendCompileNode(compile);
setParserSim(sim);
setVocabularySim(sim);
setVocabularyTypeCheck(typeCheck);

function getAsmForSetWordLocal(varType: ValueType, offset: number, target: Target): Assembly {

    if (is6502Target(target)) {
        const popAndOffsetStack = [
            `JSR POP16`,
            "LDX CTX_SP16",
        ];
        const contextPage = CTX_PAGE * 256;
        const finalAddress = contextPage + offset + 1;
        switch (varType) {
            case "number":
                return popAndOffsetStack.concat([
                    "LDA STACKACCESS",
                    `STA ${finalAddress},X`,
                    "LDA STACKACCESS + 1",
                    `STA ${finalAddress + 1},X`
                ]);
            case "long":
            case "string":
                return popAndOffsetStack.concat([
                    "LDA STACKACCESS",
                    `STA ${finalAddress + 0},X`,
                    "LDA STACKACCESS + 1",
                    `STA ${finalAddress + 1},X`,
                    "JSR POP16",
                    "LDX CTX_SP16",
                    "LDA STACKACCESS",
                    `STA ${finalAddress + 2},X`,
                    "LDA STACKACCESS + 1",
                    `STA ${finalAddress + 3},X`,
                ]);
            case "byte":
                return popAndOffsetStack.concat([
                    "LDA STACKACCESS",
                    `STA ${finalAddress + 0},X`,
                ]);
            case "bool":
                return popAndOffsetStack.concat([
                    "LDA STACKACCESS",
                    `STA ${finalAddress + 0},X`,
                ]);
            case "addr":
                return popAndOffsetStack.concat([
                    "LDA STACKACCESS",
                    `STA ${finalAddress + 0},X`,
                    "LDA STACKACCESS + 1",
                    `STA ${finalAddress + 1},X`,
                ]);
            case "record":
            case "void":
                return [];
            default:
                if (isArrayLikeType(varType)) {
                    return popAndOffsetStack.concat([
                        "LDA STACKACCESS",
                        `STA ${finalAddress + 0},X`,
                        "LDA STACKACCESS + 1",
                        `STA ${finalAddress + 1},X`,
                        "JSR POP16",
                        "LDX CTX_SP16",
                        "LDA STACKACCESS",
                        `STA ${finalAddress + 2},X`,
                        "LDA STACKACCESS + 1",
                        `STA ${finalAddress + 3},X`,
                    ]);
                }
                if (varType[0] === "word") {
                    return popAndOffsetStack.concat([
                        "LDA STACKACCESS",
                        `STA ${finalAddress + 0},X`,
                        "LDA STACKACCESS + 1",
                        `STA ${finalAddress + 1},X`,
                        "JSR POP16",
                        "LDX CTX_SP16",
                        "LDA STACKACCESS",
                        `STA ${finalAddress + 2},X`,
                        "LDA STACKACCESS + 1",
                        `STA ${finalAddress + 3},X`,
                    ]);
                }
                return popAndOffsetStack.concat([
                    "LDA STACKACCESS",
                    `STA ${finalAddress + 0},X`,
                    "LDA STACKACCESS + 1",
                    `STA ${finalAddress + 1},X`,
                ]);
        }
    }
    if (target === "freebsd") {
        switch (varType) {
            case "number":
            case "bool":
            case "byte":
            case "long":
            case "addr":
                return [
                    "pop rbx",
                    "mov rax, [ctx_stack_rsp]",
                    `add rax, ${offset}`,
                    "mov [rax], rbx",
                ];
            case "string":
                return [
                    "pop rbx",
                    "mov rax, [ctx_stack_rsp]",
                    `add rax, ${offset}`,
                    "mov [rax], rbx",
                    "pop rbx",
                    "add rax, 8",
                    "mov [rax], rbx",
                ];
            case "record":
            case "void":
                return [];
            default:
                if (isArrayLikeType(varType)) {
                    return [
                        "pop rbx",
                        "mov rax, [ctx_stack_rsp]",
                        `add rax, ${offset}`,
                        "mov [rax], rbx",
                        "pop rbx",
                        "add rax, 8",
                        "mov [rax], rbx",
                    ];
                }
                if (varType[0] === "word") {
                    return [
                        "pop rbx",
                        "mov rax, [ctx_stack_rsp]",
                        `add rax, ${offset}`,
                        "mov [rax], rbx",
                        "pop rbx",
                        "add rax, 8",
                        "mov [rax], rbx",
                    ];
                }
                return [
                    "pop rbx",
                    "mov rax, [ctx_stack_rsp]",
                    `add rax, ${offset}`,
                    "mov [rax], rbx",
                ];
        }
    }
    console.log(`target system '${target}' unknown`);
    exit();
}

function getAsmForGetWordLocal(varType: ValueType, offset: number, isFunction: boolean, target: Target): Assembly {

    if (is6502Target(target)) {
        const asmOffset = [
            "LDX CTX_SP16",
        ];
        const contextPage = CTX_PAGE * 256;
        const finalAddress = contextPage + offset;

        if (isFunction) {
            return asmOffset.concat([
                `LDA ${finalAddress + 0},X`,
                `STA CALL_FUN_@ + 1`,
                `LDA ${finalAddress + 1},X`,
                `STA CALL_FUN_@ + 2`,
                "CALL_FUN_@:",
                `JSR $1111 ; will be overwritten`
            ]);
        }
        switch (varType) {
            case "number":
                return asmOffset.concat([
                    `LDA ${finalAddress + 0},X`,
                    "STA STACKACCESS",
                    `LDA ${finalAddress + 1},X`,
                    "STA STACKACCESS + 1",
                    "JSR PUSH16"
                ]);
            case "long":
            case "string":
                return asmOffset.concat([
                    `LDA ${finalAddress + 2},X`,
                    "STA STACKACCESS",
                    `LDA ${finalAddress + 3},X`,
                    "STA STACKACCESS + 1",
                    "JSR PUSH16",
                    "LDX CTX_SP16",
                    `LDA ${finalAddress + 0},X`,
                    "STA STACKACCESS",
                    `LDA ${finalAddress + 1},X`,
                    "STA STACKACCESS + 1",
                    "JSR PUSH16"
                ]);
            case "byte":
            case "bool":
                return asmOffset.concat([
                    `LDA ${finalAddress + 0},X`,
                    "STA STACKACCESS",
                    "LDA #0",
                    "STA STACKACCESS + 1",
                    "JSR PUSH16"
                ]);
            case "addr":
                return asmOffset.concat([
                    `LDA ${finalAddress + 0},X`,
                    `STA CALL_FUN_@ + 1`,
                    `LDA ${finalAddress + 1},X`,
                    `STA CALL_FUN_@ + 2`,
                    "CALL_FUN_@:",
                    `JSR $1111 ; will be overwritten`
                ]);
            case "record":
            case "void":
                return [];
            default:
                if (isArrayLikeType(varType)) {
                    return asmOffset.concat([
                        `LDA ${finalAddress + 2},X`,
                        "STA STACKACCESS",
                        `LDA ${finalAddress + 3},X`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",
                        "LDX CTX_SP16",
                        `LDA ${finalAddress + 0},X`,
                        "STA STACKACCESS",
                        `LDA ${finalAddress + 1},X`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16"
                    ]);
                }
                if (varType[0] === "word") {
                    return asmOffset.concat([
                        `LDA ${finalAddress + 2},X`,
                        "STA STACKACCESS",
                        `LDA ${finalAddress + 3},X`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",
                        "LDX CTX_SP16",
                        `LDA ${finalAddress + 0},X`,
                        "STA STACKACCESS",
                        `LDA ${finalAddress + 1},X`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16"
                    ]);
                }
                return asmOffset.concat([
                    `LDA ${finalAddress + 0},X`,
                    "STA STACKACCESS",
                    `LDA ${finalAddress + 1},X`,
                    "STA STACKACCESS + 1",
                    "JSR PUSH16",
                ]);
        }
    }
    if (target === "freebsd") {

        if (isFunction) {
            return [
                "mov rax, [ctx_stack_rsp]",
                `add rax, ${offset}`,
                "mov rbx, [rax]",
                "mov rax, rsp",
                "mov rsp, [ret_stack_rsp]",
                `call rbx`,
                "mov [ret_stack_rsp], rsp",
                "mov rsp, rax",
            ];
        }
        switch (varType) {
            case "number":
            case "bool":
            case "byte":
            case "long":
            case "addr":
                return [
                    "mov rax, [ctx_stack_rsp]",
                    `add rax, ${offset}`,
                    "mov rbx, [rax]",
                    "push rbx",
                ];
            case "string":
                return [
                    "mov rax, [ctx_stack_rsp]",
                    `add rax, ${offset}`,
                    "mov rcx, [rax]",
                    "mov rbx, [rax + 8]",
                    "push rbx",
                    "push rcx",
                ];
            case "record":
            case "void":
                return [];
            default:
                if (isArrayLikeType(varType)) {
                    return [
                        "mov rax, [ctx_stack_rsp]",
                        `add rax, ${offset}`,
                        "mov rcx, [rax]",
                        "mov rbx, [rax + 8]",
                        "push rbx",
                        "push rcx"
                    ];
                }
                if (varType[0] === "word") {
                    return [
                        "mov rax, [ctx_stack_rsp]",
                        `add rax, ${offset}`,
                        "mov rcx, [rax]",
                        "mov rbx, [rax + 8]",
                        "push rbx",
                        "push rcx",
                    ];
                }
                return [
                    "mov rax, [ctx_stack_rsp]",
                    `add rax, ${offset}`,
                    "mov rbx, [rax]",
                    "push rbx",
                ];
        }
    }
    console.log(`target system '${target}' unknown`);
    exit();
}

function countAstNodes(token: Token): number {
    let count = 1;
    for (const child of token.childs) count += countAstNodes(child);
    return count;
}

// function memoryLayout(ast: Token, startAddress: number) {
//     let ret: [name: string, type: ValueType, addr: number][] = [];
//     let addr = startAddress;
//     for (let i = 0; i < ast.childs.length; i++) {
//         const token = ast.childs[i];
//         let functionDefinition = false;
//         if (token.type === "lit_word") {
//             const worddef = getWordDefinition(token.context, token.txt)!;
//             functionDefinition = worddef.type === "function";
//             ret.push([token.txt, worddef?.internalType, addr]);
//             addr += sizeForValueType(worddef?.internalType, "c64");
//         }
//         if (token.type === "word") {
//             const worddef = getWordDefinition(token.context, token.txt)!;
//             const isFunctionCall = worddef.type === "function";
//             if (isFunctionCall) {
//                 console.log(token.txt, "is a function call", worddef.token.childs[0].txt);
//                 ret.concat(memoryLayout(worddef.token.childs[0], addr));
//             }
//         }
//         if (!functionDefinition) ret = ret.concat(memoryLayout(token, addr));

//     }
//     return ret;
// }

// A definition with a Word parameter but no quoted-block
// return is not a macro: it is an ordinary function whose
// parameter has no runtime representation, so it can only
// run in the simulator. Name it at the definition/call
// site instead of failing late on a word block inside.
function checkWordParamDefinition(ast: Token, target: Target) {
    if (target === "sim") return;
    const signature = ast.functionSignature;
    if (signature?.wordParam === undefined) return;
    const { name } = signature.wordParam;
    logError(ast.loc,
        `'${ast.txt}', parameter '${name}': Word and array Word parameters are only for macros`);
    exit();
}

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

    if (ast.type === "lit_word" || ast.type === "word") {
        checkWordParamDefinition(ast, target);
    }

    if (ast.type === "foreach") return compileForeach(vocabulary, ast, target);

    // A local declaration whose literal initializer is
    // dead (every read dominated by a later assignment)
    // emits nothing: no literal push, no store.
    if (ast.deadInit) {
        return [`; dead initializer of '${ast.txt}' skipped, every read is assigned first`];
    }

    // A naked definition emits nothing at the definition
    // point: no jump over the body, no address stored in a
    // slot. Live naked bodies are emitted once with the
    // runtime after END_PRG (see nakedBodiesAsm); a body no
    // generated code calls is simply not there.
    if (nakedDefinitionOf(ast) !== undefined) {
        return [`; naked definition '${ast.txt}' (body emitted with the runtime)`];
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
            if (zpIsPairType(frame.out)) {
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
            if (zpIsPairType(frame.out)) {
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
        const zpAsm = compilePrintZpRegister(ast) ?? compileSetWordZpRegister(ast) ?? compileChangeZpRegister(ast) ?? compilePokeZpRegister(ast) ?? compileIncZpRegister(ast) ?? compileCallStatementZpRegister(ast) ?? compileSetArrowZpRegister(ast) ?? compileEitherZpRegister(vocabulary, ast, target) ?? compileIfWhileZpRegister(vocabulary, ast, target);
        if (zpAsm !== undefined) return zpAsm;
        recordZpFallback(ast);
    }

    // if/while on a negated condition, classic and
    // FreeBSD: compile the inner condition and branch
    // inverted, instead of materialising the not on the
    // stack and flipping it (+22 bytes on 6502). The zp
    // path above already branches inverted, and either
    // with a not condition is swapped to the direct form
    // by normalizeEitherForms, so this is the remaining
    // shape: a written if [c] ! and the if-not an empty
    // then branch normalises to.
    if ((ast.type === "if" || ast.type === "while") && ast.childs.length === 2) {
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
            } else if (target === "freebsd") {
                ret.push(
                    "pop rax",
                    "cmp rax, 0",
                    "je trueblock@",
                    "jmp endblock@",
                    "trueblock@:",
                );
            } else {
                console.log(`target system '${target}' unknown`);
                exit();
            }
            ret.push(...compile(vocabulary, ast.childs[1], target));
            if (ast.type === "while") {
                ret.push(is6502Target(target) ? "JMP startloop@" : "jmp startloop@");
            }
            ret.push("endblock@:");
            labelNumbering(ret);
            return ret;
        }
    }

    let ret: Assembly = [];
    const emitter = emitters6502[ast.type];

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
        if (generateAssemblyChild) ret = ret.concat(compile(vocabulary, ast.childs[i], target));
        if (emitter.childEpilogue) {
            const retAsseblyChildEpilogue = emitter.childEpilogue(ast, i, target);
            labelNumbering(retAsseblyChildEpilogue);
            ret = ret.concat(retAsseblyChildEpilogue);
        }
    }

    if (csePlan !== undefined) zpMultCseUnregister(csePlan);
    if (divModPlans.length > 0) zpDivModCseUnregister(divModPlans);

    // lets' compile for real
    if (ast.type === "literal") {
        ret = ret.concat(compileLiteral(ast, target));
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
            const savedRoots = S.nakedCodegenRoots;
            S.nakedCodegenRoots = scanCalledLabels(ret);
            try {
                ret = ret.concat(emitter.emit(ast, target));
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

function dumpProgram(program: AST) {
    if (!verboseLogging()) return;
    console.log(`Token listing:`);
    for (let i = 0; i < program.length; i++) {
        const token = program[i];
        //logError(token.loc, `istr: ${token.type}, ${token.txt}`)
        console.log(`${token.loc.row}:${token.loc.col} \t'${token.txt}' \t${humanReadableToken(token.type)}`);
    }
}

function assignAddressToLocalWords(ast: Token, target: Target): void {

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
    let address = target === "c64" ? 0xC100 : target === "vcs" ? 0xC2 : 256 * 2 + 1;
    const claimSlot = (size: number, loc: Location, key: string): number => {
        if (target === "c64" && address + size > 0xD000) {
            logError(loc, `too many variables: the absolute slot area $C100-$CFFF is exhausted at '${key}' (the I/O area starts at $D000); reduce variables/functions or split the program`);
            exit();
        }
        if (target === "vcs" && address + size > 0xD2) {
            logError(loc, `too many variables for the VCS 128-byte RAM: the absolute slot area $C2-$D1 is exhausted at '${key}'; hot variables use the $94-$9F/$B2-$C1 pool, reduce variables/functions`);
            exit();
        }
        const claimed = address;
        address += size;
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
                    if (def.type !== "function" || !def.isMacro) continue;
                    for (const sig of def.signatures) {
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
    const traverseContext = (token: Token) => {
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
                    // address exactly where it was.
                    if (varDef.naked) continue;
                    if (target === "vcs" && (varDef.isMacro || compileTimeOnlyDefs.has(varDef))) continue;
                    const size = sizeOfValueType(context, "addr", target, true, 1);
                    for (let i = 0; i < varDef.signatures.length; i++) {
                        if (varDef.signatures[i].address === -1) {
                            varDef.signatures[i].address = claimSlot(size, token.loc, key);
                            if (verboseLogging()) console.log(`Computed the address of ${key}, size ${size} address: ${varDef.signatures[i].address}`);
                        }
                    }
                } else if (varDef.type === "value") {
                    if (varDef.address === -1) {
                        const size = sizeOfValueType(context, varDef.out, target, true, 1);
                        varDef.address = claimSlot(size, token.loc, key);
                        if (verboseLogging()) console.log(`Computed the address of ${key}, size ${size} address: ${varDef.address}`);
                    }
                }
            }

        }

        for (let i = 0; i < token.childs.length; i++) {
            const child = token.childs[i];
            traverseContext(child);
        }
    };

    traverseContext(ast);

}

// brief help, show switches from command line
function usage() {
    console.log("USAGE:");
    console.log("    deno run --allow-all cazz.ts <target> <filename>");
    console.log("        <target> should be 'c64' or 'freebsd'");
    console.log("        <action> 'run' or 'compile'");
    console.log("        <filename> must have .cazz extension");
    console.log("        [--zp-registers] zero-page register code generation (c64 default; kept for compatibility)");
    console.log("        [--classic] classic stack code generation (c64 escape hatch)");
    console.log("        [--no-inline] disable zp function inlining, automatic and forced (debug/benchmarks)");
    console.log("        [--zp-pool=START-END] zero-page hot slot pool interval, repeatable; declared intervals are the complete pool");
    console.log("        [--zp-pool-param=START-END] pool interval preferred for function parameter slots, repeatable");
    console.log("        [--alloc-report] print variable sharing analysis (read-only)");
    console.log("        [--zp-fallback-report] print zp classic-fallback sites by category/file/line (read-only)");
    console.log("        [--quiet] suppress compiler tracing (AST dumps, macro expansion, simulator steps)");
    console.log("        [--verbose] full compiler tracing (the default)");
}

function simLiteral(simEnv: SimEnvironment, ast: Token) {
    switch (ast.out) {
        case "number":
            simEnv.dataStack.push(getNumberFromLiteral(ast.txt));
            break;
        case "byte":
            simEnv.dataStack.push(getNumberFromLiteral(ast.txt) & 255);
            break;
        case "long":
            simEnv.dataStack.push(getLongFromLiteral(ast.txt));
            break;
        case "bool":
            simEnv.dataStack.push(ast.txt === "true" ? 1 : 0);
            break;

        case "string":
            const stringToPush = ast.txt;
            if (ast.auxSimValue === undefined) {
                const addr = storeStringOnHeap(simEnv, stringToPush);
                registerWordMetadata(simEnv, addr, stringToPush.length,
                        ast.metadata?.origin === "source" ? ast.metadata : bornWordMetadata(simEnv, ast));
                ast.auxSimValue = [addr, stringToPush.length];
            }
            if (ast.auxSimValue instanceof Array && ast.auxSimValue.length === 2) {
                simEnv.dataStack.push(ast.auxSimValue[1]);
                simEnv.dataStack.push(ast.auxSimValue[0]);
            } else {
                logError(ast.loc, `'${ast.txt}' string literal does not have addr/len in auxSimValue`);
                exit();
            }
            break;

        default:
            if (ast.out?.[0] === "word") {
                //const stringToPush = ast.txt;
                const tokenSource = tokenToString(ast);
                const stringToPush = tokenSource[0] === "'" && tokenSource.at(-1) === "'" ? ast.txt : tokenSource;
                if (ast.auxSimValue === undefined) {
                    const addr = storeStringOnHeap(simEnv, stringToPush);
                    registerWordMetadata(simEnv, addr, stringToPush.length,
                        ast.metadata?.origin === "source" ? ast.metadata : bornWordMetadata(simEnv, ast));
                    ast.auxSimValue = [addr, stringToPush.length];
                }
                if (ast.auxSimValue instanceof Array && ast.auxSimValue.length === 2) {
                    simEnv.dataStack.push(ast.auxSimValue[1]);
                    simEnv.dataStack.push(ast.auxSimValue[0]);
                } else {
                    logError(ast.loc, `'${ast.txt}' string literal does not have addr/len in auxSimValue`);
                    exit();
                }
            } else {
                logError(ast.loc, `pushing type '${humanReadableType(ast.out)}' on the stack is not supported`);
                exit();
            }

    }
}

function localizeToken(token: Token) {
    const loc = token.loc;
    const line = loc.filename in S.sourceCode ? S.sourceCode[loc.filename].split("\n")[loc.row - 1] : `<cannot retrieve the source line in file ${loc.filename}>`;
    console.log(line);
    const info = `${humanReadableToken(token.type)} - ${token.txt}`;
    console.log(" ".repeat(loc.col - 1) + `^ (row: ${loc.row} col: ${loc.col}) ${info}`);

}

// Returns the macro expansion as word+metadata when
// returnOutput is set (metadata design step 2: the simulator
// no longer returns a string to re-tokenise); an empty list
// when running the program as target.
function sim(vocabulary: Vocabulary, ast: Token, returnOutput: boolean, simEnvironment?: SimEnvironment, forceExecute = false, debug = false, compileTimeMacro = false, expansionId = 0, macroCallLoc?: Location): MacroExpansionWord[] {

    const simEnv: SimEnvironment = simEnvironment ?? {
        addresses: [],
        buffer: "",
        dataStack: [],
        ctxStack: [],
        retStack: [],
        memory: new Uint8Array(SIM_MEMORY_INITIAL),
        heapTop: 0,
        recordAddresses: [],
        vars: {},
        pc: ast,
        compileTimeMacro,
        wordMetadata: new Map(),
        expansionId,
        macroCallLoc
    };

    simEnv.pc = ast;

    const nextToken = (): boolean => {
        if (simEnv.pc?.sibling === undefined) {
            // console.log("to the parent");
            simEnv.pc = simEnv.pc?.parent;
            return true;
        } else {
            // console.log("to the sibling");
            simEnv.pc = simEnv.pc.sibling;
            return false;
        }
    }

    const interpretToken = (token: Token) => {
        // lets' sim for real
        if (token.type === "literal") {
            //console.log(`Literal ${ast.txt}`);
            simLiteral(simEnv, token);
            //console.log("stack:", simEnv.dataStack);
        } else {
            const inst = vocabulary[token.type];
            if (!inst.sim) {
                logError(token.loc, `'${humanReadableToken(token.type)}' is not simulated yet!`);
                exit();
            }
            const ret = inst.sim(simEnv, token);
            return ret;
        }
    };

    let returnedFromChilds = false;
    while (simEnv.pc !== undefined) {
        // console.log(`Execute ${humanReadableToken(simEnv.pc.type)} ${simEnv.pc.txt}`);
        // localizeToken(simEnv.pc);
        // if (simEnv.pc.txt === "i") {
        //     const vardef = getWordDefinition(simEnv.pc.context, "i");
        //     console.log("vardef offset of i", vardef?.offset);
        // }

        if (debug && verboseLogging()) console.log(`--- ${humanReadableToken(simEnv.pc.type)}  ${simEnv.pc.sourceTxt}`);


        if (!returnedFromChilds) {
            let simToken = true;
            if (simEnv.pc.parent) {
                const parentInst = vocabulary[simEnv.pc.parent.type];
                const tokenIndex = simEnv.pc.index;
                if (tokenIndex === undefined) {
                    logError(simEnv.pc.loc, `'${simEnv.pc.txt}' does not have an index`);
                    exit();
                }
                if (parentInst.simPreludeChild) {
                    simToken = parentInst.simPreludeChild(simEnv, simEnv.pc.parent, tokenIndex);
                }
            }
            if (!simToken && !forceExecute) {
                //console.log("not executed");
                returnedFromChilds = nextToken();
                continue;
            }
        }
        // PRELUDE
        if (!returnedFromChilds && simEnv.pc.type !== "literal") {
            const inst = vocabulary[simEnv.pc.type];
            if (inst.simPrelude) {
                inst.simPrelude(simEnv, simEnv.pc);
            }
        }

        // execute child only if the current instruction is not a literal (could be a word literal with childs)
        if (returnedFromChilds || simEnv.pc.childs.length === 0 || simEnv.pc.type === "literal") {
            const jumpInstruction = interpretToken(simEnv.pc);
            if (verboseLogging()) console.log(`After executing ${humanReadableToken(simEnv.pc.type)} ${simEnv.pc.sourceTxt}`, "Stack", simEnv.dataStack);
            if (debug && verboseLogging()) {
                console.log("CTX", simEnv.ctxStack, "len:" + simEnv.ctxStack.length);
                console.log("DATA", simEnv.dataStack, "len:" + simEnv.dataStack.length);
                for (let i = 0; i < simEnv.heapTop; i += 8) {
                    const block = [];
                    for (let j = i; j < i + 8; j++) {
                        if (j < simEnv.heapTop) block.push(simEnv.memory[j]);
                    }
                    console.log(`    ${i})`, block.join(", "), ":" + block.map(code => String.fromCharCode(code)).join(" "));
                }
            }
            if (simEnv.pc === ast) {
                // the program just executed the token passed as a start
                // we are done here
                break;
            }

            if (jumpInstruction) {
                const [tokenToJump, theNextOne] = jumpInstruction;
                simEnv.pc = tokenToJump;
                returnedFromChilds = theNextOne ? nextToken() : false;
            } else {
                returnedFromChilds = nextToken();
            }
        } else {
            if (verboseLogging()) console.log(`  goto the child of ${simEnv.pc.sourceTxt} of type ${simEnv.pc.type}, which is ${simEnv.pc.childs[0].sourceTxt}`);

            simEnv.pc = simEnv.pc.childs[0];
        }
    }
    // Flush a partial prin line only at the end of the whole
    // run: a recursive sim (a record component expression)
    // must not break the line the program is in the middle of.
    if (simEnvironment === undefined && simEnv.buffer !== "") emit(simEnv, 10);
    if (returnOutput) {
        const callElement = getLastTokenBlock(ast).childs.at(-1);
        if (!callElement) {
            logError({ col: 1, row: 1, filename: "" }, `the call does not return a lit block, btw cannot locate the call either`);
            exit();
        }
        if (simEnv.dataStack.length !== 2) {
            logError(callElement.loc, `the call '${callElement.txt}' did not return a lit block`);
            exit();
        }
        const outType = callElement.out;
        if (outType === undefined) {
            logError(callElement.loc, `the return type of '${callElement.txt}' is undefined`);
            exit();
        }

        const blockAdd = stackPop(simEnv);
        const blockLen = stackPop(simEnv);

        const fallback: WordMetadata = {
            loc: macroCallLoc ?? callElement.loc,
            origin: "synthetic",
            expansionId,
            scope: callElement.context,
        };
        const ret: MacroExpansionWord[] = [];
        if (outType?.[0] === "word") {
            ret.push({
                text: readStringFromHeap(simEnv, blockAdd, blockLen),
                metadata: lookupWordMetadata(simEnv, blockAdd, blockLen) ?? fallback,
            });
        } else {
            for (let i = 0; i < blockLen; i++) {
                const tokenAdd = readNumberFromHeap(simEnv, blockAdd + i * 16);
                const tokenLen = readNumberFromHeap(simEnv, blockAdd + i * 16 + 8);
                ret.push({
                    text: readStringFromHeap(simEnv, tokenAdd, tokenLen),
                    metadata: lookupWordMetadata(simEnv, tokenAdd, tokenLen) ?? fallback,
                });
            }
        }
        return ret;
    }
    return [];
}

async function executeShellCommand(cmd: string, args: string[] = []) {
    const command = new Deno.Command(cmd, {
        args,
        stdout: "piped",
        stderr: "piped"
    });
    if (S.compilerLogLevel !== "quiet") console.log(cmd + " " + args.join(" "));
    const ret = await command.output();
    if (!ret.success) {
        // dasm writes its errors to stdout, not stderr: report
        // both, or the failure arrives with an empty message.
        const errMsg = new TextDecoder().decode(ret.stderr);
        const outMsg = new TextDecoder().decode(ret.stdout);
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
function checkVcsSubset(ast: Token, entryFilename: string): void {
    const banned: Record<string, string> = {
        "__prin": "print/prin", "emit": "emit", "long": "Long",
        "cast_long": "Long", "struct": "struct", "new": "struct construction",
        "record": "struct construction", "array": "arrays", "array_type": "arrays",
        "string": "runtime strings", "str_join": "string join",
        "arrow": "struct fields", "set_arrow": "struct fields",
    };
    const bannedWords: Record<string, string> = {
        "print": "print/prin", "prin": "print/prin",
        "print-values": "print/prin", "prin-values": "print/prin",
        "emit": "emit", "time": "time/profile", "profile": "time/profile",
    };
    const visit = (token: Token, inQuote = false) => {
        const type = token.out ?? token.internalValueType;
        // A word_block is quoted data (a macro capture, or
        // the value block of a rom-array declaration), not
        // a heap array, whatever its array-of-word type.
        const badType = token.type === "word_block" ? undefined
            : type === "long" ? "Long"
            : Array.isArray(type) && type[0] === "array" ? "arrays"
            : Array.isArray(type) && type[0] === "usertype" ? "structs"
            : undefined;
        // foreach is admitted over a rom-array (the table is
        // in ROM, the scan state lives on the hardware stack) and
        // refused over anything heap-backed.
        const foreachBad = token.type === "foreach"
            && !isRomArrayType(token.foreachInfo?.iterableType)
            ? "foreach over heap data" : undefined;
        const what = banned[token.type] ?? bannedWords[token.txt] ?? badType
            ?? foreachBad;
        if (!inQuote && (token.loc.filename === entryFilename
            || token.type === "__prin" || token.type === "emit") && what !== undefined) {
            logError(token.loc, `VCS subset: ${what} is not available on the VCS target (128-byte RAM, no heap, no print); use Byte/Number/Bool, rom-array tables, poke/peek, naked asm and compile-time macros like banner`);
            exit();
        }
        const quoted = inQuote || token.type === "ref_block"
            || token.type === "word_block" || token.type === "array_block";
        for (const child of token.childs) visit(child, quoted);
    };
    visit(ast);
}

async function main() {

    if (Deno.args.length < 2) {
        usage();
        exit();
    }

    if (Deno.args[0] !== "c64" && Deno.args[0] !== "vcs" && Deno.args[0] !== "freebsd" && Deno.args[0] !== "sim" && Deno.args[0] !== "simdebug") {
        console.error(`ERROR: in the first parameter you need to specify the target 'c64', 'vcs', 'freebsd', 'sim', 'simdebug' : ${Deno.args[0]} is not a valid target`);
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
        } else if (option === "--alloc-report") {
            S.allocReportEnabled = true;
        } else if (option === "--zp-fallback-report") {
            S.zpFallbackReportEnabled = true;
        } else if (option === "--quiet") {
            S.compilerLogLevel = "quiet";
        } else if (option === "--verbose") {
            S.compilerLogLevel = "verbose";
        } else {
            console.error(`ERROR: unknown option '${option}', supported options are '--zp-registers', '--classic', '--no-inline', '--zp-pool=START-END', '--zp-pool-param=START-END', '--alloc-report', '--zp-fallback-report', '--quiet' and '--verbose'`);
            usage();
            exit();
        }
    }

    S.compileTarget = Deno.args[0];
    // The zp register backend is the C64 default; --classic is
    // the explicit escape hatch. The VCS has no classic-stack
    // room to spare: there zp is the target, not an option.
    S.zpRegistersEnabled = S.compileTarget === "vcs" || S.compileTarget === "c64"
        ? (zpRegistersChoice ?? true)
        : false;
    if (S.compileTarget === "vcs") S.zpRegistersEnabled = true;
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
    S.targetNumberWidth = target === "freebsd" ? 64 : 16;
    const action = Deno.args[0] === "sim" || Deno.args[0] === "simdebug" ? Deno.args[0] : Deno.args[1];
    const argFilename = Deno.args[0] === "sim" || Deno.args[0] === "simdebug" ? Deno.args[1] : Deno.args[2];

    const basename = argFilename.substring(0, argFilename.lastIndexOf('.')) || argFilename;
    const filename = absoluteFileName(basename + ".cazz");

    if (S.compilerLogLevel !== "quiet") console.log("Cazzillo Lang: ", target);

    S.vocabulary = createVocabulary();
    const source = readFile(filename);
    const program = tokenizeProgram(source, filename, S.vocabulary, Deno.args[0]);
    const astProgram = parse(S.vocabulary, program, filename);
    if (target === "vcs") checkVcsSubset(astProgram, filename);
    optimizeSecondPass(astProgram);
    checkForUnusedCode(astProgram);
    buildLinks(astProgram, undefined);
    analyzeDeadInits(astProgram);
    assignAddressToLocalWords(astProgram, target);
    if (S.allocReportEnabled || (S.zpRegistersEnabled && is6502Target(target))) {
        const analysis = analyzeAllocation(astProgram, target);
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
    const asm = compile(S.vocabulary, astProgram, target);
    if (S.zpFallbackReportEnabled) console.log(zpFallbackReportText());
    if (S.zpAllocationComments.length > 0) asm.unshift(...S.zpAllocationComments);
    if (is6502Target(target)) {
        optimizeAsm(asm, target);
        addIndent(asm);
    }

    await Deno.writeTextFile(basename + ".asm", asm.join("\n"));

    if (is6502Target(target)) {
        const args = target === "vcs"
            ? [basename + ".asm", "-f3", "-o" + basename + ".bin", "-s" + basename + ".sym"]
            : [basename + ".asm", "-o" + basename + ".prg", "-s" + basename + ".sym"];
        await executeShellCommand("dasm", args);

        if (action === "run") {
            await executeShellCommand(target === "vcs" ? "stella" : "x64",
                target === "vcs" ? [basename + ".bin"] : ["-silent", basename + ".prg"]);
        }
        if (S.compilerLogLevel !== "quiet") console.log("Done");
    } else if (target === "freebsd") {
        const args = ["-f", "elf64", "-w-db-empty", basename + ".asm"];
        await executeShellCommand("nasm", args);
        await executeShellCommand("ld", ["-m", "elf_amd64_fbsd", "-o", basename, basename + ".o"]);

        if (action === "run") {            
            await executeShellCommand("./" + basename);
        }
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
    // Zero-page register backend: default on for c64/vcs.
    // Pass false for the classic stack escape hatch.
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
    zpPoolParam?: string[];
    // Allocation analysis (the CLI --alloc-report flag): the
    // report lines come back in the result instead of being
    // printed. The analysis also runs for a classic compile,
    // as in the CLI; with zpRegisters the report shows the
    // actual hot-variable assignment.
    allocReport?: boolean;
    // Zp fallback report (the CLI --zp-fallback-report flag):
    // statement sites the zp dispatch emitted through the
    // classic stack path, by category/file/line. Read-only;
    // the report lines come back in the result.
    zpFallbackReport?: boolean;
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
    diagnostics: CazzilloDiagnostic[];
    // Present only when the allocReport option was set.
    allocReport?: string;
    // Present only when the zpFallbackReport option was set.
    zpFallbackReport?: string;
}

export async function compileCazzillo(options: CompileCazzilloOptions): Promise<CompileCazzilloResult> {
    const target: Target = options.target ?? "c64";
    resetCompilerState();
    S.compileTarget = target;
    S.compilerLogLevel = options.logLevel ?? "normal";
    S.zpRegistersEnabled = target === "vcs" ? true : (options.zpRegisters ?? target === "c64");
    S.zpNoInline = options.noInline ?? false;
    S.allocReportEnabled = options.allocReport ?? false;
    S.zpFallbackReportEnabled = options.zpFallbackReport ?? false;
    configureZpPool(options.zpPool ?? [], options.zpPoolParam ?? []);
    S.targetNumberWidth = target === "freebsd" ? 64 : 16;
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
        optimizeSecondPass(astProgram);
        checkForUnusedCode(astProgram);
        buildLinks(astProgram, undefined);
        analyzeDeadInits(astProgram);
        assignAddressToLocalWords(astProgram, target);
        let allocReport: string | undefined;
        if (S.allocReportEnabled || (S.zpRegistersEnabled && is6502Target(target))) {
            const analysis = analyzeAllocation(astProgram, target);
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
        const asm = compile(S.vocabulary, astProgram, target);
        if (S.zpAllocationComments.length > 0) asm.unshift(...S.zpAllocationComments);
        if (is6502Target(target)) {
            reportProgress({ phase: "optimizing" });
            optimizeAsm(asm, target);
            addIndent(asm);
        }
        return {
            asm: asm.join("\n"), diagnostics: S.hostDiagnostics, allocReport,
            zpFallbackReport: S.zpFallbackReportEnabled
                ? zpFallbackReportText() : undefined,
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
