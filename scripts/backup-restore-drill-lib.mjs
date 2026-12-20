import { spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export { matchRestoreTargets } from './restore-targets.mjs';

// No broad comment/whitespace filtering: only these two generated version lines,
// at the fixed dump-header position, are removed. SQL comments and bodies retain every byte.
export const SCHEMA_DUMP_FLAGS = [
  '--schema-only',
  '--format=plain',
  '--encoding=UTF8',
  '--quote-all-identifiers',
];
export const DUMP_RESTRICT_KEY = 'RastaRestoreDrill';
export function normalizeSchemaDump(raw) {
  if (!Buffer.isBuffer(raw) || !raw.length) throw new Error('Missing schema dump');
  const header = raw
    .subarray(0, 1024)
    .toString('utf8')
    .match(
      /^((?:--\n-- PostgreSQL database dump\n--\n\n)(?:\\restrict RastaRestoreDrill\n\n)?)(-- Dumped from database version [^\r\n]+\n-- Dumped by pg_dump version [^\r\n]+\n)/,
    );
  const footer = Buffer.from('--\n-- PostgreSQL database dump complete\n--\n\n');
  const end = raw.subarray(-256).toString('utf8');
  if (
    !header ||
    !(
      raw.subarray(-footer.length).equals(footer) ||
      end.endsWith(footer.toString() + `\\unrestrict ${DUMP_RESTRICT_KEY}\n\n`)
    )
  ) {
    throw new Error('Incomplete schema dump');
  }
  const start = Buffer.byteLength(header[1]);
  const normalized = Buffer.concat([
    raw.subarray(0, start),
    raw.subarray(start + Buffer.byteLength(header[2])),
  ]);
  if (!normalized.includes(Buffer.from('SET ')) || !normalized.includes(Buffer.from('CREATE '))) {
    throw new Error('Empty schema dump');
  }
  return normalized;
}

// Bytes remain private and non-enumerable: JSON evidence never contains function bodies.
export function schemaDumpEvidence(raw, version, milliseconds = 0) {
  if (typeof version !== 'string' || !version.startsWith('pg_dump (PostgreSQL) '))
    throw new Error('Missing schema dump version');
  const bytes = normalizeSchemaDump(raw);
  const evidence = {
    version,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    milliseconds,
  };
  Object.defineProperty(evidence, 'content', { value: bytes });
  return evidence;
}

// Only this collection boundary can issue provenance; raw/evidence constructors cannot.
// The collector supports synchronous PG tests and asynchronous operator subprocesses.
// Limit: `database` is the caller's claim. It is tied to pg_dump's `-d` argument only by
// construction in the caller (scripts/backup-restore-drill.mjs passes one variable to both).
const dumpProvenance = new WeakMap();
const dumpInputs = new WeakMap();
const dumpPaths = new WeakMap();
const PROVENANCE_ERROR = 'Invalid schema dump provenance';
/**
 * `restoredFrom` is the evidence object whose bytes were restored into `database` before this
 * dump; the provenance keeps its dumpId and the object itself (never serialized).
 */
export function dumpSchema(database, label, collect, { restoredFrom } = {}) {
  const input = restoredFrom === undefined ? undefined : dumpProvenance.get(restoredFrom);
  if (restoredFrom !== undefined && !input) throw new Error(PROVENANCE_ERROR);
  const finish = ({ raw, version, milliseconds = 0, path }) => {
    const evidence = schemaDumpEvidence(raw, version, milliseconds);
    dumpProvenance.set(
      evidence,
      Object.freeze({
        database,
        label,
        dumpId: randomUUID(),
        ...(input ? { restoredFrom: input.dumpId } : {}),
      }),
    );
    if (input) dumpInputs.set(evidence, restoredFrom);
    if (path) dumpPaths.set(evidence, path);
    return { path, evidence };
  };
  const collected = collect(database, label);
  return collected instanceof Promise ? collected.then(finish) : finish(collected);
}

// A restore receives evidence, never a caller-chosen path: the private file comes from here.
export function dumpPath(evidence) {
  const path = dumpPaths.get(evidence);
  if (!path) throw new Error('Missing schema dump file');
  return path;
}

// Own the two round trips together so callers cannot accidentally reuse REF as fixed point.
// The lineage is derived here from the evidence handed to `restore`, then checked against what
// the following dump recorded; a dump callback that drops or changes it is refused.
export async function collectSchemaReference({
  database,
  suffix,
  sourceDump,
  dump,
  create,
  restore,
  drop,
  shouldDrop = () => true,
  scratchDropFailed = () => {},
}) {
  if (!/^[a-f0-9]{16}$/.test(suffix)) throw new Error('Invalid reference invocation suffix');
  const started = performance.now();
  const scratch = [`drill_ref_${suffix}`, `drill_fixed_${suffix}`];
  const separate = await dump(database, 'reference-input');
  if (!sourceDump.content.equals(separate.evidence.content))
    throw new Error('SOURCE schema changed during collection');
  let reference, fixedPoint, originalError, result;
  try {
    for (const [index, name] of scratch.entries()) {
      const input = index === 0 ? separate : reference;
      await create(name);
      await restore(name, input.evidence);
      const dumped = await dump(name, index === 0 ? 'reference' : 'fixed-point', {
        restoredFrom: input.evidence,
      });
      if (dumpInputs.get(dumped.evidence) !== input.evidence) throw new Error(PROVENANCE_ERROR);
      if (index === 0) reference = dumped;
      else fixedPoint = dumped;
    }
    const allowance = checkSourceReference(sourceDump, reference.evidence, database);
    result = schemaReferenceEvidence(
      sourceDump,
      reference.evidence,
      fixedPoint.evidence,
      allowance,
      Math.round(performance.now() - started),
    );
  } catch (error) {
    originalError = error;
  }
  let dropError;
  if (shouldDrop())
    for (const name of scratch) {
      try {
        await drop(name);
      } catch (error) {
        scratchDropFailed(name, error);
        dropError ??= error;
      }
    }
  // Teardown still removes the owned cluster; preserve the actual collection refusal.
  if (originalError) throw originalError;
  if (dropError) throw dropError;
  return result;
}

// Shared SQL-aware scanner: quoted identifiers/strings, dollar bodies and nested comments
// are indivisible. Consumers never interpret CHECK-looking payload text as SQL syntax.
function* scanSql(text) {
  for (let i = 0; i < text.length;) {
    const start = i;
    const ch = text[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (text.startsWith('--', i)) {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
      yield { kind: 'comment', value: text.slice(start, i), start, end: i };
      continue;
    }
    if (text.startsWith('/*', i)) {
      let depth = 1;
      i += 2;
      while (i < text.length && depth) {
        if (text.startsWith('/*', i)) {
          depth++;
          i += 2;
        } else if (text.startsWith('*/', i)) {
          depth--;
          i += 2;
        } else i++;
      }
      if (depth) throw new Error('Unclosed schema SQL comment');
      yield { kind: 'comment', value: text.slice(start, i), start, end: i };
      continue;
    }
    const dollar = ch === '$' && text.slice(i).match(/^\$(?:[a-zA-Z_][a-zA-Z0-9_]*)?\$/);
    if (dollar) {
      const end = text.indexOf(dollar[0], i + dollar[0].length);
      if (end < 0) throw new Error('Unclosed schema SQL body');
      i = end + dollar[0].length;
      yield { kind: 'string', value: '', start, end: i };
      continue;
    }
    if (ch === "'" || ch === '"') {
      const escape = ch === "'" && /[eE]/.test(text[i - 1] ?? '');
      i++;
      let closed = false;
      while (i < text.length) {
        if (escape && text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i++] === ch) {
          if (text[i] === ch) i++;
          else {
            closed = true;
            break;
          }
        }
      }
      if (!closed) throw new Error('Unclosed schema SQL quote');
      yield {
        kind: ch === '"' ? 'identifier' : 'string',
        value: ch === '"' ? text.slice(start + 1, i - 1).replaceAll('""', '"') : '',
        start,
        end: i,
      };
      continue;
    }
    const word = text.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_$]*/);
    if (word) {
      i += word[0].length;
      yield { kind: 'word', value: word[0], start, end: i };
    } else {
      i++;
      yield { kind: 'symbol', value: ch, start, end: i };
    }
  }
}

// SQL-standard routine bodies are unquoted BEGIN ATOMIC blocks. Their inner
// semicolons/comments must not become top-level statements or dump identities.
function atomicDepthAfter(token, next, depth) {
  if (token.kind !== 'word') return depth;
  const word = token.value.toUpperCase();
  if (
    (word === 'BEGIN' && next?.kind === 'word' && next.value.toUpperCase() === 'ATOMIC') ||
    (depth && word === 'CASE')
  )
    return depth + 1;
  return depth && word === 'END' ? depth - 1 : depth;
}

