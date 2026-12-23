import {
    CazzilloCompileError, LONG_MASK, MacroCompileError, S, isNumericValueType, maskForType,
    numberMask, parseLiteralBigInt, promoteNumeric, resetCompilerState, widthForType, wrapByte,
    wrapForType, wrapLong, wrapNumber
} from "./src/ast.ts";
import type {
    AST, Assembly, CazzilloDiagnostic, CompileProgress, CompilerLogLevel, Context,
    ExpansionClonePlan, ExpansionScopeNode, ForeachInfo, FunctionSignature, Instruction,
    InstructionPosition, Location, MacroExpansionWord, SimEnvironment, Target, Token, TokenType,
    ValueType, VarDefinitionFunction, VarDefinitionSpec, VarDefinitionStruct, VarDefinitionValue,
    Vocabulary, WordMetadata, WordSegment
} from "./src/ast.ts";
import {
    CTX_PAGE, adaptLiteralToByte, allocateHotVariables, analyzeAllocation, analyzeZpByteRanges,
    analyzeZpStaticArrays, areTypesEqual, compileBlockZpCmpSwap, compileCallStatementZpRegister,
    compileChangeZpRegister, compileEitherZpRegister, compileExprToZpRegister, compileForeach,
    compileIfWhileZpRegister, compileIncZpRegister, compilePairExprToZpRegisters,
    compilePokeZpRegister, compilePrintZpRegister, compileRefBlockZpRegister,
    compileSetArrowZpRegister, compileSetWordZpRegister, compileStructExprToZpRegister,
    configureZpPool, exit, findSuitableSignature, foreachBinderDef, getLongFromLiteral,
    getNumberFromLiteral, getReturnTypeOfAWord, getWordDefinition, humanReadableType, is6502Target,
    isArrayLikeType, isDefinitionAlias, isParameter, isRomArrayType, isTypeToken, labelNumbering,
    logError, prepareZpFunctionCalls, printAllocReport, printDescriptorFor, printIsComposite,
    printModeOf, recordZpFallback, romArrayBytes, romArrayTableFor, sizeOfContext,
    sizeOfContextMetadata, sizeOfContextWithMetadata, sizeOfValueType, zpDivModCseAnalyseBlock,
    zpDivModCseRegister, zpDivModCseUnregister, zpEquDefinitions, zpFallbackReportText,
    zpIsPairType, zpIsStructType, zpMultCseAnalyseBlock, zpMultCseRegister, zpMultCseUnregister,
    setCompileNode
} from "./src/zp6502.ts";
export { CazzilloCompileError };
export type { CazzilloDiagnostic, CompilerLogLevel, CompileProgress } from "./src/ast.ts";

// Register the classic dispatch for zp fallback/inlined
// bodies (see src/zp6502.ts). compile is hoisted, so this
// runs safely at module load, before any compilation.
setCompileNode(compile);

const RET_STACK_CAPACITY = 640 * 1024;
const CTX_STACK_CAPACITY = 640 * 1024;
const MEM_CAPACITY = 640 * 1024;
const NO_PEEPHOLE_OPT_DIRECTIVE = ";no-peephole-opt";


function verboseLogging(): boolean {
    return S.compilerLogLevel === "verbose";
}
//const CTX_PAGE = 159; // 9F00 - 9FFF last page of basic


// C64: scale the index on top of the 16-bit stack by the element size,
// in place, leaving the stack shape unchanged (the caller then ADD16s it
// to the array address below it). Element sizes 1, 2, 4, 8 and 16 need no
// multiplication: 1 is the identity, the others are left shifts of the
// 16-bit TOS (STACKBASE + 1,X = low byte, STACKBASE + 2,X = high byte).
// Shifting is modulo 65536, exactly like the low 16 bits MUL16 returns,
// so overflow and negative indexes behave as before. Any other size
// keeps the generic path: push the size and call MUL16.
function c64IndexTimesElementSizeAsm(sizeOfElement: number): Assembly {
    if (sizeOfElement === 1) {
        return [];
    }
    if (sizeOfElement === 2 || sizeOfElement === 4 || sizeOfElement === 8 || sizeOfElement === 16) {
        const shifts = Math.log2(sizeOfElement);
        const asm: Assembly = ["LDX SP16"];
        for (let i = 0; i < shifts; i++) {
            asm.push("ASL STACKBASE + 1,X");
            asm.push("ROL STACKBASE + 2,X");
        }
        return asm;
    }
    return [
        `LDA #<${sizeOfElement}`,
        `STA STACKACCESS`,
        `LDA #>${sizeOfElement}`,
        `STA STACKACCESS + 1`,
        "JSR PUSH16",               // len, address, index, sizeof(el)
        "JSR MUL16",                // len, address, index * sizeof(el)
    ];
}

function isABlock(token: Token): boolean {
    const type = token.type;
    return type === "block" ||
        type === "ref_block" ||
        type === "record" ||
        type === "array_block" ||
        type === "word_block";
}

function humanReadableToken(t: TokenType | undefined): string {
    return t === undefined ? "undefined" : t;
}


// The registered tables as data in the program image: BYTE
// rows after the string table on the 6502 targets, db rows
// in .data on FreeBSD. Emitted once per table however many
// times the declaring expression compiles (duplicated
// function bodies share the one table).
function romArrayTablesAsm(target: Target): Assembly {
    const lines: Assembly = [];
    for (const table of S.romArrayTables.values()) {
        lines.push(`; rom-array table, ${table.bytes.length} byte(s), read-only`);
        if (is6502Target(target)) {
            lines.push(`${table.label}:`);
            for (let i = 0; i < table.bytes.length; i += 32) {
                lines.push(`    BYTE ${table.bytes.slice(i, i + 32).join(",")}`);
            }
        } else {
            for (let i = 0; i < table.bytes.length; i += 32) {
                const chunk = table.bytes.slice(i, i + 32).join(",");
                lines.push(i === 0 ? `${table.label} db ${chunk}` : `    db ${chunk}`);
            }
        }
    }
    return lines;
}

function prettyPrintFunctionSignature(token: Token): string {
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
            logError(token.loc, `Unnkown word '${token.txt}'`);
            exit();
        }
        //return varDef.type === "function" ? varDef.arity : varDef.type === "struct" ? 1 : 0;
        if (varDef.type === "function") return varDef.arity;
        if (varDef.type === "value") return 0;
        if (varDef.type === "struct") return 0;
    }
    if (token.ins !== undefined) return token.ins.length;
    if (token.expectedArity !== undefined) return token.expectedArity;
    const expectedArity = vocabulary[token.type]?.expectedArity;
    if (expectedArity !== undefined) return expectedArity;
    logError(token.loc, `cannot determine the expected arity for word '${token.txt}'`);
    exit();
}

// The error word has two forms with different arity, like asm
// has variable arity: error Word String (compile-time, inside
// a macro) and error String (runtime trap). The form is decided
// from the first argument before grouping: a string literal or
// a String value is the runtime form; a word literal, a Word
// value, or an array-of-word element (vals at i, at being
// infix) is the compile-time form. Anything else is a clear
// error: assign the value to a typed variable first.
function resolveErrorArity(token: Token, next: Token | undefined, following: Token | undefined): number {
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

function getAsmPushStringLiteral(str: string, target: Target): Assembly {
    const labelIndex = S.stringTable.length;
    S.stringTable.push(str);
    if (is6502Target(target)) {
        return [
            `LDA #<${str.length}`,
            "STA STACKACCESS",
            `LDA #>${str.length}`,
            "STA STACKACCESS+1",
            "JSR PUSH16",
            `LDA #>str${labelIndex}`,
            "STA STACKACCESS+1",
            `LDA #<str${labelIndex}`,
            "STA STACKACCESS",
            "JSR PUSH16",
        ];
    }
    return [
        `push ${str.length}`,
        `push str${labelIndex}`,
    ];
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

    if (token.type === "word") {
        const varDef = getWordDefinition(token.context, token.txt);
        if (varDef === undefined) {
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
                signature => "    " + token.txt + "(" + signature.ins.map(type => humanReadableType(type)).join(", ") + ")"
            ).join("\n");
            const actualSignature = token.txt + "(" + token.childs.map(child => humanReadableType(child.out)).join(", ") + ")";
            logError(token.loc, `the word '${token.txt}' expects one of the following signatures:\n${strSignatures}\nbut it was given:\n    ${actualSignature}`);
            exit();

        }

    } else {
        if (token.ins === undefined) {
            logError(token.loc, `the input parameters for word '${token.txt}' are undefined`);
            exit();
        }
        for (let j = 0; j < token.ins.length; j++) {
            if (!areTypesCompatible(token.ins[j], getReturnTypeOfAWord(token.childs[j]))) {
                const strSignatures = token.ins.map(type => humanReadableType(type)).join(",");
                logError(token.loc, `the word '${token.txt}' expects the following signatures:\n${strSignatures}\n    the parameters at position ${j + 1} should be '${humanReadableType(token.ins[j])}' instead it's '${humanReadableType(getReturnTypeOfAWord(token.childs[j]))}'`);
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

function getWordOffset(context: Context | undefined, varName: string, target: Target): number {

    if (context === undefined) {
        console.log(`cannot find offset for word '${varName}' the context is undefined`);
        exit();
    }

    let offset = 0;
    let currentContext: Context | undefined = context;
    while (currentContext !== undefined) {
        for (const [key, varDef] of Object.entries(currentContext.varsDefinition)) {
            if (isDefinitionAlias(currentContext, key)) {
                if (key === varName) {
                    return getWordOffset(currentContext, S.definitionAliasRegistry.get(key)!.originalName, target);
                }
                continue;
            }
            if (key === varName) return offset;
            offset += sizeOfValueType(currentContext, varDef.internalType, target);
        }
        // no need to check for "prog", we don't have a context beyond that
        if (currentContext.element?.type === "block" ||
            currentContext.element?.type === "ref_block"
        ) {
            offset += sizeOfContextMetadata(currentContext, target);
        }
        currentContext = currentContext.parent;

    }

    logError(context.element!.loc, `cannot find offset for word '${varName}'`);
    exit();
}

function getWordOffsetAndLevel(token: Token, varName: string, target: Target): { offset: number, levelToSkip: number } {

    if (token.context === undefined) {
        console.log(`cannot find offset for word '${varName}' the context is undefined`);
        exit();
    }

    let offset = 0;
    let levelToSkip = 0;
    let currentContext: Context | undefined = token.context;
    while (currentContext !== undefined) {
        const aliases = S.contextAliasNames.get(currentContext);
        for (const key in currentContext.varsDefinition) {
            const varDef = currentContext.varsDefinition[key];
            if (varDef.type === "struct") continue;
            if (aliases?.has(key) && key !== varName) continue;
            if (key === varName) {
                if (aliases?.has(key)) {
                    // Offset of the original name inside the
                    // owning context, level from the call site.
                    const original = S.definitionAliasRegistry.get(key)!.originalName;
                    let originalOffset = 0;
                    for (const k in currentContext.varsDefinition) {
                        const def = currentContext.varsDefinition[k];
                        if (aliases.has(k) || def.type === "struct") continue;
                        if (k === original) break;
                        if (def.type === "value") originalOffset += sizeOfValueType(currentContext, def.internalType, target, true, 1);
                        if (def.type === "function") originalOffset += sizeOfValueType(currentContext, "addr", target) * def.signatures.length;
                    }
                    if (varDef.type === "function") {
                        const index = token.functionSignature?.index;
                        if (index === undefined) {
                            logError(token.loc, `Cannot compute the offset of the function ${varName}, token signature is undefined`);
                            exit();
                        }
                        originalOffset += index * sizeOfValueType(currentContext, varDef.internalType, target);
                    }
                    return { offset: originalOffset, levelToSkip };
                }
                if (varDef.type === "value") return { offset, levelToSkip };
                // function
                const index = token.functionSignature?.index;
                if (index === undefined) {
                    logError(token.loc, `Cannot compute the offset of the function ${varName}, token signature is undefined`);
                    exit();
                }
                offset += index * sizeOfValueType(currentContext, varDef.internalType, target);
                return { offset, levelToSkip };
            }
            if (varDef.type === "value") offset += sizeOfValueType(currentContext, varDef.internalType, target, true, 1);
            if (varDef.type === "function") offset += sizeOfValueType(currentContext, "addr", target) * varDef.signatures.length;
        }
        offset = 0;
        currentContext = currentContext.parent;
        levelToSkip++;
    }

    logError(token.context.element!.loc, `cannot find offset for word '${varName}'`);
    exit();
}


function getWordDefinition_noparentcontext(context: Context | undefined, variableName: string, passedThruRefBlock: boolean = false): ({ isGlobalContext: boolean } & VarDefinitionSpec) | undefined {
    if (context === undefined) return undefined;
    const debug = false;
    const tryDef = context.varsDefinition[variableName];
    if (tryDef !== undefined) {
        const isGlobalContext = context.parent === undefined;
        // function cannot refer to a local words in parent context
        if (!isGlobalContext && passedThruRefBlock && tryDef.type !== "struct") return undefined;
        return { isGlobalContext, ...tryDef };
    }
    if (context.parent !== undefined) {
        const isThisARefBlock = context.element?.type === "ref_block";
        return getWordDefinition_noparentcontext(context.parent, variableName, isThisARefBlock ? true : passedThruRefBlock);
    }
    return undefined;
}

// function getWordDefinition(context: Context | undefined, variableName: string): ({ isGlobalContext: boolean } & VarDefinitionSpec) | undefined {
//     if (context === undefined) return undefined;
//     const tryDef = context.varsDefinition[variableName];
//     if (tryDef !== undefined) {
//         const isGlobalContext = context.parent === undefined;
//         // function cannot refer to a local words in parent context
//         return { isGlobalContext, ...tryDef };
//     }
//     if (context.parent !== undefined) {
//         const isThisARefBlock = context.element?.type === "ref_block";
//         return getWordDefinition(context.parent, variableName);
//     }
//     return undefined;
// }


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
                delete token.context.varsDefinition[variableName];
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
            context.varsDefinition[alias] = context.varsDefinition[name];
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
    return { parent, definition, template: undefined, clonePlan: undefined, children: new WeakMap() };
}
function expansionScopeNodeFor(completeCode: AST): ExpansionScopeNode {
    let node = S.expansionScopeRoot;
    for (const definition of completeCode) {
        let child = node.children.get(definition);
        if (child === undefined) {
            child = newExpansionScopeNode(node, definition);
            node.children.set(definition, child);
        }
        node = child;
    }
    return node;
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

function getFunctionDefinition(token: Token): VarDefinitionFunction | undefined {

    const valueDef = getWordDefinition(token.context, token.txt);
    if (valueDef === undefined) return undefined;

    if (valueDef.type !== "function") {
        logError(token.loc, `the word '${token.txt}' should refer to a function not to a value or a struct`);
        exit();
    }
    return valueDef;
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

function getAsmVarName(token: Token): string {
    const alias = S.definitionAliasRegistry.get(token.txt);
    let name = "V_" + (alias?.originalName ?? token.txt);
    if (token.functionSignature) {
        name += "_" + token.functionSignature.index;
    }
    return name;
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

// Add a field offset past the 6502 indirect-index range to the
// record pointer in AUX, so the (AUX),Y accesses that follow can
// use a small Y. Offsets that fit (with room for the +3 of a
// four-byte field) emit nothing and keep the existing code.
function c64AddFarOffsetToAux(offset: number): Assembly {
    if (offset <= 252) return [];
    return [
        "CLC",
        "LDA AUX",
        `ADC #<${offset}`,
        "STA AUX",
        "LDA AUX + 1",
        `ADC #>${offset}`,
        "STA AUX + 1",
    ];
}

function getAsmForSetWordPointedByTOS(varType: ValueType, offset: number, dereference: "YES" | "NO" | "AUXISONSTACK", target: Target): Assembly {
    if (is6502Target(target)) {

        let getAddress: Assembly;
        switch (dereference) {
            case "NO":
                getAddress = [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    "STA AUX",
                    `LDA STACKACCESS+1`,
                    "STA AUX + 1",
                ];
                break;
            case "YES":
                getAddress = [
                    "JSR POP16",
                    "LDY #0",
                    "LDA (STACKACCESS),Y",
                    "STA AUX",
                    "INY",
                    "LDA (STACKACCESS),Y",
                    "STA AUX + 1",
                ];
                break;
            case "AUXISONSTACK":
                getAddress = [
                    "PLA",
                    "STA AUX + 1",
                    "PLA",
                    "STA AUX",
                ];
                break;
        }

        if (offset > 252) {
            getAddress = getAddress.concat(c64AddFarOffsetToAux(offset));
            offset = 0;
        }

        switch (varType) {
            case "bool":
            case "byte":
                return getAddress.concat([
                    // NO_PEEPHOLE_OPT_DIRECTIVE,
                    "JSR POP16",
                    `LDY #${offset}`,
                    "LDA STACKACCESS",
                    `STA (AUX),Y`,
                ]);
            case "number":
            case "addr":
                return getAddress.concat([
                    // NO_PEEPHOLE_OPT_DIRECTIVE,
                    "JSR POP16",
                    `LDY #${offset}`,
                    "LDA STACKACCESS",
                    `STA (AUX),Y`,
                    "INY",
                    "LDA STACKACCESS + 1",
                    `STA (AUX),Y`,
                ]);
            case "long":
            case "string":
                return getAddress.concat([
                    `LDY #${offset}`,
                    `JSR POP16`,
                    "LDA STACKACCESS",
                    `STA (AUX),Y`,
                    "INY",
                    `LDA STACKACCESS + 1`,
                    `STA (AUX),Y`,
                    "INY",

                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA (AUX),Y`,
                    "INY",
                    `LDA STACKACCESS + 1`,
                    `STA (AUX),Y`,
                ]);

            case "record":
            case "void":
                console.log(`cannot compile set word for type ${varType}`);
                exit();
            default:
                if (isArrayLikeType(varType)) {
                    return getAddress.concat([
                        `LDY #${offset}`,
                        `JSR POP16`,
                        "LDA STACKACCESS",
                        `STA (AUX),Y`,
                        "INY",
                        `LDA STACKACCESS + 1`,
                        `STA (AUX),Y`,
                        "INY",

                        `JSR POP16`,
                        `LDA STACKACCESS`,
                        `STA (AUX),Y`,
                        "INY",
                        `LDA STACKACCESS + 1`,
                        `STA (AUX),Y`,
                    ]);
                }
                if (varType[0] === "word") {
                    return getAddress.concat([
                        `LDY #${offset}`,
                        `JSR POP16`,
                        "LDA STACKACCESS",
                        `STA (AUX),Y`,
                        "INY",
                        `LDA STACKACCESS + 1`,
                        `STA (AUX),Y`,
                        "INY",

                        `JSR POP16`,
                        `LDA STACKACCESS`,
                        `STA (AUX),Y`,
                        "INY",
                        `LDA STACKACCESS + 1`,
                        `STA (AUX),Y`,
                    ]);
                }
                return getAddress.concat([
                    "JSR POP16",
                    `LDY #${offset}`,
                    "LDA STACKACCESS",
                    `STA (AUX),Y`,
                    "INY",
                    "LDA STACKACCESS + 1",
                    `STA (AUX),Y`,
                ]);
        }
    }
    if (target === "freebsd") {
        switch (varType) {
            case "number":
            case "byte":
            case "long":
            case "addr":
            case "bool":
                return [
                    "pop rbx",
                    "pop rax",
                    `mov [rax + ${offset}], rbx`,
                ];
            case "string":
                return [
                    "pop rbx",
                    "pop rcx",
                    "pop rax",
                    `mov [rax + ${offset}], rbx`,
                    `mov [rax + ${offset + 8}], rcx`,
                ];
            case "record":
            case "void":
                return [];
            default:
                if (isArrayLikeType(varType)) {
                    return [
                        "pop rbx", // array add
                        "pop rcx", // array len
                        "pop rax", // dest address
                        `mov [rax + ${offset}], rbx`,
                        `mov [rax + ${offset + 8}], rcx`,
                    ];
                }
                if (varType[0] === "word") {
                    return [
                        "pop rbx",
                        "pop rcx",
                        "pop rax",
                        `mov [rax + ${offset}], rbx`,
                        `mov [rax + ${offset + 8}], rcx`,
                    ];
                }
                return [
                    "pop rbx",
                    "pop rax",
                    `mov [rax + ${offset}], rbx`,
                ];
        }
    }
    console.log(`target system '${target}' unknown`);
    exit();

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

function getAsmForGetWordPointedByTOS(varType: ValueType, offset: number, target: Target): Assembly {
    if (is6502Target(target)) {
        const effectiveOffset = offset > 252 ? 0 : offset;
        const addFarOffset = c64AddFarOffsetToAux(offset);
        switch (varType) {
            case "bool":
            case "byte":
                return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "STA AUX",
                    "LDA STACKACCESS + 1",
                    "STA AUX + 1",
                    ...addFarOffset,
                    `LDY #${effectiveOffset}`,
                    `LDA (AUX),Y`,
                    `STA STACKACCESS`,
                    `LDA #0`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`,
                ];
            case "number":
            case "addr":
                return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "STA AUX",
                    "LDA STACKACCESS + 1",
                    "STA AUX + 1",

                    ...addFarOffset,
                    `LDY #${effectiveOffset}`,
                    `LDA (AUX),Y`,
                    `STA STACKACCESS`,
                    "INY",
                    `LDA (AUX),Y`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`,
                ];
            case "long":
            case "string":
                return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "STA AUX",
                    "LDA STACKACCESS + 1",
                    "STA AUX + 1",

                    ...addFarOffset,
                    `LDY #${effectiveOffset + 3}`,
                    `LDA (AUX),Y`,
                    `STA STACKACCESS + 1`,
                    "DEY",
                    `LDA (AUX),Y`,
                    `STA STACKACCESS + 0`,
                    `JSR PUSH16`,
                    "DEY",
                    `LDA (AUX),Y`,
                    `STA STACKACCESS + 1`,
                    "DEY",
                    `LDA (AUX),Y`,
                    `STA STACKACCESS + 0`,
                    `JSR PUSH16`,
                ];
            case "record":
            case "void":
                return [];
            default:
                if (isArrayLikeType(varType)) {
                    return [
                        "JSR POP16",
                        "LDA STACKACCESS",
                        "STA AUX",
                        "LDA STACKACCESS + 1",
                        "STA AUX + 1",

                        ...addFarOffset,
                        `LDY #${effectiveOffset} + 3`,
                        `LDA (AUX),Y`,
                        `STA STACKACCESS + 1`,
                        "DEY",
                        `LDA (AUX),Y`,
                        `STA STACKACCESS`,
                        `JSR PUSH16`,
                        "DEY",
                        `LDA (AUX),Y`,
                        `STA STACKACCESS + 1`,
                        "DEY",
                        `LDA (AUX),Y`,
                        `STA STACKACCESS`,
                        `JSR PUSH16`,
                    ];
                }
                if (varType[0] === "word") {
                    return [
                        "JSR POP16",
                        "LDA STACKACCESS",
                        "STA AUX",
                        "LDA STACKACCESS + 1",
                        "STA AUX + 1",

                        ...addFarOffset,
                        `LDY #${effectiveOffset + 3}`,
                        `LDA (AUX),Y`,
                        `STA STACKACCESS + 1`,
                        "DEY",
                        `LDA (AUX),Y`,
                        `STA STACKACCESS + 0`,
                        `JSR PUSH16`,
                        "DEY",
                        `LDA (AUX),Y`,
                        `STA STACKACCESS + 1`,
                        "DEY",
                        `LDA (AUX),Y`,
                        `STA STACKACCESS + 0`,
                        `JSR PUSH16`,
                    ];
                }
                return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "STA AUX",
                    "LDA STACKACCESS + 1",
                    "STA AUX + 1",

                    ...addFarOffset,
                    `LDY #${effectiveOffset}`,
                    `LDA (AUX),Y`,
                    `STA STACKACCESS`,
                    "INY",
                    `LDA (AUX),Y`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`,
                ];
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
                    "pop rax",
                    `mov rbx, [rax + ${offset}]`,
                    "push rbx",
                ];
            case "string":
                return [
                    "pop rax",
                    `mov rbx, [rax + ${offset + 8}]`,
                    "push rbx",
                    `mov rbx, [rax + ${offset}]`,
                    "push rbx",
                ];
            case "record":
            case "void":
                return [];
            default:
                if (isArrayLikeType(varType)) {
                    return [
                        "pop rax",
                        `mov rbx, [rax + ${offset + 8}]`,
                        "push rbx",
                        `mov rbx, [rax + ${offset}]`,
                        "push rbx",
                    ]
                }
                if (varType[0] === "word") {
                    return [
                        "pop rax",
                        `mov rbx, [rax + ${offset + 8}]`,
                        "push rbx",
                        `mov rbx, [rax + ${offset}]`,
                        "push rbx",
                    ];
                }
                return [
                    "pop rax",
                    `mov rbx, [rax + ${offset}]`,
                    "push rbx",
                ];
        }

    }
    console.log(`target system '${target}' unknown`);
    exit();


}

function getAsmForSetWordGlobal(varType: ValueType, asmVarName: string, offset: number, target: Target): Assembly {
    if (is6502Target(target)) {
        switch (varType) {
            case "bool":
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${asmVarName} + ${offset}`,
                ];
            case "number":
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${asmVarName} + ${offset}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${asmVarName} + ${offset + 1}`,
                ];
            case "byte":
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${asmVarName} + ${offset}`,
                ];
            case "long":
            case "string":
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${asmVarName} + ${offset + 0}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${asmVarName} + ${offset + 1}`,

                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${asmVarName} + ${offset + 2}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${asmVarName} + ${offset + 3}`,
                ];
            case "addr":
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${asmVarName} + ${offset}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${asmVarName} + ${offset + 1}`,
                ];
            case "record":
            case "void":
                return [];
            default:
                if (isArrayLikeType(varType)) {
                    return [
                        `JSR POP16`,
                        `LDA STACKACCESS`,
                        `STA ${asmVarName} + ${offset + 0}`,
                        `LDA STACKACCESS + 1`,
                        `STA ${asmVarName} + ${offset + 1}`,

                        `JSR POP16`,
                        `LDA STACKACCESS`,
                        `STA ${asmVarName} + ${offset + 2}`,
                        `LDA STACKACCESS + 1`,
                        `STA ${asmVarName} + ${offset + 3}`,
                    ]
                }
                if (varType[0] === "word") {
                    return [
                        `JSR POP16`,
                        `LDA STACKACCESS`,
                        `STA ${asmVarName} + ${offset + 0}`,
                        `LDA STACKACCESS + 1`,
                        `STA ${asmVarName} + ${offset + 1}`,

                        `JSR POP16`,
                        `LDA STACKACCESS`,
                        `STA ${asmVarName} + ${offset + 2}`,
                        `LDA STACKACCESS + 1`,
                        `STA ${asmVarName} + ${offset + 3}`,
                    ];
                }
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${asmVarName} + ${offset}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${asmVarName} + ${offset + 1}`,
                ];
            //logError(token.loc, `cannot compile asm to retrieve value for '${token.txt}' of '${humanReadableType(varType)}' type`);
            //exit();
        }
    }
    if (target === "freebsd") {
        if (offset > 0) {
            console.log("cannot store with offset yet");
            exit();
        }
        switch (varType) {
            case "number":
            case "long":
                return [
                    "pop rax",
                    `mov [${asmVarName}], rax`,
                ]
            case "byte":
                return [
                    "pop rax",
                    `mov [${asmVarName}], rax`,
                ]

            case "string":
                return [
                    "pop rax",
                    `mov [${asmVarName}], rax`,
                    "pop rax",
                    `mov [${asmVarName}+8], rax`,
                ]
            case "bool":
                return [
                    "pop rax",
                    `mov [${asmVarName}], rax`,
                ]
            case "addr":
                return [
                    "pop rax",
                    `mov [${asmVarName}], rax`,
                ]
            case "record":
            case "void":
                return [];
            default:
                if (isArrayLikeType(varType)) {
                    return [
                        "pop rax",
                        `mov [${asmVarName}], rax`,
                        "pop rax",
                        `mov [${asmVarName}+8], rax`,
                    ];
                }
                if (varType[0] === "word") {
                    return [
                        "pop rax",
                        `mov [${asmVarName}], rax`,
                        "pop rax",
                        `mov [${asmVarName}+8], rax`,
                    ]
                }
                return [
                    "pop rax",
                    `mov [${asmVarName}], rax`,
                ]

        }
    }
    console.log(`target system '${target}' unknown`);
    exit();
}

function getAsmForSetWordFixed(token: Token, address: number, varType: ValueType, asmVarName: string, offset: number, target: Target): Assembly {
    if (is6502Target(target)) {
        const size = sizeOfValueType(token.context!, varType, target, true, 1);
        switch (size) {
            case 1:
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${address + offset}`,
                ];
            case 2:
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${address + offset}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${address + offset + 1}`,
                ];
            case 4:
                return [
                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${address + offset}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${address + offset + 1}`,

                    `JSR POP16`,
                    `LDA STACKACCESS`,
                    `STA ${address + offset + 2}`,
                    `LDA STACKACCESS + 1`,
                    `STA ${address + offset + 3}`,
                ];
            default:
                logError(token.loc, `size ${size} is not correct for '${token.txt}' of '${humanReadableType(varType)}' type`);
                exit();
        }
    }
    if (target === "freebsd") {
        console.log(`target system '${target}' not yet implemented`);
        exit();
    }

    console.log(`target system '${target}' unknown`);
    exit();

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

function getAsmPutWordAddressOnTOS(valueType: ValueType, caller: Token, callee: Token, offset: number, saveStaticContextOnStack: boolean, target: Target): Assembly {
    if (!is6502Target(target)) {
        console.log(`target system '${target}' unknown`);
        exit();
    }

    const callerLevel = caller.context?.level;
    const calleeLevel = callee.context?.level;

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
    const ret: Assembly = [];
    const sizeOfCurrentContext = sizeOfContextWithMetadata(currentContext, target);

    // todo: make this optimization works !
    if (levelsToClimb === 0) {
        if (saveStaticContextOnStack) {
            const offsetFromBottom = sizeOfContextWithMetadata(currentContext!, target) - offset - 1;
            return [
                `LDA #${CTX_PAGE}`,
                "STA STACKACCESS + 1",
                "LDA CTX_SP16",
                "CLC",
                `ADC #${sizeOfCurrentContext}`,
                "STA STACKACCESS",
                "; save the start of the static context on the 6502 stack",
                "PHA",
                "SEC",
                `SBC #${offsetFromBottom}`,
                "STA STACKACCESS",
                "JSR PUSH16"
            ];
        } else {
            const offsetFromBottom = sizeOfContextWithMetadata(currentContext!, target) - offset - 1;
            const offsetFromTop = sizeOfCurrentContext - offsetFromBottom;
            return [
                `LDA #${CTX_PAGE}`,
                "STA STACKACCESS + 1",
                "LDA CTX_SP16",
                "CLC",
                `ADC #${offsetFromTop}`,
                "STA STACKACCESS",
                "JSR PUSH16"
            ];
        }


        //     const offsetFromBottom = sizeOfContextWithMetadata(currentContext!, target) - offset - 1;
        //     if (saveStaticContextOnStack) {
        //         ret.push(...[
        //             `LDA #${CTX_PAGE}`,
        //             "STA STACKACCESS + 1",
        //             "LDA CTX_SP16",
        //             "CLC",
        //             `ADC #${sizeOfCurrentContext}`,
        //             "; save the start of the static context on the 6502 stack",
        //             "PHA",
        //             "SEC",
        //             `SBC #${offsetFromBottom}`,
        //             "STA STACKACCESS"
        //         ]);
        //     } else {
        //         ret.push(...[
        //             `LDA #${CTX_PAGE}`,
        //             "STA STACKACCESS + 1",
        //             "LDA CTX_SP16",
        //             "CLC",
        //             `ADC #${sizeOfCurrentContext - offsetFromBottom}`,
        //             "STA STACKACCESS"
        //         ]);
        //     }
        //     return ret;
    }

    //let currentAddress = simEnv.ctxStack.length - sizeOfContextWithMetadata(currentContext, "sim");

    ret.push(...[
        "LDY #0",
        `LDA #${CTX_PAGE}`,
        "STA STACKACCESS + 1",
        "LDA CTX_SP16",
        "CLC",
        `ADC #${sizeOfCurrentContext}`,
        "STA STACKACCESS",
    ]);

    while (levelsToClimb > 0) {
        if (currentContext === undefined) {
            logError(caller.loc, `cannot climb thru the contexts: caller level ${callerLevel}, callee level ${calleeLevel}, levels to climb: ${levelsToClimb}`);
            exit();
        }
        currentContext = currentContext.parent;
        levelsToClimb--;

        //currentAddress = simEnv.ctxStack[currentAddress];
        ret.push("LDA (STACKACCESS),Y");
        if (levelsToClimb > 0) ret.push("STA STACKACCESS");
    }

    // In case of a function call, push the start of static context in the stack
    ret.push(saveStaticContextOnStack ? `; word '${caller.txt}' is a function` : `; no need to save the static context address on stack for word '${caller.txt}'`);
    if (saveStaticContextOnStack) ret.push(...[
        "; save the start of the static context on the 6502 stack",
        "PHA",
    ]);

    // in stackaccess now we have the start of the static context containing the word
    // now is time to add the offset
    // currentAddress += sizeOfContextWithMetadata(currentContext!, "sim") - offset - 1;
    const offsetFromBottom = sizeOfContextWithMetadata(currentContext!, target) - offset - 1;
    if (offsetFromBottom !== 0) {
        ret.push(...[
            "SEC",
            `SBC #${offsetFromBottom}`,
            "STA STACKACCESS",
        ]);
    }
    ret.push(...[
        "JSR PUSH16"
    ]);

    return ret;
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

function getAsmForGetWordGlobal(token: Token, varType: ValueType, asmVarName: string, isFunction: boolean, target: Target): Assembly {
    if (is6502Target(target)) {
        if (isFunction) {
            return [
                `LDA ${asmVarName}`,
                `STA CALL_FUN_@ + 1`,
                `LDA ${asmVarName} + 1`,
                `STA CALL_FUN_@ + 2`,

                // Push the static context address onto stack
                // since we are getting a global function we store 0
                "; Push the static context address onto stack (1 byte)",
                "LDY CTX_SP16",
                "LDA #0",
                `STA ${CTX_PAGE * 256},Y`,
                "DEY",
                "STY CTX_SP16",

                "CALL_FUN_@:",
                `JSR $1111 ; will be overwritten`
            ];
        }
        switch (varType) {
            case "bool":
                return [
                    `LDA ${asmVarName}`,
                    `STA STACKACCESS`,
                    `LDA #0`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            case "number":
                return [
                    `LDA ${asmVarName}`,
                    `STA STACKACCESS`,
                    `LDA ${asmVarName} + 1`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            case "byte":
                return [
                    `LDA ${asmVarName}`,
                    `STA STACKACCESS`,
                    `LDA #0`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            case "long":
            case "string":
                return [
                    `LDA ${asmVarName} + 2`,
                    `STA STACKACCESS`,
                    `LDA ${asmVarName} + 3`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`,
                    `LDA ${asmVarName} + 0`,
                    `STA STACKACCESS`,
                    `LDA ${asmVarName} + 1`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            case "addr":
                return [
                    `LDA ${asmVarName}`,
                    `STA CALL_FUN_@ + 1`,
                    `LDA ${asmVarName} + 1`,
                    `STA CALL_FUN_@ + 2`,
                    "CALL_FUN_@:",
                    `JSR $1111 ; will be overwritten`
                ]
            case "record":
                return [
                    `LDA ${asmVarName}`,
                    `STA STACKACCESS`,
                    `LDA ${asmVarName} + 1`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            case "void":
                logError(token.loc, `cannot compile asm to retrieve value for '${token.txt}' of '${humanReadableType(varType)}' type`);
                exit();
            default:
                if (isArrayLikeType(varType)) {
                    return [
                        `LDA ${asmVarName} + 2`,
                        `STA STACKACCESS`,
                        `LDA ${asmVarName} + 3`,
                        `STA STACKACCESS + 1`,
                        `JSR PUSH16`,
                        `LDA ${asmVarName} + 0`,
                        `STA STACKACCESS`,
                        `LDA ${asmVarName} + 1`,
                        `STA STACKACCESS + 1`,
                        `JSR PUSH16`
                    ]
                }

                if (varType[0] === "word") {
                    return [
                        `LDA ${asmVarName} + 2`,
                        `STA STACKACCESS`,
                        `LDA ${asmVarName} + 3`,
                        `STA STACKACCESS + 1`,
                        `JSR PUSH16`,
                        `LDA ${asmVarName} + 0`,
                        `STA STACKACCESS`,
                        `LDA ${asmVarName} + 1`,
                        `STA STACKACCESS + 1`,
                        `JSR PUSH16`
                    ];
                }

                return [
                    `LDA ${asmVarName}`,
                    `STA STACKACCESS`,
                    `LDA ${asmVarName} + 1`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];

        }
    }
    if (target === "freebsd") {
        if (isFunction) {
            return [
                `mov rbx, [${asmVarName}]`,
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
                    `mov rax, [${asmVarName}]`,
                    `push rax`,
                ]
            case "string":
                return [
                    `mov rax, [${asmVarName} + 8]`,
                    `push rax`,
                    `mov rax, [${asmVarName}]`,
                    `push rax`,
                ]
            case "void":
            case "record":
                logError(token.loc, `cannot compile asm to retrieve value for '${token.txt}' of '${humanReadableType(varType)}' type`);
                exit();
            default:
                if (isArrayLikeType(varType)) {
                    return [
                        `mov rax, [${asmVarName} + 8]`,
                        `push rax`,
                        `mov rax, [${asmVarName}]`,
                        `push rax`,
                    ]
                }
                if (varType[0] === "word") {
                    return [
                        `mov rax, [${asmVarName} + 8]`,
                        `push rax`,
                        `mov rax, [${asmVarName}]`,
                        `push rax`,
                    ]
                }
                return [
                    //`mov rax, ${asmVarName}`,
                    `mov rax, [${asmVarName}]`,
                    `push rax`,
                ];

        }
    }
    console.log(`target system '${target}' unknown`);
    exit();
}

function getAsmForGetWordFixed(token: Token, address: number, varType: ValueType, asmVarName: string, isFunction: boolean, target: Target): Assembly {
    if (is6502Target(target)) {
        if (isFunction) {
            return [
                `LDA ${address}`,
                `STA CALL_FUN_@ + 1`,
                `LDA ${address + 1}`,
                `STA CALL_FUN_@ + 2`,
                "CALL_FUN_@:",
                `JSR $DEAD ; will be overwritten`
            ];
        }
        const size = sizeOfValueType(token.context!, varType, target, true, 1);
        switch (size) {
            case 1:
                return [
                    `LDA ${address}`,
                    `STA STACKACCESS`,
                    `LDA #0`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            case 2:
                return [
                    `LDA ${address}`,
                    `STA STACKACCESS`,
                    `LDA ${address + 1}`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            case 4:
                return [
                    `LDA ${address + 2}`,
                    `STA STACKACCESS`,
                    `LDA ${address + 3}`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`,
                    `LDA ${address}`,
                    `STA STACKACCESS`,
                    `LDA ${address + 1}`,
                    `STA STACKACCESS + 1`,
                    `JSR PUSH16`
                ];
            default:
                logError(token.loc, `size ${size} not correct for token '${token.txt}' of '${humanReadableType(varType)}' type`);
                exit();
        }
    }

    if (target === "freebsd") {
        logError(token.loc, `getwordfixed for ${target} is not implemented yet`);
        exit();
    }

    console.log(`target system '${target}' unknown`);
    exit();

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

function getAsmForGetWordLocalUsingOffsetAndLevel(valueType: ValueType, caller: Token, callee: Token, isFunction: boolean, offset: number, target: Target): Assembly {

    if (!is6502Target(target)) {
        console.log(`target system '${target}' unknown`);
        exit();
    }

    const ret: Assembly = [];

    ret.push(...getAsmPutWordAddressOnTOS(valueType, caller, callee, offset, isFunction, target));
    ret.push(...getAsmForGetWordPointedByTOS(isFunction ? "addr" : valueType, 0, target));

    if (isFunction) {
        ret.push(...[
            // set the address for the call
            "JSR POP16",
            `LDA STACKACCESS`,
            `STA CALL_FUN_@ + 1`,
            `LDA STACKACCESS + 1`,
            `STA CALL_FUN_@ + 2`,

            // Push the static context address onto stack
            // CTXPAGE * 256,X
            "; Push the static context address onto stack (1 byte)",
            "LDY CTX_SP16",

            "PLA",
            `STA ${CTX_PAGE * 256},Y`,
            "DEY",
            "STY CTX_SP16",

            "CALL_FUN_@:",
            `JSR $1111 ; will be overwritten`
        ]);
    }

    return ret;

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

function getVarNamesInText(txt: string): Array<string> {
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


// plus/minus with one byte operand and one integer literal:
// the literal is elaborated as a byte, so the result is a
// byte wrapping modulo 256 like byte op byte.
function adaptByteLiteralOperands(token: Token) {
    if (token.childs.length !== 2) return;
    const [left, right] = token.childs;
    if (getReturnTypeOfAWord(left) === "byte") adaptLiteralToByte(right, `'${token.txt}' with a byte operand`);
    if (getReturnTypeOfAWord(right) === "byte") adaptLiteralToByte(left, `'${token.txt}' with a byte operand`);
}

type Spec = Array<["type", ValueType] | ["token", TokenType] | "any">

function assertChildNumber(token: Token, spec: number | Spec) {

    if (typeof spec === "number") {
        if (token.childs.length !== spec) {
            logError(token.loc, `'${token.txt}' is supposed to have ${spec} parameters, got ${token.childs.length}`);
            dumpAst(token);
            exit();
        }
    } else {
        if (token.childs.length !== spec.length) {
            logError(token.loc, `'${token.txt}' is supposed to have ${spec.length} parameters, got ${token.childs.length}`);
            dumpAst(token);
            exit();
        }

        for (let i = 0; i < spec.length; i++) {
            const paramSpec = spec[i];
            if (paramSpec === "any") continue;
            const strParams = spec.map(t => t === "any" ? "Any Type" : (t[0] === "token" ? humanReadableToken(t[1]) : humanReadableType(t[1]))).join(", ");
            if (paramSpec[0] === "token") {
                if (token.childs[i].type !== paramSpec[1]) {
                    const strParamType = humanReadableToken(token.childs[i].type);
                    const strExpectedParamType = humanReadableToken(paramSpec[1]);
                    logError(token.childs[i].loc, `'${token.txt}' expects ${strParams} as parameters, but ${token.childs[i].txt} is a ${strParamType} (should be ${strExpectedParamType})`);
                    dumpAst(token);
                    exit();
                }
            } else {
                if (!areTypesEqual(paramSpec[1], getReturnTypeOfAWord(token.childs[i]))) {
                    const strParamType = humanReadableType(getReturnTypeOfAWord(token.childs[i]));
                    const strExpectedParamType = humanReadableType(paramSpec[1]);
                    logError(token.childs[i].loc, `'${token.txt}' expects ${strParams} as parameters, but ${token.childs[i].txt} is a ${strParamType} (should be ${strExpectedParamType})`);
                    dumpAst(token);
                    exit();
                }
            }

        }

    }

}


function getAsmPrintTopOfStack(type: ValueType, newLine: boolean, target: Target): Assembly {

    if (is6502Target(target)) {
        const newLineAsm = newLine ? ["LDA #13", "JSR EMIT"] : [];

        switch (type) {
            case "number":
                return [
                    "JSR POP16",
                    "JSR PRINT_INT",
                    ...newLineAsm
                ]
            case "long":
                return [
                    "JSR PRINT_LONG",
                    ...newLineAsm
                ]
            case "string":
                return [
                    "JSR PRINT_STRING",
                    ...newLineAsm
                ]
            case "byte":
                return [
                    "JSR POP16",
                    "LDA #0",
                    "STA STACKACCESS + 1",
                    "JSR PRINT_INT",
                    ...newLineAsm
                ]
            case "bool":
                return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "BNE print_true@",
                    "LDA STACKACCESS + 1",
                    "BNE print_true@",
                    "LDA #78 ; 'N'",
                    "JMP print_bool@",
                    "print_true@:",
                    "LDA #89 ; 'Y'",
                    "print_bool@:",
                    "JSR EMIT",
                    ...newLineAsm
                ]
            case "addr":
                return [
                    "; print addr ?",
                    "JSR POP16",
                    "JSR PRINT_INT",
                    ...newLineAsm
                ]
            case "void":
            case "record":
                console.log(`printing '${humanReadableType(type)}' is not implemented`);
                exit();
            default:
                if (type[0] === "word") {
                    return [
                        "JSR PRINT_STRING",
                        ...newLineAsm
                    ];
                }
                // Arrays and structs go through the
                // descriptor interpreter (PRINT_VALUE),
                // never here: reaching this is a compiler
                // bug, not a [...] placeholder.
                console.log(`internal: scalar print of '${humanReadableType(type)}'`);
                exit();
                if (type[0] === "addr") {
                    return [
                        "; print addr ?",
                        "JSR POP16",
                        "JSR PRINT_INT",
                        ...newLineAsm
                    ];
                }
        }
    }
    if (target === "freebsd") {
        const newLineAsm = newLine ? ["call print_lf"] : [];
        switch (type) {
            case "number":
            case "byte":
            case "long":
            case "addr":
                return [
                    "pop rax",
                    "call print_uint",
                    ...newLineAsm
                ]
            case "string":
                return [
                    "pop rax",
                    "mov rsi, rax",
                    "pop rax",
                    "mov rdx, rax",
                    "mov rax, 4",
                    "mov rdi, 1",
                    "syscall",
                    ...newLineAsm
                ];
            case "bool":
                return [
                    "pop rax",
                    "cmp rax, 0",
                    "jne .not_zero@",
                    "push 'N'",
                    "jmp .print@",
                    ".not_zero@:",
                    "push 'Y'",
                    ".print@:",
                    "mov rsi, rsp",
                    "mov rdx, 1",
                    "mov rax, 4",
                    "mov rdi, 1",
                    "syscall",
                    "pop rax",
                    ...newLineAsm
                ]
            case "void":
            case "record":
                console.log(`printing '${humanReadableType(type)}' is not implemented`);
                exit();

            default:
                if (type[0] === "word") {
                    return [
                        "pop rax",
                        "mov rsi, rax",
                        "pop rax",
                        "mov rdx, rax",
                        "mov rax, 4",
                        "mov rdi, 1",
                        "syscall",
                        ...newLineAsm
                    ];
                }
                console.log(`internal: scalar print of '${humanReadableType(type)}'`);
                exit();
        }
    }
    console.log(`target system '${target}' unknown`);
    exit();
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


function printDescriptorAsm(): string[] {
    return S.printDescriptors.flatMap(d => d.lines);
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

function getAsmAddressOfLiteral(context: Context, type: ValueType, target: Target) {
    if (is6502Target(target)) {
        switch (type) {
            case "addr":
            case "bool":
            case "byte":
            case "number":
                const size = sizeOfValueType(context, type, target);
                const ret: Assembly = [];
                ret.push(...[
                    NO_PEEPHOLE_OPT_DIRECTIVE,
                    "JSR POP16",
                    "LDX SP16",
                    "DEX",
                    "STX STACKACCESS",
                    "LDX #0",
                    "STX STACKACCESS + 1",
                    "JSR PUSH16",
                    //"INX",
                ]);
                return ret;
            case "record":
            case "long":
            case "string":
                return [
                    "LDX SP16",
                    "LDA STACKBASE + 1,X",
                    "STA STACKBASE + 3,X",
                    "LDA STACKBASE + 2,X",
                    "STA STACKBASE + 4,X",
                    "INX",
                    "INX",
                    "STX SP16",
                ];
            default:
                if (type?.[0] === "word") {
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "STA STACKBASE + 3,X",
                        "LDA STACKBASE + 2,X",
                        "STA STACKBASE + 4,X",
                        "INX",
                        "INX",
                        "STX SP16",
                    ];
                } else if (isArrayLikeType(type)) {
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "STA STACKBASE + 3,X",
                        "LDA STACKBASE + 2,X",
                        "STA STACKBASE + 4,X",
                        "INX",
                        "INX",
                        "STX SP16",
                    ];
                } else if (type?.[0] === "usertype") {
                    return [];
                } else {
                    console.log(`unable to get address for word of type ${humanReadableType(type)}`);
                    exit();
                }
        }
    }
    if (target === "freebsd") {
        console.log(`address of literal is not implemented yet!`);
        exit();
    }
    console.log(`target system '${target}' unknown`);
    exit();
}

function getAsmAddressOfWord(token: Token, varDef: VarDefinitionValue, varName: string, target: Target) {

    if (is6502Target(target)) {
        if (WORD_ADDRESSING_SCHEME === "FIXED") {
            const address = varDef.address;
            if (varDef.internalType === "addr" || varDef.internalType === "bool" || varDef.internalType === "byte" || varDef.internalType === "number" || varDef.internalType === "long") {
                return [
                    `; get address of ${token.txt} which is ${address}`,
                    `LDA #<${address}`,
                    `STA STACKACCESS`,
                    `LDA #>${address}`,
                    `STA STACKACCESS+1`,
                    "JSR PUSH16",
                ]
            } else {
                return [
                    `LDA ${address}`,
                    `STA STACKACCESS`,
                    `LDA ${address}+1`,
                    `STA STACKACCESS+1`,
                    "JSR PUSH16",
                ]
            }
        } else {
            const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, target);
            switch (varDef.internalType) {
                case "addr":
                case "bool":
                case "byte":
                case "number":
                    return getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target);
                case "record":
                case "string":
                    const ret = getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target);
                    ret.push(...getAsmForGetWordPointedByTOS(varDef.internalType, 0, target));
                    ret.push(...[
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "STA STACKBASE + 3,X",
                        "LDA STACKBASE + 2,X",
                        "STA STACKBASE + 4,X",
                        "INX",
                        "INX",
                        "STX SP16",
                    ]);
                    return ret;
                case "void":
                    console.log(`unable to get address for word '${token.txt}' of type 'void'`);
                    exit();
                default:
                    switch (varDef.internalType[0]) {
                        case "addr":
                            break;
                        case "array": {
                            const ret = getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target);
                            ret.push(...getAsmForGetWordPointedByTOS(varDef.internalType, 0, target));
                            ret.push(...[
                                "LDX SP16",
                                "LDA STACKBASE + 1,X",
                                "STA STACKBASE + 3,X",
                                "LDA STACKBASE + 2,X",
                                "STA STACKBASE + 4,X",
                                "INX",
                                "INX",
                                "STX SP16",
                            ]);
                            return ret;
                        }
                        case "word": {
                            const ret = getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target);
                            ret.push(...getAsmForGetWordPointedByTOS(varDef.internalType, 0, target));
                            ret.push(...[
                                "LDX SP16",
                                "LDA STACKBASE + 1,X",
                                "STA STACKBASE + 3,X",
                                "LDA STACKBASE + 2,X",
                                "STA STACKBASE + 4,X",
                                "INX",
                                "INX",
                                "STX SP16",
                            ]);
                            return ret;
                        }
                        case "usertype":
                            return getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target);
                            break;
                    }
                    console.log(`unable to get address for word '${token.txt}' of type ${humanReadableType(varDef.internalType)}`);
                    exit();
            }
        }
    } else if (target === "freebsd") {
        if (WORD_ADDRESSING_SCHEME === "FIXED") {
            console.log(`FIXED addressing mode for '${target}' is not implemented yet`);
            exit();
        } else {
            const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, target);
            return [
                "mov rax, [ctx_stack_rsp]",
                `add rax, ${offset}`,
                "push rax",
            ];
        }
    } else {
        console.log(`target system '${target}' unknown`);
        exit();
    }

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

