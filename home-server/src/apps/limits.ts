/**
 * Limits on what one GraphQL operation may ask of an app, checked before it
 * runs. The worker's time limit is the backstop; these refuse the obviously
 * expensive early, with a message the page's author can act on.
 */
import type { ASTVisitor, DocumentNode, GraphQLSchema, ValidationContext } from "../data/graphql-cjs.js";
import { GraphQLError, TypeInfo, parse, visit, visitWithTypeInfo } from "../data/graphql-cjs.js";

export const MAX_DEPTH = 10;
export const MAX_FIELDS = 400;
export const MAX_RESULT_BYTES = 512 * 1024;

/** Refuses selections nested deeper than MAX_DEPTH, counting through fragments. */
export function depthLimit(context: ValidationContext): ASTVisitor {
  const fragments = new Map(context.getDocument().definitions.flatMap((d) => (d.kind === "FragmentDefinition" ? [[d.name.value, d] as const] : [])));
  const depthOf = (node: { selectionSet?: { selections: readonly any[] } }, seen: Set<string>): number => {
    let deepest = 0;
    for (const selection of node.selectionSet?.selections ?? []) {
      if (selection.kind === "Field") deepest = Math.max(deepest, selection.selectionSet ? 1 + depthOf(selection, seen) : 1);
      else if (selection.kind === "InlineFragment") deepest = Math.max(deepest, depthOf(selection, seen));
      else if (selection.kind === "FragmentSpread" && !seen.has(selection.name.value)) {
        const fragment = fragments.get(selection.name.value);
        if (fragment) deepest = Math.max(deepest, depthOf(fragment, new Set([...seen, selection.name.value])));
      }
    }
    return deepest;
  };
  return {
    OperationDefinition(node) {
      const depth = depthOf(node, new Set());
      if (depth > MAX_DEPTH) context.reportError(new GraphQLError(`The query nests ${depth} levels deep; at most ${MAX_DEPTH} are allowed`, { nodes: [node] }));
    },
  };
}

/** Refuses operations that select more than MAX_FIELDS fields in all. */
export function fieldLimit(context: ValidationContext): ASTVisitor {
  let fields = 0;
  return {
    Field() {
      fields += 1;
    },
    Document: {
      leave(node) {
        if (fields > MAX_FIELDS) context.reportError(new GraphQLError(`The query selects ${fields} fields; at most ${MAX_FIELDS} are allowed`, { nodes: [node] }));
      },
    },
  };
}

/** "Type.field" for every field the schema backs with its own Cypher. */
export function cypherFields(typeDefs: string): Set<string> {
  const found = new Set<string>();
  visit(parse(typeDefs), {
    ObjectTypeDefinition(type) {
      for (const field of type.fields ?? []) {
        if (field.directives?.some((d) => d.name.value === "cypher")) found.add(`${type.name.value}.${field.name.value}`);
      }
    },
    ObjectTypeExtension(type) {
      for (const field of type.fields ?? []) {
        if (field.directives?.some((d) => d.name.value === "cypher")) found.add(`${type.name.value}.${field.name.value}`);
      }
    },
  });
  return found;
}

/** Whether an operation selects any field backed by the schema's own Cypher, which may touch anything. */
export function usesCustomCypher(schema: GraphQLSchema, document: DocumentNode, fields: Set<string>): boolean {
  if (fields.size === 0) return false;
  const info = new TypeInfo(schema);
  let found = false;
  visit(
    document,
    visitWithTypeInfo(info, {
      Field(node) {
        const parent = info.getParentType();
        if (parent && fields.has(`${parent.name}.${node.name.value}`)) found = true;
      },
    }),
  );
  return found;
}

/**
 * Every label-like name in a Cypher statement. The library names a node's
 * label wherever it matches, creates or deletes one, so this is a superset of
 * the labels a statement touches; stray words only make a rerun more likely.
 */
export function labelsIn(cypher: string, into: Set<string>): void {
  for (const match of cypher.matchAll(/:\s*`?([A-Za-z_][A-Za-z0-9_]*)`?/g)) into.add(match[1]!);
}
