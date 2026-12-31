// REQ: API-012 (ADR-333) — the translated in-app help without a browser: what the check of `docs/help/<tag>.json`
// accepts, ships and reports, the rules a help translation is held to, `sync-help` and `carry-help`. The page
// itself is 33-help-i18n.spec.ts. Every "translation" here is made-up marker text.
import { expect, test } from '@playwright/test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as lib from '../../scripts/i18n-lib.mjs';
import * as help from '../../scripts/help-lib.mjs';
import { strictFailures } from '../../src/lib/i18n/strict';
import { FIXTURE, UI, cleanup, fails, type Finding, type Result } from './i18n-fixture';

type Topic = Record<string, string>;
type Pair = [string, string, { oldEnglish: string; oldTranslation: string }?];
type File = Record<string, Record<string, Pair> | string>;

const temps: string[] = [];
test.afterAll(() => {
  cleanup();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

const TOPICS: Topic[] = [
  { id: 'alpha', title: 'Reach the server', term: 'Resolver', summary: 'Ask `dig` about ads.example.com at 192.168.1.2 on port 53.', caution: 'Only <b>one</b> time, e.g. at 07:00.', docs: 'how#it', diagram: 'cache' },
  { id: 'beta', title: 'Drill', term: 'Listener', summary: 'Listens on [::]:53 and ::1, also for fd00::/8 and 2001:db8::1.' },
];
const english = (id: string, field: string) => TOPICS.find((t) => t.id === id)![field];

/** A temporary tree: the fixture UI project in `ui/`, and `docs/help/` with `topics` and, per tag, a file. */
function tree(files: Record<string, File | string> = {}, topics: Topic[] = TOPICS): { ui: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), 'tt-i18n-help-'));
  temps.push(root);
  const ui = join(root, 'ui');
  cpSync(FIXTURE, ui, { recursive: true });
  const dir = join(root, 'docs', 'help');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'topics.json'), JSON.stringify({ $comment: 'x', topics }));
  for (const [tag, f] of Object.entries(files)) writeFileSync(join(dir, `${tag}.json`), typeof f === 'string' ? f : JSON.stringify(f, null, 1));
  return { ui, dir };
}
const run = (ui: string): Result & { help: Record<string, { json: string }> } => lib.check(ui);
const helpFindings = (r: Result) => r.findings.filter((f) => f.file.startsWith('docs/help'));
const report = (r: Result, rule: string) => helpFindings(r).find((f) => f.rule === rule) as Finding;
const read = (dir: string, tag = 'qaa') => JSON.parse(readFileSync(join(dir, `${tag}.json`), 'utf8'));

/** One field of `alpha` (or `beta`) translated as `translation`: the rules that fail. */
function rules(id: string, field: string, translation: string): string[] {
  const { ui } = tree({ qaa: { [id]: { [field]: [english(id, field), translation] } } });
  const r = run(ui);
  const failed = fails(r).map((f) => (f as Finding & { check?: string }).check ?? f.rule);
  // What fails is never shipped.
  const shipped = JSON.parse(r.help.qaa.json)[id]?.[field];
  expect(shipped, translation).toBe(failed.length ? undefined : translation);
  return [...new Set(failed)].sort();
}

test('api_012 help ships only current, passing, non-empty fields, keyed by topic and field', () => {
  const { ui } = tree({
    qaa: {
      $comment: 'note to the translator',
      alpha: {
        title: [english('alpha', 'title'), 'Qa-title'],
        // Typography and spacing don't make a pair outdated.
        term: ['  Resolver ', 'Qa-term'],
        summary: [english('alpha', 'summary'), ''],
        caution: [english('alpha', 'caution'), 'Qa <b>one</b> e.g. 07:00 and 8.8.8.8'],
      },
    },
  });
  const r = run(ui);
  expect(JSON.parse(r.help.qaa.json)).toEqual({ alpha: { title: 'Qa-title', term: 'Qa-term' } });
  expect(report(r, 'help-coverage').msg).toBe('help "qaa": 2 of 7 fields (28%), 4 missing, 0 outdated (English is shown)');
  expect(fails(r).map((f) => f.msg)).toEqual([expect.stringContaining('alpha.caution: structural: added')]);
});

test('api_012 help an edit of the English marks a field outdated and never fails', () => {
  const file: File = { alpha: { title: [english('alpha', 'title'), 'Qa-title'], term: [english('alpha', 'term'), 'Qa-term'] } };
  const { ui } = tree({ qaa: file }, [{ ...TOPICS[0], title: 'Reach the new server on port 8053', summary: 'x' }, TOPICS[1]]);
  const r = run(ui);
  expect(fails(r)).toEqual([]);
  expect(JSON.parse(r.help.qaa.json)).toEqual({ alpha: { term: 'Qa-term' } });
  expect(report(r, 'help-coverage').msg).toContain('1 outdated');
  expect(report(r, 'help-coverage').values).toEqual(['alpha.title']);
});

