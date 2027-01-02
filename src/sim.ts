// Simulator runtime: the sim() driver, heap and string
// table, word get/set, print formatting and word
// provenance metadata. Instruction sim bodies live in
// src/vocabulary.ts and call these helpers; macro
// expansion in src/parser.ts runs compile-time code
// through sim(). Imports only ./ast.ts (the
// SimEnvironment type lives there); nothing here imports
// the vocabulary, the parser or the facade. See
// docs/refactor-plan.md, stage 6.

import {
    S, definitionKey, exit, foreachBinderDef, getLastTokenBlock, getLongFromLiteral, getNumberFromLiteral,
    MacroCompileError,
    getVarNamesInText, getWordDefinition, getWordOffsetAndLevel, humanReadableToken,
    humanReadableType, isABlock, isArrayLikeType, isArraySyntaxType, isSyntaxType, logError, maskForType, numericOperandTypes,
    isParameter, printIsComposite, representationType, sizeOfContextWithMetadata, sizeOfValueType, syntaxHeadText, syntaxTypeText, tokenToString, typeToStrType,
    verboseLogging, widthForType, wrapForType, wrapLong, isPair64Type, isSignedType, signedValue,
} from "./ast.ts";
import type {
    Context, ForeachInfo, Location, MacroExpansionResult, SimEnvironment, Token, TokenType,
    ValueType, VarDefinitionValue, Vocabulary, WordMetadata, WordSegment,
} from "./ast.ts";

