import type { FakeCell, FakeFile, FakeSheet } from './books-master-google.js';

// The formulas of 会計帳簿（控え）, worked out as a spreadsheet does: only the functions the app writes, and strict where a
// spreadsheet would be surprising — a pattern in a criterion, row 0 of INDEX, a cell that needs itself — so that a test
// stops there and does not pass by luck. The real spreadsheet has the last word (docs/books-master.md §10).

type Scalar = number | string | boolean | null;
class CalcError {
  constructor(readonly code: string) {}
}
type Value = Scalar | CalcError;
interface Ref {
  sheet: string | null;
  r0: number | null;
  r1: number | null;
  c0: number;
  c1: number;
  /** Which of r0, c0, r1, c1 move with the cell. */
  moves: [boolean, boolean, boolean, boolean];
}
type Node = { t: 'value'; v: Scalar } | { t: 'ref'; ref: Ref } | { t: 'call'; name: string; args: Node[] } | { t: 'op'; op: string; a: Node; b: Node } | { t: 'neg'; a: Node };

const column = (letters: string) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const TOKEN = /\s*(?:("(?:[^"]|"")*")|((?:'(?:[^']|'')+'!)?\$?[A-Z]{1,2}\$?\d+(?::\$?[A-Z]{1,2}\$?\d+)?(?![A-Z(]))|((?:'(?:[^']|'')+'!)?\$?[A-Z]{1,2}:\$?[A-Z]{1,2})|(\d+(?:\.\d+)?)|([A-Z]+)(?=\()|(TRUE|FALSE)|(<>|<=|>=|[-+*/&=<>(),]))/y;

const parsed = new Map<string, Node>();

function refOf(text: string): Ref {
  const at = text.lastIndexOf('!');
  const sheet = at === -1 ? null : text.slice(1, at - 1).replaceAll("''", "'");
  const ends = text.slice(at + 1).split(':').map((e) => /^(\$?)([A-Z]+)(?:(\$?)(\d+))?$/.exec(e)!);
  const [a, b] = [ends[0]!, ends[1] ?? ends[0]!];
  const whole = a[4] === undefined;
  return { sheet, r0: whole ? null : Number(a[4]), r1: whole ? null : Number(b[4]), c0: column(a[2]!), c1: column(b[2]!), moves: [!whole && a[3] === '', a[1] === '', !whole && b[3] === '', b[1] === ''] };
}

/** The formula as a tree; throws for what is not one. */
export function parseFormula(formula: string): Node {
  const known = parsed.get(formula);
  if (known) return known;
  if (!formula.startsWith('=')) throw new Error(`not a formula: ${formula}`);
  const tokens: { kind: 'string' | 'ref' | 'number' | 'name' | 'bool' | 'sign'; text: string }[] = [];
  TOKEN.lastIndex = 1;
  while (TOKEN.lastIndex < formula.length) {
    const from = TOKEN.lastIndex;
    const m = TOKEN.exec(formula);
    if (!m) throw new Error(`cannot read ${formula.slice(from, from + 30)} in ${formula}`);
    const kind = m[1] !== undefined ? 'string' : (m[2] ?? m[3]) !== undefined ? 'ref' : m[4] !== undefined ? 'number' : m[5] !== undefined ? 'name' : m[6] !== undefined ? 'bool' : 'sign';
    tokens.push({ kind, text: m[0].trim() });
  }
  let i = 0;
  const sign = (...texts: string[]) => tokens[i]?.kind === 'sign' && texts.includes(tokens[i]!.text);
  const expect = (text: string) => {
    if (!sign(text)) throw new Error(`${text} missing in ${formula}`);
    i += 1;
  };
  const primary = (): Node => {
    const token = tokens[i];
    if (!token) throw new Error(`ends too soon: ${formula}`);
    i += 1;
    if (token.kind === 'string') return { t: 'value', v: token.text.slice(1, -1).replaceAll('""', '"') };
    if (token.kind === 'number') return { t: 'value', v: Number(token.text) };
    if (token.kind === 'bool') return { t: 'value', v: token.text === 'TRUE' };
    if (token.kind === 'ref') return { t: 'ref', ref: refOf(token.text) };
    if (token.kind === 'name') {
      expect('(');
      const args: Node[] = [];
      while (!sign(')')) {
        args.push(compare());
        if (!sign(')')) expect(',');
      }
      expect(')');
      return { t: 'call', name: token.text, args };
    }
    if (token.text === '(') {
      const inner = compare();
      expect(')');
      return inner;
    }
    if (token.text === '-') return { t: 'neg', a: primary() };
    if (token.text === '+') return primary();
    throw new Error(`${token.text} out of place in ${formula}`);
  };
  const level = (next: () => Node, ...ops: string[]) => (): Node => {
    let a = next();
    while (sign(...ops)) {
      const op = tokens[i]!.text;
      i += 1;
      a = { t: 'op', op, a, b: next() };
    }
    return a;
  };
  const compare: () => Node = level(level(level(level(primary, '*', '/'), '+', '-'), '&'), '=', '<>', '<', '<=', '>', '>=');
  const tree = compare();
  if (i !== tokens.length) throw new Error(`more after the end of ${formula}`);
  parsed.set(formula, tree);
  return tree;
}

