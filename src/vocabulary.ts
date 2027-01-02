// Instruction definitions: how each word is written
// (position, priority, arity), typed (ins/out) and
// simulated (sim bodies). The simulator runtime those
// bodies call lives in src/sim.ts; code generation lives
// in the backends, never here. Imports ./ast.ts and
// ./sim.ts; the parser type checker is reached through
// the callback registered by the facade, never by
// importing ../cazz.ts or ./parser.ts. See
// docs/refactor-plan.md, stages 5 and 6.

import {
    S, adaptArrayLiteralElements, cowVarsDefinition, adaptLiteralToByte, adaptLiteralToType, areTypesEqual, assertChildNumber, bitwiseOperandTypes, bitwiseOutType,
    bnotOperandType, containsDerivedType, containsSyntaxType, DERIVED_BASES, dumpAst, exit, findSuitableSignature, getAsmSignature,
    getAsmVarName, getFunctionIndex, getReturnTypeOfAWord, getVarNamesInText, getWordDefinition,
    getWordOffsetAndLevel, givenTypeOfAWord, humanReadableToken, humanReadableType, isArrayLikeType,
    isArraySyntaxType, isDerivedType, isParameter, isRomArrayType, isSyntaxType, isTypeToken, logError, LONG_MASK, MacroCompileError,
    maskForType, nakedDefinitionOf, numericOperandTypes, numericRank, parseLiteralBigInt,
    printModeOf, promoteNumeric, isNumericValueType, isPair64Type, isSignedType, signedValue, syntaxHeadText, syntaxTypeText, widthForType, romArrayBytes, sizeOfContext, sizeOfContextWithMetadata,
    signatureDisplayIns, sizeOfValueType, tokenToString, wrapByte, wrapForType, wrapLong,
    wrapNumber,
} from "./ast.ts";
import type {
    AST, ForeachInfo, Instruction, Token, TokenType,
    ValueType, VarDefinitionSpec, VarDefinitionValue, Vocabulary, WordMetadata,
} from "./ast.ts";
import {
    bitwiseSimValue, bornWordMetadata, comparisonSimOperands, emit, ensureSimMemory,
    foreachFieldSimFieldCount, foreachSimElementSize, foreachSimHiddenGet, foreachSimHiddenSet, foreachSimWriteBinders, foreachFieldSimWriteBinders,
    getValueDefinition, lookupWordMetadata, materializeTemplateToken, pushSyntaxArray, readNumberFromHeap,
    readStringFromHeap, registerSyntaxValue, registerWordMetadata, sim, simGetAddressOfStaticContext, syntaxValueToken,
    simGetIndexFromOffsetAndLevel, simGetValueFromOffsetAndLevel, simGetWordGlobal,
    simGetWordLocal, simGetWordPointedByTOS, simGetWordValue, simPrintValue, simSetWordGlobal,
    simSetWordLocal, simSetWordPointedByTOS, SIM_MEMORY_INITIAL, SIM_MEMORY_MAX, spliceArrayWordElements, stackPop, simPopTyped, simPushTyped, convertRaw,
    storeNumberOnHeap, storeStringOnHeap, stringTableHeapImage, syntheticWordMetadata,
    traceMacroAssignment, unknownGuardRead, unknownGuardRuntime, unknownGuardWrite,
} from "./sim.ts";

// The parser type checker is needed by incDecInstruction,
// whose ins desugars a field/element target and
// type-checks the rewritten form. It is registered once
// by the facade at module load, like the compileNode
// callbacks of stages 3 and 4; unregistered use is a
// programming error.
export type TypeCheckFunction = (token: Token, vocabulary: Vocabulary) => void;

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
// a macro), error Syntax String (same, position from the
// node) and error String (runtime trap). The form is decided
// from the first argument before grouping: a string literal or
// a String value is the runtime form; a word literal, a Word
// or Syntax value, or an array element of those (vals at i,
// at being infix) is the compile-time form. Anything else is
// a clear error: assign the value to a typed variable first.
export function resolveErrorArity(token: Token, next: Token | undefined, following: Token | undefined): number {
    if (next === undefined) {
        logError(token.loc, `'error' expects a String message, or a Word or Syntax and a String message inside a macro`);
        exit();
    }
    if (next.out === "string") return 1;
    if (next.out instanceof Array && (next.out[0] === "word" || next.out[0] === "syntax")) return 2;
    if (next.type === "literal") {
        if (next.internalValueType === "string") return 1;
        if (next.internalValueType instanceof Array && next.internalValueType[0] === "word") return 2;
    }
    if (next.type === "cast_string" || next.type === "str_join") return 1;
    if (next.type === "cast_word" || next.type === "cast_syntax") return 2;
    if (next.type === "word") {
        const varDef = getWordDefinition(next.context, next.txt);
        if (varDef?.type === "value") {
            if (varDef.out === "string") return 1;
            if (varDef.out instanceof Array && (varDef.out[0] === "word" || varDef.out[0] === "syntax")) return 2;
            if (following?.type === "at" && varDef.out instanceof Array && varDef.out[0] === "array") {
                const element = varDef.out[1];
                if (element instanceof Array && (element[0] === "word" || element[0] === "syntax")) return 2;
                if (element === "string") return 1;
            }
        }
        if (varDef?.type === "function") {
            const outs = varDef.signatures.map(signature => signature.out);
            if (outs.every(out => out === "string")) return 1;
            if (outs.every(out => out instanceof Array && (out[0] === "word" || out[0] === "syntax"))) return 2;
        }
    }
    logError(token.loc, `cannot tell which form of 'error' this is from '${next.sourceTxt}': use error "message" at runtime, or error word "message" inside a macro (assign the first argument to a typed String, Word or Syntax variable if it is a complex expression)`);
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
    // A foreach already grouped where it was captured
    // (a loop body element spliced into the expansion)
    // carries its four children; the sequence slice
    // after it is the following statement, not its
    // binders and body. The clone cleared foreachInfo,
    // so preprocess runs again on the children, reusing
    // the binder definitions the capture carried over.
    if (token.childs.length === 4) ast = [token, ...token.childs];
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
    if (iterable.type === "word" && iterable.childs.length === 0
        && !iterable.preGrouped && iterable.out === undefined) {
        const varDef = getWordDefinition(iterable.context, iterable.txt);
        if (varDef === undefined) {
            logError(iterable.loc, `foreach iterable '${iterable.txt}' is not defined`);
            exit();
        }
        if (varDef.type !== "value") {
            logError(iterable.loc, `foreach iterable '${iterable.txt}' is a function, not an array or a string: call it, or assign its result to a variable first`);
            exit();
        }
        iterableType = varDef.internalType;
    } else if (iterable.type === "literal" && iterable.internalValueType === "string") {
        iterableType = "string";
    } else {
        // A grouped expression: the parser cut it by arity
        // balance and grouped it before the body, so its
        // type is the type it produces. A type that is
        // still any (an overloaded call no signature fits,
        // a deferred macro whose expansion type is not
        // known here) cannot declare the element binder:
        // refuse clearly instead of guessing an element
        // type, and name the way out.
        if (iterable.type === "block" && (iterable.ins?.length ?? 0) > 0) {
            logError(iterable.loc, `foreach iterable block '${iterable.sourceTxt}' declares parameters, so it is not an array or a string value`);
            exit();
        }
        let produced: ValueType | undefined = iterable.out;
        if (produced === undefined && iterable.type === "word") {
            const varDef = getWordDefinition(iterable.context, iterable.txt);
            if (varDef?.type === "function") {
                produced = findSuitableSignature(
                    iterable.childs, varDef.signatures)?.out;
            }
        }
        if (produced === undefined || (produced as string) === "any"
            || (produced instanceof Array && produced[0] === "syntax")) {
            logError(iterable.loc, `foreach cannot tell the type of the iterable expression '${iterable.sourceTxt}', so it cannot type the element binder: assign it to a typed variable first, or cast it`);
            exit();
        }
        iterableType = produced;
    }
    let elementType: ValueType;
    if (iterableType === "string") {
        elementType = "string";
    } else if (isArrayLikeType(iterableType)) {
        elementType = iterableType[1];
    } else {
        logError(iterable.loc, `foreach iterable '${iterable.sourceTxt}' should be an array or a string, it's a ${humanReadableType(iterableType)}`);
        exit();
    }

    const outerContext = token.context;
    if (outerContext === undefined) {
        logError(token.loc, `foreach has no context, compiler error`);
        exit();
    }
    const bodyContext = body.context;
    // A regrouped capture clone carries the binder
    // definitions from the first preprocess: reuse them
    // when the type agrees, instead of redefining.
    const binderAlreadyDefined = (name: string | undefined, type: ValueType) => {
        if (name === undefined) return true;
        const existing = bodyContext.varsDefinition[name];
        if (existing === undefined) return false;
        if (existing.type === "value"
            && areTypesEqual(existing.internalType, type)) return true;
        logError(token.loc, `foreach binder '${name}' is already defined in the body context, compiler error`);
        exit();
    };
    const indexDefined = binderAlreadyDefined(indexName, "number");
    const valueDefined = binderAlreadyDefined(valueName, elementType);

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
    // Only a rom-array variable takes the lean scan: it
    // reads the variable's slot (or its static table). A
    // rom-array expression snapshots its pair into the
    // classic cursor instead, so its hidden slots are
    // real RAM, not simulator state.
    const leanRom = isRomArrayType(iterableType) && !bodyHasReturn(body)
        && iterable.type === "word" && iterable.childs.length === 0;
    const hiddenDef = (name: string, type: ValueType, simOnly = false) => {
        const defToken: Token = { ...token, txt: name, sourceTxt: name, childs: [] };
        cowVarsDefinition(outerContext)[name] = syntheticDef(type, defToken, outerGlobal, simOnly);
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
        cowVarsDefinition(bodyContext)[name] = syntheticDef(type, defToken, false);
    };
    if (indexName !== undefined && !indexDefined) {
        binderDef(indexBinder, indexName, "number");
    }
    if (!valueDefined) binderDef(valueBinder, valueName, elementType);

    token.foreachInfo = info;
}


