/**
 * Checks an app's schema before Wallport builds it.
 *
 * Each app has its own Relate store in its own worker, so a schema cannot reach
 * another app's data and @cypher is allowed. What is refused here is what
 * cannot work on Relate: the library implements @authorization and
 * @authentication, and reads of temporal types, with APOC calls Relate lacks.
 */
import { parse, visit } from "../data/graphql-cjs.js";

export const MAX_TYPE_DEFS_BYTES = 64 * 1024;

const UNSUPPORTED_DIRECTIVES: Record<string, string> = {
  authorization: "Wallport decides who can reach an app; @authorization needs APOC, which Relate does not have",
  authentication: "Wallport decides who can reach an app; @authentication needs APOC, which Relate does not have",
  subscription: "Live updates come from wallport.live in the page, not GraphQL subscriptions",
};

const UNSUPPORTED_TYPES: Record<string, string> = {
  DateTime: "store times as an Int of milliseconds or an ISO String",
  Date: "store dates as an ISO String",
  Time: "store times as a String",
  LocalTime: "store times as a String",
  LocalDateTime: "store times as an ISO String",
  Duration: "store durations as an Int of milliseconds",
};

export class AppSchemaError extends Error {}

/** Throws AppSchemaError with every problem found, or returns nothing. */
export function checkTypeDefs(typeDefs: string): void {
  if (Buffer.byteLength(typeDefs, "utf8") > MAX_TYPE_DEFS_BYTES) {
    throw new AppSchemaError(`The schema is larger than ${MAX_TYPE_DEFS_BYTES / 1024} KB`);
  }
  let document;
  try {
    document = parse(typeDefs);
  } catch (error) {
    throw new AppSchemaError(`The schema is not valid GraphQL: ${(error as Error).message}`);
  }
  const problems = new Set<string>();
  let nodes = 0;
  visit(document, {
    ObjectTypeDefinition(node) {
      if (node.directives?.some((directive) => directive.name.value === "node")) nodes += 1;
    },
    Directive(node) {
      const why = UNSUPPORTED_DIRECTIVES[node.name.value];
      if (why) problems.add(`@${node.name.value} is not supported: ${why}.`);
    },
    NamedType(node) {
      const why = UNSUPPORTED_TYPES[node.name.value];
      if (why) problems.add(`${node.name.value} fields are not supported on Relate: ${why}.`);
    },
    OperationDefinition() {
      problems.add("A schema holds type definitions only, not queries or mutations.");
    },
  });
  if (nodes === 0) problems.add("Mark at least one type with @node so it is stored.");
  if (problems.size) throw new AppSchemaError([...problems].join(" "));
}
