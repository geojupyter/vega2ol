import { parseExpression } from "vega-expression";
import type { ExpressionValue } from "ol/expr/expression.js";

/**
 * OpenLayers expression types
 * OL expressions are arrays: ['operator', arg1, arg2, ...] or ['case', condition, value, ...]
 */

/**
 * Vega AST node types (simplified)
 */
interface VegaNode {
  type: string;
  [key: string]: any;
}

/**
 * Operator mapping from Vega operators to OpenLayers operators
 */
export const OPERATOR_MAPPING: Record<string, string> = {
  // Comparison operators
  "==": "==",
  "!=": "!=",
  "===": "==",
  "!==": "!=",
  "<": "<",
  "<=": "<=",
  ">": ">",
  ">=": ">=",

  // Logical operators
  "&&": "all",
  "||": "any",

  // Arithmetic operators
  "+": "+",
  "-": "-",
  "*": "*",
  "/": "/",
  "%": "%",
};

/**
 * Constants mapping from Vega constants to OpenLayers constants
 */
export const CONSTANTS_MAPPING: Record<string, number> = {
  PI: Math.PI,
  E: Math.E,
  LN2: Math.LN2,
  LN10: Math.LN10,
  LOG2E: Math.LOG2E,
  LOG10E: Math.LOG10E,
  SQRT1_2: Math.SQRT1_2,
  SQRT2: Math.SQRT2,
  MIN_VALUE: Number.MIN_VALUE,
  MAX_VALUE: Number.MAX_VALUE,
};

/**
 * Function mapping from Vega functions to OpenLayers functions
 */
export const FUNCTION_MAPPING: Record<string, string> = {
  // Math functions
  abs: "abs",
  floor: "floor",
  ceil: "ceil",
  round: "round",
  sqrt: "sqrt",
  pow: "^",
  sin: "sin",
  cos: "cos",
  atan: "atan",
  atan2: "atan",
  clamp: "clamp",
  rgb: "rgb",
};

/**
 * Custom error class for Vega2OL transpilation errors
 */
export class Vega2OLError extends Error {
  constructor(message: string) {
    const fullMessage = `${message}, note that only a subset of Vega is supported`;
    super(fullMessage);
    this.name = "Vega2OLError";
  }
}

/**
 * Visitor class to convert Vega AST to OpenLayers expressions
 */
class VegaToOLVisitor {
  private scope: Record<string, ExpressionValue> = {};

  private isNegativeOne(node: VegaNode): boolean {
    // Case 1: Literal -1
    if (node.type === "Literal" && node.value === -1) {
      return true;
    }

    // Case 2: UnaryExpression: -1
    if (
      node.type === "UnaryExpression" &&
      node.operator === "-" &&
      node.argument?.type === "Literal" &&
      node.argument.value === 1
    ) {
      return true;
    }

    return false;
  }

  private isStringExpression(node: VegaNode): boolean {
    if (node.type === "Literal" && typeof node.value === "string") {
      return true;
    }

    if (node.type === "BinaryExpression" && node.operator === "+") {
      return (
        this.isStringExpression(node.left) ||
        this.isStringExpression(node.right)
      );
    }

    return false;
  }

  private nullishCheck(value: ExpressionValue): ExpressionValue {
    if (!Array.isArray(value) || value[0] !== "get") return false;

    // A missing value becomes zero after coalescing. An existing zero stays zero.
    return ["all", ["!=", value, 0], ["==", ["coalesce", value, 0], 0]];
  }

  private scalarCheck(value: ExpressionValue): ExpressionValue {
    if (!Array.isArray(value)) return true;

    const [operator] = value;
    if (operator !== "get") {
      return typeof operator === "string" && operator !== "color";
    }

    return [
      "any",
      ["==", value, ["number", value, 0]],
      ["==", value, ["string", value, ""]],
      ["==", value, true],
      ["==", value, false],
    ];
  }