// Only generated object identities, never differing SQL or function bodies, enter diagnostics.
// Returns a lookup: the dump object that owns the text position `limit`.
function dumpIdentities(text) {
  const tokens = [...scanSql(text)].filter((t) => t.kind !== 'comment' || t.value.startsWith('--'));
  return (limit) => {
    let identity = 'database schema',
      atomicDepth = 0;
    for (const [index, token] of tokens.entries()) {
      if (token.start > limit) break;
      atomicDepth = atomicDepthAfter(
        token,
        token.kind === 'word' && token.value.toUpperCase() === 'BEGIN'
          ? tokens.slice(index + 1).find((t) => t.kind !== 'comment')
          : undefined,
        atomicDepth,
      );
      const match =
        !atomicDepth &&
        token.kind === 'comment' &&
        (token.start === 0 || text[token.start - 1] === '\n') &&
        token.value.match(
          /^-- Name: ([a-zA-Z0-9_ .(),"-]+); Type: ([A-Z ]+); Schema: ([a-zA-Z0-9_"-]+); Owner: [^\n]*$/,
        );
      if (match) identity = `${match[3]}.${match[1]} (${match[2]})`.slice(0, 180);
    }
    return identity;
  };
}
export function schemaDiffSummary(source, restored) {
  const a = source.content,
    b = restored.content;
  let offset = 0;
  while (offset < Math.min(a.length, b.length) && a[offset] === b[offset]) offset++;
  const identity = dumpIdentities(a.toString('utf8'))(
    a.subarray(0, offset).toString('utf8').length,
  );
  return { identity, firstDifferentByte: offset, sourceBytes: a.length, restoredBytes: b.length };
}

// The expression rule between SOURCE and REF for every object alike (FU-327). PostgreSQL's
// grammar folds a leading parenthesised AND (OR) list into the AND (OR) that follows it (gram.y
// makeAndExpr/makeOrExpr). A tree that analysis nested (BETWEEN, a row comparison) is therefore
// printed from SOURCE as `((a) AND (b)) AND (c)` and from REF as `(a) AND (b) AND (c)`: the same
// boolean, by associativity. A group loses its parentheses only when it holds nothing but
// parenthesised operands joined by one connective, opens the group around it, and is followed by
// that same connective. Every other regrouping keeps its bytes: `((a) OR (b)) AND (c)`, a
// trailing list, a bare operand, a subquery, stored text ($$ bodies, strings) and comments.
export function foldLeadingBooleanLists(text) {
  const tokens = [...scanSql(text)];
  const word = (part) => (part?.kind === 'word' ? part.value.toUpperCase() : undefined);
  const stack = [],
    drop = [];
  for (const [index, token] of tokens.entries()) {
    if (token.kind === 'symbol' && token.value === '(') {
      stack.push({ start: token.start, leads: stack.at(-1)?.parts.length === 0, parts: [] });
    } else if (token.kind === 'symbol' && token.value === ')') {
      const group = stack.pop();
      if (!group) return text; // unbalanced: not SQL PostgreSQL restored, nothing is folded
      const { parts } = group;
      const connective = word(parts[1]);
      group.list =
        parts.length >= 3 &&
        parts.length % 2 === 1 &&
        (connective === 'AND' || connective === 'OR') &&
        parts.every((part, at) => (at % 2 ? word(part) === connective : 'list' in part))
          ? connective
          : null;
      if (group.list && group.leads && word(tokens[index + 1]) === group.list)
        drop.push(group.start, token.start);
      stack.at(-1)?.parts.push(group);
    } else stack.at(-1)?.parts.push(token);
  }
  if (stack.length) return text;
  let folded = '',
    from = 0;
  for (const at of drop.sort((x, y) => x - y)) {
    folded += text.slice(from, at);
    from = at + 1;
  }
  return folded + text.slice(from);
}

// FU-331: the exact cast-placement round trip in the six real CHECK lines from the
// FU-327 sweep (identity 2, audit 3, analytics 1). Only an ANY argument containing a
// nonempty ARRAY of ordinary string literals cast to character varying qualifies:
// ANY ((ARRAY['x'::character varying, ...])::"text"[]) becomes
// ANY (ARRAY[('x'::character varying)::"text", ...]). Keep both casts and every
// literal byte; do not generalize to expressions, other types or other operands.
// The scanner keeps strings, identifiers, dollar bodies and comments indivisible.
function normalizeCheckArrayCasts(text) {
  const literal = "'(?:[^'\\r\\n]|'')*'::character varying";
  const array = new RegExp(
    `^ANY \\(\\(ARRAY\\[(${literal}(?:, ${literal})*)\\]\\)::"text"\\[\\]\\)`,
  );
  let normalized = '',
    from = 0;
  for (const token of scanSql(text)) {
    if (token.kind !== 'word' || token.value !== 'ANY') continue;
    const match = text.slice(token.start).match(array);
    if (!match) continue;
    const elements = [...match[1].matchAll(new RegExp(literal, 'g'))].map(
      ([element]) => `(${element})::"text"`,
    );
    normalized += text.slice(from, token.start) + `ANY (ARRAY[${elements.join(', ')}])`;
    from = token.start + match[0].length;
  }
  return normalized + text.slice(from);
}

function checkLines(evidence, database) {
  const text = evidence.content.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(evidence.content)) throw new Error('Invalid schema UTF-8');
  const lines = text.split('\n');
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const lineAt = new Map(starts.map((start, line) => [start, line]));
  const checks = new Map(),
    identities = [];
  const tokens = [...scanSql(text)].filter((t) => t.kind !== 'comment');
  let statement = [];
  const inspect = () => {
    let i = 0;
    const keyword = (index, value) =>
      statement[index]?.kind === 'word' && statement[index].value.toUpperCase() === value;
    if (!keyword(i++, 'CREATE')) return;
    if (keyword(i, 'UNLOGGED')) i++;
    if (!keyword(i++, 'TABLE')) return;
    const schema = statement[i++],
      dot = statement[i++],
      table = statement[i++];
    if (
      schema?.kind !== 'identifier' ||
      dot?.value !== '.' ||
      table?.kind !== 'identifier' ||
      statement[i++]?.value !== '('
    )
      return;
    let depth = 1;
    for (; i < statement.length; i++) {
      const token = statement[i];
      if (
        depth === 1 &&
        keyword(i, 'CONSTRAINT') &&
        statement[i + 1]?.kind === 'identifier' &&
        keyword(i + 2, 'CHECK') &&
        statement[i + 3]?.value === '('
      ) {
        let j = i + 4,
          expressionDepth = 1;
        for (; j < statement.length && expressionDepth; j++) {
          if (statement[j].value === '(' && statement[j].kind === 'symbol') expressionDepth++;
          if (statement[j].value === ')' && statement[j].kind === 'symbol') expressionDepth--;
        }
        if (expressionDepth) throw new Error('Malformed CHECK evidence');
        if (keyword(j, 'NO') && keyword(j + 1, 'INHERIT')) j += 2;
        const lineStart = text.lastIndexOf('\n', token.start - 1) + 1;
        const line = lineAt.get(lineStart);
        const end = statement[j - 1].end;
        const prefix = text.slice(lineStart, token.start);
        const suffix = text.slice(
          end,
          text.indexOf('\n', end) < 0 ? text.length : text.indexOf('\n', end),
        );
        // Whole physical lines, not an arbitrary fragment of a statement, are permitted: the
        // constraint starts a line and ends one. PostgreSQL prints a CASE expression over several
        // lines, so a constraint may own more than one; each of them carries its identity.
        if (/^[ \t]*$/.test(prefix) && /^[ \t]*,?[ \t]*$/.test(suffix)) {
          const identity = JSON.stringify([
            database,
            schema.value,
            table.value,
            statement[i + 1].value,
          ]);
          const last = lineAt.get(text.lastIndexOf('\n', end - 1) + 1);
          for (let owned = line; owned <= last; owned++) checks.set(owned, identity);
          identities.push(identity);
        }
      }
      if (token.kind === 'symbol' && token.value === '(') depth++;
      if (token.kind === 'symbol' && token.value === ')') depth--;
    }
  };
  let atomicDepth = 0;
  for (const [index, token] of tokens.entries()) {
    atomicDepth = atomicDepthAfter(token, tokens[index + 1], atomicDepth);
    if (!atomicDepth && token.kind === 'symbol' && token.value === ';') {
      inspect();
      statement = [];
    } else statement.push(token);
  }
  return { text, starts, lines, checks, identities: identities.sort() };
}