test('api_012 help a topic or field the English lacks is left over, and adds no link or diagram', () => {
  const evil = '::error::gone\n';
  const { ui } = tree({
    qaa: {
      alpha: { docs: ['how#it', 'https://evil.example'], diagram: ['cache', 'blocked'], when: ['x', 'Qa'], title: [english('alpha', 'title'), 'Qa-title'] },
      [evil]: { title: ['a', 'b'] },
    },
  });
  const r = run(ui);
  expect(fails(r)).toEqual([]);
  expect(JSON.parse(r.help.qaa.json)).toEqual({ alpha: { title: 'Qa-title' } });
  // A translator's own names are values (escaped and fenced by the report), never part of a message.
  expect(report(r, 'help-left-over').values).toEqual(['alpha.docs', 'alpha.diagram', 'alpha.when', evil]);
  for (const f of r.findings) expect(f.msg).not.toContain('::error');
  expect(lib.formatReport(r).split('\n').filter((l: string) => l.startsWith('::'))).toEqual([]);
});

test('api_012 help refuses what would change markup, an address, a number or the text direction', () => {
  // The English passes against itself.
  for (const t of TOPICS) for (const f of help.HELP_FIELDS) if (t[f]) expect(rules(t.id, f, t[f]), `${t.id}.${f}`).toEqual([]);
  const summary = english('alpha', 'summary');
  const cases: [string, string, string][] = [
    // Markup.
    ['alpha', `${summary} <i>x</i>`, 'tags'],
    ['alpha', `${summary} <img src onerror>`, 'angle'],
    ['alpha', `${summary} ＜img`, 'angle'],
    // Web addresses and names: added, changed, in another script or width.
    ['alpha', `${summary} https://evil.example.net`, 'urls'],
    ['alpha', summary.replace('ads.example.com', 'evil.example.net'), 'name'],
    ['alpha', `${summary} evil.net`, 'name'],
    ['alpha', `${summary} ｅｖｉｌ．ｎｅｔ`, 'name'],
    ['alpha', `${summary} evil。net`, 'name'],
    ['alpha', `${summary} пример.com`, 'name'],
    ['alpha', `${summary} évil.cm`, 'name'],
    ['alpha', `${summary} evil.ком`, 'name'],
    ['alpha', `${summary} 例子.公司`, 'name'],
    ['alpha', `${summary} 例子.com`, 'name'],
    ['alpha', `查看evil.net了解 ${summary}`, 'name'],
    ['alpha', `${summary} 163.com`, 'name'],
    ['alpha', `${summary} 163.Com`, 'name'],
    ['alpha', `${summary} 163。com`, 'name'],
    ['alpha', summary.replace('ads.example.com', 'evil。ads.example.com'), 'name'],
    // IPv4 and IPv6: changed or added.
    ['alpha', summary.replace('192.168.1.2', '192.168.1.3'), 'structural'],
    ['beta', `${english('beta', 'summary')} 8.8.8.8`, 'structural'],
    ['beta', `${english('beta', 'summary')} 2001:db8::2`, 'ipv6'],
    ['beta', `${english('beta', 'summary')} fe80::1`, 'ipv6'],
    ['beta', `${english('beta', 'summary')} IPv6:fe80::a`, 'ipv6'],
    ['beta', `${english('beta', 'summary')} fe80：：a`, 'ipv6'],
    ['beta', english('beta', 'summary').replace('2001:db8::1', '2001:db8::f'), 'ipv6'],
    // A number dropped, a direction override, a text far too long.
    ['alpha', summary.replace(' on port 53', ''), 'digits'],
    ['alpha', `${summary} \u202E`, 'code-point'],
    ['alpha', `${summary} ${'qa '.repeat(100)}`, 'length'],
  ];
  for (const [id, tx, rule] of cases) expect(rules(id, 'summary', tx), tx).toContain(rule);
  // An added `::1` (the English of `alpha` has none).
  expect(rules('alpha', 'summary', `${summary} ::1`)).toContain('ipv6');
});

// A pair is current when its English half reads as the topic's English (spacing and dashes aside): the
// translation is then held to the topic's.
test('api_012 help a current pair is held to the English it replaces', () => {
  const { ui } = tree(
    { qaa: { alpha: { when: ['See a–b.example.com.', 'Qa b.example.com'] }, beta: { title: [`Drill${' '.repeat(100)}`, 'q'.repeat(80)] } } },
    [{ ...TOPICS[0], when: 'See a-b.example.com.' }, TOPICS[1]],
  );
  const r = run(ui);
  expect(fails(r).map((f) => (f as Finding & { check?: string }).check)).toEqual(['name', 'name', 'length']);
  expect(JSON.parse(r.help.qaa.json)).toEqual({});
});