  private looseEquals(
    left: ExpressionValue,
    right: ExpressionValue,
  ): ExpressionValue {
    // Compare the selected branch without imposing a shared type on both outputs.
    const conditional = [left, right].find(
      (value) => Array.isArray(value) && value[0] === "case" && value.length === 4,
    );
    if (Array.isArray(conditional)) {
      const [, condition, consequent, alternate] = conditional;
      const other = conditional === left ? right : left;
      return [
        "case",
        condition,
        this.looseEquals(consequent, other),
        this.looseEquals(alternate, other),
      ];
    }

    if (!Array.isArray(left) && !Array.isArray(right)) {
      return left == right;
    }

    const field = [left, right].find(
      (value) => Array.isArray(value) && value[0] === "get",
    );
    if (field) {
      const other = field === left ? right : left;
      // Keep ordinary string categories on the native OpenLayers path.
      if (typeof other === "string" && Number.isNaN(Number(other))) {
        return ["==", left, right];
      }
      // Numeric coercion preserves nonzero comparisons in both renderers.
      if (typeof other === "number" && other !== 0) {
        return ["==", ["*", field, 1], other];
      }
    }

    const leftScalar = this.scalarCheck(left);
    const rightScalar = this.scalarCheck(right);
    const strictEqual: ExpressionValue = ["==", left, right];
    if (leftScalar === false && rightScalar === false) {
      return strictEqual;
    }

    const cases: ExpressionValue[] = [];
    const leftNullish = this.nullishCheck(left);
    const rightNullish = this.nullishCheck(right);
    if (leftNullish !== false || rightNullish !== false) {
      cases.push(
        ["any", leftNullish, rightNullish],
        ["all", leftNullish, rightNullish],
      );
    }
    if (leftScalar !== true && rightScalar !== true) {
      // Two reference values use identity, even when their contents compare equally.
      cases.push(["!", ["any", leftScalar, rightScalar]], strictEqual);
    }
    // Relational operators coerce mixed scalar types and compare strings lexically.
    const equal: ExpressionValue = [
      "all",
      ["<=", left, right],
      [">=", left, right],
    ];
    return cases.length ? ["case", ...cases, equal] : equal;
  }

  visit(node: VegaNode): ExpressionValue {
    if (!node || !node.type) {
      throw new Vega2OLError("Invalid AST node");
    }

    const method = `visit${node.type}`;
    if (typeof (this as any)[method] === "function") {
      return (this as any)[method](node);
    }

    throw new Vega2OLError(`Unsupported ${node.type} node`);
  }

  // Literal values
  visitLiteral(node: VegaNode): ExpressionValue {
    const { value } = node;

    if (value === null) {
      throw new Vega2OLError(
        `Null literals are not supported in OpenLayers expressions`,
      );
    }

    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value;
    if (typeof value === "string") return value;

    throw new Vega2OLError(`Unsupported literal type: ${typeof value}`);
  }

  // Member access: datum.value, datum['value']
  visitMemberExpression(node: VegaNode): ExpressionValue {
    const { object, property, computed } = node;

    if (object.type !== "Identifier" || object.name !== "datum") {
      throw new Vega2OLError("Unsupported member access");
    }

    if (!computed && property.type === "Identifier") {
      return ["get", property.name];
    }

    if (
      property.type === "Literal" &&
      (typeof property.value === "string" || typeof property.value === "number")
    ) {
      return ["get", String(property.value)];
    }

    throw new Vega2OLError(
      "Computed datum keys must be string or number literals",
    );
  }

  isIndexOfCall(node: VegaNode): boolean {
    return (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name.toLowerCase() === "indexof"
    );
  }

  // Binary operations: a + b, a > b, etc.
  visitBinaryExpression(node: VegaNode): ExpressionValue {
    const { operator, left, right } = node;

    // Special handling for indexOf comparisons
    if (operator === "!=" || operator === "==") {
      let call: VegaNode | null = null;

      if (this.isIndexOfCall(left) && this.isNegativeOne(right)) {
        call = left as VegaNode;
      } else if (this.isIndexOfCall(right) && this.isNegativeOne(left)) {
        call = right as VegaNode;
      }

      if (call) {
        const [arrayArg, valueArg] = call.arguments || [];

        if (arrayArg && valueArg) {
          if (arrayArg.type !== "ArrayExpression") {
            throw new Vega2OLError(
              "indexof requires an array literal as its first argument",
            );
          }

          const arrayOL = this.visit(arrayArg);
          const valueOL = this.visit(valueArg);

          const inExpr: ExpressionValue = [
            "in",
            valueOL,
            ["literal", arrayOL] as ExpressionValue,
          ];

          // indexof(...) != -1 → is in
          if (operator === "!=") {
            return inExpr;
          }

          // indexof(...) == -1 → is NOT in
          if (operator === "==") {
            return ["!", inExpr];
          }
        }
      }
    }

    const leftOL = this.visit(left);
    const rightOL = this.visit(right);

    if (operator === "==" || operator === "!=") {
      const equal = this.looseEquals(leftOL, rightOL);
      return operator === "==" ? equal : ["!", equal];
    }
    if (
      (operator === "===" || operator === "!==") &&
      !Array.isArray(leftOL) &&
      !Array.isArray(rightOL)
    ) {
      return operator === "===" ? leftOL === rightOL : leftOL !== rightOL;
    }

    // String Concatination: a + b where either a or b is a string
    if (
      operator === "+" &&
      (this.isStringExpression(left) || this.isStringExpression(right))
    ) {
      return ["concat", leftOL, rightOL];
    }

    const olOp = OPERATOR_MAPPING[operator];
    if (!olOp) {
      throw new Vega2OLError(`Unsupported binary operator: ${operator}`);
    }

    return [olOp, leftOL, rightOL];
  }

