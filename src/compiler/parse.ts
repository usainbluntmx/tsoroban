import ts from "typescript";
import type { Diagnostic, Severity } from "../diagnostics.js";
import type {
  AssignStmt,
  AssignTarget,
  ClientDecl,
  ClientMethodDecl,
  SwitchCase,
  ContractDecl,
  EnumVariantDecl,
  ErrorEnumDecl,
  EventDecl,
  Expr,
  FieldDecl,
  MethodDecl,
  Param,
  Position,
  StateField,
  Stmt,
  StructDecl,
  SubsetAST,
  UserEnumDecl,
  VarDecl,
  VariantDecl,
} from "./ast.js";
import type { Durability } from "./types.js";

export interface ParseResult {
  ast: SubsetAST;
  diagnostics: Diagnostic[];
}

/** Every comment in the source (line and block), by offset. */
function sourceComments(source: string): { pos: number; end: number }[] {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source);
  const comments: { pos: number; end: number }[] = [];
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      comments.push({ pos: scanner.getTokenPos(), end: scanner.getTextPos() });
    }
  }
  return comments;
}

export function parse(source: string, file: string): ParseResult {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true);
  const syntaxErrors = typescriptSyntaxErrors(source, file, sourceFile);
  if (syntaxErrors.length > 0) {
    return {
      ast: { file, errorEnums: [], enums: [], clients: [], structs: [], events: [] },
      diagnostics: syntaxErrors,
    };
  }
  const diagnostics: Diagnostic[] = [];

  function pos(node: ts.Node): Position {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(sourceFile),
    );
    return { line: line + 1, col: character + 1 };
  }

  function err(code: string, at: Position, message: string): undefined {
    diagnostics.push({ code, severity: "error", message, file, line: at.line, col: at.col });
    return undefined;
  }

  function warn(code: string, at: Position, message: string): void {
    diagnostics.push({ code, severity: "warning", message, file, line: at.line, col: at.col });
  }

  function decoratorsOf(node: ts.Node): { names: string[]; at: Position } {
    const at = pos(node);
    const decorators = ts.getDecorators(node as ts.HasDecorators) ?? [];
    const names: string[] = [];
    for (const decorator of decorators) {
      if (ts.isIdentifier(decorator.expression)) {
        names.push(decorator.expression.text);
      } else {
        err("TSB001", pos(decorator), "unsupported decorator expression");
      }
    }
    return { names, at };
  }

  function modifierKinds(node: ts.Node): ts.SyntaxKind[] {
    if (!ts.canHaveModifiers(node)) return [];
    return (ts.getModifiers(node) ?? []).map((m) => m.kind);
  }

  function checkOnlyExportModifier(node: ts.Node): boolean {
    const allowed = new Set<ts.SyntaxKind>([
      ts.SyntaxKind.ExportKeyword,
      ts.SyntaxKind.DefaultKeyword,
    ]);
    for (const kind of modifierKinds(node)) {
      if (!allowed.has(kind)) {
        err("TSB001", pos(node), `unsupported modifier '${ts.SyntaxKind[kind]}'`);
        return false;
      }
    }
    return true;
  }

  // ---------- types ----------

  function parseType(node: ts.TypeNode | undefined, at: Position): ts.TypeNode | undefined {
    if (!node) {
      err("TSB004", at, "missing type annotation");
      return undefined;
    }
    if (ts.isTypeReferenceNode(node)) {
      if (!ts.isIdentifier(node.typeName)) {
        err("TSB002", pos(node), "qualified type names are not supported");
        return undefined;
      }
      const name = node.typeName.text;
      const args: ts.TypeNode[] = [];
      for (const argument of node.typeArguments ?? []) {
        const parsed = parseType(argument, pos(argument));
        if (!parsed) return undefined;
        args.push(parsed);
      }
      return ts.factory.createTypeReferenceNode(
        name,
        args.length > 0 ? args : undefined,
      );
    }
    if (
      node.kind === ts.SyntaxKind.StringKeyword ||
      node.kind === ts.SyntaxKind.BooleanKeyword ||
      node.kind === ts.SyntaxKind.VoidKeyword
    ) {
      return node;
    }
    if (node.kind === ts.SyntaxKind.NumberKeyword) {
      err(
        "TSB003",
        pos(node),
        "floating point is not supported; use u32, u64, i64 or i128",
      );
      return undefined;
    }
    if (node.kind === ts.SyntaxKind.BigIntKeyword) {
      err("TSB002", pos(node), "unknown type 'bigint'; use i128, i64 or u64");
      return undefined;
    }
    err("TSB001", pos(node), `unsupported type syntax '${node.getText(sourceFile)}'`);
    return undefined;
  }

  function typeFromNode(node: ts.TypeNode): TypeRefLike {
    if (ts.isTypeReferenceNode(node)) {
      const name = (node.typeName as ts.Identifier).text;
      return {
        name,
        args: (node.typeArguments ?? []).map(typeFromNode),
      };
    }
    if (node.kind === ts.SyntaxKind.StringKeyword) return { name: "string", args: [] };
    if (node.kind === ts.SyntaxKind.BooleanKeyword) return { name: "bool", args: [] };
    return { name: "void", args: [] };
  }

  // ---------- expressions ----------

  const BINARY_OPS: Partial<Record<ts.SyntaxKind, string>> = {
    [ts.SyntaxKind.PlusToken]: "+",
    [ts.SyntaxKind.MinusToken]: "-",
    [ts.SyntaxKind.AsteriskToken]: "*",
    [ts.SyntaxKind.SlashToken]: "/",
    [ts.SyntaxKind.PercentToken]: "%",
    [ts.SyntaxKind.LessThanToken]: "<",
    [ts.SyntaxKind.LessThanEqualsToken]: "<=",
    [ts.SyntaxKind.GreaterThanToken]: ">",
    [ts.SyntaxKind.GreaterThanEqualsToken]: ">=",
    [ts.SyntaxKind.EqualsEqualsEqualsToken]: "===",
    [ts.SyntaxKind.ExclamationEqualsEqualsToken]: "!==",
    [ts.SyntaxKind.EqualsEqualsToken]: "==",
    [ts.SyntaxKind.ExclamationEqualsToken]: "!=",
    [ts.SyntaxKind.AmpersandAmpersandToken]: "&&",
    [ts.SyntaxKind.BarBarToken]: "||",
  };

  function parseExpression(node: ts.Expression): Expr | undefined {
    if (ts.isParenthesizedExpression(node)) {
      return parseExpression(node.expression);
    }
    if (ts.isNumericLiteral(node)) {
      return {
        kind: "number",
        raw: node.getText(sourceFile),
        isBigInt: false,
        ...pos(node),
      };
    }
    if (node.kind === ts.SyntaxKind.BigIntLiteral) {
      const text = node.getText(sourceFile);
      return {
        kind: "number",
        raw: text.endsWith("n") ? text.slice(0, -1) : text,
        isBigInt: true,
        ...pos(node),
      };
    }
    if (node.kind === ts.SyntaxKind.TrueKeyword) {
      return { kind: "bool", value: true, ...pos(node) };
    }
    if (node.kind === ts.SyntaxKind.FalseKeyword) {
      return { kind: "bool", value: false, ...pos(node) };
    }
    if (ts.isIdentifier(node)) {
      return { kind: "ident", name: node.text, ...pos(node) };
    }
    if (node.kind === ts.SyntaxKind.ThisKeyword) {
      return { kind: "this", ...pos(node) };
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (node.questionDotToken) {
        err("TSB009", pos(node), "optional chaining '?.' is not supported");
        return undefined;
      }
      const object = parseExpression(node.expression);
      if (!object) return undefined;
      if (!ts.isIdentifier(node.name)) {
        err("TSB009", pos(node), "private or computed property access is not supported");
        return undefined;
      }
      return { kind: "prop", object, name: node.name.text, ...pos(node) };
    }
    if (ts.isCallExpression(node)) {
      if (node.questionDotToken) {
        err("TSB009", pos(node), "optional calls '?.()' are not supported");
        return undefined;
      }
      if (node.typeArguments && node.typeArguments.length > 0) {
        err("TSB001", pos(node), "generic call arguments are not supported");
        return undefined;
      }
      const callee = parseExpression(node.expression);
      if (!callee) return undefined;
      const args: Expr[] = [];
      for (const argument of node.arguments) {
        if (ts.isSpreadElement(argument)) {
          err("TSB009", pos(argument), "spread arguments are not supported");
          return undefined;
        }
        const parsed = parseExpression(argument);
        if (!parsed) return undefined;
        args.push(parsed);
      }
      return { kind: "call", callee, args, ...pos(node) };
    }
    if (ts.isPrefixUnaryExpression(node)) {
      if (node.operator === ts.SyntaxKind.ExclamationToken) {
        const operand = parseExpression(node.operand);
        if (!operand) return undefined;
        return { kind: "unary", op: "!", operand, ...pos(node) };
      }
      if (node.operator === ts.SyntaxKind.MinusToken) {
        const operand = parseExpression(node.operand);
        if (!operand) return undefined;
        return { kind: "unary", op: "-", operand, ...pos(node) };
      }
      err("TSB009", pos(node), "unsupported unary operator");
      return undefined;
    }
    if (ts.isBinaryExpression(node)) {
      const kind = node.operatorToken.kind;
      if (kind === ts.SyntaxKind.QuestionQuestionToken) {
        const left = parseExpression(node.left);
        if (!left) return undefined;
        const right = parseExpression(node.right);
        if (!right) return undefined;
        return { kind: "nullish", left, right, ...pos(node) };
      }
      const op = BINARY_OPS[kind];
      if (!op) {
        if (kind === ts.SyntaxKind.EqualsToken) {
          err("TSB009", pos(node), "assignments are statements, not expressions");
          return undefined;
        }
        err("TSB009", pos(node), "unsupported binary operator");
        return undefined;
      }
      const left = parseExpression(node.left);
      if (!left) return undefined;
      const right = parseExpression(node.right);
      if (!right) return undefined;
      return { kind: "binary", op, left, right, ...pos(node) };
    }
    if (ts.isStringLiteral(node)) {
      return { kind: "string", value: node.text, ...pos(node) };
    }
    if (ts.isArrayLiteralExpression(node)) {
      const elements: Expr[] = [];
      for (const element of node.elements) {
        if (ts.isSpreadElement(element) || ts.isOmittedExpression(element)) {
          err("TSB001", pos(element), "spread and elided array elements are not supported");
          return undefined;
        }
        const parsed = parseExpression(element);
        if (!parsed) return undefined;
        elements.push(parsed);
      }
      return { kind: "array", elements, ...pos(node) };
    }
    if (ts.isObjectLiteralExpression(node)) {
      const props: { name: string; value: Expr }[] = [];
      for (const property of node.properties) {
        if (ts.isShorthandPropertyAssignment(property)) {
          props.push({
            name: property.name.text,
            value: { kind: "ident", name: property.name.text, ...pos(property.name) },
          });
          continue;
        }
        if (ts.isPropertyAssignment(property)) {
          let name: string;
          if (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) {
            name = property.name.text;
          } else {
            err("TSB009", pos(property.name), "computed property names are not supported");
            return undefined;
          }
          const value = parseExpression(property.initializer);
          if (!value) return undefined;
          props.push({ name, value });
          continue;
        }
        err("TSB009", pos(property), "only plain 'key: value' object properties are supported");
        return undefined;
      }
      return { kind: "object", props, ...pos(node) };
    }
    err("TSB001", pos(node), `unsupported expression '${node.getText(sourceFile)}'`);
    return undefined;
  }

  // ---------- statements ----------

  function parseBlock(block: ts.Block): Stmt[] {
    const out: Stmt[] = [];
    for (const statement of block.statements) {
      const parsed = parseStatement(statement);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  /** In a switch clause a single nested block is unwrapped; its statements belong to the clause. */
  function parseClauseBody(statements: ts.NodeArray<ts.Statement>): Stmt[] {
    const out: Stmt[] = [];
    for (const inner of statements) {
      if (ts.isBlock(inner)) {
        out.push(...parseBlock(inner));
        continue;
      }
      const parsed = parseStatement(inner);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  function parseVarStatement(
    list: ts.VariableDeclarationList,
    at: Position,
  ): VarDecl | undefined {
    if (list.declarations.length !== 1) {
      return err("TSB001", at, "declare one variable per statement");
    }
    const declaration = list.declarations[0] as ts.VariableDeclaration;
    if (!ts.isIdentifier(declaration.name)) {
      return err("TSB001", pos(declaration), "destructuring declarations are not supported");
    }
    const typeNode = parseType(declaration.type, pos(declaration));
    if (!typeNode) return undefined;
    if (!declaration.initializer) {
      return err("TSB001", pos(declaration), "a variable needs an initializer");
    }
    const init = parseExpression(declaration.initializer);
    if (!init) return undefined;
    return {
      kind: "var",
      name: declaration.name.text,
      isConst: (list.flags & ts.NodeFlags.Const) !== 0,
      type: typeFromNode(typeNode),
      init,
      ...at,
    };
  }

  function parseLocalAssign(node: ts.Expression, at: Position): AssignStmt | undefined {
    if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
      return err("TSB001", at, "a loop update must be an assignment like 'i = i + 1'");
    }
    if (!ts.isIdentifier(node.left)) {
      return err("TSB009", pos(node.left), "unsupported assignment target");
    }
    const value = parseExpression(node.right);
    if (!value) return undefined;
    return { kind: "assign", target: { kind: "local", name: node.left.text }, value, ...at };
  }

  function parseBranch(node: ts.Statement): Stmt[] | undefined {
    if (ts.isBlock(node)) return parseBlock(node);
    const parsed = parseStatement(node);
    return parsed ? [parsed] : undefined;
  }

  function parseStatement(node: ts.Statement): Stmt | undefined {
    if (ts.isEmptyStatement(node)) {
      return undefined;
    }
    if (ts.isVariableStatement(node)) {
      return parseVarStatement(node.declarationList, pos(node));
    }
    if (ts.isExpressionStatement(node)) {
      const expression = node.expression;
      if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        let target: AssignTarget | undefined;
        const left = expression.left;
        if (ts.isPropertyAccessExpression(left) && left.expression.kind === ts.SyntaxKind.ThisKeyword) {
          if (!ts.isIdentifier(left.name)) {
            return err("TSB009", pos(left), "private or computed property assignment is not supported");
          }
          target = { kind: "state", name: left.name.text };
        } else if (ts.isIdentifier(left)) {
          target = { kind: "local", name: left.text };
        } else {
          return err("TSB009", pos(left), "unsupported assignment target");
        }
        const value = parseExpression(expression.right);
        if (!value) return undefined;
        return { kind: "assign", target, value, ...pos(node) };
      }
      const expr = parseExpression(expression);
      if (!expr) return undefined;
      return { kind: "expr", expr, ...pos(node) };
    }
    if (ts.isIfStatement(node)) {
      const test = parseExpression(node.expression);
      if (!test) return undefined;
      const then = parseBranch(node.thenStatement);
      if (!then) return undefined;
      const stmt: Stmt = { kind: "if", test, then, ...pos(node) };
      if (node.elseStatement) {
        const alternate = parseBranch(node.elseStatement);
        if (!alternate) return undefined;
        stmt.else = alternate;
      }
      return stmt;
    }
    if (ts.isWhileStatement(node)) {
      const test = parseExpression(node.expression);
      if (!test) return undefined;
      if (!ts.isBlock(node.statement)) {
        return err("TSB001", pos(node.statement), "a while body must be a block");
      }
      return { kind: "while", test, body: parseBlock(node.statement), ...pos(node) };
    }
    if (ts.isSwitchStatement(node)) {
      const selector = parseExpression(node.expression);
      if (!selector) return undefined;
      const cases: SwitchCase[] = [];
      let defaultBody: Stmt[] | undefined;
      for (const clause of node.caseBlock.clauses) {
        const clauseAt = pos(clause);
        if (ts.isDefaultClause(clause)) {
          if (defaultBody) {
            err("TSB022", clauseAt, "only one default clause is allowed");
            return undefined;
          }
          if (clause !== node.caseBlock.clauses[node.caseBlock.clauses.length - 1]) {
            err("TSB022", clauseAt, "the default clause must be the last one");
            return undefined;
          }
          defaultBody = parseClauseBody(clause.statements);
          continue;
        }
        // case Enum.Variant or case Enum.Variant(a, b):
        const label = clause.expression;
        let labelExpr: ts.Expression = label;
        let bindings: string[] = [];
        if (ts.isCallExpression(label)) {
          labelExpr = label.expression;
          for (const arg of label.arguments) {
            if (!ts.isIdentifier(arg)) {
              err("TSB022", pos(arg), "case bindings must be plain identifiers");
              return undefined;
            }
            bindings.push(arg.text);
          }
        }
        if (!ts.isPropertyAccessExpression(labelExpr) || !ts.isIdentifier(labelExpr.expression) || !ts.isIdentifier(labelExpr.name)) {
          err("TSB022", clauseAt, "case labels must be Enum.Variant or Enum.Variant(binding, ...)");
          return undefined;
        }
        const body = parseClauseBody(clause.statements);
        cases.push({
          caseEnum: labelExpr.expression.text,
          variant: labelExpr.name.text,
          bindings,
          body,
          ...clauseAt,
        });
      }
      return { kind: "switch", selector, cases, ...(defaultBody ? { defaultBody } : {}), ...pos(node) };
    }
    if (ts.isForOfStatement(node)) {
      if (node.awaitModifier) {
        return err("TSB001", pos(node), "for await is not supported");
      }
      const init = node.initializer;
      if (!ts.isVariableDeclarationList(init) || init.declarations.length !== 1) {
        return err("TSB001", pos(node), "a for...of loop needs 'const name of vec'");
      }
      const declaration = init.declarations[0] as ts.VariableDeclaration;
      if (!ts.isIdentifier(declaration.name)) {
        return err("TSB001", pos(declaration), "for...of bindings must be plain identifiers");
      }
      if (declaration.type) {
        return err(
          "TSB001",
          pos(declaration),
          "for...of bindings take their type from the Vec element; remove the annotation",
        );
      }
      if (declaration.initializer) {
        return err("TSB001", pos(declaration), "for...of bindings cannot have an initializer");
      }
      const iterable = parseExpression(node.expression);
      if (!iterable) return undefined;
      if (!ts.isBlock(node.statement)) {
        return err("TSB001", pos(node.statement), "a for...of body must be a block");
      }
      const isConst = (init.flags & ts.NodeFlags.Const) !== 0;
      return {
        kind: "forOf",
        name: declaration.name.text,
        isConst,
        iterable,
        body: parseBlock(node.statement),
        ...pos(node),
      };
    }
    if (ts.isForStatement(node)) {
      if (!node.initializer || !node.condition || !node.incrementor) {
        return err("TSB001", pos(node), "a for loop needs an initializer, a condition and an update");
      }
      let init: VarDecl | AssignStmt | undefined;
      if (ts.isVariableDeclarationList(node.initializer)) {
        init = parseVarStatement(node.initializer, pos(node.initializer));
      } else {
        init = parseLocalAssign(node.initializer, pos(node.initializer));
      }
      if (!init) return undefined;
      const test = parseExpression(node.condition);
      if (!test) return undefined;
      const update = parseLocalAssign(node.incrementor, pos(node.incrementor));
      if (!update) return undefined;
      if (!ts.isBlock(node.statement)) {
        return err("TSB001", pos(node.statement), "a for body must be a block");
      }
      return { kind: "for", init, test, update, body: parseBlock(node.statement), ...pos(node) };
    }
    if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) {
      if (node.label) {
        return err("TSB001", pos(node), "labelled break and continue are not supported");
      }
      return ts.isBreakStatement(node) ? { kind: "break", ...pos(node) } : { kind: "continue", ...pos(node) };
    }
    if (ts.isReturnStatement(node)) {
      if (!node.expression) return { kind: "return", ...pos(node) };
      const value = parseExpression(node.expression);
      if (!value) return undefined;
      return { kind: "return", value, ...pos(node) };
    }
    if (ts.isThrowStatement(node)) {
      const expression = node.expression;
      if (
        ts.isPropertyAccessExpression(expression) &&
        ts.isIdentifier(expression.expression) &&
        expression.expression.text === "Error" &&
        ts.isIdentifier(expression.name)
      ) {
        return { kind: "throw", variant: expression.name.text, ...pos(node) };
      }
      return err("TSB006", pos(node), "throw expects 'Error.<Variant>' from the @error enum");
    }
    if (ts.isBlock(node)) {
      return err("TSB001", pos(node), "nested blocks are not supported; write the statements directly");
    }
    return err("TSB001", pos(node), `unsupported statement '${node.getText(sourceFile).split("\n")[0]}'`);
  }

  // ---------- declarations ----------

  function parseFields(
    members: ts.NodeArray<ts.TypeElement>,
    allowOptional: boolean,
  ): FieldDecl[] | undefined {
    const fields: FieldDecl[] = [];
    for (const member of members) {
      if (!ts.isPropertySignature(member)) {
        err("TSB001", pos(member), "only plain 'name: type' members are supported");
        return undefined;
      }
      if (member.questionToken && !allowOptional) {
        err("TSB001", pos(member), "optional members are only supported in @event interfaces");
        return undefined;
      }
      if (!ts.isIdentifier(member.name)) {
        err("TSB001", pos(member.name), "member names must be identifiers");
        return undefined;
      }
      const typeNode = parseType(member.type, pos(member));
      if (!typeNode) return undefined;
      fields.push({
        name: member.name.text,
        type: typeFromNode(typeNode),
        ...(member.questionToken ? { optional: true } : {}),
        ...pos(member),
      });
    }
    return fields;
  }

  function parseUserEnum(node: ts.EnumDeclaration, at: Position): UserEnumDecl | undefined {
    if (!ts.isIdentifier(node.name)) {
      return err("TSB001", at, "enum names must be identifiers");
    }
    const variants: EnumVariantDecl[] = [];
    for (const member of node.members) {
      if (!ts.isIdentifier(member.name)) {
        return err("TSB001", pos(member), "enum member names must be identifiers");
      }
      if (member.initializer) {
        return err(
          "TSB018",
          pos(member.initializer),
          "user enum variants cannot have values; write plain names",
        );
      }
      variants.push({ name: member.name.text, payload: [], ...pos(member) });
    }
    return { kind: "enum", name: node.name.text, variants, ...at };
  }

  function parseClientInterface(
    node: ts.InterfaceDeclaration,
    at: Position,
  ): ClientDecl | undefined {
    if (!ts.isIdentifier(node.name)) {
      return err("TSB001", at, "interface names must be identifiers");
    }
    if (node.typeParameters && node.typeParameters.length > 0) {
      return err("TSB001", at, "generic interfaces are not supported");
    }
    if (node.heritageClauses && node.heritageClauses.length > 0) {
      return err("TSB001", at, "interface inheritance is not supported");
    }
    const methods: ClientMethodDecl[] = [];
    for (const member of node.members) {
      const memberAt = pos(member);
      if (!ts.isMethodSignature(member)) {
        err(
          "TSB001",
          memberAt,
          "@client interfaces only declare methods like 'transfer(from: Address, amount: i128): void'",
        );
        return undefined;
      }
      if (!ts.isIdentifier(member.name)) {
        err("TSB001", memberAt, "method names must be identifiers");
        return undefined;
      }
      // TypeScript does not allow decorators on interface members, so a read-only client method
      // is marked with "// @view" or "// @view: ..." (or a single-line /** @view */) on the line
      // IMMEDIATELY before the method, alone on that line. Any other comment mentioning @view is
      // not a marker and gets the TSB102 warning.
      const comments = ts.getLeadingCommentRanges(source, member.getFullStart()) ?? [];
      const memberStartLine0 = sourceFile.getLineAndCharacterOfPosition(
        member.getStart(sourceFile),
      ).line;
      let isView = false;
      let markerComment: ts.CommentRange | undefined;
      for (const range of comments) {
        const raw = source.slice(range.pos, range.end).trim();
        const endLine0 = sourceFile.getLineAndCharacterOfPosition(range.end).line;
        const lineStart = source.lastIndexOf("\n", range.pos - 1) + 1;
        const ownLine = source.slice(lineStart, range.pos).trim() === "";
        const markerShape =
          /^(?:\/\/\s*@view(?::.*)?|\/\*\*?\s*@view(?::.*?)?\s*\*\/)$/.test(raw);
        if (ownLine && markerShape && endLine0 === memberStartLine0 - 1) {
          isView = true;
          markerComment = range;
        }
      }
      let mentionedOutsideMarker = false;
      for (const range of comments) {
        if (range === markerComment) continue;
        const raw = source.slice(range.pos, range.end);
        if (/@view\b/.test(raw)) mentionedOutsideMarker = true;
      }
      if (mentionedOutsideMarker) {
        warn(
          "TSB102",
          memberAt,
          `client method '${member.name.text}' mentions @view in a comment that is not a valid marker; it is treated as a normal (non-view) call (use // @view or // @view: ... on the line immediately above)`,
        );
      }
      if (member.typeParameters && member.typeParameters.length > 0) {
        err("TSB001", memberAt, "generic methods are not supported");
        return undefined;
      }
      const params: Param[] = [];
      for (const parameter of member.parameters) {
        const parameterAt = pos(parameter);
        if (
          parameter.dotDotDotToken ||
          parameter.questionToken ||
          parameter.initializer ||
          !ts.isIdentifier(parameter.name) ||
          (parameter.modifiers && parameter.modifiers.length > 0)
        ) {
          err("TSB001", parameterAt, "only plain 'name: type' parameters are supported");
          return undefined;
        }
        const typeNode = parseType(parameter.type, parameterAt);
        if (!typeNode) return undefined;
        params.push({ name: parameter.name.text, type: typeFromNode(typeNode), ...parameterAt });
      }
      if (!member.type) {
        err("TSB004", memberAt, "a client method needs an explicit return type (use 'void' if none)");
        return undefined;
      }
      const returnTypeNode = parseType(member.type, memberAt);
      if (!returnTypeNode) return undefined;
      methods.push({
        name: member.name.text,
        params,
        returnType: typeFromNode(returnTypeNode),
        ...(isView ? { isView: true } : {}),
        ...memberAt,
      });
    }
    return { kind: "client", name: node.name.text, methods, ...at };
  }

  function parseUnionInterface(
    node: ts.InterfaceDeclaration,
    at: Position,
  ): UserEnumDecl | undefined {
    if (!ts.isIdentifier(node.name)) {
      return err("TSB001", at, "union names must be identifiers");
    }
    if (node.typeParameters && node.typeParameters.length > 0) {
      return err("TSB001", at, "generic interfaces are not supported");
    }
    if (node.heritageClauses && node.heritageClauses.length > 0) {
      return err("TSB001", at, "interface inheritance is not supported");
    }
    const variants: EnumVariantDecl[] = [];
    for (const member of node.members) {
      const memberAt = pos(member);
      if (ts.isPropertySignature(member)) {
        if (member.questionToken || !ts.isIdentifier(member.name)) {
          return err("TSB001", memberAt, "union variants must be plain 'Name: void' members");
        }
        const typeNode = member.type ? parseType(member.type, memberAt) : undefined;
        if (!member.type || !typeNode) {
          return err("TSB004", memberAt, "a unit variant needs an explicit ': void' type");
        }
        if (typeFromNode(typeNode).name !== "void") {
          return err(
            "TSB001",
            memberAt,
            "unit variants are written 'Name: void'; payload variants are written 'Name(field: Type): void'",
          );
        }
        variants.push({ name: member.name.text, payload: [], ...memberAt });
        continue;
      }
      if (ts.isMethodSignature(member)) {
        if (!ts.isIdentifier(member.name)) {
          return err("TSB001", memberAt, "variant names must be identifiers");
        }
        if (member.typeParameters && member.typeParameters.length > 0) {
          return err("TSB001", memberAt, "generic variants are not supported");
        }
        const payload: FieldDecl[] = [];
        for (const parameter of member.parameters) {
          const parameterAt = pos(parameter);
          if (
            parameter.dotDotDotToken ||
            parameter.questionToken ||
            parameter.initializer ||
            !ts.isIdentifier(parameter.name) ||
            (parameter.modifiers && parameter.modifiers.length > 0)
          ) {
            return err("TSB001", parameterAt, "only plain 'name: type' fields are supported");
          }
          const typeNode = parseType(parameter.type, parameterAt);
          if (!typeNode) return undefined;
          payload.push({ name: parameter.name.text, type: typeFromNode(typeNode), ...parameterAt });
        }
        if (!member.type) {
          return err("TSB004", memberAt, "a variant needs an explicit return type (use 'void')");
        }
        const returnTypeNode = parseType(member.type, memberAt);
        if (!returnTypeNode) return undefined;
        if (typeFromNode(returnTypeNode).name !== "void") {
          return err("TSB001", memberAt, "a variant signature must end with ': void'");
        }
        variants.push({ name: member.name.text, payload, ...memberAt });
        continue;
      }
      return err(
        "TSB001",
        memberAt,
        "union members must be 'Name: void' or 'Name(field: Type): void'",
      );
    }
    return { kind: "enum", name: node.name.text, variants, ...at };
  }

  function parseErrorEnum(node: ts.EnumDeclaration, at: Position): ErrorEnumDecl | undefined {
    if (!ts.isIdentifier(node.name)) {
      return err("TSB001", at, "enum names must be identifiers");
    }
    const variants: VariantDecl[] = [];
    for (const member of node.members) {
      if (!ts.isIdentifier(member.name)) {
        return err("TSB001", pos(member), "enum member names must be identifiers");
      }
      let value: number | undefined;
      if (member.initializer) {
        if (ts.isNumericLiteral(member.initializer)) {
          value = Number(member.initializer.text);
        } else {
          err("TSB016", pos(member.initializer), "error values must be integer literals");
          return undefined;
        }
      }
      variants.push({ name: member.name.text, value, ...pos(member) });
    }
    return { kind: "errorEnum", name: node.name.text, variants, ...at };
  }

  function parseClass(node: ts.ClassDeclaration, at: Position, decoratorNames: string[]): ContractDecl | undefined {
    if (!decoratorNames.includes("contract")) {
      return err("TSB001", at, "a class must be decorated with @contract");
    }
    for (const name of decoratorNames) {
      if (name !== "contract") {
        err("TSB001", at, `unsupported class decorator '@${name}'`);
        return undefined;
      }
    }
    if (!node.name) {
      return err("TSB001", at, "the contract class needs a name");
    }
    if (node.typeParameters && node.typeParameters.length > 0) {
      return err("TSB001", at, "generic contracts are not supported");
    }
    if (node.heritageClauses && node.heritageClauses.length > 0) {
      return err("TSB001", at, "inheritance is not supported");
    }
    checkOnlyExportModifier(node);

    const fields: StateField[] = [];
    const methods: MethodDecl[] = [];
    // Offsets of comments that already became a valid marker or got their TSB102 inside the loop.
    const allowHandled = new Set<number>();

    for (const member of node.members) {
      const memberAt = pos(member);
      if (ts.isPropertyDeclaration(member)) {
        const decorators = decoratorsOf(member);
        if (decorators.names.length !== 1) {
          err(
            "TSB001",
            memberAt,
            "a state field needs exactly one of @instance, @persistent or @temporary",
          );
          continue;
        }
        const durability = decorators.names[0] as Durability;
        if (!["instance", "persistent", "temporary"].includes(durability)) {
          err("TSB001", memberAt, `unknown storage decorator '@${durability}'`);
          continue;
        }
        if (!ts.isIdentifier(member.name)) {
          err("TSB001", memberAt, "state field names must be identifiers");
          continue;
        }
        if (member.initializer) {
          err("TSB001", memberAt, "state fields are initialized in the @constructor");
          continue;
        }
        if (member.questionToken || member.exclamationToken) {
          err("TSB001", memberAt, "optional or definite-assignment fields are not supported");
          continue;
        }
        if (modifierKinds(member).some((kind) => kind !== ts.SyntaxKind.PublicKeyword)) {
          err("TSB001", memberAt, "unsupported field modifier");
          continue;
        }
        const typeNode = parseType(member.type, memberAt);
        if (!typeNode) continue;
        fields.push({
          name: member.name.text,
          durability,
          type: typeFromNode(typeNode),
          ...memberAt,
        });
        continue;
      }

      if (ts.isMethodDeclaration(member)) {
        const decorators = decoratorsOf(member);
        const seenDecorators = new Set<string>();
        for (const name of decorators.names) {
          if (name !== "constructor" && name !== "public" && name !== "view") {
            err("TSB001", memberAt, `unsupported method decorator '@${name}'`);
            continue;
          }
          if (seenDecorators.has(name)) {
            err("TSB001", memberAt, `duplicate method decorator '@${name}'`);
          }
          seenDecorators.add(name);
        }
        if (decorators.names.includes("public") && decorators.names.includes("constructor")) {
          err("TSB001", memberAt, "@public cannot be combined with @constructor");
        }
        if (decorators.names.includes("view") && decorators.names.includes("constructor")) {
          err("TSB001", memberAt, "@view cannot be combined with @constructor");
        }
        if (decorators.names.includes("view") && decorators.names.includes("public")) {
          err("TSB001", memberAt, "@view and @public are mutually exclusive");
        }
        const badModifiers = modifierKinds(member).filter(
          (kind) => kind !== ts.SyntaxKind.PublicKeyword,
        );
        if (badModifiers.length > 0) {
          err("TSB001", memberAt, "methods must be public and non-static");
          continue;
        }
        if (member.asteriskToken || member.questionToken) {
          err("TSB001", memberAt, "generators and optional methods are not supported");
          continue;
        }
        if (member.typeParameters && member.typeParameters.length > 0) {
          err("TSB001", memberAt, "generic methods are not supported");
          continue;
        }
        if (!ts.isIdentifier(member.name)) {
          err("TSB001", memberAt, "method names must be identifiers");
          continue;
        }
        const params: Param[] = [];
        let paramsOk = true;
        for (const parameter of member.parameters) {
          const parameterAt = pos(parameter);
          if (
            parameter.dotDotDotToken ||
            parameter.questionToken ||
            parameter.initializer ||
            !ts.isIdentifier(parameter.name) ||
            (parameter.modifiers && parameter.modifiers.length > 0) ||
            (ts.canHaveDecorators(parameter) && (ts.getDecorators(parameter) ?? []).length > 0)
          ) {
            err("TSB001", parameterAt, "only plain 'name: type' parameters are supported");
            paramsOk = false;
            continue;
          }
          const typeNode = parseType(parameter.type, parameterAt);
          if (!typeNode) {
            paramsOk = false;
            continue;
          }
          params.push({ name: parameter.name.text, type: typeFromNode(typeNode), ...parameterAt });
        }
        if (!paramsOk) continue;

        if (!member.type) {
          err("TSB004", memberAt, "a method needs an explicit return type (use 'void' if none)");
          continue;
        }
        const returnTypeNode = parseType(member.type, memberAt);
        if (!returnTypeNode) continue;
        const isConstructor = decorators.names.includes("constructor");
        const returnType = typeFromNode(returnTypeNode);
        if (isConstructor && returnType.name !== "void") {
          err("TSB001", memberAt, "a @constructor must return void");
          continue;
        }
        if (!member.body) {
          err("TSB001", memberAt, "a method needs a body");
          continue;
        }
        // `// @allow TSB103: reason` (or TSB101) alone on the line immediately above the method
        // suppresses that warning for this method only. The reason is required; a comment that
        // mentions @allow without being a valid marker gets TSB102 instead of being ignored silently.
        const allowedWarnings: string[] = [];
        const methodLine0 = sourceFile.getLineAndCharacterOfPosition(member.getStart(sourceFile)).line;
        for (const range of ts.getLeadingCommentRanges(source, member.getFullStart()) ?? []) {
          const raw = source.slice(range.pos, range.end).trim();
          if (!/@allow\b/.test(raw)) continue;
          const endLine0 = sourceFile.getLineAndCharacterOfPosition(range.end).line;
          const lineStart = source.lastIndexOf("\n", range.pos - 1) + 1;
          const ownLine = source.slice(lineStart, range.pos).trim() === "";
          const match = /^\/\/\s*@allow\s+(TSB\d{3})(?::\s*(.*))?$/.exec(raw);
          const code = match?.[1];
          const reason = match?.[2]?.trim() ?? "";
          allowHandled.add(range.pos);
          if (code === "TSB101" || code === "TSB103") {
            if (ownLine && endLine0 === methodLine0 - 1 && reason !== "") {
              allowedWarnings.push(code);
            } else if (!ownLine || endLine0 !== methodLine0 - 1) {
              warn(
                "TSB102",
                memberAt,
                `// @allow ${code} on '${member.name.text}' is ignored: put it alone on the line immediately above the method`,
              );
            } else {
              warn(
                "TSB102",
                memberAt,
                `// @allow ${code} on '${member.name.text}' is ignored: add the reason (// @allow ${code}: reason)`,
              );
            }
          } else {
            warn(
              "TSB102",
              memberAt,
              `// @allow on '${member.name.text}' is ignored: use // @allow TSB101: reason or // @allow TSB103: reason (TSB100 cannot be allowed)`,
            );
          }
        }
        methods.push({
          name: member.name.text,
          isConstructor,
          ...(decorators.names.includes("public") ? { isPublic: true } : {}),
          ...(decorators.names.includes("view") ? { isView: true } : {}),
          ...(allowedWarnings.length > 0 ? { allowedWarnings } : {}),
          params,
          returnType,
          body: parseBlock(member.body),
          ...memberAt,
        });
        continue;
      }

      if (ts.isConstructorDeclaration(member)) {
        err("TSB001", memberAt, "use @constructor on a named method instead of a constructor keyword");
        continue;
      }
      if (member.kind === ts.SyntaxKind.SemicolonClassElement) continue;

      err("TSB001", memberAt, "unsupported class member");
    }

    // Any other comment that mentions @allow (between a decorator and its method, above the
    // class, or detached from a method) is ignored: report it instead of staying silent.
    for (const comment of sourceComments(source)) {
      if (allowHandled.has(comment.pos)) continue;
      if (!/@allow\b/.test(source.slice(comment.pos, comment.end))) continue;
      const { line, character } = sourceFile.getLineAndCharacterOfPosition(comment.pos);
      warn("TSB102", { line: line + 1, col: character + 1 }, "@allow here is ignored: put // @allow TSB101: reason or // @allow TSB103: reason alone on the line immediately above the method (not between the decorator and the method, not above the class)");
    }

    return { kind: "contract", name: node.name.text, fields, methods, ...at };
  }

  // ---------- top level ----------

  const ast: SubsetAST = {
    file,
    errorEnums: [],
    enums: [],
    clients: [],
    structs: [],
    events: [],
  };

  for (const statement of sourceFile.statements) {
    const at = pos(statement);
    if (ts.isImportDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) {
      err("TSB001", at, "imports are not supported; the tsoroban runtime types are ambient");
      continue;
    }
    if (ts.isEnumDeclaration(statement)) {
      const decorators = decoratorsOf(statement);
      if (decorators.names.length === 0) {
        const parsed = parseUserEnum(statement, at);
        if (parsed) ast.enums.push(parsed);
        continue;
      }
      if (!decorators.names.includes("error")) {
        err("TSB001", at, "only '@error' is allowed on an enum");
        continue;
      }
      if (decorators.names.length !== 1) {
        err("TSB001", at, "only '@error' is allowed on an enum");
        continue;
      }
      const parsed = parseErrorEnum(statement, at);
      if (parsed) ast.errorEnums.push(parsed);
      continue;
    }
    if (ts.isInterfaceDeclaration(statement)) {
      const decorators = decoratorsOf(statement);
      if (decorators.names.includes("client")) {
        if (decorators.names.length !== 1) {
          err("TSB001", at, "only '@client' is allowed on a client interface");
          continue;
        }
        const parsed = parseClientInterface(statement, at);
        if (parsed) ast.clients.push(parsed);
        continue;
      }
      if (decorators.names.includes("union")) {
        if (decorators.names.length !== 1) {
          err("TSB001", at, "only '@union' is allowed on a union interface");
          continue;
        }
        const parsed = parseUnionInterface(statement, at);
        if (parsed) ast.enums.push(parsed);
        continue;
      }
      for (const name of decorators.names) {
        if (name !== "event") {
          err("TSB001", at, `unsupported interface decorator '@${name}'`);
        }
      }
      if (!ts.isIdentifier(statement.name)) {
        err("TSB001", at, "interface names must be identifiers");
        continue;
      }
      if (statement.typeParameters && statement.typeParameters.length > 0) {
        err("TSB001", at, "generic interfaces are not supported");
        continue;
      }
      if (statement.heritageClauses && statement.heritageClauses.length > 0) {
        err("TSB001", at, "interface inheritance is not supported");
        continue;
      }
      const fields = parseFields(statement.members, decorators.names.includes("event"));
      if (!fields) continue;
      if (decorators.names.includes("event")) {
        const event: EventDecl = {
          kind: "event",
          name: statement.name.text,
          fields,
          ...at,
        };
        ast.events.push(event);
      } else {
        const struct: StructDecl = {
          kind: "struct",
          name: statement.name.text,
          fields,
          ...at,
        };
        ast.structs.push(struct);
      }
      continue;
    }
    if (ts.isClassDeclaration(statement)) {
      const decorators = decoratorsOf(statement);
      const parsed = parseClass(statement, at, decorators.names);
      if (parsed) {
        if (ast.contract) {
          err("TSB010", at, "only one @contract class is allowed");
        } else {
          ast.contract = parsed;
        }
      }
      continue;
    }
    if (ts.isTypeAliasDeclaration(statement)) {
      err("TSB001", at, "type aliases are not supported");
      continue;
    }
    err("TSB001", at, "only @error enums, interfaces, @event interfaces and the @contract class are allowed at the top level");
  }

  return { ast, diagnostics };
}