// Simulator access to the hidden foreach state. The state lives
// in the enclosing context, which stays reserved for the whole
// loop activation; the body context is reserved and released
// every iteration, so it cannot hold the cursor. When the
// enclosing context is the global one the slots are heap numbers
// in simEnv.vars, like other globals; otherwise they are
// ctxStack slots of the enclosing context, which is the top
// context whenever the foreach token itself executes.
export function foreachSimHiddenGet(simEnv: SimEnvironment, token: Token, name: string,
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

export function foreachSimHiddenSet(simEnv: SimEnvironment, token: Token, name: string, value: number) {
    const context = token.context!;
    if (context.parent === undefined) {
        simEnv.vars["V_" + name] = storeNumberOnHeap(simEnv, value, simEnv.vars["V_" + name]);
        return;
    }
    const { offset } = getWordOffsetAndLevel(token, name, "sim");
    const index = simGetIndexFromOffsetAndLevel(simEnv, context, offset, 0);
    simEnv.ctxStack[index] = value;
}

export function foreachSimElementSize(token: Token, info: ForeachInfo): number {
    if (info.iterableType === "string") return 1;
    return sizeOfValueType(token.context!, info.elementType, "sim", true, 1) * 8;
}

// Called from the body block simPrelude, after the body context
// has been reserved: write the current index and a copy of the
// current element into the binder slots, for the binders that
// survived unused-code removal.
export function foreachSimWriteBinders(simEnv: SimEnvironment, token: Token) {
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


// --- foreach-field (simulator / compile-time only) ---
// nome and tipo are Strings with the source spelling of the
// field type; valore is always array Word: a scalar field
// wrapped [10], an array field [[1 2 3]], a struct field its
// flat field block ['x 1 'y 2]. The distinction is structural
// and the binder types are fixed, so no type-engine change.

export function foreachFieldTypeName(type: ValueType): string {
    if (type instanceof Array) {
        if (type[0] === "usertype") return type[1];
        if (type[0] === "array") return "array " + foreachFieldTypeName(type[1]);
        if (type[0] === "romarray") return "rom-array " + foreachFieldTypeName(type[1]);
        if (type[0] === "word") return type[1] === "any" ? "Word" : "Word " + foreachFieldTypeName(type[1]);
        if (type[0] === "syntax") return type[1] === "any" ? "Syntax any" : "Syntax " + foreachFieldTypeName(type[1]);
        if (type[0] === "addr") return "addr " + foreachFieldTypeName(type[1]);
    }
    const names: Record<string, string> = {
        number: "Number", byte: "Byte", long: "Long", sbyte: "SByte",
        snumber: "SNumber", slong: "SLong", "2long": "2Long",
        s2long: "S2Long", string: "String", bool: "Bool", addr: "Addr",
    };
    return names[type as string] ?? String(type);
}

function foreachFieldEscapeString(text: string): string {
    return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')
        .replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
}

// One value as a single word element text (array element or
// scalar field): struct values become new Name [ ... ] here;
// the flat field-block form is foreachFieldValueElements.
function foreachFieldValueText(simEnv: SimEnvironment, context: Context,
    type: ValueType, slot: number): string {
    if (type === "string") {
        const addr = readNumberFromHeap(simEnv, slot);
        const len = readNumberFromHeap(simEnv, slot + 8);
        return '"' + foreachFieldEscapeString(readStringFromHeap(simEnv, addr, len)) + '"';
    }
    if (type === "bool") return readNumberFromHeap(simEnv, slot) === 0 ? "false" : "true";
    if (type instanceof Array && type[0] === "word") {
        const addr = readNumberFromHeap(simEnv, slot);
        const len = readNumberFromHeap(simEnv, slot + 8);
        return "'" + readStringFromHeap(simEnv, addr, len) + "'";
    }
    if (isArrayLikeType(type)) {
        const addr = readNumberFromHeap(simEnv, slot);
        const len = readNumberFromHeap(simEnv, slot + 8);
        const elemType = type[1];
        const stride = sizeOfValueType(context, elemType, "sim", true, 1) * 8;
        const items: string[] = [];
        for (let i = 0; i < len; i++) {
            items.push(foreachFieldValueText(simEnv, context, elemType, addr + i * stride));
        }
        return "[" + items.join(" ") + "]";
    }
    if (type instanceof Array && type[0] === "usertype") {
        const addr = readNumberFromHeap(simEnv, slot);
        const pairs = foreachFieldStructElements(simEnv, context, type[1], addr);
        return `new ${type[1]} [${pairs.join(" ")}]`;
    }
    if (isPair64Type(type)) {
        const raw = (BigInt(readNumberFromHeap(simEnv, slot + 8) >>> 0) << 32n)
            | BigInt(readNumberFromHeap(simEnv, slot) >>> 0);
        return String(signedValue(type, raw)) + (type === "s2long" ? " !s2l" : " !2l");
    }
    const raw = BigInt(Math.trunc(readNumberFromHeap(simEnv, slot))) & maskForType(type);
    const suffix: Record<string, string> = {
        long: " !l", slong: " !sl", sbyte: " !sb", snumber: " !sn",
    };
    return String(signedValue(type, raw)) + (suffix[type as string] ?? "");
}

function foreachFieldStructElements(simEnv: SimEnvironment, context: Context,
    structName: string, addr: number): string[] {
    const structDef = getWordDefinition(context, structName);
    if (structDef === undefined || structDef.type !== "struct") {
        logError(context.element?.loc ?? { row: 1, col: 1, filename: "" },
            `foreach-field cannot find struct definition '${structName}'`);
        exit();
    }
    const elements: string[] = [];
    let offset = 0;
    for (const element of structDef.elements) {
        const fieldType = element.def.out ?? element.type;
        elements.push("'" + element.name);
        elements.push(...foreachFieldValueElements(simEnv, context, fieldType, addr + offset * 8));
        offset += sizeOfValueType(context, element.type, "sim", true, 1);
    }
    return elements;
}

// The valore elements for one field: scalar/array wrapped in
// one element, struct as its flat field block.
function foreachFieldValueElements(simEnv: SimEnvironment, context: Context,
    type: ValueType, slot: number): string[] {
    if (type instanceof Array && type[0] === "usertype") {
        const addr = readNumberFromHeap(simEnv, slot);
        return foreachFieldStructElements(simEnv, context, type[1], addr);
    }
    return [foreachFieldValueText(simEnv, context, type, slot)];
}

// How many flat elements one field value occupies in a field
// block (struct values recurse over their subfields).
function foreachFieldElementCount(context: Context, type: ValueType,
    elements: string[], at: number): number {
    if (type instanceof Array && type[0] === "usertype") {
        const structDef = getWordDefinition(context, type[1]);
        if (structDef === undefined || structDef.type !== "struct") return 1;
        let count = 0;
        let pos = at;
        for (const element of structDef.elements) {
            count += 1; pos += 1; // 'name
            const n = foreachFieldElementCount(context, element.def.out ?? element.type, elements, pos);
            count += n; pos += n;
        }
        return count;
    }
    return 1;
}

export function foreachFieldSimStructName(simEnv: SimEnvironment, token: Token): string {
    const info = token.foreachFieldInfo!;
    if (info.structName !== undefined) return info.structName;
    const addr = foreachSimHiddenGet(simEnv, token, info.addressName);
    const len = foreachSimHiddenGet(simEnv, token, info.lengthName);
    const name = simEnv.fieldStructTypes.get(`${addr},${len}`);
    if (name === undefined) {
        logError(token.loc,
            `foreach-field: this array Word does not carry a struct field block (it must be the valore of an outer foreach-field struct field)`);
        exit();
    }
    return name;
}

export function foreachFieldSimFieldCount(simEnv: SimEnvironment, token: Token): number {
    const structName = foreachFieldSimStructName(simEnv, token);
    const structDef = getWordDefinition(token.context, structName);
    if (structDef === undefined || structDef.type !== "struct") {
        logError(token.loc, `foreach-field cannot find struct definition '${structName}'`);
        exit();
    }
    return structDef.elements.length;
}

// Called from the body block simPrelude, like foreach binders.
export function foreachFieldSimWriteBinders(simEnv: SimEnvironment, token: Token) {
    const info = token.foreachFieldInfo!;
    const body = token.childs[4];
    const slotIndex = (name: string) => {
        const { offset } = getWordOffsetAndLevel(body, name, "sim");
        return simGetIndexFromOffsetAndLevel(simEnv, body.context!, offset, 0);
    };
    const hiddenGet = (name: string) =>
        foreachSimHiddenGet(simEnv, token, name, body.context!, 1);
    const index = hiddenGet(info.indexName);
    const address = hiddenGet(info.addressName);
    const length = hiddenGet(info.lengthName);
    const structName = info.structName
        ?? simEnv.fieldStructTypes.get(`${address},${length}`);
    if (structName === undefined) {
        logError(token.loc,
            `foreach-field: this array Word does not carry a struct field block (it must be the valore of an outer foreach-field struct field)`);
        exit();
    }
    const structDef = getWordDefinition(token.context, structName);
    if (structDef === undefined || structDef.type !== "struct") {
        logError(token.loc, `foreach-field cannot find struct definition '${structName}'`);
        exit();
    }
    const element = structDef.elements[index];
    const fieldType = element.def.out ?? element.type;

    let valoreElements: string[];
    if (info.structName !== undefined) {
        let offset = 0;
        for (let i = 0; i < index; i++) {
            offset += sizeOfValueType(token.context!, structDef.elements[i].type, "sim", true, 1);
        }
        valoreElements = foreachFieldValueElements(simEnv, token.context!, fieldType, address + offset * 8);
    } else {
        // Dynamic form: the argument is a flat field block
        // array Word; walk the pairs up to this field.
        const flat: string[] = [];
        for (let i = 0; i < length; i++) {
            const elemAddr = readNumberFromHeap(simEnv, address + i * 16);
            const elemLen = readNumberFromHeap(simEnv, address + i * 16 + 8);
            flat.push(readStringFromHeap(simEnv, elemAddr, elemLen));
        }
        let pos = 0;
        for (let i = 0; i < index; i++) {
            pos += 1;
            pos += foreachFieldElementCount(token.context!,
                structDef.elements[i].def.out ?? structDef.elements[i].type, flat, pos);
        }
        pos += 1; // 'name
        const count = foreachFieldElementCount(token.context!, fieldType, flat, pos);
        valoreElements = flat.slice(pos, pos + count);
    }

    const writeString = (name: string, text: string) => {
        if (body.context!.varsDefinition[name] === undefined) return;
        const addr = storeStringOnHeap(simEnv, text);
        simEnv.dataStack.push(text.length);
        simEnv.dataStack.push(addr);
        simSetWordLocal(simEnv, "string", slotIndex(name));
    };
    writeString(info.nomeName, element.name);
    writeString(info.tipoName, foreachFieldTypeName(fieldType));

    if (body.context!.varsDefinition[info.valoreName] !== undefined) {
        const arrayAddr = simEnv.heapTop;
        simEnv.heapTop += valoreElements.length * 16;
        valoreElements.forEach((text, i) => {
            const addr = storeStringOnHeap(simEnv, text);
            registerWordMetadata(simEnv, addr, text.length, syntheticWordMetadata(simEnv, token));
            storeNumberOnHeap(simEnv, addr, arrayAddr + i * 16);
            storeNumberOnHeap(simEnv, text.length, arrayAddr + i * 16 + 8);
        });
        if (fieldType instanceof Array && fieldType[0] === "usertype") {
            simEnv.fieldStructTypes.set(`${arrayAddr},${valoreElements.length}`, fieldType[1]);
        }
        simEnv.dataStack.push(valoreElements.length);
        simEnv.dataStack.push(arrayAddr);
        simSetWordLocal(simEnv, ["array", ["word", "any"]], slotIndex(info.valoreName));
    }
}

// Unknown guard hooks (see MacroUnknownGuard in ast.ts).
// A read of a fabricated value during macro call
// evaluation is a compile error at the call site; a read
// of a transported definition that looks known is recorded
// for the end-of-parse assignment check. Writing a name in
// the expansion program makes it known from there on: the
// value written is compile-time state, not the runtime one.
export function unknownGuardRead(simEnv: SimEnvironment, token: Token, varName: string = token.txt) {
    const guard = simEnv.unknownGuard;
    if (guard === undefined || !guard.active) return;
    const varDef = getWordDefinition(token.context, varName);
    if (varDef === undefined || varDef.type !== "value") return;
    const key = definitionKey(varDef.token);
    const unknown = guard.unknown.get(key);
    if (unknown !== undefined) {
        const param = guard.currentParam !== undefined
            ? ` parameter '${guard.currentParam}'` : "";
        throw new MacroCompileError(
            `'${guard.macroName}'${param} needs a compile-time known value, but '${unknown.name}' ${unknown.reason}`,
            guard.macroCallLoc);
    }
    if (guard.transported.has(key)) {
        const record = (readKey: string, name: string) => {
            if (!S.macroTransportedReads.some(read =>
                read.key === readKey && read.loc === guard.macroCallLoc)) {
                S.macroTransportedReads.push({
                    key: readKey, name, macroName: guard.macroName,
                    paramName: guard.currentParam, loc: guard.macroCallLoc,
                });
            }
        };
        record(key, varDef.token.txt);
        for (const dep of guard.dependencies.get(key) ?? []) {
            const depName = guard.transported.get(dep)?.name;
            if (depName !== undefined) record(dep, depName);
        }
    }
}

export function unknownGuardWrite(simEnv: SimEnvironment, token: Token, varName: string = token.txt) {
    const guard = simEnv.unknownGuard;
    if (guard === undefined || !guard.active) return;
    const varDef = getWordDefinition(token.context, varName);
    if (varDef === undefined || varDef.type !== "value") return;
    const key = definitionKey(varDef.token);
    guard.unknown.delete(key);
    guard.transported.delete(key);
}

export function unknownGuardRuntime(simEnv: SimEnvironment, what: string) {
    const guard = simEnv.unknownGuard;
    if (guard === undefined || !guard.active) return;
    const param = guard.currentParam !== undefined
        ? ` parameter '${guard.currentParam}'` : "";
    throw new MacroCompileError(
        `'${guard.macroName}'${param} needs a compile-time known value, but ${what} has no compile-time value`,
        guard.macroCallLoc);
}

// Syntax values in the simulator: the macro holds one
// opaque numeric handle, the immutable AST snapshot lives
// in simEnv.syntaxValues. Registering the same snapshot
// twice yields two handles; splicing clones the tree, so
// the copies expand independently.
export function registerSyntaxValue(simEnv: SimEnvironment, token: Token): number {
    const handle = ++simEnv.nextSyntaxHandle;
    simEnv.syntaxValues.set(handle, token);
    return handle;
}

export function syntaxValueToken(simEnv: SimEnvironment, handle: number, at: Token): Token {
    const token = simEnv.syntaxValues.get(handle);
    if (token === undefined) {
        throw new MacroCompileError(
            `this Syntax value does not come from a capture or a !syntax template`,
            at.loc);
    }
    return token;
}

// Push an array Syntax pair (length, address) whose
// elements are handles to the given snapshots, one
// 8-byte slot each like every simulator scalar element.
export function pushSyntaxArray(simEnv: SimEnvironment, elements: Token[]) {
    const address = simEnv.heapTop;
    simEnv.heapTop += elements.length * 8;
    elements.forEach((element, i) => {
        storeNumberOnHeap(simEnv, registerSyntaxValue(simEnv, element), address + i * 8);
    });
    simEnv.dataStack.push(elements.length);
    simEnv.dataStack.push(address);
}

// Read one variable's raw simulator slots for the parser's
// !syntax template builder: pair types as [length,
// address], scalars (Syntax handle included) as [value],
// 2Long/S2Long as [hi, lo]. Unknown guard applies, as for
// a template interpolation.
export function simReadVariable(simEnv: SimEnvironment, token: Token, context: Context, varName: string): { type: ValueType, values: number[] } | undefined {
    const varDef = getWordDefinition(context, varName);
    if (varDef === undefined || varDef.type !== "value") return undefined;
    unknownGuardRead(simEnv, token, varName);
    const type = varDef.internalType;
    const pair = type === "string"
        || (type instanceof Array && (type[0] === "word" || isArrayLikeType(type)));
    if (varDef.global) {
        const addr = simEnv.vars[globalVarKey(varName)];
        if (addr === undefined) {
            logError(token.loc, `'${token.txt}' vars is undefined`);
            exit();
        }
        if (pair) {
            return {
                type,
                values: [readNumberFromHeap(simEnv, addr + 8), readNumberFromHeap(simEnv, addr)],
            };
        }
        if (isPair64Type(type)) {
            return {
                type,
                values: [readNumberFromHeap(simEnv, addr + 8), readNumberFromHeap(simEnv, addr)],
            };
        }
        return { type, values: [readNumberFromHeap(simEnv, addr)] };
    }
    const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, "sim");
    const index = simGetIndexFromOffsetAndLevel(simEnv, token.context!, offset, levelToSkip);
    if (pair || isPair64Type(type)) {
        const top = simEnv.ctxStack.at(index);
        const second = simEnv.ctxStack.at(index - 1);
        if (top === undefined || second === undefined) {
            logError(token.loc, `'${token.txt}' value in the context stack at position ${index} is undefined`);
            exit();
        }
        return { type, values: [second, top] };
    }
    const value = simEnv.ctxStack.at(index);
    if (value === undefined) {
        logError(token.loc, `'${token.txt}' value in the context stack at position ${index} is undefined`);
        exit();
    }
    return { type, values: [value] };
}

// --show-macro-expansion hook: an assignment to a local of
// the traced macro body, decoded from the data stack before
// the store pops it. Only the macro body's own locals
// count: the enclosing ref_block must be the macro
// definition, so a helper function the body calls (streq
// inside case) does not leak its locals into the trace.
export function traceMacroAssignment(simEnv: SimEnvironment, token: Token, varName: string = token.txt) {
    const trace = simEnv.macroTrace;
    if (trace === undefined) return;
    let enclosing: Token | undefined = token.parent;
    while (enclosing !== undefined && enclosing.type !== "ref_block") {
        enclosing = enclosing.parent;
    }
    if (enclosing === undefined) return;
    const enclosingParams = enclosing.childs.filter(isParameter).map(t => t.txt);
    if (!trace.paramNames.every(name => enclosingParams.includes(name))) return;
    const varDef = getWordDefinition(token.context, varName);
    if (varDef === undefined || varDef.type !== "value" || varDef.global) return;
    const stack = simEnv.dataStack;
    const top = stack.at(-1) ?? 0;
    const second = stack.at(-2) ?? 0;
    let value: string;
    const out = varDef.out;
    if (isSyntaxType(out)) {
        const node = simEnv.syntaxValues.get(top);
        value = node === undefined ? "<Syntax>" : tokenToString(node);
    } else if (isArraySyntaxType(out)) {
        const elements: string[] = [];
        for (let i = 0; i < second; i++) {
            const handle = readNumberFromHeap(simEnv, top + i * 8);
            const node = simEnv.syntaxValues.get(handle);
            elements.push(node === undefined ? "<Syntax>" : tokenToString(node));
        }
        value = elements.join(" ");
    } else if (out instanceof Array && out[0] === "array" && out[1] instanceof Array && out[1][0] === "word") {
        const words: string[] = [];
        for (let i = 0; i < second; i++) {
            const tokenAdd = readNumberFromHeap(simEnv, top + i * 16);
            const tokenLen = readNumberFromHeap(simEnv, top + i * 16 + 8);
            words.push(readStringFromHeap(simEnv, tokenAdd, tokenLen));
        }
        value = words.join(" ");
    } else if (out === "string") {
        value = JSON.stringify(readStringFromHeap(simEnv, top, second));
    } else if (out instanceof Array && out[0] === "word") {
        value = readStringFromHeap(simEnv, top, second);
    } else if (out === "bool") {
        value = top !== 0 ? "true" : "false";
    } else if (out instanceof Array) {
        value = `${second} ${top}`;
    } else {
        value = String(top);
    }
    trace.onAssign(varName, value);
}

export function getValueDefinition(token: Token): VarDefinitionValue {

    const valueDef = getWordDefinition(token.context, token.txt);
    if (valueDef === undefined) {
        logError(token.loc, `can't find variable definition for '${token.txt}', compiler error`);
        exit();
    }
    if (valueDef?.type === "function" || valueDef?.type === "struct" || valueDef?.type === "derived") {
        logError(token.loc, `the word '${token.txt}' should refer to a value not a function or a struct`);
        exit();
    }
    return valueDef;
}

export function simSetWordPointedByTOS(simEnv: SimEnvironment, varType: ValueType, offset: number) {
    varType = representationType(varType);

    switch (varType) {
        case "number":
        case "byte":
        case "long":
        case "sbyte":
        case "snumber":
        case "slong":
        case "addr":
        case "bool": {
            const value = wrapForType(varType, stackPop(simEnv));
            const address = stackPop(simEnv) + offset;
            storeNumberOnHeap(simEnv, value, address);
        } break;

        case "2long":
        case "s2long": {
            const lo = stackPop(simEnv); const hi = stackPop(simEnv);
            const address = stackPop(simEnv) + offset;
            storeNumberOnHeap(simEnv, lo, address);
            storeNumberOnHeap(simEnv, hi, address + 8);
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

export function simGetWordPointedByTOS(simEnv: SimEnvironment, varType: ValueType, offset: number) {
    varType = representationType(varType);
    switch (varType) {
        case "number":
        case "bool":
        case "byte":
        case "long":
        case "sbyte":
        case "snumber":
        case "slong":
        case "addr": {
            const address = stackPop(simEnv) + offset;
            simEnv.dataStack.push(wrapForType(varType, readNumberFromHeap(simEnv, address)));
        } break;
        case "2long":
        case "s2long": {
            const address = stackPop(simEnv) + offset;
            simEnv.dataStack.push(readNumberFromHeap(simEnv, address + 8));
            simEnv.dataStack.push(readNumberFromHeap(simEnv, address));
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

export function simSetWordGlobal(simEnv: SimEnvironment, varType: ValueType, varName: string) {
    varType = representationType(varType);
    switch (varType) {
        case "number":
        case "byte":
        case "long":
        case "sbyte":
        case "snumber":
        case "slong":
        case "bool":
        case "addr": {
            simEnv.vars[varName] = storeNumberOnHeap(simEnv, wrapForType(varType, stackPop(simEnv)), simEnv.vars[varName]);
            return;
        }
        case "2long":
        case "s2long": {
            const lo = stackPop(simEnv); const hi = stackPop(simEnv);
            if (simEnv.vars[varName] === undefined) {
                simEnv.vars[varName] = storeNumberOnHeap(simEnv, lo, undefined);
                storeNumberOnHeap(simEnv, hi, undefined);
            } else {
                storeNumberOnHeap(simEnv, lo, simEnv.vars[varName]);
                storeNumberOnHeap(simEnv, hi, simEnv.vars[varName] + 8);
            }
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

export function simSetWordLocal(simEnv: SimEnvironment, varType: ValueType, indexInStack: number) {
    varType = representationType(varType);
    switch (varType) {
        case "number":
        case "bool":
        case "byte":
        case "long":
        case "sbyte":
        case "snumber":
        case "slong":
        case "addr":
            const valueToStore = wrapForType(varType, stackPop(simEnv));
            simEnv.ctxStack[indexInStack] = valueToStore;
            return;
        case "2long":
        case "s2long": {
            const lo = stackPop(simEnv); const hi = stackPop(simEnv);
            simEnv.ctxStack[indexInStack] = lo;
            simEnv.ctxStack[indexInStack - 1] = hi;
            return;
        }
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

export function simGetWordGlobal(simEnv: SimEnvironment, token: Token, varType: ValueType, varName: string) {
    varType = representationType(varType);

    switch (varType) {
        case "number":
        case "bool":
        case "byte":
        case "long":
        case "sbyte":
        case "snumber":
        case "slong":
        case "addr": {
            const addr = simEnv.vars[varName];
            if (addr === undefined) {
                logError(token.loc, `'${token.txt}' vars is undefined`);
                exit();
            }
            simEnv.dataStack.push(readNumberFromHeap(simEnv, addr));
        } break;

        case "2long":
        case "s2long": {
            const addr = simEnv.vars[varName];
            if (addr === undefined) { logError(token.loc, `'${token.txt}' vars is undefined`); exit(); }
            simEnv.dataStack.push(readNumberFromHeap(simEnv, addr + 8));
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

export function simGetWordLocal(simEnv: SimEnvironment, token: Token, varType: ValueType, indexInStack: number) {
    varType = representationType(varType);

    switch (varType) {
        case "number":
        case "bool":
        case "byte":
        case "long":
        case "sbyte":
        case "snumber":
        case "slong":
        case "addr":
            const valueToPush = simEnv.ctxStack.at(indexInStack);
            if (valueToPush === undefined) {
                logError(token.loc, `'${token.txt}' value in the context stack at position ${indexInStack} is undefined`);
                exit();
            }
            simEnv.dataStack.push(valueToPush);
            return;
        case "2long":
        case "s2long": {
            const lo = simEnv.ctxStack.at(indexInStack);
            const hi = simEnv.ctxStack.at(indexInStack - 1);
            if (lo === undefined || hi === undefined) { logError(token.loc, `'${token.txt}' value undefined`); exit(); }
            simEnv.dataStack.push(hi);
            simEnv.dataStack.push(lo);
            return;
        }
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

// Globals live in simEnv.vars under their asm name
// (V_<name>, alias resolved to the original), the same key
// simSetWordGlobal/simGetWordGlobal are called with.
function globalVarKey(varName: string): string {
    return "V_" + (S.definitionAliasRegistry.get(varName)?.originalName ?? varName);
}

// Value of one {name} interpolation inside a template token,
// with provenance. Array Word and Word values keep the
// metadata of their elements (segments flattened with
// offsets); scalar and string values are synthetic at the
// macro call site. Returns undefined when the name is not
// defined in the macro context: the interpolation then stays
// literal, which is how a macro generating another macro
// writes the inner macro's {e}.
//
// Nested splice: a {name} token captured by the expansion
// now running was written in the enclosing macro, not in
// this one, so it also stays literal here and resolves
// when the enclosing macro materialises it, in the context
// where it was written, however many captures transport it
// in between (cond/case arms carrying campi: '[ {campi} ]
// out of aggiusta). The token's provenance says which
// expansion captured it (origin source, that expansion id,
// cap mark outside nested word_blocks); evaluating it here
// would read the slot of a same-named definition carried
// into this expansion program, or no slot at all. Each
// capture defers the splice one level outward, so the
// search is the linear walk of the expansion chain and
// stops at the ring the splice was written in. A splice
// no ring defines stays literal into the expansion output
// and fails there with the arrow on the splice token.
function simGetInterpolationValue(simEnv: SimEnvironment, token: Token, context: Context, varName: string): { text: string, metadata: WordMetadata, segments: WordSegment[] } | undefined {
    if (simEnv.compileTimeMacro
        && token.metadata?.origin === "source"
        && token.metadata.expansionId === simEnv.expansionId) return undefined;
    const varDef = getWordDefinition(context, varName);
    if (varDef === undefined) return undefined;
    if (varDef.type === "value") unknownGuardRead(simEnv, token, varName);
    const varType = varDef.internalType;
    if (isSyntaxType(varType) || isArraySyntaxType(varType)) {
        throw new MacroCompileError(
            `{${varName}} holds a Syntax value: splice it in a !syntax template, not in a quoted word template`,
            token.loc);
    }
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
        const addr = simEnv.vars[globalVarKey(varName)];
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

    if (isPair64Type(varType)) {
        const lo = varDef.global ? readNumberFromHeap(simEnv, simEnv.vars[globalVarKey(varName)])
            : simEnv.ctxStack.at(simGetIndexFromOffsetAndLevel(simEnv, token.context!, getWordOffsetAndLevel(token, varName, "sim").offset, getWordOffsetAndLevel(token, varName, "sim").levelToSkip));
        const hi = varDef.global ? readNumberFromHeap(simEnv, simEnv.vars[globalVarKey(varName)] + 8)
            : simEnv.ctxStack.at(simGetIndexFromOffsetAndLevel(simEnv, token.context!, getWordOffsetAndLevel(token, varName, "sim").offset, getWordOffsetAndLevel(token, varName, "sim").levelToSkip) - 1);
        const raw = (BigInt((hi ?? 0) >>> 0) << 32n) | BigInt((lo ?? 0) >>> 0);
        return plain(String(signedValue(varType, raw)) + (varType === "s2long" ? " !s2l" : " !2l"));
    }
    if (varType === "slong") return plain(String(signedValue(varType, BigInt(scalar ?? 0))) + " !sl");
    if (varType === "sbyte") return plain(String(signedValue(varType, BigInt(scalar ?? 0))) + " !sb");
    if (varType === "snumber") return plain(String(signedValue(varType, BigInt(scalar ?? 0))) + " !sn");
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

// Exact splice {name} of an array Word inside a quoted
// block being built: its elements become separate elements
// of the new block, flat, each with its own provenance.
// This is what lets a macro accumulate code declaratively,
// campi: '[ {campi} '{nome} {valore} ], instead of joining
// the elements into one textual element (which loses the
// element boundaries, and with them quotes and lit-words
// when the result is spliced again). Only an untyped
// array Word any accumulator splices flat: a parameter
// capture (array Word Bool, array Word any branch, ...) is
// one grouped expression and must keep its boundary, or
// either/clamp expansions lose their grouping. Returns
// undefined when
// the token is not exactly such a splice.
export function spliceArrayWordElements(simEnv: SimEnvironment, token: Token, context: Context): { text: string, metadata: WordMetadata }[] | undefined {
    if (token.type !== "word") return undefined;
    const varNames = getVarNamesInText(token.txt);
    if (varNames.length !== 1 || token.txt !== "{" + varNames[0] + "}") return undefined;
    const varName = varNames[0];
    // Nested splice, as in simGetInterpolationValue: a
    // {name} captured by the expansion now running was
    // written in the enclosing macro and stays literal
    // here, resolving when that macro materialises it.
    // A grouped Syntax body flattened into an array Word
    // capture can surface the splice as a direct element
    // of the capture word_block, where this exact-splice
    // path would otherwise evaluate it against the
    // transported initializer (campi in aggiusta).
    if (simEnv.compileTimeMacro
        && token.metadata?.origin === "source"
        && token.metadata.expansionId === simEnv.expansionId) return undefined;
    const varDef = getWordDefinition(context, varName);
    if (varDef === undefined) return undefined;
    const varType = varDef.internalType;
    if (!(varDef.type === "value" && !isParameter(varDef.token)
        && varType instanceof Array && isArrayLikeType(varType)
        && varType[1] instanceof Array && varType[1][0] === "word"
        && varType[1][1] === "any")) return undefined;

    let arrAddress: number, arrLen: number;
    if (varDef.global) {
        const addr = simEnv.vars[globalVarKey(varName)];
        if (addr === undefined) return undefined;
        arrAddress = readNumberFromHeap(simEnv, addr);
        arrLen = readNumberFromHeap(simEnv, addr + 8);
    } else {
        const { offset, levelToSkip } = getWordOffsetAndLevel(token, varName, "sim");
        const addressInStack = simGetIndexFromOffsetAndLevel(simEnv, token.context!, offset, levelToSkip);
        const address = simEnv.ctxStack.at(addressInStack);
        const length = simEnv.ctxStack.at(addressInStack - 1);
        if (address === undefined || length === undefined) return undefined;
        arrAddress = address;
        arrLen = length;
    }

    const synthetic = syntheticWordMetadata(simEnv, token);
    const elements: { text: string, metadata: WordMetadata }[] = [];
    for (let i = 0; i < arrLen; i++) {
        const elemAddr = readNumberFromHeap(simEnv, arrAddress + i * 16);
        const elemLen = readNumberFromHeap(simEnv, arrAddress + i * 16 + 8);
        elements.push({
            text: readStringFromHeap(simEnv, elemAddr, elemLen),
            metadata: lookupWordMetadata(simEnv, elemAddr, elemLen) ?? synthetic,
        });
    }
    return elements;
}

export function simGetWordValue(simEnv: SimEnvironment, token: Token, context: Context): string {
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
export function materializeTemplateToken(simEnv: SimEnvironment, token: Token, context: Context): { text: string, metadata: WordMetadata } {
    const joinParts = (parts: { text: string, metadata: WordMetadata }[], separator: string | string[]) => {
        let text = "";
        const segments: WordSegment[] = [];
        parts.forEach((part, i) => {
            if (i > 0) text += Array.isArray(separator) ? separator[i - 1] : separator;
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
    // A flat field path (base, arrow, field tokens not
    // yet grouped) materialises attached, s/nome, so
    // re-tokenising reads the path and not a division.
    const joinTokenParts = (tokens: Token[]) => joinParts(
        tokens.map(child => materializeTemplateToken(simEnv, child, context)),
        tokens.slice(1).map((child, i) =>
            child.type === "arrow" || tokens[i].type === "arrow" ? "" : " "));

    // A group node inside a template (a splice inside quoted
    // code for a generated macro) materialises as its childs
    // joined by spaces, keeping their provenance segments and
    // the group boundary.
    if (token.type === "group") {
        const joined = joinTokenParts(token.childs);
        const groupId = token.metadata?.groupId ?? ++S.macroGroupIndex;
        const segments = joined.segments.map(seg => ({
            ...seg,
            metadata: { ...seg.metadata, groupId: seg.metadata.groupId ?? groupId },
        }));
        return { text: joined.text, metadata: { ...born, segments, groupId } };
    }

    if (isABlock(token)) {
        if (token.type === "prog") {
            const joined = joinTokenParts(token.childs);
            return { text: joined.text, metadata: { ...born, segments: joined.segments } };
        }
        const prefix = token.type === "ref_block" ? ":[" : token.type === "word_block" ? "'[" : "[";
        // tokenToString puts no space after the prefix or
        // before the closing bracket; rebuild exactly.
        const inner = joinTokenParts(token.childs);
        const segments: WordSegment[] = [
            { start: 0, end: prefix.length, metadata: born },
            ...inner.segments.map(seg => ({ start: seg.start + prefix.length, end: seg.end + prefix.length, metadata: seg.metadata })),
            { start: prefix.length + inner.text.length, end: prefix.length + inner.text.length + 1, metadata: born },
        ];
        const text = prefix + inner.text + "]";
        return { text, metadata: { ...born, segments } };
    }
    if (token.childs.length > 0) {
        const childParts = token.childs.map(child => materializeTemplateToken(simEnv, child, context));
        let parts: { text: string, metadata: WordMetadata }[];
        let separators: string | string[] = " ";
        if (token.type === "arrow" && childParts.length === 2) {
            // Field path, attached: base/field. A base
            // that is not a plain name or path keeps its
            // brackets, as in tokenToString.
            const base = token.childs[0];
            parts = base.type === "word" || base.type === "arrow"
                ? [childParts[0], literalPart("/"), childParts[1]]
                : [literalPart("["), childParts[0], literalPart("]/"), childParts[1]];
            separators = parts.length === 3 ? ["", ""] : ["", "", ""];
        } else if (token.type === "set_arrow" && childParts.length === 3) {
            const base = token.childs[0];
            parts = base.type === "word" || base.type === "arrow"
                ? [childParts[0], literalPart("/"), childParts[1], literalPart(":"), childParts[2]]
                : [literalPart("["), childParts[0], literalPart("]/"), childParts[1], literalPart(":"), childParts[2]];
            separators = parts.length === 5
                ? ["", "", "", " "] : ["", "", "", "", " "];
        } else if (token.type === "asm" && token.asmOut !== undefined && token.asmOut !== "void") {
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
        const joined = joinParts(parts, separators);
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
    | { kind: "scalar", value: bigint }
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
    return { kind: "scalar", value: simPopTyped(simEnv, type) };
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
    if (isPair64Type(type)) {
        return { kind: "scalar", value: (BigInt(readNumberFromHeap(simEnv, slot + 8) >>> 0) << 32n) | BigInt(readNumberFromHeap(simEnv, slot) >>> 0) };
    }
    return { kind: "scalar", value: BigInt(Math.trunc(readNumberFromHeap(simEnv, slot))) & maskForType(type) };
}

function simFormatPrintValue(
    simEnv: SimEnvironment, context: Context, type: ValueType,
    rep: PrintRep, mode: number, indent: number,
): string {
    const labels = mode === 0 || mode === 2;
    const vertical = mode >= 2;
    const pad = "  ".repeat(indent);
    if (type === "bool") return rep.kind === "scalar" && rep.value !== 0n ? "Y" : "N";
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
    return rep.kind === "scalar" ? String(signedValue(type, rep.value)) : "";
}

export function simPrintValue(simEnv: SimEnvironment, token: Token, type: ValueType, mode: number) {
    const rep = simPrintRepFromStack(simEnv, type);
    const text = simFormatPrintValue(simEnv, token.context!, type, rep, mode, 0);
    for (let i = 0; i < text.length; i++) emit(simEnv, text.charCodeAt(i));
    if (mode >= 2) emit(simEnv, 10);
}

export function simGetAddressOfStaticContext(simEnv: SimEnvironment, caller: Token, callee: Token): number {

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

export function simGetIndexFromOffsetAndLevel(simEnv: SimEnvironment, context: Context, offset: number, levelToSkip: number): number {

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

export function simGetValueFromOffsetAndLevel(simEnv: SimEnvironment, context: Context, offset: number, levelToSkip: number): number {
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
export function comparisonSimOperands(token: Token, a: number, b: number): [number, number] {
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

export function bitwiseSimValue(type: TokenType, a: number, b: number, outType: ValueType): number {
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
        case "shr": result = y >= BigInt(width) ? 0n
            : isSignedType(outType) ? (signedValue(outType, x) >> y) : x >> y; break;
        default: result = 0n;
    }
    return Number(result & mask);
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
        // Template introduction mark: a token authored in
        // a template materialised during this expansion
        // carries tpl:<expansionId>, even when an inner
        // macro capture had re-marked it source relative
        // to that inner expansion (either branch building
        // a result template). Spliced captured values do
        // not pass through here, so they never gain the
        // template mark and stay uncaptured.
        // A token captured by this very expansion is caller
        // code materialised as data, not template-authored:
        // it must not gain the template mark, or a caller
        // tmp would bind to the template's tmp (clamp).
        const capturedHere = token.metadata.marks?.includes(`cap:${simEnv.expansionId}`);
        const marks = simEnv.compileTimeMacro && !capturedHere
            ? [...(token.metadata.marks ?? []), `tpl:${simEnv.expansionId}`]
            : token.metadata.marks;
        return {
            ...token.metadata,
            marks,
            // A groupId is the splice boundary of one
            // expansion output; carried into a later
            // expansion as data (a template quoted inside
            // an either branch, materialised by the outer
            // macro) it is stale: honouring it would wrap
            // only part of the new expression in a group
            // (the interpolated scalar carries no groupId),
            // leaving an infix operator without its left
            // operand. A group node materialising its own
            // boundary re-adds it explicitly.
            groupId: token.metadata.expansionId === simEnv.expansionId
                ? token.metadata.groupId : undefined,
            ...(token.asmIns !== undefined ? { asmIns: token.asmIns } : {}),
        };
    }
    return {
        loc: token.loc,
        origin: simEnv.compileTimeMacro ? "template" : "source",
        expansionId: simEnv.expansionId,
        scope: token.context,
        asmIns: token.asmIns,
        marks: simEnv.compileTimeMacro ? [`tpl:${simEnv.expansionId}`] : undefined,
    };
}

export function syntheticWordMetadata(simEnv: SimEnvironment, token: Token): WordMetadata {
    return {
        loc: simEnv.macroCallLoc ?? token.loc,
        origin: "synthetic",
        expansionId: simEnv.expansionId,
        scope: token.context,
    };
}

// Simulator memory used to be a fresh 640 MB array on every
// macro expansion (and again in the prog prelude): allocation
// and GC of those arrays, plus re-storing the whole string
// table char by char, was most of the simulator cost in
// compile-time macro execution. Memory now starts small and
// grows on demand up to the same 640 MB cap, so heap layout
// and the out-of-memory limit are unchanged.
export const SIM_MEMORY_INITIAL = 64 * 1024;

export const SIM_MEMORY_MAX = 640 * 1024 * 1024;

export function ensureSimMemory(simEnv: SimEnvironment, end: number) {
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

export function stringTableHeapImage(): { bytes: Uint8Array, offsets: number[] } {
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

export function storeNumberOnHeap(simEnv: SimEnvironment, num: number, address: number | undefined): number {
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

// 2Long/S2Long travel as two 32-bit cells [hi below, lo TOS],
// exact in JS numbers; BigInt only transiently in operations.
export function simPush64(simEnv: SimEnvironment, value: bigint) {
    const v = value & ((1n << 64n) - 1n);
    simEnv.dataStack.push(Number(v >> 32n));
    simEnv.dataStack.push(Number(v & 0xffffffffn));
}
export function simPop64(simEnv: SimEnvironment): bigint {
    const lo = BigInt(stackPop(simEnv) >>> 0);
    const hi = BigInt(stackPop(simEnv) >>> 0);
    return (hi << 32n) | lo;
}
export function simPushTyped(simEnv: SimEnvironment, type: ValueType, value: bigint) {
    if (isPair64Type(type)) { simPush64(simEnv, value); return; }
    simEnv.dataStack.push(Number(value & maskForType(type)));
}
export function simPopTyped(simEnv: SimEnvironment, type: ValueType): bigint {
    if (isPair64Type(type)) return simPop64(simEnv);
    return BigInt(Math.trunc(stackPop(simEnv))) & maskForType(type);
}
// Convert raw bits from one integer type to another:
// sign-extend signed sources, zero-extend unsigned, mask.
export function convertRaw(from: ValueType, to: ValueType, raw: bigint): bigint {
    const v = signedValue(from, raw & maskForType(from));
    return v & maskForType(to);
}
export function emit(simEnv: SimEnvironment, code: number) {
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
        case "slong":
            simEnv.dataStack.push(getLongFromLiteral(ast.txt));
            break;
        case "sbyte":
            simEnv.dataStack.push(getNumberFromLiteral(ast.txt) & 255);
            break;
        case "snumber":
            simEnv.dataStack.push(getNumberFromLiteral(ast.txt));
            break;
        case "2long":
        case "s2long":
            simPush64(simEnv, BigInt(ast.txt));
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

// Returns the macro expansion when returnOutput is set:
// word+metadata for a quoted template macro (metadata
// design step 2: the simulator no longer returns a string
// to re-tokenise), one Syntax tree for a macro returning
// Syntax; an empty word list when running the program as
// target.
export function sim(vocabulary: Vocabulary, ast: Token, returnOutput: boolean, simEnvironment?: SimEnvironment, forceExecute = false, debug = false, compileTimeMacro = false, expansionId = 0, macroCallLoc?: Location, unknownGuard?: SimEnvironment["unknownGuard"], macroTrace?: SimEnvironment["macroTrace"], syntaxTemplate?: SimEnvironment["syntaxTemplate"]): MacroExpansionResult {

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
        fieldStructTypes: new Map(),
        syntaxValues: new Map(),
        nextSyntaxHandle: 0,
        syntaxTemplate,
        expansionId,
        macroCallLoc,
        unknownGuard,
        macroTrace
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
        // Unknown guard activation: scope preparation (the
        // transported definitions before the call) runs
        // unguarded, so an initializer reading a parameter
        // does not reject a macro that never depends on it.
        // Entering the call subtree -- arguments first, then
        // the macro body through the call jump -- activates
        // the guard for the rest of the expansion; the call
        // is the last token of the expansion program.
        const guard = simEnv.unknownGuard;
        if (guard !== undefined && guard.callToken !== undefined) {
            let node: Token | undefined = simEnv.pc;
            let childIndex = -1;
            while (node !== undefined && node !== guard.callToken) {
                if (node.parent === guard.callToken) childIndex = node.index ?? -1;
                node = node.parent;
            }
            if (node === guard.callToken) {
                guard.active = true;
                guard.currentParam = childIndex >= 0
                    ? guard.paramNames[childIndex] : undefined;
            }
        }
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
            if (jumpInstruction) {
                const [tokenToJump, theNextOne] = jumpInstruction;
                // A recursive sim (a record component
                // expression) can start on a bare call:
                // 'a closed, no brackets. That call token
                // is the root ast and its sim returns the
                // jump into the function body, so the
                // root-executed check must not break
                // before following it -- breaking there
                // left the argument (or nothing, for a
                // zero-argument call) as the field value.
                // Symmetrically, the callee's return jump
                // lands back on the root call token with
                // theNextOne set: that is this sim done,
                // not a step to the root's sibling or
                // parent, which belong to the outer walk.
                if (theNextOne && tokenToJump === ast) break;
                simEnv.pc = tokenToJump;
                returnedFromChilds = theNextOne ? nextToken() : false;
            } else if (simEnv.pc === ast) {
                // the program just executed the token passed as a start
                // we are done here
                break;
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
        const outType = callElement.out;
        if (outType === undefined) {
            logError(callElement.loc, `the return type of '${callElement.txt}' is undefined`);
            exit();
        }
        if (isSyntaxType(outType)) {
            if (simEnv.dataStack.length !== 1) {
                logError(callElement.loc, `the call '${callElement.txt}' did not return a Syntax value`);
                exit();
            }
            return {
                kind: "syntax",
                token: syntaxValueToken(simEnv, stackPop(simEnv), callElement),
            };
        }
        if (simEnv.dataStack.length !== 2) {
            logError(callElement.loc, `the call '${callElement.txt}' did not return a lit block`);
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
        const ret: { text: string, metadata: WordMetadata }[] = [];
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
        return { kind: "words", words: ret };
    }
    return { kind: "words", words: [] };
}