function getAsmCtxToHeap(size: Number, target: Target, label: number): Assembly {
    const strLabel = String(label) + "_@";
    if (is6502Target(target)) {
        if (size === 1) {
            return [
                "JSR POP16",
                "LDY #0",
                "LDA STACKACCESS",
                "STA (HEAPADD),Y",
                "INC HEAPADD",
                `BNE CTX_TO_HEAP_NO_CARRY_${strLabel}`,
                "INC HEAPADD+1",
                `CTX_TO_HEAP_NO_CARRY_${strLabel}:`
            ]
        }
        if (size === 2) {
            return [
                "JSR POP16",
                "LDY #0",
                "LDA STACKACCESS",
                "STA (HEAPADD),Y",
                "INY",
                "LDA STACKACCESS + 1",
                "STA (HEAPADD),Y",
                "LDA HEAPADD",
                "CLC",
                "ADC #2",
                "STA HEAPADD",
                "LDA HEAPADD + 1",
                "ADC #0",
                "STA HEAPADD + 1",
            ]
        }
        if (size === 4) {
            return [
                "JSR POP16",
                "LDY #0",
                "LDA STACKACCESS",
                "STA (HEAPADD),Y",
                "INY",
                "LDA STACKACCESS + 1",
                "STA (HEAPADD),Y",
                "INY",
                "JSR POP16",
                "LDA STACKACCESS",
                "STA (HEAPADD),Y",
                "INY",
                "LDA STACKACCESS + 1",
                "STA (HEAPADD),Y",
                "LDA HEAPADD",
                "CLC",
                "ADC #4",
                "STA HEAPADD",
                "LDA HEAPADD + 1",
                "ADC #0",
                "STA HEAPADD + 1",
            ]
        }

        console.log(`Error in getAsmCtxToHeap, size of ${size} is not handled!`);
        exit();
    }
    console.log(`Error in getAsmCtxToHeap, target ${target} is not implemented!`);
    exit();
}

// No comment inside an asm body has meaning for the
// compiler. The signature forms that used to live in
// comments are syntax now -- result type after the asm
// word (asm Byte [...]), input parameters as classic
// declarations in a naked definition or asm macro,
// position as infix/postfix/priority directives -- and
// the old comment forms are clear errors pointing at
// the syntax, never silently ignored.
function checkAsmSignatureComments(token: Token) {
    const lines = token.type === "literal" ? [token] : token.childs;
    for (const line of lines) {
        const text = line.txt.trimStart().toLowerCase();
        if (text.startsWith("; ins:")) {
            logError(line.loc, `'; ins:' comment is not an asm input signature: inline asm has no typed inputs, define an asm macro with classic parameters ('name :[ 'x Byte '[ asm Byte [...] ] ]) for typed inputs`);
            exit();
        }
        if (text.startsWith("; out:")) {
            logError(line.loc, `'; out:' comment is not the asm result type: write asm Byte [...] with the type after asm, or asm [...] for void`);
            exit();
        }
        if (text.startsWith("; infix") || text.startsWith("; postfix")) {
            const directive = text.startsWith("; infix") ? "infix" : "postfix";
            logError(line.loc, `'; ${directive}' comment is not an asm position: declare ${directive} (and priority) with the definition directive, 'name :[ ${directive} priority 70 ... ]`);
            exit();
        }
    }
}

function getAsmSignature(token: Token, asmToken?: Token): { ins: ValueType[], out: ValueType } {
    // The result type is syntax after the asm word
    // (asm Byte [...], no type is void), consumed by
    // parse() into asmToken.asmOut. The inputs come from
    // classic parameter declarations (asmIns, set for an
    // asm macro expansion or the direct-asm definition
    // form); ordinary inline asm has no typed inputs,
    // only its code array.
    const out: ValueType = asmToken?.asmOut ?? "void";
    if (token.type === "literal" && token.out === "string") {
        checkAsmSignatureComments(token);
        return { ins: asmToken?.asmIns === undefined ? [] : ["addr", ...asmToken.asmIns], out };
    }
    if (token.type !== "array_block" && token.type !== "block") {
        logError(token.loc, `This should be an array of strings with the asm code, instead is ${humanReadableToken(token.type)}`);
        exit();
    }
    checkAsmSignatureComments(token);
    return { ins: ["addr", ...(asmToken?.asmIns ?? [])], out };
}


// Operand types of a numeric binary operator, or the
// [number, number] fallback whose mismatch the typechecker
// reports for non-numeric operands, as before Long existed.
function numericOperandTypes(token: Token, adaptByteLiteral = false): [ValueType, ValueType] {
    if (adaptByteLiteral) adaptByteLiteralOperands(token);
    const type1 = getReturnTypeOfAWord(token.childs[0]);
    const type2 = getReturnTypeOfAWord(token.childs[1]);
    if (isNumericValueType(type1) && isNumericValueType(type2)) return [type1, type2];
    return ["number", "number"];
}

// Simulator comparison operands: a mixed Number/Long
// comparison truncates the Number operand modulo 2^32,
// exactly like the runtime widening epilogue.
function comparisonSimOperands(token: Token, a: number, b: number): [number, number] {
    return numericOperandTypes(token).includes("long")
        ? [wrapLong(a), wrapLong(b)]
        : [a, b];
}

// Classic widening of the cell on top of the stack to a
// Long pair: push a zero cell, then swap it under the value
// so the stack holds [hi = 0 below, lo = value TOS].
function widenCellToLongAsm(): Assembly {
    return [
        "; widen byte/number cell to a Long pair (zero hi below)",
        "LDA #0",
        "STA STACKACCESS",
        "STA STACKACCESS + 1",
        "JSR PUSH16",
        "LDX SP16",
        "LDA STACKBASE + 3,X",
        "STA STACKACCESS",
        "LDA STACKBASE + 4,X",
        "STA STACKACCESS + 1",
        "LDA STACKBASE + 1,X",
        "STA STACKBASE + 3,X",
        "LDA STACKBASE + 2,X",
        "STA STACKBASE + 4,X",
        "LDA STACKACCESS",
        "STA STACKBASE + 1,X",
        "LDA STACKACCESS + 1",
        "STA STACKBASE + 2,X",
    ];
}

// Child epilogue widening a Byte/Number operand to Long
// when the operator works at 32 bit. On FreeBSD the operand
// already travels in a qword: a Byte is zero-extended by
// construction and a Number is truncated modulo 2^32, the
// declared mixed Number/Long rule on that target.
function widenOperandToLongEpilogue(token: Token, childIndex: number, target: Target, widen: boolean): Assembly {
    if (!widen) return [];
    const childType = getReturnTypeOfAWord(token.childs[childIndex]);
    if (childType === "long" || childType === "byte" && target === "freebsd") return [];
    if (is6502Target(target)) return widenCellToLongAsm();
    if (target === "freebsd") {
        return childType === "number"
            ? ["pop rax", "mov eax, eax ; truncate Number operand to Long", "push rax"]
            : [];
    }
    console.log(`target system '${target}' unknown`);
    exit();
}

// FreeBSD result mask at the operator width: Byte wraps
// modulo 256, Long keeps the qword invariant value < 2^32,
// Number is the full 64-bit word.
function freeBsdMaskAsm(outType: ValueType): Assembly {
    if (outType === "byte" || outType === "bool") return ["and rax, 0xff"];
    if (outType === "long") return ["mov eax, eax ; mask Long result to 32 bit"];
    return [];
}