function preprocessForeachField(ast: AST, vocabulary: Vocabulary) {
    const token = ast[0];
    if (token.foreachFieldInfo !== undefined) return; // idempotent
    if (ast.length < 6) {
        logError(token.loc, `foreach-field expects a struct value, three binders and a body block: foreach-field persona nome tipo valore [ ... ]`);
        exit();
    }
    const arg = ast[1];
    const body = ast[5];
    if (body.type !== "block" || body.context === undefined) {
        logError(body.loc, `foreach-field expects a body block [ ... ] after the binders, but '${body.sourceTxt}' is not a block`);
        exit();
    }
    const binderName = (binder: Token, role: string) => {
        // Plain binder name: position decides, like a macro
        // Word ordinal (preprocess runs before the grouping
        // slot coercion reaches the binder tokens).
        if (binder.type === "word") {
            binder.type = "literal";
            binder.sourceTxt = `'${binder.txt}'`;
            binder.internalValueType = ["word", "any"];
            binder.out = ["word", "any"];
            binder.ins = [];
            binder.expectedArity = 0;
            binder.expectedArityOut = 1;
            binder.childs = [];
        }
        if (binder.type !== "literal" || binder.internalValueType === undefined
            || typeof binder.internalValueType === "string"
            || binder.internalValueType[0] !== "word") {
            logError(binder.loc, `foreach-field expects the ${role} binder as a plain name, but '${binder.sourceTxt}' is not one`);
            exit();
        }
        if (Object.values(vocabulary).some(instr => instr.txt === binder.txt)) {
            logError(binder.loc, `foreach-field ${role} binder '${binder.txt}' is a vocabulary word and cannot be defined`);
            exit();
        }
        return binder.txt;
    };
    const nomeName = binderName(ast[2], "nome");
    const tipoName = binderName(ast[3], "tipo");
    const valoreName = binderName(ast[4], "valore");
    if (new Set([nomeName, tipoName, valoreName]).size !== 3) {
        logError(token.loc, `foreach-field binders must have distinct names, got '${nomeName}' '${tipoName}' '${valoreName}'`);
        exit();
    }

    // First argument: a struct value variable (or a function
    // returning one), or an array Word carrying a struct
    // field block (the valore of an outer foreach-field,
    // resolved in the simulator). A grouped struct
    // expression ([pt], [make-persona]) is an ordinary
    // value position like any other: its produced type
    // names the struct, and the simulator snapshots the
    // address it leaves on the stack.
    let structName: string | undefined;
    let argType: ValueType;
    let argExpr = arg;
    while ((argExpr.type === "group" || argExpr.type === "block")
        && argExpr.childs.length === 1) {
        argExpr = argExpr.childs[0];
    }
    if (argExpr.type !== "word") {
        // A grouped field path ([pt/loc]) reaches
        // preprocess as an ungrouped block sequence:
        // derive the field type from the struct
        // definition and stamp it on the block, the
        // grouping later executes the arrow itself.
        const arrowPattern = arg.type === "block"
            && arg.childs.length === 3
            && arg.childs[0].type === "word"
            && arg.childs[1].type === "arrow"
            && arg.childs[2].type === "word"
            ? arg.childs : undefined;
        argType = arrowPattern !== undefined
            ? (() => {
                const structType = getReturnTypeOfAWord(
                    arrowPattern[0]);
                if (!(structType instanceof Array
                    && structType[0] === "usertype")) {
                    return structType;
                }
                const structDef = getWordDefinition(
                    arg.context, structType[1]);
                const element = structDef?.type === "struct"
                    ? structDef.elements.find(e =>
                        e.name === arrowPattern[2].txt)
                    : undefined;
                return element?.def.internalType
                    ?? getReturnTypeOfAWord(arg);
            })()
            : argExpr.type === "literal"
                ? argExpr.out ?? argExpr.internalValueType
                    ?? "number"
                : getReturnTypeOfAWord(arg);
        if (!(argType instanceof Array
            && (argType[0] === "usertype"
                || (isArrayLikeType(argType)
                    && argType[1] instanceof Array
                    && argType[1][0] === "word")))) {
            logError(arg.loc, `foreach-field expects a struct value first, but '${arg.sourceTxt}' produces ${humanReadableType(argType)}: assign it to a variable first`);
            exit();
        }
        if (arg.out === undefined) arg.out = argType;
        if (argExpr.out === undefined) argExpr.out = argType;
    } else {
        const argDef = getWordDefinition(argExpr.context, argExpr.txt);
        if (argDef === undefined) {
            logError(argExpr.loc, `foreach-field argument '${argExpr.txt}' is not defined`);
            exit();
        }
        if (argDef.type === "value") {
            argType = argDef.internalType;
        } else if (argDef.type === "function" && argDef.signatures.length === 1) {
            argType = argDef.signatures[0].out;
        } else {
            logError(argExpr.loc, `foreach-field argument '${argExpr.txt}' is not a struct value`);
            exit();
        }
    }
    if (argType instanceof Array && argType[0] === "usertype") {
        structName = argType[1];
        const structDef = getWordDefinition(arg.context, structName);
        if (structDef === undefined || structDef.type !== "struct") {
            logError(arg.loc, `foreach-field cannot find struct definition '${structName}' for '${arg.txt}'`);
            exit();
        }
    } else if (!(argType instanceof Array && isArrayLikeType(argType)
        && argType[1] instanceof Array && argType[1][0] === "word")) {
        logError(arg.loc, `foreach-field argument '${arg.txt}' should be a struct value, it's a ${humanReadableType(argType)}`);
        exit();
    }

    const outerContext = token.context;
    if (outerContext === undefined) {
        logError(token.loc, `foreach-field has no context, compiler error`);
        exit();
    }
    const bodyContext = body.context;
    for (const name of [nomeName, tipoName, valoreName]) {
        if (bodyContext.varsDefinition[name] !== undefined) {
            logError(token.loc, `foreach-field binder '${name}' is already defined in the body context, compiler error`);
            exit();
        }
    }
    let site = S.foreachSiteIndex++;
    while (getWordDefinition(outerContext, `__foreach_field_index_${site}`) !== undefined) {
        site = S.foreachSiteIndex++;
    }
    const info = {
        structName,
        argType,
        nomeName,
        tipoName,
        valoreName,
        indexName: `__foreach_field_index_${site}`,
        startedName: `__foreach_field_started_${site}`,
        addressName: `__foreach_field_address_${site}`,
        lengthName: `__foreach_field_length_${site}`,
    };
    const syntheticDef = (type: ValueType, defToken: Token, global: boolean): VarDefinitionValue => ({
        type: "value",
        priority: 15,
        reference: [],
        simOnly: true,
        global,
        token: defToken,
        internalType: type,
        out: type,
        address: -1,
    });
    const outerGlobal = outerContext.parent === undefined;
    for (const [name, type] of [
        [info.indexName, "number"], [info.startedName, "bool"],
        [info.addressName, "addr"], [info.lengthName, "number"],
    ] as [string, ValueType][]) {
        const defToken: Token = { ...token, txt: name, sourceTxt: name, childs: [] };
        cowVarsDefinition(outerContext)[name] = syntheticDef(type, defToken, outerGlobal);
    }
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
        cowVarsDefinition(bodyContext)[name] = syntheticDef(type, defToken, false);
    };
    binderDef(ast[2], nomeName, "string");
    binderDef(ast[3], tipoName, "string");
    binderDef(ast[4], valoreName, ["array", ["word", "any"]]);
    token.foreachFieldInfo = info;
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
            const [t1, t2] = bitwiseOperandTypes(token);
            const out = getReturnTypeOfAWord(token);
            const bRaw = simPopTyped(simEnv, t2);
            const aRaw = simPopTyped(simEnv, t1);
            const mask = maskForType(out);
            let result: bigint;
            if (token.type === "shl" || token.type === "shr") {
                const count = signedValue(t2, bRaw);
                const a = convertRaw(t1, out, aRaw);
                if (count < 0n || count >= BigInt(widthForType(out))) result = 0n;
                else if (token.type === "shl") result = a << count;
                else result = isSignedType(out) ? signedValue(out, a) >> count : a >> count;
            } else {
                const a = convertRaw(t1, out, aRaw), b = convertRaw(t2, out, bRaw);
                result = token.type === "band" ? a & b : token.type === "bor" ? a | b : a ^ b;
            }
            simPushTyped(simEnv, out, result & mask);
        },
    };
}