const allowances = new WeakMap();
const references = new WeakMap();
export function checkSourceReference(source, reference, database) {
  if (
    !database ||
    !Buffer.isBuffer(source?.content) ||
    !Buffer.isBuffer(reference?.content) ||
    source.version !== reference.version
  )
    throw new Error('Missing SOURCE/REF evidence');
  const a = checkLines(source, database),
    b = checkLines(reference, database);
  if (a.lines.length !== b.lines.length || !isDeepStrictEqual(a.identities, b.identities))
    throw new Error('SOURCE/REF CHECK identity or line count differs');
  let checkLinesDifferent = 0;
  const checkConstraints = [];
  const reported = new Set();
  // Objects (dump identities, no SQL) with a line that differs by the fold alone.
  const foldedBooleanLists = [];
  // Both COMPLETE dumps are folded, and EVERY line must be equal after its permitted
  // rules — also a line whose original bytes already matched. A fold takes two parentheses, often
  // on two lines: where SOURCE and REF group a multi-line expression differently, one side can
  // lose a parenthesis on a line that was byte-equal while the lines that differed come out
  // equal, and that is a different boolean (#1078 r1 F1). The fold drops parentheses, never a
  // newline, so line i of a folded dump is line i of the dump.
  const folded = [a, b].map(({ text }) => foldLeadingBooleanLists(text).split('\n'));
  if (folded.some((lines) => lines.length !== a.lines.length))
    throw new Error('SOURCE/REF non-CHECK difference');
  const checkNormalized = folded.map((lines) =>
    normalizeCheckArrayCasts(lines.join('\n')).split('\n'),
  );
  let identityAt;
  for (let i = 0; i < a.lines.length; i++) {
    if (a.checks.get(i) !== b.checks.get(i)) throw new Error('SOURCE/REF CHECK span differs');
    if (!a.checks.has(i)) {
      if (folded[0][i] !== folded[1][i]) throw new Error('SOURCE/REF non-CHECK difference');
      if (a.lines[i] === b.lines[i]) continue;
      const identity = (identityAt ??= dumpIdentities(a.text))(a.starts[i]);
      if (!foldedBooleanLists.includes(identity)) foldedBooleanLists.push(identity);
      continue;
    }
    if (checkNormalized[0][i] !== checkNormalized[1][i]) {
      const identity = (identityAt ??= dumpIdentities(a.text))(a.starts[i]);
      throw new Error(`SOURCE/REF CHECK difference: ${identity}`);
    }
    if (a.lines[i] === b.lines[i]) continue;
    checkLinesDifferent++;
    // Once per constraint, however many of its lines differ and wherever they sit in its span.
    if (reported.has(a.checks.get(i))) continue;
    reported.add(a.checks.get(i));
    const [, schema, table, name] = JSON.parse(a.checks.get(i));
    checkConstraints.push({ schema, table, name });
  }
  // Only the two specified deparse rules can differ; REF/fixed point remain byte-exact.
  const proof = { database, checkLinesDifferent, checkConstraints, foldedBooleanLists };
  allowances.set(proof, { source, reference });
  return proof;
}
export function schemaReferenceEvidence(
  source,
  reference,
  fixedPoint,
  allowance,
  milliseconds = 0,
) {
  const provenance = [source, reference, fixedPoint].map((dump) => dumpProvenance.get(dump));
  const [sourceOrigin, refOrigin, fixedOrigin] = provenance;
  // The reference input is the separate SOURCE dump whose bytes were restored into REF (the
  // object recorded when REF was issued); the fixed point must name REF itself.
  const input = dumpInputs.get(reference);
  const inputOrigin = dumpProvenance.get(input);
  const refSuffix = refOrigin?.database?.match(/^drill_ref_([a-f0-9]{16})$/)?.[1];
  if (
    !sourceOrigin ||
    sourceOrigin.database !== allowance?.database ||
    sourceOrigin.label !== 'source' ||
    sourceOrigin.restoredFrom !== undefined ||
    !refSuffix ||
    refOrigin.label !== 'reference' ||
    !inputOrigin ||
    inputOrigin.database !== sourceOrigin.database ||
    inputOrigin.label !== 'reference-input' ||
    inputOrigin.restoredFrom !== undefined ||
    input.version !== source.version ||
    !Buffer.isBuffer(input.content) ||
    !input.content.equals(source.content) ||
    fixedOrigin?.database !== `drill_fixed_${refSuffix}` ||
    fixedOrigin?.label !== 'fixed-point' ||
    fixedOrigin.restoredFrom !== refOrigin.dumpId ||
    new Set([...provenance, inputOrigin].map((origin) => origin?.dumpId)).size !== 4
  )
    throw new Error(PROVENANCE_ERROR);
  const allowed = allowances.get(allowance);
  if (!allowed || allowed.source !== source || allowed.reference !== reference)
    throw new Error('Missing SOURCE/REF allowance guard');
  if (
    !Buffer.isBuffer(fixedPoint?.content) ||
    fixedPoint.version !== reference.version ||
    !reference.content.equals(fixedPoint.content)
  )
    throw new Error('Missing or unstable REF fixed-point evidence');
  const evidence = { ...allowance, milliseconds, reference, fixedPoint };
  references.set(evidence, { source, reference });
  return evidence;
}

export function discoverEnvServices(text) {
  const keys = [...text.matchAll(/^[ \t]*(?:export[ \t]+)?DATABASE_URL_([A-Z][A-Z0-9_]*)[ \t]*=/gm)]
    .map((m) => m[1])
    .filter((name) => !name.endsWith('_MIGRATOR'));
  const services = keys.map((key) => key.toLowerCase()).sort();
  if (!services.length || new Set(services).size !== services.length)
    throw new Error('Invalid .env.example database coverage');
  return services;
}
export function checkEnvServiceCoverage(discovered, configured) {
  if (!isDeepStrictEqual([...discovered].sort(), configured))
    throw new Error('Service coverage mismatch: .env.example and Prisma schemas differ');
}

// Row counts and money stay decimal strings: PostgreSQL count/SUM can exceed JS's safe integer.
function count(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('Invalid count');
  return BigInt(value);
}

function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot.tables !== 'object' || Array.isArray(snapshot.tables)) {
    throw new Error('Missing table inventory');
  }
  if (
    !Buffer.isBuffer(snapshot.schemaDump?.content) ||
    !snapshot.schemaDump.content.length ||
    !snapshot.schemaDump.version
  )
    throw new Error('Missing schema dump evidence');
  const tables = Object.entries(snapshot.tables);
  if (!tables.length) throw new Error('Empty table inventory');
  for (const [, table] of tables) {
    count(table.rows);
    if (
      !['application', 'migration', 'extension'].includes(table.kind) ||
      !/^[a-f0-9]{32}$/.test(table.digest)
    )
      throw new Error('Invalid table evidence');
  }
  const state = snapshot.databaseState;
  if (!state?.owner || !Object.hasOwn(state, 'acl') || !Array.isArray(state.settings)) {
    throw new Error('Missing database state');
  }
  const objects = snapshot.objectState;
  if (
    !objects ||
    !Array.isArray(objects.schemas) ||
    !objects.schemas.length ||
    !Array.isArray(objects.relations) ||
    !objects.relations.length ||
    !Array.isArray(objects.defaultPrivileges) ||
    !Array.isArray(objects.sequences)
  ) {
    throw new Error('Missing object state');
  }
  if (!Array.isArray(snapshot.migrations) || !snapshot.migrations.length) {
    throw new Error('Missing migration ledger');
  }
  for (const row of snapshot.migrations) {
    if (!row.migration_name || !row.checksum || !row.finished_at || row.rolled_back_at !== null) {
      throw new Error('Incomplete migration');
    }
  }
}

/** A missing table or ledger, changed row count, or any changed migration field is a failure. */
export function compareSnapshots(source, restored) {
  validateSnapshot(source);
  validateSnapshot(restored);
  // SOURCE is bound by object identity, RESTORED by its own provenance: the same database, a
  // distinct dump issued with the `restored` label (compareSnapshots(before, before) refuses).
  const proof = references.get(source.reference);
  if (!proof || proof.source !== source.schemaDump)
    throw new Error('Missing schema reference evidence');
  const sourceOrigin = dumpProvenance.get(source.schemaDump);
  const restoredOrigin = dumpProvenance.get(restored.schemaDump);
  if (
    sourceOrigin?.label !== 'source' ||
    restoredOrigin?.label !== 'restored' ||
    restoredOrigin.database !== sourceOrigin.database ||
    restoredOrigin.restoredFrom !== undefined
  )
    throw new Error('Invalid restored schema dump provenance');
  return {
    referenceChecked: true,
    fixedPointEqual: true,
    allowanceChecked: true,
    schemaDumpEqual:
      proof.reference.version === restored.schemaDump.version &&
      proof.reference.content.equals(restored.schemaDump.content),
    tablesEqual: isDeepStrictEqual(source.tables, restored.tables),
    migrationsEqual: isDeepStrictEqual(source.migrations, restored.migrations),
    databaseStateEqual: isDeepStrictEqual(source.databaseState, restored.databaseState),
    objectStateEqual: isDeepStrictEqual(source.objectState, restored.objectState),
  };
}

/** Missing coverage is a failure: the drill always installs its synthetic postings fixture. */
export function ledgerPassed(ledger) {
  if (
    !ledger ||
    !Array.isArray(ledger.amountsByCurrency) ||
    !ledger.amountsByCurrency.length ||
    ledger.fixtureAmount !== '9007199254740993'
  )
    throw new Error('Missing ledger amounts');
  for (const row of ledger.amountsByCurrency) {
    if (!row.currency) throw new Error('Missing currency');
    count(row.total);
  }
  return (
    count(ledger.journalsChecked) > 0n &&
    count(ledger.walletsChecked) > 0n &&
    count(ledger.entriesChecked) > 0n &&
    count(ledger.journalMismatches) === 0n &&
    count(ledger.walletMismatches) === 0n
  );
}

// LEDGER_SQL returns null unless both entries link to the original purchase evaluation.
export function purchaseRewardPassed(ledger) {
  return isDeepStrictEqual(ledger?.purchaseReward, {
    reservedPoints: '40',
    compensationPoints: '-15',
    remainingPoints: '25',
  });
}

// The same evidence object on both sides is a database compared with itself, not a restore.
export function compareLedgers(source, restored) {
  return (
    source !== restored &&
    ledgerPassed(source) &&
    ledgerPassed(restored) &&
    purchaseRewardPassed(source) &&
    purchaseRewardPassed(restored) &&
    isDeepStrictEqual(source, restored)
  );
}

/** The same acceptance gate is exercised by the SQL drift tests and the operator command. */
export function drillPassed(databases, expectedCount, sourceLedger, restoredLedger) {
  return (
    expectedCount > 0 &&
    databases.length === expectedCount &&
    databases.every(
      (db) =>
        db.schemaDumpEqual === true &&
        db.referenceChecked === true &&
        db.fixedPointEqual === true &&
        db.allowanceChecked === true &&
        db.tablesEqual &&
        db.migrationsEqual &&
        db.databaseStateEqual &&
        db.objectStateEqual,
    ) &&
    compareLedgers(sourceLedger, restoredLedger)
  );
}