// Classic unsigned 32-bit comparison: both operands are
// Long pairs by now (the epilogues widened Byte/Number),
// right pair on top (lo +1/+2, hi +3/+4), left pair below
// (lo +5/+6, hi +7/+8). Compare byte by byte from the most
// significant, leave one bool cell.
function classicLongComparisonAsm(type: TokenType): Assembly {
    const left = [8, 7, 6, 5];
    const right = [4, 3, 2, 1];
    const asm: Assembly = ["LDX SP16", `; unsigned 32-bit ${type}`];
    const compare = (a: number[], b: number[], lessLabel: string, greaterLabel: string) => {
        for (let i = 0; i < 4; i++) {
            asm.push(`LDA STACKBASE + ${a[i]},X`, `CMP STACKBASE + ${b[i]},X`,
                `BCC ${lessLabel}`, `BNE ${greaterLabel}`);
        }
    };
    if (type === "lt") {
        compare(left, right, "cmp_true@", "cmp_false@");
        asm.push("JMP cmp_false@");
    } else if (type === "lteq") {
        compare(left, right, "cmp_true@", "cmp_false@");
        asm.push("JMP cmp_true@");
    } else if (type === "gt") {
        compare(right, left, "cmp_true@", "cmp_false@");
        asm.push("JMP cmp_false@");
    } else if (type === "gteq") {
        compare(left, right, "cmp_false@", "cmp_true@");
        asm.push("JMP cmp_true@");
    } else { // eq
        for (let i = 0; i < 4; i++) {
            asm.push(`LDA STACKBASE + ${left[i]},X`, `CMP STACKBASE + ${right[i]},X`,
                "BNE cmp_false@");
        }
        asm.push("JMP cmp_true@");
    }
    asm.push(
        "cmp_true@:", "LDA #01", "JMP cmp_store@",
        "cmp_false@:", "LDA #00",
        "cmp_store@:",
        "STA STACKACCESS",
        "LDA #00",
        "STA STACKACCESS + 1",
        "LDX SP16",
        "INX", "INX", "INX", "INX", "INX", "INX", "INX", "INX",
        "STX SP16",
        "JSR PUSH16",
    );
    return asm;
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
function bitwiseOperandTypes(token: Token): [ValueType, ValueType] {
    console.assert(token.childs.length === 2, `The childs of a ${token.txt} operand should be 2, compiler error`);
    if (token.type === "band" || token.type === "bor" || token.type === "bxor") {
        adaptByteLiteralOperands(token);
    }
    const type1 = getReturnTypeOfAWord(token.childs[0]);
    const type2 = getReturnTypeOfAWord(token.childs[1]);
    if (!(isNumericValueType(type1) && isNumericValueType(type2))) {
        logError(token.loc, `'${token.txt}' expects Byte, Number or Long operands, got ${humanReadableType(type1)} and ${humanReadableType(type2)}`);
        exit();
    }
    return [type1, type2];
}

function bitwiseOutType(token: Token): ValueType {
    const [type1, type2] = bitwiseOperandTypes(token);
    if (token.type === "shl" || token.type === "shr") return type1;
    return promoteNumeric(type1, type2);
}

function bnotOperandType(token: Token): ValueType {
    console.assert(token.childs.length === 1, "The childs of a bnot operand should be 1, compiler error");
    const type = getReturnTypeOfAWord(token.childs[0]);
    if (!isNumericValueType(type)) {
        logError(token.loc, `'bnot' expects a Byte, Number or Long operand, got ${humanReadableType(type)}`);
        exit();
    }
    return type;
}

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

function bitwiseClassicAsm(token: Token): Assembly {
    const [type1, type2] = bitwiseOperandTypes(token);
    const outType = bitwiseOutType(token);
    if (token.type === "band" || token.type === "bor" || token.type === "bxor") {
        const op = token.type === "band" ? "AND" : token.type === "bor" ? "ORA" : "EOR";
        if (outType === "long") {
            // Both operands widened to pairs: right lo/hi at
            // +1..+4, left lo/hi at +5..+8, result in left.
            const asm: Assembly = ["LDX SP16", `; ${token.txt} 32-bit, result replaces the deeper pair`];
            for (let i = 0; i < 4; i++) {
                asm.push(`LDA STACKBASE + ${5 + i},X`, `${op} STACKBASE + ${1 + i},X`,
                    `STA STACKBASE + ${5 + i},X`);
            }
            asm.push("INX", "INX", "INX", "INX", "STX SP16");
            return asm;
        }
        return [
            "LDX SP16",
            `; ${token.txt} top two stack values, result replaces the deeper one`,
            "LDA STACKBASE + 3,X",
            `${op} STACKBASE + 1,X`,
            "STA STACKBASE + 3,X",
            ...(outType === "number"
                ? ["LDA STACKBASE + 4,X", `${op} STACKBASE + 2,X`, "STA STACKBASE + 4,X"]
                : ["LDA #0", "STA STACKBASE + 4,X"]),
            "INX",
            "INX",
            "STX SP16",
        ];
    }
    // Shifts: count is the stack top (one cell, or a Long
    // pair), value below it (one cell, or a Long pair when
    // the left operand is Long). A count at or past the
    // width (any count byte above the low one set, or the
    // low byte >= width) yields 0 without looping;
    // otherwise Y counts the single-bit shifts down.
    const width = widthForType(outType) === 64 ? 16 : widthForType(outType);
    const countLong = type2 === "long";
    const valueOffset = countLong ? 5 : 3;
    const valueBytes = outType === "long" ? 4 : 2;
    const shiftAsm: Assembly = [];
    if (token.type === "shl") {
        shiftAsm.push(`ASL STACKBASE + ${valueOffset},X`);
        if (outType !== "byte") {
            for (let i = 1; i < valueBytes; i++) shiftAsm.push(`ROL STACKBASE + ${valueOffset + i},X`);
        }
    } else {
        if (outType === "byte") {
            shiftAsm.push(`LSR STACKBASE + ${valueOffset},X`);
        } else {
            shiftAsm.push(`LSR STACKBASE + ${valueOffset + valueBytes - 1},X`);
            for (let i = valueBytes - 2; i >= 0; i--) shiftAsm.push(`ROR STACKBASE + ${valueOffset + i},X`);
        }
    }
    const zeroAsm: Assembly = ["LDA #0"];
    for (let i = 0; i < valueBytes; i++) zeroAsm.push(`STA STACKBASE + ${valueOffset + i},X`);
    const countCheck: Assembly = [];
    for (const byteOffset of countLong ? [2, 3, 4] : [2]) {
        countCheck.push(`LDA STACKBASE + ${byteOffset},X`, "BNE bit_zero_@");
    }
    return [
        "LDX SP16",
        `; ${token.txt} deeper stack value by the count on top, count >= ${width} yields 0`,
        ...countCheck,
        "LDA STACKBASE + 1,X",
        `CMP #${width}`,
        "BCS bit_zero_@",
        "TAY",
        "BEQ bit_done_@",
        "bit_loop_@:",
        ...shiftAsm,
        "DEY",
        "BNE bit_loop_@",
        "JMP bit_done_@",
        "bit_zero_@:",
        ...zeroAsm,
        "bit_done_@:",
        ...(outType === "byte" ? ["LDA #0", `STA STACKBASE + ${valueOffset + 1},X`] : []),
        ...Array(countLong ? 4 : 2).fill("INX"),
        "STX SP16",
    ];
}

function bitwiseFreeBsdAsm(token: Token): Assembly {
    const outType = bitwiseOutType(token);
    const width = widthForType(outType);
    const maskByte = freeBsdMaskAsm(outType);
    if (token.type === "band" || token.type === "bor" || token.type === "bxor") {
        const op = token.type === "band" ? "and" : token.type === "bor" ? "or" : "xor";
        return ["pop rcx", "pop rax", `${op} rax, rcx`, ...maskByte, "push rax"];
    }
    const op = token.type === "shl" ? "shl" : "shr";
    return [
        "pop rcx",
        "pop rax",
        `cmp rcx, ${width}`,
        "jb .bit_shift_@",
        "xor rax, rax",
        "jmp .bit_done_@",
        ".bit_shift_@:",
        `${op} rax, cl`,
        ...maskByte,
        ".bit_done_@:",
        "push rax",
    ];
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
        generateChildEpilogueAsm: (token, childIndex, target) =>
            widenOperandToLongEpilogue(token, childIndex, target,
                token.type !== "shl" && token.type !== "shr" && bitwiseOutType(token) === "long"),
        sim: (simEnv, token) => {
            const b = stackPop(simEnv);
            const a = stackPop(simEnv);
            simEnv.dataStack.push(bitwiseSimValue(token.type, a, b, getReturnTypeOfAWord(token)));
        },
        generateAsm: (token, target) => {
            if (is6502Target(target)) return bitwiseClassicAsm(token);
            if (target === "freebsd") return bitwiseFreeBsdAsm(token);
            console.log(`target system '${target}' unknown`);
            exit();
        }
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

    // One in-place step on a fixed/global address through
    // size bytes. Inc carries with the INC/BNE chain and
    // touches no register; dec borrows through the
    // accumulator with SEC/SBC, the carry flag carrying the
    // borrow from byte to byte.
    const chain = (base: string, size: number): Assembly => {
        const at = (k: number) => k === 0 ? base : `${base} + ${k}`;
        if (size === 1) return [`${delta > 0 ? "INC" : "DEC"} ${base}`];
        if (delta < 0) {
            const ret: Assembly = ["SEC"];
            for (let k = 0; k < size; k++) {
                ret.push(`LDA ${at(k)}`, `SBC #${k === 0 ? 1 : 0}`, `STA ${at(k)}`);
            }
            return ret;
        }
        const ret: Assembly = [];
        for (let k = 0; k < size - 1; k++) {
            ret.push(`INC ${at(k)}`, "BNE not_carry_@");
        }
        ret.push(`INC ${at(size - 1)}`, "not_carry_@:");
        return ret;
    };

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
                typeCheck(op, S.vocabulary);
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
        generateChildPreludeAsm: () => { return undefined }, // no child generation asm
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
        generateAsm: (token, target) => {
            assertChildNumber(token, 1);
            const child = token.childs[0]
            const varName = child.txt;
            const varDef = getWordDefinition(token.context, varName);
            if (varDef === undefined) {
                logError(child.loc, `${name} generateAsm cannot find declaration for '${varName}', compiler error`);
                exit();
            }
            if (varDef.type === "function") {
                logError(child.loc, `Cannot ${delta > 0 ? "increment" : "decrement"} a function '${varName}', compiler error`);
                exit();
            }
            if (varDef.type === "struct") {
                logError(child.loc, `Cannot ${delta > 0 ? "increment" : "decrement"} a struct '${varName}', compiler error`);
                exit();
            }

            const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, target);
            if (is6502Target(target)) {
                if (WORD_ADDRESSING_SCHEME === "FIXED") {
                    const size = varDef.internalType === "byte" ? 1
                        : varDef.internalType === "long" ? 4 : 2;
                    return chain(`${varDef.address}`, size);
                }


                if (varDef.global) {
                    const size = varDef.internalType === "byte" ? 1
                        : varDef.internalType === "long" ? 4 : 2;
                    return chain(getAsmVarName(child), size);
                }

                // LOCAL CONTEXT
                const ret: Assembly = [];
                ret.push(...getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target));

                if (varDef.internalType === "byte") {
                    ret.push(...[
                        "JSR POP16",
                        "LDY #0",
                        delta > 0 ? "CLC" : "SEC",
                        "LDA (STACKACCESS),Y",
                        delta > 0 ? "ADC #1" : "SBC #1",
                        "STA (STACKACCESS),Y",
                    ]);
                } else if (varDef.internalType === "long") {
                    ret.push(...[
                        "JSR POP16",
                        "LDY #0",
                        delta > 0 ? "CLC" : "SEC",
                        "LDA (STACKACCESS),Y",
                        delta > 0 ? "ADC #1" : "SBC #1",
                        "STA (STACKACCESS),Y",
                        "INY",
                        "LDA (STACKACCESS),Y",
                        delta > 0 ? "ADC #0" : "SBC #0",
                        "STA (STACKACCESS),Y",
                        "INY",
                        "LDA (STACKACCESS),Y",
                        delta > 0 ? "ADC #0" : "SBC #0",
                        "STA (STACKACCESS),Y",
                        "INY",
                        "LDA (STACKACCESS),Y",
                        delta > 0 ? "ADC #0" : "SBC #0",
                        "STA (STACKACCESS),Y"
                    ]);
                } else {
                    ret.push(...[
                        "JSR POP16",
                        "LDY #0",
                        delta > 0 ? "CLC" : "SEC",
                        "LDA (STACKACCESS),Y",
                        delta > 0 ? "ADC #1" : "SBC #1",
                        "STA (STACKACCESS),Y",
                        "INY",
                        "LDA (STACKACCESS),Y",
                        delta > 0 ? "ADC #0" : "SBC #0",
                        "STA (STACKACCESS),Y"
                    ]);
                }
                return ret;
            }
            if (target === "freebsd") {
                if (varDef.global) {
                    const asmVarName = getAsmVarName(child);
                    if (varDef.internalType === "long") return [
                        `mov eax, [${asmVarName}]`,
                        delta > 0 ? "inc eax" : "dec eax",
                        `mov [${asmVarName}], rax`,
                    ];
                    return [
                        `${delta > 0 ? "add" : "sub"} qword [${asmVarName}], 1`,
                    ];
                }

                // LOCAL CONTEXT

                if (offset === undefined) {
                    logError(token.loc, `${name} generateAsm can't compute the offset of '${varName}' onto the stack, compiler error`);
                    exit();
                }
                if (varDef.internalType === "long") return [
                    "mov rax, [ctx_stack_rsp]",
                    `add rax, ${offset}`,
                    "mov ecx, [rax]",
                    delta > 0 ? "inc ecx" : "dec ecx",
                    "mov [rax], rcx",
                ];
                return [
                    "mov rax, [ctx_stack_rsp]",
                    `add rax, ${offset}`,
                    `${delta > 0 ? "add" : "sub"} qword [rax], 1`,
                ];

            }
            console.log(`target system '${target}' unknown`);
            exit();
        },
    };
}