// peek/poke on an address taken with !addr from a
// compile-time object (asc reading a string literal's
// first byte in the simulator heap) is known; peek/poke
// on a bare target address is runtime memory and unknown
// during macro evaluation.
function isCompileTimeAddress(token: Token): boolean {
    if (token.type === "addr") return true;
    if (token.type === "word") {
        const spec = getWordDefinition(token.context, token.txt);
        if (spec?.type === "value"
            && spec.token.childs.some(isCompileTimeAddress)) return true;
    }
    return token.childs.some(isCompileTimeAddress);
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
                // Inside a Syntax capture the target may be
                // a global declared after the def but before
                // the use (def bump [inc n] before 'n): defer
                // to where the code lands, where ins runs
                // again and errors if still unknown.
                if (S.syntaxCaptureDepth > 0) {
                    child.syntaxBinderReference = true;
                    return ["any" as ValueType];
                }
                logError(child.loc, `unknown word '${child.txt}'`);
                exit();
            }
            if (!isNumericValueType(wordDef.internalType)) {
                logError(child.loc, `'${name}' expects an integer word, but word '${child.txt}' has type '${humanReadableType(wordDef.internalType)}'`);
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
            unknownGuardRead(simEnv, token, varName);
            const varDef = getWordDefinition(token.context, varName);
            if (varDef === undefined) {
                logError(child.loc, `${name} generateAsm cannot find declaration for '${varName}', sim error`);
                exit();
            }
            if (varDef.global) {
                const addr = simEnv.vars[getAsmVarName(child)];
                if (isPair64Type(varDef.internalType)) {
                    const raw = (BigInt(readNumberFromHeap(simEnv, addr + 8) >>> 0) << 32n) | BigInt(readNumberFromHeap(simEnv, addr) >>> 0);
                    const v = (raw + BigInt(delta)) & ((1n << 64n) - 1n);
                    storeNumberOnHeap(simEnv, Number(v & 0xffffffffn), addr);
                    storeNumberOnHeap(simEnv, Number(v >> 32n), addr + 8);
                } else storeNumberOnHeap(simEnv, wrapForType(varDef.internalType, readNumberFromHeap(simEnv, addr) + delta), addr);
            } else {
                // LOCAL CONTEXT

                const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, "sim");
                const addressInStack = simGetIndexFromOffsetAndLevel(simEnv, token.context!, offset, levelToSkip);
                if (isPair64Type(varDef.internalType)) {
                    const raw = (BigInt(simEnv.ctxStack[addressInStack - 1] >>> 0) << 32n) | BigInt(simEnv.ctxStack[addressInStack] >>> 0);
                    const v = (raw + BigInt(delta)) & ((1n << 64n) - 1n);
                    simEnv.ctxStack[addressInStack] = Number(v & 0xffffffffn);
                    simEnv.ctxStack[addressInStack - 1] = Number(v >> 32n);
                } else simEnv.ctxStack[addressInStack] = wrapForType(varDef.internalType, simEnv.ctxStack[addressInStack] + delta);
            }
        },
    };
}


// Generic integer arithmetic sim (stage 1): operands pop
// typed (2Long pair = two cells), convert to result type
// with sign/zero extension, BigInt exact, wrap at width.
// Division truncated, remainder dividend sign, div-by-zero
// quotient all-ones / remainder dividend (RISC-V style).
function arithSim(simEnv: any, token: Token, op: string) {
    const [t1, t2] = numericOperandTypes(token, true);
    const out = getReturnTypeOfAWord(token);
    const bRaw = simPopTyped(simEnv, t2);
    const aRaw = simPopTyped(simEnv, t1);
    const a = signedValue(out, convertRaw(t1, out, aRaw));
    const b = signedValue(out, convertRaw(t2, out, bRaw));
    let r: bigint;
    switch (op) {
        case "+": r = a + b; break;
        case "-": r = a - b; break;
        case "*": r = a * b; break;
        case "/": r = b === 0n ? -1n : a / b; break;
        default: r = b === 0n ? a : a % b;
    }
    simPushTyped(simEnv, out, r & maskForType(out));
}
function compareSim(simEnv: any, token: Token, op: string) {
    const [t1, t2] = numericOperandTypes(token, true);
    const promoted = promoteNumeric(t1, t2);
    const bRaw = simPopTyped(simEnv, t2);
    const aRaw = simPopTyped(simEnv, t1);
    const a = signedValue(promoted, convertRaw(t1, promoted, aRaw));
    const b = signedValue(promoted, convertRaw(t2, promoted, bRaw));
    const r = op === "<" ? a < b : op === "<=" ? a <= b : op === "=" ? a === b : op === ">" ? a > b : a >= b;
    simEnv.dataStack.push(r ? 1 : 0);
}
function castInstruction(txt: string, outType: ValueType): Instruction {
    return {
        txt, expectedArity: 1, expectedArityOut: 1, grabFromStack: false,
        position: "postfix", priority: 100, userFunction: false,
        ins: token => {
            assertChildNumber(token, 1);
            const child = token.childs[0];
            const type = getReturnTypeOfAWord(child);
            if (isDerivedType(type)) {
                // Unwrapping a derived type to its base with
                // the base cast (!l, !2l, ...): explicit and
                // allowed anywhere, like !Base.
                if (type[2] !== outType) {
                    logError(child.loc, `'${txt}' cannot unwrap ${humanReadableType(type)}: its representation is ${humanReadableType(type[2])}, write !${type[2] === "2long" ? "2Long" : type[2] === "s2long" ? "S2Long" : humanReadableType(type[2])}`);
                    exit();
                }
                return [type];
            }
            if (!(isNumericValueType(type) || type === "bool")) {
                logError(child.loc, `expected an integer or Boolean, but '${child.txt}' is ${humanReadableType(type)}`);
                exit();
            }
            if (child.type === "literal" && /^-?\d+$/.test(child.txt)) {
                const v = parseLiteralBigInt(child.txt);
                const w = BigInt(widthForType(outType));
                // Signed cast literal: signed range.
                // Unsigned cast literal keeps historical
                // modulo/truncation (300 !< is 44).
                const lo = isSignedType(outType) ? -(1n << (w - 1n)) : -((1n << 64n) - 1n);
                const hi = isSignedType(outType) ? (1n << (w - 1n)) - 1n : (1n << 64n) - 1n;
                if (v < lo || v > hi) {
                    logError(child.loc, `the literal ${child.txt} does not fit in ${humanReadableType(outType)} (${lo}..${hi})`);
                    exit();
                }
            }
            return [type];
        },
        out: () => outType,
        sim: (simEnv, token) => {
            const from = getReturnTypeOfAWord(token.childs[0]);
            if (isDerivedType(from)) return; // identity: representation already on stack
            const child = token.childs[0];
            const raw = child.type === "literal" && /^-?\d+$|^0x[0-9a-fA-F]+$|^0b[01]+$/.test(child.txt)
                ? (simPopTyped(simEnv, from), parseLiteralBigInt(child.txt) & maskForType(outType))
                : from === "bool" ? BigInt(stackPop(simEnv) !== 0 ? 1 : 0) : simPopTyped(simEnv, from);
            if (child.type === "literal" && /^-?\d+$|^0x[0-9a-fA-F]+$|^0b[01]+$/.test(child.txt)) {
                simPushTyped(simEnv, outType, raw);
                return;
            }
            simPushTyped(simEnv, outType, convertRaw(from === "bool" ? "byte" : from, outType, raw));
        },
    };
}
function typeInstruction(txt: string, outType: ValueType): Instruction {
    return { txt, expectedArity: 0, expectedArityOut: 1, grabFromStack: true,
        position: "prefix", priority: 100, userFunction: false,
        ins: () => [], out: () => outType, sim: () => {} };
}