  // Unary operations: !x, -x, +x
  visitUnaryExpression(node: VegaNode): ExpressionValue {
    const { operator, argument } = node;
    const argOL = this.visit(argument);

    if (operator === "!") {
      return ["!", argOL];
    }
    if (operator === "-") {
      return ["*", argOL, -1];
    }
    if (operator === "+") {
      return argOL;
    }

    throw new Vega2OLError(`Unsupported unary operator: ${operator}`);
  }

  // Conditional: test ? consequent : alternate
  visitConditionalExpression(node: VegaNode): ExpressionValue {
    const { test, consequent, alternate } = node;
    const testOL = this.visit(test);
    const consequentOL = this.visit(consequent);
    const alternateOL = this.visit(alternate);

    // OL 'case' expression: ['case', condition1, value1, condition2, value2, ..., defaultValue]
    return ["case", testOL, consequentOL, alternateOL];
  }

  // Function calls: floor(x), ceil(y), etc.
  visitCallExpression(node: VegaNode): ExpressionValue {
    const { callee, arguments: args } = node;

    let funcName: string;
    if (callee.type === "Identifier") {
      funcName = callee.name;
    } else if (
      callee.type === "MemberExpression" &&
      callee.object.name === "Math"
    ) {
      funcName = callee.property;
    } else {
      throw new Vega2OLError(`Unsupported function call`);
    }

    if (this.isIndexOfCall(node)) {
      throw new Vega2OLError(
        `indexof is only supported in the pattern 'indexof(array, value) != -1' (or '== -1'), ` +
          `it cannot be used as a standalone expression in OpenLayers`,
      );
    }

    // rgb(r, g, b[, opacity]) → OL ['color', r, g, b, a].
    if (
      funcName.toLowerCase() === "rgb" &&
      (args.length === 3 || args.length === 4)
    ) {
      const [r, g, b, a] = args;
      return [
        "color",
        this.visit(r),
        this.visit(g),
        this.visit(b),
        a ? this.visit(a) : 1,
      ] as ExpressionValue;
    }

    const olFunc = FUNCTION_MAPPING[funcName.toLowerCase()];
    if (!olFunc) {
      throw new Vega2OLError(`Unsupported function: ${funcName}`);
    }

    const olArgs = args.map((arg: VegaNode) => this.visit(arg));
    return [olFunc, ...olArgs];
  }

  // Array literal: [1, 2, 3]
  visitArrayExpression(node: VegaNode): ExpressionValue {
    const { elements } = node;
    return elements.map((elem: VegaNode) => this.visit(elem));
  }

  // Logical expressions
  visitLogicalExpression(node: VegaNode): ExpressionValue {
    const { operator, left, right } = node;

    const leftOL = this.visit(left);
    const rightOL = this.visit(right);

    const olOp = OPERATOR_MAPPING[operator];
    if (!olOp) {
      throw new Vega2OLError(`Unsupported logical operator: ${operator}`);
    }

    return [olOp, leftOL, rightOL];
  }

  // Identifier/Variable: x, PI, etc.
  visitIdentifier(node: VegaNode): ExpressionValue {
    const { name } = node;

    // Check if it's in the current scope
    if (name in this.scope) {
      return this.scope[name];
    }

    if (name in CONSTANTS_MAPPING) {
      return CONSTANTS_MAPPING[name];
    }

    // Return as string (might be a function or field)
    return name;
  }
}

/**
 * Main transpiler function
 * @param vegaExpressionStr - A Vega expression string (e.g., "datum.value > 100 ? 'red' : 'blue'")
 * @returns OpenLayers expression array
 */
export function vega2ol(vegaExpressionStr: string): ExpressionValue {
  if (typeof vegaExpressionStr !== "string") {
    throw new Vega2OLError("Input must be a string");
  }

  try {
    // Parse Vega expression to AST
    const ast = parseExpression(vegaExpressionStr);

    // Visit the AST and convert to OL expression
    const visitor = new VegaToOLVisitor();
    const olExpression = visitor.visit(ast);

    return olExpression;
  } catch (error) {
    if (error instanceof Vega2OLError) {
      throw error;
    }
    throw new Vega2OLError(
      `Failed to parse expression: ${(error as Error).message}`,
    );
  }
}

export { ExpressionValue as OLExpression, VegaNode };