// Explicit exclusions are bootstrap infrastructure, never service databases.
export const EXCLUDED_DATABASES = {
  keycloak: 'identity-provider storage; outside logical service drill',
  temporal: 'workflow engine storage; outside logical service drill',
  temporal_visibility: 'workflow visibility storage; outside logical service drill',
};
export const DATABASES_SQL = `SELECT coalesce(json_agg(datname ORDER BY datname), '[]'::json)
FROM pg_database WHERE NOT datistemplate AND datname <> 'postgres';`;

export function checkDatabaseCoverage(actual, expected) {
  if (
    !Array.isArray(actual) ||
    !actual.length ||
    !expected.length ||
    new Set(actual).size !== actual.length ||
    !isDeepStrictEqual(
      actual.filter((db) => !Object.hasOwn(EXCLUDED_DATABASES, db)).sort(),
      [...expected].sort(),
    )
  )
    throw new Error('Database coverage mismatch');
}

/** Schema files are independent of bootstrap's RASTA_SERVICES; discovery fails closed. */
export function discoverSchemaServices(root) {
  const services = readdirSync(join(root, 'services'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith('-service'))
    .filter((entry) => readdirSync(join(root, 'services', entry.name)).includes('prisma'))
    .map((entry) => {
      const schema = readFileSync(
        join(root, 'services', entry.name, 'prisma/schema.prisma'),
        'utf8',
      );
      if (!schema.trim()) throw new Error(`Empty schema: ${entry.name}`);
      return entry.name.slice(0, -'-service'.length).replaceAll('-', '_');
    })
    .sort();
  if (!services.length) throw new Error('Empty schema discovery');
  return services;
}

export function checkServiceCoverage(discovered, configured) {
  const missing = discovered.filter((name) => !configured.includes(name));
  const extra = configured.filter((name) => !discovered.includes(name));
  if (
    !discovered.length ||
    !configured.length ||
    missing.length ||
    extra.length ||
    new Set(configured).size !== configured.length
  ) {
    throw new Error(
      `Service coverage mismatch: missing from RASTA_SERVICES [${missing}]; absent schemas [${extra}]`,
    );
  }
}

// Use role names, never cluster-local OIDs. ACL text and all arrays use C ordering.
// pg_dump omits redundant explicit owner-only ACLs: NULL means acldefault, not no grants.
// acldefault uses lower-case 's' for SEQUENCE; upper-case 'S' is FOREIGN SERVER.
export const OBJECT_STATE_SQL = `
WITH namespaces AS (
  SELECT * FROM pg_namespace WHERE nspname NOT IN ('pg_catalog', 'information_schema')
  AND nspname NOT LIKE 'pg_toast%' AND nspname NOT LIKE 'pg_temp_%'
), relations AS (
  SELECT c.*, n.nspname FROM pg_class c JOIN namespaces n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
)
SELECT json_build_object(
  'schemas', (SELECT coalesce(json_agg(json_build_object('name', nspname,
    'owner', pg_get_userbyid(nspowner)) ORDER BY nspname COLLATE "C"), '[]'::json) FROM namespaces),
  'relations', (SELECT coalesce(json_agg(json_build_object('name', nspname || '.' || relname,
    'kind', relkind, 'owner', pg_get_userbyid(relowner),
    'acl', (SELECT json_agg(a::text ORDER BY a::text COLLATE "C") FROM unnest(coalesce(relacl, acldefault(
      CASE WHEN relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, relowner))) a))
    ORDER BY nspname COLLATE "C", relname COLLATE "C"), '[]'::json) FROM relations),
  'defaultPrivileges', (SELECT coalesce(json_agg(json_build_object(
    'role', pg_get_userbyid(d.defaclrole), 'schema', coalesce(n.nspname, '*'),
    'kind', d.defaclobjtype,
    'acl', (SELECT json_agg(a::text ORDER BY a::text COLLATE "C") FROM unnest(d.defaclacl) a))
    ORDER BY pg_get_userbyid(d.defaclrole) COLLATE "C", coalesce(n.nspname, '*') COLLATE "C", d.defaclobjtype),
    '[]'::json) FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace));
`;

// Read every sequence directly; pg_sequences alone does not expose is_called.
export const SEQUENCES_SQL = `
SELECT format('SELECT json_build_object(''name'', %L, ''last_value'', last_value::text,
  ''is_called'', is_called) FROM %I.%I', n.nspname || '.' || c.relname, n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'S' AND n.nspname NOT IN ('pg_catalog', 'information_schema')
ORDER BY n.nspname COLLATE "C", c.relname COLLATE "C"
\\gexec
`;

export const DATABASE_STATE_SQL = `
SELECT json_build_object('owner', pg_get_userbyid(d.datdba),
  'acl', (SELECT json_agg(a::text ORDER BY a::text COLLATE "C") FROM unnest(coalesce(d.datacl, acldefault('d'::"char", d.datdba))) a),
  'settings', coalesce((SELECT json_agg(json_build_object(
    'role', CASE WHEN s.setrole = 0 THEN '*' ELSE pg_get_userbyid(s.setrole) END,
    'config', (SELECT json_agg(v ORDER BY v COLLATE "C") FROM unnest(s.setconfig) v))
    ORDER BY s.setrole = 0 DESC, pg_get_userbyid(s.setrole) COLLATE "C")
    FROM pg_db_role_setting s WHERE s.setdatabase = d.oid), '[]'::json))
FROM pg_database d WHERE d.datname = current_database();
`;

export function summarizeTables(tables) {
  const summary = {};
  for (const kind of ['application', 'migration', 'extension']) {
    const selected = Object.values(tables).filter((table) => table.kind === kind);
    summary[kind] = {
      tables: selected.length,
      nonEmptyTables: selected.filter((table) => count(table.rows) > 0n).length,
      rows: selected.reduce((total, table) => total + count(table.rows), 0n).toString(),
    };
  }
  return summary;
}

// All non-system tables, across schemas (including extension tables, audit and _prisma_migrations).
// format(%I) quotes catalog identifiers; no operator-supplied SQL is interpolated.
export const INVENTORY_SQL = `
SELECT format('SELECT json_build_object(''name'', %L, ''rows'', count(*)::text,
  ''kind'', %L, ''digest'', md5(coalesce(string_agg(row_to_json(t)::text, E''\\n''
  ORDER BY row_to_json(t)::text COLLATE "C"), ''''))) FROM %I.%I t',
  n.nspname || '.' || c.relname,
  CASE WHEN EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass
    AND d.objid = c.oid AND d.deptype = 'e') THEN 'extension'
    WHEN c.relname = '_prisma_migrations' THEN 'migration' ELSE 'application' END,
  n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg_toast%'
ORDER BY n.nspname, c.relname
\\gexec
`;

export const MIGRATIONS_SQL = (schema) => `
SELECT coalesce(json_agg(row_to_json(m) ORDER BY migration_name, id), '[]'::json)
FROM "${schema}"._prisma_migrations m;
`;

// Reuses the invariant, without importing service code:
// services/economic-service/src/wallet/wallet.repository.ts:115-139 (credits minus debits,
// WALLET = available, ESCROW = pending, sum = ledger), and balance-audit.ts:235-273.
// Journal sums follow services/economic-service/prisma/migrations/
// 20260828202043_init_economic/migration.sql:596-627 (per journal AND currency).
// numeric SUM avoids bigint overflow; counts and amounts leave PostgreSQL as text.
export const LEDGER_SQL = `
WITH bad_journals AS (
  SELECT j.id FROM public.journal j LEFT JOIN public.ledger_entry e ON e.journal_id = j.id
  GROUP BY j.id
  HAVING count(e.id) < 2 OR EXISTS (
    SELECT 1 FROM public.ledger_entry entry WHERE entry.journal_id = j.id
    GROUP BY entry.currency
    HAVING sum(CASE WHEN entry.direction = 'DEBIT' THEN entry.amount_minor::numeric
                    ELSE -entry.amount_minor::numeric END) <> 0
  )
), balances AS (
  SELECT a.id, a.organization_id, a.currency, a.purpose, a.account_type,
    coalesce(sum(CASE WHEN e.direction = 'CREDIT' THEN e.amount_minor::numeric
                      ELSE -e.amount_minor::numeric END), 0) AS balance
  FROM public.ledger_account a LEFT JOIN public.ledger_entry e ON e.account_id = a.id
  GROUP BY a.id
), bad_wallets AS (
  SELECT w.id FROM public.wallet w
  LEFT JOIN balances a ON a.id = w.ledger_account_id
  LEFT JOIN balances escrow ON escrow.organization_id = w.organization_id
    AND escrow.currency = w.currency AND escrow.purpose = 'ESCROW'
  WHERE a.id IS NULL OR a.purpose <> 'WALLET' OR a.account_type <> 'LIABILITY'
    OR a.organization_id <> w.organization_id OR a.currency <> w.currency
    OR w.available_balance_minor <> a.balance
    OR w.pending_balance_minor <> coalesce(escrow.balance, 0)
    OR w.ledger_balance_minor::numeric <> a.balance + coalesce(escrow.balance, 0)
    OR w.available_balance_minor < 0 OR w.pending_balance_minor < 0 OR w.ledger_balance_minor < 0
    OR w.pending_balance_minor <> (SELECT coalesce(sum(h.amount_minor::numeric), 0)
        FROM public.wallet_hold h WHERE h.wallet_id = w.id AND h.status = 'ACTIVE')
)
SELECT json_build_object(
  'journalsChecked', (SELECT count(*)::text FROM public.journal),
  'entriesChecked', (SELECT count(*)::text FROM public.ledger_entry),
  'walletsChecked', (SELECT count(*)::text FROM public.wallet),
  'journalMismatches', (SELECT count(*)::text FROM bad_journals),
  'walletMismatches', (SELECT count(*)::text FROM bad_wallets),
  'amountsByCurrency', (SELECT json_agg(t ORDER BY currency) FROM
    (SELECT currency, sum(amount_minor::numeric)::text AS total FROM public.ledger_entry
     GROUP BY currency) t),
  'fixtureAmount', (SELECT amount_minor::text FROM public.ledger_entry WHERE id = 'LGE_DRILL_CREDIT'),
  'purchaseReward', (
    SELECT json_build_object(
      'reservedPoints', d.points::text,
      'compensationPoints', c.compensation_points::text,
      'remainingPoints', (d.points::bigint + c.compensation_points)::text)
    FROM public.reward_source_evaluation e
    JOIN public.reward_purchase_reservation_detail d
      USING (organization_id, trigger_event, source_reference)
    JOIN public.reward_purchase_reservation_compensation_detail c
      USING (organization_id, trigger_event, source_reference, rule_id)
    WHERE e.organization_id = 'ORG-RESTORE-DRILL' AND e.trigger_event = 'ORDER_COMPLETED'
      AND e.source_reference = 'ORD_DRILL' AND e.origin = 'EVENT'
      AND e.event_id = 'event-drill-purchase' AND e.outcome = 'EVALUATED'
      AND e.subject_user_id = 'USR_DRILL' AND e.occurred_at = TIMESTAMP '2026-12-01 00:00:00'
      AND e.rule_ids = ARRAY[d.rule_id] AND d.rule_id = 'RWR_DRILL'
      AND d.period_key = '2026-12' AND c.reserved_points = d.points));
`;

// The dev seed intentionally has no wallets/postings (economic prisma/seed.ts:30).
// Synthetic backup-test data ONLY, in a fresh owned cluster: no provider, rate, event or API.
// Like test/helpers.ts:324-350, a wallet balance must be justified by postings.
// The fixture amount is compared as text, alongside table digests and per-currency sums.
export const FIXTURE_SQL = `
BEGIN;
INSERT INTO public.ledger_account
 (id, organization_id, account_type, account_code, purpose, currency, created_by)
VALUES ('ACC_DRILL_WALLET', 'ORG-RESTORE-DRILL', 'LIABILITY', 'DRILL-WALLET', 'WALLET', 'IRR', 'restore-drill'),
 ('ACC_DRILL_ESCROW', 'ORG-RESTORE-DRILL', 'LIABILITY', 'DRILL-ESCROW', 'ESCROW', 'IRR', 'restore-drill');
-- Current hold-funding constraints require a real transaction reference and matching journal.
INSERT INTO public.transaction
 (id, organization_id, transaction_type, status, gross_amount_minor, occurred_at, correlation_id, updated_at, created_by)
VALUES ('TXN_DRILL', 'ORG-RESTORE-DRILL', 'MARKETPLACE_ORDER', 'HELD', 2500, now(), 'restore-drill', now(), 'restore-drill');
INSERT INTO public.journal
 (id, organization_id, transaction_id, journal_type, description, posted_at, posted_by, correlation_id)
VALUES ('JRN_DRILL_TOPUP', 'ORG-RESTORE-DRILL', NULL, 'WALLET_TOP_UP', 'Synthetic restore fixture', now(), 'restore-drill', 'restore-drill'),
 ('JRN_DRILL_HOLD', 'ORG-RESTORE-DRILL', 'TXN_DRILL', 'FUNDS_HELD', 'Synthetic restore hold', now(), 'restore-drill', 'restore-drill');
INSERT INTO public.ledger_entry
 (id, journal_id, account_id, organization_id, direction, amount_minor, currency, posted_at)
VALUES
 ('LGE_DRILL_DEBIT', 'JRN_DRILL_TOPUP', 'ACC_SEED_PAYMENT_CLEARING', 'ORG-PLATFORM', 'DEBIT', 9007199254740993, 'IRR', now()),
 ('LGE_DRILL_CREDIT', 'JRN_DRILL_TOPUP', 'ACC_DRILL_WALLET', 'ORG-RESTORE-DRILL', 'CREDIT', 9007199254740993, 'IRR', now()),
 ('LGE_DRILL_HOLD_DEBIT', 'JRN_DRILL_HOLD', 'ACC_DRILL_WALLET', 'ORG-RESTORE-DRILL', 'DEBIT', 2500, 'IRR', now()),
 ('LGE_DRILL_HOLD_CREDIT', 'JRN_DRILL_HOLD', 'ACC_DRILL_ESCROW', 'ORG-RESTORE-DRILL', 'CREDIT', 2500, 'IRR', now());
INSERT INTO public.wallet
 (id, organization_id, currency, ledger_account_id, ledger_balance_minor, available_balance_minor, pending_balance_minor, updated_at)
VALUES ('WLT_DRILL', 'ORG-RESTORE-DRILL', 'IRR', 'ACC_DRILL_WALLET', 9007199254740993, 9007199254738493, 2500, now());
INSERT INTO public.wallet_hold
 (id, organization_id, wallet_id, amount_minor, currency, reference, reference_type, placed_journal_id, placed_at, placed_by)
VALUES ('HLD_DRILL', 'ORG-RESTORE-DRILL', 'WLT_DRILL', 2500, 'IRR', 'TXN_DRILL', 'TRANSACTION', 'JRN_DRILL_HOLD', now(), 'restore-drill');
-- A partial reversal leaves a nonzero reservation. Neither entry credits the wallet.
INSERT INTO public.reward_source_evaluation
 (organization_id, trigger_event, source_reference, origin, event_id, outcome, rule_ids,
  subject_user_id, occurred_at)
VALUES ('ORG-RESTORE-DRILL', 'ORDER_COMPLETED', 'ORD_DRILL', 'EVENT', 'event-drill-purchase',
        'EVALUATED', ARRAY['RWR_DRILL'], 'USR_DRILL', TIMESTAMP '2026-12-01 00:00:00');
INSERT INTO public.reward_purchase_reservation_detail
 (organization_id, trigger_event, source_reference, rule_id, points, period_key)
VALUES ('ORG-RESTORE-DRILL', 'ORDER_COMPLETED', 'ORD_DRILL', 'RWR_DRILL', 40, '2026-12');
INSERT INTO public.reward_purchase_reservation_compensation_detail
 (organization_id, trigger_event, source_reference, rule_id, reserved_points, compensation_points)
VALUES ('ORG-RESTORE-DRILL', 'ORDER_COMPLETED', 'ORD_DRILL', 'RWR_DRILL', 40, -15);
COMMIT;
`;

const reportFs = {
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  renameSync,
  unlinkSync,
  fstatSync,
  lstatSync,
};

/**
 * Ownership of a path is established ONCE, by the descriptor that created it (`identityOf` of a
 * bigint fstat), and every later removal or publication of that path proves it still names the
 * same object (`assertSameObject`, `removeIdentified`): a pathname is not an identity. The first
 * line of defence is the directory (assertPrivateDirectory in recovery.mjs: nobody else can
 * replace a name in it); this is the second, for the window between a check and the call that
 * follows it. Device and inode alone are not enough: a deleted file's inode number is handed to
 * the next file created (ext4 and tmpfs do it at once), so the object's kind and its birth time
 * (statx btime, constant for the life of the inode, 0 where a file system has none) belong to it.
 */
export const identityOf = (stat) => ({
  dev: stat.dev,
  ino: stat.ino,
  kind: stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'link' : 'file',
  birth: stat.birthtimeNs,
});
/**
 * An identity as it is persisted (the report and the recovery journal, both outside the tree they
 * guard): every number a decimal string, because JSON has no bigint. `parseIdentity` is the strict
 * inverse: anything but exactly these four fields, in these shapes, is `null` (malformed).
 */
export const serializeIdentity = (identity) => ({
  dev: String(identity.dev),
  ino: String(identity.ino),
  kind: identity.kind,
  birth: String(identity.birth),
});
const IDENTITY_NUMBER = /^\d{1,20}$/;
export function parseIdentity(value) {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !isDeepStrictEqual(Object.keys(value).sort(), ['birth', 'dev', 'ino', 'kind']) ||
    !['directory', 'file', 'link'].includes(value.kind) ||
    ![value.dev, value.ino, value.birth].every(
      (field) => typeof field === 'string' && IDENTITY_NUMBER.test(field),
    )
  )
    return null;
  return {
    dev: BigInt(value.dev),
    ino: BigInt(value.ino),
    kind: value.kind,
    birth: BigInt(value.birth),
  };
}
/** The identity of what `path` names right now (no link followed). */
export const identityAt = (path) => identityOf(lstatSync(path, { bigint: true }));

