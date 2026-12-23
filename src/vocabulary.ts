// Instruction definitions: how each word is written
// (position, priority, arity), typed (ins/out) and
// simulated (sim bodies), plus the leaf simulator helpers
// those bodies call (word get/set, print formatting, heap
// and stack access, word provenance metadata). Code
// generation lives in the backends, never here. Imports
// only ./ast.ts; the simulator driver and the parser type
// checker are reached through the callbacks registered by
// the facade, never by importing ../cazz.ts or
// ./parser.ts. See docs/refactor-plan.md, stage 5.

import {
    S, adaptLiteralToByte, areTypesEqual, assertChildNumber, bitwiseOperandTypes, bitwiseOutType,
    bnotOperandType, dumpAst, exit, findSuitableSignature, foreachBinderDef, getAsmSignature,
    getAsmVarName, getFunctionIndex, getReturnTypeOfAWord, getWordDefinition,
    getWordOffsetAndLevel, humanReadableToken, humanReadableType, isABlock, isArrayLikeType,
    isParameter, isRomArrayType, isTypeToken, logError, LONG_MASK, MacroCompileError,
    maskForType, nakedDefinitionOf, numericOperandTypes, parseLiteralBigInt, printIsComposite,
    printModeOf, promoteNumeric, romArrayBytes, sizeOfContext, sizeOfContextWithMetadata,
    sizeOfValueType, tokenToString, typeToStrType, widthForType, wrapByte, wrapForType, wrapLong,
    wrapNumber,
} from "./ast.ts";
import type {
    AST, Context, ForeachInfo, Instruction, Location, MacroExpansionWord, SimEnvironment,
    SimFunction, Token, TokenType,
    ValueType, VarDefinitionSpec, VarDefinitionValue, Vocabulary, WordMetadata, WordSegment,
} from "./ast.ts";

// The simulator driver sim() still lives in the facade
// (cazz.ts) until stage 6 extracts src/sim.ts; one sim
// body here runs a nested program through it. The parser
// type checker is needed by incDecInstruction, whose ins
// desugars a field/element target and type-checks the
// rewritten form. Both are registered once by the facade
// at module load, like the compileNode callbacks of
// stages 3 and 4; unregistered use is a programming
// error.
export type TypeCheckFunction = (token: Token, vocabulary: Vocabulary) => void;

let simImpl: SimFunction | undefined;

export function setSim(fn: SimFunction) {
    simImpl = fn;
}

function simNode(vocabulary: Vocabulary, ast: Token, returnOutput: boolean, simEnvironment?: SimEnvironment, forceExecute?: boolean, debug?: boolean, compileTimeMacro?: boolean, expansionId?: number, macroCallLoc?: Location): MacroExpansionWord[] {
    if (simImpl === undefined) throw new Error("sim not registered");
    return simImpl(vocabulary, ast, returnOutput, simEnvironment, forceExecute, debug, compileTimeMacro, expansionId, macroCallLoc);
}

let typeCheckImpl: TypeCheckFunction | undefined;

export function setTypeCheck(fn: TypeCheckFunction) {
    typeCheckImpl = fn;
}

function typeCheckNode(token: Token, vocabulary: Vocabulary) {
    if (typeCheckImpl === undefined) throw new Error("typeCheck not registered");
    typeCheckImpl(token, vocabulary);
}

// The error word has two forms with different arity, like asm
// has variable arity: error Word String (compile-time, inside
// a macro) and error String (runtime trap). The form is decided
// from the first argument before grouping: a string literal or
// a String value is the runtime form; a word literal, a Word
// value, or an array-of-word element (vals at i, at being
// infix) is the compile-time form. Anything else is a clear
// error: assign the value to a typed variable first.
export function resolveErrorArity(token: Token, next: Token | undefined, following: Token | undefined): number {
    if (next === undefined) {
        logError(token.loc, `'error' expects a String message, or a Word and a String message inside a macro`);
        exit();
    }
    if (next.out === "string") return 1;
    if (next.out instanceof Array && next.out[0] === "word") return 2;
    if (next.type === "literal") {
        if (next.internalValueType === "string") return 1;
        if (next.internalValueType instanceof Array && next.internalValueType[0] === "word") return 2;
    }
    if (next.type === "cast_string" || next.type === "str_join") return 1;
    if (next.type === "cast_word") return 2;
    if (next.type === "word") {
        const varDef = getWordDefinition(next.context, next.txt);
        if (varDef?.type === "value") {
            if (varDef.out === "string") return 1;
            if (varDef.out instanceof Array && varDef.out[0] === "word") return 2;
            if (following?.type === "at" && varDef.out instanceof Array && varDef.out[0] === "array") {
                const element = varDef.out[1];
                if (element instanceof Array && element[0] === "word") return 2;
                if (element === "string") return 1;
            }
        }
        if (varDef?.type === "function") {
            const outs = varDef.signatures.map(signature => signature.out);
            if (outs.every(out => out === "string")) return 1;
            if (outs.every(out => out instanceof Array && out[0] === "word")) return 2;
        }
    }
    logError(token.loc, `cannot tell which form of 'error' this is from '${next.sourceTxt}': use error "message" at runtime, or error word "message" inside a macro (assign the first argument to a typed String or Word variable if it is a complex expression)`);
    exit();
}

function foreachBinderName(token: Token, role: string, vocabulary: Vocabulary): string {
    if (token.type !== "literal" || token.internalValueType === undefined
        || typeof token.internalValueType === "string"
        || token.internalValueType[0] !== "word") {
        logError(token.loc, `foreach expects the ${role} binder as a literal word like 'i', but '${token.sourceTxt}' is not one`);
        exit();
    }
    const name = token.txt;
    if (name !== "_" && Object.values(vocabulary).some(instr => instr.txt === name)) {
        logError(token.loc, `foreach ${role} binder '${name}' is a vocabulary word and cannot be defined`);
        exit();
    }
    return name;
}

function preprocessForeach(ast: AST, vocabulary: Vocabulary) {
    const token = ast[0];
    if (token.foreachInfo !== undefined) return; // idempotent
    if (ast.length < 5) {
        logError(token.loc, `foreach expects an iterable, an index binder, an element binder and a body block: foreach arr 'i' 'v' [ ... ]`);
        exit();
    }
    const iterable = ast[1];
    const indexBinder = ast[2];
    const valueBinder = ast[3];
    const body = ast[4];

    if (body.type !== "block" || body.context === undefined) {
        logError(body.loc, `foreach expects a body block [ ... ] after the binders, but '${body.sourceTxt}' is not a block`);
        exit();
    }
    const indexNameRaw = foreachBinderName(indexBinder, "index", vocabulary);
    const valueName = foreachBinderName(valueBinder, "element", vocabulary);
    if (valueName === "_") {
        logError(valueBinder.loc, `foreach element binder cannot be '_': only the index may be left undefined`);
        exit();
    }
    const indexName = indexNameRaw === "_" ? undefined : indexNameRaw;
    if (indexName !== undefined && indexName === valueName) {
        logError(valueBinder.loc, `foreach index and element binders have the same name '${valueName}'`);
        exit();
    }

    let iterableType: ValueType;
    if (iterable.type === "word") {
        const varDef = getWordDefinition(iterable.context, iterable.txt);
        if (varDef === undefined) {
            logError(iterable.loc, `foreach iterable '${iterable.txt}' is not defined: assign the array or string to a variable first`);
            exit();
        }
        if (varDef.type !== "value") {
            logError(iterable.loc, `foreach iterable '${iterable.txt}' is not a variable: assign the array or string to a variable first`);
            exit();
        }
        iterableType = varDef.internalType;
    } else if (iterable.type === "literal" && iterable.internalValueType === "string") {
        iterableType = "string";
    } else {
        logError(iterable.loc, `foreach iterable must be an array or string variable or a string literal, but '${iterable.sourceTxt}' is not one: assign it to a variable first`);
        exit();
    }
    let elementType: ValueType;
    if (iterableType === "string") {
        elementType = "string";
    } else if (isArrayLikeType(iterableType)) {
        elementType = iterableType[1];
    } else {
        logError(iterable.loc, `foreach iterable '${iterable.txt}' should be an array or a string, it's a ${humanReadableType(iterableType)}`);
        exit();
    }

    const outerContext = token.context;
    if (outerContext === undefined) {
        logError(token.loc, `foreach has no context, compiler error`);
        exit();
    }
    const bodyContext = body.context;
    for (const name of [indexName, valueName]) {
        if (name !== undefined && bodyContext.varsDefinition[name] !== undefined) {
            logError(token.loc, `foreach binder '${name}' is already defined in the body context, compiler error`);
            exit();
        }
    }

    let site = S.foreachSiteIndex++;
    while (getWordDefinition(outerContext, `__foreach_cursor_${site}`) !== undefined
        || getWordDefinition(outerContext, `__foreach_end_${site}`) !== undefined
        || getWordDefinition(outerContext, `__foreach_index_${site}`) !== undefined
        || getWordDefinition(outerContext, `__foreach_started_${site}`) !== undefined) {
        site = S.foreachSiteIndex++;
    }
    const info: ForeachInfo = {
        iterableType,
        elementType,
        indexName,
        valueName,
        cursorName: `__foreach_cursor_${site}`,
        endName: `__foreach_end_${site}`,
        hiddenIndexName: `__foreach_index_${site}`,
        startedName: `__foreach_started_${site}`,
    };

    const syntheticDef = (type: ValueType, defToken: Token, global: boolean,
        simOnly = false): VarDefinitionValue => ({
        type: "value",
        priority: 15,
        reference: [],
        simOnly,
        global,
        token: defToken,
        internalType: type,
        out: type,
        address: -1,
    });

    // Hidden scan state in the enclosing context. The def token
    // is a foreach token carrying the hidden name, which
    // checkForUnusedCode uses to exempt these from
    // unused-definition removal (no source word ever references
    // them) and the prog codegen uses for the DS label of global
    // slots.
    const outerGlobal = outerContext.parent === undefined;
    // A foreach over a rom-array compiles to the lean scan
    // in compileForeachRom, which needs only the hidden
    // index in RAM: cursor/end/started are simulator state
    // there, and claiming absolute slots for them would
    // exhaust the VCS 128-byte RAM on their own. A body
    // containing return keeps the classic scan (the lean
    // non-static form snapshots the pair on the hardware
    // stack, which a return would unbalance), so it keeps
    // the hidden slots too.
    const bodyHasReturn = (t: Token): boolean =>
        t.type === "return"
        || (t.type !== "ref_block" && t.type !== "word_block"
            && t.childs.some(bodyHasReturn));
    const leanRom = isRomArrayType(iterableType) && !bodyHasReturn(body);
    const hiddenDef = (name: string, type: ValueType, simOnly = false) => {
        const defToken: Token = { ...token, txt: name, sourceTxt: name, childs: [] };
        outerContext.varsDefinition[name] = syntheticDef(type, defToken, outerGlobal, simOnly);
    };
    hiddenDef(info.cursorName, "addr", leanRom);
    hiddenDef(info.endName, "addr", leanRom);
    // On the VCS even the hidden index claims no RAM slot:
    // the scan state lives on the hardware stack instead
    // (see compileForeachRom). Other targets keep the index
    // in RAM, where slots are not scarce.
    hiddenDef(info.hiddenIndexName, "number",
        leanRom && S.compileTarget === "vcs");
    hiddenDef(info.startedName, "bool", leanRom);

    // Binder definitions in the body context. The def token is a
    // synthetic lit_word living in the body context, so declaring
    // the same name again inside the body is a redefinition error,
    // while a nested block may still shadow it.
    const binderDef = (binder: Token, name: string, type: ValueType) => {
        const defToken: Token = {
            ...binder,
            type: "lit_word",
            txt: name,
            sourceTxt: "'" + name,
            context: bodyContext,
            childs: [],
            ins: undefined,
            out: type,
            expectedArity: 1,
            expectedArityOut: 0,
        };
        bodyContext.varsDefinition[name] = syntheticDef(type, defToken, false);
    };
    if (indexName !== undefined) binderDef(indexBinder, indexName, "number");
    binderDef(valueBinder, valueName, elementType);

    token.foreachInfo = info;
}

// Simulator access to the hidden foreach state. The state lives
// in the enclosing context, which stays reserved for the whole
// loop activation; the body context is reserved and released
// every iteration, so it cannot hold the cursor. When the
// enclosing context is the global one the slots are heap numbers
// in simEnv.vars, like other globals; otherwise they are
// ctxStack slots of the enclosing context, which is the top
// context whenever the foreach token itself executes.
function foreachSimHiddenGet(simEnv: SimEnvironment, token: Token, name: string,
    fromContext: Context = token.context!, levelToSkip = 0): number {
    const context = token.context!;
    if (context.parent === undefined) {
        const addr = simEnv.vars["V_" + name];
        return addr === undefined ? 0 : readNumberFromHeap(simEnv, addr);
    }
    const { offset } = getWordOffsetAndLevel(token, name, "sim");
    const index = simGetIndexFromOffsetAndLevel(simEnv, fromContext, offset, levelToSkip);
    return simEnv.ctxStack[index] ?? 0;
}

function foreachSimHiddenSet(simEnv: SimEnvironment, token: Token, name: string, value: number) {
    const context = token.context!;
    if (context.parent === undefined) {
        simEnv.vars["V_" + name] = storeNumberOnHeap(simEnv, value, simEnv.vars["V_" + name]);
        return;
    }
    const { offset } = getWordOffsetAndLevel(token, name, "sim");
    const index = simGetIndexFromOffsetAndLevel(simEnv, context, offset, 0);
    simEnv.ctxStack[index] = value;
}

function foreachSimElementSize(token: Token, info: ForeachInfo): number {
    if (info.iterableType === "string") return 1;
    return sizeOfValueType(token.context!, info.elementType, "sim", true, 1) * 8;
}

// Called from the body block simPrelude, after the body context
// has been reserved: write the current index and a copy of the
// current element into the binder slots, for the binders that
// survived unused-code removal.
function foreachSimWriteBinders(simEnv: SimEnvironment, token: Token) {
    const info = token.foreachInfo!;
    const body = token.childs[3];
    const slotIndex = (name: string) => {
        const { offset } = getWordOffsetAndLevel(body, name, "sim");
        return simGetIndexFromOffsetAndLevel(simEnv, body.context!, offset, 0);
    };
    // The body context is on top of ctxStack here; the hidden
    // state is one static level up, in the enclosing context.
    const hiddenGet = (name: string) =>
        foreachSimHiddenGet(simEnv, token, name, body.context!, 1);
    if (foreachBinderDef(token, info.indexName) !== undefined) {
        simEnv.dataStack.push(hiddenGet(info.hiddenIndexName));
        simSetWordLocal(simEnv, "number", slotIndex(info.indexName!));
    }
    if (foreachBinderDef(token, info.valueName) !== undefined) {
        const cursor = hiddenGet(info.cursorName);
        if (info.iterableType === "string") {
            const newAddr = storeStringOnHeap(simEnv, String.fromCharCode(simEnv.memory[cursor]));
            simEnv.dataStack.push(1);
            simEnv.dataStack.push(newAddr);
            simSetWordLocal(simEnv, "string", slotIndex(info.valueName));
        } else {
            simEnv.dataStack.push(cursor);
            simGetWordPointedByTOS(simEnv, info.elementType, 0);
            simSetWordLocal(simEnv, info.elementType, slotIndex(info.valueName));
        }
    }
}

function getValueDefinition(token: Token): VarDefinitionValue {

    const valueDef = getWordDefinition(token.context, token.txt);
    if (valueDef === undefined) {
        logError(token.loc, `can't find variable definition for '${token.txt}', compiler error`);
        exit();
    }
    if (valueDef?.type === "function" || valueDef?.type === "struct") {
        logError(token.loc, `the word '${token.txt}' should refer to a value not a function or a struct`);
        exit();
    }
    return valueDef;
}

function simSetWordPointedByTOS(simEnv: SimEnvironment, varType: ValueType, offset: number) {

    switch (varType) {
        case "number":
        case "byte":
        case "long":
        case "addr":
        case "bool": {
            const value = wrapForType(varType, stackPop(simEnv));
            const address = stackPop(simEnv) + offset;
            storeNumberOnHeap(simEnv, value, address);
        } break;

        case "string":
            const value = stackPop(simEnv);
            const lenght = stackPop(simEnv);
            const address = stackPop(simEnv) + offset;
            storeNumberOnHeap(simEnv, value, address);
            storeNumberOnHeap(simEnv, lenght, address + 8);
            break;
        case "record":
        case "void":
            logError(simEnv.pc!.loc, `'${simEnv.pc!.txt}' cannot set word which address is on TOS since its type is '${humanReadableType(varType)}'`);
            exit();
        default:
            if (isArrayLikeType(varType)) {
                const value = stackPop(simEnv);
                const lenght = stackPop(simEnv);
                const address = stackPop(simEnv) + offset;
                storeNumberOnHeap(simEnv, value, address);
                storeNumberOnHeap(simEnv, lenght, address + 8);
            } else if (varType[0] === "word") {
                const value = stackPop(simEnv);
                const lenght = stackPop(simEnv);
                const address = stackPop(simEnv) + offset;
                storeNumberOnHeap(simEnv, value, address);
                storeNumberOnHeap(simEnv, lenght, address + 8);
            } else {
                const value = stackPop(simEnv);
                const address = stackPop(simEnv) + offset;
                storeNumberOnHeap(simEnv, value, address);
            }
    }
}

function simGetWordPointedByTOS(simEnv: SimEnvironment, varType: ValueType, offset: number) {
    switch (varType) {
        case "number":
        case "bool":
        case "byte":
        case "long":
        case "addr": {
            const address = stackPop(simEnv) + offset;
            simEnv.dataStack.push(wrapForType(varType, readNumberFromHeap(simEnv, address)));
        } break;
        case "string": {
            const address = stackPop(simEnv) + offset;
            simEnv.dataStack.push(readNumberFromHeap(simEnv, address + 8));
            simEnv.dataStack.push(readNumberFromHeap(simEnv, address));
        } break;
        case "record":
        case "void":
            logError(simEnv.pc!.loc, `'${simEnv.pc!.txt}' cannot get word which address is on TOS since its type is '${humanReadableType(varType)}'`);
            exit();
        default:
            if (isArrayLikeType(varType)) {
                const address = stackPop(simEnv) + offset;
                simEnv.dataStack.push(readNumberFromHeap(simEnv, address + 8));
                simEnv.dataStack.push(readNumberFromHeap(simEnv, address));
            } else if (varType[0] === "word") {
                const address = stackPop(simEnv) + offset;
                simEnv.dataStack.push(readNumberFromHeap(simEnv, address + 8));
                simEnv.dataStack.push(readNumberFromHeap(simEnv, address));
            } else {
                const address = stackPop(simEnv) + offset;
                simEnv.dataStack.push(readNumberFromHeap(simEnv, address));
            }
    }
}

