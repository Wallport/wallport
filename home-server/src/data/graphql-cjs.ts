/**
 * @neo4j/graphql is CommonJS and loads the CommonJS build of `graphql`.
 * Importing `graphql` from an ES module loads a second copy, and graphql-js
 * refuses to execute a schema built by a different copy. Load the same
 * CommonJS build here and use this module wherever a schema is executed.
 */
import { createRequire } from "node:module";
import type * as GraphQL from "graphql";

const graphqlCjs = createRequire(import.meta.url)("graphql") as typeof GraphQL;

export const graphql = graphqlCjs.graphql;
export const parse = graphqlCjs.parse;
export const visit = graphqlCjs.visit;
export const printSchema = graphqlCjs.printSchema;
export const print = graphqlCjs.print;
export const Kind = graphqlCjs.Kind;
export const validate = graphqlCjs.validate;
export const execute = graphqlCjs.execute;
export const specifiedRules = graphqlCjs.specifiedRules;
export const TypeInfo = graphqlCjs.TypeInfo;
export const visitWithTypeInfo = graphqlCjs.visitWithTypeInfo;
export const GraphQLError = graphqlCjs.GraphQLError;
export type { DocumentNode, GraphQLSchema, ValidationContext, ASTVisitor } from "graphql";