// loop-exit / loop-next in the simulator: bind to the
// innermost enclosing loop where the code landed (the
// parent chain is the landed tree, macro splice
// included), never crossing a function definition or a
// record being built. The jump unwinds the context
// frames of every block it crosses, exactly as reaching
// the end of those blocks would, so locals defined
// mid-body release their sim slots on the way out.
// loop-next on a counted loop lands on the __loop-step
// marker the loop macro writes before the increment, so
// the binder advances and the limit retests; on a plain
// while it re-enters the condition; on a foreach it
// advances the cursor first, then re-enters.
function loopJumpSim(simEnv: any, token: Token): [Token, boolean] {
    const word = token.type === "loop_exit" ? "loop-exit" : "loop-next";
    let loop: Token | undefined;
    const crossed: Token[] = [];
    for (let node = token.parent; node !== undefined; node = node.parent) {
        if (node.type === "ref_block" || node.type === "record") break;
        if (node.type === "while" || node.type === "foreach"
            || node.type === "foreach_field") {
            loop = node;
            break;
        }
        crossed.push(node);
    }
    if (loop === undefined) {
        logError(token.loc,
            `'${word}' is not inside a loop body in the same function`);
        exit();
    }
    const body = loop.type === "while" ? loop.childs[1]
        : loop.type === "foreach" ? loop.childs[3] : loop.childs[4];
    const step = token.type === "loop_next" && loop.type === "while"
        ? body?.childs.find(child => child.type === "loop_step")
        : undefined;
    // Release crossed block frames: all of them on the
    // way to the loop, but not the body block itself
    // when landing on its step marker (the increment
    // after the marker still runs inside that frame).
    for (const node of crossed) {
        if (node.type !== "block") continue;
        if (step !== undefined && node === body) continue;
        if (node.context !== undefined
            && node.context.parent !== undefined) {
            simEnv.ctxStack.length -=
                sizeOfContextWithMetadata(node.context, "sim");
        }
        resetRecurFunctionIndex(node);
    }
    if (step !== undefined) return [step, false];
    if (loop.type === "foreach") {
        const info = loop.foreachInfo!;
        if (token.type === "loop_exit") {
            foreachSimHiddenSet(simEnv, loop, info.startedName, 0);
            return [loop, true];
        }
        foreachSimHiddenSet(simEnv, loop, info.cursorName,
            foreachSimHiddenGet(simEnv, loop, info.cursorName)
            + foreachSimElementSize(loop, info));
        foreachSimHiddenSet(simEnv, loop, info.hiddenIndexName,
            foreachSimHiddenGet(simEnv, loop, info.hiddenIndexName) + 1);
        return [loop, false];
    }
    if (loop.type === "foreach_field") {
        const info = loop.foreachFieldInfo!;
        if (token.type === "loop_exit") {
            foreachSimHiddenSet(simEnv, loop, info.startedName, 0);
            return [loop, true];
        }
        foreachSimHiddenSet(simEnv, loop, info.indexName,
            foreachSimHiddenGet(simEnv, loop, info.indexName) + 1);
        return [loop, false];
    }
    return token.type === "loop_exit" ? [loop, true] : [loop, false];
}