function simSetWordGlobal(simEnv: SimEnvironment, varType: ValueType, varName: string) {
    switch (varType) {
        case "number":
        case "byte":
        case "long":
        case "bool":
        case "addr": {
            simEnv.vars[varName] = storeNumberOnHeap(simEnv, wrapForType(varType, stackPop(simEnv)), simEnv.vars[varName]);
            return;
        }
        case "string": {
            if (simEnv.vars[varName] === undefined) {
                simEnv.vars[varName] = storeNumberOnHeap(simEnv, stackPop(simEnv), undefined);
                storeNumberOnHeap(simEnv, stackPop(simEnv), undefined);
            } else {
                storeNumberOnHeap(simEnv, stackPop(simEnv), simEnv.vars[varName]);
                storeNumberOnHeap(simEnv, stackPop(simEnv), simEnv.vars[varName] + 8);
            }
            return;
        }
        case "record":
        case "void":
            return;
        default:
            if (isArrayLikeType(varType)) {
                if (simEnv.vars[varName] === undefined) {
                    simEnv.vars[varName] = storeNumberOnHeap(simEnv, stackPop(simEnv), undefined);
                    storeNumberOnHeap(simEnv, stackPop(simEnv), undefined);
                } else {
                    storeNumberOnHeap(simEnv, stackPop(simEnv), simEnv.vars[varName]);
                    storeNumberOnHeap(simEnv, stackPop(simEnv), simEnv.vars[varName] + 8);
                }
            } else if (varType[0] === "word") {
                if (simEnv.vars[varName] === undefined) {
                    simEnv.vars[varName] = storeNumberOnHeap(simEnv, stackPop(simEnv), undefined);
                    storeNumberOnHeap(simEnv, stackPop(simEnv), undefined);
                } else {
                    storeNumberOnHeap(simEnv, stackPop(simEnv), simEnv.vars[varName]);
                    storeNumberOnHeap(simEnv, stackPop(simEnv), simEnv.vars[varName] + 8);
                }

            } else {
                simEnv.vars[varName] = storeNumberOnHeap(simEnv, stackPop(simEnv), simEnv.vars[varName]);
            }
            return;
    }
}

function simSetWordLocal(simEnv: SimEnvironment, varType: ValueType, indexInStack: number) {
    switch (varType) {
        case "number":
        case "bool":
        case "byte":
        case "long":
        case "addr":
            const valueToStore = wrapForType(varType, stackPop(simEnv));
            simEnv.ctxStack[indexInStack] = valueToStore;
            return;
        case "string":
            const address = stackPop(simEnv);
            const lenght = stackPop(simEnv);
            simEnv.ctxStack[indexInStack] = address;
            simEnv.ctxStack[indexInStack - 1] = lenght;
            return;
        case "record":
        case "void":
            return;
        default:
            if (isArrayLikeType(varType)) {
                const address = stackPop(simEnv);
                const lenght = stackPop(simEnv);
                simEnv.ctxStack[indexInStack] = address;
                simEnv.ctxStack[indexInStack - 1] = lenght;
            } else if (varType[0] === "word") {
                const address = stackPop(simEnv);
                const lenght = stackPop(simEnv);
                simEnv.ctxStack[indexInStack] = address;
                simEnv.ctxStack[indexInStack - 1] = lenght;

            } else {
                // struct or address
                const valueToStore = stackPop(simEnv);
                simEnv.ctxStack[indexInStack] = valueToStore;
            }
            return;
    }
}

function simGetWordGlobal(simEnv: SimEnvironment, token: Token, varType: ValueType, varName: string) {

    switch (varType) {
        case "number":
        case "bool":
        case "byte":
        case "long":
        case "addr": {
            const addr = simEnv.vars[varName];
            if (addr === undefined) {
                logError(token.loc, `'${token.txt}' vars is undefined`);
                exit();
            }
            simEnv.dataStack.push(readNumberFromHeap(simEnv, addr));
        } break;

        case "string": {
            const addr = simEnv.vars[varName];
            if (addr === undefined) {
                logError(token.loc, `'${token.txt}' vars is undefined`);
                exit();
            }
            simEnv.dataStack.push(readNumberFromHeap(simEnv, addr + 8));
            simEnv.dataStack.push(readNumberFromHeap(simEnv, addr));
        } break;

        case "void":
        case "record":
            logError(token.loc, `cannot sim retrieve value for '${token.txt}' of '${humanReadableType(varType)}' type`);
            exit();
        default:
            if (isArrayLikeType(varType)) {
                const addr = simEnv.vars[varName];
                if (addr === undefined) {
                    logError(token.loc, `'${token.txt}' vars is undefined`);
                    exit();
                }
                simEnv.dataStack.push(readNumberFromHeap(simEnv, addr + 8));
                simEnv.dataStack.push(readNumberFromHeap(simEnv, addr));
            } else if (varType[0] === "word") {
                const addr = simEnv.vars[varName];
                if (addr === undefined) {
                    logError(token.loc, `'${token.txt}' vars is undefined`);
                    exit();
                }
                simEnv.dataStack.push(readNumberFromHeap(simEnv, addr + 8));
                simEnv.dataStack.push(readNumberFromHeap(simEnv, addr));
            } else {
                const addr = simEnv.vars[varName];
                if (addr === undefined) {
                    logError(token.loc, `'${token.txt}' vars is undefined`);
                    exit();
                }
                simEnv.dataStack.push(readNumberFromHeap(simEnv, addr));
            }
    }
}

function simGetWordLocal(simEnv: SimEnvironment, token: Token, varType: ValueType, indexInStack: number) {

    switch (varType) {
        case "number":
        case "bool":
        case "byte":
        case "long":
        case "addr":
            const valueToPush = simEnv.ctxStack.at(indexInStack);
            if (valueToPush === undefined) {
                logError(token.loc, `'${token.txt}' value in the context stack at position ${indexInStack} is undefined`);
                exit();
            }
            simEnv.dataStack.push(valueToPush);
            return;
        case "string":
            const address = simEnv.ctxStack.at(indexInStack);
            if (address === undefined) {
                logError(token.loc, `'${token.txt}' ${varType} address in the context stack at position ${indexInStack} is undefined`);
                exit();
            }
            const lenght = simEnv.ctxStack.at(indexInStack - 1);
            if (lenght === undefined) {
                logError(token.loc, `'${token.txt}' ${varType} lenght in the context stack at position ${indexInStack - 1} is undefined`);
                exit();
            }
            simEnv.dataStack.push(lenght);
            simEnv.dataStack.push(address);
            return;

        case "record":
        case "void":
            logError(token.loc, `cannot get '${token.txt}' value of type ${humanReadableType(varType)}`);
            exit();

        default:
            if (isArrayLikeType(varType)) {
                const address = simEnv.ctxStack.at(indexInStack);
                if (address === undefined) {
                    logError(token.loc, `'${token.txt}' ${varType} address in the context stack at position ${indexInStack} is undefined`);
                    exit();
                }
                const lenght = simEnv.ctxStack.at(indexInStack - 1);
                if (lenght === undefined) {
                    logError(token.loc, `'${token.txt}' ${varType} lenght in the context stack at position ${indexInStack - 1} is undefined`);
                    exit();
                }
                simEnv.dataStack.push(lenght);
                simEnv.dataStack.push(address);
            } else if (varType[0] === "word") {
                const address = simEnv.ctxStack.at(indexInStack);
                if (address === undefined) {
                    logError(token.loc, `'${token.txt}' ${varType} address in the context stack at position ${indexInStack} is undefined`);
                    exit();
                }
                const lenght = simEnv.ctxStack.at(indexInStack - 1);
                if (lenght === undefined) {
                    logError(token.loc, `'${token.txt}' ${varType} lenght in the context stack at position ${indexInStack - 1} is undefined`);
                    exit();
                }
                simEnv.dataStack.push(lenght);
                simEnv.dataStack.push(address);
                return;
            } else {
                const valueToPush = simEnv.ctxStack.at(indexInStack);
                if (valueToPush === undefined) {
                    logError(token.loc, `'${token.txt}' value in the context stack at position ${indexInStack} is undefined`);
                    exit();
                }
                simEnv.dataStack.push(valueToPush);
            }
            return;
    }

}

export function getVarNamesInText(txt: string): Array<string> {
    const reFindVar = /{(.+?)}/gm;
    const ret = [];
    let findVarName;
    while ((findVarName = reFindVar.exec(txt)) !== null) {
        ret.push(findVarName[1]);
    }
    return ret;
}

// Value of one {name} interpolation inside a template token,
// with provenance. Array Word and Word values keep the
// metadata of their elements (segments flattened with
// offsets); scalar and string values are synthetic at the
// macro call site. Returns undefined when the name is not
// defined in the macro context: the interpolation then stays
// literal, which is how a macro generating another macro
// writes the inner macro's {e}.
function simGetInterpolationValue(simEnv: SimEnvironment, token: Token, context: Context, varName: string): { text: string, metadata: WordMetadata, segments: WordSegment[] } | undefined {
    const varDef = getWordDefinition(context, varName);
    if (varDef === undefined) return undefined;
    const varType = varDef.internalType;
    const synthetic = syntheticWordMetadata(simEnv, token);
    const plain = (text: string) => {
        const segments = [{ start: 0, end: text.length, metadata: synthetic }];
        return { text, metadata: { ...synthetic, segments }, segments };
    };

    // Read the variable slot: pair types (string, word, array)
    // travel as address+length, scalars as one number.
    let pair: [number, number] | undefined;
    let scalar: number | undefined;
    if (varDef.global) {
        const addr = simEnv.vars[varName];
        if (addr === undefined) {
            logError(token.loc, `'${token.txt}' vars is undefined`);
            exit();
        }
        if (varType === "string" || (varType instanceof Array && (varType[0] === "word" || isArrayLikeType(varType)))) {
            pair = [readNumberFromHeap(simEnv, addr), readNumberFromHeap(simEnv, addr + 8)];
        } else {
            scalar = readNumberFromHeap(simEnv, addr);
        }
    } else {
        const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, "sim");
        const addressInStack = simGetIndexFromOffsetAndLevel(simEnv, token.context!, offset, levelToSkip);
        if (varType === "string" || (varType instanceof Array && (varType[0] === "word" || isArrayLikeType(varType)))) {
            const address = simEnv.ctxStack.at(addressInStack);
            const length = simEnv.ctxStack.at(addressInStack - 1);
            if (address === undefined || length === undefined) {
                logError(token.loc, `'${token.txt}' value in the context stack at position ${addressInStack} is undefined`);
                exit();
            }
            pair = [address, length];
        } else {
            scalar = simEnv.ctxStack.at(addressInStack);
            if (scalar === undefined) {
                logError(token.loc, `'${token.txt}' value in the context stack at position ${addressInStack} is undefined`);
                exit();
            }
        }
    }

    if (varType === "long") {
        // A Long interpolates as its !l form, so the
        // expansion re-tokenizes to a Long literal even
        // past the Number range.
        return plain(String(scalar) + " !l");
    }
    if (varType === "number" || varType === "bool" || varType === "byte" || varType === "addr") {
        return plain(varType === "bool" ? (scalar === 0 ? "false" : "true") : String(scalar));
    }
    if (varType === "void" || varType === "record" || varType === "never") {
        logError(token.loc, `cannot sim retrieve value for '${token.txt}' of '${humanReadableType(varType)}' type`);
        exit();
    }
    if (varType === "string") {
        return plain(readStringFromHeap(simEnv, pair![0], pair![1]));
    }
    if (varType instanceof Array && varType[0] === "word") {
        const [addr, len] = pair!;
        const text = readStringFromHeap(simEnv, addr, len);
        const metadata = lookupWordMetadata(simEnv, addr, len) ?? synthetic;
        const segments = metadata.segments
            ? metadata.segments.map(seg => ({ ...seg }))
            : [{ start: 0, end: text.length, metadata }];
        return { text, metadata: { ...metadata, segments }, segments };
    }
    if (varType instanceof Array && isArrayLikeType(varType)) {
        const elemType = varType[1];
        if (elemType !== "string" && !(elemType instanceof Array && elemType[0] === "word")) {
            return plain("[ARRAY...]");
        }
        const [arrAddress, arrLen] = pair!;
        let text = "";
        const segments: WordSegment[] = [];
        for (let i = 0; i < arrLen; i++) {
            const elemAddr = readNumberFromHeap(simEnv, arrAddress + i * 16);
            const elemLen = readNumberFromHeap(simEnv, arrAddress + i * 16 + 8);
            const elemText = readStringFromHeap(simEnv, elemAddr, elemLen);
            if (i > 0) text += " ";
            const offset = text.length;
            const elemMetadata = lookupWordMetadata(simEnv, elemAddr, elemLen) ?? synthetic;
            if (elemMetadata.segments) {
                for (const seg of elemMetadata.segments) {
                    segments.push({ start: offset + seg.start, end: offset + seg.end, metadata: seg.metadata });
                }
            } else {
                segments.push({ start: offset, end: offset + elemText.length, metadata: elemMetadata });
            }
            text += elemText;
        }
        return { text, metadata: { ...synthetic, segments }, segments };
    }
    return plain(String(scalar));
}

function simGetWordValue(simEnv: SimEnvironment, token: Token, context: Context): string {
    let tokenText = token.txt;
    for (const varName of getVarNamesInText(tokenText)) {
        const value = simGetInterpolationValue(simEnv, token, context, varName);
        if (value === undefined) return token.sourceTxt;
        tokenText = tokenText.replace("{" + varName + "}", value.text);
    }
    if (token.type === "lit_word") {
        tokenText = "'" + tokenText;
    } else if (token.type === "set_word") {
        tokenText = tokenText + ":";
    } else if (token.type === "literal") {
        if (token.internalValueType instanceof Array && token.internalValueType[0] === "word") {
            tokenText = "'" + tokenText + "'";
        } else if (token.internalValueType === "string") {
            tokenText = '"' + tokenText + '"';
        }
    }
    return tokenText;
}

// Materialise one template token as a word value with
// provenance segments (metadata design step 2). The text is
// exactly what the old textual interpolation produced, and
// one template token still becomes one array element; the
// segments only remember where each character range came
// from: template chunks keep the macro definition location,
// spliced captured elements keep their source locations, a
// single interpolation surrounded by punctuation ('{var},
// '{v}', "{n}") inherits the interpolated provenance.
function materializeTemplateToken(simEnv: SimEnvironment, token: Token, context: Context): { text: string, metadata: WordMetadata } {
    const joinParts = (parts: { text: string, metadata: WordMetadata }[], separator: string) => {
        let text = "";
        const segments: WordSegment[] = [];
        parts.forEach((part, i) => {
            if (i > 0) text += separator;
            const offset = text.length;
            if (part.metadata.segments) {
                for (const seg of part.metadata.segments) {
                    segments.push({ start: offset + seg.start, end: offset + seg.end, metadata: seg.metadata });
                }
            } else if (part.text.length > 0) {
                segments.push({ start: offset, end: offset + part.text.length, metadata: part.metadata });
            }
            text += part.text;
        });
        return { text, segments };
    };
    const born = bornWordMetadata(simEnv, token);
    const literalPart = (text: string) => ({ text, metadata: born });

    // A group node inside a template (a splice inside quoted
    // code for a generated macro) materialises as its childs
    // joined by spaces, keeping their provenance segments and
    // the group boundary.
    if (token.type === "group") {
        const joined = joinParts(token.childs.map(child => materializeTemplateToken(simEnv, child, context)), " ");
        const groupId = token.metadata?.groupId ?? ++S.macroGroupIndex;
        const segments = joined.segments.map(seg => ({
            ...seg,
            metadata: { ...seg.metadata, groupId: seg.metadata.groupId ?? groupId },
        }));
        return { text: joined.text, metadata: { ...born, segments, groupId } };
    }

    if (isABlock(token)) {
        if (token.type === "prog") {
            const joined = joinParts(token.childs.map(child => materializeTemplateToken(simEnv, child, context)), " ");
            return { text: joined.text, metadata: { ...born, segments: joined.segments } };
        }
        const prefix = token.type === "ref_block" ? ":[" : token.type === "word_block" ? "'[" : "[";
        // tokenToString puts no space after the prefix or
        // before the closing bracket; rebuild exactly.
        const inner = joinParts(token.childs.map(child => materializeTemplateToken(simEnv, child, context)), " ");
        const segments: WordSegment[] = [
            { start: 0, end: prefix.length, metadata: born },
            ...inner.segments.map(seg => ({ start: seg.start + prefix.length, end: seg.end + prefix.length, metadata: seg.metadata })),
            { start: prefix.length + inner.text.length, end: prefix.length + inner.text.length + 1, metadata: born },
        ];
        return { text: prefix + inner.text + "]", metadata: { ...born, segments } };
    }
    if (token.childs.length > 0) {
        const childParts = token.childs.map(child => materializeTemplateToken(simEnv, child, context));
        let parts: { text: string, metadata: WordMetadata }[];
        if (token.type === "asm" && token.asmOut !== undefined && token.asmOut !== "void") {
            // As in tokenToString: the consumed result
            // type goes back into the materialised text.
            parts = [literalPart("asm " + typeToStrType(token.asmOut)), ...childParts];
        } else if (token.position === "prefix") {
            parts = [literalPart(token.sourceTxt), ...childParts];
        } else if (token.position === "infix") {
            parts = [childParts[0], literalPart(token.sourceTxt), ...childParts.slice(1)];
        } else if (token.position === "postfix") {
            parts = [...childParts, literalPart(token.sourceTxt)];
        } else {
            logError(token.loc, `'${token.txt}' Cannot determine the instruction position`);
            exit();
        }
        const joined = joinParts(parts, " ");
        return { text: joined.text, metadata: { ...born, segments: joined.segments } };
    }

    const varNames = getVarNamesInText(token.txt);
    if (varNames.length === 0) {
        const text = tokenToString(token);
        return { text, metadata: { ...born, segments: [{ start: 0, end: text.length, metadata: born }] } };
    }
    const values = varNames.map(varName => simGetInterpolationValue(simEnv, token, context, varName));
    if (values.some(value => value === undefined)) {
        // Undefined interpolation stays literal (inner macro
        // template): template provenance, definition loc.
        const text = token.sourceTxt;
        return { text, metadata: { ...born, segments: [{ start: 0, end: text.length, metadata: born }] } };
    }
    let prefix = "";
    let suffix = "";
    if (token.type === "lit_word") prefix = "'";
    else if (token.type === "set_word") suffix = ":";
    else if (token.type === "literal" && token.internalValueType instanceof Array && token.internalValueType[0] === "word") { prefix = "'"; suffix = "'"; }
    else if (token.type === "literal" && token.internalValueType === "string") { prefix = '"'; suffix = '"'; }

    // Split token.txt around the {name} placeholders.
    const chunks: { text: string, metadata: WordMetadata, segments?: WordSegment[] }[] = [];
    let rest = token.txt;
    varNames.forEach((varName, i) => {
        const placeholder = "{" + varName + "}";
        const at = rest.indexOf(placeholder);
        if (at > 0) chunks.push({ text: rest.substring(0, at), metadata: born });
        chunks.push(values[i]!);
        rest = rest.substring(at + placeholder.length);
    });
    if (rest.length > 0) chunks.push({ text: rest, metadata: born });

    const joined = joinParts([
        ...(prefix ? [literalPart(prefix)] : []),
        ...chunks,
        ...(suffix ? [literalPart(suffix)] : []),
    ], "");
    // One interpolation and only punctuation around it: the
    // element inherits the interpolated provenance ('{var}
    // is a definition of the caller's binder, source origin).
    const onlyPunctuation = chunks.every(chunk =>
        values.includes(chunk as never) || /^[^A-Za-z0-9_]*$/.test(chunk.text));
    let metadata = varNames.length === 1 && onlyPunctuation
        ? { ...values[0]!.metadata, segments: joined.segments }
        : { ...syntheticWordMetadata(simEnv, token), segments: joined.segments };
    // Structural splice (step 4): a template token that is
    // exactly {name}, where name holds an array Word or a
    // Word, splices its elements with a common groupId.
    // Element count and text are unchanged (one template
    // token still materialises as one array element, so
    // template length/at observability is exactly as in
    // step 2); the group boundary is carried by the segment
    // metadata and becomes a transparent group node in the
    // expansion output. Embedded interpolation ('{var},
    // x{name}) and scalar/string splices stay textual.
    const exactSplice = token.type === "word" && varNames.length === 1
        && token.txt === "{" + varNames[0] + "}";
    if (exactSplice) {
        const varDef = getWordDefinition(context, varNames[0]);
        const varType = varDef?.internalType;
        // Only an array Word splice gets a group: a Word
        // splice is one name in the normal case and must stay
        // a plain word token for syntactic positions
        // (inc {var}, foreach {arr}); a multi-token Word
        // value spliced this way regroups as before.
        const isWordOrArray = varType instanceof Array
            && isArrayLikeType(varType) && varType[1] instanceof Array && varType[1][0] === "word";
        if (isWordOrArray) {
            const groupId = ++S.macroGroupIndex;
            const segments = joined.segments.map(seg => ({
                ...seg,
                metadata: { ...seg.metadata, groupId },
            }));
            metadata = { ...metadata, segments, groupId };
        }
    }
    return { text: joined.text, metadata };
}