/** The object at a path is not the one this drill created: it is left in place and reported. */
export class ForeignArtifact extends Error {
  constructor(
    message = 'an artifact of the drill was replaced by another actor and was left in place',
  ) {
    super(message);
    this.name = 'ForeignArtifact';
  }
}

/**
 * 'present' when `path` still names the object `identity` was taken from, 'gone' when nothing is
 * there, ForeignArtifact otherwise (another object, or a path that cannot be inspected). No
 * identity, no proof: it never answers 'present' for an object this drill did not create.
 * `lstat(path, { bigint: true })` may be replaced (tests).
 */
export function assertSameObject(path, identity, { lstat = lstatSync, message } = {}) {
  if (!identity) throw new ForeignArtifact(message);
  let now;
  try {
    now = identityOf(lstat(path, { bigint: true }));
  } catch (error) {
    if (error?.code === 'ENOENT') return 'gone';
    throw new ForeignArtifact(message);
  }
  if (!isDeepStrictEqual(now, identity)) throw new ForeignArtifact(message);
  return 'present';
}

/**
 * Unlinks `path` only when it is still the object `identity` was taken from (the descriptor that
 * created it, or the one that read the file a decision was made on). Returns 'removed' or 'gone';
 * an `undefined` identity means nothing was created (the exclusive open itself failed: whatever
 * is there belongs to somebody else) and nothing is touched; a replaced path throws
 * ForeignArtifact and is left alone. A failing unlink of our own object is not an
 * error here (the caller reports the failure that started the rollback).
 */
