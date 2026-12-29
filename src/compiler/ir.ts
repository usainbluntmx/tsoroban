import type {
  Expr,
  MethodDecl,
  Stmt,
  SubsetAST,
} from "./ast.js";
import { isMap, type Durability, type TypeRef } from "./types.js";

export interface IRField {
  name: string;
  type: TypeRef;
  /** Optional @event field: emitted as Option<T>. */
  optional?: boolean;
}

export interface IRStruct {
  name: string;
  fields: IRField[];
}

export interface IREnumVariant {
  name: string;
  fields: { name: string; type: TypeRef }[];
}

export interface IREnum {
  name: string;
  variants: IREnumVariant[];
}

export interface IRClientMethod {
  name: string;
  params: { name: string; type: TypeRef }[];
  returnType: TypeRef;
}

export interface IRClient {
  name: string;
  methods: IRClientMethod[];
}

export interface IREvent {
  name: string;
  fields: IRField[];
}

export interface IRErrorEnum {
  name: string;
  variants: { name: string; value: number }[];
}

export interface IRStateField {
  name: string;
  rustVariant: string;
  durability: Durability;
  type: TypeRef;
  isMap: boolean;
  keyType?: TypeRef;
  valueType?: TypeRef;
}

export interface IRFunction {
  name: string;
  rustName: string;
  isConstructor: boolean;
  params: { name: string; type: TypeRef }[];
  returnType: TypeRef;
  returnsResult: boolean;
  /** Every exit path calls requireAuth(); used by generated negative auth tests. */
  authRequired?: boolean;
  body: Stmt[];
}

export interface IRFeatures {
  usesTokenTransfer: boolean;
  usesContractAddress: boolean;
  usesNow: boolean;
  usesInstance: boolean;
  usesPersistent: boolean;
  usesTemporary: boolean;
  usesEvents: boolean;
  usesErrors: boolean;
}

export interface ContractIR {
  name: string;
  errorEnum?: IRErrorEnum;
  enums: IREnum[];
  clients: IRClient[];
  structs: IRStruct[];
  events: IREvent[];
  state: IRStateField[];
  functions: IRFunction[];
  features: IRFeatures;
}

export function pascalCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join("");
}

function expressionCanThrow(expr: Expr): boolean {
  switch (expr.kind) {
    case "call":
      if (expr.throwsError === true) return true;
      if (expr.callee.kind === "prop" && expressionCanThrow(expr.callee.object)) return true;
      return expr.args.some(expressionCanThrow);
    case "prop":
      return expressionCanThrow(expr.object);
    case "binary":
    case "nullish":
      return expressionCanThrow(expr.left) || expressionCanThrow(expr.right);
    case "unary":
      return expressionCanThrow(expr.operand);
    case "object":
      return expr.props.some((prop) => expressionCanThrow(prop.value));
    case "array":
      return expr.elements.some(expressionCanThrow);
    default:
      return false;
  }
}

export function containsThrow(stmts: Stmt[]): boolean {
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case "throw":
        return true;
      case "if":
        if (expressionCanThrow(stmt.test)) return true;
        if (containsThrow(stmt.then)) return true;
        if (stmt.else && containsThrow(stmt.else)) return true;
        break;
      case "while":
        if (expressionCanThrow(stmt.test)) return true;
        if (containsThrow(stmt.body)) return true;
        break;
      case "for":
        if (stmt.init && containsThrow([stmt.init])) return true;
        if (expressionCanThrow(stmt.test)) return true;
        if (stmt.update && containsThrow([stmt.update])) return true;
        if (containsThrow(stmt.body)) return true;
        break;
      case "forOf":
        if (expressionCanThrow(stmt.iterable)) return true;
        if (containsThrow(stmt.body)) return true;
        break;
      case "switch":
        if (expressionCanThrow(stmt.selector)) return true;
        if (stmt.cases.some((item) => containsThrow(item.body))) return true;
        if (stmt.defaultBody && containsThrow(stmt.defaultBody)) return true;
        break;
      case "var":
        if (expressionCanThrow(stmt.init)) return true;
        break;
      case "assign":
        if (expressionCanThrow(stmt.value)) return true;
        break;
      case "expr":
        if (expressionCanThrow(stmt.expr)) return true;
        break;
      case "return":
        if (stmt.value && expressionCanThrow(stmt.value)) return true;
        break;
      default:
        break;
    }
  }
  return false;
}

