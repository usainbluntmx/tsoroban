import type { Durability, TypeRef } from "./types.js";

export interface Position {
  line: number;
  col: number;
}

// ---------- expressions ----------

export interface NumberLiteral extends Position {
  kind: "number";
  raw: string;
  isBigInt: boolean;
  /** Inferred integer type, set by the validator so large literals get a Rust suffix. */
  rustType?: string;
}

export interface BoolLiteral extends Position {
  kind: "bool";
  value: boolean;
}

export interface StringLiteral extends Position {
  kind: "string";
  value: string;
  /** Set by the validator when the literal fills a Symbol position. */
  asSymbol?: boolean;
}

export interface ArrayLiteral extends Position {
  kind: "array";
  elements: Expr[];
}

export interface Ident extends Position {
  kind: "ident";
  name: string;
  /** Unique Rust local name for this binding, set by the validator (scope-safe). */
  rustName?: string;
}

export interface ThisExpr extends Position {
  kind: "this";
}

export interface PropAccess extends Position {
  kind: "prop";
  object: Expr;
  name: string;
  /** Set by the validator when this is a variant reference like `Status.Paid`. */
  enumOf?: string;
  /** Set by the validator for struct field reads; the emitter clones only non-Copy fields. */
  fieldType?: TypeRef;
}

export interface CallExpr extends Position {
  kind: "call";
  callee: Expr;
  args: Expr[];
  /** Set by the validator when the call is unwrapCall (it can throw). */
  throwsError?: boolean;
  /** Set by the validator when unwrapCall unwraps a Result<void>. */
  unwrapVoid?: boolean;
  /** Set by the validator on `to.address()` / `to.id()` when `to` is a MuxedAddress parameter. */
  muxedPart?: "address" | "id";
}

export interface BinaryExpr extends Position {
  kind: "binary";
  op: string;
  left: Expr;
  right: Expr;
}

export interface NullishExpr extends Position {
  kind: "nullish";
  left: Expr;
  right: Expr;
}

export interface UnaryExpr extends Position {
  kind: "unary";
  op: "!" | "-";
  operand: Expr;
}

export interface ObjectExpr extends Position {
  kind: "object";
  /** `wrapSome` is set by the validator: a plain value given to an optional event field. */
  props: { name: string; value: Expr; wrapSome?: boolean }[];
  /** Set by the validator when the literal is a struct value; read by the emitter. */
  structName?: string;
}

export interface ErrorRef extends Position {
  kind: "errorRef";
  variant: string;
}

export type Expr =
  | NumberLiteral
  | BoolLiteral
  | StringLiteral
  | ArrayLiteral
  | Ident
  | ThisExpr
  | PropAccess
  | CallExpr
  | BinaryExpr
  | NullishExpr
  | UnaryExpr
  | ObjectExpr
  | ErrorRef;

// ---------- statements ----------

export interface VarDecl extends Position {
  kind: "var";
  name: string;
  /** Unique Rust local name for this declaration, set by the validator. */
  rustName?: string;
  isConst: boolean;
  type: TypeRef;
  init: Expr;
}

export type AssignTarget =
  | { kind: "state"; name: string }
  | { kind: "local"; name: string; rustName?: string };

export interface AssignStmt extends Position {
  kind: "assign";
  target: AssignTarget;
  value: Expr;
}

export interface IfStmt extends Position {
  kind: "if";
  test: Expr;
  then: Stmt[];
  else?: Stmt[];
}

export interface WhileStmt extends Position {
  kind: "while";
  test: Expr;
  body: Stmt[];
}

export interface ForStmt extends Position {
  kind: "for";
  init?: VarDecl | AssignStmt;
  test: Expr;
  update?: AssignStmt;
  body: Stmt[];
}

export interface ForOfStmt extends Position {
  kind: "forOf";
  name: string;
  /** Unique Rust name of the loop binding, set by the validator. */
  rustName?: string;
  isConst: boolean;
  iterable: Expr;
  /** Element type of the iterated Vec, set by the validator. */
  elementType?: TypeRef;
  body: Stmt[];
}