/** The cells a formula names. */
export const refsOf = (node: Node): Ref[] =>
  node.t === 'ref' ? [node.ref] : node.t === 'call' ? node.args.flatMap(refsOf) : node.t === 'op' ? [...refsOf(node.a), ...refsOf(node.b)] : node.t === 'neg' ? refsOf(node.a) : [];
/** The sheets a formula reaches into. */
export const sheetsOf = (node: Node): string[] => refsOf(node).flatMap((r) => (r.sheet === null ? [] : [r.sheet]));

const same = (a: Value, b: Value) => (typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b);
const NA = new CalcError('#N/A');

/** The file as people see it: every cell's value. */
export class SheetCalc {
  private readonly done = new Map<string, Value | undefined>();
  private readonly ranges = new Map<string, Value[]>();
  private readonly byTitle: Map<string, FakeSheet>;

  constructor(file: FakeFile) {
    this.byTitle = new Map(file.sheets.map((s) => [s.title, s]));
    // From the top: a cell of a long column that needs the one above it finds it there.
    for (const title of ['記帳', ...this.byTitle.keys()]) {
      const s = this.byTitle.get(title);
      s?.cells.forEach((row, r) => row.forEach((cell, c) => cell && this.at(title, r + 1, c + 1)));
    }
  }

  /** A cell's value; rows and columns from 1. */
  at(title: string, row: number, col: number): Value {
    const sheet = this.byTitle.get(title);
    if (!sheet) throw new Error(`no sheet ${title}`);
    if (row < 1 || col < 1 || row > sheet.rowCount || col > sheet.columnCount) return new CalcError('#REF!');
    const cell: FakeCell | null = sheet.cells[row - 1]?.[col - 1] ?? null;
    if (!cell) return null;
    if (cell.formulaValue === undefined) return cell.stringValue ?? cell.numberValue ?? null;
    const key = `${title}!${row},${col}`;
    if (this.done.has(key)) {
      const v = this.done.get(key);
      if (v === undefined) throw new Error(`${key} needs itself`);
      return v;
    }
    this.done.set(key, undefined);
    const v = this.scalar(parseFormula(cell.formulaValue), { title, row, col, dr: cell.moved?.[0] ?? 0, dc: cell.moved?.[1] ?? 0 });
    this.done.set(key, v === null ? 0 : v);
    return v === null ? 0 : v;
  }

  /** The rows of a sheet as plain values, an error by its name; without the empty end of a row ("" is empty here). */
  rows(title: string): Scalar[][] {
    const sheet = this.byTitle.get(title)!;
    return sheet.cells.map((row, r) => {
      const plain = row.map((_, c) => {
        const v = this.at(title, r + 1, c + 1);
        return v instanceof CalcError ? v.code : v === '' ? null : v;
      });
      while (plain.length > 0 && plain.at(-1) === null) plain.pop();
      return plain;
    });
  }