export function buildIR(ast: SubsetAST): ContractIR {
  const contract = ast.contract;
  if (!contract) throw new Error("cannot build IR without a @contract class");

  const errorEnumDecl = ast.errorEnums[0];
  const errorEnum: IRErrorEnum | undefined = errorEnumDecl
    ? {
        name: errorEnumDecl.name,
        variants: errorEnumDecl.variants.map((variant) => ({
          name: variant.name,
          value: variant.value as number,
        })),
      }
    : undefined;

  const state: IRStateField[] = contract.fields.map((field) => {
    const isMapField = isMap(field.type);
    return {
      name: field.name,
      rustVariant: pascalCase(field.name),
      durability: field.durability,
      type: field.type,
      isMap: isMapField,
      ...(isMapField
        ? { keyType: field.type.args[0], valueType: field.type.args[1] }
        : {}),
    };
  });

  const functions: IRFunction[] = contract.methods.map((method: MethodDecl) => ({
    name: method.name,
    rustName: method.isConstructor ? "__constructor" : method.name,
    isConstructor: method.isConstructor,
    params: method.params.map((param) => ({ name: param.name, type: param.type })),
    returnType: method.returnType,
    returnsResult: containsThrow(method.body),
    ...(method.authRequired === true ? { authRequired: true } : {}),
    body: method.body,
  }));

  const features: IRFeatures = {
    usesTokenTransfer: false,
    usesContractAddress: false,
    usesNow: false,
    usesInstance: state.some((field) => field.durability === "instance"),
    usesPersistent: state.some((field) => field.durability === "persistent"),
    usesTemporary: state.some((field) => field.durability === "temporary"),
    usesEvents: ast.events.length > 0,
    usesErrors: functionReturnsResult(functions) || errorEnum !== undefined,
  };

  for (const fn of functions) {
    scanStmts(fn.body, features);
  }
  // A function that throws turns into Result<_, _>, so errors are used even without a
  // state read; keep the flag consistent with what the emitter will reference.
  if (functions.some((fn) => fn.returnsResult)) features.usesErrors = true;

  return {
    name: contract.name,
    ...(errorEnum ? { errorEnum } : {}),
    enums: ast.enums.map((decl) => ({
      name: decl.name,
      variants: decl.variants.map((variant) => ({
        name: variant.name,
        fields: variant.payload.map((field) => ({ name: field.name, type: field.type })),
      })),
    })),
    clients: ast.clients.map((decl) => ({
      name: decl.name,
      methods: decl.methods.map((method) => ({
        name: method.name,
        params: method.params.map((param) => ({ name: param.name, type: param.type })),
        returnType: method.returnType,
      })),
    })),
    structs: ast.structs.map((struct) => ({
      name: struct.name,
      fields: struct.fields.map((field) => ({ name: field.name, type: field.type })),
    })),
    events: ast.events.map((event) => ({
      name: event.name,
      fields: event.fields.map((field) => ({
        name: field.name,
        type: field.type,
        ...(field.optional === true ? { optional: true } : {}),
      })),
    })),
    state,
    functions,
    features,
  };
}

function functionReturnsResult(functions: IRFunction[]): boolean {
  return functions.some((fn) => fn.returnsResult);
}

function scanStmts(stmts: Stmt[], features: IRFeatures): void {
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case "var":
        scanExpr(stmt.init, features);
        break;
      case "assign":
        scanExpr(stmt.value, features);
        break;
      case "if":
        scanExpr(stmt.test, features);
        scanStmts(stmt.then, features);
        if (stmt.else) scanStmts(stmt.else, features);
        break;
      case "while":
        scanExpr(stmt.test, features);
        scanStmts(stmt.body, features);
        break;
      case "for": {
        if (stmt.init) scanStmts([stmt.init], features);
        scanExpr(stmt.test, features);
        scanStmts(stmt.body, features);
        break;
      }
      case "forOf": {
        scanExpr(stmt.iterable, features);
        scanStmts(stmt.body, features);
        break;
      }
      case "switch": {
        scanExpr(stmt.selector, features);
        for (const item of stmt.cases) scanStmts(item.body, features);
        if (stmt.defaultBody) scanStmts(stmt.defaultBody, features);
        break;
      }
      case "return":
        if (stmt.value) scanExpr(stmt.value, features);
        break;
      case "expr":
        scanExpr(stmt.expr, features);
        break;
      case "throw":
        features.usesErrors = true;
        break;
    }
  }
}

function scanExpr(expr: Expr, features: IRFeatures): void {
  switch (expr.kind) {
    case "call": {
      if (expr.callee.kind === "ident") {
        if (expr.callee.name === "tokenTransfer") features.usesTokenTransfer = true;
        if (expr.callee.name === "contractAddress") features.usesContractAddress = true;
        if (expr.callee.name === "now") features.usesNow = true;
        if (expr.callee.name === "emit") features.usesEvents = true;
      }
      scanExpr(expr.callee, features);
      for (const arg of expr.args) scanExpr(arg, features);
      break;
    }
    case "binary":
      scanExpr(expr.left, features);
      scanExpr(expr.right, features);
      break;
    case "nullish":
      scanExpr(expr.left, features);
      scanExpr(expr.right, features);
      break;
    case "unary":
      scanExpr(expr.operand, features);
      break;
    case "object":
      for (const prop of expr.props) scanExpr(prop.value, features);
      break;
    case "prop":
      scanExpr(expr.object, features);
      break;
    default:
      break;
  }
}