test('api_012 help accepts an honest translation', () => {
  // A short English word takes a phrase (up to 60 characters more); an arrow may be typed `->`.
  expect(rules('beta', 'title', 'Qa exercice de bascule qui est long')).toEqual([]);
  expect(rules('beta', 'title', 'q'.repeat(65))).toEqual([]);
  expect(rules('beta', 'title', 'q'.repeat(66))).toEqual(['length']);
  const pass: [string, string][] = [
    ['Holds a name', 'Qa -> p. ex., i. e. et c.-à-d. 例如。然后'],
    ['Listens on [::]:53, e.g. at home', 'Qa [::]:53, p. ex. à la maison…Puis'],
    // Chinese punctuation after a name or a number is not part of a name.
    ['Send to TelltaleDNS at https://a.example on port 8443, then OPNsense.', '发送到 https://a.example。OPNsense：端口 8443。OPNsense'],
    ['Port 465, then Telegram; ads.example.com is blocked.', '端口465。Telegram；ads.example.com。然后被拦截。'],
    ['See telemetry.qlog and retention_days.', '查看telemetry.qlog和retention_days。'],
    ['Holds a name', 'Qa 2.4GHz'],
    ['Ask github.com now.', 'Qa github.com。Next'],
    // `::` inside a word is code, not the unspecified address.
    ['Note: std is used.', 'Qa : std::fs'],
  ];
  for (const [en, tx] of pass) expect(strictFailures(en, tx), tx).toEqual([]);
  // The same Chinese shape, as a help translation ships it.
  expect(rules('alpha', 'summary', '在端口53向192.168.1.2查询ads.example.com，使用`dig`。然后完成。')).toEqual([]);
});

test('api_012 help the added rules take linear time on any text', () => {
  const n = 200_000;
  const texts = ['a'.repeat(n), 'a.'.repeat(n / 2), `a${'.'.repeat(n)}b`, `a${'-'.repeat(n)}b.com`, 'x.yz '.repeat(n / 5), '例'.repeat(n), '例.'.repeat(n / 2), `例${'\u0301'.repeat(n)}`, ':'.repeat(n), 'a:'.repeat(n / 2), 'fe80::1 '.repeat(n / 8), 'G'.repeat(n), `G${'f:'.repeat(n / 2)}G`, '<'.repeat(n), '.'.repeat(n)];
  const start = performance.now();
  for (const tx of texts) strictFailures('Holds a.example at ::1', tx, { positions: false });
  expect(performance.now() - start).toBeLessThan(10_000);
});

test('api_012 help sync-help adds every field and keeps the older pair of a changed English', () => {
  const { ui, dir } = tree();
  help.syncHelp(ui, 'qaa');
  const first = read(dir);
  expect(Object.keys(first)).toEqual(['$comment', 'alpha', 'beta']);
  expect(Object.keys(first.alpha)).toEqual(['title', 'term', 'summary', 'caution']);
  expect(first.alpha.title).toEqual([english('alpha', 'title'), '']);
  expect(first.$comment).toContain('in the second place of each pair');
  expect(fails(run(ui))).toEqual([]);
  // A translator fills two fields; the English of one changes.
  const file = read(dir);
  file.alpha.title[1] = 'Qa-title';
  file.alpha.term[1] = 'Qa-term';
  writeFileSync(join(dir, 'qaa.json'), JSON.stringify(file));
  const change = (title: string, topics = TOPICS) => writeFileSync(join(dir, 'topics.json'), JSON.stringify({ topics: [{ ...topics[0], title }, ...topics.slice(1)] }));
  change('Find the server');
  help.syncHelp(ui, 'qaa');
  const second = read(dir);
  expect(second.alpha.title).toEqual(['Find the server', '', { oldEnglish: english('alpha', 'title'), oldTranslation: 'Qa-title' }]);
  expect(second.alpha.term).toEqual(['Resolver', 'Qa-term']);
  // Again: nothing changes.
  const text = readFileSync(join(dir, 'qaa.json'), 'utf8');
  help.syncHelp(ui, 'qaa');
  expect(readFileSync(join(dir, 'qaa.json'), 'utf8')).toBe(text);
  // The English changes again before the translator returns: the kept translation stays.
  change('Locate the server');
  help.syncHelp(ui, 'qaa');
  expect(read(dir).alpha.title).toEqual(['Locate the server', '', { oldEnglish: english('alpha', 'title'), oldTranslation: 'Qa-title' }]);
  expect(fails(run(ui))).toEqual([]);
  // A topic that is gone keeps its translation at the end, until `--prune`.
  writeFileSync(join(dir, 'topics.json'), JSON.stringify({ topics: [TOPICS[1]] }));
  help.syncHelp(ui, 'qaa');
  expect(Object.keys(read(dir))).toEqual(['$comment', 'beta', 'alpha']);
  expect(Object.keys(read(dir).alpha)).toEqual(['title', 'term']);
  help.syncHelp(ui, 'qaa', { prune: true });
  expect(Object.keys(read(dir))).toEqual(['$comment', 'beta']);
  // A language that is not in the manifest, and a file that cannot be read, are refused and left as they are.
  expect(() => help.syncHelp(ui, 'de')).toThrow(/manifest/);
  writeFileSync(join(dir, 'qaa.json'), '{ "beta": ');
  expect(() => help.syncHelp(ui, 'qaa')).toThrow(/line 1, column/);
  expect(readFileSync(join(dir, 'qaa.json'), 'utf8')).toBe('{ "beta": ');
});