/**
 * `ts.createSourceFile` recovers from syntax errors instead of throwing, so a truncated or broken
 * file would otherwise be parsed into something close to the intent and compiled silently.
 * The parser stores its diagnostics on the source file (`parseDiagnostics`, the same list the
 * TypeScript language service reads); if a future TypeScript version drops it, fall back to the
 * public `ts.transpileModule(..., { reportDiagnostics: true })`.
 */
function typescriptSyntaxErrors(
  source: string,
  file: string,
  sourceFile: ts.SourceFile,
): Diagnostic[] {
  const internal = sourceFile as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] };
  let raw: readonly ts.Diagnostic[];
  if (Array.isArray(internal.parseDiagnostics)) {
    raw = internal.parseDiagnostics;
  } else {
    try {
      raw =
        ts.transpileModule(source, {
          fileName: file,
          reportDiagnostics: true,
          compilerOptions: { target: ts.ScriptTarget.ES2022 },
        }).diagnostics ?? [];
    } catch (error) {
      return [
        {
          code: "TSB025",
          severity: "error",
          file,
          line: 1,
          col: 1,
          message: `TypeScript could not parse this file: ${error instanceof Error ? error.message : String(error)}`,
        },
      ];
    }
  }
  const out: Diagnostic[] = [];
  for (const diagnostic of raw) {
    if (diagnostic.category !== ts.DiagnosticCategory.Error) continue;
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
    let line = 1;
    let col = 1;
    if (diagnostic.file && diagnostic.start !== undefined) {
      const location = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
      line = location.line + 1;
      col = location.character + 1;
    }
    out.push({
      code: "TSB025",
      severity: "error",
      file,
      line,
      col,
      message: `TypeScript syntax error TS${diagnostic.code}: ${message}`,
    });
  }
  return out;
}

// Local alias so this module does not depend on the runtime helpers of types.ts.
interface TypeRefLike {
  name: string;
  args: TypeRefLike[];
}