export function removeIdentified(
  path,
  identity,
  { lstat = lstatSync, unlink = unlinkSync, message } = {},
) {
  if (identity === undefined) return 'gone';
  if (assertSameObject(path, identity, { lstat, message }) === 'gone') return 'gone';
  try {
    unlink(path);
  } catch {
    /* already gone, or not removable: the caller reports its own failure */
  }
  return 'removed';
}

/**
 * The sibling an atomic write goes through, and the one pattern that recognises it: both live here,
 * so the report-path namespace check (recovery.mjs) cannot drift from what this module creates.
 */
export const ATOMIC_TEMP_PATTERN = /\.[0-9a-f]{16}\.tmp$/;
export const atomicTempPath = (path) => `${path}.${randomBytes(8).toString('hex')}.tmp`;

/**
 * Replace the report in one step: a random sibling is created exclusively (never through a
 * symlink) with mode 0600, written, fsynced and renamed over the destination, so a kill at any
 * point leaves the previous complete report or the new one. A failure removes the sibling, but
 * only when it is still the object this call created (its identity was taken from the descriptor)
 * and keeps the previous report: a sibling somebody replaced is neither renamed nor removed, and
 * the failure is a ForeignArtifact. A sibling whose exclusive creation failed was never ours and
 * is never touched. `onCreated(identity)` receives the created object's identity (it survives
 * the rename), for callers that remove the published file later. `durable` additionally fsyncs the
 * parent directory. The result is true only when that fsync succeeded: only then may a caller
 * claim the rename survives power loss. A failed directory fsync leaves the complete new report
 * in place and returns false. Errors never quote the path.
 */
export function writeReportAtomically(
  path,
  report,
  { durable = false, fs: injected, onCreated } = {},
) {
  const fs = { ...reportFs, ...injected };
  const bytes = Buffer.from(`${JSON.stringify(report, null, 2)}\n`);
  const sibling = atomicTempPath(path);
  const foreign = 'Could not write report (foreign artifact left in place)';
  let fd;
  let identity;
  try {
    fd = fs.openSync(sibling, 'wx', 0o600);
    identity = identityOf(fs.fstatSync(fd, { bigint: true }));
    onCreated?.(identity);
    for (let offset = 0; offset < bytes.length;) {
      const written = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!written) throw new Error('Could not write report');
      offset += written;
    }
    fs.fsyncSync(fd);
    const closing = fd;
    fd = undefined;
    fs.closeSync(closing);
    // Never publish what somebody swapped in for the sibling.
    assertSameObject(sibling, identity, { lstat: fs.lstatSync, message: foreign });
    fs.renameSync(sibling, path);
  } catch (error) {
    if (fd !== undefined)
      try {
        fs.closeSync(fd);
      } catch {
        /* the write error is the one to report */
      }
    removeIdentified(sibling, identity, {
      lstat: fs.lstatSync,
      unlink: fs.unlinkSync,
      message: foreign,
    });
    if (error instanceof ForeignArtifact) throw error;
    throw new Error(`Could not write report (${error?.code ?? 'failed'})`);
  }
  if (!durable) return false;
  let directory;
  try {
    directory = fs.openSync(dirname(path), 'r');
    fs.fsyncSync(directory);
    return true;
  } catch {
    // The renamed report is complete; only its power-loss durability is unproven.
    return false;
  } finally {
    if (directory !== undefined)
      try {
        fs.closeSync(directory);
      } catch {
        /* nothing more to report */
      }
  }
}

/** The largest report any tool of the drill will read (a full report is a few MiB). */
export const MAX_REPORT_BYTES = 256 * 1024 * 1024;

/** Why `readRegularFile` refused: a closed vocabulary, never a path or a message from the OS. */
export class InputFileError extends Error {
  constructor(kind) {
    super(`input file refused: ${kind}`);
    this.name = 'InputFileError';
    this.kind = kind;
  }
}

/**
 * The one way the drill's tools read a file somebody else could have substituted (the report, its
 * recovery marker, journal and Compose definition, the summary's report and progress file).
 * The open never blocks (`O_NONBLOCK`: a FIFO has no writer to wait for) and, when asked, never
 * follows a link; the kind is checked on the DESCRIPTOR, so only a regular file is read, and the
 * read is bounded by `maxBytes` whatever the file claims or grows to. `inspect(stat)` may refuse
 * further (owner, mode) and receives the descriptor's identity as its second argument (identityOf);
 * whatever it throws propagates. Throws InputFileError otherwise:
 * `missing`, `open`, `not-file`, `too-large`, `read`.
 */
export function readRegularFile(path, { maxBytes, noFollow = false, inspect } = {}) {
  let fd;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | (noFollow ? constants.O_NOFOLLOW : 0),
    );
  } catch (error) {
    throw new InputFileError(error?.code === 'ENOENT' ? 'missing' : 'open');
  }
  try {
    let stat;
    try {
      stat = fstatSync(fd);
    } catch {
      throw new InputFileError('read');
    }
    if (!stat.isFile()) throw new InputFileError('not-file');
    inspect?.(stat, identityOf(fstatSync(fd, { bigint: true })));
    // The buffer holds one byte more than the cap (or than the file): a file over the cap, or one
    // that grew while being read, fills it and is refused.
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, maxBytes) + 1);
    let length = 0;
    try {
      for (;;) {
        const count = readSync(fd, buffer, length, buffer.length - length, null);
        if (!count) break;
        length += count;
        if (length === buffer.length) break;
      }
    } catch {
      throw new InputFileError('read');
    }
    if (length === buffer.length) throw new InputFileError('too-large');
    return buffer.toString('utf8', 0, length);
  } finally {
    closeSync(fd);
  }
}

/** A process group is a Linux/macOS pgid; `kill(-pgid, 0)` reports whether any member remains. */
export function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}
export function killGroup(pgid) {
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    /* already stopped */
  }
}

/**
 * The group leader has exited; anything still in its group is an orphan of this invocation.
 * Returns 'gone' (nothing left), 'reaped' (members killed and confirmed gone within the
 * bounded wait) or 'orphan' (still present: cleanup cannot be reported as passed).
 */
export async function reapProcessGroup(
  pgid,
  {
    alive = groupAlive,
    kill = killGroup,
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    attempts = 100,
  } = {},
) {
  if (!alive(pgid)) return 'gone';
  kill(pgid);
  for (let attempt = 0; attempt < attempts && alive(pgid); attempt++) await wait(50);
  return alive(pgid) ? 'orphan' : 'reaped';
}

/**
 * How long a stopped command may stay unconfirmed before the runner gives up waiting for the
 * child's own `exit`/`close`/`error`. It applies to EVERY stop reason (timeout, output overflow,
 * unrecorded group, signal) and does not depend on the child: a leader stuck in uninterruptible
 * I/O survives SIGKILL and may never emit anything.
 */
export const KILL_CONFIRMATION_DEADLINE_MS = 10_000;

/**
 * The one lifecycle boundary for every child of the drill. Each child leads its own process
 * group, and a group stays OWNED until its disappearance is confirmed:
 *  - handlers are installed before anything that can throw (the report write), so a failed
 *    persist still ends in reaping;
 *  - the leader's `exit` (not only `close`, which waits for inherited pipes) starts a bounded
 *    drain, after which the group is reaped, so a descendant holding stdout/stderr cannot
 *    outlive the command;
 *  - a timeout is a failure whatever the exit code that follows the kill;
 *  - every stop (timeout, output overflow, unrecorded group, `stopActive()`) goes through ONE
 *    function that kills the group and starts the kill-confirmation deadline; if the child has
 *    not exited when it expires the command rejects with code `KILL_UNCONFIRMED`, the group
 *    stays owned as an orphan (recorded in `report.unconfirmedProcessGroups`) for the retry and
 *    the report, and the command counts as settled for `settleAll()`;
 *  - a group that survives the reap (an orphan) stays in `groups`/`report.processGroups`,
 *    in `report.orphanProcessGroups` and in the signal/retry set until a later retry sees it
 *    gone;
 *  - `settleAll()` is the shutdown barrier: it resolves only when EVERY command started
 *    through `run` has settled and been reaped, siblings of a rejected one included, so nothing
 *    is still running (or still unrecorded) when the cleanup verdict and final report are made.
 * `persist()` writes the report and may throw; `persistFailed(stage)` records that, stickily.
 */