function createVocabulary(): Vocabulary {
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
            generateAsm: () => [],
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
            generateChildPreludeAsm: (_token, childIndex, _target) =>
                childIndex === 1 ? undefined : [],
            simPreludeChild: (_simEnv, _token, childIndex) => childIndex !== 1,
            sim: (simEnv, token) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "void" || valueType === "record") {
                    logError(token.loc, `printing '${humanReadableType(valueType)}' is not implemented`);
                    exit();
                }
                simPrintValue(simEnv, token, valueType, printModeOf(token));
            },
            generateAsm: (token, target) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                const mode = printModeOf(token);
                const newLine = mode >= 2;
                if (valueType === "void" || valueType === "record") {
                    logError(token.loc, `printing '${humanReadableType(valueType)}' is not implemented`);
                    exit();
                }
                if (typeof valueType === "string" || valueType[0] === "word") {
                    return getAsmPrintTopOfStack(valueType, newLine, target);
                }
                if (valueType[0] === "addr") {
                    logError(token.loc, `'${token.txt}' is an address, can't print address yet`);
                    exit();
                }
                // Array or struct: the value is already on the
                // data stack (address+length pair, or record
                // address). Hand it to the recursive
                // PRINT_VALUE interpreter with a static
                // descriptor for exactly this type; the JSR
                // is what roots the naked interpreter body,
                // so scalar-only programs carry none of it.
                const descriptor = printDescriptorFor(token.context!, valueType, target);
                if (is6502Target(target)) {
                    return [
                        `; __prin mode ${mode} of ${humanReadableType(valueType)} via descriptor ${descriptor}`,
                        "LDA #0",
                        "STA PV_INDENT",
                        `LDA #${mode}`,
                        "STA PV_MODE",
                        `LDA #<${descriptor}`,
                        "STA PV_DESC",
                        `LDA #>${descriptor}`,
                        "STA PV_DESC+1",
                        "JSR PRINT_VALUE",
                        ...(newLine ? ["LDA #13", "JSR EMIT"] : []),
                    ];
                }
                if (target === "freebsd") {
                    return [
                        `; __prin mode ${mode} of ${humanReadableType(valueType)} via descriptor ${descriptor}`,
                        `mov rdi, ${descriptor}`,
                        `mov rsi, ${mode}`,
                        "xor rdx, rdx",
                        "call print_value",
                        ...(newLine ? ["call print_lf"] : []),
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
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
            generateAsm: (_token, target) => {
                if (is6502Target(target)) {
                    return [
                        "JSR POP16",
                        "LDA STACKACCESS",
                        "JSR EMIT",
                    ];
                }
                if (target === "freebsd") {
                    return [
                        "pop rcx",
                        "call emit",
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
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
            generateChildPreludeAsm: (token, n, target) => {
                if (is6502Target(target)) {
                    // The literal-left immediate form is a
                    // 16-bit form: a Long sum generates both
                    // operands and widens them to pairs.
                    if (n === 0 && token.childs[0].type === "literal"
                        && promoteNumeric(...numericOperandTypes(token, true)) !== "long") {
                        return undefined;
                    }
                    return [];
                }
                if (target === "freebsd") {
                    return []
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            generateChildEpilogueAsm: (token, childIndex, target) =>
                widenOperandToLongEpilogue(token, childIndex, target,
                    promoteNumeric(...numericOperandTypes(token, true)) === "long"),
            sim: (simEnv, token) => {
                const result = stackPop(simEnv) + stackPop(simEnv);
                simEnv.dataStack.push(wrapForType(getReturnTypeOfAWord(token), result));
            },
            generateAsm: (token, target) => {
                console.assert(token.childs.length === 2, "The childs of a plus operand should be 2, compiler error");
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);

                if (is6502Target(target)) {
                    if (promoteNumeric(type1, type2) === "long") {
                        return ["JSR ADD32"];
                    }
                    if (token.childs[0].type === "literal") {
                        const childValue = getNumberFromLiteral(token.childs[0].txt);
                        if (type1 === "byte" && type2 === "byte") {
                            return [
                                `; add byte with ${childValue}`,
                                "LDX SP16",
                                "CLC",
                                "LDA STACKBASE + 1,X",
                                `ADC #<${childValue}`,
                                "STA STACKBASE + 1,X",
                                "LDA #0",
                                "STA STACKBASE + 2,X",
                            ];
                        }
                        return [
                            `; add number with ${childValue}`,
                            "LDX SP16",
                            "CLC",
                            "LDA STACKBASE + 1,X",
                            `ADC #<${childValue}`,
                            "STA STACKBASE + 1,X",
                            "LDA STACKBASE + 2,X",
                            `ADC #>${childValue}`,
                            "STA STACKBASE + 2,X",
                        ];

                    }
                    if (type1 === "byte" && type2 === "byte") {
                        return [
                            "LDX SP16",
                            "CLC",
                            "LDA STACKBASE + 3,X",
                            "ADC STACKBASE + 1,X",
                            "STA STACKACCESS",
                            "LDA #0",
                            "STA STACKACCESS+1",
                            "INX",
                            "INX",
                            "INX",
                            "INX",
                            "STX SP16",
                            "JSR PUSH16",
                        ];
                    }
                    return [
                        "LDX SP16",
                        "CLC",
                        "LDA STACKBASE + 1,X",
                        "ADC STACKBASE + 3,X",
                        "STA STACKACCESS",
                        "LDA STACKBASE + 2,X",
                        "ADC STACKBASE + 4,X",
                        "STA STACKACCESS+1",
                        "INX",
                        "INX",
                        "INX",
                        "INX",
                        "STX SP16",
                        "JSR PUSH16",
                    ];
                }
                if (target === "freebsd") {
                    return [
                        "pop rax",
                        "pop rbx",
                        "add rax, rbx",
                        ...freeBsdMaskAsm(getReturnTypeOfAWord(token)),
                        "push rax",
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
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
            generateChildEpilogueAsm: (token, childIndex, target) =>
                widenOperandToLongEpilogue(token, childIndex, target,
                    promoteNumeric(...numericOperandTypes(token, true)) === "long"),
            sim: (simEnv, token) => {
                const result = - stackPop(simEnv) + stackPop(simEnv);
                simEnv.dataStack.push(wrapForType(getReturnTypeOfAWord(token), result));
            },
            generateAsm: (token, target) => {
                if (is6502Target(target)) {
                    if (getReturnTypeOfAWord(token) === "long") {
                        return ["JSR SUB32"];
                    }
                    if (getReturnTypeOfAWord(token) === "byte") {
                        return [
                            "LDX SP16",
                            "SEC",
                            "LDA STACKBASE + 3,X",
                            "SBC STACKBASE + 1,X",
                            "STA STACKACCESS",
                            "LDA #0",
                            "STA STACKACCESS+1",
                            "INX",
                            "INX",
                            "INX",
                            "INX",
                            "STX SP16",
                            "JSR PUSH16",
                        ];
                    }
                    return ["JSR SUB16"];
                }
                if (target === "freebsd") {
                    return [
                        "pop rbx",
                        "pop rax",
                        "sub rax, rbx",
                        ...freeBsdMaskAsm(getReturnTypeOfAWord(token)),
                        "push rax"
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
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
            generateChildEpilogueAsm: (token, childIndex, target) =>
                widenOperandToLongEpilogue(token, childIndex, target,
                    getReturnTypeOfAWord(token) === "long"),
            sim: (simEnv, token) => {
                // BigInt product: exact at width 16 and 32,
                // and at width 64 it does not add rounding
                // beyond what the double operands carry.
                const a = BigInt(Math.trunc(stackPop(simEnv)));
                const b = BigInt(Math.trunc(stackPop(simEnv)));
                simEnv.dataStack.push(Number((a * b) & maskForType(getReturnTypeOfAWord(token))));
            },
            generateAsm: (token, target) => {
                if (is6502Target(target)) {
                    return getReturnTypeOfAWord(token) === "long" ? ["JSR MUL32"] : ["JSR MUL16"];
                }
                if (target === "freebsd") {
                    return [
                        "pop rbx",
                        "pop rax",
                        "mul rbx",
                        ...freeBsdMaskAsm(getReturnTypeOfAWord(token)),
                        "push rax"
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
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
            generateChildEpilogueAsm: (token, childIndex, target) =>
                widenOperandToLongEpilogue(token, childIndex, target,
                    getReturnTypeOfAWord(token) === "long"),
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
            generateAsm: (token, target) => {
                if (is6502Target(target)) {
                    assertChildNumber(token, 2);
                    // The power-of-two shift form below is a
                    // 16-bit form: a Long quotient divides
                    // through DIV32 whatever the divisor is.
                    if (getReturnTypeOfAWord(token) === "long") return ["JSR DIV32"];
                    const divisor = token.childs[1];
                    if (divisor.type === "literal") {
                        const divisorValue = divisor.txt;
                        const powersOfTwo: Record<string, number> = {
                            "1": 0,
                            "2": 1,
                            "4": 2,
                            "8": 3,
                            "16": 4,
                            "32": 5,
                            "64": 6,
                            "128": 7,
                            "256": 8,
                        }
                        if (divisorValue in powersOfTwo) {
                            const shiftValue = powersOfTwo[divisorValue];
                            if (shiftValue === 0) {
                                // Division by 1 is the identity: just
                                // drop the divisor. (The shift loop
                                // below with a 0 count would run 256
                                // times and zero the dividend.)
                                return [
                                    "LDX SP16",
                                    "INX",
                                    "INX",
                                    "STX SP16",
                                ]
                            }
                            if (shiftValue === 8) {
                                return [
                                    "LDX SP16",
                                    "INX",
                                    "INX",
                                    "STX SP16",
                                    "LDA STACKBASE + 2,X",
                                    "STA STACKBASE + 1,X",
                                    "LDA #0",
                                    "STA STACKBASE + 2,X",
                                ]
                            }
                            return [
                                "LDX SP16",
                                "INX",
                                "INX",
                                "STX SP16",
                                `LDY #${shiftValue}`,
                                "LOOP_SHIFT_@:",
                                "LSR STACKBASE + 2,X",
                                "ROR STACKBASE + 1,X",
                                "DEY",
                                "BNE LOOP_SHIFT_@"
                            ];
                        }
                    }
                    // A byte dividend gives a byte quotient:
                    // DIV16 by zero yields 65535, so clear the
                    // high byte to leave 255.
                    return getReturnTypeOfAWord(token) === "byte"
                        ? ["JSR DIV16", "LDX SP16", "LDA #0", "STA STACKBASE + 2,X"]
                        : ["JSR DIV16"];
                }

                if (target === "freebsd") {
                    // Unsigned division; by zero the quotient
                    // is all ones (255 after the byte mask),
                    // matching the C64 routine.
                    return [
                        "pop rbx",
                        "pop rax",
                        "test rbx, rbx",
                        "jnz .div@",
                        "mov rax, -1",
                        "jmp .end@",
                        ".div@:",
                        "xor rdx, rdx",
                        "div rbx",
                        ".end@:",
                        ...freeBsdMaskAsm(getReturnTypeOfAWord(token)),
                        "push rax"
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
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
            generateChildEpilogueAsm: (token, childIndex, target) =>
                widenOperandToLongEpilogue(token, childIndex, target,
                    getReturnTypeOfAWord(token) === "long"),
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
            generateAsm: (token, target) => {
                if (is6502Target(target)) {
                    return getReturnTypeOfAWord(token) === "long" ? ["JSR MOD32"] : ["JSR MOD16"];
                }
                if (target === "freebsd") {
                    // Unsigned modulo; by zero the remainder
                    // is the dividend, matching the C64.
                    return [
                        "pop rbx",
                        "pop rax",
                        "test rbx, rbx",
                        "jz .end@",
                        "xor rdx, rdx",
                        "div rbx",
                        "mov rax, rdx", // modulo in rdx
                        ".end@:",
                        ...freeBsdMaskAsm(getReturnTypeOfAWord(token)),
                        "push rax",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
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
            generateAsm: (token, target) => {
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (is6502Target(target)) {
                    if (valueType === "long") {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 1,X",
                            "EOR #$FF",
                            "STA STACKBASE + 1,X",
                            "LDA STACKBASE + 2,X",
                            "EOR #$FF",
                            "STA STACKBASE + 2,X",
                            "LDA STACKBASE + 3,X",
                            "EOR #$FF",
                            "STA STACKBASE + 3,X",
                            "LDA STACKBASE + 4,X",
                            "EOR #$FF",
                            "STA STACKBASE + 4,X",
                            // ~x + 2 is 1 - x modulo 2^32
                            "LDA #0",
                            "STA STACKACCESS",
                            "STA STACKACCESS + 1",
                            "JSR PUSH16",
                            "LDA #2",
                            "STA STACKACCESS",
                            "LDA #0",
                            "STA STACKACCESS + 1",
                            "JSR PUSH16",
                            "JSR ADD32",
                        ]
                    } else if (valueType === "number") {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 1,X",
                            "EOR #$FF",
                            "STA STACKBASE + 1,X",
                            "LDA STACKBASE + 2,X",
                            "EOR #$FF",
                            "STA STACKBASE + 2,X",
                            "LDA #2",
                            "STA STACKACCESS",
                            "LDA #0",
                            "STA STACKACCESS + 1",
                            "JSR PUSH16",
                            "JSR ADD16",
                        ]
                    } else if (valueType === "byte") {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 1,X",
                            "EOR #$FF",
                            "STA STACKBASE + 1,X",
                            "INC STACKBASE + 1,X",
                            "INC STACKBASE + 1,X"
                        ]
                    } else if (valueType === "bool") {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 1,X",
                            "EOR #$FF",
                            "STA STACKBASE + 1,X",
                            "INC STACKBASE + 1,X",
                            "INC STACKBASE + 1,X"
                        ]
                    } else {
                        logError(token.loc, `'not' operator for value ${humanReadableType(valueType)} is not implemented`);
                        exit();
                    }
                }
                if (target === "freebsd") {
                    if (valueType === "number" || valueType === "byte" || valueType === "bool" || valueType === "long") {
                        return [
                            "pop rax",
                            "xor rax, 0xFFFFFFFFFFFFFFFF",
                            "inc rax",
                            "inc rax",
                            // ! is 1 - x at the operand width
                            ...freeBsdMaskAsm(valueType),
                            "push rax"
                        ]
                    } else {
                        logError(token.loc, `'not' operator is not implemented for ${humanReadableType(valueType)}`);
                        exit();
                    }
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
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
            generateAsm: (token, target) => {
                const outType = bnotOperandType(token);
                if (is6502Target(target)) {
                    return [
                        "LDX SP16",
                        "; bnot stack top at the operand width",
                        "LDA STACKBASE + 1,X",
                        "EOR #$FF",
                        "STA STACKBASE + 1,X",
                        ...(outType === "long"
                            ? ["LDA STACKBASE + 2,X", "EOR #$FF", "STA STACKBASE + 2,X",
                                "LDA STACKBASE + 3,X", "EOR #$FF", "STA STACKBASE + 3,X",
                                "LDA STACKBASE + 4,X", "EOR #$FF", "STA STACKBASE + 4,X"]
                            : outType === "number"
                                ? ["LDA STACKBASE + 2,X", "EOR #$FF", "STA STACKBASE + 2,X"]
                                : ["LDA #0", "STA STACKBASE + 2,X"]),
                    ];
                }
                if (target === "freebsd") {
                    return [
                        "pop rax",
                        "not rax",
                        ...freeBsdMaskAsm(outType),
                        "push rax",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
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
            generateChildEpilogueAsm: (token, childIndex, target) =>
                widenOperandToLongEpilogue(token, childIndex, target,
                    numericOperandTypes(token).includes("long")),
            sim: (simEnv, token) => {
                const bRaw = stackPop(simEnv);
                const aRaw = stackPop(simEnv);
                const [a, b] = comparisonSimOperands(token, aRaw, bRaw);
                simEnv.dataStack.push(a < b ? 1 : 0);
            },
            generateAsm: (token, target) => {
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if (is6502Target(target)) {
                    if (type1 === "long" || type2 === "long") return classicLongComparisonAsm(token.type);
                    if (type1 === "byte" && type2 === "byte") {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 3,X",
                            "CMP STACKBASE + 1,X",
                            "BCC less@",
                            "LDA #00",
                            "JMP store@",
                            "less@:",
                            "LDA #01",
                            "store@:",
                            "STA STACKACCESS",
                            "LDA #00",
                            "STA STACKACCESS + 1",
                            "INX",
                            "INX",
                            "INX",
                            "INX",
                            "STX SP16",
                            "JSR PUSH16",
                        ]
                    }
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 4,X",
                        "CMP STACKBASE + 2,X",
                        "BCC less@",
                        "BNE greaterorequal@",
                        "LDA STACKBASE + 3,X",
                        "CMP STACKBASE + 1,X",
                        "BCC less@",

                        "greaterorequal@:",
                        "LDA #00",
                        "JMP store@",

                        "less@:",
                        "LDA #01",

                        "store@:",
                        "STA STACKACCESS",
                        "LDA #00",
                        "STA STACKACCESS + 1",
                        "INX",
                        "INX",
                        "INX",
                        "INX",
                        "STX SP16",

                        "JSR PUSH16",

                    ];
                }
                if (target === "freebsd") {
                    return [
                        "pop rbx",
                        "pop rax",
                        "cmp rax, rbx",
                        "jb .less@",
                        "push 0",
                        "jmp .end@",
                        ".less@:",
                        "push 1",
                        ".end@:",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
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
            generateChildEpilogueAsm: (token, childIndex, target) =>
                widenOperandToLongEpilogue(token, childIndex, target,
                    numericOperandTypes(token).includes("long")),
            sim: (simEnv, token) => {
                const bRaw = stackPop(simEnv);
                const aRaw = stackPop(simEnv);
                const [a, b] = comparisonSimOperands(token, aRaw, bRaw);
                simEnv.dataStack.push(a <= b ? 1 : 0);
            },
            generateAsm: (token, target) => {
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if (is6502Target(target)) {
                    if (type1 === "long" || type2 === "long") return classicLongComparisonAsm(token.type);
                    if (type1 === "byte" && type2 === "byte") {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 3,X",
                            "CMP STACKBASE + 1,X",
                            "BCC less_or_eq@",
                            "BEQ less_or_eq@",
                            "LDA #00",
                            "JMP store@",
                            "less_or_eq@:",
                            "LDA #01",
                            "store@:",
                            "STA STACKACCESS",
                            "LDA #00",
                            "STA STACKACCESS + 1",
                            "INX",
                            "INX",
                            "INX",
                            "INX",
                            "STX SP16",
                            "JSR PUSH16",
                        ]
                    }
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 4,X",
                        "CMP STACKBASE + 2,X",
                        "BCC less_or_equal@",
                        "BNE greater@",
                        "LDA STACKBASE + 3,X",
                        "CMP STACKBASE + 1,X",
                        "BCC less_or_equal@",
                        "BEQ less_or_equal@",

                        "greater@:",
                        "LDA #00",
                        "JMP store@",

                        "less_or_equal@:",
                        "LDA #01",

                        "store@:",
                        "STA STACKACCESS",
                        "LDA #00",
                        "STA STACKACCESS + 1",
                        "INX",
                        "INX",
                        "INX",
                        "INX",
                        "STX SP16",

                        "JSR PUSH16",

                    ];
                }
                if (target === "freebsd") {
                    return [
                        "pop rbx",
                        "pop rax",
                        "cmp rax, rbx",
                        "jbe .less_or_eq@",
                        "push 0",
                        "jmp .end@",
                        ".less_or_eq@:",
                        "push 1",
                        ".end@:",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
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
            generateChildEpilogueAsm: (token, childIndex, target) =>
                widenOperandToLongEpilogue(token, childIndex, target,
                    numericOperandTypes(token).includes("long")),
            generateChildPreludeAsm: (token, n, target) => {
                if (is6502Target(target)) {
                    if (n === 0 && token.childs[0].type === "literal"
                        && !numericOperandTypes(token).includes("long")) return undefined
                    return [];
                }
                if (target === "freebsd") {
                    return [];
                }
                console.log(`target system '${target}' unknown`);
                exit();

            },
            sim: (simEnv, token) => {
                const [a, b] = comparisonSimOperands(token, stackPop(simEnv), stackPop(simEnv));
                simEnv.dataStack.push(a === b ? 1 : 0);
            },
            generateAsm: (token, target) => {
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const isChild1Literal = token.childs[0].type === "literal";
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if (is6502Target(target)) {
                    if (type1 === "long" || type2 === "long") return classicLongComparisonAsm(token.type);
                    if (isChild1Literal) {
                        // only the second child on the stack
                        const child1Value = getNumberFromLiteral(token.childs[0].txt);
                        if (type1 === "byte" && type2 === "byte") {
                            return [
                                "LDX SP16",
                                "LDA STACKBASE + 1,X",
                                `CMP #<${child1Value}`,
                                "BNE notequal@",
                                "LDA #01",
                                "JMP store@",

                                "notequal@:",
                                "LDA #00",

                                "store@:",
                                "STA STACKBASE + 1,X",
                                "LDA #00",
                                "STA STACKBASE + 2,X",
                            ]
                        } else {
                            return [
                                "LDX SP16",
                                "LDA STACKBASE + 1,X",
                                `CMP #<${child1Value}`,
                                "BNE notequal@",
                                "LDA STACKBASE + 2,X",
                                `CMP #>${child1Value}`,
                                "BNE notequal@",
                                "LDA #01",
                                "JMP store@",

                                "notequal@:",
                                "LDA #00",

                                "store@:",
                                "STA STACKBASE + 1,X",
                                "LDA #00",
                                "STA STACKBASE + 2,X",
                            ]
                        }
                    }

                    if (type1 === "byte" && type2 === "byte") {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 3,X",
                            "CMP STACKBASE + 1,X",
                            "BNE notequal@",
                            "LDA #01",
                            "JMP store@",

                            "notequal@:",
                            "LDA #00",

                            "store@:",
                            "STA STACKACCESS",
                            "LDA #00",
                            "STA STACKACCESS + 1",
                            "INX",
                            "INX",
                            "INX",
                            "INX",
                            "STX SP16",
                            "JSR PUSH16",
                        ]
                    } else {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 4,X",
                            "CMP STACKBASE + 2,X",
                            "BNE notequal@",
                            "LDA STACKBASE + 3,X",
                            "CMP STACKBASE + 1,X",
                            "BNE notequal@",
                            "LDA #01",
                            "JMP store@",

                            "notequal@:",
                            "LDA #00",

                            "store@:",
                            "STA STACKACCESS",
                            "LDA #00",
                            "STA STACKACCESS + 1",
                            "INX",
                            "INX",
                            "INX",
                            "INX",
                            "STX SP16",
                            "JSR PUSH16",
                        ]
                    }
                }
                if (target === "freebsd") {
                    return [
                        "pop rax",
                        "pop rbx",
                        "cmp rax, rbx",
                        "jne .not_equal@",
                        "push 1",
                        "jmp .end@",
                        ".not_equal@:",
                        "push 0",
                        ".end@:",
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();

            }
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
            generateChildEpilogueAsm: (token, childIndex, target) =>
                widenOperandToLongEpilogue(token, childIndex, target,
                    numericOperandTypes(token).includes("long")),
            sim: (simEnv, token) => {
                const bRaw = stackPop(simEnv);
                const aRaw = stackPop(simEnv);
                const [a, b] = comparisonSimOperands(token, aRaw, bRaw);
                simEnv.dataStack.push(a > b ? 1 : 0);
            },
            generateAsm: (token, target) => {
                if (is6502Target(target)) {
                    if (numericOperandTypes(token).includes("long")) return classicLongComparisonAsm(token.type);
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 2,X",
                        "CMP STACKBASE + 4,X",
                        "BCC greater@",       //b > a
                        "BNE lessorequal@",
                        "LDA STACKBASE + 1,X",
                        "CMP STACKBASE + 3,X",
                        "BCC greater@",

                        "lessorequal@:",
                        "LDA #00",
                        "JMP result@",

                        "greater@:",
                        "LDA #01",

                        "result@:",
                        "INX",
                        "INX",
                        "STA STACKBASE + 1,X",
                        "LDA #00",
                        "STA STACKBASE + 2,X",
                        "STX SP16",
                    ]
                };
                if (target === "freebsd") {
                    return [
                        "pop rbx",
                        "pop rax",
                        "cmp rax, rbx",
                        "ja .greater@",
                        "push 0",
                        "jmp .end@",
                        ".greater@:",
                        "push 1",
                        ".end@:",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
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
            generateChildEpilogueAsm: (token, childIndex, target) =>
                widenOperandToLongEpilogue(token, childIndex, target,
                    numericOperandTypes(token).includes("long")),
            sim: (simEnv, token) => {
                const bRaw = stackPop(simEnv);
                const aRaw = stackPop(simEnv);
                const [a, b] = comparisonSimOperands(token, aRaw, bRaw);
                simEnv.dataStack.push(a >= b ? 1 : 0);
            },
            generateAsm: (token, target) => {
                const type1 = getReturnTypeOfAWord(token.childs[0]);
                const type2 = getReturnTypeOfAWord(token.childs[1]);
                if (is6502Target(target)) {
                    if (type1 === "long" || type2 === "long") return classicLongComparisonAsm(token.type);
                    if (type1 === "byte" && type2 === "byte") {
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 3,X",
                            "CMP STACKBASE + 1,X",
                            "BCS greater_or_equal@",
                            "LDA #00",
                            "BEQ result@",
                            "greater_or_equal@:",
                            "LDA #01",
                            "result@:",
                            "INX",
                            "INX",
                            "STA STACKBASE + 1,X",
                            "LDA #00",
                            "STA STACKBASE + 2,X",
                            "STX SP16",
                        ]
                    }
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 4,X", // a
                        "CMP STACKBASE + 2,X", // cmp b
                        "BCC less@", //
                        "BNE greater_or_equal@",
                        "LDA STACKBASE + 3,X",
                        "CMP STACKBASE + 1,X",
                        "BCS greater_or_equal@",
                        "less@:",
                        "LDA #00",
                        "JMP result@",
                        "greater_or_equal@:",
                        "LDA #01",
                        "result@:",
                        "INX",
                        "INX",
                        "STA STACKBASE + 1,X",
                        "LDA #00",
                        "STA STACKBASE + 2,X",
                        "STX SP16",
                    ]
                };
                if (target === "freebsd") {
                    return [
                        "pop rbx",
                        "pop rax",
                        "cmp rax, rbx",
                        "jae .greater_or_equal@",
                        "push 0",
                        "jmp .end@",
                        ".greater_or_equal@:",
                        "push 1",
                        ".end@:",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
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
            generateChildPreludeAsm: (_ast, n, target) => {
                if (n !== 1) return [];
                if (is6502Target(target)) return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "BNE eval_right@",
                    "LDA #0",
                    "STA STACKACCESS",
                    "LDA #00",
                    "STA STACKACCESS + 1",
                    "JSR PUSH16",
                    "JMP end@",
                    "eval_right@:",
                ];
                if (target === "freebsd") return [
                    "pop rax",
                    "cmp rax, 0",
                    "jne eval_right@",
                    "push 0",
                    "jmp end@",
                    "eval_right@:",
                ];
                console.log(`target system '${target}' unknown`);
                exit();
            },
            generateAsm: (_token, target) => {
                if (is6502Target(target)) return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "BEQ zero@",
                    "LDA #1",
                    "JMP result@",
                    "zero@:",
                    "LDA #0",
                    "result@:",
                    "STA STACKACCESS",
                    "LDA #00",
                    "STA STACKACCESS + 1",
                    "JSR PUSH16",
                    "end@:",
                ];
                if (target === "freebsd") return [
                    "pop rax",
                    "cmp rax, 0",
                    "je zero@",
                    "push 1",
                    "jmp result@",
                    "zero@:",
                    "push 0",
                    "result@:",
                    "end@:",
                ];
                console.log(`target system '${target}' unknown`);
                exit();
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
            generateChildPreludeAsm: (_ast, n, target) => {
                if (n !== 1) return [];
                if (is6502Target(target)) return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "BEQ eval_right@",
                    "LDA #1",
                    "STA STACKACCESS",
                    "LDA #00",
                    "STA STACKACCESS + 1",
                    "JSR PUSH16",
                    "JMP end@",
                    "eval_right@:",
                ];
                if (target === "freebsd") return [
                    "pop rax",
                    "cmp rax, 0",
                    "je eval_right@",
                    "push 1",
                    "jmp end@",
                    "eval_right@:",
                ];
                console.log(`target system '${target}' unknown`);
                exit();
            },
            generateAsm: (_token, target) => {
                if (is6502Target(target)) return [
                    "JSR POP16",
                    "LDA STACKACCESS",
                    "BEQ zero@",
                    "LDA #1",
                    "JMP result@",
                    "zero@:",
                    "LDA #0",
                    "result@:",
                    "STA STACKACCESS",
                    "LDA #00",
                    "STA STACKACCESS + 1",
                    "JSR PUSH16",
                    "end@:",
                ];
                if (target === "freebsd") return [
                    "pop rax",
                    "cmp rax, 0",
                    "je zero@",
                    "push 1",
                    "jmp result@",
                    "zero@:",
                    "push 0",
                    "result@:",
                    "end@:",
                ];
                console.log(`target system '${target}' unknown`);
                exit();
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
            generateChildPreludeAsm: (_ast, n, target) => {
                if (is6502Target(target)) {
                    // prelude for the true branch
                    if (n === 1) return [
                        "JSR POP16",
                        "LDA STACKACCESS",
                        "BNE trueblock@",
                        // "LDA STACKACCESS + 1",
                        // "BNE trueblock@",
                        "JMP endblock@ ; if all zero",
                        "trueblock@:",
                    ];
                    return [];
                }
                if (target === "freebsd") {
                    if (n === 1) return [
                        "pop rax",
                        "cmp rax, 0",
                        "jne trueblock@",
                        "jmp endblock@",
                        "trueblock@:",
                    ];
                    return [];
                }
                console.log(`target system '${target}' unknown`);
                exit();

            },
            generateAsm: (_token) => [
                "endblock@:"
            ],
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
            generateChildPreludeAsm: (_ast, n, target) => {
                if (is6502Target(target)) {
                    // no prelude for condition
                    if (n === 0) return [];

                    // prelude for true branch
                    if (n === 1) return [
                        "JSR POP16",
                        "LDA STACKACCESS",
                        "BNE trueblock@",
                        // "LDA STACKACCESS + 1",
                        // "BNE trueblock@",
                        "JMP elseblock@ ; if all zero",
                        "trueblock@:"
                    ]
                    // prelude for else branch
                    return [
                        "JMP endblock@",
                        "elseblock@:"
                    ];
                }
                if (target === "freebsd") {
                    if (n === 0) return [];

                    // prelude for true branch
                    if (n === 1) return [
                        "pop rax",
                        "cmp rax, 0",
                        "jne trueblock@",
                        "jmp elseblock@",
                        "trueblock@:"
                    ]
                    // prelude for else branch
                    return [
                        "jmp endblock@",
                        "elseblock@:"
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();

            },
            generateAsm: (_token) => [
                "endblock@:",
            ],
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
            generateAsm: (_token) => []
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
            generateAsm: (_token) => []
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
            generateAsm: (_token) => []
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
            generateAsm: (_token) => []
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
            generateAsm: (_token) => [],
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
            generateAsm: (token, target) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (WORD_ADDRESSING_SCHEME === "FIXED") return [];

                if (token.context.parent === undefined) return []; // the global context

                let sizeToRelease = sizeOfContextWithMetadata(token.context, target);
                if (sizeToRelease === 0) return ["; no stack memory to release"];
                if (is6502Target(target)) {
                    return [
                        `; release ${sizeToRelease} on the stack`,
                        "LDA CTX_SP16",
                        "CLC",
                        `ADC #${sizeToRelease}`,
                        "STA CTX_SP16",
                    ];
                }
                if (target === "freebsd") {
                    return [
                        `; release ${sizeToRelease} on the stack`,
                        "mov rax, [ctx_stack_rsp]",
                        `add rax, ${sizeToRelease}`,
                        "mov [ctx_stack_rsp], rax",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();

            },
            generatePreludeAsm: (token, target) => {
                // at the start we make some space on the stack, for variables
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (WORD_ADDRESSING_SCHEME === "FIXED") return [];
                const context = token.context;
                if (context.parent === undefined) return []; // the global context

                const sizeToReserve = sizeOfContextWithMetadata(context, target);
                if (sizeToReserve === 0) return ["; no stack memory to reserve"];

                const strVariables = Object.entries(context.varsDefinition)
                    .filter(([_name, varDef]) => varDef.type !== "struct")
                    .map(
                        ([name, varDef]) => {
                            if (varDef.type === "value") {
                                const addr = sizeOfContextWithMetadata(context, target) - getWordOffsetAndLevel(token, name, target).offset - 1;
                                return name + ` (${addr}: ${humanReadableType(varDef.internalType)})`;
                            } else if (varDef.type === "function") {
                                return varDef.signatures.map(
                                    sig => {
                                        const addr = sizeOfContextWithMetadata(context, target) - getWordOffsetAndLevel(sig.token, name, target).offset - 1
                                        return name + ` (${addr}: ${humanReadableType(varDef.internalType)})`;
                                    }
                                ).join(", ");
                            }
                        }
                    ).join(", ");


                const sizeOfParentContext = sizeOfContextWithMetadata(context.parent, target);

                if (is6502Target(target)) {
                    const ret: Assembly = sizeOfParentContext > 0 ? [
                        "; save the address of the parent context",
                        "LDA CTX_SP16",
                        "TAY",
                        "CLC",
                        `ADC #${sizeOfParentContext}`,
                        `STA ${CTX_PAGE * 256},Y`,
                    ] : [
                        "; this is the top context pointer is 0",
                        "LDY CTX_SP16",
                        "LDA #0",
                        `STA ${CTX_PAGE * 256},Y`,
                    ]
                    ret.push(...[
                        `; reserve ${sizeToReserve} on the stack for: context metadata, ${strVariables}`,
                        "LDA CTX_SP16",
                        "SEC",
                        `SBC #${sizeToReserve}`,
                        "STA CTX_SP16"
                    ]);
                    return ret;
                }
                if (target === "freebsd") {
                    return [
                        "mov rax, [ctx_stack_rsp]",
                        `sub rax, ${sizeToReserve}`,
                        "mov [ctx_stack_rsp], rax",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();

            },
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
            generatePreludeAsm: (token, target) => {
                // at the start we make some space on the stack, for variables
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (token.context.parent === undefined) {
                    logError(token.loc, `the context of '${token.txt}' is the global context, compiler error`);
                    exit();
                }
                // let sizeToReserve = 0;
                // for (const [key, varDef] of Object.entries(token.context.varsDefinition)) {
                //     sizeToReserve += sizeForValueType(varDef.internalType, target);
                // }
                const sizeToReserve = sizeOfContext(token.context, target);
                const strVariables = Object.entries(token.context.varsDefinition)
                    .filter(([_name, varDef]) => varDef.type !== "struct")
                    .map(
                        ([name, varDef]) => {
                            if (varDef.type === "value") {
                                const addr = sizeOfContextWithMetadata(token.context!, target) - getWordOffsetAndLevel(token, name, target).offset - 1;
                                return name + ` (${addr}: ${humanReadableType(varDef.internalType)})`;
                            } else if (varDef.type === "function") {
                                return varDef.signatures.map(
                                    sig => {
                                        const addr = sizeOfContextWithMetadata(token.context!, target) - getWordOffsetAndLevel(sig.token, name, target).offset - 1
                                        return name + ` (${addr}: ${humanReadableType(varDef.internalType)})`;
                                    }
                                ).join(", ");
                            }
                        }
                    ).join(", ");

                if (token.functionIndex === undefined) token.functionIndex = getFunctionIndex();
                const asmFunctionName = getFunctionName(token.functionIndex);
                const asmAfterFunctionName = getAfterFunctionName(token.functionIndex);

                if (is6502Target(target)) {
                    if (WORD_ADDRESSING_SCHEME === "FIXED") {
                        return [
                            `JMP ${asmAfterFunctionName}`,
                            `${asmFunctionName}:`,
                        ];
                    }

                    const asmReserveStackSpace = sizeToReserve === 0 ?
                        ["; no stack memory to reserve"] :
                        [
                            `; reserve ${sizeToReserve} on the stack for: ${strVariables}`,
                            "LDA CTX_SP16",
                            "SEC",
                            `SBC #${sizeToReserve}`,
                            "STA CTX_SP16"
                        ];
                    return [
                        `JMP ${asmAfterFunctionName}`,
                        `${asmFunctionName}:`,
                    ].concat(asmReserveStackSpace);
                }
                if (target === "freebsd") {
                    return [
                        `jmp ${asmAfterFunctionName}`,
                        `${asmFunctionName}:`,
                        `mov [ret_stack_rsp], rsp`,
                        "mov rsp, rax", // data stack was in rax before the call
                    ].concat((sizeToReserve > 0 ? [
                        `mov rbx, [ctx_stack_rsp]`,
                        `sub rbx, ${sizeToReserve}`,
                        "mov [ctx_stack_rsp], rbx",
                    ] : []));
                }
                console.log(`target system '${target}' unknown`);
                exit();

            },
            generateAsm: (token, target) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (token.context.parent === undefined) return []; // the global context
                if (token.functionIndex === undefined) {
                    logError(token.loc, `'${token.txt}' function index is not defined`);
                    exit();
                }
                const sizeToRelease = sizeOfContextWithMetadata(token.context, target);
                const asmFunctionName = getFunctionName(token.functionIndex);
                const asmAfterFunctionName = getAfterFunctionName(token.functionIndex);

                if (is6502Target(target)) {
                    if (WORD_ADDRESSING_SCHEME === "FIXED") return [
                        `RTS`,
                        `${asmAfterFunctionName}:`,
                        `LDA #<${asmFunctionName}`,
                        "STA STACKACCESS",
                        `LDA #>${asmFunctionName}`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",
                    ];

                    const asmReleaseSpace = sizeToRelease === 0 ? ["; no stack memory to release"] : [
                        `; release ${sizeToRelease} on the stack`,
                        "LDA CTX_SP16",
                        "CLC",
                        `ADC #${sizeToRelease}`,
                        "STA CTX_SP16"
                    ];
                    return asmReleaseSpace.concat([
                        `RTS`,
                        `${asmAfterFunctionName}:`,
                        `LDA #<${asmFunctionName}`,
                        "STA STACKACCESS",
                        `LDA #>${asmFunctionName}`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",
                    ]);
                }
                if (target === "freebsd") {

                    return (sizeToRelease > 0 ? [
                        "mov rax, [ctx_stack_rsp]",
                        `add rax, ${sizeToRelease}`,
                        "mov [ctx_stack_rsp], rax",
                    ] : []).concat([
                        "mov rax, rsp",
                        "mov rsp, [ret_stack_rsp]",
                        "ret",
                        `${asmAfterFunctionName}:`,
                        `push ${asmFunctionName}`
                    ]);
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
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
            generatePreludeAsm: (token, target) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (token.context.parent === undefined) {
                    logError(token.loc, `the context of '${token.txt}' is the global context, compiler error`);
                    exit();
                }
                if (token.childs.length === 0) {
                    logError(token.loc, `'${token.txt}' should have at least one element, cannot determine the type`);
                    exit();
                }

                const elementType = getReturnTypeOfAWord(token.childs[0]);
                for (let i = 1; i < token.childs.length; i++) {
                    const child = token.childs[i];
                    const currentType = getReturnTypeOfAWord(child);
                    if (!areTypesEqual(elementType, currentType)) {
                        logError(child.loc, `'${child.txt}' should be ${humanReadableType(elementType)} but it's a ${humanReadableType(currentType)}`);
                        exit();
                    }
                }

                const arraySize = token.childs.length * sizeOfValueType(token.context, elementType, target, true, 1);
                if (is6502Target(target)) {
                    return [
                        `LDA #${token.childs.length & 255}`,
                        "STA STACKACCESS",
                        `LDA #${(token.childs.length >> 8) & 255}`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",

                        `; Array len =${token.childs.length}, element size = ${sizeOfValueType(token.context, elementType, target, true, 1)}, total size = ${arraySize}`,
                        "LDA HEAPTOP",
                        "STA HEAPADD",
                        "STA STACKACCESS",
                        "CLC",
                        `ADC #<${arraySize}`,
                        "STA HEAPTOP",

                        "LDA HEAPTOP + 1",
                        "STA HEAPADD + 1",
                        "STA STACKACCESS + 1",
                        `ADC #>${arraySize}`,
                        "STA HEAPTOP + 1",

                        "JSR PUSH16",
                    ];
                }
                if (target === "freebsd") {
                    return [];
                }
                console.log(`target system '${target}' unknown`);
                exit();

            },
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
            generateChildPreludeAsm: (ast, childIndex, target) => {
                if (is6502Target(target)) {
                    return [
                        "; save the current heapadd",
                        "LDA HEAPADD",
                        "PHA",
                        "LDA HEAPADD + 1",
                        "PHA"
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            generateChildEpilogueAsm: (ast: Token, childIndex: number, target: Target) => {
                const child = ast.childs[childIndex];
                const elementType = getReturnTypeOfAWord(child);
                const size = sizeOfValueType(child.context!, elementType, target, true, 1);
                if (is6502Target(target)) {
                    return [
                        "PLA",
                        "STA HEAPADD + 1",
                        "PLA",
                        "STA HEAPADD",
                    ].concat(getAsmCtxToHeap(size, target, 0));
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            generateAsm: () => [],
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
            generatePreludeAsm: (_token, _target) => {
                console.log(`Using array of words is only available in simulation mode`);
                exit();
            },
            generateChildEpilogueAsm: (_token, _childIndex, _target) => {
                console.log(`Using array of words is only available in simulation mode`);
                exit();
            },
            simPreludeChild: () => {
                return false;
            },
            simPrelude: (_simEnv, _token) => {
            },
            generateAsm: (_token, _target) => {
                console.log(`Using array of words is only available in simulation mode`);
                exit();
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
            generateAsm: (token, target) => {
                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(token.loc, `cannot find declaration for '${varName}', compiler error`);
                    exit();
                }

                if (varDef.type === "struct") {
                    logError(token.loc, `cannot generate asm for set word for a struct '${varName}', compiler error`);
                    exit();
                }

                if (WORD_ADDRESSING_SCHEME === "FIXED") {
                    const address = varDef.type === "function" ? token.functionSignature!.address : varDef.address;
                    return getAsmForSetWordFixed(token, address, varDef.internalType, getAsmVarName(token), 0, target);
                }

                if (varDef.global) return getAsmForSetWordGlobal(varDef.internalType, getAsmVarName(token), 0, target);

                const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, target);
                const ret: Assembly = [];
                const callee = varDef.type === "function" ? token.functionSignature?.token : varDef.token;
                if (callee === undefined) {
                    logError(token.loc, `SET_WORD generateAsm cannot find callee for '${varName}', compiler error`);
                    exit();
                }
                ret.push(...getAsmPutWordAddressOnTOS(varDef.internalType, token, callee, offset, false, target));
                ret.push(...getAsmForSetWordPointedByTOS(varDef.internalType, 0, "NO", target));
                return ret;
            },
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
            generateAsm: (token, target) => {
                if (!is6502Target(target)) {
                    console.log(`target system '${target}' not yet implemented`);
                    exit();
                }

                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(token.loc, `LIT_WORD generateAsm cannot find declaration for '${varName}', compiler error`);
                    exit();
                }

                if (varDef.type === "struct") {
                    logError(token.loc, `cannot generate asm for set word for a struct '${varName}', compiler error`);
                    exit();
                }

                if (WORD_ADDRESSING_SCHEME === "FIXED") {
                    const address = varDef.type === "function" ? token.functionSignature!.address : varDef.address;
                    return getAsmForSetWordFixed(token, address, varDef.internalType, getAsmVarName(token), 0, target);
                }

                if (varDef.global) return getAsmForSetWordGlobal(varDef.internalType, getAsmVarName(token), 0, target);

                //const offset = getWordOffset(token.context, varName, target);
                //return getAsmForSetWordLocal(varDef.internalType, offset, target);
                const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, target);

                const ret: Assembly = [];
                const callee = varDef.type === "function" ? token.functionSignature?.token : varDef.token;
                if (callee === undefined) {
                    logError(token.loc, `LIT_WORD generateAsm cannot find callee for '${varName}', compiler error`);
                    exit();
                }
                ret.push(...getAsmPutWordAddressOnTOS(varDef.internalType, token, callee, offset, false, target));
                ret.push(...getAsmForSetWordPointedByTOS(varDef.internalType, 0, "NO", target));
                return ret;

            },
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
            generateAsm: (token, target) => {
                const varName = token.txt;
                const varDef = getWordDefinition(token.context, varName);
                if (varDef === undefined) {
                    logError(token.loc, `cannot find declaration for '${varName}', compiler error`);
                    exit();
                }

                if (varDef.type === "struct") {
                    return [
                        "; no asm for constructor"
                    ];
                }

                // Naked call: the arguments have already been
                // compiled as children (classic data stack),
                // and the call itself is a plain jump to the
                // label. No prologue, no parameter copies, no
                // result handling: the body owns its convention.
                if (varDef.type === "function" && varDef.naked) {
                    if (is6502Target(target)) return [`JSR ${varName}`];
                    if (target === "freebsd") return [`call ${varName}`];
                    console.log(`target system '${target}' unknown`);
                    exit();
                }

                const valueType = varDef.type === "function" ? token.functionSignature?.out : token.out;
                const asmVarName = getAsmVarName(token);
                if (valueType === undefined) {
                    logError(token.loc, `cannot determine the result type of function '${varName}', compiler error`);
                    exit();
                }

                if (WORD_ADDRESSING_SCHEME === "FIXED") {
                    const address = varDef.type === "function" ? token.functionSignature!.address : varDef.address;
                    return getAsmForGetWordFixed(token, address, valueType, asmVarName, varDef.type === "function", target);
                }


                if (varDef.global) return getAsmForGetWordGlobal(token, valueType, asmVarName, varDef.type === "function", target);

                //const offset = getWordOffset(token.context, varName, target);
                const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, target);
                const callee = varDef.type === "function" ? token.functionSignature?.token : varDef.token;
                if (callee === undefined) {
                    logError(token.loc, `cannot determine the callee of the word '${varName}', compiler error`);
                    exit();
                }
                return getAsmForGetWordLocalUsingOffsetAndLevel(valueType, token, callee, varDef.type === "function", offset, target);

                //return getAsmForGetWordLocal(valueType, offset, varDef.type === "function", target);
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
            generateChildPreludeAsm: (_ast, n, target) => {
                if (is6502Target(target)) {
                    // prelude for the true branch
                    if (n === 0) {
                        return [
                            "startloop@:"
                        ];
                    } else {
                        return [
                            "JSR POP16",
                            "LDA STACKACCESS",
                            "BNE trueblock@",
                            // "LDA STACKACCESS + 1",
                            // "BNE trueblock@",
                            "JMP endblock@ ; if all zero",
                            "trueblock@:",
                        ];
                    }
                }
                if (target === "freebsd") {
                    // prelude for the true branch
                    if (n === 0) {
                        return [
                            "startloop@:"
                        ];
                    } else {
                        return [
                            "pop rax",
                            "cmp rax, 0",
                            "jne trueblock@",
                            "jmp endblock@",
                            "trueblock@:",
                        ];
                    }
                }

            },
            generateAsm: (_token, target) => {
                if (is6502Target(target)) {
                    return [
                        "JMP startloop@",
                        "endblock@:",
                    ]
                }
                if (target === "freebsd") {
                    return [
                        "jmp startloop@",
                        "endblock@:",
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
            }
            ,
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
            // Code generation is intercepted in compile() by
            // compileForeach(), which needs to compile the body
            // child itself between the scan test and the advance.
            generateAsm: (token, target) => {
                logError(token.loc, `foreach is not implemented for target '${target}' yet`);
                exit();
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
            generateAsm: (_token) => [
                "JSR POP16",
                "LDY STACKACCESS",
                "JSR POP16",
                "TYA",
                "LDY #0",
                "STA (STACKACCESS),Y"
            ],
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
            generateAsm: (_token, target) => {
                if (is6502Target(target)) {
                    return [
                        "JSR POP16",
                        "LDY #0",
                        "LDA (STACKACCESS),Y",
                        "STA STACKACCESS",
                        "STY STACKACCESS+1",
                        "JSR PUSH16"
                    ]
                } else {
                    return [
                        "pop rbx",
                        "mov rax, [rbx]",
                        "push rax"
                    ]
                }
            }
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
            generateAsm: (token, target) => {
                // The byte value is the low byte zero-extended:
                // clear what sits above it, so a following !n
                // or print sees 44 for 300 !<, not 300.
                if (is6502Target(target)) {
                    if (getReturnTypeOfAWord(token.childs[0]) === "long") {
                        // Drop the hi cell, keep the low byte
                        // of the lo cell zero-extended.
                        return [
                            "LDX SP16",
                            "LDA STACKBASE + 1,X",
                            "STA STACKBASE + 3,X",
                            "LDA #0",
                            "STA STACKBASE + 4,X",
                            "INX",
                            "INX",
                            "STX SP16",
                        ];
                    }
                    return [
                        "LDX SP16",
                        "LDA #0",
                        "STA STACKBASE + 2,X",
                    ];
                }
                if (target === "freebsd") {
                    return [
                        "pop rax",
                        "and rax, 0xff",
                        "push rax",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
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
            generateAsm: (token, target) => {
                // Byte/Bool already travel zero-extended in
                // their cell/qword. A Long drops its hi cell
                // on the C64 (truncation to 16 bit); on
                // FreeBSD the qword invariant makes it the
                // identity at 64-bit Number width.
                if (is6502Target(target) && getReturnTypeOfAWord(token.childs[0]) === "long") {
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "STA STACKBASE + 3,X",
                        "LDA STACKBASE + 2,X",
                        "STA STACKBASE + 4,X",
                        "INX",
                        "INX",
                        "STX SP16",
                    ];
                }
                return [];
            },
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
            generateAsm: (token, target) => {
                assertChildNumber(token, 1);
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "string" || (valueType instanceof Array && valueType[0] === "word")) return [];
                if (valueType instanceof Array || valueType === "record" || valueType === "void") {
                    logError(token.loc, `'${token.txt}' type is '${humanReadableType(valueType)}', cannot covert to a string`);
                    exit();
                }
                if (is6502Target(target)) {
                    if (valueType === "long") {
                        return [
                            "JSR NUM2STR32",
                        ]
                    }
                    if (valueType === "addr" || valueType === "number" || valueType === "byte") {
                        return [
                            "JSR NUM2STR",
                        ]
                    }
                    if (valueType === "bool") {
                        return [
                            "JSR BOOL2STR",
                        ]
                    }
                }
                if (target === "freebsd") {
                    if (valueType === "long") {
                        logError(token.loc, `'${token.txt}' of a Long is not implemented on FreeBSD yet`);
                        exit();
                    }
                    if (valueType === "addr" || valueType === "number" || valueType === "byte") {
                        return [
                            "JSR num2str",
                        ]
                    }
                    if (valueType === "bool") {
                        return [
                            "JSR bool2str",
                        ]
                    }
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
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
            generateAsm: (token, target) => {
                assertChildNumber(token, 1);
                const valueType = getReturnTypeOfAWord(token.childs[0]);
                if (valueType === "string" || (valueType instanceof Array && valueType[0] === "word")) return [];
                if (valueType instanceof Array || valueType === "record" || valueType === "void") {
                    logError(token.loc, `'${token.txt}' type is '${humanReadableType(valueType)}', cannot covert to a string`);
                    exit();
                }
                if (is6502Target(target)) {
                    if (valueType === "long") {
                        return [
                            "JSR NUM2STR32",
                        ]
                    }
                    if (valueType === "addr" || valueType === "number" || valueType === "byte") {
                        return [
                            "JSR NUM2STR",
                        ]
                    }
                    if (valueType === "bool") {
                        return [
                            "JSR BOOL2STR",
                        ]
                    }
                }
                if (target === "freebsd") {
                    if (valueType === "long") {
                        logError(token.loc, `'${token.txt}' of a Long is not implemented on FreeBSD yet`);
                        exit();
                    }
                    if (valueType === "addr" || valueType === "number" || valueType === "byte") {
                        return [
                            "JSR num2str",
                        ]
                    }
                    if (valueType === "bool") {
                        return [
                            "JSR bool2str",
                        ]
                    }
                }
                console.log(`target system '${target}' unknown`);
                exit();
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
            generateAsm: (token, target) => {
                if (is6502Target(target) && getReturnTypeOfAWord(token.childs[0]) === "long") {
                    // OR the four bytes into one bool cell.
                    return [
                        "LDX SP16",
                        "LDA STACKBASE + 1,X",
                        "ORA STACKBASE + 2,X",
                        "ORA STACKBASE + 3,X",
                        "ORA STACKBASE + 4,X",
                        "BEQ bool_false@",
                        "LDA #01",
                        "JMP bool_store@",
                        "bool_false@:",
                        "LDA #00",
                        "bool_store@:",
                        "STA STACKBASE + 3,X",
                        "LDA #00",
                        "STA STACKBASE + 4,X",
                        "INX",
                        "INX",
                        "STX SP16",
                    ];
                }
                if (target === "freebsd" && getReturnTypeOfAWord(token.childs[0]) === "long") {
                    return [
                        "pop rax",
                        "test rax, rax",
                        "setne al",
                        "movzx rax, al",
                        "push rax",
                    ];
                }
                return [];
            },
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
            generateAsm: (token, target) => {
                const type = getReturnTypeOfAWord(token.childs[0]);
                if (type === "long") return [];
                if (is6502Target(target)) return widenCellToLongAsm();
                if (target === "freebsd") {
                    // Truncate a 64-bit Number modulo 2^32;
                    // Byte/Bool are already zero-extended.
                    return ["pop rax", "mov eax, eax", "push rax"];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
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
            generateAsm: _token => {
                return []
            },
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
            generateAsm: _token => {
                return []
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
            generateAsm: () => [],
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
            generateAsm: () => [],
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
            generateAsm: () => [],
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
            generateAsm: () => [],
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
            generateChildPreludeAsm: (token) => {
                assertChildNumber(token, 1);
                const tokenVar = token.childs[0];
                if (tokenVar.type === "word" && tokenVar.childs.length === 0) {
                    const varName = tokenVar.txt;
                    const varDef = getWordDefinition(tokenVar.context, varName);
                    if (varDef?.type === "value") {
                        return undefined;
                    }
                }
                return [];
            },
            generateAsm: (token, target) => {
                assertChildNumber(token, 1);
                const tokenVar = token.childs[0];

                // the child token is not executed
                if (tokenVar.type === "word" && tokenVar.childs.length === 0) {
                    const varName = tokenVar.txt;
                    const varDef = getWordDefinition(token.context, varName);
                    if (varDef?.type === "value") {
                        return getAsmAddressOfWord(tokenVar, varDef, varName, target);
                    }
                }

                // we have the value on the stack
                return getAsmAddressOfLiteral(token.context!, getReturnTypeOfAWord(tokenVar), target);

            },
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
            generateAsm: (_token, target) => {
                if (is6502Target(target)) {
                    return [
                        "LDA HEAPTOP",
                        "STA HEAPSAVE",
                        "LDA HEAPTOP + 1",
                        "STA HEAPSAVE + 1",
                        "LDX SP16",

                        // start of first string in AUX
                        "LDA STACKBASE + 5,X",
                        "STA AUX",
                        "LDA STACKBASE + 6,X",
                        "STA AUX + 1",

                        // DESTINATION
                        "LDA HEAPTOP",
                        "STA STACKACCESS",
                        "LDA HEAPTOP + 1",
                        "STA STACKACCESS + 1",

                        // LEN first string (and save first len)
                        "LDA STACKBASE + 7,X",
                        "STA HEAPSAVE + 2",
                        "STA LEN",
                        "LDA STACKBASE + 8,X",
                        "STA HEAPSAVE + 3",
                        "STA LEN + 1",

                        "JSR COPYMEM2",

                        "LDX SP16",
                        // start of second string in AUX
                        "LDA STACKBASE + 1,X",
                        "STA AUX",
                        "LDA STACKBASE + 2,X",
                        "STA AUX+1",

                        // DESTINATION OF SECOND STRING
                        "CLC",
                        "LDA HEAPTOP",
                        "ADC LEN",
                        "STA STACKACCESS",
                        "LDA HEAPTOP + 1",
                        "ADC LEN + 1",
                        "STA STACKACCESS + 1",

                        // LEN second string ( and save total len )
                        "LDA STACKBASE + 3,X",
                        "STA LEN",
                        "CLC",
                        "ADC HEAPSAVE + 2",
                        "STA HEAPSAVE + 2",
                        "LDA STACKBASE + 4,X",
                        "STA LEN+1",
                        "ADC HEAPSAVE + 3",
                        "STA HEAPSAVE + 3",

                        "JSR COPYMEM2",

                        // POP 8 BYTE
                        "CLC",
                        "LDA SP16",
                        "ADC #8",
                        "STA SP16",

                        // len on the stack
                        "LDA HEAPSAVE + 2",
                        "STA STACKACCESS",
                        "LDA HEAPSAVE + 3",
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",

                        // ADDRESS
                        "LDA HEAPSAVE",
                        "STA STACKACCESS",
                        "LDA HEAPSAVE+1",
                        "STA STACKACCESS+1",
                        "JSR PUSH16",

                        // ADJUST HEAPTOP
                        "LDA HEAPSAVE",
                        "CLC",
                        "ADC HEAPSAVE + 2",
                        "STA HEAPTOP",
                        "LDA HEAPSAVE + 1",
                        "ADC HEAPSAVE + 3",
                        "STA HEAPTOP + 1",
                    ];
                }
                if (target === "freebsd") {
                    return [
                        "pop r8", // add2
                        "pop r9", // len2
                        "pop r10", // add1
                        "pop r11", // len1
                        "mov rax, r9",
                        "add rax, r11",
                        "call allocate",
                        "mov rsi, r10",
                        "mov rdi, rbx",
                        "mov rcx, r11",
                        "rep movsb",
                        "mov rsi, r8",
                        "mov rcx, r9",
                        "rep movsb",
                        "push rax",
                        "push rbx",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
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
            generateAsm: (_token, target) => {
                if (is6502Target(target)) {
                    return ["JSR POP16"];
                }
                if (target === "freebsd") {
                    return ["pop rax"];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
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
            generateAsm: (token, target) => {
                if (is6502Target(target)) {
                    const lib = [
                        "END_PRG:",
                        "JMP END_PRG",
                        // The runtime routines themselves are
                        // naked definitions in lib/runtime.cazz,
                        // prepended to every C64 program and
                        // emitted only when the generated code
                        // calls them (see nakedBodiesAsm). What
                        // stays fixed here is the idle loop the
                        // program ends in and the per-program
                        // zero-page spill slots the zp codegen
                        // allocated. Zero-page EQU definitions
                        // live in the prelude
                        // (ZP_EQU_DEFINITIONS), before first use.
                    ];

                    const literalStrings = S.stringTable.map((str, index) => {
                        const parts = str.match(/(.{0,50})/g);
                        if (parts === null) return "";
                        let strAsBytes = `str${index}:` + "\n";
                        for (let j = 0; j < parts!.length; j++) {
                            const bytes: string[] = [];
                            for (let i = 0; i < parts[j].length; i++) {
                                bytes.push(String(parts[j][i].charCodeAt(0) & 255));
                            }
                            const strBytes = bytes.join(",");
                            strAsBytes += `    BYTE ${strBytes}` + "\n";
                        }
                        return strAsBytes;
                    });

                    const vars: string[] = [];
                    if (target !== "vcs" && token.context !== undefined) {
                        for (let i = 0; i < Object.entries(token.context.varsDefinition).length; i++) {
                            const [name, varDef] = Object.entries(token.context.varsDefinition)[i];
                            if (isDefinitionAlias(token.context, name)) continue;
                            if (varDef.simOnly) continue;
                            if (varDef.type === "function") {
                                // A naked function has no address
                                // slot: its name is the label.
                                if (varDef.naked) continue;
                                const size = sizeOfValueType(token.context, "addr", target, true, 1);
                                for (let i = 0; i < varDef.signatures.length; i++) {
                                    const variableName = getAsmVarName(varDef.signatures[i].token);
                                    vars.push(`${variableName} DS ${size}`);
                                }
                            } else if (varDef.type === "value") {
                                const variableName = getAsmVarName(varDef.token);
                                const size = sizeOfValueType(token.context, varDef.out, target, true, 1);
                                vars.push(`${variableName} DS ${size}`);
                            }
                        }
                    }

                    // Static array storage: writable DS regions
                    // after the variable slots, before the heap,
                    // with literal init images as BYTE data next
                    // to the string table. The assignment copies
                    // image to region, so code and image can live
                    // in ROM while the region is RAM.
                    const staticInit: string[] = [];
                    const staticData: string[] = [];
                    if (S.zpRegistersEnabled) {
                        for (const entry of S.zpStaticArrays) {
                            if (entry.rom) continue;
                            if (entry.initBytes !== undefined
                                && entry.initLabel !== undefined) {
                                staticInit.push(`${entry.initLabel}:`);
                                for (let i = 0; i < entry.initBytes.length; i += 50) {
                                    staticInit.push(
                                        `    BYTE ${entry.initBytes.slice(i, i + 50).join(",")}`);
                                }
                            }
                            staticData.push(
                                `; static array ${entry.name}, ${entry.length} elements of ${entry.elementSize} byte(s)`,
                                `${entry.label} DS ${entry.length * entry.elementSize}`);
                        }
                    }

                    const heap = target === "vcs" ? [
                        // No heap on the VCS: BSS spill/static
                        // storage lives at $D2-$DD, the classic
                        // data stack grows down from $E7, the
                        // hardware stack owns $E8-$FF.
                        "BSSEND:",
                        "IF BSSEND > $DE",
                        "ECHO \"Cazzillo VCS: BSS spill/static storage exceeds $D2-$DD (128-byte RAM); reduce variables or static data\"",
                        "ERR",
                        "ENDIF",
                        "HEAPSTART:",
                    ] : [
                        "HEAPSTART:",
                        // The static layout (code, runtime,
                        // strings, variables, static arrays)
                        // must end by $C000: the classic data
                        // stack page sits at $C000-$C0FF (see
                        // STACKBASE), and past $D000 lie the
                        // I/O area and the KERNAL ROM, which
                        // stay mapped. The heap starts here
                        // and must likewise stay below $C000;
                        // that runtime bound is not checked.
                        "IF HEAPSTART > $C000",
                        "ECHO \"Cazzillo: static layout reaches the $C000 data-stack page; reduce code or static data\"",
                        "ERR",
                        "ENDIF",
                    ]

                    // Live naked bodies (the runtime routines
                    // from lib/runtime.cazz and any user naked
                    // definition) sit after END_PRG; unreached
                    // ones emit nothing at all (see
                    // nakedBodiesAsm).
                    // BSS: spill slots, variable slots and
                    // static array regions are uninitialized
                    // storage (every one is written by its
                    // declaration/assignment before any read;
                    // sized static arrays zero-fill and
                    // literal ones copy their init image at
                    // assignment), so they live in a dasm
                    // uninitialized segment and cost no bytes
                    // in the .prg image. The heap starts
                    // after them, layout and the $C000 guard
                    // unchanged; BSS contents at load are
                    // undefined RAM, like the arena.
                    const bss = [
                        "BSSSTART:",
                        "SEG.U BSS",
                        target === "vcs" ? "ORG $D2" : "ORG BSSSTART",
                        ...S.zpSpillSlotDefinitions,
                        ...vars,
                        ...staticData,
                        ...heap,
                        "SEG CODE",
                    ];
                    const vectors = target === "vcs" ? [
                        "IF BSSSTART > $FFFA",
                        "ECHO \"Cazzillo VCS: code and data exceed the 4 KB ROM ($F000-$FFF9)\"",
                        "ERR",
                        "ENDIF",
                        "ORG $FFFA",
                        "WORD RESET",
                        "WORD RESET",
                        "WORD RESET",
                    ] : [];
                    return lib.concat(nakedBodiesAsm(token, target))
                        .concat(literalStrings).concat(romArrayTablesAsm(target))
                        .concat(staticInit)
                        .concat(printDescriptorAsm())
                        .concat(bss).concat(vectors);
                }
                if (target === "freebsd") {
                    const lib = [
                        "mov rax, 1",
                        "mov rdi, 0",
                        "syscall",

                        "print_uint:",
                        "; division in 64bit save the quotient into rax and the reminder in rdx",
                        "xor rcx, rcx",
                        "mov r8, 10",
                        ".loop:",
                        "xor rdx, rdx; clearing the register that is going to be used as holder for the reminder",
                        "div r8",
                        "add dl, 0x30; make the reminder printable in ascii conversion 0x30 is '0'",
                        "dec rsp; reduce one byte from the address placed in rsp(freeing one byte of memory)",
                        "mov[rsp], dl; pour one byte into the address pointed",
                        "inc rcx",
                        "test rax, rax",
                        "jnz .loop",
                        ".print_chars_on_stack:",
                        "xor rax, rax",
                        "mov rsi, rsp;",
                        "mov rdx, rcx",
                        "push rcx",
                        "mov rax, 4",
                        "mov rdi, 1",
                        "syscall; rsi e rdx are respectively buffer starting point and length in byte",
                        "; the syscall is going to look at what is in memory at the address loaded in rsi(BE CAREFULL) and not at the content of rdi",
                        "pop rcx",
                        "add rsp, rcx; when printed we can free the stack",
                        "ret",

                        "print_lf:",
                        "mov rcx, 10",
                        "call emit",
                        "ret",

                        "emit:", // emit ascii char in rcx
                        "push rdx",
                        "push rax",
                        "push rdi",
                        "push rsi",
                        "push rcx",
                        "mov rsi, rsp",
                        "mov rdx, 1",
                        "mov rax, 4",
                        "mov rdi, 1",
                        "syscall",
                        "pop rcx",
                        "pop rsi",
                        "pop rdi",
                        "pop rax",
                        "pop rdx",
                        "ret",

                        "allocate:",          // rax: number of bytes to allocate
                        "mov rbx, [mem_top]", // return the starting address in rbx
                        "add [mem_top], rax",
                        "ret",
                    ];
                    // Recursive print interpreter, emitted
                    // only when a composite print registered
                    // a descriptor. print_value is the entry
                    // the print site calls with the value on
                    // the stack (record address, or length
                    // below address for an array pair), rdi
                    // descriptor, rsi mode, rdx indent; it
                    // pops the value into rcx/r8 and tail
                    // jumps to print_value_rec, which is the
                    // recursive core with that register
                    // convention. Descriptor layout matches
                    // printDescriptorFor: kind byte, array
                    // elemSize/flags bytes then dq elemDesc
                    // at +3, struct dq count at +1 then
                    // 32-byte field entries at +9 (label,
                    // labelLen, offset, fieldDesc).
                    const printValueAsm = S.printDescriptors.length === 0 ? [] : [
                        "print_value:",
                        "pop r11",
                        "cmp byte [rdi], 5",
                        "jne .single",
                        "pop rcx",
                        "pop r8",
                        "jmp .go",
                        ".single:",
                        "pop rcx",
                        "xor r8, r8",
                        ".go:",
                        "push r11",
                        "jmp print_value_rec",
                        "print_value_rec:",
                        "push rbx",
                        "push r12",
                        "push r13",
                        "push r14",
                        "push r15",
                        "sub rsp, 48",
                        "mov rbx, rdi",
                        "mov r12, rsi",
                        "mov r13, rdx",
                        "mov r14, rcx",
                        "mov r15, r8",
                        "movzx rax, byte [rbx]",
                        "cmp rax, 5",
                        "je .array",
                        "cmp rax, 6",
                        "je .struct",
                        "cmp rax, 1",
                        "je .bool",
                        "cmp rax, 4",
                        "je .string",
                        "cmp rax, 8",
                        "je .string",
                        "mov rax, r14",
                        "call print_uint",
                        "jmp .ret",
                        ".bool:",
                        "mov rcx, 'N'",
                        "cmp r14, 0",
                        "je .bool_emit",
                        "mov rcx, 'Y'",
                        ".bool_emit:",
                        "call emit",
                        "jmp .ret",
                        ".string:",
                        "mov rsi, r14",
                        "mov rdx, r15",
                        "mov rax, 4",
                        "mov rdi, 1",
                        "syscall",
                        "jmp .ret",
                        ".array:",
                        "mov qword [rsp], 0",
                        "mov qword [rsp+8], 1",
                        "mov qword [rsp+16], 0",
                        "cmp r12, 2",
                        "jb .array_open",
                        "test byte [rbx+2], 1",
                        "jz .array_open",
                        "mov qword [rsp+16], 1",
                        "jmp .array_loop",
                        ".array_open:",
                        "mov rcx, '['",
                        "call emit",
                        ".array_loop:",
                        "mov rax, [rsp]",
                        "cmp rax, r15",
                        "jae .array_done",
                        "cmp qword [rsp+8], 0",
                        "jne .array_no_sep",
                        "cmp qword [rsp+16], 0",
                        "je .array_space",
                        "mov rcx, 10",
                        "call emit",
                        "test byte [rbx+2], 2",
                        "jz .array_no_sep",
                        "mov rcx, 10",
                        "call emit",
                        "jmp .array_no_sep",
                        ".array_space:",
                        "mov rcx, ' '",
                        "call emit",
                        ".array_no_sep:",
                        "mov qword [rsp+8], 0",
                        "movzx rax, byte [rbx+1]",
                        "imul rax, [rsp]",
                        "add rax, r14",
                        "mov rdi, [rbx+3]",
                        "call .load_slot",
                        "mov rsi, r12",
                        "mov rdx, r13",
                        "call print_value_rec",
                        "inc qword [rsp]",
                        "jmp .array_loop",
                        ".array_done:",
                        "cmp qword [rsp+16], 0",
                        "jne .ret",
                        "mov rcx, ']'",
                        "call emit",
                        "jmp .ret",
                        ".struct:",
                        "mov qword [rsp], 0",
                        "mov qword [rsp+8], 1",
                        "mov qword [rsp+16], 0",
                        "cmp r12, 2",
                        "jb .struct_open",
                        "mov qword [rsp+16], 1",
                        "jmp .struct_loop",
                        ".struct_open:",
                        "mov rcx, '['",
                        "call emit",
                        ".struct_loop:",
                        "mov rax, [rsp]",
                        "cmp rax, [rbx+1]",
                        "jae .struct_done",
                        "cmp qword [rsp+8], 0",
                        "jne .struct_no_sep",
                        "cmp qword [rsp+16], 0",
                        "je .struct_space",
                        "mov rcx, 10",
                        "call emit",
                        "jmp .struct_no_sep",
                        ".struct_space:",
                        "mov rcx, ' '",
                        "call emit",
                        ".struct_no_sep:",
                        "mov qword [rsp+8], 0",
                        "mov rax, [rsp]",
                        "shl rax, 5",
                        "lea rax, [rbx+rax+9]",
                        "mov [rsp+24], rax",
                        "mov rax, [rax+24]",
                        "mov [rsp+32], rax",
                        "mov qword [rsp+40], 0",
                        "movzx rax, byte [rax]",
                        "cmp rax, 6",
                        "je .struct_composite",
                        "cmp rax, 5",
                        "jne .struct_format",
                        "mov rax, [rsp+32]",
                        "test byte [rax+2], 1",
                        "jz .struct_format",
                        ".struct_composite:",
                        "mov qword [rsp+40], 1",
                        ".struct_format:",
                        "cmp qword [rsp+16], 0",
                        "je .struct_compact",
                        "cmp qword [rsp+40], 0",
                        "jne .struct_vert_composite",
                        "call .emit_indent",
                        "test r12, 1",
                        "jnz .struct_value",
                        "call .print_label",
                        "mov rcx, ':'",
                        "call emit",
                        "mov rcx, ' '",
                        "call emit",
                        "jmp .struct_value",
                        ".struct_vert_composite:",
                        "test r12, 1",
                        "jnz .struct_value",
                        "call .emit_indent",
                        "call .print_label",
                        "mov rcx, ':'",
                        "call emit",
                        "mov rcx, 10",
                        "call emit",
                        "jmp .struct_value",
                        ".struct_compact:",
                        "test r12, 1",
                        "jnz .struct_value",
                        "call .print_label",
                        "mov rcx, ' '",
                        "call emit",
                        ".struct_value:",
                        "mov rax, [rsp+24]",
                        "mov rax, [rax+16]",
                        "add rax, r14",
                        "mov rdi, [rsp+32]",
                        "call .load_slot",
                        "mov rsi, r12",
                        "mov rdx, r13",
                        "cmp qword [rsp+16], 0",
                        "je .struct_recurse",
                        "inc rdx",
                        ".struct_recurse:",
                        "call print_value_rec",
                        "inc qword [rsp]",
                        "jmp .struct_loop",
                        ".struct_done:",
                        "cmp qword [rsp+16], 0",
                        "jne .ret",
                        "mov rcx, ']'",
                        "call emit",
                        ".ret:",
                        "add rsp, 48",
                        "pop r15",
                        "pop r14",
                        "pop r13",
                        "pop r12",
                        "pop rbx",
                        "ret",
                        ".emit_indent:",
                        "mov rax, r13",
                        "test rax, rax",
                        "jz .indent_done",
                        ".indent_loop:",
                        "mov rcx, ' '",
                        "call emit",
                        "mov rcx, ' '",
                        "call emit",
                        "dec rax",
                        "jnz .indent_loop",
                        ".indent_done:",
                        "ret",
                        ".print_label:",
                        "mov rax, [rsp+32]",
                        "mov rsi, [rax]",
                        "mov rdx, [rax+8]",
                        "mov rax, 4",
                        "mov rdi, 1",
                        "syscall",
                        "ret",
                        ".load_slot:",
                        "movzx r9, byte [rdi]",
                        "cmp r9, 1",
                        "jbe .load_byte",
                        "cmp r9, 4",
                        "je .load_pair",
                        "cmp r9, 5",
                        "je .load_pair",
                        "cmp r9, 8",
                        "je .load_pair",
                        "mov rcx, [rax]",
                        "xor r8, r8",
                        "ret",
                        ".load_byte:",
                        "movzx rcx, byte [rax]",
                        "xor r8, r8",
                        "ret",
                        ".load_pair:",
                        "mov rcx, [rax]",
                        "mov r8, [rax+8]",
                        "ret",
                    ];
                    const literalStrings = ["section .data"]
                        .concat(
                            S.stringTable.map((str, index) => {
                                const bytes = [];
                                for (let i = 0; i < str.length; i++) {
                                    bytes.push(String(str[i].charCodeAt(0) & 255));
                                }
                                const strBytes = bytes.join(",");
                                return `str${index} db ${strBytes}`;
                            })
                        );
                    // hello	db	'Hello, World!', 0Ah
                    // Print descriptors for composite types
                    // actually printed; empty when none are.
                    literalStrings.push(...romArrayTablesAsm(target));
                    literalStrings.push(...printDescriptorAsm());

                    const vars = ["section .bss"];
                    if (token.context !== undefined) {
                        for (let i = 0; i < Object.entries(token.context.varsDefinition).length; i++) {
                            const [name, varDef] = Object.entries(token.context.varsDefinition)[i];
                            if (isDefinitionAlias(token.context, name)) continue;
                            if (varDef.simOnly) continue;
                            if (varDef.type === "function") {
                                if (varDef.naked) continue;
                                const size = sizeOfValueType(token.context, "addr", target);
                                for (let i = 0; i < varDef.signatures.length; i++) {
                                    const variableName = getAsmVarName(varDef.signatures[i].token);
                                    vars.push(`${variableName}: resb ${size}`);
                                }
                            } else if (varDef.type === "value") {
                                const variableName = getAsmVarName(varDef.token);
                                const size = sizeOfValueType(token.context, varDef.out, target);
                                vars.push(`${variableName}: resb ${size}`);
                            }
                        }
                    }

                    vars.push("mem_top: resb 8");
                    vars.push("ctx_stack_rsp: resb 8");
                    vars.push("ret_stack_rsp: resb 8");
                    vars.push(`ret_stack: resb ${CTX_STACK_CAPACITY}`);
                    vars.push("ctx_stack_end:");
                    vars.push(`ctx_stack: resb ${RET_STACK_CAPACITY}`);
                    vars.push("ret_stack_end:");
                    vars.push(`mem: resb ${MEM_CAPACITY}`);
                    return lib.concat(printValueAsm)
                        .concat(nakedBodiesAsm(token, target))
                        .concat(literalStrings).concat(vars);
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            generatePreludeAsm: (_ast, target) => {
                if (target === "vcs") return [
                    "processor 6502 ; VCS 6507",
                    ...zpEquDefinitions(),
                    "SEG CODE",
                    "ORG $F000 ; 4 KB ROM",
                    "RESET:",
                    "SEI",
                    "CLD",
                    "LDX #$FF",
                    "TXS",
                    // Clear TIA registers and the 128-byte RAM.
                    "LDA #0",
                    "LDX #$FF",
                    "VCS_CLEAR:",
                    "STA $00,X",
                    "DEX",
                    "BNE VCS_CLEAR",
                    "STA $00",
                    // Classic/context stacks below the hardware
                    // stack: SP16/CTX_SP16 = $E7 (STACKBASE = 0).
                    "LDX #$E7",
                    "STX SP16",
                    "STX CTX_SP16",
                    "LDA #$D2",
                    "STA HEAPTOP",
                    "LDA #0",
                    "STA HEAPTOP+1",
                ];
                if (is6502Target(target)) return [
                    "processor 6502 ; TEH BEAST",
                    ...zpEquDefinitions(),
                    "SEG CODE",
                    "ORG $0801 ; BASIC STARTS HERE",
                    "HEX 0C 08 0A 00 9E 20 32 30 36 34 00 00 00",
                    "ORG $0810 ; MY PROGRAM STARTS HERE",
                    // Bank the BASIC ROM out before anything
                    // else: generated code, the runtime after
                    // END_PRG, variables and the heap may all
                    // live at $A000-$BFFF, and with LORAM set
                    // the CPU would fetch and read the ROM
                    // there instead of the loaded RAM (a
                    // program that size then never reaches
                    // END_PRG, and heap data above $A000
                    // reads back as ROM bytes). Clearing only
                    // LORAM keeps the KERNAL and I/O mapped,
                    // so the jiffy clock, keyboard and screen
                    // editor keep working. This must precede
                    // the first JSR into the runtime, which
                    // may itself sit above $A000.
                    "; BANK OUT BASIC ROM ($A000-$BFFF = RAM)",
                    "LDA $01",
                    "AND #$FE",
                    "STA $01",
                    "; INIT HEAP",
                    "LDA #<HEAPSTART",
                    "STA HEAPTOP",
                    "LDA #>HEAPSTART",
                    "STA HEAPTOP+1",
                    "JSR INITSTACK",
                    "JSR CTX_INITSTACK",
                    "JSR CLS",
                ];
                if (target === "freebsd") return [
                    "BITS 64",
                    "section .text",
                    "global	_start",
                    "_start:",
                    // init ret_stack_rsp and ctx_stack_rsp
                    "mov rax, ret_stack_end",
                    "mov [ret_stack_rsp], rax",
                    "mov rax, ctx_stack_end",
                    "mov [ctx_stack_rsp], rax",
                    "mov rax, mem",
                    "mov [mem_top], rax",
                ];
                console.log(`target system '${target}' unknown`);
                exit();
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
            generateChildPreludeAsm: (_token, _n) => {
                // childs does not generate asm
                return undefined;
            },
            generateAsm: () => {
                return [];
            },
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
            generateChildPreludeAsm: (_token, n) => {
                if (n === 1) return undefined;
                return [];
            },
            generateAsm: (token, target) => {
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
                let type;
                for (let i = 0; i < structDef.elements.length; i++) {
                    if (structDef.elements[i].name === componentName) {
                        type = structDef.elements[i].def;
                        break;
                    }
                    offset += sizeOfValueType(token.context!, structDef.elements[i].type, target, true, 1);
                }
                if (type === undefined) {
                    logError(secondChild.loc, `'${secondChild.txt}' is not part of ${structChild.txt}`);
                    exit();
                }
                if (is6502Target(target)) {
                    return [
                        "LDX SP16",
                        "CLC",
                        "LDA STACKBASE + 1,X",
                        `ADC #<${offset}`,
                        "STA STACKBASE + 1,X",
                        "LDA STACKBASE + 2,X",
                        `ADC #>${offset}`,
                        "STA STACKBASE + 2,X",
                    ].concat(getAsmForGetWordPointedByTOS(type.internalType, 0, target));
                }
                if (target === "freebsd") {
                    return [
                        "pop rax",
                        `add rax, ${offset}`,
                        "push rax",
                    ].concat(getAsmForGetWordPointedByTOS(type.internalType, 0, target));
                }
                console.log(`target system '${target}' unknown`);
                exit();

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
            generateChildPreludeAsm: (token, n, target) => {
                if (n === 0) {
                    // A plain struct variable is loaded by
                    // generateAsm itself, after the value. Any
                    // other struct expression ([bag -> inner],
                    // [pts at i], a call) is evaluated here on
                    // FreeBSD, where the store expects the
                    // address below the value; on the C64 it is
                    // evaluated in generateAsm, on top of it.
                    const structChild = token.childs[0];
                    const varDef = structChild.type === "word" && structChild.childs.length === 0
                        ? getWordDefinition(structChild.context, structChild.txt)
                        : undefined;
                    if (target === "freebsd" && varDef?.type !== "value") return [];
                    return undefined;
                }
                if (n === 1) return undefined; //set word
                if (n === 2) return [];
            },
            generateAsm: (token, target) => {
                const structChild = token.childs[0];
                if (structChild.out === undefined) {
                    logError(structChild.loc, `'${structChild.txt}' type is undefined`);
                    exit();
                }
                if (typeof structChild.out === "string" || isArrayLikeType(structChild.out) || structChild.out[0] === "addr" || structChild.out[0] === "word") {
                    logError(structChild.loc, `'${structChild.txt}' is not a struct`);
                    exit();
                }
                const varDef = structChild.type === "word" && structChild.childs.length === 0
                    ? getWordDefinition(structChild.context, structChild.txt)
                    : undefined;
                if (varDef?.type === "struct") {
                    logError(structChild.loc, `'${structChild.txt}' is a struct word? Perhaps is a compiler error?`);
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
                    offset += sizeOfValueType(token.context!, structDef.elements[i].type, target, true, 1);
                }
                if (type === undefined) {
                    logError(componentChild.loc, `'${componentChild.txt}' is not part of ${structChild.txt}`);
                    exit();
                }

                if (varDef?.type !== "value") {
                    // Struct expression, not a plain variable:
                    // [bag -> inner] -> x:, [pts at i] -> x:, a
                    // call returning a struct. The value is
                    // already on the stack; on the C64 evaluate
                    // the expression now so its record address
                    // lands on top of the value, the order the
                    // pointed store pops. On FreeBSD the prelude
                    // already evaluated it below the value.
                    const evaluateStruct = is6502Target(target)
                        ? compile(S.vocabulary, structChild, target)
                        : [];
                    return evaluateStruct.concat(
                        getAsmForSetWordPointedByTOS(type.internalType, offset, "NO", target));
                }

                if (WORD_ADDRESSING_SCHEME === "FIXED") {
                    const addr = varDef.address;
                    return [
                        `LDA ${addr}`,
                        `STA STACKACCESS`,
                        `LDA ${addr} + 1`,
                        `STA STACKACCESS+1`,
                        "JSR PUSH16"
                    ].concat(getAsmForSetWordPointedByTOS(type.internalType, offset, "NO", target));
                }

                if (varDef.global) {
                    const asmVarName = getAsmVarName(structChild);
                    return [
                        `LDA ${asmVarName}`,
                        `STA STACKACCESS`,
                        `LDA ${asmVarName} + 1`,
                        `STA STACKACCESS+1`,
                        "JSR PUSH16"
                    ].concat(getAsmForSetWordPointedByTOS(type.internalType, offset, "NO", target));
                }

                return getAsmPutWordAddressOnTOS("addr", structChild, varDef.token, 0, false, target)
                    .concat(getAsmForSetWordPointedByTOS(type.internalType, offset, "YES", target));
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
            generateAsm: () => [],
            generateChildPreludeAsm: (_ast, n) => {
                if (n === 0) return undefined
                return [];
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
            generatePreludeAsm: (token, target) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                const context = token.context;
                const ret: Assembly = [];
                const structSize = sizeOfValueType(token.context!, token!.parent!.out!, target, true);
                if (is6502Target(target)) {
                    if (context.parent !== undefined) {
                        // we are not in the top context
                        const sizeOfParentContext = sizeOfContextWithMetadata(context.parent, target);
                        ret.push("; this is a record, one byte for the parent context");
                        if (sizeOfParentContext > 0) {
                            ret.push(...[
                                "; save the address of the parent context",
                                "LDA CTX_SP16",
                                "TAY",
                                "CLC",
                                `ADC #${sizeOfParentContext}`,
                                `STA ${CTX_PAGE * 256},Y`,
                                "DEY",
                                "STY CTX_SP16",
                            ]);
                        } else {
                            ret.push(...[
                                "; this is the top context pointer is 0",
                                "LDY CTX_SP16",
                                "LDA #0",
                                `STA ${CTX_PAGE * 256},Y`,
                                "DEY",
                                "STY CTX_SP16",
                            ]);
                        }
                    }
                    // push the current heap on the stack, this will be the address of the record
                    // and add the size of the struct so the allocation from the childs does not
                    // interfere with the struct
                    ret.push(...[
                        "; push the current heap on the stack, this will be the address of the record",
                        "; the heaptop is set ready fon the next allocation",
                        "LDA HEAPTOP",
                        "STA HEAPADD",
                        "STA STACKACCESS",
                        "CLC",
                        `ADC #<${structSize}`,
                        "STA HEAPTOP",

                        "LDA HEAPTOP + 1",
                        "STA HEAPADD + 1",
                        "STA STACKACCESS + 1",
                        `ADC #>${structSize}`,
                        "STA HEAPTOP + 1",
                        "JSR PUSH16"
                    ]);
                    return ret;
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
            generateChildPreludeAsm: () => undefined,
            generateAsm: (token, target) => {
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
                let ret: Assembly = [];
                for (let i = 0; i < structDef.elements.length; i++) {
                    const component = structDef.elements[i];
                    const child = token.childs.find(child => child.txt === component.name);
                    const type = component.def.out;
                    const size = type?.[0] === "usertype" ? 2 : sizeOfValueType(token.context!, type, target);
                    if (child) {
                        assertChildNumber(child, 1);
                        const componentElement = child.childs[0];
                        if (!areTypesEqual(type, getReturnTypeOfAWord(componentElement))) {
                            logError(child.loc, `Component should be of type ${humanReadableType(type)}, instead is ${humanReadableType(getReturnTypeOfAWord(componentElement))}`);
                            exit();
                        }

                        const code = compile(S.vocabulary, componentElement, target);
                        const transferStackToHeap = getAsmCtxToHeap(size, target, i);
                        ret = ret.concat([
                            "; save the current heapadd",
                            "LDA HEAPADD",
                            "PHA",
                            "LDA HEAPADD + 1",
                            "PHA",
                        ].concat(
                            code
                        ).concat([
                            "PLA",
                            "STA HEAPADD + 1",
                            "PLA",
                            "STA HEAPADD",
                        ]).concat(
                            transferStackToHeap
                        ).concat([
                            `; END GENERATING CHILD ${i}, COMPONENT ${component.name}:${humanReadableType(type)} (size ${size})`
                        ]));
                    } else {
                        // If the component is not here, fill it with zeroes
                        if (size === 1) {
                            ret = ret.concat([
                                "LDY #0",
                                "LDA #0",
                                "STA (HEAPADD),Y",
                                "INC HEAPADD",
                                // Component index in the label: @ alone is
                                // numbered once per compile() call, so two
                                // missing one-byte fields in the same record
                                // would define the same label twice.
                                `BNE NO_CARRY_@_${i}`,
                                "INC HEAPADD+1",
                                `NO_CARRY_@_${i}:`
                            ]);
                        } else if (size === 2) {
                            ret = ret.concat([
                                "LDY #0",
                                "LDA #0",
                                "STA (HEAPADD),Y",
                                "INY",
                                "STA (HEAPADD),Y",
                                "LDA HEAPADD",
                                "CLC",
                                "ADC #2",
                                "STA HEAPADD",
                                "LDA HEAPADD + 1",
                                "ADC #0",
                                "STA HEAPADD + 1",
                            ]);
                        } else if (size === 4) {
                            ret = ret.concat([
                                "LDY #0",
                                "LDA #0",
                                "STA (HEAPADD),Y",
                                "INY",
                                "STA (HEAPADD),Y",
                                "INY",
                                "STA (HEAPADD),Y",
                                "INY",
                                "STA (HEAPADD),Y",
                                "LDA HEAPADD",
                                "CLC",
                                "ADC #4",
                                "STA HEAPADD",
                                "LDA HEAPADD + 1",
                                "ADC #0",
                                "STA HEAPADD + 1",
                            ]);
                        } else {
                            console.log(`Error compiling RECORD, size of ${size} is not handled!`);
                            exit();
                        }
                    }
                }


                if (is6502Target(target)) {
                    return ret.concat([
                        `; this is a record, release one byte on the stack`,
                        "INC CTX_SP16"
                    ]);
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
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
            generateChildPreludeAsm: (_token, n) => {
                if (n === 1) return undefined;
                return [];
            },
            simPreludeChild: (_simEnv, _token, n) => {
                if (n === 1) return false;
                return true;
            },
            generateAsm: (token, target) => {
                if (token.childs.length === 1) {
                    return [];
                } else if (token.childs.length === 2) {
                    if (token.context === undefined) {
                        logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                        exit();
                    }

                    const secondChild = token.childs[1];
                    const secontChildType = getReturnTypeOfAWord(secondChild);
                    const structSize = sizeOfValueType(token.context, secontChildType, target);
                    if (is6502Target(target)) {
                        return [
                            // size is on the stack
                            // push the heap
                            "JSR DUP16", // push the len (will be returned)
                            "LDA HEAPTOP",
                            "STA STACKACCESS",
                            "LDA HEAPTOP+1",
                            "STA STACKACCESS+1",
                            "JSR PUSH16",
                            "JSR SWAP16",
                            "JSR PUSH16",
                            "JSR SWAP16", // heap heap size
                            // push structsize
                            `LDA #<${structSize}`,
                            "STA STACKACCESS",
                            `LDA #>${structSize}`,
                            "STA STACKACCESS + 1",
                            "JSR PUSH16", // heap heap size structsize
                            "JSR MUL16", // heap heap (size * structsize)
                            "JSR ADD16", // heap (heap + size * structsize)
                            // store the new heap
                            "JSR POP16",
                            "LDA STACKACCESS",
                            "STA HEAPTOP",
                            "LDA STACKACCESS + 1",
                            "STA HEAPTOP + 1", // the array address is on the stack
                        ];
                    }
                    if (target === "freebsd") {
                        return [
                            // size is on the stack
                            "pop rax", // the size
                            "push rax", // the len will be returned
                            `imul rax, ${structSize}`,
                            "call allocate",
                            "push rbx", // the array address is on the stack
                        ];
                    }
                    console.log(`target system '${target}' unknown`);
                    exit();
                } else {
                    logError(token.loc, `'${token.txt}' is supposed to have one or two child but it has ${token.childs.length} childs`);
                    exit();
                }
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
            generateAsm: _token => {
                return [
                    "; DO NOTHING"
                ]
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
            generateChildPreludeAsm: () => undefined,
            simPreludeChild: () => false,
            generateAsm: (token, target) => {
                const table = romArrayTableFor(token);
                if (is6502Target(target)) {
                    return [
                        `; rom-array ${table.label}: push length, then table address`,
                        `LDA #<${table.bytes.length}`,
                        "STA STACKACCESS",
                        `LDA #>${table.bytes.length}`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",
                        `LDA #<${table.label}`,
                        "STA STACKACCESS",
                        `LDA #>${table.label}`,
                        "STA STACKACCESS + 1",
                        "JSR PUSH16",
                    ];
                }
                if (target === "freebsd") {
                    return [
                        `; rom-array ${table.label}: push length, then table address`,
                        `push ${table.bytes.length}`,
                        `mov rax, ${table.label}`,
                        "push rax",
                    ];
                }
                console.log(`target system '${target}' unknown`);
                exit();
            },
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
            generateAsm: () => ["; DO NOTHING"],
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
            generateChildPreludeAsm: (token, n, target) => {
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
                    const sizeOfElement = sizeOfValueType(token.context!, arrayType[1], target, true, 1);
                    if (is6502Target(target)) {
                        return [
                            // len, address, index on the stack
                            ...c64IndexTimesElementSizeAsm(sizeOfElement),
                            "JSR ADD16",                // len, address + index * sizeof(el)

                            "LDX SP16",
                            "; HERE WE STORE AUX!",
                            "LDA STACKBASE + 1,X",     // save the final address on the normal stack
                            "PHA",
                            "INX",
                            "LDA STACKBASE + 1,X",
                            "PHA",
                            "INX",

                            "INX",
                            "INX",
                            "STX SP16"                  // empty the stack
                        ];
                    }
                    if (target === "freebsd") {
                        return [
                            // len, address, index on the stack
                            "pop rcx", // index
                            "pop rax", // address
                            "pop rbx", // len

                            `imul rcx, ${sizeOfElement}`, // index * sizeof(el)
                            "add rax, rcx",               // address + index * sizeof(el)
                            "push rax",                   // push on the stack
                        ];
                    }
                    console.log(`target system '${target}' unknown`);
                    exit();
                }
                return [];
            },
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
            generateAsm: (token, target) => {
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
                return ["; HERE WE NEED AUX!"].concat(getAsmForSetWordPointedByTOS(arrayType[1], 0, "AUXISONSTACK", target));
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
            generateAsm: (token, target) => {
                assertChildNumber(token, 2);
                const childType = getReturnTypeOfAWord(token.childs[0]);
                if (!(childType === "string" || isArrayLikeType(childType) || (childType instanceof Array && childType[0] === "word"))) {
                    logError(token.childs[0].loc, `'${token.childs[0].txt}' should be an array or string or word, it's a ${humanReadableType(childType)}`);
                    exit();
                }

                if (isArrayLikeType(childType)) {
                    const sizeOfElement = sizeOfValueType(token.context!, childType[1], target, true, 1);
                    if (is6502Target(target)) {
                        return [
                            // len, address, index on the stack
                            ...c64IndexTimesElementSizeAsm(sizeOfElement),
                            "JSR ADD16",                // len, address + index * sizeof(el)
                            "LDA STACKBASE + 1,X",
                            "STA STACKBASE + 3,X",
                            "LDA STACKBASE + 2,X",
                            "STA STACKBASE + 4,X",      // overwrite len with final address
                            "JSR POP16",
                            `; now get the ${humanReadableType(childType[1])} pointed by the tos`
                        ].concat(getAsmForGetWordPointedByTOS(childType[1], 0, target));
                    }

                    if (target === "freebsd") {
                        return [
                            // len, address and index on the stack
                            "pop rbx", // index
                            "pop rax", // address
                            "pop rcx", // len
                            `imul rbx, ${sizeOfElement}`,
                            "add rax, rbx",
                            "push rax",
                            `; now get the ${humanReadableType(childType[1])} pointed by the tos`
                        ].concat(getAsmForGetWordPointedByTOS(childType[1], 0, target));
                    }

                    console.log(`target system '${target}' unknown`);
                    exit();
                } else {
                    if (is6502Target(target)) {
                        // len, address, index on the stack
                        return [
                            "JSR POP16",
                            "LDY STACKACCESS",      // index in Y
                            "JSR SWAP16",           // address, len
                            "JSR POP16",            // drop len
                            "JSR POP16",            // address in STACKACCESS
                            "LDA (STACKACCESS),Y",
                            "TAY",                  // char in Y
                            "LDA #1",
                            "STA STACKACCESS",
                            "LDA #0",
                            "STA STACKACCESS+1",
                            "JSR PUSH16",           // PUSH len 1
                            "LDA HEAPTOP",
                            "STA STACKACCESS",
                            "LDA HEAPTOP+1",
                            "STA STACKACCESS+1",
                            "JSR PUSH16",           // PUSH addr (HEAPTOP)
                            "TYA",
                            "LDY #0",
                            "STA (STACKACCESS),Y",  // save in (HEAPTOP) location
                            "INC STACKACCESS",
                            "BNE AT_STRING_NO_CARRY_@",
                            "INC STACKACCESS+1",
                            "AT_STRING_NO_CARRY_@:",
                        ];
                    }
                    if (target === "freebsd") {
                        return [
                            "pop rbx", // index
                            "pop rax", // address
                            "pop rcx", // len
                            `add rax, rbx`,
                            "mov rcx, [rax]",
                            "mov rax, 1",
                            "push rax",             // push len = 1
                            "call allocate",
                            "push rbx",             // push address
                            "mov [rbx], rcx",       // save the char
                        ]
                    }
                    console.log(`target system '${target}' unknown`);
                    exit();
                }


            }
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
            generateChildPreludeAsm: () => [],
            generateAsm: () => []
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
            generateChildPreludeAsm: () => [],
            generateAsm: (token, target) => {
                if (token.context === undefined) {
                    logError(token.loc, `can't find context for ${token.txt}, compiler error`);
                    exit();
                }
                if (token.context.parent === undefined) return []; // the global context

                // return should release all the contexts space until reach the ref block
                let sizeToRelease = sizeOfContextWithMetadata(token.context, target);
                let context = token.context;
                while (context.element?.type !== "ref_block" && context.parent !== undefined) {
                    context = context.parent;
                    sizeToRelease += sizeOfContextWithMetadata(context, target);
                    if (context.element === undefined) {
                        logError(token.loc, `'${token.txt}' is not inside a function`);
                        exit();
                    }
                    token = context.element;
                }
                if (is6502Target(target)) {
                    const asmReleaseSpace = sizeToRelease === 0 ? ["; no stack memory to release"] : [
                        `; release ${sizeToRelease} on the stack`,
                        "LDA CTX_SP16",
                        "CLC",
                        `ADC #${sizeToRelease}`,
                        "STA CTX_SP16",
                    ];
                    return asmReleaseSpace.concat([
                        `RTS`,
                    ]);
                }
                if (target === "freebsd") {
                    return [
                        "mov rax, [ctx_stack_rsp]",
                        `add rax, ${sizeToRelease}`,
                        "mov [ctx_stack_rsp], rax",
                        "mov rax, rsp",
                        "mov rsp, [ret_stack_rsp]",
                        "ret",
                    ]
                }
                console.log(`target system '${target}' unknown`);
                exit();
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
            generateChildPreludeAsm: (ast: Token, childIndex: number) => {
                const codeTokenIndex = 0;
                if (childIndex === codeTokenIndex) return undefined;
                return [];
            },
            generateAsm: (token, target) => {
                const codeTokenIndex = 0;
                if (token.childs[codeTokenIndex].type === "array_block" || token.asmIns !== undefined) {
                    const { ins, out } = getAsmSignature(token.childs[codeTokenIndex], token);
                    assertChildNumber(token, ins.length);
                } else {
                    assertChildNumber(token, 1);
                }

                const allCode = token.childs[codeTokenIndex].type === "literal" ? [token.childs[codeTokenIndex].txt] : token.childs[codeTokenIndex].childs.map(token => token.txt);

                const regex = /[\!\&](\w+)\b/m;
                const ret = [];
                for (let i = 0; i < allCode.length; i++) {
                    const code = allCode[i];
                    const result = regex.exec(code);
                    if (result === null) {
                        ret.push(code); // no var interpolation
                        continue;
                    }

                    if (result.length !== 2) {
                        logError(token.loc, `'${code}' cannot extract variable name in this code`);
                        exit();
                    }

                    ret.push(`; ASM FOR '${code}'`);
                    const captured = result[0];
                    const varName = result[1];
                    const getAddress = captured[0] === "&";
                    const varDef = getWordDefinition(token.context, varName);
                    if (varDef === undefined) {
                        logError(token.loc, `Cannot find declaration for word '${varName}' inside ASM instruction '${code}', compiler error`);
                        exit();
                    }
                    if (varDef.type !== "value") {
                        logError(token.loc, `the word '${varName}' inside ASM instruction '${code}' refers to a '${varDef.type}', compiler error`);
                        exit();
                    }
                    //const offset = getWordOffset(token.context, varName, target);
                    if (is6502Target(target)) {
                        const instruction = code.trim().substring(0, 3).toUpperCase();
                        if (WORD_ADDRESSING_SCHEME === "FIXED") {
                            const address = varDef.address;
                            const pushAddressOnSA = [`LDY ${address}`, `STY STACKACCESS`, `LDY ${address + 1}`, `STY STACKACCESS+1`];
                            switch (instruction) {
                                case "ADR":
                                    ret.push(...[
                                        `LDY #<${address}`,
                                        `STY STACKACCESS`,
                                        `LDY #>${address + 1}`,
                                        `STY STACKACCESS+1`
                                    ]);
                                    break;
                                case "INC":
                                    ret.push(code.replace(captured, String(address)));
                                    break;
                                case "DEC":
                                    ret.push(code.replace(captured, String(address)));
                                    break;
                                case "LDY":
                                    if (getAddress) {
                                        // LDY &n
                                        ret.push(code.replace(captured, String(address)));
                                    } else {
                                        // LDY !add
                                        ret.push(...pushAddressOnSA);
                                        ret.push(`LDY #0`, `LDA (STACKACCESS),Y`, `TAY`);
                                    }
                                    break;
                                case "LDA":
                                    if (getAddress) {
                                        // LDA &n
                                        ret.push(code.replace(captured, String(address)));
                                    } else {
                                        // LDA !add
                                        ret.push(...pushAddressOnSA);
                                        ret.push(`LDY #0`, `LDA (STACKACCESS),Y`);
                                    }
                                    break;
                                case "STA":
                                    if (getAddress) {
                                        // STA &n
                                        ret.push(code.replace(captured, String(address)));
                                    } else {
                                        // STA !n
                                        ret.push(...pushAddressOnSA);
                                        ret.push("LDY #0", "STA (STACKACCESS),Y");
                                    }
                                    break;
                                default:
                                    logError(token.loc, `No var interpolation for this asm code '${code}' `);
                                    exit();
                            }
                        } else if (varDef.global) {
                            switch (instruction) {
                                case "ADR":
                                    ret.push(...[
                                        `LDA #<${getAsmVarName(varDef.token)}`,
                                        'STA STACKACCESS',
                                        `LDA #>${getAsmVarName(varDef.token)}`,
                                        `STA STACKACCESS+1`,
                                        "JSR PUSH16"
                                    ]);
                                    break;
                                case "INC":
                                    ret.push(`INC ${getAsmVarName(varDef.token)}`);
                                    break;
                                case "DEC":
                                    ret.push(`DEC ${getAsmVarName(varDef.token)}`);
                                    break;
                                case "LDA":
                                    ret.push(`LDA ${getAsmVarName(varDef.token)}`);
                                    break;
                                case "STA":
                                    ret.push(
                                        `LDY ${getAsmVarName(varDef.token)}`,
                                        `STY STACKACCESS`,
                                        `LDY ${getAsmVarName(varDef.token)}+1`,
                                        `STY STACKACCESS+1`,
                                        "LDY #0",
                                        "STA (STACKACCESS),Y"
                                    );
                                    break;
                                default:
                                    logError(token.loc, `No var interpolation for this asm code '${code}' `);
                                    exit();
                            }
                        } else {
                            const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, target);
                            switch (instruction) {
                                case "ADR":
                                    ret.push(...getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target));
                                    break;
                                case "INC":
                                    ret.push(...getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target));
                                    ret.push(
                                        "JSR POP16",
                                        "LDY #0",
                                        "CLC",
                                        "LDA (STACKACCESS),Y",
                                        "ADC #1",
                                        "STA (STACKACCESS),Y",
                                    );
                                    break;

                                case "DEC":
                                    ret.push(...getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target));
                                    ret.push(
                                        "JSR POP16",
                                        "LDY #0",
                                        "SEC",
                                        "LDA (STACKACCESS),Y",
                                        "SBC #1",
                                        "STA (STACKACCESS),Y",
                                    );
                                    break;

                                case "LDA":
                                    ret.push(...getAsmPutWordAddressOnTOS(varDef.internalType, token, varDef.token, offset, false, target));
                                    ret.push(
                                        "JSR POP16",
                                        "LDY #0",
                                        "LDA (STACKACCESS),Y"
                                    );
                                    break;
                                case "STA":
                                    ret.push("PHA");
                                    ret.push(...getAsmForGetWordLocalUsingOffsetAndLevel(varDef.internalType, token, varDef.token, false, offset, target));
                                    ret.push(
                                        "JSR POP16",
                                        "LDY #0",
                                        "PLA",
                                        "STA (STACKACCESS),Y"
                                    );
                                    break;
                                default:
                                    logError(token.loc, `No var interpolation for this asm code '${code}' `);
                                    exit();

                            }
                        }
                    } else if (target === "freebsd") {
                        const asmGetAddr = getAsmAddressOfWord(token, varDef, varName, target);
                        logError(token.loc, `'${token.txt}' asm in freebsd tbd`);
                        exit();
                    } else {
                        console.log(`target system '${target}' unknown`);
                        exit();
                    }

                }
                return ret;

            },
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
            generateAsm: (token, target) => {
                if (token.childs.length === 2) {
                    logError(token.loc, "error with a Word argument can only be used inside a macro at compile time");
                    exit();
                }
                const loc = `${token.loc.filename}:${token.loc.row}:${token.loc.col}`;
                const ret: Assembly = [
                    ...getAsmPrintTopOfStack("string", true, target),
                    ...getAsmPushStringLiteral(loc, target),
                    ...getAsmPrintTopOfStack("string", true, target),
                ];
                if (is6502Target(target)) {
                    ret.push("error_halt@:", "JMP error_halt@");
                } else if (target === "freebsd") {
                    ret.push("mov rax, 1", "mov rdi, 1", "syscall");
                } else {
                    console.log(`target system '${target}' unknown`);
                    exit();
                }
                return ret;
            },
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
            generateAsm: (token) => {
                logError(token.loc, "gensym can only be used inside a macro at compile time");
                exit();
            },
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
            generateAsm: _token => {
                return []
            },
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
            generateAsm: _token => {
                return []
            },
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
            generateAsm: _token => {
                return []
            },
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
            generateAsm: _token => {
                return []
            },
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
            generateAsm: _token => {
                return []
            },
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
            generateAsm: _token => {
                return []
            },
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
            generateAsm: _token => {
                return []
            },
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
            generateAsm: _token => {
                return []
            },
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
            generateAsm: _token => {
                return []
            },
            sim: (_simEnv, _token) => { }
        },

    }
    return voc;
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

function reportProgress(progress: CompileProgress) {
    if (S.hostOnProgress) S.hostOnProgress(progress);
}
function countAstNodes(token: Token): number {
    let count = 1;
    for (const child of token.childs) count += countAstNodes(child);
    return count;
}


function identifyToken(vocabulary: Vocabulary, txt: string): { type: TokenType, literalType: ValueType | undefined } | undefined {
    for (const [tokenType, instr] of Object.entries(vocabulary)) {
        if (txt === instr.txt) return { type: tokenType as TokenType, literalType: undefined };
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

function absoluteFileName(path: string): string {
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

// Synchronous on purpose: the whole parse pipeline below is sync, so a
// compilation is one straight-line computation with no promise churn in
// the hot recursion (groupFunctionToken/parseBlock run tens of thousands
// of times per program, and per-call async overhead is far higher on
// SpiderMonkey than on V8). The only real I/O is include files, read
// synchronously here; the studio's virtual filesystem is in memory.
function readFile(filename: string): string {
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
        if (sequence[i + 1]?.type === "cast_long") {
            if (magnitude > LONG_MASK) {
                logError(token.loc, `the literal ${token.txt} does not fit in a 32-bit unsigned Long (0..4294967295); negative literals are modulo notation down to -4294967295`);
                exit();
            }
        } else if (magnitude > numberMask()) {
            logError(token.loc, `the literal ${token.txt} does not fit in a ${S.targetNumberWidth}-bit unsigned Number (0..${numberMask()}); write ${token.txt} !l for a Long literal, negative literals are modulo notation down to -${numberMask()}`);
            exit();
        }
    }
}

function tokenizer(source: string, filename: string, vocabulary: Vocabulary, exemptReservedWords = false): AST {

    let index = 0;
    let tokenStart = -1;
    let colStart = -1;
    let ret: AST = [];
    let row = 1;
    let col = 1;
    let stringStart = -1;

    const isSpace = (x: string) => " \t\n\r".includes(x);
    const pushToken = (tokenText: string) => {
        const loc = { row, col: colStart, filename };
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
            const cap = numberMask() > LONG_MASK ? numberMask() : LONG_MASK;
            if (magnitude > cap) {
                logError(loc, `the literal ${tokenText} does not fit in a ${S.targetNumberWidth}-bit unsigned Number (0..${numberMask()}) nor in a 32-bit unsigned Long (0..4294967295)`);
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
        // lib/core.cazz, the system library file that
        // legitimately mentions __either. String literals
        // containing __ are not word mentions and stay legal.
        const isWordMention = token.type === "word" || token.type === "lit_word" || token.type === "set_word"
            || (token.type === "literal" && token.literalType?.[0] === "word")
            || txt.startsWith("__");
        const isExemptFile = exemptReservedWords
            || filename.endsWith("/lib/core.cazz");
        if (isWordMention && txt.startsWith("__") && !isExemptFile
            && !(token.type === "literal" && token.literalType === "string")) {
            logError(loc, `word '${txt}' starts with '__', which is reserved for compiler and macro-generated names`);
            exit();
        }
        const toPush = { type: token.type, txt, sourceTxt: tokenText, loc, internalValueType: token.literalType, childs: [] };
        ret.push(toPush);
        return toPush;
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
            if (char === "/" && index + 1 < source.length && source[index + 1] === "/") {
                while (index < source.length && source[index] !== "\n") index++;
                col = 0;
                row++;
            } else if (char === ";") {
                while (index < source.length && source[index] !== "\n") index++;
                col = 0;
                row++;
            } else if (char === ":" && index + 1 < source.length && source[index + 1] === "[") {
                const loc = { row, col, filename };
                ret.push({ type: "open_ref_brackets", txt: ":[", sourceTxt: ":[", loc, childs: [] });
                index++;
                col++;
            } else if (char === "'" && index + 1 < source.length && source[index + 1] === "[") {
                const loc = { row, col, filename };
                ret.push({ type: "open_lit_brackets", txt: "'[", sourceTxt: "'[", loc, childs: [] });
                index++;
                col++;
            } else if (char === "[") {
                const loc = { row, col, filename };
                ret.push({ type: "open_brackets", txt: "[", sourceTxt: "[", loc, childs: [] });
            } else if (char === "]") {
                if (tokenStart > -1) {
                    // space but was parsing a word
                    previousToken = currentToken;
                    currentToken = pushToken(source.substring(tokenStart, index));
                    tokenStart = -1;
                    colStart = -1;
                }
                const loc = { row, col, filename };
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
                    //do include
                    const filename = absoluteFileName(currentToken.txt);
                    const source = readFile(filename);
                    const included = tokenizer(source, filename, vocabulary);
                    ret.pop(); // pop the string
                    ret.pop(); // ... and "include"
                    ret = ret.concat(included);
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
function tokenizeProgram(source: string, filename: string, vocabulary: Vocabulary, target: string): AST {
    const program = tokenizer(source, filename, vocabulary);
    if (target !== "c64" && target !== "vcs") return program;
    const runtime = tokenizer('include "lib/runtime.cazz"', filename, vocabulary);
    return runtime.concat(program);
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

function assignTopContext(token: Token, context: Context) {
    if (isABlock(token)) return;
    token.context = context;
    for (let i = 0; i < token.childs.length; i++) {
        assignTopContext(token.childs[i], context);
    }
}

function tokenToString(token: Token): string {

    if (token.type === "group") {
        return token.childs.map(child => tokenToString(child)).join(" ");
    }
    if (isABlock(token)) {
        if (token.type === "prog") return token.childs.map(child => tokenToString(child)).join(" ");
        const prefix = token.type === "ref_block" ? ":[" : token.type === "word_block" ? "'[" : "[";
        return prefix + token.childs.map(child => tokenToString(child)).join(" ") + "]";
    } else if (token.type === "asm" && token.asmOut !== undefined && token.asmOut !== "void") {
        // The result type token was consumed into asmOut
        // at parse time: put it back in the text, so a
        // macro template materialising this token (a
        // generated naked or asm macro definition) keeps
        // its declared result type through re-tokenising.
        return "asm " + typeToStrType(token.asmOut)
            + (token.childs.length > 0 ? " " + token.childs.map(child => tokenToString(child)).join(" ") : "");
    } else if (token.childs.length > 0) {
        if (token.position === "prefix") {
            return token.sourceTxt + " " + token.childs.map(child => tokenToString(child)).join(" ");
        } else if (token.position === "infix") {
            return tokenToString(token.childs[0]) + " " + token.sourceTxt + " " + token.childs.filter((_token, index) => index > 0).map(child => tokenToString(child)).join(" ");
        } else if (token.position === "postfix") {
            return token.childs.map(child => tokenToString(child)).join(" ") + " " + token.sourceTxt;
        }
        logError(token.loc, `'${token.txt}' Cannot determine the instruction position`);
        exit();
    } else {
        if (token.type === "literal" && token.out! === "string") {
            return '"' + token.sourceTxt.substring(1, token.sourceTxt.length - 1).replaceAll('"', '\\"') + '"';
        }
        return token.sourceTxt
    }

}

function typeToStrType(type: ValueType): string {
    switch (type) {
        case "number": return "Number";
        case "byte": return "Byte";
        case "long": return "Long";
        case "string": return "String";
        case "bool": return "Bool";
        case "addr": return "Addr";
        case "void":
        case "never":
        case "record":
            console.log(`Cannot get the Type of ${type}`);
            exit();
        default:
            if (type[0] === "addr") {
                console.log(`Cannot get the Type of ${type}`);
                exit();
            }
            if (type[0] === "usertype") return type[1];
            if (type[0] === "array") return "array " + typeToStrType(type[1]);
            if (type[0] === "romarray") return "rom-array " + typeToStrType(type[1]);
            if (type[0] === "word") {
                return type[1] === "any" ? "Word any" : "Word " + typeToStrType(type[1]);
            }
    }
    console.log(`Cannot get the Type of ${humanReadableType(type)}`);
    exit();

}


function typeToDefaultValueCode(varName: String, type: ValueType): string {

    if (type === "string") return `'${varName} ""`;
    if (type === "bool") return `'${varName} false`;
    if (type === "byte") return `'${varName} 0 !<`;
    if (type === "long") return `'${varName} 0 !l`;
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
        const auxDef = "'$$ " + typeToStrType(type);
        return `${auxDef} '${varName} '$$'`;
    }
    if (type[0] === "usertype") {
        return `'${varName} new ${typeToStrType(type)} []`;
    }
    console.log(`Cannot get a default value for type '${humanReadableType(type)}'`);
    exit();
}

function getLastTokenBlock(ast: Token): Token {
    const lastChild = ast.childs.at(-1);
    if (lastChild === undefined) {
        logError(ast.loc, `Error trying to get the last child of '${ast.txt}'`);
        exit();
    }
    if (lastChild.type === "block") {
        return getLastTokenBlock(lastChild);
    }
    return ast;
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
    return {
        ...token,
        context: undefined,
        childs: token.childs.map(child => cloneTokenTree(child)),
        parent: undefined,
        sibling: undefined,
        index: undefined,
        functionSignature: undefined,
        auxSimValue: undefined,
        // A cloned foreach token is regrouped in fresh
        // contexts: keeping the original foreachInfo made
        // preprocessForeach return early, so the binder
        // synthetic definitions were never inserted into
        // the clone's body context and the body regroup
        // reported the binder unknown (findcopy carried
        // into a prin expansion).
        foreachInfo: undefined,
    };
}

function markCapturedTokens(token: Token, expansionId: number) {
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
    };
    token.childs.forEach(child => markCapturedTokens(child, expansionId));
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
    } else if (token.type === "word_block" || token.type === "group") {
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
function registerDefinitionAliasPlaceholders(astProgram: Token) {
    if (S.definitionAliasRegistry.size === 0) return;
    const rootContext = astProgram.context!;
    const levelContexts = new Map<number, Context>([[0, rootContext]]);
    const collectLevels = (token: Token) => {
        if (token.context !== undefined && !levelContexts.has(token.context.level)) {
            levelContexts.set(token.context.level, token.context);
        }
        token.childs.forEach(collectLevels);
    };
    astProgram.childs.forEach(collectLevels);
    for (const [alias, info] of S.definitionAliasRegistry) {
        const ctx = levelContexts.get(info.ownerContext.level) ?? rootContext;
        if (ctx.varsDefinition[alias] === undefined) {
            ctx.varsDefinition[alias] = info.ownerContext.varsDefinition[info.originalName];
            let aliases = S.contextAliasNames.get(ctx);
            if (aliases === undefined) {
                aliases = new Set();
                S.contextAliasNames.set(ctx, aliases);
            }
            aliases.add(alias);
        }
    }
}

function buildExpansionClonePlan(template: Token): ExpansionClonePlan {
    const tokens: Token[] = [];
    const childIndices: number[][] = [];
    const tokenContextIndex: number[] = [];
    const contexts: Context[] = [];
    const contextIndex = new Map<Context, number>();
    const tokenIndex = new Map<Token, number>();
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
    const walk = (token: Token): number => {
        const index = tokens.length;
        tokens.push(token);
        tokenIndex.set(token, index);
        childIndices.push([]);
        tokenContextIndex.push(indexContext(token.context));
        childIndices[index] = token.childs.map(walk);
        return index;
    };
    walk(template);
    // Ancestor contexts not carried by any token.
    for (let i = 0; i < contexts.length; i++) {
        indexContext(contexts[i].parent);
    }
    return {
        tokens,
        childIndices,
        tokenContextIndex,
        contexts,
        contextParentIndex: contexts.map(c => indexContext(c.parent)),
        contextElementIndex: contexts.map(c =>
            c.element === undefined ? -1 : tokenIndex.get(c.element) ?? -1),
    };
}
function cloneExpansionProgram(node: ExpansionScopeNode, loc: Location): Token {
    const plan = node.clonePlan!;
    const contexts: Context[] = plan.contexts.map(context => ({
        parent: undefined,
        element: undefined,
        varsDefinition: { ...context.varsDefinition },
        level: context.level,
    }));
    for (let i = 0; i < contexts.length; i++) {
        const parentIndex = plan.contextParentIndex[i];
        if (parentIndex >= 0) contexts[i].parent = contexts[parentIndex];
        const aliases = S.contextAliasNames.get(plan.contexts[i]);
        if (aliases !== undefined) S.contextAliasNames.set(contexts[i], new Set(aliases));
    }
    const tokens: Token[] = plan.tokens.map(token => ({
        ...token,
        childs: [],
        parent: undefined,
        sibling: undefined,
        index: undefined,
        auxSimValue: undefined,
    }));
    for (let i = 0; i < tokens.length; i++) {
        tokens[i].childs = plan.childIndices[i].map(j => tokens[j]);
        const contextIndex = plan.tokenContextIndex[i];
        tokens[i].context = contextIndex >= 0 ? contexts[contextIndex] : undefined;
        if (tokens[i].expansionLevelBlock) tokens[i].loc = loc;
    }
    for (let i = 0; i < contexts.length; i++) {
        const elementIndex = plan.contextElementIndex[i];
        if (elementIndex >= 0) contexts[i].element = tokens[elementIndex];
    }
    tokens[0].loc = loc;
    return tokens[0];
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
// Intermediate scope nodes get no template until an
// expansion actually asks for that exact scope (leaving a
// block returns to a checkpoint node, which then builds from
// its own nearest templated ancestor). Context levels become
// nested blocks, as the old serialized form did with
// brackets: a container's trailing expansionLevelBlock holds
// the next level, and definitions are inserted before it.
function buildExpansionScopeTemplate(
    node: ExpansionScopeNode,
    completeCode: AST,
    vocabulary: Vocabulary,
    loc: Location,
): Token {
    if (node.template !== undefined) return node.template;
    if (node.parent === undefined) {
        const rootContext = createNewContext(undefined);
        const astProgram: Token = {
            type: "prog", txt: "[PROG]", sourceTxt: "[PROG]", loc,
            internalValueType: "void", ins: [], position: "prefix", priority: 0,
            childs: [], context: rootContext,
        } as Token;
        typeCheckBlock(astProgram);
        node.template = astProgram;
        node.clonePlan = buildExpansionClonePlan(astProgram);
        return astProgram;
    }
    // Nearest ancestor with a template (the root always
    // builds immediately, so this terminates).
    let ancestor = node.parent;
    let ancestorDepth = completeCode.length - 1;
    while (ancestor.template === undefined && ancestor.parent !== undefined) {
        ancestor = ancestor.parent;
        ancestorDepth--;
    }
    buildExpansionScopeTemplate(
        ancestor, completeCode.slice(0, ancestorDepth), vocabulary, loc);
    const astProgram = cloneExpansionProgram(ancestor, loc);

    // Appending an overload pushes a signature into the
    // shared function spec it finds; clone the function
    // specs in the existing containers first so new
    // signatures do not leak into the ancestor scope's
    // template, where the overloads are not in scope yet.
    // (A macro expansion inside an appended definition could
    // also define an overload; cloning the container specs
    // covers that too. Containers created during the batch
    // start empty, and specs created during the batch belong
    // to this template already.)
    const cloneFunctionSpecs = (container: Token) => {
        const vars = container.context!.varsDefinition;
        for (const [name, spec] of Object.entries(vars)) {
            if (spec.type === "function") {
                vars[name] = { ...spec, signatures: [...spec.signatures] };
            }
        }
    };
    cloneFunctionSpecs(astProgram);
    {
        let container = astProgram;
        while (container.childs.at(-1)?.expansionLevelBlock) {
            container = container.childs.at(-1)!;
            cloneFunctionSpecs(container);
        }
    }

    const touchedContainers = new Set<Token>([astProgram]);
    let aliasRegistrySize = -1;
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
        const flattened = flattenTokens([cloneTokenTree(definition)]);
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
        groupByExpectedArityOutZero(flattened, vocabulary, completeCode.slice(0, i), true);
        const insertAt = container.childs.at(-1)?.expansionLevelBlock
            ? container.childs.length - 1
            : container.childs.length;
        container.childs.splice(insertAt, 0, ...flattened);
    }
    // Deepest container first: a container's type is its
    // last child's, and the nested level block is that child.
    for (const container of [...touchedContainers]
        .sort((a, b) => (b.context?.level ?? 0) - (a.context?.level ?? 0))) {
        typeCheckBlock(container);
    }
    node.template = astProgram;
    node.clonePlan = buildExpansionClonePlan(astProgram);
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
            };
            env.set(name, binding);
            renameToken(token, binding.renamed!);
            return binding;
        }
        const binding: TemplateBinding = { renamed: undefined, seq };
        env.set(name, binding);
        return binding;
    };
    // Free template references (phase 3): template word /
    // set_word tokens with no template binder in scope and
    // not inside quoted code. doMacro resolves them in the
    // macro definition context.
    const freeReferences: Token[] = [];
    const renameReference = (env: Map<string, TemplateBinding>, token: Token, inWordBlock: boolean) => {
        if (!isTemplate(token)) return;
        const binding = env.get(token.txt);
        if (binding?.renamed !== undefined) {
            renameToken(token, binding.renamed);
        } else if (binding === undefined && !inWordBlock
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
            // Field names after -> / ->: are not variables.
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

function doMacro(vocabulary: Vocabulary, sequence: AST, macroCall: Token): AST {

    // filter definitions and struct
    //const completeCode = sequence.filter(token => token.type === "lit_word" || token.type === "struct");
    // Assignments are runtime statements, not definitions:
    // carrying a set_word into the expansion program made
    // the simulator execute it there, where an alias target
    // (__d1_counter from an earlier macro expansion) has no
    // variable slot. A macro expansion needs the names and
    // types in scope, not the runtime stores between them;
    // a parameter assigned in the body still gets its
    // default declaration below.
    const completeCode = sequence.filter(token => token.type === "lit_word" || token.type === "struct");

    // A variable definition carried into the expansion
    // program is executed by the simulator there. That is
    // fine for a pure initializer, but an initializer that
    // calls an asm macro or a naked routine has no simulator
    // body to run: 'i heap_start inside dump_heap made every
    // later macro expansion in that body (prin, now a core
    // macro) die with a stack underflow in the expansion
    // program. Such a definition only needs its name and
    // type in scope for the expansion, exactly like a
    // parameter, so it becomes a default declaration.
    // A bare word captured by a Word parameter is quoted
    // data: the macro splices the name, it does not read
    // the value. But the definition is carried into the
    // expansion program and, being referenced by the
    // capture, kept and executed there: prin pts ran the
    // user function that built pts at expansion time, in
    // a scope where its locals have no slots, and died.
    // For exactly those definitions, when the initializer
    // calls a user function, name and type in scope are
    // enough, as with the asm-dependent case below.
    const capturedNames = new Set<string>();
    const macroDef = getWordDefinition(macroCall.context, macroCall.txt);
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
    const callsUserFunction = (token: Token): boolean => {
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function" && !def.isMacro) return true;
        }
        return token.childs.some(callsUserFunction);
    };
    const asmDependent = (token: Token): boolean => {
        if (token.type === "asm") return true;
        if (token.type === "word") {
            const def = getWordDefinition(token.context, token.txt);
            if (def?.type === "function"
                && (def.naked || def.signatures.some(sig => sig.asmMacro))) return true;
        }
        return token.childs.some(asmDependent);
    };
    for (let i = 0; i < completeCode.length; i++) {
        const token = completeCode[i];
        if (token.type !== "lit_word" || isParameter(token)
            || token.childs[0]?.type === "ref_block"
            || token.childs[0] === undefined
            || !(asmDependent(token.childs[0])
                || (capturedNames.has(token.txt)
                    && callsUserFunction(token.childs[0])))) continue;
        let defaultDefinition = S.parameterDefaultCache.get(token);
        if (defaultDefinition === undefined) {
            const childType = getReturnTypeOfAWord(token.childs[0]);
            const type = childType !== undefined && childType !== "void"
                ? childType : token.out;
            const declareCode = type === "addr"
                ? `'${token.txt} 0`
                : typeToDefaultValueCode(token.txt, type!);
            const tokens = tokenizer(declareCode, token.loc.filename, vocabulary);
            tokens.forEach(t => t.loc = token.loc);
            const definition = groupSequence(token.loc.filename, tokens, vocabulary,
                token.context ? createNewContext(token.context) : undefined);
            groupByExpectedArityOutZero(definition.childs, vocabulary, [], false);
            definition.childs[0].context = token.context;
            defaultDefinition = definition.childs[0];
            S.parameterDefaultCache.set(token, defaultDefinition);
        }
        completeCode[i] = defaultDefinition;
    }

    // parameters substitutions
    // A parameter whose name is already defined by an earlier
    // definition in the expansion program (e.g. a function
    // parameter shadowing a global) gets no default declaration:
    // emitting one would be a redefinition error, and the
    // default value is irrelevant because captured/quoted
    // arguments are not executed in the expansion program.
    // A set_word is not a definition, though: it assigns to a
    // variable declared elsewhere, so it must not suppress the
    // parameter's default declaration. Counting it did exactly
    // that, and the assignment carried into the expansion
    // program then referenced a name that was never declared
    // there (Life: parameter assigned, then a comparison macro).
    const definedNames = new Set(
        completeCode
            .filter(token => !isParameter(token) && token.type !== "set_word")
            .map(token => token.txt)
    );
    for (let i = completeCode.length - 1; i >= 0; i--) {
        const token = completeCode[i];
        if (isParameter(token)) {
            if (definedNames.has(token.txt)) {
                completeCode.splice(i, 1);
                continue;
            }
            definedNames.add(token.txt);
            let defaultDefinition = S.parameterDefaultCache.get(token);
            if (defaultDefinition === undefined) {
                const declareCode = typeToDefaultValueCode(token.txt, getReturnTypeOfAWord(token.childs[0]));
                const tokens = tokenizer(declareCode, token.loc.filename, vocabulary);
                tokens.forEach(t => t.loc = token.loc);
                // Group the default declaration in a child of the
                // parameter's context: a default that names a user
                // type ('arr array 0 Point) must resolve that type
                // where the parameter was declared, or any macro
                // in the function body fails with unknown word
                // 'Point'. The child context keeps the synthetic
                // definition out of the parameter's own context.
                let definition = groupSequence(token.loc.filename, tokens, vocabulary,
                    token.context ? createNewContext(token.context) : undefined);
                groupByExpectedArityOutZero(definition.childs, vocabulary, [], false);
                definition.childs[0].context = token.context;
                defaultDefinition = definition.childs[0];
                S.parameterDefaultCache.set(token, defaultDefinition);
            }
            completeCode[i] = defaultDefinition;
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
    reportProgress({ phase: "parsing", macrosExpanded: S.macroExpansionIndex });
    const scopeNode = expansionScopeNodeFor(completeCode);
    const astProgram = buildExpansionScopeTemplate(scopeNode, completeCode, vocabulary, macroCall.loc);
    astProgram.loc = macroCall.loc;
    registerDefinitionAliasPlaceholders(astProgram);

    // Captured/quoted arguments and word literals passed by the
    // caller carry source provenance into the expansion, so
    // error can point at the exact captured token.
    macroCall.childs.forEach(child => {
        if (child.type === "word_block") child.childs.forEach(element => markCapturedTokens(element, expansionId));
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
        if (child.type === "word_block") assignExpansionContexts(child, block.context!);
    });
    typeCheck(newCall, vocabulary);
    // Run on the shared template, restoring it afterwards:
    // the call append, unused-definition removal, link
    // building and simulator caches must not leak into the
    // next expansion with this scope.
    const snapshot = snapshotExpansionProgram(astProgram);
    let returnedWords: MacroExpansionWord[];
    try {
        block.childs.push(newCall);
        checkForUnusedCode(astProgram);

        if (verboseLogging()) {
            console.log("------------------------");
            console.log(tokenToString(astProgram));
        }

        buildLinks(astProgram, undefined);
        returnedWords = sim(vocabulary, astProgram, true, undefined, false, false, true, expansionId, macroCall.loc);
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
        restoreExpansionProgram(snapshot);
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
    for (const word of returnedWords) {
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
        tokens.push({
            type: "group", txt: childs.map(t => t.txt).join(" "),
            sourceTxt: childs.map(t => t.sourceTxt).join(" "),
            loc: childs[0].loc, position: "prefix", priority: 150,
            ins: [], expectedArity: 0, childs,
            metadata: { ...childs[0].metadata!, groupId },
        } as Token);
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
            const candidates = sequence.filter(token =>
                token.type === "lit_word" && token.txt === macroCall.txt
                && token.childs[0]?.type === "ref_block");
            definitionContext = candidates.at(-1)?.context ?? macroCall.context;
        }
        for (const token of freeReferences) {
            const name = token.txt;
            if (name.startsWith("__")) continue;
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
                ownerContext.varsDefinition[alias] = ownerContext.varsDefinition[name];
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
    const ast = groupSequence(macroCall.loc.filename, tokens, vocabulary, macroCall.context);
    // The expansion tokens were re-tokenised from text, so
    // the parse-time asm/naked marks are gone: re-derive
    // them on the grouped expansion, exactly as parse()
    // does on the source. This is what lets a macro
    // generate a whole naked definition (or an asm macro
    // or gotoxy-form definition) that reaches
    // registration in the same shape as a written one.
    prepareAsmClauses(ast);
    return ast.childs;
}

function flattenTokens(tokens: AST): AST {
    const ret: AST = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token === undefined) continue;
        const childs = token.childs;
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
        if (token.type === "block" || token.type === "ref_block" || token.type === "prog" || token.type === "array_block" || token.type === "word_block" || token.type === "record") {
            token.childs = flattenTokens(token.childs);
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

function changeMacroTokensBasedBySign(functionCall: Token, funcDef: VarDefinitionFunction): FunctionSignature {

    const signature = findSuitableSignature(functionCall.childs, funcDef.signatures);
    if (signature === undefined) {
        const strSignatures = funcDef.signatures.map(
            signature => "    " + functionCall.txt + "(" + signature.ins.map(type => humanReadableType(type)).join(", ") + ")"
        ).join("\n");

        const actualSignature = functionCall.txt + "(" + functionCall.childs.map(child => humanReadableType(getReturnTypeOfAWord(child))).join(", ") + ")";
        logError(functionCall.loc, `the word '${functionCall.txt}' expects one of the following signatures:\n${strSignatures}\nbut it was given:\n    ${actualSignature}`);
        exit();
    }

    const currentParameters = signature.ins;

    // modify any word in literal and any block in word block
    for (let i = 0; i < currentParameters.length; i++) {
        const currentSignatureType = currentParameters[i];
        const child = functionCall.childs[i];
        const childOuputType = getReturnTypeOfAWord(child);

        if (currentSignatureType instanceof Array) {
            const [sign1, sign2] = currentSignatureType;
            if (sign1 === "array" && sign2 instanceof Array && sign2[0] === "word" && sign2[1] !== "any"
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
                        // g 3 + 4 doubled the wrong sum).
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
                            out: ["array", ["word", "any"]],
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
    reportProgress({ phase: "parsing", macrosExpanded: S.macroExpansionIndex });
    return asmToken;
}

function groupFunctionToken(ast: AST, index: number, vocabulary: Vocabulary, sequence: AST): ReturnGroupFunctionToken {
    const functionElement = ast[index];
    if (functionElement.type === "word") {
        const funcDef = getWordDefinition(functionElement.context, functionElement.txt);
        if (funcDef?.type === "function") {
            functionElement.position = funcDef.position;
        }
    }
    let functionPosition = getInstructionPosition(functionElement);

    // asm arity is defined in the word block that follows
    if (functionElement.type === "asm") {
        if (functionElement.asmIns === undefined && ast[index + 1].type === "literal" && ast[index + 1].out === "string") {
            functionElement.ins = ["string"];
            functionElement.expectedArity = 1;
            functionElement.out = functionElement.asmOut ?? "void";
            functionElement.expectedArityOut = functionElement.out === "void" ? 0 : 1;
        } else {
            const { ins, out } = getAsmSignature(ast[index + 1], functionElement);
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
    // NB. function element could already have childs ( from one-word macro substitution )

    const arityNeeded = arity - currentNumOfChilds;

    if (functionPosition === "infix") {
        // p1 <op> p2 p3 ... pn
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
            const lastChild = childs.at(-1);
            if (lastChild === undefined) {
                logError(functionElement.loc, `cannot find childs of '${functionElement.txt}'`);
                exit();
            }

            const lastParameterArity = getArity(lastChild, vocabulary);
            if (lastParameterArity > 0 && lastChild.childs.length !== lastParameterArity) {
                const ret = groupFunctionToken(ast, index + arity - 1, vocabulary, sequence);
                if (ret.macroExpansion) return ret;
            }
            if (arityNeeded !== childs.length) {
                logError(functionElement.loc, `the operator ${functionElement.txt} expects ${arity} parameters, but got ${currentNumOfChilds}!`);
                exit();
            }
        }
    } else if (functionPosition === "postfix") {
        if (arityNeeded > 0) {
            if (index === 0) {
                logError(functionElement.loc, `postfix operator '${humanReadableFunction(functionElement)}' does not have a left parameters`);
                exit();
            }
            //childs = [ast[index - 1]];
            childs = ast.slice(index - arityNeeded, index)
            startPos = index - arityNeeded;

            if (childs.length !== arityNeeded) {
                logError(functionElement.loc, `the word ${humanReadableFunction(functionElement)} expects ${arityNeeded} parameters, but got only ${childs.length}!`);
                dumpAst(functionElement);
                exit();
            }

        }

    } else {
        childs = ast.slice(index + 1, index + 1 + arityNeeded);
        if (arityNeeded > 0) {
            const lastChild = childs.at(-1);
            if (lastChild === undefined) {
                logError(functionElement.loc, `cannot find childs of '${functionElement.txt}'`);
                exit();
            }
            const lastParameterArity = getArity(lastChild, vocabulary);
            if (lastParameterArity > 0 && lastChild.childs.length !== lastParameterArity) {
                const ret = groupFunctionToken(ast, index + arity, vocabulary, sequence);
                if (ret.macroExpansion) return ret;
                childs = ast.slice(index + 1, index + 1 + arityNeeded);
            }
        }

        if (childs.length !== arityNeeded) {
            logError(functionElement.loc, `the word ${humanReadableFunction(functionElement)} expects ${arity} parameters, but got only ${childs.length}!`);
            dumpAst(functionElement);
            exit();
        }

        startPos = index;
    }

    functionElement.childs = functionElement.childs.concat(childs);

    // old macro call was here!
    if (functionElement.type === "word") {
        const wordDef = getWordDefinition(functionElement.context, functionElement.txt);
        if (wordDef?.type === "function" && wordDef.isMacro) {

            const signature = changeMacroTokensBasedBySign(functionElement, wordDef);

            const tokensExpanded = signature.asmMacro
                ? [expandAsmMacro(vocabulary, functionElement, signature)]
                : doMacro(vocabulary, sequence, functionElement);
            ast.splice(startPos, childs.length + 1, ...tokensExpanded);
            return {
                macroExpansion: true,
                result: ast
            }
        }
    }

    ast.splice(startPos, childs.length + 1, functionElement);
    if (functionElement.type !== "word_block") {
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

    optimize(functionElement);

    if (functionElement.type === "lit_word") {
        setWordDefinition(functionElement);
    } else if (functionElement.type === "struct") {
        setStructDefinition(functionElement);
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

function getReturnValueByBlock(block: Token): ValueType {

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

function getReturnValueByGroup(group: Token): ValueType {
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

function typeCheckGroup(group: Token) {
    group.ins = [];
    group.expectedArity = 0;
    group.out = getReturnValueByGroup(group);
    group.expectedArityOut = group.out === "void" ? 0 : 1;
}

function typeCheckBlock(block: Token) {

    if (block.type !== "block" && block.type !== "ref_block" && block.type !== "prog"
        && block.type !== "record" && block.type !== "word_block") {
        logError(block.loc, `the token '${block.txt}' is not a BLOCK or REF_BLOCK or PROG!`);
        exit();
    }

    // let's search for something like ['x Number 'y Number] where Number accepts a value but does not have child
    // this will become a function
    const ins = getParametersRequestedByBlock(block);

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
function foldToLiteral(token: Token, txt: string, outType: ValueType, sourceTxt: string = txt) {
    token.type = "literal";
    token.txt = txt;
    // A folded Long literal materialises as its !l form,
    // so re-tokenising it (macro template, C2 clone) keeps
    // the Long type past the Number range.
    token.sourceTxt = outType === "long" && sourceTxt === txt ? txt + " !l" : sourceTxt;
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
// macro splice puts around a captured expression: after a
// comparison macro expands, __lt sees [{65535}] __lt [{1}],
// and the fold must still see the literals inside.
function literalOperand(token: Token): Token | undefined {
    if (token.type === "group" && token.childs.length === 1) {
        return literalOperand(token.childs[0]);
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

function combinedLiteral(template: Token, value: bigint, outType: ValueType): Token {
    const literal = literalOperand(template) ?? template;
    return {
        ...literal,
        type: "literal",
        txt: String(value),
        sourceTxt: outType === "long" ? String(value) + " !l" : String(value),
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
    const cast = kept.out === "byte" && token.out === "number" ? ["cast_number", "!n"] as const
        : (kept.out === "byte" || kept.out === "number") && token.out === "long" ? ["cast_long", "!l"] as const
        : undefined;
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
                const dividend = outType === "long" ? a & LONG_MASK : a;
                const divisor = outType === "long" ? b & LONG_MASK : b;
                let result: bigint;
                switch (token.type) {
                    case "plus": result = a + b; break;
                    case "minus": result = a - b; break;
                    case "mult": result = a * b; break;
                    // Division by zero folds to the defined
                    // value: quotient all ones, remainder the
                    // dividend, exactly like the runtime.
                    case "div": result = divisor === 0n ? mask : dividend / divisor; break;
                    case "mod": result = divisor === 0n ? dividend : dividend % divisor; break;
                }
                foldToLiteral(token, String(result & mask), outType);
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
                    foldToLiteral(token, String(mask), outType);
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
                    case "shr": result = b >= width ? 0n : a >> b; break;
                }
                foldToLiteral(token, String(result & mask), outType);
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
                    foldToLiteral(token, String(mask), outType);
                }
            }
            break;
        }
        case "bnot": {
            const a = numericLiteralValue(token.childs[0]);
            if (a !== undefined) {
                const outType = isNumericType(token.out) ? token.out! : "number";
                foldToLiteral(token, String((~a) & maskForType(outType)), outType);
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
            const eitherLong = unwrapGroup(token.childs[0]).out === "long"
                || unwrapGroup(token.childs[1]).out === "long";
            const a = eitherLong ? rawA & LONG_MASK : rawA;
            const b = eitherLong ? rawB & LONG_MASK : rawB;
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
                foldToLiteral(token, String((1n - value) & maskForType(outType)), outType);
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
        case "cast_byte": {
            const boolValue = boolLiteralValue(token.childs[0]);
            if (boolValue !== undefined) {
                foldToLiteral(token, boolValue ? "1" : "0", "byte");
                break;
            }
            const value = numericLiteralValue(token.childs[0]);
            if (value === undefined) break;
            foldToLiteral(token, String(value & 255n), "byte",
                token.childs[0].sourceTxt + " !<");
            break;
        }
        case "cast_number": {
            const value = numericLiteralValue(token.childs[0]);
            if (value === undefined) break;
            foldToLiteral(token, String(value & numberMask()), "number",
                token.childs[0].sourceTxt + " !n");
            break;
        }
        case "cast_long": {
            const boolValue = boolLiteralValue(token.childs[0]);
            if (boolValue !== undefined) {
                foldToLiteral(token, boolValue ? "1" : "0", "long");
                break;
            }
            // A literal child keeps its exact magnitude:
            // 70000 !l is 70000, not 70000 modulo the
            // Number width. The flat-sequence validator
            // already bounded it to the Long range.
            const literal = literalOperand(token.childs[0]);
            const value = literal !== undefined
                && /^-?\d+$|^0x[0-9a-fA-F]+$|^0b[01]+$/.test(literal.txt)
                ? parseLiteralBigInt(literal.txt)
                : numericLiteralValue(token.childs[0]);
            if (value === undefined) break;
            foldToLiteral(token, String(value & LONG_MASK), "long",
                token.childs[0].sourceTxt + " !l");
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
    return areTypesEqual(signatureType, actualParameter);
}


function getTokenByName(name: string, tokens: Token[]): Token | undefined {
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i].txt === name) return tokens[i];
    }
    return undefined;
}

function typeCheck(token: Token, vocabulary: Vocabulary) {

    // A simBody group was typechecked at registration, in
    // the definition context where the naked name resolves
    // for recursion. A clone regrouped in a macro expansion
    // program is typechecked before that name registers
    // there, so recursing into it reported the recursive
    // call unknown (fact carried into a print expansion).
    if (token.simBody) return;

    // if some of the childs has no childs we shuld typecheck them because
    // they could be a function with lower priority not grouped and checked yet
    if (token.type !== "word_block"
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
        const structDef = getWordDefinition(token.context, childName.txt);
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
                    if (varDefElements[j].def.out === "byte" &&
                        adaptLiteralToByte(child.childs[0], `the byte field '${child.txt}'`)) {
                        child.ins = ["byte"];
                        const recordVarDef = childRecord.context.varsDefinition[child.txt];
                        if (recordVarDef?.type === "value") {
                            recordVarDef.out = "byte";
                            recordVarDef.internalType = "byte";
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

// The definition spec behind a lit_word definition token, when
// it is a naked asm function. Undefined for anything else,
// including a definition not registered yet.
function nakedDefinitionOf(token: Token): VarDefinitionFunction | undefined {
    if (token.type !== "lit_word") return undefined;
    const def = getWordDefinition(token.context, token.txt);
    return def?.type === "function" && def.naked ? def : undefined;
}

// The single asm token of a naked definition body, validated
// by setFunctionDefinition when the definition was registered.
function nakedAsmToken(definitionToken: Token): Token {
    const refBlock = definitionToken.childs[0];
    return refBlock.childs.find(child => child.type === "asm")!;
}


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
            if (asmOut === "byte" && t.childs[0] !== undefined) {
                adaptLiteralToByte(t.childs[0], `the sim body of '${functionName}'`);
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

    if (asmOut === "byte" && tokens.length > 0) {
        adaptLiteralToByte(tokens[tokens.length - 1], `the sim body of '${functionName}'`);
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
        const isWordCapture = (t: ValueType) => t instanceof Array
            && (t[0] === "word" || (t[0] === "array" && t[1] instanceof Array && t[1][0] === "word"));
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
    const outType = asmMacroOut ?? nakedOut ?? getReturnValueByBlock(refBlock);
    const isMacro = asmMacroOut !== undefined
        || (!naked && (outType?.[0] === "word" || (outType?.[0] === "array" && outType?.[1][0] === "word")));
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

    const presentDefinition = getFunctionDefinition(token);
    if (presentDefinition !== undefined && (naked || presentDefinition.naked)) {
        logError(token.loc, `naked function '${functionName}' cannot be overloaded or redefined`);
        exit();
    }
    if (presentDefinition !== undefined && asmMacroOut !== undefined && !presentDefinition.isMacro) {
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
        ? ins.findIndex(t => t instanceof Array
            && (t[0] === "word"
                || (t[0] === "array" && t[1] instanceof Array && t[1][0] === "word")))
        : -1;
    const signatureToStore: FunctionSignature = {
        index: 0,
        ins,
        out: outType,
        token,
        address: -1,
        asmMacro: asmMacroOut !== undefined,
        inlineDirective,
        wordParam: wordParamIndex >= 0
            ? {
                name: refBlock.childs.filter(isParameter)[wordParamIndex]?.txt ?? "?",
                type: ins[wordParamIndex],
            }
            : undefined,
    };

    if (presentDefinition !== undefined) {
        signatureToStore.index = presentDefinition.signatures.length;
        presentDefinition.signatures.push(signatureToStore);
    } else {
        token.context.varsDefinition[functionName] = {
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
        const varDef = getWordDefinition(token.context, token.txt);
        if (varDef !== undefined) {
            if (varDef.type === "function" || varDef.token.context === token.context) {
                const structName = enclosingStructName(token);
                if (structName !== undefined && varDef.type === "value" && varDef.token.context === token.context) {
                    logError(token.loc, `duplicate field '${token.txt}' in struct '${structName}'`);
                } else {
                    logError(token.loc, `Can't redefine the word '${token.txt}'`);
                }
                exit();
            }
            // else {
            //     logError(token.loc, `Can't overshadow the word '${token.txt}'`);
            // }
        }

        token.context.varsDefinition[token.txt] = {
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
    for (const [name, varDef] of Object.entries(block.context.varsDefinition)) {
        if (isDefinitionAlias(block.context, name)) continue;
        if (varDef.type !== "function") {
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
    token.context.varsDefinition[name] = structDef;
    refreshDefinitionAliases(token.context, name);
    if (verboseLogging()) console.log("created struct word " + name);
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

            const group = groupFunctionToken(ast, j, vocabulary, sequence);
            if (group.macroExpansion) {
                return {
                    macroExpansion: true,
                    result: group.result
                }
            }

            if (j > 0 && ast[j - 1] === group.result) j = j - 1;
            //if (tokenPosition !== "prefix") j = j - 1; // we already take as child the token before this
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
    if (token.type === "word") {
        const varDef = getWordDefinition(token.context, token.txt);
        if (varDef === undefined) {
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
            return { ins: varDef.arity, out: varDef.arityOut };
        } else {
            return { ins: 0, out: varDef.out === "void" ? 0 : 1 };
        }
    }

    // asm arity is defined in the word block that follows;
    // in a naked definition body the asm takes only its
    // code array, the parameters being classic declarations.
    if (token.type === "asm") {
        const { ins, out } = getAsmSignature(sequence[1], token);
        if (token.nakedBody) return { ins: 1, out: out === "void" ? 0 : 1 };
        return { ins: ins.length, out: out === "void" ? 0 : 1 };
    }

    if (token.type === "ref_block" || token.type === "block" ||
        token.type === "record" || token.type === "word_block") {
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
    return { ins: token.expectedArity, out: token.expectedArityOut };
}

function getTokensRecur(token: Token, pred: (token: Token) => boolean): Token[] {
    const wordUsed = token.childs.filter(pred);
    //const wordUsedByChild = token.childs.filter(child => child.type === "block").map(child => getTokensRecur(child, pred));
    const wordUsedByChild = token.childs.map(child => getTokensRecur(child, pred));
    return wordUsed.concat(wordUsedByChild.flat());
}

function getTokensByTypeRecur(token: Token, type: TokenType): Token[] {
    return getTokensRecur(token, (token: Token) => token.type === type);

    // const wordUsed = token.childs.filter(child => child.type === type);
    // const wordUsedByChild = token.childs.filter(child => child.type === "block").map(child => getTokensByTypeRecur(child, type));
    // return wordUsed.concat(wordUsedByChild.flat());
}

function getWordUsedButNotDefinedInABlock(token: Token): string[] {
    if (token.type === "word_block") return [];

    const wordsUsed = getTokensRecur(token, (token) => token.type === "word" || token.type === "set_word").map(token => token.txt);

    const wordsDefined = getTokensByTypeRecur(token, "lit_word").map(token => token.txt);
    const wordsUsedButNotDefined = wordsUsed.filter(x => !wordsDefined.includes(x));
    const freeWords = wordsUsedButNotDefined.filter(name => getWordDefinition(token.context, name) === undefined);
    return freeWords;
}

function groupByExpectedArityOutZero(sequence: AST, vocabulary: Vocabulary, definitions: AST, doTypeCheck: boolean) {
    let childLeft = 0;
    let lastPointer = 0;
    let startingNewSequence = true;
    const currentDefinitions: AST = [];
    for (let j = 0; j < sequence.length; j++) {
        let token = sequence[j];

        if (token.type === "word") {
            const wordDef = getWordDefinition(token.context, token.txt);

            // preprocess macro with no params
            if (wordDef?.type === "function" && wordDef.isMacro && wordDef.arity === 0) {
                const signature = findSuitableSignature([], wordDef.signatures);
                const tokensExpanded = signature?.asmMacro
                    ? flattenTokens([expandAsmMacro(vocabulary, token, signature)])
                    : doMacro(vocabulary, definitions.concat(currentDefinitions), token);
                // groupByExpectedArityOutZero(tokensExpanded, vocabulary, sequence, true);
                sequence.splice(j, 1, ...tokensExpanded);
                token = sequence[j];
                j--;
                continue;
            }

        }


        if (token.type === "group" && !token.simBody) {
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
            groupByExpectedArityOutZero(token.childs, vocabulary, definitions.concat(currentDefinitions), doTypeCheck);
            typeCheckGroup(token);
            currentDefinitions.push(...token.childs);
        }

        token.position = getTokenPosition(sequence.slice(j));
        const startingIndex = token.position === "prefix" ? j : token.position === "infix" ? j - 1 : j - (token.expectedArity ?? 0);

        // preprocess token
        changeTokenTypeOnContext(vocabulary, token, sequence.slice(startingIndex));
        let { ins, out } = getInsOutArity(sequence.slice(j));
        token = sequence[j];

        if (token.type === "ref_block" || token.type === "block" || token.type === "record") {
            const childs = token.childs;
            groupByExpectedArityOutZero(childs, vocabulary, definitions.concat(currentDefinitions), doTypeCheck);
            typeCheckBlock(token);
        }
        if (token.type === "array_block") {
            const childs = token.childs;
            groupByExpectedArityOutZero(childs, vocabulary, definitions.concat(currentDefinitions), doTypeCheck);
            typeCheckArrayBlock(token);
        }
        if (token.type === "either") out = (childLeft > 0 ? 1 : 0);
        // error returns never: it counts as a value only where
        // a value is expected, as a statement it produces none.
        if (token.type === "error") out = (childLeft > 0 ? 1 : 0);

        if (childLeft > 0 && out === 0) {
            logError(token.loc, `expected a value but '${token.txt}' returns 'void'`);
            exit();
        }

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

            }
            // if there is one more token that give one result on the stack before the end
            // this could be part of current sequence as return value of the block
            if (j === sequence.length - 2) {
                const nextToken = sequence[j + 1];
                if (nextToken.type === "ref_block" || nextToken.type === "block" ||
                    nextToken.type === "record" || nextToken.type === "word_block" || nextToken.type === "word") {

                    const freeWords = nextToken.type === "word" ? [nextToken.txt] : getWordUsedButNotDefinedInABlock(nextToken);
                    const currentlyDefinedWords = sequence.slice(lastPointer, j + 1)
                        .filter(token => token.type === "lit_word" || (token.type === "literal" && token.internalValueType?.[0] === "word"))
                        .map(token => token.txt);
                    const wordsInBlockDefinedCurrently = freeWords.filter(x => currentlyDefinedWords.includes(x));

                    // If there are words in the block that are defined in the current sequence
                    // we must parse it before the block.
                    // If there are not such words we can grab the last item in the sequence as child
                    if (wordsInBlockDefinedCurrently.length === 0) {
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
                    const parseResult = parseBlock(toParse, vocabulary, definitions.concat(currentDefinitions), doTypeCheck);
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

function createLiteralFromToken(token: Token, valueType: ValueType | undefined) {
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

function createNewContext(parent: Context | undefined): Context {
    return {
        parent,
        element: undefined,
        varsDefinition: {},
        level: parent === undefined ? 0 : parent.level + 1
    };
}

function addInstrData(token: Token, vocabulary: Vocabulary) {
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
            // in word block every word context is the context of the block
            if (matchingType === "open_lit_brackets") sequence.forEach(token => token.context = currentContext);
            const blockToken: Token = {
                type: matchingType === "open_ref_brackets" ? "ref_block" :
                    (matchingType === "open_lit_brackets" ? "word_block" : "block"),
                loc: matchingLoc,
                txt: (matchingType === "open_ref_brackets" ? ":" : "") + "[" + sequence.map(t => t.txt).join(" ") + "]",
                sourceTxt: (matchingType === "open_ref_brackets" ? ":" : matchingType === "open_lit_brackets" ? "'" : "") + "[" + sequence.map(t => t.sourceTxt).join(" ") + "]",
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
            currentContext.element = blockToken;
            ast.push(blockToken);
            currentContext = state.context;
        } else if (token.type === "group" && inLitBlock === "NO") {
            // Transparent group: childs are grouped with the
            // enclosing context (brackets inside still open
            // their own contexts), no new context for the
            // group itself.
            const inner = groupSequence(filename, token.childs, vocabulary, currentContext);
            const tokenToPush = { ...token, childs: inner.childs };
            addInstrData(tokenToPush, vocabulary);
            tokenToPush.context = currentContext;
            ast.push(tokenToPush);
        } else {
            const tokenToPush = { ...token };
            if (token.type === "literal") {
                createLiteralFromToken(tokenToPush, token.internalValueType);
            } else {
                addInstrData(tokenToPush, vocabulary);
            }
            tokenToPush.context = currentContext;
            ast.push(tokenToPush);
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
        Byte: "byte", Number: "number", Long: "long", Bool: "bool", String: "string", Addr: "addr",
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
                const out = asmOutTypes[next.txt];
                if (out === undefined) {
                    logError(next.loc, `unsupported asm result type '${next.txt}': use Byte, Number, Long, Bool, String or Addr after asm, or no type for void`);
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
                    && ["number", "byte", "long", "bool", "string"].includes(childs[i + 1]?.type)) {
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

function parse(vocabulary: Vocabulary, program: AST, filename: string): Token {

    validateNumericLiterals(program);
    let astProgram = groupSequence(filename, program, vocabulary);
    prepareAsmClauses(astProgram);
    groupByExpectedArityOutZero(astProgram.childs, vocabulary, [], true);
    typeCheckBlock(astProgram);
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
// literal, which is why optimize() alone cannot fold
// `either 1 < 2 [10] [20]`: __lt sees [1] and [2].
function unwrapSingleChild(token: Token): Token {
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
    if (ast.type === "word_block" || ast.type === "record") return false;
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
    if (ast.type === "word_block" || ast.type === "record") return false;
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
// the compiler's back. Struct field names after -> and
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
    if (ast.type === "word_block" || ast.type === "record") return;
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
    if (token.type === "word_block") {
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
        // struct field after -> / set_arrow, the struct
        // name in struct/new, the foreach binders, and
        // the word argument of error.
        if ((token.type === "arrow" || token.type === "set_arrow") && i === 1) continue;
        if ((token.type === "struct" || token.type === "new") && i === 0) continue;
        if (token.type === "foreach" && (i === 1 || i === 2)) continue;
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
function analyzeDeadInits(ast: Token): void {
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
        if (token.type === "word_block" || token.type === "record"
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
        if (token.type === "word_block") {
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
    if (ast.type === "word_block") return false;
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
function optimizeSecondPass(ast: Token) {
    for (let round = 0; round < 100; round++) {
        let changed = eliminateDeadBranches(ast);
        if (normalizeEitherForms(ast)) changed = true;
        if (propagateConstScalars(ast)) changed = true;
        if (refoldConstants(ast)) changed = true;
        if (!changed) break;
    }
}

// Labels called from a block of generated asm: JSR/JMP name
// (call name on FreeBSD), comment part after ';' excluded, so
// a mention in a comment roots nothing. A bare name is not a
// call and counts for nothing.
function scanCalledLabels(asm: Assembly): Set<string> {
    const called = new Set<string>();
    for (const line of asm) {
        const code = line.split(";")[0];
        for (const match of code.matchAll(/\b(?:JSR|JMP|call|CALL)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
            called.add(match[1]);
        }
    }
    return called;
}

// Bodies of the live naked definitions, emitted once with
// the runtime after END_PRG (C64) or at the end of .text
// (FreeBSD), in definition order. Liveness is one rule for
// runtime and user naked definitions alike: a body is
// emitted exactly when the generated code (prelude/init plus
// user code, scanned by compile() into nakedCodegenRoots)
// calls its label, or another live naked body does,
// transitively. The unused-code elimination never removes a
// naked definition; an unreached body simply emits nothing
// (and is not validated, as when the DCE removed it). A
// Cazzillo call to a naked function emits JSR name in the
// generated code, so it roots the body; a dead user function
// is removed before code generation, so it roots nothing.
// The body lines are emitted verbatim under the definition
// name as label; !var/&var interpolation is not supported
// inside a naked body yet (the body addresses zero-page
// equates and labels directly, like the runtime routines
// do).
function nakedBodiesAsm(prog: Token, target: Target): Assembly {
    const definitions: { child: Token, lines: string[] }[] = [];
    for (const child of prog.childs) {
        if (nakedDefinitionOf(child) === undefined) continue;
        const asmToken = nakedAsmToken(child);
        const codeToken = asmToken.childs[0];
        const lines = codeToken.type === "array_block"
            ? codeToken.childs.map(t => t.txt)
            : [codeToken.txt];
        definitions.push({ child, lines });
    }
    // Reachability closure from the generated-code roots.
    // Roots undefined means a caller outside compile(prog):
    // emit every body rather than risk a dangling JSR.
    const live = new Set<string>();
    if (S.nakedCodegenRoots === undefined) {
        for (const { child } of definitions) live.add(child.txt);
    } else {
        const byName = new Map(definitions.map(d => [d.child.txt, d]));
        // A call to a label defined inside a naked body
        // (PRINT_STRING_REG, PV_ARRAY_REG: register entries
        // past the classic stack pops) roots that body too.
        const ownerByLabel = new Map<string, string>();
        for (const { child, lines } of definitions) {
            ownerByLabel.set(child.txt, child.txt);
            for (const line of lines) {
                const label = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*):/);
                if (label !== null && !ownerByLabel.has(label[1])) {
                    ownerByLabel.set(label[1], child.txt);
                }
            }
        }
        const worklist = [...S.nakedCodegenRoots]
            .map(name => ownerByLabel.get(name))
            .filter((name): name is string => name !== undefined);
        while (worklist.length > 0) {
            const name = worklist.pop()!;
            if (live.has(name)) continue;
            live.add(name);
            for (const called of scanCalledLabels(byName.get(name)!.lines)) {
                const owner = ownerByLabel.get(called);
                if (owner !== undefined && !live.has(owner)) worklist.push(owner);
            }
        }
    }
    const ret: Assembly = [];
    for (const { child, lines } of definitions) {
        if (!live.has(child.txt)) continue;
        const asmToken = nakedAsmToken(child);
        for (const line of lines) {
            if (/[!&][A-Za-z_]/.test(line.split(";")[0])) {
                logError(asmToken.loc, `naked function '${child.txt}': !var/&var interpolation is not supported inside a naked body yet`);
                exit();
            }
        }
        const codeLines = lines.filter(line => line.trim() !== "" && !line.trim().startsWith(";"));
        // Scratch data the routine owns may travel after the
        // final return, as DS/BYTE lines (with an optional
        // label): the runtime routines carry HEAPSAVE, BCD,
        // ASCIIBCD and AUXMUL that way. An instruction after
        // the return, or data with no return before it, is an
        // error: execution must never fall through into the
        // data or the next routine.
        const isDataLine = (line: string) =>
            /^([A-Za-z_][A-Za-z0-9_]*:?\s+)?(DS|BYTE)\b/.test(line.trim().toUpperCase());
        let coreEnd = codeLines.length;
        while (coreEnd > 0 && isDataLine(codeLines[coreEnd - 1])) coreEnd--;
        const coreLines = codeLines.slice(0, coreEnd);
        const isReturn = (line: string) => is6502Target(target)
            ? /^(RTS|JMP)\b/.test(line.trim().toUpperCase())
            : /^(RET|JMP)\b/.test(line.trim().toUpperCase());
        const last = coreLines[coreLines.length - 1] ?? "";
        if (!isReturn(last)) {
            const returnName = is6502Target(target) ? "RTS" : "ret";
            if (coreEnd < codeLines.length) {
                logError(asmToken.loc, `naked function '${child.txt}' must end with its own ${returnName} before the trailing DS/BYTE data: no fall-through into the data`);
            } else if (coreLines.some(isReturn)) {
                logError(asmToken.loc, `naked function '${child.txt}': only DS/BYTE data may follow the final ${returnName}`);
            } else {
                logError(asmToken.loc, `naked function '${child.txt}' must end with its own ${returnName}: no fall-through into the next routine`);
            }
            exit();
        }
        ret.push(`; naked function '${child.txt}'`);
        ret.push(`${child.txt}:`);
        ret.push(...lines);
    }
    return ret;
}

function checkForUnusedCode(ast: Token) {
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
    const scanSimReferences = (token: Token) => {
        if (token.type === "word_block") return;
        if (token.type === "word" || token.type === "set_word"
            || (token.type === "literal" && token.out?.[0] === "word")) {
            const def = getWordDefinition(token.context, token.txt);
            if (def) {
                simReferencedDefs.add(def);
                if (def.type !== "function") def.reference.push(token);
            }
        }
        for (const child of token.childs) scanSimReferences(child);
    };
    const setWordRefInContexts = (token: Token) => {
        if (token.type === "literal" && token.out instanceof Array && token.out[0] === "word") return;
        if (token.simBody) {
            scanSimReferences(token);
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
            for (const [name, def] of Object.entries(context.varsDefinition)) {
                def.reference = [];
            }
        }

        for (let i = 0; i < token.childs.length; i++) {
            const child = token.childs[i];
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
            const captureSignature = token.type === "word"
                ? token.functionSignature : undefined;
            const isWordCapture = captureSignature !== undefined
                && captureSignature.ins[i] instanceof Array
                && captureSignature.ins[i][0] === "word";
            if (!isWordCapture && (child.type === "word"
                || child.type === "set_word"
                || (child.type === "literal" && child.out?.[0] === "word" && token.type !== "struct")
            )) {
                const def = getWordDefinition(child.context, child.txt);
                // todo: find component definition in case of a struct
                // print a -> name , name as word is not found
                // if (def === undefined) {
                //     logError(child.loc, `cannot find the definition of word '${child.txt}'`);
                //     exit();
                // }
                if (def) def.reference.push(child);
            }

            if (child.type === "word_block" || child.type === "array_block") {
                for (let i = 0; i < child.childs.length; i++) {
                    const wordToken = child.childs[i];
                    const varNames = wordToken.txt.includes("{") ? getVarNamesInText(wordToken.txt) : [];
                    if (varNames.length > 0) {
                        for (let j = 0; j < varNames.length; j++) {
                            const varName = varNames[j];
                            const varDef = getWordDefinition(child.context, varName);
                            // if (varDef === undefined) {
                            //     logError(wordToken.loc, `${varName} is undefined in the context of '${wordToken.txt}'`);
                            //     exit();
                            // }
                            if (varDef) varDef.reference.push(wordToken);

                        }
                    }

                    // in case of asm block check if there is a word reference with ! prefix
                    if (token.type === "asm" && (wordToken.txt.includes("!") || wordToken.txt.includes("&"))) {
                        const regex = /[\!\&](\w+)\b/m;
                        const result = regex.exec(wordToken.txt);
                        if (result) {
                            const varName = result[1];
                            const varDef = getWordDefinition(child.context, varName);
                            // if (varDef === undefined) {
                            //     logError(wordToken.loc, `${varName} is undefined in the context of '${wordToken.txt}'`);
                            //     exit();
                            // }
                            if (varDef) varDef.reference.push(child);
                        }
                    }
                }
            }


            // Quoted word_block contents are data, not
            // references: captured tokens must not keep caller
            // definitions alive in a macro expansion program
            // (interpolated {var} names are counted above).
            if (child.type !== "word_block") setWordRefInContexts(child);
        }
    }
    const removeUnusedWord = (token: Token) => {
        if (token.type === "record" || token.type === "word_block" || token.simBody
            || (token.type === "literal" && token.out instanceof Array && token.out[0] === "word")) return 0;
        let ret = 0;
        // depth first
        for (let i = token.childs.length - 1; i >= 0; i--) {
            const child = token.childs[i];
            ret += removeUnusedWord(child);
            if (child.type === "lit_word") {
                if (child.childs.length === 1 && child.childs[0].grabFromStack) continue;
                // Naked definitions stay: nakedBodiesAsm
                // decides liveness from the generated code.
                if (nakedDefinitionOf(child) !== undefined) continue;
                // A rom-array declaration is a data asset,
                // like a naked table: a kernel may read the
                // emitted <name>_table label from asm with
                // no Cazzillo word referencing the variable
                // (the plasma band does exactly that), so
                // the declaration is a root.
                if (child.childs[0]?.type === "rom_array") continue;
                const def = getWordDefinition(child.context, child.txt);
                if (def === undefined) {
                    logError(child.loc, `cannot find the definition of word '${child.txt}'`);
                    exit();
                }
                if (def.reference.length === 0) {
                    if (isTypeToken(child.childs[0])) {
                        logError(child.loc, `unused parameter '${child.txt}'`, true);
                    } else {
                        //logError(child.loc, `removed definition of unused word '${child.txt}'`, true);
                        token.childs.splice(i, 1);
                        ret++;
                    }

                }
            }
            if (child.type === "struct") {
                const structName = child.childs[0].txt;
                const def = getWordDefinition(child.context, structName);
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
        if (token.type === "record" || token.type === "word_block" || token.simBody
            || (token.type === "literal" && token.out instanceof Array && token.out[0] === "word")) return 0;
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
        const context = token.context;
        if (ownsContext && !context) {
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
                        // Naked definitions stay registered:
                        // nakedBodiesAsm decides liveness from
                        // the generated code.
                        return def.naked || def.reference.length > 0
                    } else {
                        // Hidden foreach scan state: no source word
                        // references it, but the loop needs the slots.
                        if (def.token.type === "foreach") return true;
                        // Rom-array declarations are roots
                        // (see removeUnusedWord).
                        if (def.token.childs[0]?.type === "rom_array") return true;
                        return (def.token.childs.length === 1 && def.token.childs[0].grabFromStack) || def.reference.length > 0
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

function getFunctionIndex(): number {
    return S.functionIndex++;
}

function getFunctionName(n: number): string {
    return "CALL_" + n;
}

function getAfterFunctionName(n: number): string {
    return "AFTER_" + n;
}


function compileLiteral(ast: Token, target: Target): Assembly {
    let ret: Assembly = [];

    if (is6502Target(target)) {
        if (ast.out === "number") {
            const number = getNumberFromLiteral(ast.txt);
            ret.push(`; ${ast.loc.row}:${ast.loc.col} NUMBER ${ast.txt}`);
            const LSB = number & 255;
            ret.push(`LDA #${LSB}`);
            ret.push(`STA STACKACCESS`);
            const MSB = (number >> 8) & 255;
            ret.push(`LDA #${MSB}`);
            ret.push(`STA STACKACCESS+1`);
            ret.push(`JSR PUSH16`);

        } else if (ast.out === "long") {
            const number = getLongFromLiteral(ast.txt);
            ret.push(`; ${ast.loc.row}:${ast.loc.col} LONG ${ast.txt} !l`);
            // Pair layout: hi cell pushed first (below),
            // lo cell on top.
            ret.push(`LDA #${(number >>> 16) & 255}`);
            ret.push(`STA STACKACCESS`);
            ret.push(`LDA #${(number >>> 24) & 255}`);
            ret.push(`STA STACKACCESS+1`);
            ret.push(`JSR PUSH16`);
            ret.push(`LDA #${number & 255}`);
            ret.push(`STA STACKACCESS`);
            ret.push(`LDA #${(number >>> 8) & 255}`);
            ret.push(`STA STACKACCESS+1`);
            ret.push(`JSR PUSH16`);
        } else if (ast.out === "byte") {
            const number = getNumberFromLiteral(ast.txt);
            ret.push(`; ${ast.loc.row}:${ast.loc.col} BYTE ${ast.txt}`);
            const LSB = number & 255;
            ret.push(`LDA #${LSB}`);
            ret.push(`STA STACKACCESS`);
            ret.push(`LDA #0`);
            ret.push(`STA STACKACCESS+1`);
            ret.push(`JSR PUSH16`);

        } else if (ast.out === "string" || ast.out?.[0] === "word") {
            ret.push(`; ${ast.loc.row}:${ast.loc.col} STRING "${ast.txt}"`);

            // push string len (max 65535)
            const stringToPush = ast.txt;
            ret.push(`LDA #<${ast.txt.length}`);
            ret.push(`STA STACKACCESS`);
            ret.push(`LDA #>${ast.txt.length}`);
            ret.push(`STA STACKACCESS+1`);
            ret.push(`JSR PUSH16`);

            // push string address
            const labelIndex = S.stringTable.length;
            S.stringTable.push(ast.txt);
            ret.push(`LDA #>str${labelIndex}`);
            ret.push(`STA STACKACCESS+1`);
            ret.push(`LDA #<str${labelIndex}`);
            ret.push(`STA STACKACCESS`);
            ret.push(`JSR PUSH16`);

        } else if (ast.out === "bool") {
            ret.push(`; ${ast.loc.row}:${ast.loc.col} BOOL ${ast.txt}`);
            ret.push(`LDA #${ast.txt === "true" ? "1" : "0"}`);
            ret.push(`STA STACKACCESS`);
            ret.push(`LDA #0`);
            ret.push(`STA STACKACCESS+1`);
            ret.push(`JSR PUSH16`);
        } else if (ast.out === "addr") {
            logError(ast.loc, `'Addr' should not be compiled as a value, compiler error`);
            exit();
        } else if (ast.out === "void") {
            logError(ast.loc, `'Void' should not be compiled as a value, compiler error`);
            exit();
        } else {
            logError(ast.loc, `compiling the type '${ast.out}' is not supported yet`);
            exit();
        }
        return ret;

    } else if (target === "freebsd") {
        if (ast.out === "number") {
            ret.push(`; ${ast.loc.row}:${ast.loc.col} NUMBER ${ast.txt}`);
            // Exact 64-bit value (negatives are modulo
            // notation): push only takes a sign-extended
            // imm32, anything else goes through rax.
            const num = parseLiteralBigInt(ast.txt) & numberMask();
            if (num <= 0x7fffffffn) {
                ret.push(`push ${num}`);
            } else if (num >= (1n << 64n) - 0x80000000n) {
                ret.push(`push ${num - (1n << 64n)}`);
            } else {
                ret.push(`mov rax, ${num}`);
                ret.push(`push rax`);
            }
        } else if (ast.out === "long") {
            ret.push(`; ${ast.loc.row}:${ast.loc.col} LONG ${ast.txt} !l`);
            // Zero-extended qword, value < 2^32: push only
            // takes a sign-extended imm32, so a high-bit
            // value goes through rax.
            const num = getLongFromLiteral(ast.txt);
            if (num <= 0x7fffffff) {
                ret.push(`push ${num}`);
            } else {
                ret.push(`mov rax, ${num}`);
                ret.push(`push rax`);
            }
        } else if (ast.out === "byte") {
            ret.push(`; ${ast.loc.row}:${ast.loc.col} BYTE ${ast.txt}`);
            const LSB = getNumberFromLiteral(ast.txt) & 255;
            ret.push(`push ${LSB}`);
        } else if (ast.out === "string" || ast.out?.[0] === "word") {
            ret.push(`; ${ast.loc.row}:${ast.loc.col} STRING "${ast.txt}"`);
            // push lenght
            const stringToPush = ast.txt;
            ret.push(`push ${ast.txt.length}`);
            // push address
            const labelIndex = S.stringTable.length;
            S.stringTable.push(ast.txt);
            ret.push(`push str${labelIndex}`);
        } else if (ast.out === "bool") {
            ret.push(`; ${ast.loc.row}:${ast.loc.col} BOOL ${ast.txt}`);
            ret.push(`push ${ast.txt === "true" ? "1" : "0"}`);
        } else if (ast.out === "addr") {
            logError(ast.loc, `'Addr' should not be compiled as a value, compiler error`);
            exit();
        } else if (ast.out === "void") {
            logError(ast.loc, `'Void' should not be compiled as a value, compiler error`);
            exit();
        } else {
            logError(ast.loc, `compiling the type '${ast.out}' is not supported yet`);
            exit();
        }
        return ret;
    }
    console.log(`target system unknown ${target}`);
    exit();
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
    const inst = vocabulary[ast.type];

    const loc = `${ast.loc.row}: ${ast.loc.col}`;
    const wordtype = prettyPrintFunctionSignature(ast);
    const tokenType = humanReadableToken(ast.type);
    const instructionLabel = `; ${loc} ${tokenType} ${ast.sourceTxt.substring(0, 20) + (ast.sourceTxt.length > 20 ? "..." : "")} type: ${wordtype}`;

    // PRELUDE
    if (ast.type !== "literal") {
        if (inst.generatePreludeAsm) {
            ret.push("; Prelude for:");
            ret.push(instructionLabel);
            ret = ret.concat(inst.generatePreludeAsm(ast, target));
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
        if (inst.generateChildPreludeAsm) {
            const retAsseblyChild = inst.generateChildPreludeAsm(ast, i, target);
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
        if (inst.generateChildEpilogueAsm) {
            const retAsseblyChildEpilogue = inst.generateChildEpilogueAsm(ast, i, target);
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
        const inst = vocabulary[ast.type];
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
                ret = ret.concat(inst.generateAsm(ast, target));
            } finally {
                S.nakedCodegenRoots = savedRoots;
            }
        } else {
            ret = ret.concat(inst.generateAsm(ast, target));
        }
    }

    labelNumbering(ret);

    return ret;
}

function optimizeAsm(asm: Assembly, target: Target) {
    // simple peephole optimization
    let lastInstruction = "";
    let lastInstructionIndex = -1;
    // Registers provably holding zero on the fall-through path,
    // for removing redundant LD? #0. Reset at labels and calls;
    // removal also requires the next instruction not to consume
    // the flags the load would set.
    const knownZero = { A: false, X: false, Y: false };
    // Registers provably holding an immediate on the
    // fall-through path, for removing redundant LD? #n
    // (the unrolled sequential form reloads LDY #k before
    // every access at offset k). Same reset and flag rules
    // as knownZero; IN?/DE? adjust a known value.
    const knownImm: Record<"A" | "X" | "Y", number | undefined> =
        { A: undefined, X: undefined, Y: undefined };
    for (let i = 0; i < asm.length; i++) {
        const instruction = asm[i];
        if (instruction === NO_PEEPHOLE_OPT_DIRECTIVE) lastInstruction = "";
        switch (target) {
            case "c64": case "vcs": {
                if (instruction[0] === ";") continue;
                if (instruction === "JSR POP16" && lastInstruction === "JSR PUSH16") {
                    asm[lastInstructionIndex] = "; " + asm[lastInstructionIndex];
                    asm[i] = "; " + asm[i];
                }
                // Store forwarding on zero-page RAM operands:
                // STA addr / LDY addr is TAY (A still holds the
                // stored value, flags identical), STA addr /
                // LDX addr is TAX, and STA addr / LDA addr is a
                // redundant reload, removed unless the next
                // instruction reads the flags LDA would set
                // (conditional branch, PHP) or is a label, where
                // another path could arrive. A label between the
                // pair already breaks it: lastInstruction is the
                // label, not the STA.
                const zpOperand = "(?:R\\d+(?:\\+1)?|TOS(?:\\+1)?|NOS(?:\\+1)?|ZPC\\d(?:\\+1)?|\\d{1,3})";
                const store = lastInstruction.match(new RegExp(`^STA (${zpOperand})$`));
                const load = instruction.match(new RegExp(`^(LDA|LDX|LDY) (${zpOperand})$`));
                const sameZpOperand = store !== null && load !== null && store[1] === load[2]
                    && (!/^\d+$/.test(store[1]) || parseInt(store[1]) < 256);
                const zeroLoad = instruction.match(/^LD([AXY]) #0(\s*;.*)?$/);
                if (zeroLoad !== null && knownZero[zeroLoad[1] as "A" | "X" | "Y"]) {
                    let next = "";
                    for (let j = i + 1; j < asm.length; j++) {
                        if (asm[j][0] !== ";") { next = asm[j]; break; }
                    }
                    if (!/^(BCC|BCS|BEQ|BNE|BMI|BPL|BVC|BVS|PHP)\b/.test(next)
                        && !/^\S+:$/.test(next)) {
                        asm[i] = "; " + asm[i] + " ; peephole: register already zero";
                    }
                }
                const immLoad = instruction.match(/^LD([AXY]) #(\d+)(\s*;.*)?$/);
                if (immLoad !== null
                    && knownImm[immLoad[1] as "A" | "X" | "Y"] === parseInt(immLoad[2])) {
                    let next = "";
                    for (let j = i + 1; j < asm.length; j++) {
                        if (asm[j][0] !== ";") { next = asm[j]; break; }
                    }
                    if (!/^(BCC|BCS|BEQ|BNE|BMI|BPL|BVC|BVS|PHP)\b/.test(next)
                        && !/^\S+:$/.test(next)) {
                        asm[i] = "; " + asm[i] + " ; peephole: register already holds this immediate";
                    }
                }
                if (sameZpOperand) {
                    if (load[1] === "LDY") asm[i] = "TAY";
                    else if (load[1] === "LDX") asm[i] = "TAX";
                    else {
                        let next = "";
                        for (let j = i + 1; j < asm.length; j++) {
                            if (asm[j][0] !== ";") { next = asm[j]; break; }
                        }
                        if (!/^(BCC|BCS|BEQ|BNE|BMI|BPL|BVC|BVS|PHP)\b/.test(next)
                            && !/^\S+:$/.test(next)) {
                            asm[i] = "; " + asm[i] + " ; peephole: redundant reload";
                        }
                    }
                }
                break;
            }
            case "freebsd": {
                if (instruction[0] === ";") continue;
                if (instruction === "pop rax" && lastInstruction === "push rax") {
                    asm[lastInstructionIndex] = "; " + asm[lastInstructionIndex];
                    asm[i] = "; " + asm[i];
                }
                break;
            }
        }
        if (is6502Target(target) && asm[i][0] !== ";") {
            const line = asm[i];
            const mnemonic = (line.match(/^([A-Z]{3})\b/) ?? [])[1] ?? "";
            if (/^\S+:$/.test(line) || mnemonic === "JSR" || mnemonic === "RTS"
                || mnemonic === "RTI" || mnemonic === "JMP"
                || instruction === NO_PEEPHOLE_OPT_DIRECTIVE) {
                knownZero.A = knownZero.X = knownZero.Y = false;
                knownImm.A = knownImm.X = knownImm.Y = undefined;
            } else if (mnemonic === "TAX") {
                knownZero.X = knownZero.A; knownImm.X = knownImm.A;
            } else if (mnemonic === "TXA") {
                knownZero.A = knownZero.X; knownImm.A = knownImm.X;
            } else if (mnemonic === "TAY") {
                knownZero.Y = knownZero.A; knownImm.Y = knownImm.A;
            } else if (mnemonic === "TYA") {
                knownZero.A = knownZero.Y; knownImm.A = knownImm.Y;
            } else if (mnemonic === "TSX") {
                knownZero.X = false; knownImm.X = undefined;
            } else if (/^LD[AXY]$/.test(mnemonic)) {
                const reg = mnemonic[2] as "A" | "X" | "Y";
                knownZero[reg] = /^LD[AXY] #0(\s*;.*)?$/.test(line);
                const imm = line.match(/^LD[AXY] #(\d+)(\s*;.*)?$/);
                knownImm[reg] = imm !== null ? parseInt(imm[1]) : undefined;
            } else if (mnemonic === "INX" || mnemonic === "DEX") {
                knownZero.X = false;
                if (knownImm.X !== undefined) {
                    knownImm.X = (knownImm.X + (mnemonic === "INX" ? 1 : 255)) & 255;
                }
            } else if (mnemonic === "INY" || mnemonic === "DEY") {
                knownZero.Y = false;
                if (knownImm.Y !== undefined) {
                    knownImm.Y = (knownImm.Y + (mnemonic === "INY" ? 1 : 255)) & 255;
                }
            } else if (["ADC", "SBC", "AND", "ORA", "EOR", "PLA"].includes(mnemonic)
                // Accumulator shift/rotate, with or without the
                // explicit A operand dasm accepts either way; a
                // memory operand leaves A alone.
                || /^(ASL|LSR|ROL|ROR)(\s+A)?(\s*;.*)?$/.test(line)) {
                knownZero.A = false; knownImm.A = undefined;
            }
        }
        lastInstruction = instruction;
        lastInstructionIndex = i;
    }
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

function dumpAst(ast: AST | Token, prefix = "") {
    if (!verboseLogging()) return;

    // const getVarsInContext = (context: Context | undefined) => {
    //     if (context === undefined) return "Context undefined";
    //     const ctxVars = Object.entries(context.varsDefinition);
    //     return ctxVars.length === 0 ? "none" : ctxVars.map(([key, def]) => {
    //         return `${key} (${def.ins.map(t => humanReadableType(t)).join(",")})=>${humanReadableType(def.out)}`;
    //     }).join(", ");
    // }

    const astToDump = ast instanceof Array ? ast : [ast];
    astToDump.forEach(element => {
        const tokenType = humanReadableToken(element.type);
        let ins: ValueType[] | undefined;
        let out: ValueType | undefined;
        let defType = "";
        let address = "";
        if (element.type === "word") {
            const varDef = getWordDefinition(element.context, element.txt);
            defType = varDef?.type === "function" ? (varDef.isMacro ? "macro" : "function") : (varDef?.type === "struct" ? "struct" : "value");
            ins = varDef?.type === "function" ? element.functionSignature?.ins : [];
            out = element.out;
            address = "Addr: " + String(varDef?.type === "function" ? element.functionSignature?.address : (varDef?.type === "value" ? varDef.address : ""));
        } else {
            ins = element.ins;
            out = element.out;
        }
        const strIns = ins === undefined ? "undefined" : ins.map(type => humanReadableType(type)).join(",")
        const strOut = humanReadableType(out);
        const strType = "(" + strIns + ")=>" + strOut;
        const strFun = defType;
        const contextToken = element.context?.element;
        const contextTokenName = contextToken?.txt ?? "";
        const ctxName = "lev. " + element.context?.level + " " + (contextTokenName.length > 10 ? "[" + contextTokenName.substring(1, 6) + "...]" : "[" + contextTokenName + "]");
        const ctx = element.context?.parent === undefined ? "global" : ctxName;
        const vars = ""; // getVarsInContext(element.context);
        const parentVars = ""; //getVarsInContext(element.context?.parent);

        console.log(prefix, element.txt + " " + tokenType + " " + strFun + " " + strType + " " + address);
        //console.log(prefix, element.txt + " " + tokenType + " " + strFun + " " + strType + " ctx:" + ctx + " (" + vars + ") (" + parentVars + ")");

        // console.log(prefix, sourceCode.split("\n")[element.loc.row - 1]);
        // console.log(prefix, " ".repeat(element.loc.col - 1) + `^ (row: ${element.loc.row} col: ${element.loc.col})`);

        dumpAst(element.childs, prefix + "    ");
    });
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

// SIM

function registerWordMetadata(simEnv: SimEnvironment, addr: number, len: number, metadata: WordMetadata) {
    simEnv.wordMetadata.set(`${addr},${len}`, metadata);
}

function lookupWordMetadata(simEnv: SimEnvironment, addr: number, len: number): WordMetadata | undefined {
    return simEnv.wordMetadata.get(`${addr},${len}`);
}

// Provenance for a word value born at `token`: the metadata the
// token already carries (captured source tokens, marked by
// doMacro) wins; otherwise a word literal in a macro body is
// template, and in a target program it is source.
function bornWordMetadata(simEnv: SimEnvironment, token: Token): WordMetadata {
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


function buildLinks(token: Token, parent: Token | undefined) {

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
const SIM_MEMORY_INITIAL = 64 * 1024;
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

function storeStringOnHeap(simEnv: SimEnvironment, str: string) {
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

function readStringFromHeap(simEnv: SimEnvironment, addr: number, len: number) {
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

function readNumberFromHeap(simEnv: SimEnvironment, addr: number): number {
    if (addr >= 0 && addr < SIM_MEMORY_MAX) {
        ensureSimMemory(simEnv, Math.min(addr + 8, SIM_MEMORY_MAX));
    }
    let ret = 0n;
    for (let i = 7; i >= 0; i--) {
        ret = (ret << 8n) + BigInt(simEnv.memory[addr + i]);
    }
    return Number(ret);
}

function stackPop(simEnv: SimEnvironment): number {
    const ret = simEnv.dataStack.pop();
    if (ret === undefined) {
        logError(simEnv.pc!.loc, `'${simEnv.pc!.txt}' stack underflow`);
        exit();
    }
    return ret;
}

function emit(simEnv: SimEnvironment, code: number) {
    if (code === 10) {
        console.log(simEnv.buffer);
        simEnv.buffer = "";
    } else {
        simEnv.buffer += String.fromCharCode(code);
    }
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

const WORD_ADDRESSING_SCHEME: "STACK" | "FIXED" = "FIXED";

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