// Recursive print formatting, shared semantics on every
// target: modes 0/1 compact on one line (prin, with or
// without struct labels), modes 2/3 vertical (print, with
// or without labels, final newline). Scalars and arrays of
// scalars are identical in every mode except the final
// newline; a struct is [X 1 Y 2] compact and labelled
// field lines vertical; an array of structs is
// [[X 1 Y 2] [X 3 Y 4]] compact and blank-line separated
// blocks vertical; nested structs and array fields indent
// by two spaces per level. Field labels print uppercase on
// every target: lowercase codes are graphics, not letters,
// in the C64 PETSCII uppercase charset, and one spelling
// keeps simulator and target output identical. Strings
// print raw, Bool as Y/N, exactly as the scalar print
// always did.
type PrintRep =
    | { kind: "scalar", value: number }
    | { kind: "pair", addr: number, len: number }
    | { kind: "record", addr: number };

function simPrintRepFromStack(simEnv: SimEnvironment, type: ValueType): PrintRep {
    if (type === "string" || (type instanceof Array && (isArrayLikeType(type) || type[0] === "word"))) {
        const addr = stackPop(simEnv);
        const len = stackPop(simEnv);
        return { kind: "pair", addr, len };
    }
    if (type instanceof Array && type[0] === "usertype") {
        return { kind: "record", addr: stackPop(simEnv) };
    }
    return { kind: "scalar", value: stackPop(simEnv) };
}

function simPrintRepFromSlot(simEnv: SimEnvironment, type: ValueType, slot: number): PrintRep {
    if (type === "string" || (type instanceof Array && (isArrayLikeType(type) || type[0] === "word"))) {
        return {
            kind: "pair",
            addr: readNumberFromHeap(simEnv, slot),
            len: readNumberFromHeap(simEnv, slot + 8),
        };
    }
    if (type instanceof Array && type[0] === "usertype") {
        return { kind: "record", addr: readNumberFromHeap(simEnv, slot) };
    }
    return { kind: "scalar", value: readNumberFromHeap(simEnv, slot) };
}

function simFormatPrintValue(
    simEnv: SimEnvironment, context: Context, type: ValueType,
    rep: PrintRep, mode: number, indent: number,
): string {
    const labels = mode === 0 || mode === 2;
    const vertical = mode >= 2;
    const pad = "  ".repeat(indent);
    if (type === "bool") return rep.kind === "scalar" && rep.value !== 0 ? "Y" : "N";
    if (type === "string" || (type instanceof Array && type[0] === "word")) {
        return rep.kind === "pair" ? readStringFromHeap(simEnv, rep.addr, rep.len) : "";
    }
    if (isArrayLikeType(type)) {
        if (rep.kind !== "pair") return "[]";
        const elemType = type[1];
        const elemSize = sizeOfValueType(context, elemType, "sim", true, 1) * 8;
        const items: string[] = [];
        for (let i = 0; i < rep.len; i++) {
            const elemRep = simPrintRepFromSlot(simEnv, elemType, rep.addr + i * elemSize);
            items.push(simFormatPrintValue(simEnv, context, elemType, elemRep, mode, indent));
        }
        if (!vertical || !printIsComposite(elemType)) {
            return "[" + items.join(" ") + "]";
        }
        const separator = elemType instanceof Array && elemType[0] === "usertype" ? "\n\n" : "\n";
        return items.join(separator);
    }
    if (type instanceof Array && type[0] === "usertype") {
        const structDef = getWordDefinition(context, type[1]);
        if (structDef === undefined || structDef.type !== "struct") {
            logError(context.element?.loc ?? { row: 1, col: 1, filename: "" },
                `cannot find struct definition '${type[1]}' for printing`);
            exit();
        }
        if (rep.kind !== "record") return "[]";
        const fields: { name: string, type: ValueType, text: string, composite: boolean }[] = [];
        let offset = 0;
        for (const element of structDef.elements) {
            const fieldType = element.def.out ?? element.type;
            const fieldRep = simPrintRepFromSlot(simEnv, fieldType, rep.addr + offset * 8);
            fields.push({
                name: element.name.toUpperCase(),
                type: fieldType,
                text: simFormatPrintValue(simEnv, context, fieldType, fieldRep, mode, indent + 1),
                composite: printIsComposite(fieldType),
            });
            offset += sizeOfValueType(context, element.type, "sim", true, 1);
        }
        if (!vertical) {
            return "[" + fields.map(f => labels ? `${f.name} ${f.text}` : f.text).join(" ") + "]";
        }
        return fields.map(f => {
            if (!f.composite) return pad + (labels ? `${f.name}: ` : "") + f.text;
            return labels ? `${pad}${f.name}:\n${f.text}` : f.text;
        }).join("\n");
    }
    return rep.kind === "scalar" ? String(rep.value) : "";
}

function simPrintValue(simEnv: SimEnvironment, token: Token, type: ValueType, mode: number) {
    const rep = simPrintRepFromStack(simEnv, type);
    const text = simFormatPrintValue(simEnv, token.context!, type, rep, mode, 0);
    for (let i = 0; i < text.length; i++) emit(simEnv, text.charCodeAt(i));
    if (mode >= 2) emit(simEnv, 10);
}

function simGetAddressOfStaticContext(simEnv: SimEnvironment, caller: Token, callee: Token): number {

    const callerLevel = caller.context?.level!;
    const calleeLevel = callee.context?.level! - 1;

    if (calleeLevel === undefined || callerLevel === undefined) {
        logError(caller.loc, `Cannot find levels in context: caller level ${callerLevel}, callee level ${calleeLevel}`);
        exit();
    }
    if (callerLevel < calleeLevel) {
        logError(caller.loc, `caller context level could not be lesser than callee context level: caller level ${callerLevel}, callee level ${calleeLevel}`);
        exit();
    }

    let levelsToClimb = callerLevel - calleeLevel;
    let currentContext: Context | undefined = caller.context!;
    let currentAddress = simEnv.ctxStack.length - sizeOfContextWithMetadata(currentContext, "sim");
    while (levelsToClimb > 0) {
        if (currentContext === undefined) {
            logError(caller.loc, `cannot climb thru the contexts: caller level ${callerLevel}, callee level ${calleeLevel}, levels to climb: ${levelsToClimb}`);
            exit();
        }
        currentContext = currentContext.parent;
        levelsToClimb--;
        currentAddress = simEnv.ctxStack[currentAddress];
    }
    return currentAddress;
}

function simGetIndexFromOffsetAndLevel(simEnv: SimEnvironment, context: Context, offset: number, levelToSkip: number): number {

    let currentContext: Context | undefined = context;
    let currentAddress = simEnv.ctxStack.length - sizeOfContextWithMetadata(currentContext, "sim");
    while (levelToSkip > 0) {
        if (currentContext === undefined) {
            logError(context.element!.loc, `cannot climb thru the contexts: still ${levelToSkip} level to climb `);
            exit();
        }
        currentContext = currentContext.parent;
        levelToSkip--;
        currentAddress = simEnv.ctxStack[currentAddress];
    }
    currentAddress += sizeOfContextWithMetadata(currentContext!, "sim") - offset - 1;
    return currentAddress;
}

function simGetValueFromOffsetAndLevel(simEnv: SimEnvironment, context: Context, offset: number, levelToSkip: number): number {
    const index = simGetIndexFromOffsetAndLevel(simEnv, context, offset, levelToSkip);
    return simEnv.ctxStack[index];
}

function simPrintContextStack(simEnv: SimEnvironment, context: Context) {

    const stk = simEnv.ctxStack.slice();
    console.log(stk);
    const parts = [];
    const contextSize = sizeOfContextWithMetadata(context, "sim");
    const part = stk.splice(- contextSize, contextSize);
    parts.unshift([stk.length, part]);
    console.log(parts);
}

// Simulator comparison operands: a mixed Number/Long
// comparison truncates the Number operand modulo 2^32,
// exactly like the runtime widening epilogue.
function comparisonSimOperands(token: Token, a: number, b: number): [number, number] {
    return numericOperandTypes(token).includes("long")
        ? [wrapLong(a), wrapLong(b)]
        : [a, b];
}

// --- Bitwise operator words ---
// band/bor/bxor/bnot/shl/shr are vocabulary primitives like
// + and -, not macros: they are arithmetic operators, usable
// without an include, and the primitive form gives one place
// for the type rules. Byte op Byte is Byte wrapping modulo
// 256; Number op Number is Number at the target width; a
// mixed Byte/Number pair widens the Byte and yields Number;
// any Long operand widens the other to Long and yields Long.
// A shift keeps the left operand type (the count may be
// Byte, Number or Long and does not widen the result), bnot
// keeps the operand type, and a shift count at or past the
// width yields 0 everywhere: simulator, macro folding and
// both code paths agree, like the defined division by zero.

function bitwiseSimValue(type: TokenType, a: number, b: number, outType: ValueType): number {
    const width = widthForType(outType);
    const mask = maskForType(outType);
    const x = BigInt(Math.trunc(a)) & mask;
    const y = BigInt(Math.trunc(b));
    let result: bigint;
    switch (type) {
        case "band": result = x & (y & mask); break;
        case "bor": result = x | (y & mask); break;
        case "bxor": result = x ^ (y & mask); break;
        case "shl": result = y >= BigInt(width) ? 0n : x << y; break;
        case "shr": result = y >= BigInt(width) ? 0n : x >> y; break;
        default: result = 0n;
    }
    return Number(result & mask);
}

function bitwiseInstruction(txt: string, priority: number): Instruction {
    return {
        txt,
        expectedArity: 2,
        expectedArityOut: 1,
        grabFromStack: false,
        position: "infix",
        priority,
        userFunction: false,
        ins: token => bitwiseOperandTypes(token),
        out: token => bitwiseOutType(token),
        sim: (simEnv, token) => {
            const b = stackPop(simEnv);
            const a = stackPop(simEnv);
            simEnv.dataStack.push(bitwiseSimValue(token.type, a, b, getReturnTypeOfAWord(token)));
        },
    };
}

// inc and dec are one primitive with a sign: a word variable
// of type Byte, Number or Long moves by one in place, wrapping
// at its type width. A struct field or array element target
// desugars in ins() to the set_arrow/change form with the
// field/element plus or minus one, so every existing path
// (simulator, classic, zp in-place forms) sees a form it
// already knows; the struct/array expression and the index
// are evaluated twice there, as in the written-out form.
function incDecInstruction(delta: 1 | -1): Instruction {
    const name = delta > 0 ? "INC" : "DEC";

    return {
        txt: delta > 0 ? "inc" : "dec",
        expectedArity: 1,
        expectedArityOut: 0,
        grabFromStack: false,
        position: "prefix",
        priority: 80,
        userFunction: false,
        ins: token => {
            assertChildNumber(token, 1);
            const child = token.childs[0];
            if (child.type === "arrow" || child.type === "at") {
                // Field/element target: rewrite this token
                // into the set_arrow/change form with the
                // target read back plus/minus one. The
                // synthetic operation is typechecked here;
                // the rewritten statement then flows through
                // every existing path unchanged.
                // A clone that keeps context and types:
                // cloneTokenTree drops both for macro
                // capture, which would lose the definition.
                const clone = (t: Token): Token => ({
                    ...t, childs: t.childs.map(clone),
                });
                const one: Token = {
                    ...clone(child), type: "literal", txt: "1",
                    sourceTxt: "1", childs: [], ins: [], out: "number",
                    internalValueType: "number", position: "prefix",
                    priority: 1000, isUserFunction: false,
                };
                const op: Token = {
                    ...clone(child),
                    type: delta > 0 ? "plus" : "minus",
                    txt: delta > 0 ? "+" : "-",
                    sourceTxt: delta > 0 ? "+" : "-",
                    childs: [clone(child), one],
                    ins: undefined, out: undefined,
                };
                typeCheckNode(op, S.vocabulary);
                token.type = child.type === "arrow" ? "set_arrow" : "change";
                token.txt = child.type === "arrow" ? "" : "change";
                token.sourceTxt = token.txt;
                token.childs = [child.childs[0], child.childs[1], op];
                addInstrData(token, S.vocabulary);
                return S.vocabulary[token.type].ins(token);
            }
            if (child.type !== "word") {
                logError(child.loc, `'${name}' expects a word, a struct field or an array element as parameter, but '${child.txt}' is a '${humanReadableToken(child.type)}' `);
                exit();
            }
            const wordDef = getWordDefinition(token.context, child.txt);
            if (wordDef === undefined) {
                logError(child.loc, `unknown word '${child.txt}'`);
                exit();
            }
            if (wordDef.internalType !== "number" && wordDef.internalType !== "byte" && wordDef.internalType !== "long") {
                logError(child.loc, `'${name}' expects a word of type 'number', 'byte' or 'long', but word '${child.txt}' has type '${humanReadableType(wordDef.internalType)}'`);
                exit();
            }
            return [wordDef.internalType];
        },
        out: () => "void",
        simPreludeChild: (_simEnv, _token, _n) => {
            return false;
        },
        sim: (simEnv, token) => {
            const child = token.childs[0]
            const varName = child.txt;
            const varDef = getWordDefinition(token.context, varName);
            if (varDef === undefined) {
                logError(child.loc, `${name} generateAsm cannot find declaration for '${varName}', sim error`);
                exit();
            }
            if (varDef.global) {
                const addr = simEnv.vars[getAsmVarName(child)];
                storeNumberOnHeap(simEnv, wrapForType(varDef.internalType, readNumberFromHeap(simEnv, addr) + delta), addr);
            } else {
                // LOCAL CONTEXT
                // const offset = getWordOffset(token.context, varName, "sim");
                // const indexOnCtxStack = simEnv.ctxStack.length - 1 - offset;

                const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, "sim");
                const addressInStack = simGetIndexFromOffsetAndLevel(simEnv, token.context!, offset, levelToSkip);
                simEnv.ctxStack[addressInStack] = wrapForType(varDef.internalType, simEnv.ctxStack[addressInStack] + delta);
            }
        },
    };
}

