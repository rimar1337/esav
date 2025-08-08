type QueryClause = {
  match?: Record<string, unknown>;
  term?: Record<string, unknown>;
  bool?: {
    must?: QueryClause[];
    must_not?: QueryClause[];
    should?: QueryClause[];
    filter?: QueryClause[];
  };
  range?: Record<string, Record<string, unknown>>;
  nested?: {
    path: string;
    query: QueryClause;
  };
  exists?: {
    field: string;
  };
};

// function getField(obj: Record<string, any>, path: string): any {
//     return path.split('.').reduce((acc, part) => acc && acc[part], obj);
// }

export function getSafeField(obj: Record<string, any>, path: string): any {
  if (obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, path)) {
    return obj[path];
  }
  return path.split('.').reduce((acc, part) => acc?.[part], obj);
}

export function matchDocAgainstQuery(doc: Record<string, unknown>, query: QueryClause): boolean {
  console.log(JSON.stringify(doc, null, 2));
  if (!query || Object.keys(query).length === 0) {
    console.log("✅ Accepted: No query provided, accepting all docs.");
    return true;
  }

  for (const key in query) {
    const clauseValue = (query as any)[key];

    switch (key) {
      case 'term': {
        const [field, value] = Object.entries(clauseValue as object)[0];
        const docValue = getSafeField(doc, field);
        if (docValue !== value) {
          console.log(`❌ Rejected: term mismatch on field '${field}', expected '${value}', got '${docValue}'`);
          return false;
        }
        console.log(`✅ Passed: term match on field '${field}' with value '${value}'`);
        break;
      }

      case 'terms': {
          const [field, queryValues] = Object.entries(clauseValue as object)[0];
          if (!Array.isArray(queryValues)) return false; 

          const docValue = getSafeField(doc, field);
          if (docValue === undefined) return false;

          if (Array.isArray(docValue)) {
              return docValue.some(v => queryValues.includes(v));
          } else {
              return queryValues.includes(docValue);
          }
      }

      case 'match': {
        const [field, value] = Object.entries(clauseValue as object)[0];
        const fieldValue = getSafeField(doc, field);
        if (typeof fieldValue !== 'string') {
          console.log(`❌ Rejected: match expected string field '${field}', got non-string:`, fieldValue);
          return false;
        }
        if (!fieldValue.includes(String(value))) {
          console.log(`❌ Rejected: match failed on field '${field}', expected to include '${value}', got '${fieldValue}'`);
          return false;
        }
        console.log(`✅ Passed: match succeeded on field '${field}' includes '${value}'`);
        break;
      }

      case 'bool': {
        const boolQuery = clauseValue as QueryClause['bool'];

        if (boolQuery?.must?.some(q => !matchDocAgainstQuery(doc, q))) {
          console.log("❌ Rejected: bool.must clause failed.");
          return false;
        }
        if (boolQuery?.filter?.some(q => !matchDocAgainstQuery(doc, q))) {
          console.log("❌ Rejected: bool.filter clause failed.");
          return false;
        }
        if (boolQuery?.must_not?.some(q => matchDocAgainstQuery(doc, q))) {
          console.log("❌ Rejected: bool.must_not clause matched (should not have).");
          return false;
        }
        if (boolQuery?.should?.length && !boolQuery.should.some(q => matchDocAgainstQuery(doc, q))) {
          console.log("❌ Rejected: bool.should clause did not match any.");
          return false;
        }
        console.log("✅ Passed: bool clause matched.");
        break;
      }

      case 'range': {
        const [field, range] = Object.entries(clauseValue as object)[0];
        const value = getSafeField(doc, field);
        if (value === undefined) {
          console.log(`❌ Rejected: range field '${field}' is undefined in doc.`);
          return false;
        }

        for (const [op, opValue] of Object.entries(range as object)) {
          const numValue = Number(value);
          const numOpValue = Number(opValue);
          const isNumeric = !isNaN(numValue) && !isNaN(numOpValue);
          let passed = true;

          switch (op) {
            case 'gt':
              passed = isNumeric ? numValue > numOpValue : String(value) > String(opValue);
              break;
            case 'gte':
              passed = isNumeric ? numValue >= numOpValue : String(value) >= String(opValue);
              break;
            case 'lt':
              passed = isNumeric ? numValue < numOpValue : String(value) < String(opValue);
              break;
            case 'lte':
              passed = isNumeric ? numValue <= numOpValue : String(value) <= String(opValue);
              break;
          }

          if (!passed) {
            console.log(`❌ Rejected: range.${op} failed on field '${field}', value '${value}' vs '${opValue}'`);
            return false;
          }
        }

        console.log(`✅ Passed: range match on field '${field}'`);
        break;
      }

      case 'exists': {
        const field = (clauseValue as { field: string }).field;
        if (getSafeField(doc, field) === undefined) {
          console.log(`❌ Rejected: exists failed, field '${field}' not found`);
          return false;
        }
        console.log(`✅ Passed: exists matched, field '${field}' exists`);
        break;
      }

      default:
        console.log(`ℹ️ Ignored unknown query clause: '${key}'`);
        break;
    }
  }

  console.log("✅ Accepted: Document matched all clauses.");
  return true;
}

const ALLOWED_QUERY_CLAUSES = new Set([
  'term',
  'terms',
  'bool',
  'range',
  'exists',
]);

const FORBIDDEN_QUERY_CLAUSES = new Set([
  'match',
  'multi_match',
  'match_phrase',
  'query_string',
  'simple_query_string',
  'fuzzy',
  'script',
  'function_score',
  'more_like_this',
  'percolate',
]);

function validateClause(clause: Record<string, unknown>) {
  for (const key in clause) {
    if (FORBIDDEN_QUERY_CLAUSES.has(key)) {
      throw new Error(`Query clause '${key}' is not allowed for live sync due to non-deterministic behavior. Please use deterministic clauses like 'term' or 'range'.`);
    }

    if (!ALLOWED_QUERY_CLAUSES.has(key)) {
      throw new Error(`Query clause '${key}' is not supported for live sync.`);
    }

    const value = clause[key];
    if (key === 'bool' && typeof value === 'object' && value !== null) {
      const boolClauses = value as Record<string, unknown[]>;
      for (const boolType of ['must', 'filter', 'should', 'must_not']) {
        if (Array.isArray(boolClauses[boolType])) {
          for (const subClause of boolClauses[boolType]) {
            if (typeof subClause === 'object' && subClause !== null) {
              validateClause(subClause as Record<string, unknown>);
            }
          }
        }
      }
    }
  }
}

export function validateLiveQuery(esQuery: Record<string, unknown>): void {
  // a query must have an explicit 'sort' clause
  // which prevents non-deterministic sorting (bad)
  const sortClause = esQuery.sort as any[];
  if (!Array.isArray(sortClause) || sortClause.length === 0) {
    throw new Error("Live queries must include an explicit 'sort' clause for deterministic ordering (e.g., sort: [{ '$metadata.indexedAt': 'desc' }]).");
  }

  // and also of the supported deterministic clauses (no text searches)
  const queryPart = esQuery.query as Record<string, unknown>;
  if (queryPart) {
    validateClause(queryPart);
  }
}