export function createProcessRunner({
  report,
  persist,
  persistFailed = () => {},
  isInterrupted = () => false,
  currentStage = () => undefined,
  cwd,
  env,
  spawn = nodeSpawn,
  reap = reapProcessGroup,
  kill = killGroup,
  drainMilliseconds = 2000,
  killDeadlineMilliseconds = KILL_CONFIRMATION_DEADLINE_MS,
  maxOutputBytes = 64 * 1024 * 1024,
}) {
  const groups = new Set();
  const orphans = new Set();
  const outstanding = new Set();
  const active = new Map();
  const publish = () => {
    report.processGroups = [...groups];
    if (orphans.size || report.orphanProcessGroups) report.orphanProcessGroups = [...orphans];
  };
  async function settle(pgid, stageName, retry = false) {
    const outcome = await reap(pgid);
    if (outcome !== 'gone' && !retry)
      (report.reapedProcessGroups ??= []).push({ pgid, stage: stageName });
    if (outcome === 'orphan') orphans.add(pgid);
    else {
      orphans.delete(pgid);
      groups.delete(pgid);
    }
    publish();
    return outcome;
  }
  const failure = (options, exitCode, message, extra) => {
    const error = new Error(options.privateOutput ? 'Private schema command failed' : message);
    if (options.privateOutput)
      error.privateFailure = {
        stage: options.stage ?? currentStage(),
        database: options.database ?? null,
        exitCode,
        ...extra,
      };
    return error;
  };

  // Every command is tracked until it has settled (its group reaped), whoever awaits it.
  function run(command, argv, options = {}) {
    const command_ = launch(command, argv, options);
    const done = command_
      .then(
        () => {},
        () => {},
      )
      .then(() => outstanding.delete(done));
    outstanding.add(done);
    return command_;
  }

  async function launch(command, argv, options) {
    if (isInterrupted() && !options.cleanup) throw new Error('Interrupted');
    return new Promise((accept, reject) => {
      const child = spawn(command, argv, {
        cwd: options.cwd ?? cwd,
        env: options.env ?? env,
        detached: true,
        stdio: [options.inputFd ?? 'pipe', options.outputFd ?? 'pipe', 'pipe'],
      });
      const pgid = child.pid;
      const stageName = currentStage();
      const output = [];
      let diagnostic = '';
      let bytes = 0;
      let overflow = false;
      let timedOut = false;
      let unrecorded = false;
      let startFailed = false;
      let finished = false;
      let exited = false;
      let exitCode;
      let drainTimer;
      let deadlineTimer;
      // The one stop: kill the group and (once) start the deadline that does not wait for the child.
      const stop = (reason) => {
        kill(pgid);
        deadlineTimer ??= setTimeout(() => unconfirmed(reason), killDeadlineMilliseconds);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop('timeout');
      }, options.timeout ?? 600_000);
      const unconfirmed = (reason) => {
        if (finished) return;
        // The leader did exit: the bounded drain and reap decide, not this deadline.
        if (exited) {
          finish(exitCode);
          return;
        }
        finished = true;
        clearTimeout(timer);
        clearTimeout(drainTimer);
        active.delete(pgid);
        orphans.add(pgid);
        (report.unconfirmedProcessGroups ??= []).push({ pgid, stage: stageName, reason });
        publish();
        try {
          persist();
        } catch {
          persistFailed(stageName);
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref?.();
        const error = failure(options, null, `Command could not be confirmed stopped (${reason})`, {
          killUnconfirmed: true,
          reason,
        });
        error.code = 'KILL_UNCONFIRMED';
        reject(error);
      };
      const finish = async (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        clearTimeout(drainTimer);
        clearTimeout(deadlineTimer);
        active.delete(pgid);
        try {
          if (pgid) await settle(pgid, stageName);
        } catch (error) {
          reject(error);
          return;
        }
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (startFailed) reject(failure(options, null, 'Could not start command'));
        else if (unrecorded) reject(new Error('Could not record process group'));
        else if (code !== 0 || overflow || timedOut) {
          const detail =
            `${Buffer.concat(output).toString('utf8').slice(-4000)}\n${diagnostic}`.replace(
              /postgres(?:ql)?:\/\/[^\s"']+/gi,
              '[database URL redacted]',
            );
          reject(
            failure(
              options,
              code,
              `Command ${timedOut ? 'timed out' : 'failed'} (exit ${code}): ${detail}`,
              timedOut ? { timedOut: true } : undefined,
            ),
          );
        } else
          accept(
            options.raw ? Buffer.concat(output) : Buffer.concat(output).toString('utf8').trim(),
          );
      };
      child.stdout?.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > maxOutputBytes) {
          overflow = true;
          stop('output');
        } else output.push(chunk);
      });
      child.stderr.on('data', (chunk) => {
        diagnostic = (diagnostic + chunk.toString('utf8')).slice(-4000);
      });
      child.stdin?.on('error', () => {});
      child.on('error', () => {
        startFailed = true;
        if (pgid) finish(null);
        else {
          finished = true;
          clearTimeout(timer);
          clearTimeout(deadlineTimer);
          reject(failure(options, null, 'Could not start command'));
        }
      });
      // `exit` is the leader; `close` additionally waits for every inherited pipe end.
      child.on('exit', (code) => {
        exited = true;
        exitCode = code;
        if (!finished) drainTimer = setTimeout(() => finish(code), drainMilliseconds);
      });
      child.on('close', (code) => finish(code));
      if (child.stdin) child.stdin.end(options.input);
      if (pgid) {
        groups.add(pgid);
        active.set(pgid, stop);
        publish();
        try {
          persist();
        } catch {
          persistFailed(stageName);
          // An unrecorded group cannot be handed over: stop it and let `finish` confirm it is
          // gone. Cleanup commands still have to run, so they are only reported.
          if (!options.cleanup) {
            unrecorded = true;
            stop('unrecorded');
          }
        }
      }
    });
  }

  return {
    run,
    groups,
    orphans,
    stopActive: () => {
      for (const pgid of groups) {
        const stopCommand = active.get(pgid);
        if (stopCommand) stopCommand('signal');
        else kill(pgid);
      }
    },
    killOrphans: () => {
      for (const pgid of orphans) kill(pgid);
    },
    settleAll: async () => {
      // Commands started while waiting are awaited too.
      while (outstanding.size) await Promise.allSettled([...outstanding]);
    },
    // Returns what the retry did, for the report: nothing is silently dropped.
    retryOrphans: async () => {
      const retried = [...orphans];
      for (const pgid of retried) await settle(pgid, undefined, true);
      return { retried, remaining: retried.filter((pgid) => orphans.has(pgid)) };
    },
  };
}

/**
 * Check every resource kind and keep EVERY outcome (no short-circuit on the first rejection):
 * `leftovers` are kinds with something still listed, `unverified` are kinds whose check failed.
 */
export async function verifyResourceKinds(kinds, list) {
  const outcomes = await Promise.allSettled(kinds.map((kind) => list(kind)));
  return {
    leftovers: kinds.filter(
      (_, index) => outcomes[index].status === 'fulfilled' && outcomes[index].value,
    ),
    unverified: kinds.filter((_, index) => outcomes[index].status === 'rejected'),
  };
}

/**
 * The one cleanup finalization. The order is fixed and unconditional:
 *  1. barrier: every outstanding command has settled before anything is torn down;
 *  2. `teardown()` (compose down, resource listing); a rejection fails the cleanup but never
 *     skips what follows;
 *  3. barrier again, so siblings of a failed step are settled and their groups reaped;
 *  4. the retry of every group whose disappearance was unconfirmed (success path or not),
 *     including a sibling's group that only became an orphan when the barrier let it settle;
 *  5. the verdict, with the retry outcome, ready for the final report.
 */
export async function finalizeCleanup({ runner, report, teardown }) {
  let torn = { leftovers: [], unverified: [] };
  let failed = false;
  await runner.settleAll();
  try {
    torn = { ...torn, ...(await teardown()) };
  } catch {
    failed = true;
  }
  await runner.settleAll();
  let orphanRetry = { retried: [], remaining: [] };
  try {
    orphanRetry = await runner.retryOrphans();
  } catch {
    failed = true;
  }
  const passed =
    !failed &&
    !torn.leftovers.length &&
    !torn.unverified.length &&
    !report.orphanProcessGroups?.length;
  return { passed, leftovers: torn.leftovers, unverified: torn.unverified, orphanRetry };
}

// ---------------------------------------------------------------------------------------------
// Scheduled-run summary (backup-drill-monthly.yml). The CLI's report and stdout carry table
// names, ledger amounts and, on failure, bounded subprocess output; a public job log and step
// summary may carry none of it. So the summary is BUILT from an allowlist: every value below is
// a boolean, a bounded integer, a name this drill generates or a stage from a closed pattern.
// Nothing is copied from the report by key, so a new report field cannot leak by being added.
// ---------------------------------------------------------------------------------------------

/** Gate names, in the order the summary prints them. Each is pass/fail and nothing else. */
export const SUMMARY_GATES = Object.freeze([
  'database-coverage',
  'rows-and-digests',
  'migrations',
  'database-and-object-state',
  'schema-dump',
  'reference-allowance',
  'fixed-point',
  'ledger-equality',
  'wallet-escrow-and-holds',
  'beyond-safe-integer-amount',
  'purchase-reward-reversal',
  'cleanup',
  'acceptance',
]);