export function createVocabulary(): Vocabulary {
    const voc: Vocabulary = {
        "literal": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 1000,
            userFunction: false,
            ins: () => [],
            out: () => "void",
        },
        "__prin": {
            txt: "__prin",
            expectedArity: 2,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: (token) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === undefined) {
                    logError(token.loc, `cannot determine the type of '${token.txt}'`);
                    exit();
                }
                return [valueType, "number"];
            },
            out: () => "void",
            simPreludeChild: (_simEnv, _token, childIndex) => childIndex !== 1,
            sim: (simEnv, token) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "void" || valueType === "record") {
                    logError(token.loc, `printing '${humanReadableType(valueType)}' is not implemented`);
                    exit();
                }
                simPrintValue(simEnv, token, valueType, printModeOf(token));
            },
        },
        "emit": {
            txt: "emit",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: () => ["byte"],
            out: () => "void",
            sim: (simEnv, _token) => {
                emit(simEnv, stackPop(simEnv));
            }
        },
        "plus": {
            txt: "+",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 80,
            userFunction: false,
            ins: token => numericOperandTypes(token, true),
            out: token => promoteNumeric(...numericOperandTypes(token, true)),
            sim: (simEnv, token) => {
                const result = stackPop(simEnv) + stackPop(simEnv);
                simEnv.dataStack.push(wrapForType(getReturnTypeOfAWord(token), result));
            },
        },
        "minus": {
            txt: "-",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 80,
            userFunction: false,
            ins: token => numericOperandTypes(token, true),
            out: token => {
                // Byte minus byte is a byte, wrapping modulo 256,
                // exactly like byte plus byte. No promotion to
                // number: that is what the !n cast is for. A
                // Long operand widens the other and yields Long.
                return promoteNumeric(...numericOperandTypes(token, true));
            },
            sim: (simEnv, token) => {
                const result = - stackPop(simEnv) + stackPop(simEnv);
                simEnv.dataStack.push(wrapForType(getReturnTypeOfAWord(token), result));
            },
        },
        "mult": {
            txt: "*",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 90,
            userFunction: false,
            ins: token => numericOperandTypes(token),
            out: token => {
                // Byte * Byte is Number; a Long operand
                // widens the other and yields Long.
                const [type1, type2] = numericOperandTypes(token);
                return type1 === "long" || type2 === "long" ? "long" : "number";
            },
            sim: (simEnv, token) => {
                // BigInt product: exact at width 16 and 32,
                // and at width 64 it does not add rounding
                // beyond what the double operands carry.
                const a = BigInt(Math.trunc(stackPop(simEnv)));
                const b = BigInt(Math.trunc(stackPop(simEnv)));
                simEnv.dataStack.push(Number((a * b) & maskForType(getReturnTypeOfAWord(token))));
            },
        },
        "div": {
            txt: "/",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 90,
            userFunction: false,
            ins: token => numericOperandTypes(token),
            out: token => {
                // A byte dividend stays byte: the quotient can
                // never exceed it. No promotion to number. A
                // Long operand on either side yields Long.
                const [type1, type2] = numericOperandTypes(token);
                if (type1 === "long" || type2 === "long") return "long";
                return type1 === "byte" ? "byte" : "number";
            },
            sim: (simEnv, token) => {
                const divisor = BigInt(Math.trunc(stackPop(simEnv)));
                const dividend = BigInt(Math.trunc(stackPop(simEnv)));
                // Division by zero is defined: quotient all
                // ones at the result width (255 byte, 65535
                // number on the C64, 4294967295 Long).
                const mask = maskForType(getReturnTypeOfAWord(token));
                const dividendMasked = dividend & (getReturnTypeOfAWord(token) === "long" ? LONG_MASK : maskForType(numericOperandTypes(token)[0]));
                const divisorMasked = getReturnTypeOfAWord(token) === "long" ? divisor & LONG_MASK : divisor;
                const quotient = divisorMasked === 0n ? mask : dividendMasked / divisorMasked;
                simEnv.dataStack.push(Number(quotient & mask));
            },
        },
        "mod": {
            txt: "%",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 90,
            userFunction: false,
            ins: token => numericOperandTypes(token),
            out: token => {
                // A byte dividend stays byte: the remainder can
                // never exceed it. No promotion to number. A
                // Long operand on either side yields Long.
                const [type1, type2] = numericOperandTypes(token);
                if (type1 === "long" || type2 === "long") return "long";
                return type1 === "byte" ? "byte" : "number";
            },
            sim: (simEnv, token) => {
                const rawDivisor = BigInt(Math.trunc(stackPop(simEnv)));
                const rawDividend = BigInt(Math.trunc(stackPop(simEnv)));
                const divisor = getReturnTypeOfAWord(token) === "long" ? rawDivisor & LONG_MASK : rawDivisor;
                const dividend = rawDividend & (getReturnTypeOfAWord(token) === "long" ? LONG_MASK : maskForType(numericOperandTypes(token)[0]));
                // Modulo by zero is defined: remainder is the
                // dividend, like the C64 routine.
                const remainder = divisor === 0n ? dividend : dividend % divisor;
                simEnv.dataStack.push(Number(remainder & maskForType(getReturnTypeOfAWord(token))));
            },
        },
        "not": {
            txt: "!",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: token => {
                console.assert(token.childs.length === 1, "The childs of a not operand should be 1, compiler error");
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "byte" || valueType === "number" || valueType === "bool" || valueType === "long") return [valueType];
                return ["number"];
            },
            out: token => {
                console.assert(token.childs.length === 1, "The childs of a not operand should be 1, compiler error");
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "byte" || valueType === "number" || valueType === "bool" || valueType === "long") return valueType;
                return "number";
            },
            sim: (simEnv, token) => {
                // ! is 1 - x at the operand width, not a
                // bitwise NOT: bool flips, byte wraps modulo
                // 256, number wraps modulo 2^w, Long modulo
                // 2^32.
                simEnv.dataStack.push(wrapForType(getReturnTypeOfAWord(token), 1 - stackPop(simEnv)));
            },
        },
        "band": bitwiseInstruction("band", 75),
        "bor": bitwiseInstruction("bor", 73),
        "bxor": bitwiseInstruction("bxor", 74),
        "shl": bitwiseInstruction("shl", 76),
        "shr": bitwiseInstruction("shr", 76),
        "bnot": {
            txt: "bnot",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: token => [bnotOperandType(token)],
            out: token => bnotOperandType(token),
            sim: (simEnv, token) => {
                const outType = getReturnTypeOfAWord(token);
                const mask = maskForType(outType);
                const value = BigInt(Math.trunc(stackPop(simEnv))) & mask;
                simEnv.dataStack.push(Number((~value) & mask));
            },
        },
        "lt": {
            txt: "__lt",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 70,
            userFunction: false,
            ins: token => numericOperandTypes(token),
            out: () => "bool",
            sim: (simEnv, token) => {
                const bRaw = stackPop(simEnv);
                const aRaw = stackPop(simEnv);
                const [a, b] = comparisonSimOperands(token, aRaw, bRaw);
                simEnv.dataStack.push(a < b ? 1 : 0);
            },
        },
        "lteq": {
            txt: "__lteq",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 70,
            userFunction: false,
            ins: token => numericOperandTypes(token),
            out: () => "bool",
            sim: (simEnv, token) => {
                const bRaw = stackPop(simEnv);
                const aRaw = stackPop(simEnv);
                const [a, b] = comparisonSimOperands(token, aRaw, bRaw);
                simEnv.dataStack.push(a <= b ? 1 : 0);
            },
        },
        "eq": {
            txt: "__eq",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 70,
            userFunction: false,
            ins: token => numericOperandTypes(token),
            out: () => "bool",
            sim: (simEnv, token) => {
                const [a, b] = comparisonSimOperands(token, stackPop(simEnv), stackPop(simEnv));
                simEnv.dataStack.push(a === b ? 1 : 0);
            },
        },
        "gt": {
            txt: "__gt",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 70,
            userFunction: false,
            ins: token => numericOperandTypes(token),
            out: () => "bool",
            sim: (simEnv, token) => {
                const bRaw = stackPop(simEnv);
                const aRaw = stackPop(simEnv);
                const [a, b] = comparisonSimOperands(token, aRaw, bRaw);
                simEnv.dataStack.push(a > b ? 1 : 0);
            },
        },
        "gteq": {
            txt: "__gteq",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 70,
            userFunction: false,
            ins: token => numericOperandTypes(token),
            out: () => "bool",
            sim: (simEnv, token) => {
                const bRaw = stackPop(simEnv);
                const aRaw = stackPop(simEnv);
                const [a, b] = comparisonSimOperands(token, aRaw, bRaw);
                simEnv.dataStack.push(a >= b ? 1 : 0);
            },
        },
        "and": {
            txt: "__and",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 60,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, [["type", "bool"], ["type", "bool"]]);
                return ["bool", "bool"];
            },
            out: () => "bool",
            // Short-circuit: the left operand decides whether
            // the right one runs at all. The prelude consumes
            // the left Bool; on the deciding value it pushes
            // the result and jumps past the right operand to
            // the end label in generateAsm, otherwise the
            // right operand evaluates and generateAsm
            // normalises it to 0/1.
            simPreludeChild: (simEnv, _ast, childIndex) => {
                if (childIndex === 1) {
                    const left = stackPop(simEnv);
                    if (left === 0) {
                        simEnv.dataStack.push(0);
                        return false;
                    }
                }
                return true;
            },
            sim: (simEnv, _token) => {
                simEnv.dataStack.push(stackPop(simEnv) ? 1 : 0);
            }
        },
        "or": {
            txt: "__or",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 50,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, [["type", "bool"], ["type", "bool"]]);
                return ["bool", "bool"];
            },
            out: () => "bool",
            // Short-circuit: the left operand decides whether
            // the right one runs at all. The prelude consumes
            // the left Bool; on the deciding value it pushes
            // the result and jumps past the right operand to
            // the end label in generateAsm, otherwise the
            // right operand evaluates and generateAsm
            // normalises it to 0/1.
            simPreludeChild: (simEnv, _ast, childIndex) => {
                if (childIndex === 1) {
                    const left = stackPop(simEnv);
                    if (left !== 0) {
                        simEnv.dataStack.push(1);
                        return false;
                    }
                }
                return true;
            },
            sim: (simEnv, _token) => {
                simEnv.dataStack.push(stackPop(simEnv) ? 1 : 0);
            }
        },
        "if": {
            txt: "if",
            expectedArity: 2,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 8,
            userFunction: false,
            ins: () => ["bool", "void"],
            out: () => "void",
            simPreludeChild: (simEnv, _ast, childIndex) => {
                if (childIndex === 1) {
                    // the second child (the true branch) is executed only
                    // if the stack contains "1" the true value
                    return stackPop(simEnv) === 1;
                }
                return true;
            },
            sim: (_simEnv, _token) => { },
        },
        // Internal conditional primitive. The user-facing word
        // `either` is a lib/core.cazz macro capturing the
        // condition as `array Word Bool` and expanding to this;
        // the double-underscore name keeps it out of the surface
        // vocabulary (a user definition cannot shadow a
        // vocabulary word, so the macro needs the name free).
        "either": {
            txt: "__either",
            expectedArity: 3,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: token => {
                console.assert(token.childs.length === 3, "'Either' should have 3 childs");

                const typeThen = getReturnTypeOfAWord(token.childs[1]);
                const typeElse = getReturnTypeOfAWord(token.childs[2]);

                if (typeThen === undefined) {
                    logError(token.childs[1].loc, `cannot determine the type of '${token.childs[1].txt}'`);
                    exit();
                }
                if (typeElse === undefined) {
                    logError(token.childs[2].loc, `cannot determine the type of '${token.childs[2].txt}'`);
                    exit();
                }
                if (!areTypesEqual(typeThen, typeElse) && typeThen !== "never" && typeElse !== "never") {
                    logError(token.childs[1].loc, `the then branch returns '${humanReadableType(typeThen)}'`);
                    logError(token.childs[2].loc, `while the 'else' branch returns '${humanReadableType(typeElse)}'`);
                    exit();
                }
                const branchType = typeThen === "never" ? typeElse : typeThen;
                return ["bool", branchType, branchType];
            },
            out: token => {
                console.assert(token.childs.length === 3, "'Either' should have 3 childs");
                const typeThen = getReturnTypeOfAWord(token.childs[1]);
                return typeThen === "never" ? getReturnTypeOfAWord(token.childs[2]) : typeThen;
            },
            simPreludeChild: (simEnv, token, childIndex) => {
                if (childIndex === 0) return true;
                if (childIndex === 1) {
                    token.auxSimValue = stackPop(simEnv);
                    return token.auxSimValue === 1;
                }
                if (childIndex === 2) {
                    return token.auxSimValue === 0;
                }
                logError(token.loc, `'${token.txt}' does have more than 3 child`);
                exit();
            },
            sim: (_simEnv, _token) => { },
        },
        "open_brackets": {
            txt: "[",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 150,
            userFunction: false,
            ins: () => [],
            out: () => "void",
        },
        "open_ref_brackets": {
            txt: ":[",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 150,
            userFunction: false,
            ins: () => [],
            out: () => "void",
        },
        "open_lit_brackets": {
            txt: ":[",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 150,
            userFunction: false,
            ins: () => [],
            out: () => "void",
        },
        "close_brackets": {
            txt: "]",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "postfix",
            priority: 150,
            userFunction: false,
            ins: () => [],
            out: () => "void",
        },
        // Transparent group node (structural splice, step 4):
        // the spliced captured expression as one unit. No
        // scope, no context, no code: childs compile/simulate
        // in sequence in the enclosing context and the group
        // value is the last child's value (void when empty or
        // statement-shaped). Priority grouping never crosses
        // it, which is what makes [{e}] redundant.
        "group": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 150,
            userFunction: false,
            ins: () => [],
            out: (token) => getReturnValueByGroup(token),
            sim: (_simEnv, _token) => {
            },
        },
        "block": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 150,
            userFunction: false,
            ins: () => {
                // const childNumber = token.childs.length;
                // if (childNumber === 0) return [];
                // //return new Array(childNumber).fill("void");
                // return token.childs.map((child, index) => index === childNumber - 1 ? getReturnTypeOfAWord(child) : "void");
                console.log("should not be called ever!");
                exit();
            },
            out: getReturnValueByBlock,
            simPrelude: (simEnv, token) => {
                // at the start we make some space on the stack, for variables
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, sim error`);
                    exit();
                }

                const context = token.context;
                if (context.parent === undefined) return; // the global context

                const sizeToReserve = sizeOfContextWithMetadata(context, "sim");
                if (sizeToReserve === 0) return; // no stack memory to reserve

                const sizeOfParentContext = sizeOfContextWithMetadata(context.parent, "sim");

                const addrOfStaticContext = sizeOfParentContext > 0 ? simEnv.ctxStack.length - sizeOfParentContext : 0;
                simEnv.ctxStack.push(addrOfStaticContext);
                for (let i = 0; i < sizeToReserve - 1; i++) {
                    simEnv.ctxStack.push(0);
                }
                //simEnv.ctxStack.length += sizeToReserve - 1;

                // A foreach body: the context is reserved, now the
                // binders get the current index and element copy.
                if (token.parent?.type === "foreach") {
                    foreachSimWriteBinders(simEnv, token.parent);
                }
            },
            sim: (simEnv, token) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, sim error`);
                    exit();
                }

                if (token.context.parent === undefined) return;
                const sizeToRelease = sizeOfContextWithMetadata(token.context, "sim");
                simEnv.ctxStack.length -= sizeToRelease;

                // when closing a block we need to assign token.functionIndex = undefined for each ref block
                // because their context is closed
                resetRecurFunctionIndex(token);
            }
        },
        "ref_block": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: true,
            ins: () => {
                console.log("should not be called ever!");
                exit();
            },
            //out: getReturnValueByBlock,
            //out: () => ["array", "word"],
            out: () => "addr",
            simPrelude: (simEnv, token) => {
                // if we are defining the function we don't need to execute anything
                if (token.functionIndex === undefined) return;

                // at the start we make some space on the stack, for variables
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, sim error`);
                    exit();
                }

                if (token.context.parent === undefined) {
                    logError(token.loc, `the context of ${token.txt} is global ? sim error`);
                    exit();
                }

                // reserve the context stack
                for (let i = 0; i < sizeOfContext(token.context, "sim"); i++) {
                    simEnv.ctxStack.push(0);
                }

                //simEnv.ctxStack.length += sizeOfContext(token.context, "sim");

            },
            simPreludeChild: (_simEnv, token, childIndex) => {
                // if we are defining the function we don't need to execute anything
                if (token.functionIndex === undefined) return false;
                // A naked definition called in the simulator
                // runs its sim body as the function body; the
                // asm clause is target assembler and is never
                // executed here.
                if (token.childs[childIndex]?.type === "asm"
                    && token.childs.some(child => child.type === "naked")) return false;
                return true;
            },
            sim: (simEnv, token) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, sim error`);
                    exit();
                }

                if (token.context.parent === undefined) {
                    logError(token.loc, `'${token.txt}' the context does not have a parent`);
                    exit();
                }
                if (token.functionIndex === undefined) {
                    token.functionIndex = getFunctionIndex();
                    simEnv.dataStack.push(token.functionIndex);
                    simEnv.addresses[token.functionIndex] = token;
                } else {
                    // release the context stack
                    simEnv.ctxStack.length -= sizeOfContextWithMetadata(token.context, "sim");

                    // when closing a block we need to assign token.functionIndex = undefined for each ref block
                    // because their context is closed
                    resetRecurFunctionIndex(token);

                    const retAddress = simEnv.retStack.pop();
                    if (retAddress === undefined) {
                        logError(token.loc, `'${token.txt}' return stack is empty`);
                        exit();
                    }
                    return [retAddress, true];
                }
            }
        },
        "array_block": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: true,
            ins: () => [],
            out: () => "addr",
            simPrelude: (_simEnv, token) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (token.context.parent === undefined) {
                    logError(token.loc, `the context of '${token.txt}' is the global context, compiler error`);
                    exit();
                }

                let elementType;
                for (let i = 0; i < token.childs.length; i++) {
                    const child = token.childs[i];
                    const currentType = getReturnTypeOfAWord(child);
                    if (elementType === undefined) elementType = currentType;
                    if (!areTypesEqual(elementType, currentType)) {
                        logError(child.loc, `'${child.txt}' should be ${humanReadableType(elementType)} but it's a ${humanReadableType(currentType)}`);
                        exit();
                    }
                }
            },
            sim: (simEnv, token) => {
                if (token.childs.length === 0) {
                    logError(token.loc, `'${token.txt}' should have at least one element, cannot determine the type`);
                    exit();
                }
                // Elements were pushed in source order, so they
                // pop in reverse: store each one at its own index
                // to keep the array in source order, like the
                // classic path. A pair element pops address first,
                // then length. Struct elements are addresses.
                const elementType = getReturnTypeOfAWord(token.childs[0]);
                const componentCount = sizeOfValueType(token.context!, elementType, "sim", true, 1);
                const arrayLen = token.childs.length;
                const startHeapAddress = simEnv.heapTop;
                simEnv.heapTop += arrayLen * componentCount * 8;
                for (let i = arrayLen - 1; i >= 0; i--) {
                    for (let c = 0; c < componentCount; c++) {
                        const value = stackPop(simEnv);
                        storeNumberOnHeap(simEnv, value, startHeapAddress + (i * componentCount + c) * 8);
                    }
                }
                simEnv.dataStack.push(arrayLen);
                simEnv.dataStack.push(startHeapAddress);
            },
        },
        "word_block": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: true,
            ins: () => [],
            out: () => ["array", ["word", "any"]],
            simPreludeChild: () => {
                return false;
            },
            simPrelude: (_simEnv, _token) => {
            },
            sim: (simEnv, token) => {
                if (token.context === undefined) {
                    logError(token.loc, `'${token.txt}' the context is undefined`);
                    exit();
                }

                const arrayLen = token.childs.length;
                const sizeOfTypeInBytes = sizeOfValueType(token.context, ["word", "any"], "sim") * 16;
                const totalSize = arrayLen * sizeOfTypeInBytes;

                const startArray = simEnv.heapTop;
                simEnv.heapTop += totalSize;
                for (let i = 0; i < token.childs.length; i++) {
                    const wordToken = token.childs[i];
                    // Compile-time macro execution materialises
                    // each template token with provenance
                    // segments (step 2): same text, same one
                    // element per template token, so template
                    // length and `at` observability are
                    // unchanged. The simulator as target keeps
                    // the legacy textual form.
                    let tokenSource: string;
                    let metadata: WordMetadata;
                    if (simEnv.compileTimeMacro) {
                        const materialized = materializeTemplateToken(simEnv, wordToken, token.context);
                        tokenSource = materialized.text;
                        metadata = materialized.metadata;
                    } else {
                        const needToInterpolate = getVarNamesInText(wordToken.txt).length > 0;
                        tokenSource = needToInterpolate ? simGetWordValue(simEnv, wordToken, token.context) : tokenToString(wordToken);
                        metadata = needToInterpolate && !wordToken.metadata
                            ? syntheticWordMetadata(simEnv, wordToken)
                            : bornWordMetadata(simEnv, wordToken);
                    }
                    const addr = storeStringOnHeap(simEnv, tokenSource);
                    registerWordMetadata(simEnv, addr, tokenSource.length, metadata);
                    storeNumberOnHeap(simEnv, addr, startArray + i * 16);
                    storeNumberOnHeap(simEnv, tokenSource.length, startArray + i * 16 + 8);
                }
                simEnv.dataStack.push(arrayLen);
                simEnv.dataStack.push(startArray);
            }
        },
        "set_word": {
            txt: "",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                const child = token.childs[0];
                const valueType = getReturnTypeOfAWord(child);
                if (valueType === undefined) {
                    logError(child.loc, `cannot determine the type of '${child.txt}'`);
                    exit();
                }
                if (valueType === "void") {
                    logError(token.loc, `can't store 'void' values in variables`);
                    exit();
                }
                // never assigned to a variable declared in
                // advance is fine: the trap never returns.
                const varDef = getValueDefinition(token);
                if (varDef.out === "byte") adaptLiteralToByte(child, `the assignment to byte variable '${token.txt}'`);
                return [varDef.out];
            },
            out: () => "void",
            sim: (simEnv, token) => {
                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(token.loc, `cannot find declaration for '${varName}', compiler error`);
                    exit();
                }
                if (varDef.global) return simSetWordGlobal(simEnv, varDef.internalType, getAsmVarName(token));

                //const offset = getWordOffset(token.context, varName, "sim");
                const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, "sim");
                const addressInStack = simGetIndexFromOffsetAndLevel(simEnv, token.context!, offset, levelToSkip);
                return simSetWordLocal(simEnv, varDef.internalType, addressInStack);
            }
        },
        "lit_word": {
            txt: "",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 5,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                const child = token.childs[0];
                const valueType = getReturnTypeOfAWord(child);
                if (valueType === undefined) {
                    logError(child.loc, `cannot determine the type of '${child.txt}'`);
                    exit();
                }
                if (valueType === "void" || valueType === "never") {
                    logError(token.loc, `can't store '${valueType}' values in variables: declare the variable with a type first, then assign`);
                    exit();
                }
                return [valueType];
            },
            out: () => "void",
            // A naked definition is not executed or stored in
            // the simulator: do not descend into its body and
            // do not store an address for it. The one
            // exception is a call: the word sim jumps to the
            // ref_block with its functionIndex assigned, and
            // the sim body runs as the function body.
            simPreludeChild: (_simEnv, token, childIndex) => {
                return !token.deadInit
                    && (nakedDefinitionOf(token) === undefined
                        || token.childs[childIndex]?.functionIndex !== undefined);
            },
            sim: (simEnv, token) => {
                if (token.deadInit) return;
                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(token.loc, `LIT_WORD sim cannot find declaration for '${varName}', compiler error`);
                    console.log(token.context);
                    exit();
                }
                if (varDef.type === "function" && varDef.naked) return;

                if (varDef.global) {
                    simSetWordGlobal(simEnv, varDef.internalType, getAsmVarName(token));
                } else {
                    const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, "sim");
                    const addressInStack = simGetIndexFromOffsetAndLevel(simEnv, token.context!, offset, levelToSkip);
                    simSetWordLocal(simEnv, varDef.internalType, addressInStack);
                }
            },
        },
        "word": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 15,
            userFunction: false,
            ins: (token) => {
                const varDef = getWordDefinition(token.context, token.txt);
                if (varDef === undefined) {
                    logError(token.loc, `cannot find definition for function '${token.txt}', compiler error`);
                    exit();
                }

                if (varDef.type === "function") {
                    const signature = findSuitableSignature(token.childs, varDef.signatures);
                    if (signature === undefined) {
                        const strSignatures = varDef.signatures.map(
                            signature => "    " + token.txt + "(" + signature.ins.map(type => humanReadableType(type)).join(", ") + ")"
                        ).join("\n");
                        const actualSignature = token.txt + "(" + token.childs.map(child => humanReadableType(child.out)).join(", ") + ")";
                        logError(token.loc, `the word '${token.txt}' expects one of the following signatures:\n${strSignatures}\nbut it was given:\n    ${actualSignature}`);
                        exit();
                    }
                    return signature.ins;
                }
                return [];
            },
            out: token => {
                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(token.loc, `cannot find definition for function '${token.txt}', compiler error`);
                    exit();
                }

                if (varDef.type === "function") {
                    const signature = findSuitableSignature(token.childs, varDef.signatures);
                    if (signature === undefined) {
                        const strSignatures = varDef.signatures.map(
                            signature => signature.ins.map(type => humanReadableType(type)).join(",")
                        ).join("\n");
                        logError(token.loc, `the word '${token.txt}' expects one of the following signatures:\n${strSignatures}, no one found!`);
                        exit();
                    }
                    return signature.out;
                } else {
                    if (varDef !== undefined) return varDef.out;
                    logError(token.loc, `word '${varName}' not defined`);
                    exit();
                }
            },
            sim: (simEnv, token) => {
                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(token.loc, `cannot find declaration for '${varName}', compiler error`);
                    exit();
                }
                // no need to sim struct values ?
                if (varDef.type === "struct") return;

                // A naked body is target assembler: the
                // simulator cannot execute it and must not
                // pretend to. With a sim clause it executes
                // that instead: the sim body becomes the
                // function body, arguments bind to the
                // parameters exactly as in a normal
                // function, and the asm clause is ignored.
                if (varDef.type === "function" && varDef.naked) {
                    const signature = token.functionSignature !== undefined
                        && varDef.signatures.includes(token.functionSignature)
                        ? token.functionSignature
                        : findSuitableSignature(token.childs, varDef.signatures);
                    const refBlock = signature?.token.childs[0];
                    if (refBlock === undefined
                        || !refBlock.childs.some(child => child.type === "sim")) {
                        logError(token.loc, `naked function '${token.txt}' cannot be called in the simulator: its body is target assembler`);
                        exit();
                    }
                    if (refBlock.functionIndex === undefined) {
                        refBlock.functionIndex = getFunctionIndex();
                        simEnv.addresses[refBlock.functionIndex] = refBlock;
                    }
                    simEnv.retStack.push(token);
                    // top level definition: no static context
                    simEnv.ctxStack.push(-1);
                    return [refBlock, false];
                }

                const valueType = varDef.type === "function" ? token.functionSignature?.out : varDef.out;
                if (valueType === undefined) {
                    logError(token.loc, `cannot determine the result type of function '${varName}', compiler error`);
                    exit();
                }

                if (varDef.global) {
                    if (varDef.type === "function") {
                        const addr = simEnv.vars[getAsmVarName(token)];
                        if (addr === undefined) {
                            // A function referenced only from a
                            // naked definition's sim body is
                            // removed from the program by DCE
                            // (it must not reach the asm), so
                            // its definition never ran here.
                            // Its spec survives for the
                            // simulator: call it directly.
                            const signature = token.functionSignature !== undefined
                                && varDef.signatures.includes(token.functionSignature)
                                ? token.functionSignature
                                : findSuitableSignature(token.childs, varDef.signatures);
                            const refBlock = signature?.token.childs[0];
                            if (refBlock === undefined) {
                                logError(token.loc, `'${token.txt}' word is undefined`);
                                exit();
                            }
                            if (refBlock.functionIndex === undefined) {
                                refBlock.functionIndex = getFunctionIndex();
                                simEnv.addresses[refBlock.functionIndex] = refBlock;
                                // The removed definition never
                                // went through buildLinks.
                                buildLinks(refBlock, signature!.token);
                                refBlock.index = 0;
                            }
                            simEnv.retStack.push(token);
                            simEnv.ctxStack.push(-1);
                            return [refBlock, false];
                        }
                        const addressIndex = readNumberFromHeap(simEnv, addr);
                        const functionToken = simEnv.addresses[addressIndex];
                        simEnv.retStack.push(token);

                        // before calling the procedure
                        // we push the pointers of the static context
                        const addrOfStaticContext = -1;
                        simEnv.ctxStack.push(addrOfStaticContext);

                        return [functionToken, false];
                    } else {
                        simGetWordGlobal(simEnv, token, valueType, getAsmVarName(token));
                    }

                } else {
                    const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, "sim");
                    if (varDef.type === "function") {
                        const addressIndex = simGetValueFromOffsetAndLevel(simEnv, token.context!, offset, levelToSkip);
                        const functionToken = simEnv.addresses[addressIndex];
                        simEnv.retStack.push(token);

                        // before calling the procedure
                        // we push the pointers of the static context
                        const addrOfStaticContext = simGetAddressOfStaticContext(simEnv, token, functionToken);
                        simEnv.ctxStack.push(addrOfStaticContext);
                        return [functionToken, false];
                    } else {
                        const addressInStack = simGetIndexFromOffsetAndLevel(simEnv, token.context!, offset, levelToSkip);
                        simGetWordLocal(simEnv, token, varDef.internalType, addressInStack);
                    }
                }
            },
            // preprocessTokens: (sequence, _createVocabulary) => {
            //     const varName = sequence[0].txt;
            //     const varDef = getWordDefinition(sequence[0].context, varName);

            //     //if (varDef === undefined || varDef.type !== "function" || !varDef.isMacro) return;
            //     if (varDef?.type === "function" && varDef?.isMacro) {
            //         sequence[0].priority = 1000;

            //         const signature = findSignature(sequence.slice(1), varDef.signatures);
            //         const parameterList = signature?.ins;

            //         if (parameterList === undefined) {
            //             logError(sequence[0].loc, `cannot determine the parameter list of function '${varName}', compiler error`);
            //             exit();
            //         }
            //         for (let i = 0; i < parameterList.length; i++) {
            //             const paramType = parameterList[i];
            //             const token = sequence[1 + i];
            //             if (paramType === "word" && token.type === "word") {
            //                 // try to convert word to word literal
            //                 createLiteralFromToken(token, "word");
            //             } else if (paramType === "word" && (token.type === "literal" && token.internalValueType !== "word")) {
            //                 createLiteralFromToken(token, "word");
            //                 token.txt = token.sourceTxt;
            //             } else if (areTypesEqual(paramType, ["array", "word"]) && token.type === "block") {
            //                 token.type = "word_block";
            //             }
            //         }
            //     }
            // }
        },
        "while": {
            txt: "while",
            expectedArity: 2,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: () => ["bool", "void"],
            out: () => "void",
            simPreludeChild: (simEnv, token, childIndex) => {
                if (childIndex === 1) {
                    token.auxSimValue = stackPop(simEnv);
                    return token.auxSimValue === 1;
                } else {
                    return true;
                }
            },
            sim: (_simEnv, token) => {
                // if the condition is true, must repeat the while
                if (token.auxSimValue === 1) {
                    return [token, false];
                }
            },
        },
        "foreach": {
            txt: "foreach",
            expectedArity: 4,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 4);
                const info = token.foreachInfo;
                if (info === undefined) {
                    logError(token.loc, `foreach was not preprocessed, compiler error`);
                    exit();
                }
                return [info.iterableType,
                    getReturnTypeOfAWord(token.childs[1]),
                    getReturnTypeOfAWord(token.childs[2]),
                    "void"];
            },
            out: () => "void",
            preprocessTokens: (ast, vocabulary) => {
                preprocessForeach(ast, vocabulary);
            },
            simPreludeChild: (simEnv, token, childIndex) => {
                const info = token.foreachInfo!;
                if (childIndex === 1 || childIndex === 2) return false; // binders are not executed
                if (childIndex === 0) {
                    // The iterable is evaluated once, on entry.
                    return foreachSimHiddenGet(simEnv, token, info.startedName) === 0;
                }
                // Body: on entry, snapshot address and length from
                // the pair the iterable pushed; then run the body
                // only while the cursor is before the end.
                if (foreachSimHiddenGet(simEnv, token, info.startedName) === 0) {
                    const address = stackPop(simEnv);
                    const length = stackPop(simEnv);
                    foreachSimHiddenSet(simEnv, token, info.cursorName, address);
                    foreachSimHiddenSet(simEnv, token, info.endName,
                        address + length * foreachSimElementSize(token, info));
                    foreachSimHiddenSet(simEnv, token, info.hiddenIndexName, 0);
                    foreachSimHiddenSet(simEnv, token, info.startedName, 1);
                }
                const cursor = foreachSimHiddenGet(simEnv, token, info.cursorName);
                const end = foreachSimHiddenGet(simEnv, token, info.endName);
                if (cursor >= end) {
                    foreachSimHiddenSet(simEnv, token, info.startedName, 0);
                    return false;
                }
                return true;
            },
            sim: (simEnv, token) => {
                const info = token.foreachInfo!;
                if (foreachSimHiddenGet(simEnv, token, info.startedName) === 0) return;
                foreachSimHiddenSet(simEnv, token, info.cursorName,
                    foreachSimHiddenGet(simEnv, token, info.cursorName) + foreachSimElementSize(token, info));
                foreachSimHiddenSet(simEnv, token, info.hiddenIndexName,
                    foreachSimHiddenGet(simEnv, token, info.hiddenIndexName) + 1);
                return [token, false];
            },
        },
        "poke": {
            txt: "poke",
            expectedArity: 2,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: token => {
                // A literal value adapts to byte, like a
                // Byte parameter: poke COLUBK 0 needs no
                // cast, and 300 is a compile error.
                if (token.childs.length === 2) {
                    adaptLiteralToByte(token.childs[1], "'poke'");
                }
                return ["number", "byte"];
            },
            out: () => "void",
            sim: (simEnv, _token) => {
                const value = stackPop(simEnv);
                const addr = stackPop(simEnv);
                if (addr >= 0 && addr < SIM_MEMORY_MAX) ensureSimMemory(simEnv, addr + 1);
                simEnv.memory[addr] = value;
            },
        },
        "peek": {
            txt: "peek",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: () => ["number"],
            out: () => "byte",
            sim: (simEnv, _token) => {
                const addr = stackPop(simEnv);
                if (addr >= 0 && addr < SIM_MEMORY_MAX) ensureSimMemory(simEnv, addr + 1);
                simEnv.dataStack.push(simEnv.memory[addr]);
            },
        },
        "cast_byte": {
            txt: "!<",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                const type = getReturnTypeOfAWord(token.childs[0]);
                if (!(type === "number" || type === "byte" || type === "bool" || type === "long")) {
                    logError(token.childs[0].loc, `expected Number, Byte, Long or Boolean, but '${token.childs[0].txt}' is ${humanReadableType(type)}`);
                    exit();
                }
                return [type];
            },
            out: () => "byte",
            sim: (simEnv, _token) => {
                simEnv.dataStack.push(wrapByte(stackPop(simEnv)));
            },
        },
        "cast_number": {
            txt: "!n",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                const type = getReturnTypeOfAWord(token.childs[0]);
                if (!(type === "number" || type === "byte" || type === "bool" || type === "long")) {
                    logError(token.childs[0].loc, `expected Number, Byte, Long or Boolean, but '${token.childs[0].txt}' is ${humanReadableType(type)}`);
                    exit();
                }
                return [type];
            },
            out: () => "number",
            sim: (simEnv, _token) => {
                simEnv.dataStack.push(wrapNumber(stackPop(simEnv)));
            }
        },
        "cast_string": {
            txt: "!str",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: (token) => {
                assertChildNumber(token, 1);
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "record" || valueType === "void" || (valueType instanceof Array && (isArrayLikeType(valueType) || valueType[0] === "addr" || valueType[0] === "usertype"))) {
                    logError(token.loc, `'${token.txt}' type is '${humanReadableType(valueType)}', cannot covert to a string`);
                    exit();
                }
                return [valueType];
            },
            out: () => "string",
            sim: (simEnv, token) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "string" || (valueType instanceof Array && valueType[0] === "word")) return;
                if (valueType instanceof Array || valueType === "record" || valueType === "void") {
                    logError(token.loc, `'${token.txt}' type is '${humanReadableType(valueType)}', cannot covert to a string`);
                    exit();
                }

                const value = stackPop(simEnv);
                if (valueType === "addr" || valueType === "number" || valueType === "byte" || valueType === "long") {
                    const str = String(value);
                    simEnv.dataStack.push(str.length);
                    const addr = storeStringOnHeap(simEnv, str);
                    registerWordMetadata(simEnv, addr, str.length, syntheticWordMetadata(simEnv, token));
                    simEnv.dataStack.push(addr);
                } else {
                    simEnv.dataStack.push(value === 1 ? "Y".charCodeAt(0) : "N".charCodeAt(0));
                }
            }
        },
        "cast_word": {
            txt: "!word",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: (token) => {
                assertChildNumber(token, 1);
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType instanceof Array || valueType === "record" || valueType === "void") {
                    logError(token.loc, `'${token.txt}' type is '${humanReadableType(valueType)}', cannot covert to a string`);
                    exit();
                }
                return [valueType];
            },
            out: (token) => {
                assertChildNumber(token, 1);
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                return ["word", valueType];
            },
            sim: (simEnv, token) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "string") {
                    // A word built from a string is synthetic
                    // at the macro call site, even when the
                    // string is a literal in the macro body.
                    if (simEnv.compileTimeMacro) {
                        const addr = simEnv.dataStack.at(-1)!;
                        const len = simEnv.dataStack.at(-2)!;
                        registerWordMetadata(simEnv, addr, len, syntheticWordMetadata(simEnv, token));
                    }
                    return;
                }
                if (valueType instanceof Array && valueType[0] === "word") return;
                if (valueType instanceof Array || valueType === "record" || valueType === "void") {
                    logError(token.loc, `'${token.txt}' type is '${humanReadableType(valueType)}', cannot covert to a string`);
                    exit();
                }

                const value = stackPop(simEnv);
                if (valueType === "addr" || valueType === "number" || valueType === "byte" || valueType === "long") {
                    const str = String(value);
                    simEnv.dataStack.push(str.length);
                    const addr = storeStringOnHeap(simEnv, str);
                    registerWordMetadata(simEnv, addr, str.length, syntheticWordMetadata(simEnv, token));
                    simEnv.dataStack.push(addr);
                } else {
                    simEnv.dataStack.push(value === 1 ? "Y".charCodeAt(0) : "N".charCodeAt(0));
                }
            }
        },
        "cast_bool": {
            txt: "!bool",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                const type = getReturnTypeOfAWord(token.childs[0]);
                if (!(type === "number" || type === "byte" || type === "bool" || type === "long")) {
                    logError(token.childs[0].loc, `expected Number, Byte, Long or Boolean, but '${token.childs[0].txt}' is ${humanReadableType(type)}`);
                    exit();
                }
                return [type];
            },
            out: () => "bool",
            sim: (simEnv, _token) => {
                simEnv.dataStack.push(stackPop(simEnv) !== 0 ? 1 : 0);
            },
        },
        "cast_long": {
            txt: "!l",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                const child = token.childs[0];
                const type = getReturnTypeOfAWord(child);
                if (!(type === "number" || type === "byte" || type === "bool" || type === "long")) {
                    logError(child.loc, `expected Number, Byte, Long or Boolean, but '${child.txt}' is ${humanReadableType(type)}`);
                    exit();
                }
                if (child.type === "literal" && /^-?\d+$|^0x[0-9a-fA-F]+$|^0b[01]+$/.test(child.txt)) {
                    const magnitude = parseLiteralBigInt(child.txt);
                    const abs = magnitude < 0n ? -magnitude : magnitude;
                    if (abs > LONG_MASK) {
                        logError(child.loc, `the literal ${child.txt} does not fit in a 32-bit unsigned Long (0..4294967295)`);
                        exit();
                    }
                }
                return [type];
            },
            out: () => "long",
            sim: (simEnv, _token) => {
                simEnv.dataStack.push(wrapLong(stackPop(simEnv)));
            },
        },
        "number": {
            txt: "Number",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "number",
            sim: (_simEnv, _token) => { }
        },
        "word_type": {
            txt: "Word",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: (token) => {
                assertChildNumber(token, 1);
                const child = token.childs[0];
                if (!isTypeToken(child)) {
                    logError(child.loc, `'${child.txt}' should be a Type but it's a ${humanReadableToken(token.childs[0].type)}`);
                    exit();
                }
                return [getReturnTypeOfAWord(token.childs[0])];
            },
            out: (token) => {
                assertChildNumber(token, 1);
                const childType = getReturnTypeOfAWord(token.childs[0]);
                if (childType?.[0] === "word" && childType?.[1] === "any") {
                    return ["word", "any"];
                } else {
                    return ["word", getReturnTypeOfAWord(token.childs[0])];
                }

            },
            sim: () => { }
        },
        "string": {
            txt: "String",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "string",
            sim: () => { }
        },
        "byte": {
            txt: "Byte",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "byte",
            sim: () => { }
        },
        "bool": {
            txt: "Bool",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "bool",
            sim: () => { }
        },
        "long": {
            txt: "Long",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "long",
            sim: () => { }
        },
        "addr": {
            txt: "!addr",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                const childReturnType = getReturnTypeOfAWord(token.childs[0]);
                //if (childReturnType === "word" || childReturnType === "void") {
                if (childReturnType === "void") {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' cannot get the address of ${humanReadableType(childReturnType)}`);
                    exit();
                }
                return [childReturnType];
            },
            out: () => "number",
            sim: (simEnv, token) => {
                const childReturnType = getReturnTypeOfAWord(token.childs[0]);
                if (typeof childReturnType === "string" && (childReturnType !== "string" && childReturnType[0] !== "word")) {
                    logError(token.childs[0].loc, `the return type of '${token.childs[0].txt}' is ${humanReadableType(token.childs[0].out)} but it should be a struct type or a string`);
                    exit();
                }
                if (childReturnType === "string" || isArrayLikeType(childReturnType) || childReturnType[0] === "word") {
                    const addr = stackPop(simEnv);
                    stackPop(simEnv); // get rif of the len
                    simEnv.dataStack.push(addr);
                }
            }
        },
        "str_join": {
            txt: ".",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 90,
            userFunction: false,
            ins: (token) => {
                assertChildNumber(token, 2);
                const childType1 = getReturnTypeOfAWord(token.childs[0]);
                const childType2 = getReturnTypeOfAWord(token.childs[1]);
                if (childType1 !== "string" && !(childType1 instanceof Array && childType1[0] === "word")) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be a word or a string, but it's '${humanReadableType(childType1)}'`);
                    exit();
                }
                if (childType2 !== "string" && !(childType2 instanceof Array && childType2[0] === "word")) {
                    logError(token.childs[1].loc, `'${token.childs[1].txt}' should be a word or a string, but it's '${humanReadableType(childType2)}'`);
                    exit();
                }
                return [childType1, childType2];
            },
            out: () => "string",
            sim: (simEnv, token) => {
                const addr2 = stackPop(simEnv);
                const len2 = stackPop(simEnv);
                const addr1 = stackPop(simEnv);
                const len1 = stackPop(simEnv);
                // if the two strings are adjacent then simply returns the address of the first and the sum of the lenghts
                if (addr2 === addr1 + len1) {
                    simEnv.dataStack.push(len1 + len2);
                    simEnv.dataStack.push(addr1);
                } else if (addr1 + len1 === simEnv.heapTop) {
                    // Extend the first operand in place, copying
                    // the second string's bytes directly instead
                    // of round-tripping through a JS string.
                    ensureSimMemory(simEnv, simEnv.heapTop + Math.max(len2, 1));
                    simEnv.memory.copyWithin(simEnv.heapTop, addr2, addr2 + len2);
                    simEnv.heapTop += Math.max(len2, 1);
                    simEnv.dataStack.push(len1 + len2);
                    simEnv.dataStack.push(addr1);
                } else {
                    const addr = simEnv.heapTop;
                    ensureSimMemory(simEnv, addr + Math.max(len1 + len2, 1));
                    simEnv.memory.copyWithin(addr, addr1, addr1 + len1);
                    simEnv.memory.copyWithin(addr + len1, addr2, addr2 + len2);
                    simEnv.heapTop = addr + Math.max(len1 + len2, 1);
                    simEnv.dataStack.push(len1 + len2);
                    simEnv.dataStack.push(addr);
                }
                // Concatenation result is synthetic even when it
                // extends the first operand in place: the
                // (address, length) key keeps the original
                // operand's provenance untouched.
                registerWordMetadata(simEnv, simEnv.dataStack.at(-1)!, len1 + len2,
                    syntheticWordMetadata(simEnv, token));
            }
        },
        "lenght": {
            txt: "#",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: (token) => {
                assertChildNumber(token, 1);
                const childType = getReturnTypeOfAWord(token.childs[0]);
                if (!(childType === "string" || childType?.[0] === "word" || isArrayLikeType(childType))) {
                    logError(token.loc, `'${token.txt}' length expects a string or an array`);
                    exit();
                }
                return [childType];
            },
            out: () => "number",
            sim: (simEnv, _token) => {
                stackPop(simEnv);
            }
        },
        "prog": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 150,
            userFunction: false,
            ins: () => [],
            out: token => {
                if (token.childs.length === 0) return "void";
                const lastChild = token.childs[token.childs.length - 1];
                const valueType = getReturnTypeOfAWord(lastChild);
                if (valueType === undefined) {
                    logError(lastChild.loc, `cannot determine the type of '${lastChild.txt}'`);
                    exit();
                }
                return valueType;
            },
            simPrelude: (simEnv, _ast) => {
                simEnv.addresses = [];
                simEnv.buffer = "";
                simEnv.dataStack = [];
                simEnv.ctxStack = [];
                simEnv.retStack = [];
                simEnv.memory = new Uint8Array(SIM_MEMORY_INITIAL);
                simEnv.heapTop = 0;
                simEnv.vars = {};

                // The string table image is cached and copied
                // in one go: storing every string char by char
                // on every macro expansion was most of the
                // simulator cost (the table only grows during
                // a compilation). Heap layout is unchanged.
                const image = stringTableHeapImage();
                ensureSimMemory(simEnv, image.bytes.length);
                simEnv.memory.set(image.bytes);
                simEnv.heapTop = image.bytes.length;
                for (let i = 0; i < image.offsets.length; i++) {
                    simEnv.vars["str" + i] = image.offsets[i];
                }
            },
            sim: (_simEnv, _token) => {

            },
        },
        "inc": incDecInstruction(1),
        "dec": incDecInstruction(-1),
        "struct": {
            txt: "struct",
            expectedArity: 2,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 5,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 2);
                const firstChild = token.childs[0];
                const secondChild = token.childs[1];
                const valueType = getReturnTypeOfAWord(secondChild);
                if (firstChild.internalValueType?.[0] !== "word") {
                    logError(firstChild.loc, `the first parameter of struct should be a 'word', but '${firstChild.txt}' is a ${humanReadableToken(firstChild.type)}`);
                    exit();
                }
                return [["word", "any"], valueType];
            },
            out: () => "void",
            preprocessTokens: (ast, _vocabulary) => {
                if (ast[1].type === "word") {
                    createLiteralFromToken(ast[1], ["word", "any"]);
                }
                if (ast[2].type === "block") {
                    ast[2].type = "record";
                }
                if (ast[2].type === "record") {
                    ast[2].structName = ast[1].txt;
                }
            },
            sim: () => { },
            simPreludeChild: () => {
                // childs does not generate asm
                return false;
            },
        },
        "arrow": {
            txt: "->",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 130,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 2);
                const structChild = token.childs[0];
                if (structChild.out === undefined) {
                    logError(structChild.loc, `'${structChild.txt}' type is undefined`);
                    exit();
                }
                if (typeof structChild.out === "string") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }
                return [structChild.out, ["word", "any"]];
            },
            out: token => {
                assertChildNumber(token, 2);
                const structChild = token.childs[0];
                if (structChild.out === undefined) {
                    logError(structChild.loc, `'${structChild.txt}' type is undefined`);
                    exit();
                }
                if (typeof structChild.out === "string" || isArrayLikeType(structChild.out) || structChild.out[0] === "addr" || structChild.out[0] === "word") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }
                const structName = structChild.out[1];
                const structDef = getWordDefinition(structChild.context, structName);
                if (structDef?.type !== "struct") {
                    logError(structChild.loc, `'${structChild.txt}' cannot find struct definition`);
                    exit();
                }

                const secondChild = token.childs[1];
                const componentName = secondChild.txt;
                let type;
                for (let i = 0; i < structDef.elements.length; i++) {
                    if (structDef.elements[i].name === componentName) {
                        type = structDef.elements[i].def;
                        break;
                    }
                }
                if (type === undefined) {
                    logError(secondChild.loc, `'${secondChild.txt}' is not part of ${structChild.txt}`);
                    exit();
                }

                return type.internalType;
            },
            preprocessTokens: (ast, vocabulary) => {
                if (ast[2].type === "word") {
                    createLiteralFromToken(ast[2], ["word", "any"]);
                } else if (ast[2].type === "set_word") {
                    createLiteralFromToken(ast[2], ["word", "any"]);
                    ast[1].type = "set_arrow";
                    addInstrData(ast[1], vocabulary);
                }
            },
            simPreludeChild: (_simEnv, _token, childNumber) => {
                if (childNumber === 1) return false;
                return true;
            },
            sim: (simEnv, token) => {
                const structChild = token.childs[0];
                if (structChild.out === undefined) {
                    logError(structChild.loc, `'${structChild.txt}' type is undefined`);
                    exit();
                }
                if (typeof structChild.out === "string" || isArrayLikeType(structChild.out) || structChild.out[0] === "addr" || structChild.out[0] === "word") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }

                const structName = structChild.out[1];
                const structDef = getWordDefinition(structChild.context, structName);
                if (structDef?.type !== "struct") {
                    logError(structChild.loc, `'${structChild.txt}' cannot find struct definition`);
                    exit();
                }

                if (structDef?.type !== "struct") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }

                const secondChild = token.childs[1];
                if (secondChild.out?.[0] !== "word") {
                    logError(secondChild.loc, `'${secondChild.txt}' is not a word`);
                    exit();
                }
                const componentName = secondChild.txt;
                let offset = 0;
                let type: VarDefinitionSpec | undefined = undefined;
                for (let i = 0; i < structDef.elements.length; i++) {
                    if (structDef.elements[i].name === componentName) {
                        type = structDef.elements[i].def;
                        break;
                    }
                    offset += sizeOfValueType(token.context!, structDef.elements[i].type, "sim", true, 1);
                }
                if (type === undefined) {
                    logError(secondChild.loc, `'${secondChild.txt}' is not part of ${structChild.txt}`);
                    exit();
                }
                simEnv.dataStack.push(stackPop(simEnv));
                simGetWordPointedByTOS(simEnv, type.internalType, offset * 8);
            }
        },
        "set_arrow": {
            txt: "",
            expectedArity: 3,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "infix",
            priority: 10,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 3);
                const structChild = token.childs[0];
                if (structChild.out === undefined) {
                    logError(structChild.loc, `'${structChild.txt}' type is undefined`);
                    exit();
                }
                if (typeof structChild.out === "string" || isArrayLikeType(structChild.out) || structChild.out[0] === "addr" || structChild.out[0] === "word") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }

                const structName = structChild.out[1];
                const structDef = getWordDefinition(structChild.context, structName);
                if (structDef?.type !== "struct") {
                    logError(structChild.loc, `'${structChild.txt}' cannot find struct definition`);
                    exit();
                }

                const componentChild = token.childs[1];
                const componentName = componentChild.txt;
                let type;
                for (let i = 0; i < structDef.elements.length; i++) {
                    if (structDef.elements[i].name === componentName) {
                        type = structDef.elements[i].def;
                        break;
                    }
                }
                if (type === undefined) {
                    logError(componentChild.loc, `'${componentChild.txt}' is not part of ${structName}`);
                    exit();
                }

                if (type.internalType === "byte") adaptLiteralToByte(token.childs[2], `the assignment to byte field '${componentName}'`);
                return [["usertype", structName], ["word", "any"], type.internalType];
            },
            out: () => {
                return "void";
            },
            simPreludeChild: (_simEnv, _token, n) => {
                if (n === 1) return false; //set word
                return true;
            },
            sim: (simEnv, token) => {
                const structChild = token.childs[0];
                if (structChild.out === undefined) {
                    logError(structChild.loc, `'${structChild.txt}' type is undefined`);
                    exit();
                }
                if (typeof structChild.out === "string" || isArrayLikeType(structChild.out) || structChild.out[0] === "addr" || structChild.out[0] === "word") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }
                const structName = structChild.out[1];
                const structDef = getWordDefinition(structChild.context, structName);
                if (structDef?.type !== "struct") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }

                const componentChild = token.childs[1];
                if (componentChild.out?.[0] !== "word") {
                    logError(componentChild.loc, `'${componentChild.txt}' is not a symbol`);
                    exit();
                }
                const componentName = componentChild.txt;
                let offset = 0;
                let type;
                for (let i = 0; i < structDef.elements.length; i++) {
                    if (structDef.elements[i].name === componentName) {
                        type = structDef.elements[i].def;
                        break;
                    }
                    offset += sizeOfValueType(token.context!, structDef.elements[i].type, "sim", true, 1);
                }
                if (type === undefined) {
                    logError(componentChild.loc, `'${componentChild.txt}' is not part of ${structChild.txt}`);
                    exit();
                }
                simSetWordPointedByTOS(simEnv, type.internalType, offset * 8);
            }

        },
        "new": {
            txt: "new",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: () => {
                return [["word", "any"], "record"];
            },
            out: token => {
                const structName = token.childs[0].txt;
                return ["usertype", structName];
            },
            preprocessTokens: (ast, _vocabulary) => {
                if (ast[1].type === "word") {
                    createLiteralFromToken(ast[1], ["word", "any"]);
                }
                if (ast[2].type === "block") {
                    ast[2].type = "record";
                }
            },
            sim: () => { },
            simPreludeChild: (_simEnv, _token, childNumber) => {
                if (childNumber === 0) return false;
                return true;
            }

        },
        "record": {
            txt: "",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 150,
            userFunction: false,
            ins: _token => {
                // const childNumber = token.childs.length;
                // if (childNumber === 0) return [];
                // //return new Array(childNumber).fill("void");
                // return token.childs.map(() => "void");
                console.log("should not be called ever!");
                exit();
            },
            out: () => "record",
            sim: (simEnv, token) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }

                const typeOfRecord = token.parent?.out!;
                if (typeof typeOfRecord === "string" || typeOfRecord?.[0] !== "usertype") {
                    logError(token.loc, `Type not correct for a struct ${humanReadableType(typeOfRecord)}, compiler error`);
                    exit();
                }
                const structName = typeOfRecord[1];
                const structDef = getWordDefinition(token.context, structName);
                if (structDef?.type !== "struct") {
                    logError(token.loc, `Cannot find the definition of ${structName}, compiler error`);
                    exit();
                }

                // The record was allocated in simPrelude, before
                // the children walk could move heapTop (a nested
                // record, a string or word literal in a field):
                // allocating here instead would leave the address
                // pushed by the prelude pointing at whatever the
                // children allocated first.
                let heapAdd = simEnv.recordAddresses.pop();
                if (heapAdd === undefined) {
                    const structSize = sizeOfValueType(token.context!, token!.parent!.out!, "sim", true);
                    heapAdd = simEnv.heapTop;
                    simEnv.heapTop += structSize * 8;
                }

                for (let i = 0; i < structDef.elements.length; i++) {
                    const component = structDef.elements[i];
                    const child = token.childs.find(child => child.txt === component.name);
                    const type = component.def.out;
                    const size = type?.[0] === "usertype" ? sizeOfValueType(token.context!, "addr", "sim") : sizeOfValueType(token.context!, type, "sim");
                    if (child) {
                        assertChildNumber(child, 1);
                        const componentElement = child.childs[0];
                        if (!areTypesEqual(type, getReturnTypeOfAWord(componentElement))) {
                            logError(child.loc, `Component should be of type ${humanReadableType(type)}, instead is ${humanReadableType(getReturnTypeOfAWord(componentElement))}`);
                            exit();
                        }
                        // Not forceExecute: the component is an ordinary
                        // expression, so the usual simPreludeChild
                        // skips apply (the struct name in a nested
                        // new, record field definitions, ...).
                        // Forcing them executed the nested struct
                        // name as a word literal and left its pair
                        // on the stack above the record address.
                        simNode(S.vocabulary, componentElement, false, simEnv, false);
                    }
                    for (let i = 0; i < size; i++) {
                        const number = child ? stackPop(simEnv) : 0;
                        if (number === undefined) {
                            logError(token.loc, `'${token.txt}' context stack underflow`);
                            exit();
                        }
                        storeNumberOnHeap(simEnv, number, heapAdd);
                        heapAdd += 8
                    }
                }

                // pop the context stack with the static context offset
                simEnv.ctxStack.pop();
                simEnv.pc = token.sibling ?? token.parent;
            },
            simPrelude: (simEnv, token) => {
                // at the start we make some space on the stack, for variables
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, sim error`);
                    exit();
                }

                if (token.context.parent === undefined) {
                    logError(token.loc, `the context of ${token.txt} is global ? sim error`);
                    exit();
                }
                //console.log("token:", token.txt);
                const addrOfStaticContext = token.context!.level <= 1 ? 0 : simEnv.ctxStack.length - sizeOfContextWithMetadata(token.context!.parent, "sim");
                simEnv.ctxStack.push(addrOfStaticContext);

                // Allocate the record now and push its address:
                // heapTop moves while the field definitions are
                // walked (nested records and literals allocate),
                // so the address must be reserved before that,
                // exactly as the classic prelude reserves it.
                const structSize = sizeOfValueType(token.context!, token!.parent!.out!, "sim", true);
                const recordAddress = simEnv.heapTop;
                simEnv.heapTop += structSize * 8;
                simEnv.recordAddresses.push(recordAddress);
                simEnv.dataStack.push(recordAddress);


            },
            simPreludeChild: () => false,
        },
        "array": {
            txt: "array",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 15,
            userFunction: false,
            ins: token => {
                if (token.childs.length === 1) {
                    const child = token.childs[0];
                    if (child.type === "array_block") return ["addr"];
                    if (child.type === "word_type") return [getReturnTypeOfAWord(child)];

                    logError(child.loc, `'${child.txt}' should be an array block ora a word type, but it's a ${humanReadableToken(child.type)}`);
                    exit();
                } else if (token.childs.length === 2) {
                    const firstChild = token.childs[0];
                    const firstChildType = getReturnTypeOfAWord(firstChild);
                    if (firstChildType !== "number") {
                        logError(firstChild.loc, `'${firstChild.txt}' should be a number, but it's a ${humanReadableType(firstChildType)}`);
                        exit();
                    }
                    const secondChild = token.childs[1];
                    if (!isTypeToken(secondChild)) {
                        logError(secondChild.loc, `'${secondChild.txt}' should be a type, but it's a ${humanReadableToken(secondChild.type)}`);
                        exit();
                    }
                    return ["number", getReturnTypeOfAWord(secondChild)];
                } else {
                    logError(token.loc, `'${token.txt}' is supposed to have one or two child but it has ${token.childs.length} childs`);
                    exit();
                }
            },
            out: (token) => {
                if (token.childs.length === 1) {
                    const firstChild = token.childs[0].childs[0];
                    return ["array", getReturnTypeOfAWord(firstChild)];
                } else if (token.childs.length === 2) {
                    const secondChild = token.childs[1];
                    return ["array", getReturnTypeOfAWord(secondChild)];
                } else {
                    logError(token.loc, `'${token.txt}' is supposed to have one or two child but it has ${token.childs.length} childs`);
                    exit();
                }
            },
            preprocessTokens: (sequence, vocabulary) => {
                if (sequence.length < 2) {
                    logError(sequence[0].loc, `'${sequence[0].txt}' expects at least one parameter but none found`);
                    exit();
                }
                const currentToken = sequence[0];
                const nextToken = sequence[1];
                if (nextToken.type === "block" || nextToken.type === "array_block") {
                    // array_block reaches here already formed
                    // when a definition enters a macro expansion
                    // as flattened tokens instead of text.
                    currentToken.expectedArity = 1;
                    nextToken.type = "array_block";
                    addInstrData(nextToken, vocabulary);
                    return;
                }

                if (isTypeToken(nextToken)) {
                    currentToken.expectedArity = 1;
                    currentToken.type = "array_type";
                    addInstrData(currentToken, vocabulary);
                    return;
                }

                if (sequence.length < 3) {
                    logError(sequence[0].loc, `'${sequence[0].txt}' expects at least two parameter but one found`);
                    exit();
                }

                if (nextToken.type === "array") {
                    sequence[0].type = "array_type";
                    addInstrData(sequence[0], vocabulary);
                    return;
                }
            },
            simPreludeChild: (_simEnv, _token, n) => {
                if (n === 1) return false;
                return true;
            },
            sim: (simEnv, token) => {
                if (token.childs.length === 1) return

                if (token.childs.length === 2) {
                    if (token.context === undefined) {
                        logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                        exit();
                    }

                    const secondChild = token.childs[1];
                    const secontChildType = getReturnTypeOfAWord(secondChild);
                    const structSize = sizeOfValueType(token.context, secontChildType, "sim");

                    const size = stackPop(simEnv);
                    simEnv.dataStack.push(size);
                    const totalSize = size * structSize * 8;
                    const address = simEnv.heapTop;
                    simEnv.heapTop += totalSize
                    simEnv.dataStack.push(address);
                } else {
                    logError(token.loc, `'${token.txt}' is supposed to have one or two child but it has ${token.childs.length} childs`);
                    exit();
                }
            }
        },
        "array_type": {
            txt: "",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 15,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                if (!isTypeToken(token.childs[0])) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be a Type but it's a ${humanReadableToken(token.childs[0].type)}`);
                    exit();
                }
                return [getReturnTypeOfAWord(token.childs[0])];
            },
            out: token => {
                assertChildNumber(token, 1);
                if (!isTypeToken(token.childs[0])) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be a Type but it's a ${humanReadableToken(token.childs[0].type)}`);
                    exit();
                }
                return ["array", getReturnTypeOfAWord(token.childs[0])];
            },
            sim: () => { }
        },
        "rom_array": {
            txt: "rom-array",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 15,
            userFunction: false,
            ins: token => {
                romArrayBytes(token);
                return ["byte", ["array", ["word", "any"]]];
            },
            out: token => {
                romArrayBytes(token);
                return ["romarray", "byte"];
            },
            preprocessTokens: (sequence, vocabulary) => {
                // rom-array Byte [values]: the value block is
                // data, not code, so it becomes a word_block:
                // literals keep their written form (decimal,
                // hex, binary, an optional !< cast) and no
                // element typecheck runs over them. Without a
                // value block the form is a type
                // (rom_array_type), as in a parameter
                // 'tab rom-array Byte.
                const next = sequence[1];
                if (next === undefined || !isTypeToken(next)) {
                    logError(sequence[0].loc, `rom-array expects an element type and a value block: rom-array Byte [14 46 72]`);
                    exit();
                }
                const values = sequence[2];
                if (values === undefined
                    || (values.type !== "block" && values.type !== "array_block"
                        && values.type !== "word_block")) {
                    sequence[0].type = "rom_array_type";
                    addInstrData(sequence[0], vocabulary);
                    return;
                }
                values.type = "word_block";
                addInstrData(values, vocabulary);
            },
            simPreludeChild: () => false,
            sim: (simEnv, token) => {
                // The simulator materialises the table on its
                // heap, like an array literal: same values,
                // same length, read through the same pair.
                // change still refuses it by type.
                const bytes = romArrayBytes(token);
                const address = simEnv.heapTop;
                ensureSimMemory(simEnv, address + bytes.length * 8);
                bytes.forEach((byte, i) => {
                    storeNumberOnHeap(simEnv, byte, address + i * 8);
                });
                simEnv.heapTop = address + bytes.length * 8;
                simEnv.dataStack.push(bytes.length);
                simEnv.dataStack.push(address);
            }
        },
        "rom_array_type": {
            txt: "",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 15,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                if (token.childs[0].type !== "byte") {
                    logError(token.childs[0].loc, `rom-array: only Byte elements are supported, not '${token.childs[0].sourceTxt}'`);
                    exit();
                }
                return ["byte"];
            },
            out: token => {
                assertChildNumber(token, 1);
                if (token.childs[0].type !== "byte") {
                    logError(token.childs[0].loc, `rom-array: only Byte elements are supported, not '${token.childs[0].sourceTxt}'`);
                    exit();
                }
                return ["romarray", "byte"];
            },
            sim: () => { }
        },
        "change": {
            txt: "change",
            expectedArity: 3,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 3);
                const arrayType = getReturnTypeOfAWord(token.childs[0]);
                if (isRomArrayType(arrayType)) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' is a ROM array and cannot be changed`);
                    exit();
                }
                if (typeof arrayType === "string" || arrayType[0] !== "array") {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array, it's a ${humanReadableType(arrayType)}`);
                    exit();
                }
                const indexType = getReturnTypeOfAWord(token.childs[1]);
                if (indexType === "long") {
                    logError(token.childs[1].loc, `'change' index must be Byte or Number, not Long`);
                    exit();
                }
                return [arrayType, indexType === "byte" ? "byte" : "number", arrayType[1]]
            },
            out: () => "void",
            simPreludeChild: (simEnv, token, n) => {
                if (n === 2) {
                    assertChildNumber(token, 3);
                    const arrayType = getReturnTypeOfAWord(token.childs[0]);
                    if (isRomArrayType(arrayType)) {
                        logError(token.childs[0].loc, `'${token.childs[0].txt}' is a ROM array and cannot be changed`);
                        exit();
                    }
                    if (typeof arrayType === "string" || arrayType[0] !== "array") {
                        logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array, it's a ${humanReadableType(arrayType)}`);
                        exit();
                    }
                    const sizeOfElement = sizeOfValueType(token.context!, arrayType[1], "sim", true, 1) * 8;

                    const index = stackPop(simEnv);
                    const address = stackPop(simEnv);
                    const length = stackPop(simEnv);
                    if (index < 0 || index >= length) {
                        logError(token.loc, `'${token.txt}' index ${index} is out of range [0..${length}]`);
                        exit();
                    }
                    simEnv.dataStack.push(address + index * sizeOfElement);
                }
                return true;
            },
            sim: (simEnv, token) => {
                assertChildNumber(token, 3);
                const arrayType = getReturnTypeOfAWord(token.childs[0]);
                if (isRomArrayType(arrayType)) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' is a ROM array and cannot be changed`);
                    exit();
                }
                if (typeof arrayType === "string" || arrayType[0] !== "array") {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array, it's a ${humanReadableType(arrayType)}`);
                    exit();
                }
                simSetWordPointedByTOS(simEnv, arrayType[1], 0);
            }
        },
        "at": {
            txt: "at",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 120,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 2);
                const childType = getReturnTypeOfAWord(token.childs[0]);
                if (!(childType === "string" || childType?.[0] === "word" || isArrayLikeType(childType))) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array or string, it's a ${humanReadableType(childType)}`);
                    exit();
                }
                const indexType = getReturnTypeOfAWord(token.childs[1]);
                if (indexType === "long") {
                    logError(token.childs[1].loc, `'at' index must be Byte or Number, not Long`);
                    exit();
                }
                return [childType, indexType === "byte" ? "byte" : "number"]
            },
            out: token => {
                assertChildNumber(token, 2);
                const arrayType = getReturnTypeOfAWord(token.childs[0]);
                if (!(arrayType === "string" || isArrayLikeType(arrayType) || (arrayType instanceof Array && arrayType[0] === "word"))) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array or string, it's a ${humanReadableType(arrayType)}`);
                    exit();
                }
                return arrayType === "string" || arrayType?.[0] === "word" ? "string" : arrayType[1];
            },
            sim: (simEnv, token) => {
                assertChildNumber(token, 2);
                const childType = getReturnTypeOfAWord(token.childs[0]);
                if (!(childType === "string" || isArrayLikeType(childType) || (childType instanceof Array && childType[0] === "word"))) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array or string or word, it's a ${humanReadableType(childType)}`);
                    exit();
                }
                if (isArrayLikeType(childType)) {
                    const sizeOfElement = sizeOfValueType(token.context!, childType[1], "sim", true, 1) * 8;
                    const index = stackPop(simEnv);
                    const address = stackPop(simEnv);
                    const len = stackPop(simEnv);

                    // 2024-03-21 This cannot stay: when there is a  parameter substitution in a macro
                    //            like 'a array Number => 'a array [0] we cannot infer the array lenght
                    // if (index < 0 || index >= len) {
                    //     logError(token.loc, `'${token.txt}' the index ${index} is out of array bounds [0..${len}]`);
                    //     exit();
                    // }

                    simEnv.dataStack.push(address + index * sizeOfElement);
                    simGetWordPointedByTOS(simEnv, childType[1], 0);
                } else {
                    const index = stackPop(simEnv);
                    const addr = stackPop(simEnv);
                    const len = stackPop(simEnv);

                    // 2024-03-21 This cannot stay: when there is a  parameter substitution in a macro
                    //            like 'a String => 'a "" we cannot infer the string lenght
                    // if (index < 0 || index >= len) {
                    //     logError(token.loc, `'${token.txt}' the index ${index} is out of string bounds [0..${len}]`);
                    //     exit();
                    // }
                    const newAddr = storeStringOnHeap(simEnv, String.fromCharCode(simEnv.memory[addr + index]));
                    registerWordMetadata(simEnv, newAddr, 1, syntheticWordMetadata(simEnv, token));
                    simEnv.dataStack.push(1);
                    simEnv.dataStack.push(newAddr);
                }
            },
        },
        "include": {
            txt: "include",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 5,
            userFunction: false,
            ins: () => ["string"],
            out: () => "void",
        },
        "return": {
            txt: "return",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 5,
            userFunction: false,
            ins: (token) => {
                assertChildNumber(token, 1);
                return [getReturnTypeOfAWord(token.childs[0])];
            },
            out: (token) => {
                assertChildNumber(token, 1);
                return getReturnTypeOfAWord(token.childs[0]);
            },
            sim: (simEnv, token) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (token.context.parent === undefined) {
                    logError(token.loc, `the context of '${token.txt}' is global?`);
                    exit();
                }

                // return should release all the contexts space until reach the ref block
                let context = token.context;
                let sizeToRelease = sizeOfContextWithMetadata(token.context, "sim");
                while (context.element?.type !== "ref_block" && context.parent !== undefined) {
                    context = context.parent;
                    sizeToRelease += sizeOfContextWithMetadata(context, "sim");
                    if (context.element === undefined) {
                        logError(token.loc, `'${token.txt}' is not inside a function`);
                        exit();
                    }
                    token = context.element;
                }

                simEnv.ctxStack.length -= sizeToRelease;
                const retToken = simEnv.retStack.pop();
                if (retToken === undefined) {
                    logError(token.loc, `'${token.txt}' ret stack underflow`);
                    exit();
                }
                return [retToken, true];
            }
        },
        "asm": {
            txt: "asm",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 40,
            userFunction: false,
            ins: (token) => {
                if (token.childs.length === 0) {
                    logError(token.loc, `'${token.txt}' is supposed to have at least one parameter`);
                    exit();
                }
                const codeTokenIndex = 0;
                if ((token.childs[codeTokenIndex].type !== "literal" || getReturnTypeOfAWord(token.childs[codeTokenIndex]) !== "string") && (token.childs[codeTokenIndex].type !== "array_block")) {
                    logError(token.childs[codeTokenIndex].loc, `'${token.childs[codeTokenIndex].txt}' is not a literal string nor an array of string`);
                    exit();
                }

                if (token.childs[codeTokenIndex].type === "array_block" || token.asmIns !== undefined) {
                    const { ins, out: _out } = getAsmSignature(token.childs[codeTokenIndex], token);
                    return ins;
                }
                return [getReturnTypeOfAWord(token.childs[codeTokenIndex])];
            },
            out: (token) => getAsmSignature(token.childs[0], token).out,
            preprocessTokens: (sequence, vocabulary) => {
                if (sequence[0].type === "asm") {
                    // prefix
                    if (sequence[1].type === "block") {
                        sequence[1].type = "array_block";
                        addInstrData(sequence[1], vocabulary);
                        return;
                    }
                } else if (sequence[1].type === "asm") {
                    // infix or postfix
                    if (sequence[2].type === "block") {
                        sequence[2].type = "array_block";
                        addInstrData(sequence[2], vocabulary);
                        return;
                    }
                }

            },
            sim: (simEnv, token) => {
                stackPop(simEnv);
                stackPop(simEnv);
            }
        },
        "error": {
            // error, in two forms with different arity (see
            // resolveErrorArity), returning the internal never
            // type so it works as statement and in expression
            // position:
            // - error Word String: compile-time only, inside a
            //   macro. Stops compilation reporting the message
            //   at the provenance location of the word passed
            //   (e.g. error vals at i "..." points at the
            //   offending captured token). Reaching runtime
            //   codegen is a clear compile error.
            // - error String: runtime trap. Blocks execution
            //   printing the message and this token's source
            //   position: exception in the simulator as target,
            //   print and halt on C64, print and exit(1) on
            //   FreeBSD. Executed inside a macro at compile
            //   time it is a clear misuse error.
            txt: "error",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            preprocessTokens: (ast) => {
                const token = ast[0];
                if (token.type === "error" && token.childs.length === 0) {
                    token.expectedArity = resolveErrorArity(token, ast[1], ast[2]);
                    token.expectedArityOut = 1;
                }
            },
            ins: (token) => token.childs.length === 2 ? [["word", "any"], "string"] : ["string"],
            out: () => "never",
            sim: (simEnv, token) => {
                const msgAddr = stackPop(simEnv);
                const msgLen = stackPop(simEnv);
                const message = readStringFromHeap(simEnv, msgAddr, msgLen);
                if (token.childs.length === 2) {
                    const wordAddr = stackPop(simEnv);
                    const wordLen = stackPop(simEnv);
                    if (!simEnv.compileTimeMacro) {
                        throw new MacroCompileError(
                            "error with a Word argument can only be used inside a macro at compile time",
                            token.loc);
                    }
                    const metadata = lookupWordMetadata(simEnv, wordAddr, wordLen);
                    throw new MacroCompileError(message,
                        metadata?.loc ?? simEnv.macroCallLoc ?? token.loc);
                }
                if (simEnv.compileTimeMacro) {
                    throw new MacroCompileError(
                        `error "${message}" executed inside a macro at compile time: use error word "message" to stop compilation, or splice error "message" into the expansion for a runtime trap`,
                        token.loc);
                }
                throw new MacroCompileError(message, token.loc);
            },
        },
        "gensym": {
            // gensym: usable inside a macro body at compile
            // time; returns a Word (__g1, __g2, ...) unique
            // across the whole compilation, so macro
            // temporaries cannot collide with caller names or
            // with nested expansions. The __ prefix is reserved:
            // user source may neither define nor reference such
            // names (see tokenizer), so a generated name cannot
            // be written or guessed in user code. It never
            // generates runtime code: reaching codegen is a
            // compile error, like error with a Word. In a plain
            // simulator program it simply returns the unique
            // word, which is harmless and useful for testing.
            txt: "gensym",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: () => [],
            out: () => ["word", "any"],
            sim: (simEnv, token) => {
                const name = `__g${++S.gensymIndex}`;
                simEnv.dataStack.push(name.length);
                const addr = storeStringOnHeap(simEnv, name);
                registerWordMetadata(simEnv, addr, name.length, {
                    loc: token.loc,
                    origin: "gensym",
                    expansionId: simEnv.expansionId,
                    scope: token.context,
                });
                simEnv.dataStack.push(addr);
            },
        },
        "any": {
            txt: "any",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: true,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => ["word", "any"],
            sim: (_simEnv, _token) => { }
        },
        "postfix": {
            txt: "postfix",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            sim: (_simEnv, _token) => { }
        },
        "infix": {
            txt: "infix",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            sim: (_simEnv, _token) => { }
        },
        "prefix": {
            txt: "prefix",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            sim: (_simEnv, _token) => { }
        },
        "priority": {
            txt: "priority",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => ["number"],
            out: () => "void",
            sim: (simEnv, _token) => { stackPop(simEnv) }
        },
        // Definition directive, like infix/postfix/priority:
        // only meaningful as the first word of a function
        // definition body, 'name :[ naked asm [...] ], where
        // setFunctionDefinition validates it and marks the
        // definition spec. Anywhere else parse() rejects it.
        "naked": {
            txt: "naked",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            sim: (_simEnv, _token) => { }
        },
        // Definition directives bypassing the zp inlining
        // heuristic: 'name :[ inline 'x Number x + 1 ] forces
        // inlining at eligible zp call sites, noinline
        // prevents it. Like naked, only meaningful inside a
        // function definition body, where
        // setFunctionDefinition validates them; anywhere else
        // parse() rejects them. Classic code generation and
        // the simulator accept and ignore them.
        "inline": {
            txt: "inline",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            sim: (_simEnv, _token) => { }
        },
        "noinline": {
            txt: "noinline",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            sim: (_simEnv, _token) => { }
        },
        // The simulator body of a naked definition:
        // 'name :[ naked sim '[ ... ] asm [...] ]. sim is a
        // keyword of the language; it must precede a quoted
        // block (unquoted, the block would be executed as a
        // statement of the definition). At registration the
        // quoted block is grouped and typechecked in the
        // definition context and replaces the word_block as
        // the single child, a group marked simBody. The
        // simulator executes that group as the function
        // body when the naked function is called; code
        // generation emits nothing for it. parse() rejects
        // sim outside a naked definition.
        "sim": {
            txt: "sim",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 100,
            userFunction: false,
            ins: (token) => [token.childs[0]?.out ?? ["array", ["word", "any"]]],
            out: () => "void",
            sim: (_simEnv, _token) => { }
        },

    }
    return voc;
}

