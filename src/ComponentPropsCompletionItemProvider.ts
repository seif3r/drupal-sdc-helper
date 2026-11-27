import * as vscode from "vscode";
import { getComponentIndex } from "./ComponentIndexer";
import { COMPONENT_ID_REGEX, getComponentById, getComponentYamlData } from "./utils";

export class ComponentPropsCompletionItemProvider implements vscode.CompletionItemProvider {
  public async provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): Promise<vscode.CompletionItem[]> {
    let textBeforeCursor = "";
    let foundStart = false;

    for (let i = position.line; i >= Math.max(0, position.line - 20); i--) {
      const lineText =
        i === position.line
          ? document.lineAt(i).text.substring(0, position.character)
          : document.lineAt(i).text;

      textBeforeCursor = i === position.line ? lineText : lineText + "\n" + textBeforeCursor;

      if (/(?:include|embed)\b/.test(lineText)) {
        foundStart = true;
        break;
      }
    }

    if (!foundStart) {
      return [];
    }

    // Matches: include 'module:comp' with { ...
    // Matches: include('module:comp', { ...
    const contextRegex =
      /(?:include|embed)\s*(?:\(\s*)?['"](?<componentId>[A-Za-z0-9_:\/-]+)['"](?:\s*\))?(?:\s*,\s*|\s+with\s+)\{[^}]*$/;

    const match = textBeforeCursor.match(contextRegex);

    if (!match?.groups?.componentId) {
      return [];
    }

    const targetComponentId = match.groups.componentId;

    const component = await getComponentById(targetComponentId);
    if (!component?.path) {
      return [];
    }

    const yamlData = getComponentYamlData(component.path);
    const props = yamlData?.props?.properties ?? {};
    // Slots can also be passed as variables in the include() context.
    const slots = yamlData?.slots ?? {};

    // Cursor is in a value position, e.g. "variant: " or "variant: 'pri".
    const valueMatch = textBeforeCursor.match(
      /[{,\n]\s*(?<propName>\w+)\s*:\s*(?<quote>['"]?)(?<partial>[\w-]*)$/,
    );
    if (valueMatch?.groups) {
      return this.getEnumValueItems(props[valueMatch.groups.propName], valueMatch.groups, position);
    }

    const completionItems: vscode.CompletionItem[] = [];

    for (const [slotName, slotSchema] of Object.entries<any>(slots)) {
      const item = new vscode.CompletionItem(slotName, vscode.CompletionItemKind.Variable);

      item.detail = slotSchema?.title ? `SDC Slot: ${slotSchema.title}` : "SDC Slot";

      if (slotSchema?.description) {
        item.documentation = new vscode.MarkdownString(slotSchema.description);
      }

      item.insertText = new vscode.SnippetString(`${slotName}: \${1:value}`);
      // Listed after the props.
      item.sortText = `2-${slotName}`;

      completionItems.push(item);
    }

    for (const [propName, propSchema] of Object.entries<any>(props)) {
      const item = new vscode.CompletionItem(propName, vscode.CompletionItemKind.Property);

      item.detail = propSchema.type ? `SDC Prop (${propSchema.type})` : "SDC Prop";

      if (propSchema.description) {
        item.documentation = new vscode.MarkdownString(propSchema.description);
      }

      const enumValues = getEnumValues(propSchema);
      if (enumValues) {
        // Offer the allowed values as a dropdown, starting with the default.
        const ordered = [...enumValues].sort(
          (a, b) => Number(b === propSchema.default) - Number(a === propSchema.default),
        );
        const choices = ordered.map((v) => escapeChoice(formatValue(v))).join(",");
        item.insertText = new vscode.SnippetString(`${propName}: \${1|${choices}|}`);
        item.detail += ` = ${enumValues.map(formatValue).join(" | ")}`;
      } else {
        item.insertText = new vscode.SnippetString(`${propName}: \${1:value}`);
      }

      if (yamlData.props.required && yamlData.props.required.includes(propName)) {
        item.detail += " [Required]";
        item.sortText = `0-${propName}`;
      } else {
        item.sortText = `1-${propName}`;
      }

      completionItems.push(item);
    }

    return completionItems;
  }

  /** Completion items for the allowed values of a prop with an `enum`. */
  private getEnumValueItems(
    propSchema: any,
    context: { quote?: string; partial?: string },
    position: vscode.Position,
  ): vscode.CompletionItem[] {
    const enumValues = getEnumValues(propSchema);
    if (!enumValues) {
      return [];
    }

    const quote = context.quote ?? "";
    const partial = context.partial ?? "";
    const range = new vscode.Range(position.translate(0, -partial.length), position);

    return enumValues.map((value, index) => {
      const label = String(value);
      const item = new vscode.CompletionItem(label, vscode.CompletionItemKind.EnumMember);
      item.detail = value === propSchema.default ? "SDC Prop value (default)" : "SDC Prop value";
      // Strings need quotes unless the user already typed one.
      item.insertText = typeof value === "string" && !quote ? formatValue(value) : label;
      item.range = range;
      item.filterText = label;
      item.sortText = `${value === propSchema.default ? 0 : 1}-${String(index).padStart(3, "0")}`;
      return item;
    });
  }
}

const getEnumValues = (propSchema: any): unknown[] | null =>
  Array.isArray(propSchema?.enum) && propSchema.enum.length > 0 ? propSchema.enum : null;

/** Formats an enum value as it would be written in Twig. */
const formatValue = (value: unknown): string =>
  typeof value === "string" ? `'${value.replace(/'/g, "\\'")}'` : String(value);

/** Escapes characters that have a meaning inside a snippet choice. */
const escapeChoice = (value: string): string => value.replace(/[\\$}|,]/g, "\\$&");