test('api_012 help carry-help keeps the translation through an edit of the English', () => {
  const { ui, dir } = tree({ qaa: { alpha: { title: [english('alpha', 'title'), 'Qa-title'] } } }, [{ ...TOPICS[0], title: 'Reach the server.' }]);
  expect(help.carryHelp(ui, 'alpha', 'title', { from: 'Another English' })).toEqual([]);
  expect(help.carryHelp(ui, 'alpha', 'title', { from: english('alpha', 'title') })).toEqual([{ tag: 'qaa', was: english('alpha', 'title') }]);
  expect(read(dir).alpha.title).toEqual(['Reach the server.', 'Qa-title']);
  expect(JSON.parse(run(ui).help.qaa.json)).toEqual({ alpha: { title: 'Qa-title' } });
  expect(() => help.carryHelp(ui, 'alpha', 'docs')).toThrow(/alpha\.docs/);
});

test('api_012 help a file that cannot be read fails with its line and column', () => {
  const failed = (text: string) => {
    const r = run(tree({ qaa: text }).ui);
    expect(r.help.qaa.json).toBe('{}');
    return fails(r)[0] as Finding & { line?: number };
  };
  const syntax = failed('{\n  "alpha": {\n    "title": ["a" "b"]\n  }\n}\n');
  expect(syntax).toMatchObject({ rule: 'malformed', file: 'docs/help/qaa.json', line: 3 });
  expect(syntax.msg).toContain('(line 3, column 19)');
  const twice = failed('{\n  "::x": {},\n  "::x": {}\n}\n');
  expect(twice.msg).toBe('not acceptable JSON: a key appears twice (line 3, column 3)');
  expect(twice.values).toEqual(['::x']);
  for (const shape of ['[]', '{"alpha": []}', '{"alpha": {"title": "Qa"}}', '{"alpha": {"title": ["a"]}}', '{"alpha": {"title": ["a", "b", "c"]}}', '{"$comment": {}}'])
    expect(failed(shape).rule, shape).toBe('malformed');
  // Spacing and order are the translator's: no canonical form is asked for.
  expect(fails(run(tree({ qaa: '{"alpha":{"title":["Reach the server","Qa"]}}' }).ui))).toEqual([]);
});

test('api_012 help translations do not count in the completion of a language', () => {
  const without = run(tree().ui);
  const full = Object.fromEntries(TOPICS.map((t) => [t.id, Object.fromEntries(help.HELP_FIELDS.filter((f) => t[f]).map((f) => [f, [t[f], t[f]]]))]));
  const withHelp = run(tree({ qaa: full as File }).ui);
  expect(withHelp.shipped.qaa.percent).toBe(without.shipped.qaa.percent);
  expect(withHelp.findings.find((f) => f.rule === 'coverage')?.msg).toBe(without.findings.find((f) => f.rule === 'coverage')?.msg);
});

test('api_012 help a tree without docs/help passes, and a file of no language fails', () => {
  const { ui, dir } = tree();
  rmSync(dir, { recursive: true });
  expect(helpFindings(run(ui))).toEqual([]);
  const stray = run(tree({ de: {} }).ui);
  expect(fails(stray).map((f) => [f.rule, f.values])).toEqual([['stray', ['de.json']]]);
});

test('api_012 help the committed help translations pass, each a language of the manifest', () => {
  const dir = resolve(UI, '../docs/help');
  const manifest = JSON.parse(readFileSync(join(UI, 'src/locales/manifest.json'), 'utf8'));
  const files = readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'topics.json');
  for (const f of files) expect(Object.keys(manifest), f).toContain(f.replace(/\.json$/, ''));
  const r = run(UI);
  expect(helpFindings(r).filter((f) => f.level === 'fail')).toEqual([]);
  expect(Object.keys(r.help).sort()).toEqual(files.map((f) => f.replace(/\.json$/, '')).sort());
});