function traverseAst(ast: AST, filter: (t: Token) => boolean, prevent: (t: Token) => boolean): Token[] {
    const ret: Token[] = [];
    for (let i = 0; i < ast.length; i++) {
        const token = ast[i];
        if (prevent(token)) continue;
        if (filter(token)) ret.push(token);
        ret.push(...traverseAst(token.childs, filter, prevent));
    }
    return ret;
}

function resetRecurFunctionIndex(token: Token) {
    const refBlocks = traverseAst(token.childs, token => token.type === "ref_block", _token => false);
    refBlocks.forEach(refBlock => refBlock.functionIndex = undefined);
}

function getReturnValueByRefBlock(block: Token): ValueType {
    if (block.type !== "ref_block") {
        logError(block.loc, `the token '${block.txt}' is not a REF_BLOCK`);
        exit();
    }
    if (block.childs.length === 0) return "void";

    // getTokensByTypeRecur recurs only in BLOCK not in REF_BLOCK
    // so every return here is related to the ref block as parameter
    const returns = getTokensByTypeRecur(block, "return");
    // Definition directives carry no value: a directive after
    // the final expression does not make the function void.
    const lastChild = block.childs.filter(child =>
        child.type !== "inline" && child.type !== "noinline"
        && child.type !== "naked" && child.type !== "infix"
        && child.type !== "postfix" && child.type !== "prefix"
        && child.type !== "priority").at(-1);
    if (lastChild && lastChild?.type !== "return") {
        returns.unshift(lastChild);
    }
    if (returns.length === 0) {
        logError(block.loc, `Cannot determine the type of '${block.txt}'`);
        exit();
    }

    // A literal on one return path adapts to byte when another
    // return path of the same function already returns a byte:
    // the byte type is declared there, not by the literal.
    if (returns.some(token => getReturnTypeOfAWord(token) === "byte")) {
        for (const token of returns) {
            const literal = token.type === "return" ? token.childs[0] : token;
            if (literal && adaptLiteralToByte(literal, "a function returning byte on another path")) {
                if (token.type === "return") {
                    token.out = "byte";
                    token.ins = ["byte"];
                }
            }
        }
    }

    const returnTypes = returns.map(token => getReturnTypeOfAWord(token));
    const firstType = returnTypes.find(type => type !== "never") ?? "never";
    for (let i = 1; i < returns.length; i++) {
        const currentReturnType = returnTypes[i];
        if (currentReturnType !== "never" && !areTypesEqual(firstType, currentReturnType)) {
            logError(returns[0].loc, `return types mismatch: '${returns[0].txt}' returns ${humanReadableType(firstType)}...`);
            logError(returns[i].loc, `... while '${returns[i].txt}' returns ${humanReadableType(currentReturnType)}`);
            exit();
        }
    }
    return firstType;

}

