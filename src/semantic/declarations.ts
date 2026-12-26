import * as ts from 'typescript/ast'

const K = ts.SyntaxKind

/** Source order is immaterial for collecting references. An explicit stack
 * also handles long chains of property accesses in generated consumers. */
export function walk(root: ts.Node, visit: (node: ts.Node) => void): void {
  const pending = [root]
  while (pending.length) {
    const node = pending.pop()!
    visit(node)
    node.forEachChild((child) => {
      pending.push(child)
    })
  }
}

export function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return !!node.getModifiers()?.some((modifier) => modifier.kind === kind)
}

export function moduleBoundary(statement: ts.Statement): boolean {
  return (
    ts.isExportDeclaration(statement) ||
    ts.isExportAssignment(statement) ||
    ts.isImportDeclaration(statement) ||
    ts.isImportEqualsDeclaration(statement) ||
    hasModifier(statement, K.ExportKeyword)
  )
}

/** A conservative whitelist. Even reads can invoke getters or throw (TDZ).
 * Object keys, spreads, template substitution and class initialization can
 * run arbitrary code. Never infer purity from an unused return value. */
export function inert(expression: ts.Expression, depth = 0): boolean {
  if (depth > 64) return false
  if (
    ts.isLiteralExpression(expression) ||
    ts.isBooleanLiteral(expression) ||
    ts.isNullLiteral(expression) ||
    ts.isArrowFunction(expression) ||
    ts.isFunctionExpression(expression)
  )
    return true
  if (
    ts.isAsExpression(expression) ||
    ts.isTypeAssertion(expression) ||
    ts.isSatisfiesExpression(expression) ||
    ts.isNonNullExpression(expression) ||
    ts.isParenthesizedExpression(expression)
  )
    return inert(expression.expression, depth + 1)
  if (ts.isPrefixUnaryExpression(expression)) {
    return (
      (expression.operator === K.MinusToken || expression.operator === K.PlusToken) &&
      ts.isNumericLiteral(expression.operand)
    )
  }
  if (ts.isArrayLiteralExpression(expression))
    return expression.elements.every((item) => inert(item, depth + 1))
  if (ts.isObjectLiteralExpression(expression)) {
    return expression.properties.every((member) => {
      if (ts.isSpreadAssignment(member) || ts.isComputedPropertyName(member.name)) return false
      return (
        ts.isMethodDeclaration(member) ||
        ts.isAccessorDeclaration(member) ||
        (ts.isPropertyAssignment(member) && inert(member.initializer, depth + 1))
      )
    })
  }
  return false
}

export function inertClass(node: ts.ClassDeclaration): boolean {
  if (node.heritageClauses?.some((clause) => clause.token === K.ExtendsKeyword)) return false
  if (node.modifiers?.some(ts.isDecorator)) return false
  return node.members.every((member) => {
    if (ts.isClassStaticBlockDeclaration(member) || hasModifier(member, K.StaticKeyword)) return false
    return !member.forEachChild((child) => {
      if (ts.isComputedPropertyName(child) || ts.isDecorator(child)) return true
      if (ts.isParameterDeclaration(child) && child.modifiers?.some(ts.isDecorator)) return true
      return undefined
    })
  })
}

/** Only entire statements are eligible. Multiple bindings in a statement
 * form one unit, including a pure variable list. */
export function privateNames(statement: ts.Statement): ts.Identifier[] {
  if (moduleBoundary(statement) || hasModifier(statement, K.DeclareKeyword)) return []
  if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) return [statement.name]
  if (ts.isClassDeclaration(statement) && statement.name && inertClass(statement)) return [statement.name]
  if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) return [statement.name]
  if (!ts.isVariableStatement(statement) || statement.declarationList.flags & ts.NodeFlags.Using) return []
  const names: ts.Identifier[] = []
  for (const binding of statement.declarationList.declarations) {
    if (!ts.isIdentifier(binding.name) || (binding.initializer && !inert(binding.initializer))) return []
    names.push(binding.name)
  }
  return names
}

export function importedNames(statement: ts.ImportDeclaration): ts.Identifier[] {
  const clause = statement.importClause
  if (!clause || (clause.phaseModifier && clause.phaseModifier !== K.TypeKeyword)) return []
  const names = clause.name ? [clause.name] : []
  const bindings = clause.namedBindings
  if (bindings && ts.isNamedImports(bindings)) {
    for (const specifier of bindings.elements) names.push(specifier.name)
  } else if (bindings) names.push(bindings.name)
  return names
}

export function typeImport(name: ts.Identifier): boolean {
  if (ts.isImportSpecifier(name.parent) && name.parent.isTypeOnly) return true
  let node: ts.Node = name.parent
  while (!ts.isImportClause(node) && !ts.isSourceFile(node)) node = node.parent
  return ts.isImportClause(node) && node.phaseModifier === K.TypeKeyword
}