// The stages the CLI prints, by name. The per-service ones are built from the service registry
// (infrastructure/docker/postgres/lib/role-passwords.bash, the same list the CLI iterates), never
// matched by a suffix pattern: a report or progress line cannot make the summary print a value.
const FIXED_STAGES = [
  'preflight',
  'scratch drop',
  'build seed dependencies serially',
  'start disposable source PostgreSQL',
  'install synthetic postings fixture',
  'start fresh restore PostgreSQL',
  'cleanup owned containers, networks and volumes',
];

/** The databases and stages that exist, from the registry's service names (empty = none). */
export function summaryRegistry(services) {
  const names = Array.isArray(services) ? services.filter((s) => typeof s === 'string' && s) : [];
  return {
    services: names,
    databases: new Set(names.map((service) => `rasta_${service}`)),
    stages: new Set([
      ...FIXED_STAGES,
      ...names.flatMap((service) => [
        `migrate ${service}`,
        `generate and demo seed ${service}`,
        `dump rasta_${service}`,
        `restore and compare rasta_${service}`,
      ]),
    ]),
  };
}
const SAFE_NUMBER = /^\d{1,18}$/;
const PER_DATABASE_FLAGS = [
  'tablesEqual',
  'migrationsEqual',
  'databaseStateEqual',
  'objectStateEqual',
  'schemaDumpEqual',
  'referenceChecked',
  'allowanceChecked',
  'fixedPointEqual',
];

/** A stage the drill prints, or null: anything else (a diagnostic, a payload) is not repeated. */
export function allowedStage(value, registry) {
  return typeof value === 'string' && registry?.stages.has(value) ? value : null;
}

/** The last progress line of the CLI's stderr that names a stage of the registry. */
export function lastAllowedStage(stderrText, registry) {
  const prefix = '[backup-restore-drill] ';
  let last = null;
  for (const line of String(stderrText).split('\n')) {
    if (line.startsWith(prefix)) last = allowedStage(line.slice(prefix.length), registry) ?? last;
  }
  return last;
}

function safeCount(value) {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === 'string' && SAFE_NUMBER.test(text) ? BigInt(text) : null;
}
function sumCounts(values) {
  let total = 0n;
  for (const value of values) {
    const next = safeCount(value);
    if (next === null) return null;
    total += next;
  }
  return total;
}
function attempt(check) {
  try {
    return check() === true;
  } catch {
    return false;
  }
}

/**
 * The allowlisted view of a drill run. `report` is untrusted JSON (possibly absent or partial);
 * `exitCode` is the CLI's own status. A gate is true only on positive evidence in the report.
 * Never returns a ledger value, amount, table name, SQL, path, project name or diagnostic.
 */
export function summarizeDrillReport(
  report,
  { exitCode = null, lastStage = null, services = [] } = {},
) {
  const registry = summaryRegistry(services);
  const readable = report !== null && typeof report === 'object' && !Array.isArray(report);
  const r = readable ? report : {};
  const databases = Array.isArray(r.databases)
    ? r.databases.filter((db) => db && typeof db === 'object')
    : [];
  // Coverage is judged against the registry, not against a list the report carries itself.
  const expected = registry.databases.size;
  const reported = new Set(databases.map((db) => db.database));
  const every = (flag) => databases.length > 0 && databases.every((db) => db[flag] === true);
  const gates = {
    'database-coverage':
      expected > 0 &&
      databases.length === expected &&
      reported.size === expected &&
      [...registry.databases].every((name) => reported.has(name)),
    'rows-and-digests': every('tablesEqual'),
    migrations: every('migrationsEqual'),
    'database-and-object-state': every('databaseStateEqual') && every('objectStateEqual'),
    'schema-dump': every('schemaDumpEqual'),
    'reference-allowance': every('referenceChecked') && every('allowanceChecked'),
    'fixed-point': every('fixedPointEqual'),
    // Source and restored ledgers equal, including the per-currency totals.
    'ledger-equality': attempt(() => compareLedgers(r.sourceLedger, r.restoredLedger)),
    // Balanced journals, wallet = WALLET postings, pending = ESCROW = ACTIVE holds, non-empty.
    'wallet-escrow-and-holds': attempt(() => ledgerPassed(r.restoredLedger)),
    'beyond-safe-integer-amount':
      r.sourceLedger?.fixtureAmount === '9007199254740993' &&
      r.restoredLedger?.fixtureAmount === '9007199254740993',
    'purchase-reward-reversal': attempt(
      () => purchaseRewardPassed(r.sourceLedger) && purchaseRewardPassed(r.restoredLedger),
    ),
    cleanup: r.cleanup?.passed === true,
  };
  // The gates above split drillPassed (same flags, same ledger predicates; a test holds them
  // equal), so the verdict needs the CLI's own status and word to agree with the evidence.
  gates.acceptance =
    exitCode === 0 &&
    r.passed === true &&
    r.interrupted !== true &&
    SUMMARY_GATES.filter((name) => name !== 'acceptance').every((name) => gates[name] === true);

  const text = (value) => (value === null ? null : value.toString());
  // Only strings are parsed: an object with its own toString must not run code or throw here.
  const instant = (value) => (typeof value === 'string' ? Date.parse(value) : Number.NaN);
  const started = instant(r.startedAt);
  const finished = instant(r.finishedAt);
  const failure = r.error && typeof r.error === 'object' ? r.error : null;
  return {
    reportReadable: readable,
    exitCode: Number.isInteger(exitCode) ? exitCode : null,
    passed: Object.values(gates).every(Boolean),
    gates,
    counts: {
      databases: databases.length,
      expectedDatabases: expected,
      tables: text(sumCounts(databases.map((db) => Object.keys(db.before?.tables ?? {}).length))),
      applicationRows: text(
        sumCounts(databases.map((db) => db.before?.summary?.application?.rows)),
      ),
      migrationRows: text(sumCounts(databases.map((db) => db.before?.summary?.migration?.rows))),
      journals: text(safeCount(r.restoredLedger?.journalsChecked)),
      entries: text(safeCount(r.restoredLedger?.entriesChecked)),
      wallets: text(safeCount(r.restoredLedger?.walletsChecked)),
      journalMismatches: text(safeCount(r.restoredLedger?.journalMismatches)),
      walletMismatches: text(safeCount(r.restoredLedger?.walletMismatches)),
    },
    durations: {
      totalSeconds:
        Number.isFinite(started) && Number.isFinite(finished) && finished >= started
          ? Math.round((finished - started) / 1000)
          : null,
      schemaDumpMilliseconds: text(
        sumCounts(
          databases.flatMap((db) => [
            db.before?.schemaDump?.milliseconds,
            db.after?.schemaDump?.milliseconds,
          ]),
        ),
      ),
      referenceAndFixedPointMilliseconds: text(
        sumCounts(databases.map((db) => db.before?.reference?.milliseconds)),
      ),
    },
    failingDatabases: databases
      .filter((db) => PER_DATABASE_FLAGS.some((flag) => db[flag] !== true))
      .map((db) => db.database)
      .filter((name) => registry.databases.has(name)),
    failure: failure
      ? {
          stage: allowedStage(failure.stage, registry),
          database: registry.databases.has(failure.database) ? failure.database : null,
          commandExitCode:
            Number.isInteger(failure.exitCode) && failure.exitCode >= 0 && failure.exitCode <= 255
              ? failure.exitCode
              : null,
        }
      : null,
    lastStage: allowedStage(lastStage, registry),
  };
}

/** Markdown for the job summary and the log: only what summarizeDrillReport allows. */
export function renderDrillSummary(summary) {
  const value = (v) => (v === null || v === undefined ? 'n/a' : String(v));
  const lines = [
    `## Monthly backup/restore drill: ${summary.passed ? 'PASSED' : 'FAILED'}`,
    '',
    'Synthetic data only, in a cluster this job created. Not a production restore.',
    '',
    `CLI exit code: ${value(summary.exitCode)}`,
    '',
    '| Gate | Result |',
    '| --- | --- |',
    ...SUMMARY_GATES.map(
      (name) => `| ${name} | ${summary.gates[name] === true ? 'pass' : 'FAIL'} |`,
    ),
    '',
    '| Count | Value |',
    '| --- | --- |',
    ...Object.entries(summary.counts).map(([name, v]) => `| ${name} | ${value(v)} |`),
    '',
    '| Duration | Value |',
    '| --- | --- |',
    `| total seconds | ${value(summary.durations.totalSeconds)} |`,
    `| schema dump milliseconds (sum) | ${value(summary.durations.schemaDumpMilliseconds)} |`,
    `| reference and fixed point milliseconds (sum) | ${value(summary.durations.referenceAndFixedPointMilliseconds)} |`,
  ];
  if (!summary.passed) {
    lines.push(
      '',
      `Failing gates: ${SUMMARY_GATES.filter((name) => summary.gates[name] !== true).join(', ')}`,
    );
    if (summary.failingDatabases.length)
      lines.push(`Failing databases: ${summary.failingDatabases.join(', ')}`);
    if (summary.failure)
      lines.push(
        `Failed stage: ${value(summary.failure.stage)}` +
          (summary.failure.database ? ` (${summary.failure.database})` : '') +
          (summary.failure.commandExitCode !== null
            ? `, command exit ${summary.failure.commandExitCode}`
            : ''),
      );
    if (summary.lastStage) lines.push(`Last stage started: ${summary.lastStage}`);
    if (!summary.reportReadable) lines.push('The drill left no readable report.');
    lines.push(
      '',
      'Details are deliberately not printed or uploaded (they can hold synthetic financial',
      'values). Re-run locally: scripts/backup-restore-drill --report <new file>.',
    );
  }
  return `${lines.join('\n')}\n`;
}