export function getReturnValueByBlock(block: Token): ValueType {

    if (block.type !== "block" && block.type !== "ref_block" && block.type !== "prog"
        && block.type !== "record" && block.type !== "word_block") {
        logError(block.loc, `the token '${block.txt}' is not a BLOCK or REF_BLOCK or PROG!`);
        exit();
    }
    if (block.type === "word_block") return ["array", ["word", "any"]];

    for (let i = 0; i < block.childs.length - 1; i++) {
        if (block.childs[i].type === "return") {
            logError(block.childs[i + 1].loc, `'${block.childs[i + 1].txt}' is unreachable code`);
            exit();
        } else if (block.childs[i].out !== "void" && block.childs[i].out !== "never") {
            dumpAst(block);
            logError(block.childs[i].loc, `the expression '${block.childs[i].txt}' should not return unhandled data, currently it returns ${humanReadableType(block.childs[i].out)}`);
            exit();
        }
    }
    if (block.type === "ref_block") return getReturnValueByRefBlock(block);

    const lastChild = block.childs.at(-1);
    if (lastChild === undefined || lastChild.type === "return") return "void";

    const lastChildType = lastChild.out;
    if (lastChildType === undefined) {
        logError(lastChild.loc, `the return type of '${lastChild.txt}' is undefined`);
        exit();
    }
    return lastChildType;
}

