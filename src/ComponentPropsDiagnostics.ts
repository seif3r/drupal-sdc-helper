import * as vscode from "vscode";
import { getComponentById, getComponentYamlData } from "./utils";

const DIAGNOSTIC_SOURCE = "Drupal SDC";
const INVALID_ENUM_CODE = "invalid-enum-value";
const INVALID_TYPE_CODE = "invalid-type";

// Start of a component call with an inline props object:
//   include('module:comp', {     include 'module:comp' with {     embed 'module:comp' with {
const COMPONENT_CALL_REGEX =
  /(?:include|embed)\s*(?:\(\s*)?(['"])(?<componentId>[A-Za-z0-9_-]+:[A-Za-z0-9_\/-]+)\1(?:\s*\))?(?:\s*,\s*|\s+with\s+)\{/g;

/** JSON Schema types that a Twig literal can be checked against. */
const JSON_TYPES = ["string", "number", "integer", "boolean", "null", "array", "object"];

type LiteralKind = "string" | "number" | "integer" | "boolean" | "null" | "array" | "object";

interface PropLiteral {
  name: string;
  kind: LiteralKind;
  /** Parsed value for scalars; undefined for arrays and objects. */
  value?: string | number | boolean | null;
  /** Offsets of the value as written (including quotes or brackets). */
  start: number;
  end: number;
}

/** Index just past the string starting at `i` (which holds the quote). */
const skipString = (text: string, i: number): number => {
  const quote = text[i];
  i++;
  while (i < text.length && text[i] !== quote) {
    if (text[i] === "\\") {
      i++;
    }
    i++;
  }
  return i + 1;
};

/** Index just past the bracketed value starting at `i`. */
const skipBrackets = (text: string, i: number): number => {
  let depth = 0;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      i = skipString(text, i) - 1;
    } else if (ch === "{" || ch === "[" || ch === "(") {
      depth++;
    } else if (ch === "}" || ch === "]" || ch === ")") {
      depth--;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return text.length;
};

/**
 * Parses the value starting at `i`. Returns null for anything that isn't a
 * plain literal (variables, function calls, filters, `~` concatenation, ...),
 * since those can't be checked statically.
 */
const parseLiteral = (
  text: string,
  i: number,
): Omit<PropLiteral, "name" | "start"> | null => {
  const ch = text[i];
  let end: number;
  let kind: LiteralKind;
  let value: PropLiteral["value"];

  if (ch === "'" || ch === '"') {
    end = skipString(text, i);
    kind = "string";
    value = text.substring(i + 1, end - 1).replace(/\\(.)/g, "$1");
  } else if (ch === "{" || ch === "[") {
    end = skipBrackets(text, i);
    // Render arrays ({'#type': ...}) are rendered by Drupal and may be passed
    // to string props, so don't treat them as plain objects.
    if (ch === "{" && /^\{\s*['"]#/.test(text.substring(i, end))) {
      return null;
    }
    kind = ch === "{" ? "object" : "array";
  } else {
    const m = /(?:true|false|null|none|-?\d+(?:\.\d+)?)(?![\w.])/iy;
    m.lastIndex = i;
    const match = m.exec(text);
    if (!match) {
      return null;
    }
    end = i + match[0].length;
    const word = match[0].toLowerCase();
    if (word === "true" || word === "false") {
      kind = "boolean";
      value = word === "true";
    } else if (word === "null" || word === "none") {
      kind = "null";
      value = null;
    } else {
      value = Number(match[0]);
      kind = Number.isInteger(value) && !match[0].includes(".") ? "integer" : "number";
    }
  }

  // Only a literal if nothing else follows it (no filters, operators, ...).
  const rest = /\s*([,}])/y;
  rest.lastIndex = end;
  return rest.test(text) ? { kind, value, end } : null;
};

/** Reads the top-level `key: literal` pairs of the props object at `openIndex`. */
const readPropLiterals = (text: string, openIndex: number): PropLiteral[] => {
  const literals: PropLiteral[] = [];
  const keyRegex = /\s*(?:(['"])(\w+)\1|(\w+))\s*:\s*/y;

  let i = openIndex + 1;
  while (i < text.length) {
    keyRegex.lastIndex = i;
    const key = keyRegex.exec(text);
    if (key) {
      const valueStart = keyRegex.lastIndex;
      const literal = parseLiteral(text, valueStart);
      if (literal) {
        literals.push({ name: key[2] ?? key[3], start: valueStart, ...literal });
      }
      i = valueStart;
    }

    // Move to the next top-level "," or the closing "}".
    let depth = 0;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === "'" || ch === '"') {
        i = skipString(text, i) - 1;
      } else if (ch === "{" || ch === "[" || ch === "(") {
        depth++;
      } else if (ch === "}" || ch === "]" || ch === ")") {
        if (depth === 0) {
          return literals;
        }
        depth--;
      } else if (ch === "," && depth === 0) {
        i++;
        break;
      }
    }
  }
  return literals;
};

const formatValue = (value: unknown): string =>
  typeof value === "string" ? `'${value.replace(/'/g, "\\'")}'` : String(value);

/** Checks a literal against a JSON Schema `type` (string or list of strings). */
const matchesType = (kind: LiteralKind, type: unknown): boolean | undefined => {
  const types = (Array.isArray(type) ? type : [type]).filter((t): t is string => typeof t === "string");
  // Unknown or PHP class types (e.g. Drupal\Core\Template\Attribute): don't guess.
  if (types.length === 0 || types.some((t) => !JSON_TYPES.includes(t))) {
    return undefined;
  }
  return types.some((t) => t === kind || (t === "number" && kind === "integer"));
};

type DiagnosticWithValues = vscode.Diagnostic & { allowedValues?: unknown[] };

/** Finds literal prop values with the wrong type or not in the prop's `enum`. */
export const getComponentPropsDiagnostics = async (
  document: vscode.TextDocument,
): Promise<vscode.Diagnostic[]> => {
  const text = document.getText();
  const diagnostics: vscode.Diagnostic[] = [];

  for (const call of text.matchAll(COMPONENT_CALL_REGEX)) {
    const componentId = call.groups!.componentId;
    const component = await getComponentById(componentId);
    if (!component) {
      continue;
    }
    const props = getComponentYamlData(component.path)?.props?.properties;
    if (!props) {
      continue;
    }

    const openIndex = call.index! + call[0].length - 1;
    for (const literal of readPropLiterals(text, openIndex)) {
      const schema = props[literal.name];
      if (!schema) {
        continue;
      }
      const range = new vscode.Range(
        document.positionAt(literal.start),
        document.positionAt(literal.end),
      );
      const written = document.getText(range);

      if (matchesType(literal.kind, schema.type) === false) {
        const expected = Array.isArray(schema.type) ? schema.type.join(" | ") : schema.type;
        const diagnostic = new vscode.Diagnostic(
          range,
          `Invalid type for prop "${literal.name}" of ${componentId}: expected ${expected}, got ${literal.kind} (${written}).`,
          vscode.DiagnosticSeverity.Error,
        );
        diagnostic.source = DIAGNOSTIC_SOURCE;
        diagnostic.code = INVALID_TYPE_CODE;
        if (Array.isArray(schema.enum)) {
          (diagnostic as DiagnosticWithValues).allowedValues = schema.enum;
        }
        diagnostics.push(diagnostic);
        continue;
      }

      const allowed = schema.enum;
      if (
        Array.isArray(allowed) &&
        allowed.length > 0 &&
        literal.value !== undefined &&
        !allowed.includes(literal.value)
      ) {
        const diagnostic = new vscode.Diagnostic(
          range,
          `Invalid value ${written} for prop "${literal.name}" of ${componentId}. ` +
            `Allowed: ${allowed.map(formatValue).join(", ")}.`,
          vscode.DiagnosticSeverity.Error,
        );
        diagnostic.source = DIAGNOSTIC_SOURCE;
        diagnostic.code = INVALID_ENUM_CODE;
        (diagnostic as DiagnosticWithValues).allowedValues = allowed;
        diagnostics.push(diagnostic);
      }
    }
  }

  return diagnostics;
};

/** Offers "Change to <value>" for each allowed value of an enum prop. */
export class ComponentPropsCodeActionProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [vscode.CodeActionKind.QuickFix];

  public provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range,
    context: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];
    for (const diagnostic of context.diagnostics) {
      if (diagnostic.source !== DIAGNOSTIC_SOURCE) {
        continue;
      }
      for (const value of (diagnostic as DiagnosticWithValues).allowedValues ?? []) {
        const formatted = formatValue(value);
        const action = new vscode.CodeAction(`Change to ${formatted}`, vscode.CodeActionKind.QuickFix);
        action.edit = new vscode.WorkspaceEdit();
        action.edit.replace(document.uri, diagnostic.range, formatted);
        action.diagnostics = [diagnostic];
        actions.push(action);
      }
    }
    return actions;
  }
}

const isTwig = (document: vscode.TextDocument) =>
  document.uri.scheme === "file" && (document.languageId === "twig" || document.fileName.endsWith(".twig"));

/** Validates open Twig documents as they are opened and edited. */
export const registerComponentPropsDiagnostics = (context: vscode.ExtensionContext) => {
  const collection = vscode.languages.createDiagnosticCollection("drupal-sdc");
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const validate = async (document: vscode.TextDocument) => {
    if (!isTwig(document)) {
      return;
    }
    const version = document.version;
    const diagnostics = await getComponentPropsDiagnostics(document);
    // Skip stale results if the document changed while validating.
    if (!document.isClosed && document.version === version) {
      collection.set(document.uri, diagnostics);
    }
  };

  const scheduleValidate = (document: vscode.TextDocument) => {
    const key = document.uri.toString();
    clearTimeout(timers.get(key));
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        validate(document);
      }, 300),
    );
  };

  vscode.workspace.textDocuments.forEach(validate);

  context.subscriptions.push(
    collection,
    vscode.workspace.onDidOpenTextDocument(validate),
    vscode.workspace.onDidChangeTextDocument((e) => scheduleValidate(e.document)),
    vscode.workspace.onDidCloseTextDocument((document) => {
      clearTimeout(timers.get(document.uri.toString()));
      collection.delete(document.uri);
    }),
    // Re-check open documents when a component definition changes.
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (document.fileName.endsWith(".component.yml")) {
        vscode.workspace.textDocuments.forEach(validate);
      }
    }),
    vscode.languages.registerCodeActionsProvider(
      { scheme: "file", pattern: "**/*.twig" },
      new ComponentPropsCodeActionProvider(),
      { providedCodeActionKinds: ComponentPropsCodeActionProvider.providedCodeActionKinds },
    ),
    { dispose: () => timers.forEach((t) => clearTimeout(t)) },
  );
};
