/** Untrusted catalog strings cannot supply arbitrary DDL clauses. */
export const schemaTypes = {
  mysql: /^(?:(?:tinyint|smallint|mediumint|int|bigint)(?: unsigned)?|date|datetime|text|blob|json|(?:var)?char\([1-9]\d{0,4}\)|decimal\([1-9]\d?,\d{1,2}\))$/i,
  postgresql: /^(?:smallint|integer|bigint|text|boolean|date|uuid|jsonb?|bytea|character varying\([1-9]\d{0,7}\)|numeric\([1-9]\d{0,3},\d{1,4}\))$/i,
  sqlite: /^(?:integer|real|text|blob|numeric)$/i,
};