export function getReturnValueByGroup(group: Token): ValueType {
    for (let i = 0; i < group.childs.length - 1; i++) {
        if (group.childs[i].type === "return") {
            logError(group.childs[i + 1].loc, `'${group.childs[i + 1].txt}' is unreachable code`);
            exit();
        } else if (group.childs[i].out !== "void" && group.childs[i].out !== "never") {
            logError(group.childs[i].loc, `the expression '${group.childs[i].txt}' should not return unhandled data, currently it returns ${humanReadableType(group.childs[i].out)}`);
            exit();
        }
    }
    const lastChild = group.childs.at(-1);
    if (lastChild === undefined || lastChild.type === "return") return "void";
    if (lastChild.out === undefined) {
        logError(lastChild.loc, `the return type of '${lastChild.txt}' is undefined`);
        exit();
    }
    return lastChild.out;
}

export function getTokensRecur(token: Token, pred: (token: Token) => boolean): Token[] {
    const wordUsed = token.childs.filter(pred);
    //const wordUsedByChild = token.childs.filter(child => child.type === "block").map(child => getTokensRecur(child, pred));
    const wordUsedByChild = token.childs.map(child => getTokensRecur(child, pred));
    return wordUsed.concat(wordUsedByChild.flat());
}

export function getTokensByTypeRecur(token: Token, type: TokenType): Token[] {
    return getTokensRecur(token, (token: Token) => token.type === type);

    // const wordUsed = token.childs.filter(child => child.type === type);
    // const wordUsedByChild = token.childs.filter(child => child.type === "block").map(child => getTokensByTypeRecur(child, type));
    // return wordUsed.concat(wordUsedByChild.flat());
}