  private range(node: Node, at: Where): { title: string; r0: number; r1: number; c0: number; c1: number } {
    if (node.t !== 'ref') throw new Error('a range is needed');
    const { ref } = node;
    const title = ref.sheet ?? at.title;
    const sheet = this.byTitle.get(title);
    if (!sheet) throw new Error(`no sheet ${title}`);
    const [mr0, mc0, mr1, mc1] = ref.moves;
    const r1 = ref.r1 === null ? sheet.rowCount : ref.r1 + (mr1 ? at.dr : 0);
    if (r1 > sheet.rowCount) throw new Error(`row ${r1} is not in ${title}`);
    return { title, r0: ref.r0 === null ? 1 : ref.r0 + (mr0 ? at.dr : 0), r1, c0: ref.c0 + (mc0 ? at.dc : 0), c1: ref.c1 + (mc1 ? at.dc : 0) };
  }

  private cells(node: Node, at: Where): Value[] {
    const { title, r0, r1, c0, c1 } = this.range(node, at);
    const key = `${title}!${r0},${r1},${c0},${c1}`;
    const known = this.ranges.get(key);
    if (known) return known;
    const out: Value[] = [];
    for (let r = r0; r <= r1; r += 1) for (let c = c0; c <= c1; c += 1) out.push(this.at(title, r, c));
    // A range that does not move with the cell is asked for again.
    if (node.t === 'ref' && !node.ref.moves.includes(true)) this.ranges.set(key, out);
    return out;
  }

  private scalar(node: Node, at: Where): Value {
    if (node.t === 'value') return node.v;
    if (node.t === 'ref') {
      const { title, r0, r1, c0, c1 } = this.range(node, at);
      if (r0 !== r1 || c0 !== c1) throw new Error('a range where a cell is needed');
      return this.at(title, r0, c0);
    }
    if (node.t === 'neg') {
      const n = this.number(node.a, at);
      return n instanceof CalcError ? n : -n;
    }
    if (node.t === 'op') return this.op(node.op, node.a, node.b, at);
    return this.call(node.name, node.args, at);
  }

  private number(node: Node, at: Where): number | CalcError {
    const v = this.scalar(node, at);
    if (v instanceof CalcError) return v;
    if (v === null) return 0;
    if (typeof v === 'string') return v !== '' && Number.isFinite(Number(v)) ? Number(v) : new CalcError('#VALUE!');
    return Number(v);
  }

  private op(op: string, a: Node, b: Node, at: Where): Value {
    if (['+', '-', '*', '/'].includes(op)) {
      const x = this.number(a, at);
      const y = this.number(b, at);
      if (x instanceof CalcError) return x;
      if (y instanceof CalcError) return y;
      return op === '+' ? x + y : op === '-' ? x - y : op === '*' ? x * y : y === 0 ? new CalcError('#DIV/0!') : x / y;
    }
    let x = this.scalar(a, at);
    let y = this.scalar(b, at);
    if (x instanceof CalcError) return x;
    if (y instanceof CalcError) return y;
    if (op === '&') return `${x ?? ''}${y ?? ''}`;
    // An empty cell is 0 beside a number and "" beside words.
    x ??= typeof y === 'number' ? 0 : typeof y === 'string' ? '' : null;
    y ??= typeof x === 'number' ? 0 : typeof x === 'string' ? '' : null;
    if (op === '=') return same(x, y);
    if (op === '<>') return !same(x, y);
    if (typeof x !== typeof y) {
      const order = (v: Scalar) => (typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : 2);
      return op.startsWith('<') ? order(x) < order(y) : order(x) > order(y);
    }
    return op === '<' ? x! < y! : op === '<=' ? x! <= y! : op === '>' ? x! > y! : x! >= y!;
  }

  private truth(node: Node, at: Where): boolean | CalcError {
    const v = this.scalar(node, at);
    if (v instanceof CalcError) return v;
    if (typeof v === 'string') return new CalcError('#VALUE!');
    return Boolean(v);
  }