function loopJumpInstruction(txt: string): Instruction {
    return {
        txt,
        expectedArity: 0,
        expectedArityOut: 0,
        grabFromStack: false,
        position: "prefix",
        priority: 10,
        userFunction: false,
        ins: () => [],
        out: () => "void",
        sim: (simEnv, token) => loopJumpSim(simEnv, token),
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
                if (containsSyntaxType(valueType)) {
                    logError(token.childs[0].loc, `a Syntax value exists only during macro expansion and cannot be printed: read its parola, tipo or figli instead`);
                    exit();
                }
                if (containsDerivedType(valueType)) {
                    logError(token.childs[0].loc, `a derived type has no inherited print: define as-string or print in its library`);
                    exit();
                }
                return [valueType, "number"];
            },
            out: () => "void",
            simPreludeChild: (_simEnv, _token, childIndex) => childIndex !== 1,
            sim: (simEnv, token) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (containsSyntaxType(valueType)) {
                    throw new MacroCompileError(
                        `a Syntax value exists only during macro expansion and cannot be printed: read its parola, tipo or figli instead`,
                        token.childs[0].loc);
                }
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
            ins: token => {
                // Like poke: a literal adapts to the declared
                // Byte, emit 147 needs no cast, 300 errors.
                if (token.childs.length === 1) {
                    adaptLiteralToByte(token.childs[0], "'emit'");
                }
                return ["byte"];
            },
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
            sim: (simEnv, token) => arithSim(simEnv, token, "+"),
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
            sim: (simEnv, token) => arithSim(simEnv, token, "-"),
        },
        "mult": {
            txt: "*",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 90,
            userFunction: false,
            ins: token => numericOperandTypes(token, true),
            out: token => {
                // Byte * Byte is Number; a Long operand
                // widens the other and yields Long.
                const [type1, type2] = numericOperandTypes(token, true);
                const promoted = promoteNumeric(type1, type2);
                if (promoted === "byte") return "number";
                if (promoted === "sbyte") return "snumber";
                return promoted;
            },
            sim: (simEnv, token) => arithSim(simEnv, token, "*"),
        },
        "div": {
            txt: "/",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 90,
            userFunction: false,
            ins: token => numericOperandTypes(token, true),
            out: token => {
                // A byte dividend stays byte: the quotient can
                // never exceed it. No promotion to number. A
                // Long operand on either side yields Long.
                const [type1, type2] = numericOperandTypes(token, true);
                // Historical rule, generalized: a Byte/SByte
                // dividend stays Byte/SByte even against a
                // Number divisor (quotient/remainder cannot
                // exceed it, div-by-zero is all-ones at byte
                // width); Long/2Long on either side promotes.
                if (numericRank(type1) >= 3 || numericRank(type2) >= 3)
                    return promoteNumeric(type1, type2);
                if (type1 === "byte" || type1 === "sbyte") return type1;
                return promoteNumeric(type1, type2);
            },
            sim: (simEnv, token) => arithSim(simEnv, token, "/"),
        },
        "mod": {
            txt: "%",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 90,
            userFunction: false,
            ins: token => numericOperandTypes(token, true),
            out: token => {
                // A byte dividend stays byte: the remainder can
                // never exceed it. No promotion to number. A
                // Long operand on either side yields Long.
                const [type1, type2] = numericOperandTypes(token, true);
                // Historical rule, generalized: a Byte/SByte
                // dividend stays Byte/SByte even against a
                // Number divisor (quotient/remainder cannot
                // exceed it, div-by-zero is all-ones at byte
                // width); Long/2Long on either side promotes.
                if (numericRank(type1) >= 3 || numericRank(type2) >= 3)
                    return promoteNumeric(type1, type2);
                if (type1 === "byte" || type1 === "sbyte") return type1;
                return promoteNumeric(type1, type2);
            },
            sim: (simEnv, token) => arithSim(simEnv, token, "%"),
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
                if (isNumericValueType(valueType) || valueType === "bool") return [valueType];
                return ["number"];
            },
            out: token => {
                console.assert(token.childs.length === 1, "The childs of a not operand should be 1, compiler error");
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (isNumericValueType(valueType) || valueType === "bool") return valueType;
                return "number";
            },
            sim: (simEnv, token) => {
                // ! is 1 - x at the operand width, not a
                // bitwise NOT: bool flips, byte wraps modulo
                // 256, number wraps modulo 2^w, Long modulo
                // 2^32.
                const t = getReturnTypeOfAWord(token);
                simPushTyped(simEnv, t, (1n - signedValue(t, simPopTyped(simEnv, t))) & maskForType(t));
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
                const value = simPopTyped(simEnv, outType) & mask;
                simPushTyped(simEnv, outType, (~value) & mask);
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
            ins: token => numericOperandTypes(token, true),
            out: () => "bool",
            sim: (simEnv, token) => compareSim(simEnv, token, "<"),
        },
        "lteq": {
            txt: "__lteq",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 70,
            userFunction: false,
            ins: token => numericOperandTypes(token, true),
            out: () => "bool",
            sim: (simEnv, token) => compareSim(simEnv, token, "<="),
        },
        "eq": {
            txt: "__eq",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 70,
            userFunction: false,
            ins: token => numericOperandTypes(token, true),
            out: () => "bool",
            sim: (simEnv, token) => compareSim(simEnv, token, "="),
        },
        "gt": {
            txt: "__gt",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 70,
            userFunction: false,
            ins: token => numericOperandTypes(token, true),
            out: () => "bool",
            sim: (simEnv, token) => compareSim(simEnv, token, ">"),
        },
        "gteq": {
            txt: "__gteq",
            expectedArity: 2,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "infix",
            priority: 70,
            userFunction: false,
            ins: token => numericOperandTypes(token, true),
            out: () => "bool",
            sim: (simEnv, token) => compareSim(simEnv, token, ">="),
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

                // A literal branch adapts to the type the
                // other branch declares, like a return path:
                // either c [40] [b] is Byte when b is, and
                // 300 against a Byte branch is a range error.
                // A branch block ending in a literal adapts
                // that last expression.
                const adaptBranch = (branch: Token, type: ValueType) => {
                    if (adaptLiteralToType(branch, type,
                        "the other branch of 'either'")) return true;
                    if ((branch.type === "block" || branch.type === "group")
                        && branch.childs.length > 0
                        && adaptLiteralToType(branch.childs[branch.childs.length - 1],
                            type, "the other branch of 'either'")) {
                        branch.out = type;
                        return true;
                    }
                    return false;
                };
                if (!areTypesEqual(getReturnTypeOfAWord(token.childs[1]),
                        getReturnTypeOfAWord(token.childs[2]))) {
                    adaptBranch(token.childs[1],
                        getReturnTypeOfAWord(token.childs[2]))
                        || adaptBranch(token.childs[2],
                            getReturnTypeOfAWord(token.childs[1]));
                }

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
                // Only the body child: a grouped iterable block
                // is also a direct child of the foreach, and
                // writing the binders there corrupts its frame
                // (the element copy lands on the static link).
                if (token.parent?.type === "foreach"
                    && token.parent.childs[3] === token) {
                    foreachSimWriteBinders(simEnv, token.parent);
                }
                if (token.parent?.type === "foreach_field"
                    && token.parent.childs[4] === token) {
                    foreachFieldSimWriteBinders(simEnv, token.parent);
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

                adaptArrayLiteralElements(token);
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

                // One element per template token, except an
                // exact splice {name} of an array Word: its
                // elements splice in flat, so a macro can
                // accumulate a block declaratively,
                // campi: '[ {campi} '{nome} {valore} ].
                const elements: { text: string, metadata: WordMetadata }[] = [];
                for (let wi = 0; wi < token.childs.length; wi++) {
                    const wordToken = token.childs[wi];
                    // A flat field path (base, arrow, field
                    // tokens) is one word element, s/nome:
                    // a lone "/" element would re-tokenise
                    // as division when the macro splices.
                    if (wordToken.type === "arrow"
                        && elements.length > 0
                        && wi + 1 < token.childs.length) {
                        const fieldToken = token.childs[wi + 1];
                        const field = simEnv.compileTimeMacro
                            ? materializeTemplateToken(simEnv, fieldToken, token.context)
                            : {
                                text: tokenToString(fieldToken),
                                metadata: bornWordMetadata(simEnv, fieldToken),
                            };
                        const base = elements.pop()!;
                        elements.push({
                            text: base.text + "/" + field.text,
                            metadata: base.metadata.segments || field.metadata.segments
                                ? {
                                    ...base.metadata,
                                    segments: [
                                        ...(base.metadata.segments
                                            ?? [{ start: 0, end: base.text.length, metadata: base.metadata }]),
                                        { start: base.text.length, end: base.text.length + 1, metadata: bornWordMetadata(simEnv, wordToken) },
                                        ...(field.metadata.segments
                                            ?? [{ start: 0, end: field.text.length, metadata: field.metadata }])
                                            .map(seg => ({
                                                ...seg,
                                                start: seg.start + base.text.length + 1,
                                                end: seg.end + base.text.length + 1,
                                            })),
                                    ],
                                }
                                : base.metadata,
                        });
                        wi++;
                        continue;
                    }
                    const spliced = spliceArrayWordElements(simEnv, wordToken, token.context);
                    if (spliced !== undefined) {
                        elements.push(...spliced);
                        continue;
                    }
                    // Compile-time macro execution materialises
                    // each template token with provenance
                    // segments (step 2). The simulator as
                    // target keeps the legacy textual form.
                    if (simEnv.compileTimeMacro) {
                        elements.push(materializeTemplateToken(simEnv, wordToken, token.context));
                    } else {
                        const needToInterpolate = getVarNamesInText(wordToken.txt).length > 0;
                        elements.push({
                            text: needToInterpolate ? simGetWordValue(simEnv, wordToken, token.context) : tokenToString(wordToken),
                            metadata: needToInterpolate && !wordToken.metadata
                                ? syntheticWordMetadata(simEnv, wordToken)
                                : bornWordMetadata(simEnv, wordToken),
                        });
                    }
                }
                const arrayLen = elements.length;
                const sizeOfTypeInBytes = sizeOfValueType(token.context, ["word", "any"], "sim") * 16;
                const startArray = simEnv.heapTop;
                simEnv.heapTop += arrayLen * sizeOfTypeInBytes;
                elements.forEach((element, i) => {
                    const addr = storeStringOnHeap(simEnv, element.text);
                    registerWordMetadata(simEnv, addr, element.text.length, element.metadata);
                    storeNumberOnHeap(simEnv, addr, startArray + i * 16);
                    storeNumberOnHeap(simEnv, element.text.length, startArray + i * 16 + 8);
                });
                simEnv.dataStack.push(arrayLen);
                simEnv.dataStack.push(startArray);
            }
        },
        "syntax_block": {
            // The grouped capture argument of an array
            // Syntax any (or plain Syntax) macro parameter:
            // the parser grouped the block into elements in
            // the caller context and cloned them into
            // syntaxElements snapshots. Executing it only
            // registers one opaque handle per element; the
            // captured code itself never runs here.
            txt: "",
            expectedArity: 0,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: true,
            ins: () => [],
            out: (token) => token.syntaxSingle
                ? ["syntax", "any"] : ["array", ["syntax", "any"]],
            simPreludeChild: () => false,
            sim: (simEnv, token) => {
                if (!simEnv.compileTimeMacro) {
                    throw new MacroCompileError(
                        `a Syntax capture exists only during macro expansion`,
                        token.loc);
                }
                const elements = token.syntaxElements ?? token.childs;
                if (token.syntaxSingle) {
                    if (elements.length !== 1) {
                        throw new MacroCompileError(
                            `a Syntax parameter captures one grouped expression`,
                            token.loc);
                    }
                    simEnv.dataStack.push(registerSyntaxValue(simEnv, elements[0]));
                } else {
                    pushSyntaxArray(simEnv, elements);
                }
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
                // Inside a Syntax capture the target may be
                // a global declared after the def but before
                // the use (def bump [n: 42] before 'n): defer
                // to where the code lands, where ins runs
                // again and errors if still unknown.
                if (getWordDefinition(token.context, token.txt) === undefined) {
                    if (S.syntaxCaptureDepth > 0) {
                        token.syntaxBinderReference = true;
                        return [valueType];
                    }
                    logError(token.loc, `unknown word '${token.txt}'`);
                    exit();
                }
                // never assigned to a variable declared in
                // advance is fine: the trap never returns.
                const varDef = getValueDefinition(token);
                adaptLiteralToType(child, varDef.out, `the assignment to ${humanReadableType(varDef.out)} variable '${token.txt}'`);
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
                unknownGuardWrite(simEnv, token, varName);
                traceMacroAssignment(simEnv, token, varName);
                if (varDef.global) return simSetWordGlobal(simEnv, varDef.internalType, getAsmVarName(token));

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
                if (varDef.type === "value" && !isParameter(token)) {
                    traceMacroAssignment(simEnv, token, varName);
                }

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
                    // Gensym reference in a !syntax fragment,
                    // defined by the outer template.
                    if (token.metadata?.origin === "gensym") return [];
                    if (token.syntaxBinderReference) return [];
                    logError(token.loc, `cannot find definition for function '${token.txt}', compiler error`);
                    exit();
                }

                if (varDef.type === "function") {
                    const signature = findSuitableSignature(token.childs, varDef.signatures);
                    if (signature === undefined) {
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
                    return signature.ins;
                }
                return [];
            },
            out: token => {
                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    if (token.metadata?.origin === "gensym") return "any" as ValueType;
                    if (token.syntaxBinderReference) return "any" as ValueType;
                    logError(token.loc, `cannot find definition for function '${token.txt}', compiler error`);
                    exit();
                }

                if (varDef.type === "function") {
                    const signature = findSuitableSignature(token.childs, varDef.signatures);
                    if (signature === undefined) {
                        const strSignatures = varDef.signatures.map(
                            signature => signatureDisplayIns(signature).join(",")
                        ).join("\n");
                        logError(token.loc, S.ambiguousLiteralCall !== undefined
                            ? `the word '${token.txt}': ${S.ambiguousLiteralCall}:\n${strSignatures}`
                            : `the word '${token.txt}' expects one of the following signatures:\n${strSignatures}, no one found!`);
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
                // Tail recursion guarantee, stage 1: a
                // direct self call in tail position reuses
                // this activation instead of pushing a new
                // one, so depth is constant. The arguments
                // are already evaluated, all of them, on
                // the data stack: lift them off first, so
                // no parameter is rebound before every
                // argument has read the old values (the
                // swap case). Intermediate block contexts
                // on the tail path are released, the frame
                // slots are zeroed (locals, foreach scan
                // state and nested definitions start fresh,
                // exactly as in a new activation; the
                // static link, hence every capture, is
                // preserved), then execution restarts at
                // the first parameter declaration, which
                // binds the lifted arguments as usual.
                if (token.tailCall && token.functionSignature !== undefined) {
                    const signature = token.functionSignature;
                    const refBlock = signature.token.childs[0];
                    const qwords = signature.ins.reduce((sum, type) =>
                        sum + sizeOfValueType(token.context!, type, "sim", true, 1), 0);
                    const args = simEnv.dataStack.splice(
                        simEnv.dataStack.length - qwords, qwords);
                    let release = 0;
                    let context = token.context;
                    while (context !== undefined
                        && context.element?.type !== "ref_block") {
                        release += sizeOfContextWithMetadata(context, "sim");
                        context = context.parent;
                    }
                    simEnv.ctxStack.length -= release;
                    const frameSize = sizeOfContextWithMetadata(
                        refBlock.context!, "sim");
                    const frameBase = simEnv.ctxStack.length - frameSize;
                    for (let i = frameBase + 1; i < simEnv.ctxStack.length; i++) {
                        simEnv.ctxStack[i] = 0;
                    }
                    resetRecurFunctionIndex(refBlock);
                    simEnv.dataStack.push(...args);
                    return [refBlock.childs[0], false];
                }
                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(token.loc, `cannot find declaration for '${varName}', compiler error`);
                    exit();
                }
                // no need to sim struct values ?
                if (varDef.type === "struct" || varDef.type === "derived") return;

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

                if (varDef.type === "function"
                    && token.functionSignature === undefined) {
                    // A call grouped inside a naked sim body
                    // may carry no signature (an operator
                    // overload defined later regroups the
                    // sequence): resolve it from the
                    // arguments, as the naked and sim-only
                    // paths below already do.
                    token.functionSignature = findSuitableSignature(
                        token.childs, varDef.signatures);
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
                            // The definition did not run in
                            // this simulator, so its body may
                            // not be in simulator order: an
                            // instantiated union combination
                            // inserted into an earlier
                            // expansion template had its
                            // parameters reversed there and
                            // restored on the way out, while
                            // functionIndex kept the value
                            // that run assigned. Trust neither:
                            // relink unless the parameters are
                            // already reversed (a recursive
                            // direct call, whose body is
                            // executing in that order), and
                            // register the body in this
                            // simulator's address table.
                            if (!refBlock.parameterReversed) {
                                buildLinks(refBlock, signature!.token);
                                refBlock.index = 0;
                            }
                            if (refBlock.functionIndex === undefined
                                || simEnv.addresses[refBlock.functionIndex] !== refBlock) {
                                refBlock.functionIndex = getFunctionIndex();
                                simEnv.addresses[refBlock.functionIndex] = refBlock;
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
                        unknownGuardRead(simEnv, token, varName);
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
                        unknownGuardRead(simEnv, token, varName);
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
        "foreach_field": {
            txt: "foreach-field",
            expectedArity: 5,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 5);
                const info = token.foreachFieldInfo;
                if (info === undefined) {
                    logError(token.loc, `foreach-field was not preprocessed, compiler error`);
                    exit();
                }
                return [info.argType, ["word", "any"], ["word", "any"],
                    ["word", "any"], "void"];
            },
            out: () => "void",
            preprocessTokens: (ast, vocabulary) => {
                preprocessForeachField(ast, vocabulary);
            },
            simPreludeChild: (simEnv, token, childIndex) => {
                const info = token.foreachFieldInfo!;
                if (childIndex >= 1 && childIndex <= 3) return false; // binders
                if (childIndex === 0) {
                    return foreachSimHiddenGet(simEnv, token, info.startedName) === 0;
                }
                // Body: snapshot the struct address (or the
                // field-block pair) on entry, run while fields
                // remain.
                if (foreachSimHiddenGet(simEnv, token, info.startedName) === 0) {
                    if (info.structName !== undefined) {
                        foreachSimHiddenSet(simEnv, token, info.addressName, stackPop(simEnv));
                        foreachSimHiddenSet(simEnv, token, info.lengthName, 0);
                    } else {
                        const address = stackPop(simEnv);
                        const length = stackPop(simEnv);
                        foreachSimHiddenSet(simEnv, token, info.addressName, address);
                        foreachSimHiddenSet(simEnv, token, info.lengthName, length);
                    }
                    foreachSimHiddenSet(simEnv, token, info.indexName, 0);
                    foreachSimHiddenSet(simEnv, token, info.startedName, 1);
                }
                if (foreachSimHiddenGet(simEnv, token, info.indexName)
                    >= foreachFieldSimFieldCount(simEnv, token)) {
                    foreachSimHiddenSet(simEnv, token, info.startedName, 0);
                    return false;
                }
                return true;
            },
            sim: (simEnv, token) => {
                const info = token.foreachFieldInfo!;
                if (foreachSimHiddenGet(simEnv, token, info.startedName) === 0) return;
                foreachSimHiddenSet(simEnv, token, info.indexName,
                    foreachSimHiddenGet(simEnv, token, info.indexName) + 1);
                return [token, false];
            },
        },
        "loop_exit": loopJumpInstruction("loop-exit"),
        "loop_next": loopJumpInstruction("loop-next"),
        // The continue point of a counted loop: the loop
        // macro writes it before the binder increment, so
        // loop-next lands there and the increment runs.
        // Internal (__-prefixed like __either): the parser
        // removes it when no loop-next targets it, so a
        // counted loop without loop-next keeps its exact
        // old shape and code. Executing it is a no-op.
        "loop_step": {
            txt: "__loop-step",
            expectedArity: 0,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 10,
            userFunction: false,
            ins: () => [],
            out: () => "void",
            sim: () => {},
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
            sim: (simEnv, token) => {
                if (!isCompileTimeAddress(token.childs[0])) {
                    unknownGuardRuntime(simEnv, "'poke' to target memory");
                }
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
            sim: (simEnv, token) => {
                if (!isCompileTimeAddress(token.childs[0])) {
                    unknownGuardRuntime(simEnv, "'peek' of target memory");
                }
                const addr = stackPop(simEnv);
                if (addr >= 0 && addr < SIM_MEMORY_MAX) ensureSimMemory(simEnv, addr + 1);
                simEnv.dataStack.push(simEnv.memory[addr]);
            },
        },
        "cast_byte": castInstruction("!<", "byte"),
        "cast_number": castInstruction("!n", "number"),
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
                if (valueType === "record" || valueType === "void" || (valueType instanceof Array && (isArrayLikeType(valueType) || valueType[0] === "addr" || valueType[0] === "usertype" || valueType[0] === "derived"))) {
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

                const value = isNumericValueType(valueType) ? simPopTyped(simEnv, valueType) : BigInt(stackPop(simEnv));
                if (valueType === "addr" || isNumericValueType(valueType)) {
                    const str = String(isNumericValueType(valueType) ? signedValue(valueType, value) : value);
                    simEnv.dataStack.push(str.length);
                    const addr = storeStringOnHeap(simEnv, str);
                    registerWordMetadata(simEnv, addr, str.length, syntheticWordMetadata(simEnv, token));
                    simEnv.dataStack.push(addr);
                } else {
                    simEnv.dataStack.push(value === 1n ? "Y".charCodeAt(0) : "N".charCodeAt(0));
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

                const value = isNumericValueType(valueType) ? simPopTyped(simEnv, valueType) : BigInt(stackPop(simEnv));
                if (valueType === "addr" || isNumericValueType(valueType)) {
                    const str = String(isNumericValueType(valueType) ? signedValue(valueType, value) : value);
                    simEnv.dataStack.push(str.length);
                    const addr = storeStringOnHeap(simEnv, str);
                    registerWordMetadata(simEnv, addr, str.length, syntheticWordMetadata(simEnv, token));
                    simEnv.dataStack.push(addr);
                } else {
                    simEnv.dataStack.push(value === 1n ? "Y".charCodeAt(0) : "N".charCodeAt(0));
                }
            }
        },
        "cast_syntax": {
            // !syntax is not a value conversion: it is a
            // compiler special form on a literal quoted
            // block template, '[ either {condizione} {corpo}
            // [{result}] ]!syntax. The parser groups the
            // template in the macro definition context with
            // Syntax holes entering as ready subtrees; by
            // the time an array Word value existed, the
            // boundaries and contexts would already be lost,
            // so anything but the literal template is a
            // clear error.
            txt: "!syntax",
            expectedArity: 1,
            expectedArityOut: 1,
            grabFromStack: false,
            position: "postfix",
            priority: 100,
            userFunction: false,
            ins: (token) => {
                assertChildNumber(token, 1);
                if (token.childs[0].type !== "word_block") {
                    logError(token.childs[0].loc, `!syntax expects a literal quoted block template: '[ ... ]!syntax, not a ${humanReadableType(getReturnTypeOfAWord(token.childs[0]))} value`);
                    exit();
                }
                return [["array", ["word", "any"]]];
            },
            out: () => ["syntax", "any"],
            simPreludeChild: () => false,
            sim: (simEnv, token) => {
                if (!simEnv.compileTimeMacro || simEnv.syntaxTemplate === undefined) {
                    throw new MacroCompileError(
                        `!syntax can only build a Syntax value inside a macro at compile time`,
                        token.loc);
                }
                simEnv.dataStack.push(simEnv.syntaxTemplate(simEnv, token));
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
                if (!(isNumericValueType(type) || type === "bool")) {
                    logError(token.childs[0].loc, `expected an integer or Boolean, but '${token.childs[0].txt}' is ${humanReadableType(type)}`);
                    exit();
                }
                return [type];
            },
            out: () => "bool",
            sim: (simEnv, token) => {
                const t = getReturnTypeOfAWord(token.childs[0]);
                simEnv.dataStack.push((t === "bool" ? stackPop(simEnv) : Number(simPopTyped(simEnv, t) !== 0n)) !== 0 ? 1 : 0);
            },
        },
        "cast_long": castInstruction("!l", "long"),
        "cast_sbyte": castInstruction("!sb", "sbyte"),
        "cast_snumber": castInstruction("!sn", "snumber"),
        "cast_slong": castInstruction("!sl", "slong"),
        "cast_2long": castInstruction("!2l", "2long"),
        "cast_s2long": castInstruction("!s2l", "s2long"),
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
                // Bare Word is the produced type of a name
                // (Syntax Word, a binder): Word any as a
                // value type, no type argument follows.
                if (token.bareWordType) return [];
                assertChildNumber(token, 1);
                const child = token.childs[0];
                if (!isTypeToken(child)) {
                    logError(child.loc, `'${child.txt}' should be a Type but it's a ${humanReadableToken(token.childs[0].type)}`);
                    exit();
                }
                return [getReturnTypeOfAWord(token.childs[0])];
            },
            out: (token) => {
                if (token.bareWordType) return ["word", "any"];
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
        "syntax_type": {
            txt: "Syntax",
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
                    logError(token.loc, `Syntax needs a produced type: write Syntax any, Syntax Bool or another type`);
                    exit();
                }
                return [getReturnTypeOfAWord(token.childs[0])];
            },
            out: (token) => {
                assertChildNumber(token, 1);
                if (!isTypeToken(token.childs[0])) {
                    logError(token.loc, `Syntax needs a produced type: write Syntax any, Syntax Bool or another type`);
                    exit();
                }
                const childType = getReturnTypeOfAWord(token.childs[0]);
                // Syntax Word any is the untyped capture;
                // Syntax Word (bare Word, no type argument)
                // captures one name, a binder.
                if (childType?.[0] === "word" && childType?.[1] === "any"
                    && !token.childs[0].bareWordType) {
                    return ["syntax", "any"];
                }
                return ["syntax", childType];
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
        "sbyte": typeInstruction("SByte", "sbyte"),
        "snumber": typeInstruction("SNumber", "snumber"),
        "slong": typeInstruction("SLong", "slong"),
        "2long": typeInstruction("2Long", "2long"),
        "s2long": typeInstruction("S2Long", "s2long"),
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
        "derive": {
            // derive Nome Base: a new nominal type over a
            // core scalar, declared by a library. The name
            // is in name position like struct Persona, no
            // quotes; the base must be one of the integer
            // scalars. Bool and Addr are refused: Bool has
            // logical semantics a derived type must not
            // silently inherit, Addr would open strange
            // doors on memory. Registration lives in the
            // parser (setDeriveDefinition), like struct.
            txt: "derive",
            expectedArity: 2,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            // High, unlike struct: the declaration must
            // register before definition bodies later in
            // the same sequence group, or a cast/parameter
            // naming the new type there cannot resolve it.
            priority: 90,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 2);
                const firstChild = token.childs[0];
                if (firstChild.internalValueType?.[0] !== "word") {
                    logError(firstChild.loc, `derive expects a type name first: derive Nome Long, not '${firstChild.txt}'`);
                    exit();
                }
                return [["word", "any"], getReturnTypeOfAWord(token.childs[1])];
            },
            out: () => "void",
            preprocessTokens: (ast, _vocabulary) => {
                const name = ast[1];
                const base = ast[2];
                if (name === undefined || base === undefined) {
                    logError(ast[0].loc, `derive expects a type name and a core scalar type: derive Nome Long`);
                    exit();
                }
                if (!((name.type === "word"
                        || (name.type === "literal"
                            && name.internalValueType?.[0] === "word"
                            && !name.sourceTxt.startsWith("'")))
                    && /^[A-Z][A-Za-z0-9_-]*$/.test(name.txt))) {
                    logError(name.loc, `derive expects a capitalised type name in name position, without quotes: derive Nome Long, not '${name.sourceTxt}'`);
                    exit();
                }
                if (DERIVED_BASES[base.txt] === undefined) {
                    const why = base.txt === "Bool"
                        ? "Bool has logical semantics a derived type must not inherit"
                        : base.txt === "Addr" || base.txt === "!addr"
                        ? "Addr is an address, not a value representation"
                        : `'${base.txt}' is not a core scalar type`;
                    logError(base.loc, `derive ${name.txt}: ${why}; the base must be Byte, SByte, Number, SNumber, Long, SLong, 2Long or S2Long`);
                    exit();
                }
                if (name.type === "word") {
                    createLiteralFromToken(name, ["word", "any"]);
                }
            },
            sim: () => { },
            simPreludeChild: () => false,
        },
        "literal_decl": {
            // literal [ pattern '[template] ]: a
            // declarative literal, a macro inside a single
            // token (Perekk, 2027-01-02). The unquoted
            // block holds the pattern -- captures
            // ('giorno Number, 'base Word) and quoted
            // separators, an optional leading priority --
            // and the quoted template spliced in place of
            // a matching unknown word. Registration,
            // matching and expansion live in the parser;
            // the block is pattern text, never grouped as
            // code, and the declaration itself produces
            // no code, like struct and derive.
            txt: "literal",
            expectedArity: 1,
            expectedArityOut: 0,
            grabFromStack: false,
            position: "prefix",
            priority: 90,
            userFunction: false,
            ins: token => {
                assertChildNumber(token, 1);
                if (!token.childs[0].literalPatternBlock) {
                    logError(token.loc, `literal expects an unquoted block with the pattern and the quoted template: literal ['giorno Number "-" 'mese Number '[date {giorno} {mese}]]`);
                    exit();
                }
                return ["void"];
            },
            out: () => "void",
            preprocessTokens: (ast, _vocabulary) => {
                const block = ast[1];
                if (block === undefined || block.type !== "block") {
                    logError(ast[0].loc, `literal expects an unquoted block with the pattern and the quoted template: literal ['giorno Number "-" 'mese Number '[date {giorno} {mese}]]`);
                    exit();
                }
                block.literalPatternBlock = true;
            },
            sim: () => { },
            simPreludeChild: () => false,
        },
        "cast_derived": {
            // !Nome wraps a base value into the derived
            // type, !Base unwraps it back. Both casts are
            // explicit and may be written anywhere: derive
            // has no file concept. The token text carries
            // the target name; the vocabulary txt is a
            // sentinel no source writes, the tokenizer recognises the
            // !Capitalised / !2Long shape.
            txt: "!derived",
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
                const target = token.txt.slice(1);
                const base = DERIVED_BASES[target];
                if (base !== undefined) {
                    if (!isDerivedType(type) || type[2] !== base) {
                        logError(child.loc, `'${token.txt}' unwraps a derived type over ${target}, but '${child.txt}' is ${humanReadableType(type)}`);
                        exit();
                    }
                    return [type];
                }
                const def = getWordDefinition(token.context, target);
                if (def?.type !== "derived") {
                    logError(token.loc, `'${token.txt}': '${target}' is not a derived type`);
                    exit();
                }
                if (type !== def.base) {
                    logError(child.loc, `'${token.txt}' wraps a ${humanReadableType(def.base)} representation, but '${child.txt}' is ${humanReadableType(type)}`);
                    exit();
                }
                return [type];
            },
            out: token => {
                const target = token.txt.slice(1);
                const base = DERIVED_BASES[target];
                if (base !== undefined) return base;
                const def = getWordDefinition(token.context, target);
                if (def?.type !== "derived") {
                    logError(token.loc, `'${token.txt}': '${target}' is not a derived type`);
                    exit();
                }
                return def.out;
            },
            sim: () => { },
        },
        "arrow": {
            // No user spelling of its own: the tokenizer
            // produces this node from the attached field
            // path s/nome (the old s -> nome form is gone).
            txt: "",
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
                if (isSyntaxType(structChild.out)) {
                    return [["syntax", "any"], ["word", "any"]];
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
                if (isSyntaxType(structChild.out)) {
                    // Syntax is read like a struct with three
                    // fields, but it is an opaque immutable
                    // snapshot: parola (head text as written),
                    // tipo (produced type as String) and figli
                    // (child nodes). There is no valore field
                    // and no field can be assigned.
                    switch (token.childs[1].txt) {
                        case "parola": return ["word", "any"];
                        case "tipo": return "string";
                        case "figli": return ["array", ["syntax", "any"]];
                        default:
                            logError(token.childs[1].loc, `'${token.childs[1].txt}' is not part of Syntax: read parola, tipo or figli`);
                            exit();
                    }
                }
                if (isDerivedType(structChild.out)) {
                    logError(structChild.loc, `'${structChild.txt}' is a derived type, not a struct: it has no fields to read with /`);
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
                if (isSyntaxType(structChild.out)) {
                    if (!simEnv.compileTimeMacro) {
                        throw new MacroCompileError(
                            `a Syntax value exists only during macro expansion`,
                            token.loc);
                    }
                    const node = syntaxValueToken(simEnv, stackPop(simEnv), token);
                    switch (token.childs[1].txt) {
                        case "parola": {
                            const text = syntaxHeadText(node);
                            simEnv.dataStack.push(text.length);
                            const addr = storeStringOnHeap(simEnv, text);
                            registerWordMetadata(simEnv, addr, text.length,
                                node.metadata ?? {
                                    loc: node.loc,
                                    origin: "source",
                                    expansionId: simEnv.expansionId,
                                    scope: node.context,
                                });
                            simEnv.dataStack.push(addr);
                            return;
                        }
                        case "tipo": {
                            // Tipo is the type the represented
                            // code produces: Bool for [x = 1],
                            // Number for [x + 1], void for
                            // [print 10]. Syntax any is only
                            // the parser placeholder for a
                            // deferred expansion whose produced
                            // type is not provable yet; it must
                            // not leak as the type of a block
                            // or deferred call, where it reads
                            // "any" and validation happens where
                            // the expansion regroups.
                            const placeholder = Array.isArray(node.out)
                                && node.out[0] === "syntax"
                                && node.out[1] === "any"
                                && (node.deferredMacro
                                    || node.type === "block"
                                    || node.type === "group");
                            const text = placeholder
                                ? "any" : syntaxTypeText(node.out);
                            simEnv.dataStack.push(text.length);
                            const addr = storeStringOnHeap(simEnv, text);
                            registerWordMetadata(simEnv, addr, text.length,
                                syntheticWordMetadata(simEnv, token));
                            simEnv.dataStack.push(addr);
                            return;
                        }
                        case "figli":
                            pushSyntaxArray(simEnv, node.childs);
                            return;
                        default:
                            throw new MacroCompileError(
                                `'${token.childs[1].txt}' is not part of Syntax: read parola, tipo or figli`,
                                token.childs[1].loc);
                    }
                }
                if (isDerivedType(structChild.out)) {
                    logError(structChild.loc, `'${structChild.txt}' is a derived type, not a struct: it has no fields to read with /`);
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
                if (isSyntaxType(structChild.out)) {
                    logError(token.childs[1].loc, `a Syntax value is an immutable snapshot: '${token.childs[1].txt}' cannot be assigned, build a new node with a !syntax template instead`);
                    exit();
                }
                if (isDerivedType(structChild.out)) {
                    logError(structChild.loc, `'${structChild.txt}' is a derived type, not a struct: it has no fields to read with /`);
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

                adaptLiteralToType(token.childs[2], type.internalType, `the assignment to field '${componentName}'`);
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
                if (typeof structChild.out === "string" || isArrayLikeType(structChild.out) || structChild.out[0] === "addr" || structChild.out[0] === "word" || structChild.out[0] === "syntax") {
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
                // A template reference to the struct name is
                // renamed to its hygiene alias __d<id>_Name;
                // the type identity is the original name, so
                // a macro returning new Persona [...] yields
                // a Persona, not a distinct __d1_Persona.
                const structName = S.definitionAliasRegistry.get(token.childs[0].txt)?.originalName
                    ?? token.childs[0].txt;
                return ["usertype", structName];
            },
            preprocessTokens: (ast, _vocabulary) => {
                // 'new' is a vocabulary word: used as a
                // binder name ('new Number in a signature)
                // or without its struct/block it reaches
                // here short of operands. That is a clear
                // diagnostic, never a compiler crash.
                if (ast[1] === undefined || ast[2] === undefined) {
                    logError(ast[0].loc,
                        `'new' expects a struct name and a block, like new Persona [...]; it is a vocabulary word and cannot be a binder name`);
                    exit();
                }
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
                        sim(S.vocabulary, componentElement, false, simEnv, false);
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
                if (isArraySyntaxType(arrayType)) {
                    logError(token.childs[0].loc, `an array Syntax is an immutable snapshot: its elements cannot be changed, build a new node with a !syntax template instead`);
                    exit();
                }
                if (isRomArrayType(arrayType)) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' is a ROM array and cannot be changed`);
                    exit();
                }
                if (typeof arrayType === "string" || arrayType[0] !== "array") {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array, it's a ${humanReadableType(arrayType)}`);
                    exit();
                }
                const indexType = getReturnTypeOfAWord(token.childs[1]);
                if (indexType !== "byte" && indexType !== "number" && indexType !== "sbyte" && indexType !== "snumber") {
                    logError(token.childs[1].loc, `'change' index must be Byte, SByte, Number or SNumber, not ${humanReadableType(indexType)}`);
                    exit();
                }
                // The value adapts to the declared element
                // type, like an assignment to an element:
                // change arr i 99 needs no cast on a Byte
                // array, and 300 is a range error. The index
                // declares no single type and stays Number.
                adaptLiteralToType(token.childs[2], arrayType[1],
                    `'change' into an array of ${humanReadableType(arrayType[1])}`);
                return [arrayType, indexType, arrayType[1]]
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
                if (indexType !== "byte" && indexType !== "number" && indexType !== "sbyte" && indexType !== "snumber") {
                    logError(token.childs[1].loc, `'at' index must be Byte, SByte, Number or SNumber, not ${humanReadableType(indexType)}`);
                    exit();
                }
                return [childType, indexType]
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
                // An asm already grouped (a Syntax capture
                // element spliced into a template) carries
                // its code array as a child: nothing to
                // convert, and no following token is owed.
                if (sequence[0].type === "asm" && sequence[0].childs.length > 0) return;
                if (sequence[0].type === "asm") {
                    // prefix
                    if (sequence[1]?.type === "block") {
                        sequence[1].type = "array_block";
                        addInstrData(sequence[1], vocabulary);
                        return;
                    }
                } else if (sequence[1]?.type === "asm") {
                    // infix or postfix
                    if (sequence[2]?.type === "block") {
                        sequence[2].type = "array_block";
                        addInstrData(sequence[2], vocabulary);
                        return;
                    }
                }

            },
            sim: (simEnv, token) => {
                unknownGuardRuntime(simEnv, "target assembler");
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
            ins: (token) => token.childs.length === 2
                ? [isSyntaxType(getReturnTypeOfAWord(token.childs[0]))
                    ? ["syntax", "any"] : ["word", "any"], "string"]
                : ["string"],
            out: () => "never",
            sim: (simEnv, token) => {
                const msgAddr = stackPop(simEnv);
                const msgLen = stackPop(simEnv);
                const message = readStringFromHeap(simEnv, msgAddr, msgLen);
                if (token.childs.length === 2) {
                    if (!simEnv.compileTimeMacro) {
                        throw new MacroCompileError(
                            "error with a Word or Syntax argument can only be used inside a macro at compile time",
                            token.loc);
                    }
                    if (isSyntaxType(getReturnTypeOfAWord(token.childs[0]))) {
                        const node = syntaxValueToken(simEnv, stackPop(simEnv), token);
                        throw new MacroCompileError(message, node.loc);
                    }
                    const wordAddr = stackPop(simEnv);
                    const wordLen = stackPop(simEnv);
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

// The return type of a function body, from its exit
// points: the last body expression plus every return
// expression, which must all agree. Direct recursion
// (recursiveName given) needs no declared return type:
// exits tied to the self call carry the placeholder type
// "never" while the body is grouped, so they are skipped
// here and the concrete exits fix the type; a body whose
// exits are all tied to the self call has no concrete
// exit and its type cannot be determined.
function getReturnValueByRefBlock(block: Token, recursiveName?: string): ValueType {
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
    const declaredReturn = returns.map(token => getReturnTypeOfAWord(token))
        .find(type => (isNumericValueType(type) && type !== "number")
            || (type instanceof Array && type[0] === "array"
                && type[1] !== "number"));
    if (declaredReturn !== undefined) {
        for (const token of returns) {
            const literal = token.type === "return" ? token.childs[0] : token;
            if (literal && adaptLiteralToType(literal, declaredReturn, "a function returning that type on another path")) {
                if (token.type === "return") {
                    token.out = declaredReturn;
                    token.ins = [declaredReturn];
                }
            }
        }
    }

    const returnTypes = returns.map(token => getReturnTypeOfAWord(token));
    const firstIndex = returnTypes.findIndex(type => type !== "never");
    if (firstIndex === -1) {
        if (recursiveName !== undefined) {
            logError(block.loc, `cannot determine the return type of recursive function '${recursiveName}': every exit is tied to the call to itself, so no concrete exit fixes the type; add a base case returning a concrete value, or make the last statement void for a void traversal`);
            exit();
        }
        return "never";
    }
    const firstType = returnTypes[firstIndex];
    for (let i = 0; i < returns.length; i++) {
        if (i === firstIndex) continue;
        const currentReturnType = returnTypes[i];
        if (currentReturnType !== "never" && !areTypesEqual(firstType, currentReturnType)) {
            logError(returns[firstIndex].loc, `return types mismatch: '${returns[firstIndex].txt}' returns ${humanReadableType(firstType)}...`);
            logError(returns[i].loc, `... while '${returns[i].txt}' returns ${humanReadableType(currentReturnType)}`);
            exit();
        }
    }
    return firstType;

}

export function getReturnValueByBlock(block: Token, recursiveName?: string): ValueType {

    if (block.type !== "block" && block.type !== "ref_block" && block.type !== "prog"
        && block.type !== "record" && block.type !== "word_block" && block.type !== "syntax_block") {
        logError(block.loc, `the token '${block.txt}' is not a BLOCK or REF_BLOCK or PROG!`);
        exit();
    }
    if (block.type === "word_block") return ["array", ["word", "any"]];
    if (block.type === "syntax_block") {
        return block.syntaxSingle
            ? ["syntax", "any"] : ["array", ["syntax", "any"]];
    }

    for (let i = 0; i < block.childs.length - 1; i++) {
        if (block.childs[i].type === "return") {
            logError(block.childs[i + 1].loc, `'${block.childs[i + 1].txt}' is unreachable code`);
            exit();
        } else if (!block.childs[i].deferredMacro
            && block.childs[i].out !== "void" && block.childs[i].out !== "never") {
            dumpAst(block);
            logError(block.childs[i].loc, `the expression '${block.childs[i].txt}' should not return unhandled data, currently it returns ${humanReadableType(block.childs[i].out)}`);
            exit();
        }
    }
    if (block.type === "ref_block") return getReturnValueByRefBlock(block, recursiveName);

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
        } else if (!group.childs[i].deferredMacro
            && group.childs[i].out !== "void" && group.childs[i].out !== "never") {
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