export function createLiteralFromToken(token: Token, valueType: ValueType | undefined) {
    token.type = "literal";
    token.internalValueType = valueType;
    token.ins = [];
    token.originalOutType = token.out;
    token.out = valueType;
    token.position = "prefix";
    token.priority = 1000;
    token.isUserFunction = false;
    token.childs = [];
}

export function addInstrData(token: Token, vocabulary: Vocabulary) {
    const instr = vocabulary[token.type];
    if (instr) {
        token.expectedArity = instr.expectedArity;
        token.expectedArityOut = instr.expectedArityOut;
        token.grabFromStack = instr.grabFromStack;
        token.ins = undefined;
        token.out = undefined;
        token.position = instr.position;
        token.priority = instr.priority;
        token.isUserFunction = false;
    }
}

// SIM

export function registerWordMetadata(simEnv: SimEnvironment, addr: number, len: number, metadata: WordMetadata) {
    simEnv.wordMetadata.set(`${addr},${len}`, metadata);
}

export function lookupWordMetadata(simEnv: SimEnvironment, addr: number, len: number): WordMetadata | undefined {
    return simEnv.wordMetadata.get(`${addr},${len}`);
}

// Provenance for a word value born at `token`: the metadata the
// token already carries (captured source tokens, marked by
// doMacro) wins; otherwise a word literal in a macro body is
// template, and in a target program it is source.
export function bornWordMetadata(simEnv: SimEnvironment, token: Token): WordMetadata {
    if (token.metadata) {
        return token.asmIns !== undefined
            ? { ...token.metadata, asmIns: token.asmIns }
            : token.metadata;
    }
    return {
        loc: token.loc,
        origin: simEnv.compileTimeMacro ? "template" : "source",
        expansionId: simEnv.expansionId,
        scope: token.context,
        asmIns: token.asmIns,
    };
}

function syntheticWordMetadata(simEnv: SimEnvironment, token: Token): WordMetadata {
    return {
        loc: simEnv.macroCallLoc ?? token.loc,
        origin: "synthetic",
        expansionId: simEnv.expansionId,
        scope: token.context,
    };
}

export function buildLinks(token: Token, parent: Token | undefined) {

    token.parent = parent;

    if (token.type === "ref_block" && !token.parameterReversed) {
        // reorder the child: first the params in reverse order, then the other childs
        const params = token.childs
            .filter(isParameter)
            .reverse();
        const nonParams = token.childs
            .filter(t => !isParameter(t));
        token.childs = params.concat(nonParams);
        token.parameterReversed = true;
    }
    // else if (token.type === "array_block" && !token.parameterReversed) {
    //     token.childs = token.childs.reverse();
    //     token.parameterReversed = true;
    // }

    for (let i = 0; i < token.childs.length; i++) {
        token.childs[i].parent = token;
        token.childs[i].sibling = i < token.childs.length - 1 ? token.childs[i + 1] : undefined;
        token.childs[i].index = i;
        token.childs[i].functionIndex = undefined;
        token.childs[i].auxSimValue = undefined;
        buildLinks(token.childs[i], token);
    }

}

// Simulator memory used to be a fresh 640 MB array on every
// macro expansion (and again in the prog prelude): allocation
// and GC of those arrays, plus re-storing the whole string
// table char by char, was most of the simulator cost in
// compile-time macro execution. Memory now starts small and
// grows on demand up to the same 640 MB cap, so heap layout
// and the out-of-memory limit are unchanged.
export const SIM_MEMORY_INITIAL = 64 * 1024;

const SIM_MEMORY_MAX = 640 * 1024 * 1024;

function ensureSimMemory(simEnv: SimEnvironment, end: number) {
    if (end <= simEnv.memory.length) return;
    if (end > SIM_MEMORY_MAX) {
        logError(simEnv.pc!.loc, `'${simEnv.pc!.txt}' out of memory!`);
        exit();
    }
    let size = Math.max(simEnv.memory.length * 2, SIM_MEMORY_INITIAL);
    while (size < end) size *= 2;
    const memory = new Uint8Array(Math.min(size, SIM_MEMORY_MAX));
    memory.set(simEnv.memory);
    simEnv.memory = memory;
}

function stringTableHeapImage(): { bytes: Uint8Array, offsets: number[] } {
    let cache = S.stringTableImageCache;
    if (cache === undefined || cache.table !== S.stringTable || cache.count > S.stringTable.length) {
        cache = { table: S.stringTable, count: 0, bytes: new Uint8Array(0), offsets: [] };
        S.stringTableImageCache = cache;
    }
    if (cache.count < S.stringTable.length) {
        let total = cache.bytes.length;
        for (let i = cache.count; i < S.stringTable.length; i++) {
            cache.offsets.push(total);
            total += Math.max(S.stringTable[i].length, 1);
        }
        const bytes = new Uint8Array(total);
        bytes.set(cache.bytes);
        for (let i = cache.count; i < S.stringTable.length; i++) {
            const str = S.stringTable[i];
            const offset = cache.offsets[i];
            for (let j = 0; j < str.length; j++) bytes[offset + j] = str.charCodeAt(j);
        }
        cache.bytes = bytes;
        cache.count = S.stringTable.length;
    }
    return cache;
}

export function storeStringOnHeap(simEnv: SimEnvironment, str: string) {
    const ret = simEnv.heapTop;
    // Allocate at least one byte even for the empty string, so
    // every registered word owns its (address, length) key and
    // successive empty words do not share an address.
    ensureSimMemory(simEnv, ret + Math.max(str.length, 1));
    for (let i = 0; i < str.length; i++) {
        simEnv.memory[ret + i] = str.charCodeAt(i);
    }
    simEnv.heapTop = ret + Math.max(str.length, 1);
    return ret;
}

export function readStringFromHeap(simEnv: SimEnvironment, addr: number, len: number) {
    // Reading never-written heap reads zeros, as it did when
    // the whole 640 MB was allocated up front.
    if (addr >= 0 && addr < SIM_MEMORY_MAX) {
        ensureSimMemory(simEnv, Math.min(addr + len, SIM_MEMORY_MAX));
    }
    let ret = "";
    for (let i = addr; i < addr + len; i += 8192) {
        ret += String.fromCharCode(...simEnv.memory.subarray(i, Math.min(i + 8192, addr + len)));
    }
    return ret;
}

function storeNumberOnHeap(simEnv: SimEnvironment, num: number, address: number | undefined): number {
    let addr = address ?? simEnv.heapTop;
    ensureSimMemory(simEnv, addr + 8);
    // BigInt byte extraction: JS >> is 32-bit and would
    // corrupt values past 2^31 on the 64-bit target.
    let value = BigInt(Math.trunc(num)) & ((1n << 64n) - 1n);
    for (let i = 0; i < 8; i++) {
        simEnv.memory[addr + i] = Number(value & 255n);
        value >>= 8n;
    }
    if (address === undefined) simEnv.heapTop = addr + 8;
    return addr;
}

export function readNumberFromHeap(simEnv: SimEnvironment, addr: number): number {
    if (addr >= 0 && addr < SIM_MEMORY_MAX) {
        ensureSimMemory(simEnv, Math.min(addr + 8, SIM_MEMORY_MAX));
    }
    let ret = 0n;
    for (let i = 7; i >= 0; i--) {
        ret = (ret << 8n) + BigInt(simEnv.memory[addr + i]);
    }
    return Number(ret);
}

export function stackPop(simEnv: SimEnvironment): number {
    const ret = simEnv.dataStack.pop();
    if (ret === undefined) {
        logError(simEnv.pc!.loc, `'${simEnv.pc!.txt}' stack underflow`);
        exit();
    }
    return ret;
}

export function emit(simEnv: SimEnvironment, code: number) {
    if (code === 10) {
        console.log(simEnv.buffer);
        simEnv.buffer = "";
    } else {
        simEnv.buffer += String.fromCharCode(code);
    }
}