  private meets(criterion: Value): (v: Value) => boolean {
    if (typeof criterion === 'string' && (/[*?~]/.test(criterion) || /^[<>=]/.test(criterion))) throw new Error(`the criterion ${criterion} is a pattern`);
    if (criterion === null || criterion instanceof CalcError) throw new Error('an empty criterion');
    return (v) => same(v, criterion);
  }

  private call(name: string, args: Node[], at: Where): Value {
    const sum = (values: Value[]) => values.find((v) => v instanceof CalcError) ?? values.reduce<number>((n, v) => n + (typeof v === 'number' ? v : 0), 0);
    switch (name) {
      case 'IF': {
        const when = this.truth(args[0]!, at);
        if (when instanceof CalcError) return when;
        const then = args[when ? 1 : 2];
        return then ? this.scalar(then, at) : false;
      }
      case 'IFERROR': {
        const v = this.scalar(args[0]!, at);
        return v instanceof CalcError ? this.scalar(args[1]!, at) : v;
      }
      case 'AND':
      case 'OR': {
        // Every argument is worked out, as a spreadsheet does: an error in one is the answer.
        const all = args.map((a) => this.truth(a, at));
        return all.find((v) => v instanceof CalcError) ?? (name === 'AND' ? all.every(Boolean) : all.some(Boolean));
      }
      case 'N': {
        const v = this.scalar(args[0]!, at);
        return v instanceof CalcError ? v : typeof v === 'number' ? v : v === true ? 1 : 0;
      }
      case 'INT': {
        const n = this.number(args[0]!, at);
        return n instanceof CalcError ? n : Math.floor(n);
      }
      case 'MAX': {
        const all = args.map((a) => this.number(a, at));
        return all.find((v) => v instanceof CalcError) ?? Math.max(...(all as number[]));
      }
      case 'ROW':
        return at.row;
      case 'DATE': {
        const [y, m, d] = args.map((a) => this.number(a, at)) as [number, number, number];
        return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86_400_000);
      }
      case 'ISNUMBER':
        return typeof this.scalar(args[0]!, at) === 'number';
      case 'SUM':
        return sum(this.cells(args[0]!, at));
      case 'COUNTA':
        return this.cells(args[0]!, at).filter((v) => v !== null).length;
      case 'COUNTIF': {
        const meets = this.meets(this.scalar(args[1]!, at));
        return this.cells(args[0]!, at).filter(meets).length;
      }
      case 'SUMIF': {
        const meets = this.meets(this.scalar(args[1]!, at));
        const values = this.cells(args[2]!, at);
        return sum(this.cells(args[0]!, at).map((v, i) => (meets(v) ? values[i]! : null)));
      }
      case 'SUMIFS': {
        let values = this.cells(args[0]!, at);
        for (let i = 1; i < args.length; i += 2) {
          const over = this.cells(args[i]!, at);
          if (over.length !== values.length) throw new Error('SUMIFS over ranges of other sizes');
          const meets = this.meets(this.scalar(args[i + 1]!, at));
          values = values.map((v, k) => (meets(over[k]!) ? v : null));
        }
        return sum(values);
      }
      case 'XMATCH': {
        const key = this.scalar(args[0]!, at);
        if (key instanceof CalcError) return key;
        if (key === null || key === '') return NA;
        const found = this.cells(args[1]!, at).findIndex((v) => same(v, key));
        return found === -1 ? NA : found + 1;
      }
      case 'INDEX': {
        const place = this.number(args[1]!, at);
        if (place instanceof CalcError) return place;
        const { title, r0, r1, c0, c1 } = this.range(args[0]!, at);
        if (c0 !== c1 || place === 0) throw new Error('INDEX of more than a cell');
        return place < 0 || r0 + place - 1 > r1 ? new CalcError('#NUM!') : this.at(title, r0 + place - 1, c0);
      }
      default:
        throw new Error(`${name} is not known`);
    }
  }
}

interface Where {
  title: string;
  row: number;
  col: number;
  dr: number;
  dc: number;
}
