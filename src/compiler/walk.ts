import type { Expr, Stmt } from "./ast.js";

export interface WalkVisitor {
  onStmt?: (stmt: Stmt) => void;
  onExpr?: (expr: Expr) => void;
}

/** Visits every statement and expression node in order. Single source of truth for traversals. */
export function walkStatements(stmts: Stmt[], visitor: WalkVisitor): void {
  for (const stmt of stmts) walkStmt(stmt, visitor);
}

export function walkStmt(stmt: Stmt, visitor: WalkVisitor): void {
  visitor.onStmt?.(stmt);
  switch (stmt.kind) {
    case "var":
      walkExpr(stmt.init, visitor);
      break;
    case "assign":
      walkExpr(stmt.value, visitor);
      break;
    case "if":
      walkExpr(stmt.test, visitor);
      walkStatements(stmt.then, visitor);
      if (stmt.else) walkStatements(stmt.else, visitor);
      break;
    case "while":
      walkExpr(stmt.test, visitor);
      walkStatements(stmt.body, visitor);
      break;
    case "for":
      if (stmt.init) walkStmt(stmt.init, visitor);
      walkExpr(stmt.test, visitor);
      if (stmt.update) walkStmt(stmt.update, visitor);
      walkStatements(stmt.body, visitor);
      break;
    case "forOf":
      walkExpr(stmt.iterable, visitor);
      walkStatements(stmt.body, visitor);
      break;
    case "switch":
      walkExpr(stmt.selector, visitor);
      for (const item of stmt.cases) walkStatements(item.body, visitor);
      if (stmt.defaultBody) walkStatements(stmt.defaultBody, visitor);
      break;
    case "return":
      if (stmt.value) walkExpr(stmt.value, visitor);
      break;
    case "expr":
      walkExpr(stmt.expr, visitor);
      break;
    default:
      break;
  }
}

export function walkExpr(expr: Expr, visitor: WalkVisitor): void {
  visitor.onExpr?.(expr);
  switch (expr.kind) {
    case "prop":
      walkExpr(expr.object, visitor);
      break;
    case "call":
      walkExpr(expr.callee, visitor);
      for (const arg of expr.args) walkExpr(arg, visitor);
      break;
    case "binary":
      walkExpr(expr.left, visitor);
      walkExpr(expr.right, visitor);
      break;
    case "nullish":
      walkExpr(expr.left, visitor);
      walkExpr(expr.right, visitor);
      break;
    case "unary":
      walkExpr(expr.operand, visitor);
      break;
    case "object":
      for (const prop of expr.props) walkExpr(prop.value, visitor);
      break;
    case "array":
      for (const element of expr.elements) walkExpr(element, visitor);
      break;
    default:
      break;
  }
}