export interface BreakStmt extends Position {
  kind: "break";
}

export interface ContinueStmt extends Position {
  kind: "continue";
}

export interface SwitchCase extends Position {
  caseEnum: string;
  variant: string;
  bindings: string[];
  /** Payload types of the bindings, set by the validator. */
  bindingTypes?: TypeRef[];
  /** Unique Rust names of the bindings ('_' for wildcards), set by the validator. */
  bindingNames?: string[];
  body: Stmt[];
}

export interface SwitchStmt extends Position {
  kind: "switch";
  selector: Expr;
  /** Enum type of the selector, set by the validator. */
  enumName?: string;
  /** Set by the validator when the cases cover every variant. */
  exhaustive?: boolean;
  cases: SwitchCase[];
  defaultBody?: Stmt[];
}

export interface ReturnStmt extends Position {
  kind: "return";
  value?: Expr;
}

export interface ThrowStmt extends Position {
  kind: "throw";
  variant: string;
}

export interface ExprStmt extends Position {
  kind: "expr";
  expr: Expr;
}

export type Stmt =
  | VarDecl
  | AssignStmt
  | IfStmt
  | WhileStmt
  | ForStmt
  | ForOfStmt
  | BreakStmt
  | ContinueStmt
  | SwitchStmt
  | ReturnStmt
  | ThrowStmt
  | ExprStmt;

// ---------- declarations ----------

export interface VariantDecl extends Position {
  name: string;
  value: number | undefined;
}

export interface ErrorEnumDecl extends Position {
  kind: "errorEnum";
  name: string;
  variants: VariantDecl[];
}

export interface FieldDecl extends Position {
  name: string;
  type: TypeRef;
  /** `name?: type`, only accepted in @event interfaces. */
  optional?: boolean;
}

export interface ClientMethodDecl extends Position {
  name: string;
  params: Param[];
  returnType: TypeRef;
  /** @view on a client method promises it only reads the callee (allowed inside @view). */
  isView?: boolean;
}

export interface ClientDecl extends Position {
  kind: "client";
  name: string;
  methods: ClientMethodDecl[];
}

export interface StructDecl extends Position {
  kind: "struct";
  name: string;
  fields: FieldDecl[];
}

export interface EnumVariantDecl extends Position {
  name: string;
  /** Payload fields of a @union variant; empty for unit variants. */
  payload: FieldDecl[];
}

export interface UserEnumDecl extends Position {
  kind: "enum";
  name: string;
  variants: EnumVariantDecl[];
}

export interface EventDecl extends Position {
  kind: "event";
  name: string;
  fields: FieldDecl[];
}

export interface StateField extends Position {
  name: string;
  durability: Durability;
  type: TypeRef;
}

export interface Param extends Position {
  name: string;
  type: TypeRef;
}

export interface MethodDecl extends Position {
  name: string;
  isConstructor: boolean;
  /** @public marks a method as intentionally callable without requireAuth(); silence TSB100. */
  isPublic?: boolean;
  /** @view promises the method does not write state and never calls tokenTransfer. */
  isView?: boolean;
  /** `// @allow TSB101|TSB103: reason` on the line immediately above the method. */
  allowedWarnings?: string[];
  /** Set by the validator: every path that returns, throws or falls through authorizes first. */
  authRequired?: boolean;
  params: Param[];
  returnType: TypeRef;
  body: Stmt[];
}

export interface ContractDecl extends Position {
  kind: "contract";
  name: string;
  fields: StateField[];
  methods: MethodDecl[];
}

export interface SubsetAST {
  file: string;
  errorEnums: ErrorEnumDecl[];
  enums: UserEnumDecl[];
  clients: ClientDecl[];
  structs: StructDecl[];
  events: EventDecl[];
  contract?: ContractDecl;
}
