#!/usr/bin/env node
/**
 * Test suite for langsys-skill.
 *
 * The load-bearing assertions are the NEGATIVE ones. A lint rule that only
 * proves it fires is half-tested — the failure mode that actually hurts is a
 * rule that flags correct code, because an agent acting on it rewrites working
 * code into the bug the rule exists to prevent.
 *
 * Run: node test/run.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, mkdtempSync, writeFileSync, mkdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { typeSurface } from '../src/bin/drift-guard.mjs';
import { composerInstalledVersions } from '../src/bin/lib/discover-skills.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/**
 * Every finding ast-grep reported, whatever it exited with.
 *
 * The previous version returned '' on a zero exit, which silently made the
 * helper blind to WARNING-severity rules: ast-grep exits 0 for those, so their
 * findings were discarded and a test asserting one fires could never pass. That
 * went unnoticed while every ast-grep rule happened to be an error — the gap
 * appeared the moment one was not, which is the worst time to discover that a
 * test helper cannot observe the thing under test.
 *
 * So: capture output on both paths and let each test say which severity it
 * expects. `sgErrors` is for the assertions that mean "nothing is WRONG here",
 * which must not be tripped by an advisory warning.
 */
const sg = (paths) => {
    try {
        return execFileSync('ast-grep', ['scan', '-c', join(root, 'src/lint/sgconfig.yml'), ...paths],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) ?? '';
    } catch (e) {
        return (e.stdout ?? '') + (e.stderr ?? '');
    }
};

/**
 * Only the ERROR-severity findings, for the "this code is correct" negatives.
 *
 * Keyed on the HEADER line, because that is the only line carrying the
 * severity: ast-grep prints `warning[rule]: …` once and then a dozen lines of
 * source context and note text. A per-line severity filter therefore kept the
 * body of every warning and compared non-empty against '', so it failed on
 * exactly the input it was written to tolerate.
 *
 * A warning is advisory by construction — `no-init-apiurl` cannot know which
 * core an app resolved, so it fires on correct code on purpose. These negatives
 * assert that nothing is WRONG, which is a claim about errors only.
 */
const sgErrors = (paths) => [...sg(paths).matchAll(/^error\[[^\]]+\]:.*$/gm)]
    .map((m) => m[0])
    .join('\n');
const markup = (paths) => {
    try {
        return execFileSync('node', [join(root, 'src/lint/markup-check.mjs'), ...paths],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
        return (e.stdout ?? '') + (e.stderr ?? '');
    }
};

const fixture = (name, content, ext) => {
    const dir = mkdtempSync(join(tmpdir(), 'langsys-test-'));
    const file = join(dir, `${name}${ext}`);
    writeFileSync(file, content);
    return { dir, file };
};

// ── Positives: rules must fire ───────────────────────────────────────────────

test('flags a template-literal phrase', () => {
    const { file } = fixture('a', 'const x = t(`Hello, ${name}!`);\n', '.ts');
    assert.match(sg([file]), /no-template-literal-phrase/);
});

test('flags a concatenated phrase', () => {
    const { file } = fixture('b', "const x = t('Hello, ' + name);\n", '.ts');
    assert.match(sg([file]), /no-concatenated-phrase/);
});

test('flags a dot-key phrase', () => {
    const { file } = fixture('c', "const x = t('home.welcome');\n", '.ts');
    assert.match(sg([file]), /no-dot-key-phrase/);
});

test('flags reversed arguments when the second holds a placeholder', () => {
    const { file } = fixture('d', "const x = t('UI', 'Hello, {name}!');\n", '.ts');
    assert.match(sg([file]), /reversed-t-arguments/);
});

test('flags reversed arguments when the second ends in terminal punctuation', () => {
    // Second tier: categories are labels and do not end in a full stop.
    const { file } = fixture('d2', `
t('UI', 'Save your work.');
t('Errors', 'Something went wrong!');
t('Help', 'Did you mean this?');
`, '.ts');
    const out = sg([file]);
    assert.equal((out.match(/reversed-t-arguments/g) ?? []).length, 3);
});

test('NEGATIVE: reversed-args guardrails hold', () => {
    // Each line here would fire under a looser rule. They are the reason the
    // punctuation tier is TERMINAL-only and excludes ':'.
    const { file } = fixture('d3', `
t('Save', 'UI');
t('Home', 'Main Menu');
t('Home', 'Home repairs');
t('Welcome back. Glad to see you.', 'Home');   // terminal punctuation in arg1 = correct order
t('Are you sure?', 'Dialogs');
t('Upgrade now', 'Release 1.2 notes');          // mid-string period in a category
t('Read more', 'Note:');                        // colon is a plausible label
t('Hello, {name}!', { name });                  // params object, not a category
`, '.ts');
    assert.equal(sgErrors([file]), '');
});

test("NEGATIVE: the skill's own documented t() samples stay clean", () => {
    // The docs contain ~50 t() examples. If a rule starts flagging the very
    // usage the skill teaches, that is a rule bug, and it fails here first.
    // The docs deliberately show anti-patterns, so harvest only the RECOMMENDED
    // form: the right-hand side of a "before → after" arrow, and any line not
    // marked as the bad example.
    //
    // migrate/ is EXCLUDED by design. Those tracks are built from before/after
    // pairs where the marker often sits on the preceding line ("// Before"), and
    // no line-level heuristic classifies that reliably. Rather than ship a
    // fragile filter that would either miss real regressions or fail on correct
    // docs, the invariant is scoped to where it holds cleanly.
    const samples = [];
    const walk = (d) => {
        for (const e of readdirSync(d, { withFileTypes: true })) {
            const p = join(d, e.name);
            if (e.name === 'migrate') continue;
            if (e.isDirectory()) { walk(p); continue; }
            if (!e.name.endsWith('.md')) continue;
            for (const raw of readFileSync(p, 'utf8').split('\n')) {
                const isBad = /❌|\bwrong\b|\/\/ *Before|^\s*\/\/ *v2/i.test(raw);
                // "before → after": keep only what comes after the arrow.
                const line = raw.includes('→') ? raw.slice(raw.indexOf('→') + 1) : raw;
                if (raw.includes('→') ? false : isBad) continue;
                const m = line.match(/^\s*(\$?t\(.*)$/);
                if (m) samples.push(m[1].replace(/\s*(\/\/|<!--).*$/, '').trim());
            }
        }
    };
    walk(join(root, 'src/skill'));
    if (samples.length === 0) return;
    const { file } = fixture('docs', samples.join('\n') + '\n', '.ts');
    assert.equal(sg([file]), '', 'the skill must not flag its own recommended usage');
});

test('flags init({ apiUrl })', () => {
    const { file } = fixture('e', "LangsysApp.init({ projectid: 'p', apiUrl: 'http://x' });\n", '.ts');
    assert.match(sg([file]), /no-init-apiurl/);
});

test('flags HTML markup inside a t() phrase', () => {
    const { file } = fixture('f', "const x = t('Based on <strong>5</strong> reviews');\n", '.ts');
    assert.match(sg([file]), /no-html-in-phrase/);
});

// ── Negatives: rules must NOT fire ───────────────────────────────────────────

test('NEGATIVE: literal phrase with params is clean', () => {
    const { file } = fixture('g', "const x = t('Hello, {name}!', 'Greetings', { name });\n", '.ts');
    assert.equal(sgErrors([file]), '');
});

test('NEGATIVE: the canonical t() nested inside JSX markup is clean', () => {
    // This exact shape ships in all three bindings' examples. A rule that flags
    // it would have an agent rewrite {name} to %name% INSIDE a JS string, where
    // nothing normalizes it — manufacturing the bug the rule exists to prevent.
    const { file } = fixture('h', `
export function C({ name, count }) {
  const t = useT();
  return <p>{t('Hello, {name}! You have {count} new messages.', 'Greetings', { name, count })}</p>;
}
`, '.tsx');
    assert.equal(sgErrors([file]), '');
});

test('NEGATIVE: a template literal outside a t() call is clean', () => {
    const { file } = fixture('i', 'const cls = `row-${n}`;\nconst x = t("Total", "Cart");\n', '.ts');
    assert.equal(sgErrors([file]), '');
});

test('NEGATIVE: correct argument order is clean', () => {
    const { file } = fixture('j', "const x = t('Hello, {name}!', 'UI', { name });\n", '.ts');
    assert.equal(sgErrors([file]), '');
});

test('NEGATIVE: a sentence containing a full stop is not a dot-key', () => {
    const { file } = fixture('k', "const x = t('Welcome back. Glad to see you.');\n", '.ts');
    assert.equal(sgErrors([file]), '');
});

/**
 * The SDKs' own example code, linted with the rules we ship to users.
 *
 * This is a drift check on code THIS repo does not own, so it is baselined
 * rather than asserted clean. Two reasons, and the first is the honest one:
 *
 *   - A finding here is a defect in another repo, on another release cadence.
 *     Failing this suite until someone else ships cannot be acted on from here,
 *     and a suite that is permanently red stops being read — taking the findings
 *     it was right about with it.
 *   - Deleting the check instead would lose a signal that has already paid for
 *     itself: the Vue entry below is a live `apiUrl` bug in Vue's own Nuxt
 *     example, found the first time this ran with the rule as a warning.
 *
 * So: anything NEW fails, and each known finding is recorded with where it was
 * reported. Remove an entry when the upstream fix ships — a baseline nobody
 * prunes becomes a list of things everyone has agreed to ignore.
 */
const KNOWN_UPSTREAM_LINT = [
    {
        rule: 'langsys-no-init-apiurl',
        where: 'langsys-js-vue/example/nuxt/server/plugins/langsys.ts',
        why: 'init({ apiUrl }) in a binding pinned to core ^0.6.5, where the field is silently '
           + 'dropped — so that example talks to production, not LANGSYS_API_URL. Reported to the '
           + 'Vue lane via the release-wave review.',
    },
    {
        rule: 'langsys-no-template-literal-phrase',
        where: 'langsys-js-react/example/Testbed.tsx',
        why: 'An E2E harness that deliberately mints a phrase per run, living under example/ '
           + 'where it reads as code to copy. The call is a true positive; the fix is to move '
           + 'the testbed out of example/. Reported to the React lane.',
    },
];

test('NEGATIVE: real SDK example code trips nothing new', () => {
    const targets = [
        join(root, '../langsys-js-react/example'),
        join(root, '../langsys-js-typescript/example'),
        join(root, '../langsys-js-vue/example'),
    ].filter(existsSync);
    if (targets.length === 0) return;   // siblings absent in CI

    const findings = [...sg(targets).matchAll(/^(?:error|warning)\[([^\]]+)\]/gm)].map((m) => m[1]);
    const unexplained = findings.filter((id) =>
        !KNOWN_UPSTREAM_LINT.some((k) => id.startsWith(k.rule)));

    assert.deepEqual([...new Set(unexplained)], [],
        'a published SDK example trips a rule that is not in KNOWN_UPSTREAM_LINT — either it is '
        + 'a new upstream defect to report, or our rule regressed');
});

test('flags an object or array as a params value', () => {
    // ParamPrimitive = string | number | Date | boolean. An object renders as
    // "[object Object]" — always broken at runtime, a build error since 0.5.0.
    const { file } = fixture('pv', `
export function C({ user, tags }: any) {
  return <>
    <Phrase params={{ user: { id: 1 } }}>Hi %user%</Phrase>
    <Translate params={{ tags: ['a','b'] }}>Tags %tags%</Translate>
  </>;
}
`, '.tsx');
    assert.equal((sg([file]).match(/no-object-param-value/g) ?? []).length, 2);
});

test('NEGATIVE: primitive params values are clean', () => {
    const { file } = fixture('pv2', `
export function C({ user, name, count, when }: any) {
  return <>
    <Phrase params={{ name, count }}>Hi %name%</Phrase>
    <Translate params={{ name: user.name, when }}>Hi %name%</Translate>
    <Phrase params={{ n: 5, ok: true, s: 'x' }}>%n%</Phrase>
  </>;
}
`, '.tsx');
    assert.equal(sgErrors([file]), '');
});

test('the ruleset loads without ANY ast-grep error', () => {
    // A rule ast-grep refuses makes it abort the WHOLE scan, so one bad rule
    // silently disables every other rule — and the CI lint step (`|| true`)
    // then reports the abort as clean.
    //
    // This guard used to match `Cannot parse rule` alone and therefore missed
    // `Duplicate rule id`, which is the same failure with different wording:
    // ids must be unique ACROSS FILES, and every JS/TS rule is emitted three
    // times. ast-grep <0.40 tolerated it; 0.45 does not. Matching the CLASS
    // rather than one message is the point — the next abort will be worded
    // differently again.
    // The assertion is deliberately not a list of failure messages — enumerating
    // them is what let `Duplicate rule id` through. On a file with NO findings
    // ast-grep prints nothing at all, so any output whatsoever means something
    // went wrong, whatever it decides to call it next release.
    //
    // Note the exit code is useless here: ast-grep exits 0 even when it aborts.
    const { file } = fixture('parse', 'const x = 1;\n', '.ts');
    const out = sg([file]).trim();
    assert.equal(out, '', `expected silence on a clean file, got: ${out.slice(0, 400)}`);
});

test('every rule id is unique across the generated files', () => {
    // Asserted on the FILES, independent of which ast-grep is installed. The
    // duplicate shipped because the only check ran through a CLI old enough to
    // tolerate it — a guard that depends on the tool it is guarding against.
    const dir = join(root, 'src/lint/rules');
    const ids = readdirSync(dir).filter((f) => f.endsWith('.yml')).map((f) => {
        const m = /^id:\s*"?([^"\n]+)"?/m.exec(readFileSync(join(dir, f), 'utf8'));
        assert.ok(m, `${f} has no id`);
        return m[1].trim();
    });
    const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
    assert.deepEqual([...new Set(dupes)], [],
        'ast-grep requires ids unique across files and aborts the entire scan on a collision');
    assert.ok(ids.length >= 22, `expected the full ruleset, saw ${ids.length}`);
});

// ── PHP catalog pollution ────────────────────────────────────────────────────

test('PHP: flags sprintf/vsprintf, concatenation and interpolation in the phrase', () => {
    const { file } = fixture('php1', `<?php
$client->translate(sprintf('Hello, %s!', $name));
$client->translate(vsprintf('Hi %s from %s', $args));
$client->translate('Hello, ' . $name . '!');
$client->translate("Hello, $name!");
$client->translateContentBlock('<p>Hi ' . $name . '</p>');
`, '.php');
    const out = sg([file]);
    assert.equal((out.match(/^error\[/gm) ?? []).length, 5, 'all five pollution forms must fire');
});

test('PHP: NEGATIVE — dynamic values outside the phrase position are correct', () => {
    // Only argument 1 is the phrase. $locale, $category, $contentBlockId and
    // $params are SUPPOSED to be dynamic — flagging them would fire on correct
    // code, and a rule that does that gets disabled and then catches nothing.
    const { file } = fixture('php2', `<?php
$client->translate('Hello, {name}!', null, null, null, ['name' => $name]);
$client->translate('Home');
$client->translate('Home', 'es-es', 'UI');
$client->translate("Plain double-quoted, no interpolation");
$client->translate('Home', $locale, $category);
$client->translate('Home', $locale, $cat, $blockId, ['n' => $count]);
$client->translate('Total: {n}', null, null, null, ['n' => sprintf('%d', $x)]);
$client->translate('Greeting', $this->getLocale(), "Cat$suffix");
$log = sprintf('user %s did %s', $name, $action);
`, '.php');
    assert.equal(sgErrors([file]), '');
});

test('PHP: catches every interpolation form, including deeply nested ones', () => {
    // stopBy: end is what reaches the variable inside {$o->m()} and {$c::$s}.
    const { file } = fixture('php3', `<?php
$c->translate("Hello, $name!");
$c->translate("obj {$o->p}");
$c->translate("call {$o->m()}");
$c->translate("arr $a[0]");
`, '.php');
    assert.equal((sg([file]).match(/^error\[/gm) ?? []).length, 4);
});

test('PHP: NEGATIVE — an ESCAPED dollar is a static string, not interpolation', () => {
    // \${amount} renders as the literal text ${amount}. This is the one case
    // where text matching and the AST genuinely disagree: the earlier regex
    // flagged it, because \$ followed by { looked like interpolation. A linter
    // that errors on a correct string is one people start bypassing.
    const { file } = fixture('php4', `<?php
$c->translate("Total \\\${amount} due");
$c->translate("plain double quoted");
$c->translate("esc \\n only");
$c->translate("");
$c->translate($phrase);
`, '.php');
    assert.equal(sgErrors([file]), '');
});

test('PHP: NEGATIVE — the real SDK source stays clean', () => {
    const sdk = join(root, '../langsys-php/src');
    if (!existsSync(sdk)) return;
    assert.equal(sg([sdk]), '', 'the PHP SDK source must not trip its own rules');
});

// ── Markup checker ───────────────────────────────────────────────────────────

test('markup: flags {name} inside <Translate>', () => {
    const { file } = fixture('m', `
<Translate category="D" params={{ name }}>
  <p>Welcome, {name}.</p>
</Translate>
`, '.svelte');
    assert.match(markup([file]), /markup-brace-placeholder/);
});

test('markup: NEGATIVE — %name% form is clean', () => {
    const { file } = fixture('n', `
<Translate category="D" params={{ name }}>
  <p>Welcome, %name%.</p>
</Translate>
`, '.svelte');
    assert.doesNotMatch(markup([file]), /markup-brace-placeholder/);
});

test('markup: NEGATIVE — braces inside a $t() string within markup are clean', () => {
    const { file } = fixture('o', `
<Translate category="Mixed">
  <p>{$t('Hello, {name}! You have {count} messages.', 'Greetings', { name, count })}</p>
</Translate>
`, '.svelte');
    assert.doesNotMatch(markup([file]), /markup-brace-placeholder/);
});

test('markup: flags a block element inside <Phrase>', () => {
    const { file } = fixture('p', '<Phrase category="X">\n  <p>Block</p>\n</Phrase>\n', '.svelte');
    assert.match(markup([file]), /phrase-contains-block/);
});

test('markup: errors when a placeholder and inline markup share a run', () => {
    // The precise pluralization break: count and noun land in different entries.
    const { file } = fixture('q', `
<Translate category="R" params={{ n }}>
  Based on %n% <strong>reviews</strong>
</Translate>
`, '.svelte');
    const out = markup([file]);
    assert.match(out, /translate-splits-sentence/);
    assert.match(out, /^error/m, 'placeholder + inline markup must be an error, not a warning');
});

test('markup: only warns for prose with inline markup and no placeholder', () => {
    // <Translate> around genuine prose is its documented purpose — a human decides.
    const { file } = fixture('r', `
<Translate category="Blog">
  <p>My content <strong>is the best</strong> when translated.</p>
</Translate>
`, '.svelte');
    const out = markup([file]);
    assert.match(out, /translate-splits-sentence/);
    assert.equal(/^error/m.test(out), false, 'no placeholder present — must warn, not error');
});

/**
 * Baselined for the same reason as KNOWN_UPSTREAM_LINT: these are defects in
 * repos this one does not own. Prune an entry when its fix ships.
 */
const KNOWN_UPSTREAM_MARKUP = [
    {
        rule: 'markup-mustache-placeholder',
        where: 'langsys-js-vue/example/App.vue, example/nuxt/app/pages/index.vue',
        why: '{{ user.firstName }} inside <Translate>. Vue interpolates before Langsys captures '
           + 'the text, so the registered phrase holds one specific user\'s name — a phrase per '
           + 'visitor, in shared state. Vue is on core 0.6.5 and has no build transform, so there '
           + 'is no version in which this is correct. Reported to the Vue lane.',
    },
    {
        rule: 'phrase-contains-block',
        where: 'langsys-js-svelte/src/routes/e2e/params/+page.svelte',
        why: 'A <p> inside <Phrase>, in an e2e fixture that appears to measure exactly that case. '
           + 'Left baselined rather than asserted: it is test input, not example code.',
    },
];

test('markup: NEGATIVE — real SDK examples produce nothing new', () => {
    const targets = [
        join(root, '../langsys-js-vue/example'),
        join(root, '../langsys-js-react/example'),
        join(root, '../langsys-js-svelte/src/routes'),
    ].filter(existsSync);
    if (targets.length === 0) return;

    const out = markup(targets);
    const ids = [...out.matchAll(/^error \[([^\]]+)\]/gm)].map((m) => m[1]);
    const unexplained = [...new Set(ids)].filter((id) =>
        !KNOWN_UPSTREAM_MARKUP.some((k) => k.rule === id));

    assert.deepEqual(unexplained, [],
        'a published SDK example produces a markup ERROR not in KNOWN_UPSTREAM_MARKUP — either a '
        + 'new upstream defect to report, or our check regressed');
});

test('markup: a Svelte project with langsysPreprocess() is not told its braces are wrong', () => {
    // The rule's verdict inverts under Svelte 4's build transform, and a linter
    // that errors on correct code gets bypassed — taking with it the cases where
    // the same braces ARE a silent defect.
    const dir = mkdtempSync(join(tmpdir(), 'langsys-xform-'));
    writeFileSync(join(dir, 'package.json'), '{"name":"x"}');
    writeFileSync(join(dir, 'A.svelte'),
        '<script>import {Translate} from "langsys-js-svelte";</script>\n'
        + '<Translate category="X"><p>Hello {name}</p></Translate>\n');

    const without = markup([dir]);
    assert.match(without, /1 error\(s\)/, 'no transform configured: braces are a silent defect');

    writeFileSync(join(dir, 'svelte.config.js'),
        "import { langsysPreprocess } from 'langsys-js-svelte/preprocess';\n"
        + 'export default { preprocess: [langsysPreprocess()] };\n');

    const withIt = markup([dir]);
    assert.match(withIt, /0 error\(s\)/, 'transform configured: must not error on correct code');
    assert.match(withIt, /langsysPreprocess/, 'and must say why it is advisory');

    rmSync(dir, { recursive: true, force: true });
});

// ── Installer ────────────────────────────────────────────────────────────────

test('every list of the rules every SDK shares says never to write a plural or a gender form', () => {
    const rule = /Never write a plural or a gender form/;
    for (const file of ['SKILL.md', 'choosing-sdks.md']) {
        assert.match(readFileSync(join(root, 'src/skill', file), 'utf8'), rule, `${file} must carry the rule`);
    }

    // Codex and Cursor get the installer's own copy of the rules; Gemini gets
    // SKILL.md under .agents/skills/langsys/SKILL.md.
    const dir = mkdtempSync(join(tmpdir(), 'langsys-rules-'));
    execFileSync('node', [join(root, 'src/bin/install.mjs'), `--dir=${dir}`, '--host=codex,gemini,cursor'], { encoding: 'utf8' });
    for (const file of ['AGENTS.md', '.agents/skills/langsys/SKILL.md', '.cursor/rules/langsys.mdc']) {
        assert.match(readFileSync(join(dir, file), 'utf8'), rule, `${file} must carry the rule`);
    }

    rmSync(dir, { recursive: true, force: true });
});

test('installer is idempotent and preserves user content', () => {
    const dir = mkdtempSync(join(tmpdir(), 'langsys-inst-'));
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, 'AGENTS.md'), '# Mine\n\nUser content.\n');

    const run = () => execFileSync('node',
        [join(root, 'src/bin/install.mjs'), `--dir=${dir}`, '--host=claude,codex'],
        { encoding: 'utf8' });

    run();
    const first = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
    const second = run();

    assert.match(first, /User content\./, 'existing content must survive');
    assert.equal((first.match(/langsys:skill:start/g) ?? []).length, 1);
    assert.match(second, /0 written/, 're-running an unchanged install must write nothing');
    assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), first, 're-run must be byte-identical');

    rmSync(dir, { recursive: true, force: true });
});

test('payload ships every documented track', () => {
    // The ENTRY skill: only what is true in every language, plus the pinned
    // guides for SDKs that do not yet ship a skill of their own. A track that
    // moved into its SDK's package must NOT be here — a stale copy of it would
    // outrank the real one, since this payload installs whether or not the SDK
    // skill does.
    const required = [
        'SKILL.md', 'preamble.md', 'choosing-sdks.md', 'sdk-versions.md',
        'projects-and-keys.md', 'two-languages.md', 'categories.md', 'mcp.md',
        'tools.md', 'verify.md',
        'pinned/README.md', 'pinned/react.md', 'pinned/vue.md',
        'pinned/ssr-nextjs.md', 'pinned/ssr-nuxt.md',
        'pinned/js-server.md', 'pinned/laravel.md',
        'pinned/core-0.6/choosing-primitives.md', 'pinned/core-0.6/invariants.md',
        'pinned/core-0.6/interpolation.md', 'pinned/core-0.6/init-config.md',
        'pinned/core-0.6/rendering-mode.md', 'pinned/core-0.6/verify.md',
        'pinned/core-0.6/troubleshooting.md',
        'pinned/migrate/_method.md', 'pinned/migrate/i18next.md',
        'pinned/migrate/react-intl.md', 'pinned/migrate/vue-i18n.md',
    ];
    const gone = [
        'integrate/svelte.md', 'integrate/php.md', 'integrate/vanilla-ts.md',
        'ssr/sveltekit.md', 'ssr/php.md', 'core/invariants.md', 'detect.md',
    ];
    for (const f of gone) {
        assert.ok(!existsSync(join(root, 'src/skill', f)),
            `${f} describes an SDK that now ships its own skill — it must not linger here`);
    }
    for (const f of required) {
        const p = join(root, 'src/skill', f);
        assert.ok(existsSync(p), `missing ${f}`);
        assert.ok(readFileSync(p, 'utf8').length > 400, `${f} looks like a stub`);
    }
});

test('SKILL.md stays inside its size budget', () => {
    // Claude loads this on every trigger; detail belongs in the payload.
    const lines = readFileSync(join(root, 'src/skill/SKILL.md'), 'utf8').split('\n').length;
    assert.ok(lines <= 200, `SKILL.md is ${lines} lines, budget is 200`);
});

test('every mention of apiUrl carries its correction', () => {
    // Guards against reintroducing the upstream README defect. Naming the bad
    // form is REQUIRED here — the tracks exist partly to correct it — so the
    // invariant is that the correction always travels with it, not that the
    // string is absent.
    // Still required, and now version-SCOPED rather than absolute. `apiUrl`
    // became a real init() field in core 0.7.0 — but the pinned guides describe
    // core 0.6.5, where it is silently dropped, so inside pinned/ the correction
    // must travel with every mention. The core>=0.7 story lives in the
    // langsys-typescript skill, in its own repo, and is not this payload's to
    // state.
    for (const f of ['pinned/vue.md', 'pinned/core-0.6/init-config.md']) {
        const txt = readFileSync(join(root, 'src/skill', f), 'utf8');
        if (!/apiUrl/.test(txt)) continue;
        assert.match(txt, /not a (real )?config field|does not exist|is NOT a config field/i,
            `${f} mentions apiUrl without stating it is not a config field at core 0.6.x`);
        assert.match(txt, /setBaseUrl/,
            `${f} must document setBaseUrl() as the working mechanism below 0.7`);
    }
    // And the lint rule must not call it an error, because it is correct on 0.7.
    const rule = readFileSync(join(root, 'src/lint/rules/no-init-apiurl.typescript.yml'), 'utf8');
    assert.match(rule, /^severity: warning$/m,
        'apiUrl is valid on core >= 0.7, so an error here fires on correct code');
    assert.match(rule, /0\.7/, 'the rule must name the version boundary it cannot see');
});

test('every track documents the two-mode detectPreferredLocale guard', () => {
    // The `|| 'en-US'` idiom is wrong in a way that survives testing, so any
    // track showing locale fallback must show the explicit guard instead.
    for (const f of ['pinned/vue.md', 'pinned/core-0.6/init-config.md', 'pinned/core-0.6/invariants.md']) {
        const txt = readFileSync(join(root, 'src/skill', f), 'utf8');
        if (!/detectPreferredLocale/.test(txt)) continue;
        assert.match(txt, /supported\.includes\(detected\)/,
            `${f} must show the explicit guard, not just || 'en-US'`);
    }
});

// ── langsys-scan ─────────────────────────────────────────────────────────────
//
// Scan's contract is the inverse of lint's: it runs on code that predates
// Langsys, so its dangerous failure is not a missed defect but a CONFIDENT
// WRONG NUMBER. Most of what follows is therefore negative — proving it does
// not invent sites — plus the two structural guarantees (no silent caps, and a
// non-zero exit reserved for "could not do the job").

const scan = (target, extra = []) => {
    const out = execFileSync('node', [join(root, 'src/bin/scan.mjs'), target, '--json', ...extra],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 });
    return JSON.parse(out);
};

/** Build a throwaway project with a package.json plus the given files. */
const project = (pkgDeps, files) => {
    const dir = mkdtempSync(join(tmpdir(), 'langsys-scan-'));
    writeFileSync(join(dir, 'package.json'),
        JSON.stringify({ name: 'fixture', dependencies: pkgDeps }, null, 2));
    for (const [name, content] of Object.entries(files)) {
        const p = join(dir, name);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, content);
    }
    return dir;
};

const kinds = (j) => j.totals.byKind;

test('scan routes React by the binding it will run: core 0.7 by default, the pinned tracks only below it', () => {
    // A fresh install gets langsys-js-react 0.7 on core 0.7, which the pinned
    // integrate/ guides and the migrate/ codemods (core 0.6 only) do not describe.
    // scan used to name those tracks for every React app, contradicting doctor.
    const scanTracks = (dir) => JSON.parse(execFileSync('node',
        [join(root, 'src/bin/scan.mjs'), dir, '--json'], { encoding: 'utf8' })).profile.tracks;
    const fresh = project({ react: '^18.0.0', next: '^14.0.0', 'react-i18next': '^14.0.0' }, {});
    const old = project({ react: '^18.0.0', next: '^14.0.0', 'react-i18next': '^14.0.0',
                          'langsys-js-react': '^0.6.7' }, {
        'node_modules/langsys-js-react/package.json': JSON.stringify({ name: 'langsys-js-react', version: '0.6.7' }),
    });
    const vue = project({ vue: '^3.4.0', 'vue-i18n': '^9.0.0', 'langsys-js-vue': '^0.3.0' }, {
        'node_modules/langsys-js-vue/package.json': JSON.stringify({ name: 'langsys-js-vue', version: '0.3.0' }),
    });
    try {
        const a = scanTracks(fresh);
        assert.ok(a.includes('langsys-typescript'), `fresh React must route to the core skill: ${a}`);
        assert.ok(a.includes('langsys-js-react README-SSR'), 'with the SSR README for Next.js');
        assert.ok(a.some((t) => /migration\.md/.test(t)), 'and the core skill\'s migration path');
        assert.ok(!a.some((t) => /^pinned\//.test(t)), `no core-0.6 track: ${a}`);

        const b = scanTracks(old);
        assert.ok(b.includes('pinned/react.md') && b.includes('pinned/migrate/i18next.md'),
            `React 0.6.7 keeps the pinned tracks: ${b}`);
        assert.ok(!b.includes('langsys-typescript'), 'and is never sent to the core 0.7 skill');

        const c = scanTracks(vue);
        assert.ok(c.includes('langsys-typescript') && !c.includes('pinned/migrate/vue-i18n.md'),
            `Vue 0.3.0 routes to the core skill: ${c}`);
    } finally {
        for (const d of [fresh, old, vue]) rmSync(d, { recursive: true, force: true });
    }
});

test('every guide scan names exists: a payload file, an installed skill, or a package README', () => {
    // scan kept naming integrate/svelte.md, integrate/php.md, ssr/sveltekit.md,
    // core/choosing-primitives.md and detect.md long after the payload dropped
    // them: Svelte, TypeScript and PHP guidance moved into each SDK's own skill.
    const SKILLS = new Set(['langsys-typescript', 'langsys-svelte', 'langsys-php']);
    // Files scan cites inside an SDK's skill, as published: langsys-js-typescript
    // 1.7.9 skill/ and langsys-js-svelte 4.2.1 skill/ (npm pack, 2026-12-12).
    const SKILL_FILES = { 'langsys-typescript': ['primitives.md', 'migration.md', 'server-rendering.md'],
                          'langsys-svelte': ['sveltekit.md'], 'langsys-php': [] };
    const PKGS = new Set(['langsys-js-react', 'langsys-js-vue', 'langsys-js-svelte', 'langsys-js-typescript']);
    const resolves = (track) => {
        const t = track.replace(/\s*\(.*\)$/, '');
        const [head, rest] = t.split(' ');
        if (SKILLS.has(head)) return !rest || SKILL_FILES[head].includes(rest);   // a skill, or a file in it
        if (PKGS.has(head) && /^README(-SSR)?$/.test(rest)) return true;
        if (head === 'the' && SKILLS.has(rest) ) return true;     // "the langsys-php skill"
        return existsSync(join(root, 'src/skill', t));
    };
    const fixtures = {
        'React fresh + Next + i18next': project({ react: '^18.0.0', next: '^14.0.0', 'react-i18next': '^14.0.0' }, {}),
        'React 0.6.7 + Next + react-intl': project({ react: '^18.0.0', next: '^14.0.0', 'react-intl': '^6.0.0', 'langsys-js-react': '^0.6.7' }, {}),
        'Vue 0.2.1 + Nuxt + vue-i18n': project({ vue: '^3.4.0', nuxt: '^3.0.0', 'vue-i18n': '^9.0.0', 'langsys-js-vue': '0.2.1' }, {}),
        'Vue 1.x + Nuxt': project({ vue: '^3.4.0', nuxt: '^3.0.0', 'langsys-js-vue': '^1.3.3' }, {}),
        'SvelteKit + svelte-i18n, prerendered': project({ svelte: '^5.0.0', '@sveltejs/kit': '^2.0.0', 'svelte-i18n': '^4.0.0', '@sveltejs/adapter-static': '^3.0.0' },
            { 'src/routes/+layout.ts': 'export const prerender = true;\n' }),
        'plain TypeScript': project({ typescript: '^5.0.0' }, {}),
        'Remix': project({ react: '^18.0.0', '@remix-run/react': '^2.0.0' }, {}),
        'Laravel + React': project({ react: '^18.2.0' }, { 'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }) }),
        'unknown React range': project({ react: '^18.0.0', next: '^14.0.0', 'langsys-js-react': 'workspace:*' }, {}),
        'Svelte 3.6.17 (core 0.6) + svelte-i18n': project({ svelte: '^4.0.0', 'svelte-i18n': '^4.0.0', 'langsys-js-svelte': '^3.6.17' }, {
            'node_modules/langsys-js-svelte/package.json': JSON.stringify({ name: 'langsys-js-svelte', version: '3.6.17' }) }),
        'plain TypeScript on core 0.6.5 + i18next': project({ i18next: '^23.0.0', 'langsys-js-typescript': '^0.6.5' }, {}),
    };
    const laravelOnly = mkdtempSync(join(tmpdir(), 'langsys-scan-'));
    writeFileSync(join(laravelOnly, 'composer.json'), JSON.stringify({ require: { 'laravel/framework': '^11.0' } }));
    fixtures['Laravel only'] = laravelOnly;
    // What `laravel new` ships: a package.json for Vite and axios, no UI framework.
    // A PHP app whose JavaScript translates with i18next does render in JS.
    fixtures['PHP + i18next frontend'] = project({ i18next: '^23.0.0', vite: '^5.0.0' }, {
        'composer.json': JSON.stringify({ require: { php: '^8.2' } }) });
    fixtures['Laravel + i18next frontend'] = project({ i18next: '^23.0.0', vite: '^5.0.0' }, {
        'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }) });
    fixtures['empty project'] = mkdtempSync(join(tmpdir(), 'langsys-scan-'));
    fixtures['Laravel stock (Vite package.json)'] = project({ vite: '^5.0.0', 'laravel-vite-plugin': '^1.0.0', axios: '^1.6.0' }, {
        'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }), 'lang/en/messages.php': "<?php return [];\n" });
    const phpOnly = mkdtempSync(join(tmpdir(), 'langsys-scan-'));
    writeFileSync(join(phpOnly, 'composer.json'), JSON.stringify({ require: { php: '^8.2' } }));
    fixtures['PHP only'] = phpOnly;
    try {
        for (const [label, dir] of Object.entries(fixtures)) {
            const run = (args) => execFileSync('node', [join(root, 'src/bin/scan.mjs'), dir, ...args],
                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
            const { tracks } = JSON.parse(run(['--json'])).profile;
            if (label !== 'empty project') assert.ok(tracks.length, `${label}: scan named no track`);
            for (const t of tracks) assert.ok(resolves(t), `${label}: track "${t}" names nothing that exists`);
            const text = run([]);
            // Each project reads only its own core's guidance (the core-0.6 fixtures
            // are labelled with their version), and an unknown core reads neither.
            const core06 = /0\.6\.7|0\.2\.1|core 0\.6/.test(label);
            if (core06 || /unknown/.test(label)) {
                assert.ok(!/langsys-typescript/.test(text), `${label}: the core 0.7/1.x skill named for a core it may not run:\n${text}`);
            }
            if (/unknown/.test(label)) assert.ok(!/pinned\/core-0\.6/.test(text), `${label}: guessed core 0.6`);
            if (/Laravel/.test(label)) assert.ok(!/langsys-php(?!-laravel)/.test(text), `${label}: Laravel sent to the langsys-php skill or package`);
            if (/Laravel (only|stock)/.test(label)) {
                assert.ok(!/langsys-typescript|langsys-js-/.test(text), `${label}: build tooling read as a JS SDK:\n${text}`);
                assert.match(text, /langsys\/langsys-php-laravel/, `${label}: recommends the Laravel package`);
            }
            if (label === 'empty project') assert.ok(!/langsys-typescript|pinned\//.test(text), `empty project: guessed a route:\n${text}`);
            if (/i18next frontend/.test(label)) {
                assert.ok(tracks.includes('langsys-typescript migration.md (legacyKeys)'), `${label}: JS strings move through the core skill: ${tracks}`);
            }
            // Laravel's own translation files keep the method guide (a separate decision).
            if (!core06 && !/Laravel/.test(label)) {
                assert.ok(!tracks.some((t) => t.startsWith('pinned/migrate/')), `${label}: a core 0.6 migration guide on a newer core: ${tracks}`);
            }
            // The prose names guides too: step 2, step 3, step 4, and the prerender note.
            const named = [...text.matchAll(/(?:Read|See|with) ((?:the )?[\w./-]+(?: [\w./-]+\.md)?)/g)].map((m) => m[1])
                .filter((n) => /\.md$|^langsys-|^the langsys-/.test(n));
            for (const n of named) assert.ok(resolves(n.replace(/ skill$/, '')), `${label}: scan's text names "${n}", which does not exist`);
            assert.ok(!/core\/|integrate\/|ssr\/|detect\.md/.test(text), `${label}: an old-layout path survives in the text`);
        }
    } finally {
        for (const d of Object.values(fixtures)) rmSync(d, { recursive: true, force: true });
    }
});

test('scan names a pinned guide only for the exact version it describes, and no skill a release lacks', () => {
    // pinned/react.md and pinned/vue.md describe exactly 0.6.7 and 0.2.1, yet any
    // core-0.6 React or Vue app got them. Svelte 4.0.0 and core 0.7.0 ship no
    // skill/, yet scan named langsys-svelte and langsys-typescript for them.
    const inst = (name, version) => ({ [`node_modules/${name}/package.json`]: JSON.stringify({ name, version }) });
    const R = 'langsys-js-react', V = 'langsys-js-vue', S = 'langsys-js-svelte', T = 'langsys-js-typescript';
    const cases = [
        // [label, deps, files, tracks must include, tracks must not include]
        ['React 0.6.3 installed', { react: '^18.0.0', [R]: '^0.6.3' }, inst(R, '0.6.3'), [`${R} README`], ['pinned/react.md']],
        ['React 0.6.3 exact pin', { react: '^18.0.0', [R]: '0.6.3' }, {}, [`${R} README`], ['pinned/react.md']],
        // A fresh install of ^0.6.3 takes 0.6.7, the last 0.6.x: the pinned guide is right.
        ['React ^0.6.3 not installed', { react: '^18.0.0', [R]: '^0.6.3' }, {}, ['pinned/react.md'], [`${R} README`]],
        ['React 0.6.7 installed', { react: '^18.0.0', [R]: '^0.6.3' }, inst(R, '0.6.7'), ['pinned/react.md'], [`${R} README`]],
        // The pinned SSR guides go with the same exact versions.
        ['React 0.6.3 + Next', { react: '^18.0.0', next: '^14.0.0', [R]: '0.6.3' }, {}, [`${R} README`], ['pinned/ssr-nextjs.md', 'pinned/react.md']],
        ['React 0.6.7 + Next', { react: '^18.0.0', next: '^14.0.0', [R]: '0.6.7' }, {}, ['pinned/react.md', 'pinned/ssr-nextjs.md'], [`${R} README`]],
        // Nuxt without `vue` declared reads as vanilla (a known detection gap); it keeps ssr-nuxt.md as before.
        ['Nuxt + Vue 0.2.1, no vue dep', { nuxt: '^3.0.0', [V]: '0.2.1' }, { ...inst(V, '0.2.1'), ...inst(T, '0.6.5') }, ['pinned/ssr-nuxt.md'], []],
        // The core-0.6 library guides are React or Vue mapping tables; others read the method.
        ['Svelte 3.6.17 + i18next', { svelte: '^4.0.0', [S]: '3.6.17', i18next: '^23.0.0' }, {}, ['pinned/migrate/_method.md'], ['pinned/migrate/i18next.md']],
        ['core 0.6.5 + i18next', { [T]: '0.6.5', i18next: '^23.0.0' }, {}, ['pinned/migrate/_method.md'], ['pinned/migrate/i18next.md']],
        ['React 0.6.7 + react-i18next', { react: '^18.0.0', [R]: '0.6.7', 'react-i18next': '^14.0.0' }, {}, ['pinned/migrate/i18next.md'], []],
        ['Vue 0.2.1 + vue-i18n', { vue: '^3.4.0', [V]: '0.2.1', 'vue-i18n': '^9.0.0' }, {}, ['pinned/migrate/vue-i18n.md'], []],
        ['Vue 0.2.0 + Nuxt', { vue: '^3.4.0', nuxt: '^3.0.0', [V]: '0.2.0' }, {}, [`${V} README`], ['pinned/ssr-nuxt.md', 'pinned/vue.md']],
        ['Vue 0.2.0 installed', { vue: '^3.4.0', [V]: '^0.2.0' }, inst(V, '0.2.0'), [`${V} README`], ['pinned/vue.md']],
        ['Vue ~0.2.0 not installed', { vue: '^3.4.0', [V]: '~0.2.0' }, {}, ['pinned/vue.md'], [`${V} README`]],
        ['Svelte 4.0.0 installed', { svelte: '^5.0.0', [S]: '^4.0.0' }, inst(S, '4.0.0'), ['langsys-typescript', `${S} README`], ['langsys-svelte']],
        ['Svelte ^4.0.0 not installed', { svelte: '^5.0.0', [S]: '^4.0.0' }, {}, ['langsys-svelte'], [`${S} README`]],
        ['core 0.7.0 exact pin', { [T]: '0.7.0' }, {}, [`${T} README`], ['langsys-typescript']],
        ['core 0.7.1 installed', { [T]: '^0.7.0' }, inst(T, '0.7.1'), ['langsys-typescript'], [`${T} README`]],
        // A binding installed while core 0.7.0 was newest keeps it: no core skill.
        ['Svelte 4.0.0 on core 0.7.0', { svelte: '^5.0.0', [S]: '^4.0.0' }, { ...inst(S, '4.0.0'), ...inst(T, '0.7.0') }, [`${S} README`, `${T} README`], ['langsys-typescript', 'langsys-svelte']],
        // React and Vue on core 0.7 declare ^0.7.4 or ^1.7.9: a direct pin or a
        // hoisted core 0.7.0 is not theirs, since npm nests the core they need.
        ['React 1.x beside a pinned core 0.7.0', { react: '^18.0.0', [R]: '^1.7.1', [T]: '0.7.0' }, {}, ['langsys-typescript'], [`${T} README`]],
        // A git dependency names no version: still unknown.
        ['React from git', { react: '^18.0.0', [R]: 'github:langsys/langsys-js-react' }, {},
            [`sdk-versions.md (check which ${R} is installed)`], ['langsys-typescript']],
        // A parent workspace's lock hoists another app's React 1.7.1; this app's
        // range routes it, since lockfiles are not read (a7be488 did the same).
        ['React ^0.6.3 under a workspace lock', { react: '^18.0.0', [R]: '^0.6.3' },
            { 'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { [`node_modules/${R}`]: { version: '1.7.1' } } }) },
            ['pinned/react.md'], ['langsys-typescript']],
        // A bare minor range installs the newest 0.6.x, which is the pin.
        ['React bare 0.6 not installed', { react: '^18.0.0', [R]: '0.6' }, {}, ['pinned/react.md'], [`${R} README`]],
    ];
    const dirs = [];
    try {
        for (const [label, deps, files, want, never] of cases) {
            const dir = project(deps, files);
            dirs.push(dir);
            const scan = (args) => execFileSync('node', [join(root, 'src/bin/scan.mjs'), dir, ...args], { encoding: 'utf8' });
            const { tracks } = JSON.parse(scan(['--json'])).profile;
            for (const t of want) assert.ok(tracks.includes(t), `${label}: expected "${t}" in ${JSON.stringify(tracks)}`);
            for (const t of never) assert.ok(!tracks.includes(t), `${label}: "${t}" should not be named: ${JSON.stringify(tracks)}`);
            const text = scan([]);
            if (label.startsWith('Svelte 4.0.0')) assert.ok(!/langsys-svelte/.test(text), `${label}: a skill 4.0.0 lacks is named:\n${text}`);
            if (want.includes(`${T} README`)) assert.ok(!/langsys-typescript/.test(text), `${label}: a skill 0.7.0 lacks is named:\n${text}`);
        }
        // A workspace: the root's nested core 0.7.0 belongs to another copy of Svelte;
        // the app's own Svelte 4.0.0 resolves the app's core 0.7.8.
        const ws = project({ svelte: '^5.0.0' }, {
            [`node_modules/${S}/package.json`]: JSON.stringify({ name: S, version: '4.0.0' }),
            [`node_modules/${S}/node_modules/${T}/package.json`]: JSON.stringify({ name: T, version: '0.7.0' }),
            'app/package.json': JSON.stringify({ dependencies: { svelte: '^5.0.0', [S]: '4.0.0' } }),
            [`app/node_modules/${S}/package.json`]: JSON.stringify({ name: S, version: '4.0.0' }),
            [`app/node_modules/${T}/package.json`]: JSON.stringify({ name: T, version: '0.7.8' }) });
        dirs.push(ws);
        const wsTracks = JSON.parse(execFileSync('node', [join(root, 'src/bin/scan.mjs'), join(ws, 'app'), '--json'], { encoding: 'utf8' })).profile.tracks;
        assert.ok(wsTracks.includes('langsys-typescript') && !wsTracks.includes(`${T} README`), `workspace: read a parent's nested core: ${wsTracks}`);
        // pnpm: node_modules/<binding> is a symlink into .pnpm, where the core it
        // resolves sits beside it, not in the root node_modules.
        const pn = project({ svelte: '^5.0.0', [S]: '4.0.0' }, {
            [`node_modules/.pnpm/${S}@4.0.0/node_modules/${S}/package.json`]: JSON.stringify({ name: S, version: '4.0.0' }),
            [`node_modules/.pnpm/${S}@4.0.0/node_modules/${T}/package.json`]: JSON.stringify({ name: T, version: '0.7.0' }) });
        dirs.push(pn);
        symlinkSync(join(pn, `node_modules/.pnpm/${S}@4.0.0/node_modules/${S}`), join(pn, 'node_modules', S), 'dir');
        const pnTracks = JSON.parse(execFileSync('node', [join(root, 'src/bin/scan.mjs'), pn, '--json'], { encoding: 'utf8' })).profile.tracks;
        assert.ok(pnTracks.includes(`${T} README`) && !pnTracks.includes('langsys-typescript'), `pnpm: missed Svelte 4.0.0's core 0.7.0: ${pnTracks}`);
    } finally {
        for (const d of dirs) rmSync(d, { recursive: true, force: true });
    }
});

test('doctor and scan agree that a stock Laravel package.json is not a JS SDK', () => {
    // scan learned the build-tooling rule first; doctor kept telling the same
    // project to install langsys-js-typescript. They share lib/js-framework.mjs now.
    const dir = project({ vite: '^5.0.0', 'laravel-vite-plugin': '^1.0.0', axios: '^1.6.0' }, {
        'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
        // What the PHP SDK reads: getenv('LANGSYS_PROJECT_ID'), no prefix.
        '.env': 'LANGSYS_PROJECT_ID=abc\nLANGSYS_API_KEY=def\n' });
    const home = mkdtempSync(join(tmpdir(), 'langsys-home-'));
    try {
        let out;
        try {
            out = execFileSync('node', [join(root, 'src/bin/doctor.mjs'), dir],
                { encoding: 'utf8', env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) { out = String(e.stdout); }
        assert.ok(!/langsys-js-typescript/.test(out), `doctor sends a stock Laravel app to the JS SDK:\n${out}`);
        assert.ok(!/client-visible prefix|VITE_/.test(out), `doctor demands a VITE_ prefix the PHP SDK never reads:\n${out}`);
        const scanned = JSON.parse(execFileSync('node', [join(root, 'src/bin/scan.mjs'), dir, '--json'], { encoding: 'utf8' }));
        assert.equal(scanned.profile.framework, null);
        assert.deepEqual(scanned.profile.envPrefixes, [], 'scan names no client prefix for a PHP app');
        // The text says so too, and does not send the agent looking for build-time injection.
        const text = execFileSync('node', [join(root, 'src/bin/scan.mjs'), dir], { encoding: 'utf8' });
        assert.match(text, /Env prefix:\s+none — PHP reads LANGSYS_\* server-side/);
        assert.ok(!/injected at build time|No recognised bundler/.test(text), `scan's text misreads a PHP app:\n${text}`);
        // NEGATIVE: with i18next in it, JavaScript renders text, in both tools.
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'f', dependencies: { vite: '^5.0.0', i18next: '^23.0.0' } }));
        let out2;
        try {
            out2 = execFileSync('node', [join(root, 'src/bin/doctor.mjs'), dir],
                { encoding: 'utf8', env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) { out2 = String(e.stdout); }
        assert.match(out2, /Expected for this project: langsys-js-typescript/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
    }
});

test('a PHP project with no package.json reads n/a, and Laravel + Inertia does not fail the PHP SDK\'s names', () => {
    const php = mkdtempSync(join(tmpdir(), 'langsys-scan-'));
    writeFileSync(join(php, 'composer.json'), JSON.stringify({ require: { php: '^8.2' } }));
    const inertia = project({ react: '^18.2.0', '@inertiajs/react': '^1.0.0', vite: '^5.0.0' }, {
        'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0', 'langsys/langsys-php': '^2.3' } }),
        '.env': 'LANGSYS_PROJECT_ID=abc\nLANGSYS_API_KEY=def\n' });
    const home = mkdtempSync(join(tmpdir(), 'langsys-home-'));
    try {
        const j = JSON.parse(execFileSync('node', [join(root, 'src/bin/scan.mjs'), php, '--json'], { encoding: 'utf8' }));
        assert.equal(j.profile.envPrefixes, null, 'no package.json is still null in the JSON');
        assert.match(execFileSync('node', [join(root, 'src/bin/scan.mjs'), php], { encoding: 'utf8' }), /Env prefix:\s+n\/a \(no package\.json\)/);
        // Two SDKs: the PHP side reads LANGSYS_* unprefixed, so it is not an error.
        let out;
        try {
            out = execFileSync('node', [join(root, 'src/bin/doctor.mjs'), inertia],
                { encoding: 'utf8', env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) { out = String(e.stdout); }
        assert.ok(!/client-visible prefix/.test(out), `the PHP SDK's own names flagged as a client mistake:\n${out}`);
    } finally {
        for (const d of [php, inertia, home]) rmSync(d, { recursive: true, force: true });
    }
});

test('doctor checks the names the PHP SDK reads: unprefixed LANGSYS_PROJECT_ID and LANGSYS_API_KEY', () => {
    // Dropping the client-prefix check for PHP apps left nothing checking what
    // getenv() reads: an .env holding only VITE_LANGSYS_* passed with 0 errors.
    const home = mkdtempSync(join(tmpdir(), 'langsys-home-'));
    const run = (dir) => {
        try {
            return execFileSync('node', [join(root, 'src/bin/doctor.mjs'), dir],
                { encoding: 'utf8', env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) { return String(e.stdout); }
    };
    const composer = JSON.stringify({ require: { 'laravel/framework': '^11.0', 'langsys/langsys-php': '^2.3' } });
    const phpOnly = project({ vite: '^5.0.0', axios: '^1.6.0' }, {
        'composer.json': composer, '.env': 'VITE_LANGSYS_PROJECT_ID=a\nVITE_LANGSYS_API_KEY=b\n' });
    const inertia = project({ react: '^18.2.0', '@inertiajs/react': '^1.0.0', vite: '^5.0.0' }, {
        'composer.json': composer, '.env': 'VITE_LANGSYS_PROJECT_ID=a\nVITE_LANGSYS_API_KEY=b\n' });
    const right = project({ vite: '^5.0.0' }, {
        'composer.json': composer, '.env': 'LANGSYS_PROJECT_ID=a\nLANGSYS_API_KEY=b\n' });
    try {
        const a = run(phpOnly);
        assert.match(a, /✗[^\n]*The PHP SDK reads LANGSYS_PROJECT_ID and LANGSYS_API_KEY/, `PHP-only: missing names are an error:\n${a}`);
        assert.match(a, /client prefix in a PHP app: VITE_LANGSYS_PROJECT_ID/, 'and the prefixed copies are flagged');
        const b = run(inertia);
        assert.match(b, /✗[^\n]*The PHP SDK reads LANGSYS_PROJECT_ID/, `two SDKs: the PHP half still needs its names:\n${b}`);
        assert.ok(!/client prefix in a PHP app/.test(b), 'prefixed copies are right for the JS half');
        // Both copies, as the message asks: clean, no loop between the two checks.
        writeFileSync(join(inertia, '.env'), 'LANGSYS_PROJECT_ID=a\nLANGSYS_API_KEY=b\nVITE_LANGSYS_PROJECT_ID=a\nVITE_LANGSYS_API_KEY=b\n');
        const both = run(inertia);
        assert.ok(!/The PHP SDK reads|client-visible prefix|client prefix in a PHP app/.test(both), `both copies must be clean:\n${both}`);
        // A composer.json that never uses the PHP SDK draws no PHP check.
        const jsOnly = project({ react: '^18.2.0', '@inertiajs/react': '^1.0.0', vite: '^5.0.0' }, {
            'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
            '.env': 'VITE_LANGSYS_PROJECT_ID=a\nVITE_LANGSYS_API_KEY=b\n' });
        const j = run(jsOnly);
        rmSync(jsOnly, { recursive: true, force: true });
        assert.ok(!/The PHP SDK reads/.test(j), `no PHP SDK, no PHP env check:\n${j}`);
        // .env.local is a JS convention; PHP loads .env.
        const local = project({ vite: '^5.0.0' }, { 'composer.json': composer, '.env.local': 'LANGSYS_PROJECT_ID=a\nLANGSYS_API_KEY=b\n' });
        const l = run(local);
        rmSync(local, { recursive: true, force: true });
        assert.match(l, /✗[^\n]*The PHP SDK reads/, `names only in .env.local are not loaded by PHP:\n${l}`);
        // No .env at all is the worst case, not a pass.
        const none = project({ vite: '^5.0.0' }, { 'composer.json': composer });
        const n = run(none);
        rmSync(none, { recursive: true, force: true });
        assert.match(n, /✗[^\n]*The PHP SDK reads LANGSYS_PROJECT_ID and LANGSYS_API_KEY/, `no .env must be an error:\n${n}`);
        // `export NAME=` is valid .env syntax.
        const exp = project({ vite: '^5.0.0' }, { 'composer.json': composer, '.env': 'export LANGSYS_PROJECT_ID=a\nexport LANGSYS_API_KEY=b\n' });
        const e = run(exp);
        rmSync(exp, { recursive: true, force: true });
        assert.ok(!/The PHP SDK reads|No LANGSYS_\* variables/.test(e), `export lines are read:\n${e}`);
        // A leftover vite.config with no package.json is no JS client.
        const stray = mkdtempSync(join(tmpdir(), 'langsys-scan-'));
        writeFileSync(join(stray, 'composer.json'), composer);
        writeFileSync(join(stray, 'vite.config.js'), 'export default {};\n');
        writeFileSync(join(stray, '.env'), 'LANGSYS_PROJECT_ID=a\nLANGSYS_API_KEY=b\nLANGSYS_WRITE_KEY=c\n');
        const v = run(stray);
        rmSync(stray, { recursive: true, force: true });
        assert.ok(!/client-visible prefix|Bundler: Vite/.test(v), `no package.json, no Vite client:\n${v}`);
        // scan agrees: no package.json reads n/a, not VITE_.
        const stray2 = mkdtempSync(join(tmpdir(), 'langsys-scan-'));
        writeFileSync(join(stray2, 'composer.json'), composer);
        writeFileSync(join(stray2, 'vite.config.js'), 'export default {};\n');
        const sj = JSON.parse(execFileSync('node', [join(root, 'src/bin/scan.mjs'), stray2, '--json'], { encoding: 'utf8' }));
        rmSync(stray2, { recursive: true, force: true });
        assert.equal(sj.profile.envPrefixes, null, 'scan: a leftover vite.config is not a Vite client');
        // Two SDKs with only the PHP pair: the JavaScript half is told it has nothing.
        const phpPairOnly = project({ svelte: '^5.0.0', '@sveltejs/kit': '^2.0.0', 'langsys-js-svelte': '^4.2.1' }, {
            'composer.json': composer, '.env': 'LANGSYS_PROJECT_ID=a\nLANGSYS_API_KEY=b\n' });
        const pp = run(phpPairOnly);
        rmSync(phpPairOnly, { recursive: true, force: true });
        assert.match(pp, /No LANGSYS_\* variables for the JavaScript half/, `the client half reads nothing:\n${pp}`);
        // NEGATIVE: the correct PHP setup draws none of it.
        const c = run(right);
        assert.ok(!/The PHP SDK reads|client prefix in a PHP app|client-visible prefix/.test(c), `a correct PHP .env is clean:\n${c}`);
    } finally {
        for (const d of [phpOnly, inertia, right, home]) rmSync(d, { recursive: true, force: true });
    }
});

test('scan routes the 1.x bindings like 0.7: installed, declared, and Vue 1.x', () => {
    // The 2026-12-12 renumbering made React 1.7.1 and Vue 1.3.3. A check written
    // as "minor below 7" would send major 1 to the core-0.6 tracks.
    const scanTracks = (dir) => JSON.parse(execFileSync('node',
        [join(root, 'src/bin/scan.mjs'), dir, '--json'], { encoding: 'utf8' })).profile.tracks;
    const installed = project({ react: '^18.0.0', 'langsys-js-react': '^1.7.1' }, {
        'node_modules/langsys-js-react/package.json': JSON.stringify({ name: 'langsys-js-react', version: '1.7.1' }),
    });
    const declared = project({ vue: '^3.4.0', 'vue-i18n': '^9.0.0', 'langsys-js-vue': '^1.3.3' }, {});
    try {
        const a = scanTracks(installed);
        assert.ok(a.includes('langsys-typescript'), `React 1.7.1 routes to the core skill: ${a}`);
        assert.ok(!a.some((t) => /^pinned\//.test(t)), `no core-0.6 track: ${a}`);
        const b = scanTracks(declared);
        assert.ok(b.includes('langsys-typescript') && !b.includes('pinned/migrate/vue-i18n.md'),
            `a declared Vue ^1.3.3 routes to the core skill: ${b}`);
    } finally {
        for (const d of [installed, declared]) rmSync(d, { recursive: true, force: true });
    }
});

test('scan: a declared, hoisted or PHP-paired React binding keeps the route its core needs', () => {
    // Found in review of the first fix: it decided from <app>/node_modules alone,
    // so a declared ^0.6.7 not yet installed, or one hoisted to a workspace root,
    // read as a fresh 0.7 install; and it rebuilt the whole track list, dropping
    // the PHP side of a Laravel + React project and adding a JS SSR README there.
    const scanTracks = (dir) => JSON.parse(execFileSync('node',
        [join(root, 'src/bin/scan.mjs'), dir, '--json'], { encoding: 'utf8' })).profile.tracks;
    const declared = project({ react: '^18.0.0', 'langsys-js-react': '^0.6.7', 'react-i18next': '^14.0.0' }, {});
    const mono = project({}, {
        'node_modules/langsys-js-react/package.json': JSON.stringify({ name: 'langsys-js-react', version: '0.6.7' }),
        'apps/web/package.json': JSON.stringify({ name: 'web', dependencies: { react: '^18.0.0', 'langsys-js-react': '^0.6.7' } }),
    });
    const laravel = project({ react: '^18.2.0', '@inertiajs/react': '^1.0.0' }, {
        'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
        'lang/en/messages.php': "<?php return ['welcome' => 'Welcome'];\n",
    });
    const unknown = project({ react: '^18.0.0', next: '^14.0.0', 'langsys-js-react': 'workspace:*' }, {});
    try {
        const a = scanTracks(declared);
        assert.ok(a.includes('pinned/react.md') && a.includes('pinned/migrate/i18next.md') && !a.includes('langsys-typescript'),
            `a declared ^0.6.7 is core 0.6 before install: ${a}`);

        const b = scanTracks(join(mono, 'apps/web'));
        assert.ok(b.includes('pinned/react.md') && !b.includes('langsys-typescript'),
            `a binding hoisted to the workspace root is found: ${b}`);

        const c = scanTracks(laravel);
        assert.ok(c.includes('langsys-typescript'), `the React half is on core 0.7: ${c}`);
        assert.ok(c.includes('pinned/laravel.md'), `the Laravel half keeps its pinned guide: ${c}`);
        assert.ok(c.includes('pinned/migrate/_method.md'), 'the Laravel translation files keep their migration track');
        assert.ok(!c.some((t) => /README-SSR/.test(t)), 'a PHP server render is not the JS SSR README');

        const d = scanTracks(unknown);
        assert.ok(d.some((t) => /^sdk-versions\.md/.test(t)), `an unreadable range asks for a check: ${d}`);
        assert.ok(!d.includes('langsys-typescript') && !d.includes('pinned/react.md') && !d.includes('pinned/ssr-nextjs.md'),
            `and guesses neither core: ${d}`);

        // A lower bound installs the newest it admits, so its first number is not the version.
        writeFileSync(join(unknown, 'package.json'), JSON.stringify({ name: 'fixture',
            dependencies: { react: '^18.0.0', 'langsys-js-react': '>=0.6.7' } }));
        const e = scanTracks(unknown);
        assert.ok(!e.includes('integrate/react.md'), `>=0.6.7 is not read as core 0.6: ${e}`);
    } finally {
        for (const x of [declared, mono, laravel, unknown]) rmSync(x, { recursive: true, force: true });
    }
});
const sitesOf = (j, kind) => j.sites.filter((s) => s.kind === kind);

test('scan: a plain markup string is t(), not a component', () => {
    const dir = project({ react: '18.2.0' }, {
        'src/A.tsx': 'export const A = () => <h2>Product details</h2>;\n',
    });
    const j = scan(dir);
    assert.equal(kinds(j)['t()'], 1);
    assert.equal(kinds(j).Phrase, 0);
    assert.equal(sitesOf(j, 't()')[0].sample, 'Product details');
});

test('scan: a sentence carrying inline markup is <Phrase>, never <Translate>', () => {
    // The decision the whole skill exists for. <Translate> here would split the
    // run at the <em> boundary and register three fragments.
    const dir = project({ react: '18.2.0' }, {
        'src/A.tsx': 'export const A = () => <p>Read the <em>full</em> guide</p>;\n',
    });
    const j = scan(dir);
    assert.equal(kinds(j).Phrase, 1);
    assert.equal(kinds(j)['t()'], 0);
    assert.equal(kinds(j).Translate, 0);
    assert.match(sitesOf(j, 'Phrase')[0].sample, /Read the full guide/);
});

test('scan: a placeholder beside inline markup escalates to the human bucket', () => {
    // A count and the noun it inflects in one run. This is the site that breaks
    // Russian/Arabic/Polish, and it must never be filed as mechanical work.
    const dir = project({ react: '18.2.0' }, {
        'src/A.tsx': 'export const A = () => <p>Based on {n} <strong>reviews</strong></p>;\n',
    });
    const j = scan(dir);
    assert.equal(kinds(j).Phrase, 1);
    assert.equal(sitesOf(j, 'Phrase')[0].bucket, 'human');
    assert.ok(j.hazards.some((h) => h.rule === 'brace-placeholder-in-markup'));
});

test('scan: a container of block children is a <Translate> candidate', () => {
    const dir = project({ react: '18.2.0' }, {
        'src/A.tsx': 'export const A = () => <section><p>One thing.</p><p>Another thing.</p></section>;\n',
    });
    const j = scan(dir);
    assert.equal(kinds(j).Translate, 1);
    assert.equal(kinds(j)['t()'], 2, 'the t() sites beneath must still be reported — they overlap, they do not merge');
});

test('NEGATIVE: scan does not read a TypeScript generic as markup', () => {
    // `useQuery<Row>(…)` tokenizes as an open tag that never closes. Before the
    // closed-element gate, everything after it was swallowed into a phantom
    // element and the file's real markup vanished from the totals — a scan that
    // reported ZERO sites for a file full of them.
    const dir = project({ react: '18.2.0' }, {
        'src/A.tsx': `
import { useQuery } from './q';
export function A() {
  const rows = useQuery<Row>('x');
  const m = new Map<string, number>();
  return <p>Visible text here</p>;
}
`,
    });
    const j = scan(dir);
    assert.equal(kinds(j)['t()'], 1);
    assert.equal(j.totals.sites, 1, `phantom sites: ${JSON.stringify(j.sites)}`);
});

test('NEGATIVE: scan does not count code as prose', () => {
    // Imports, type declarations and the function body all sit at the markup
    // root of a .tsx file. Counting root text made an import block a t() site.
    const dir = project({ react: '18.2.0' }, {
        'src/A.ts': `
export const API = "/api/v1/users";
const cls = "flex items-center gap-2";
const msg = "this looks like prose but nothing says it is user-visible";
`,
    });
    const j = scan(dir);
    assert.equal(j.totals.sites, 0);
    assert.ok(j.notExamined.declaredBlindSpots.some((b) => /Bare string literals/.test(b)),
        'the omission must be DECLARED, not silent');
});

test('NEGATIVE: scan does not treat a t() call inside markup as markup text', () => {
    // `{t('Welcome back')}` is already correct. Counting it as a conversion site
    // would send an agent to "fix" working code.
    const dir = project({ 'langsys-js-react': '0.4.3', react: '18.2.0' }, {
        'src/A.tsx': "export const A = () => <span>{t('Welcome back', 'UI')}</span>;\n",
    });
    const j = scan(dir);
    assert.equal(kinds(j)['t()'], 0);
    assert.equal(j.migrated.calls, 1);
    assert.equal(j.hazards.length, 0);
});

test('NEGATIVE: scan does not count a dynamic attribute binding', () => {
    // :placeholder="x" and title={x} are expressions, not literals. Only static
    // values are conversion sites.
    const dir = project({ vue: '3.4.0' }, {
        'src/A.vue': `<template>
  <input :placeholder="ph" title="Filter results" />
</template>
`,
    });
    const j = scan(dir);
    assert.equal(kinds(j).attribute, 1);
    assert.match(sitesOf(j, 'attribute')[0].sample, /Filter results/);
});

test('scan: an already-converted component counts as migrated, not as work', () => {
    const dir = project({ 'langsys-js-svelte': '3.5.0', svelte: '5.0.0' }, {
        'src/A.svelte': `<Phrase category="Cart" params={{ count }}>
  You have %count% <strong>items</strong>
</Phrase>
<h1>Dashboard</h1>
`,
    });
    const j = scan(dir);
    assert.equal(j.migrated.components, 1);
    assert.equal(kinds(j).Phrase, 0, 'a converted <Phrase> is not an outstanding site');
    assert.equal(kinds(j)['t()'], 1);
});

test('scan: a namespaced key is human work, because the source text is elsewhere', () => {
    // Langsys keys on the phrase, so 'home.welcome' cannot be converted without
    // the base-locale catalog. Filing this as mechanical invites an agent to
    // invent the English.
    const dir = project({ i18next: '23.0.0' }, {
        'src/A.ts': "export const x = t('home.welcome');\n",
    });
    const j = scan(dir);
    assert.equal(kinds(j).call, 1);
    assert.equal(j.sites[0].bucket, 'human');
    assert.match(j.sites[0].note, /base-locale catalog/);
});

test('scan: t()-shaped calls with no declared i18n library are unattributed', () => {
    // A bare t( means "migrate this" under i18next, "already done" under
    // Langsys, and nothing knowable under neither. Folding the third case into
    // either count is a confident wrong number.
    const dir = project({ react: '18.2.0' }, {
        'src/A.ts': "export const x = t('Save');\n",
    });
    const j = scan(dir);
    assert.equal(j.totals.byBucket.unattributed, 1);
    assert.equal(j.totals.byBucket.mechanical, 0);
});

test('scan: a pre-formatted phrase is a hazard AND human work', () => {
    const dir = project({ i18next: '23.0.0' }, {
        'src/A.ts': 'export const x = t(`Hello, ${name}!`);\n',
    });
    const j = scan(dir);
    assert.ok(j.hazards.some((h) => h.rule === 'preformatted-phrase'));
    assert.equal(j.sites[0].bucket, 'human');
});

test('scan reports zero as zero, and still declares what it did not examine', () => {
    // The vacuous-pass shape: a clean report is only meaningful alongside the
    // skip list. This is the same guarantee changelog-coverage enforces.
    const dir = project({ react: '18.2.0' }, { 'README.md': '# nothing here\n' });
    const j = scan(dir);
    assert.equal(j.totals.sites, 0);
    assert.ok(j.notExamined.declaredBlindSpots.length >= 4);
    assert.ok('.md' in j.notExamined.byExt, 'unscanned file types must be enumerated');
});

test('scan surfaces an unreadable file instead of dropping it', () => {
    const dir = project({ react: '18.2.0' }, {});
    writeFileSync(join(dir, 'src.js'), Buffer.from([0x00, 0x01, 0x02, 0x00]));
    const j = scan(dir);
    assert.equal(j.notExamined.unreadable.length, 1);
    assert.match(j.notExamined.unreadable[0].reason, /binary/);
});

test('scan exits 0 on findings — it reports scope, not fault', () => {
    // The contract that separates it from lint. A non-zero exit here would fail
    // CI on any project that has not been migrated yet, which is every project
    // scan is for.
    const dir = project({ i18next: '23.0.0' }, {
        'src/A.tsx': 'export const A = () => <p>Based on {n} <strong>reviews</strong></p>;\n',
    });
    const out = execFileSync('node', [join(root, 'src/bin/scan.mjs'), dir],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(out, /NOT EXAMINED/);
    assert.match(out, /HAZARDS/);
});

test('scan resolves the project from an ancestor manifest', () => {
    // Pointed at one file, it must still find the framework and the incumbent.
    // Reporting "route INTEGRATE" for an i18next project is worse than silence.
    const dir = project({ react: '18.2.0', i18next: '23.0.0' }, {
        'src/deep/A.tsx': 'export const A = () => <h2>Product details</h2>;\n',
    });
    const j = scan(join(dir, 'src/deep/A.tsx'));
    assert.equal(j.profile.framework, 'react');
    assert.equal(j.profile.route, 'migrate');
    assert.equal(j.sites[0].file, 'src/deep/A.tsx');
});

test('scan never reports a directory total it silently truncated', () => {
    // --top is a DISPLAY limit. The totals and the JSON must be complete, and
    // the human output must say what it withheld.
    const files = {};
    for (let i = 0; i < 14; i++) files[`src/d${i}/A.tsx`] = `export const A = () => <h2>Heading ${i} text</h2>;\n`;
    const dir = project({ react: '18.2.0' }, files);
    const j = scan(dir);
    assert.equal(j.totals.sites, 14);
    const out = execFileSync('node', [join(root, 'src/bin/scan.mjs'), dir, '--top', '5'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(out, /Showing the top 5 of 14 directories/);
    assert.match(out, /display limit only; nothing was dropped/);
});

test('scan skips generated bundles, and says which ones', () => {
    // Found by running against a real Capacitor app: 259 of 406 sites came from
    // build output, including the SDK's own bundle counted once per platform
    // copy. The job would have read as three times its actual size.
    //
    // The skip must be VISIBLE. A quieter scan that merely reports a smaller
    // number is the same failure wearing better clothes.
    const dir = project({ react: '18.2.0' }, {
        'src/A.tsx': 'export const A = () => <h2>Real source heading</h2>;\n',
        'www/assets/index-a1b2c3.js': `const x=1;${'/*pad*/'.repeat(200)}\n//# sourceMappingURL=index.js.map\n`,
        'www/assets/vendor-d4e5f6.js': `const y=${'"a",'.repeat(400)}0;\n`,
    });
    const j = scan(dir);
    assert.equal(j.totals.sites, 1, 'only hand-written source counts');
    assert.equal(j.notExamined.unreadable.length, 2);
    assert.ok(j.notExamined.unreadable.every((u) => /generated/.test(u.reason)),
        `reasons must be stated: ${JSON.stringify(j.notExamined.unreadable)}`);
});

test('NEGATIVE: a long hand-written line is not mistaken for build output', () => {
    // The detector keys on line length, so its guardrail is that ordinary source
    // — including a genuinely long sentence — stays under the threshold.
    const dir = project({ react: '18.2.0' }, {
        'src/A.tsx': `export const A = () => <p>${'A fairly long sentence that a designer really did write. '.repeat(5)}</p>;\n`,
    });
    const j = scan(dir);
    assert.equal(j.notExamined.unreadable.length, 0);
    assert.equal(j.totals.sites, 1);
});

test('scan: a dynamic t() in a Langsys project is a hazard, not outstanding work', () => {
    // t(someVar) cannot be checked statically, but in a project already on
    // Langsys it is not a MIGRATION site. Counting it as one told an agent to
    // migrate a codebase that was already migrated.
    const dir = project({ 'langsys-js-svelte': '3.5.0', svelte: '5.0.0' }, {
        'src/A.ts': 'export const x = t(label);\n',
    });
    const j = scan(dir);
    assert.equal(j.totals.sites, 0);
    assert.equal(j.migrated.calls, 1);
    assert.ok(j.hazards.some((h) => h.rule === 'dynamic-phrase-argument'),
        'still surfaced — it just is not scope');
});

test('scan: a dynamic t() in an i18next project IS outstanding work', () => {
    // Same call, opposite verdict, decided by the manifest. The pair is the
    // point: attribution is what makes either number meaningful.
    const dir = project({ i18next: '23.0.0' }, {
        'src/A.ts': 'export const x = t(label);\n',
    });
    const j = scan(dir);
    assert.equal(j.totals.sites, 1);
    assert.equal(j.sites[0].bucket, 'judgment');
});

test('scan harvests exactly the SDK\'s translatable attributes', () => {
    // The list is transcribed from TRANSLATABLE_ATTRIBUTES in published
    // langsys-js-typescript@0.6.5. The first version was written from memory: it
    // invented `summary` and omitted nine real entries. Both directions are
    // asserted here, because a list recalled rather than read fails silently.
    const dir = project({ react: '18.2.0' }, {
        'src/A.tsx': `export const A = () => (
  <div>
    <span data-error-message="This field is required" />
    <span data-error="Bad input here" />
    <span aria-roledescription="Slide carousel" aria-valuetext="Seventy percent" />
    <option label="Awaiting review">a</option>
    <table summary="Quarterly totals" />
  </div>
);
`,
    });
    const j = scan(dir);
    const got = j.sites.filter((s) => s.kind === 'attribute').map((s) => s.sample.split('=')[0]).sort();
    assert.deepEqual(got,
        ['aria-roledescription', 'aria-valuetext', 'data-error', 'data-error-message', 'label']);
    assert.ok(!got.includes('summary'), 'summary is NOT in TRANSLATABLE_ATTRIBUTES — the SDK never harvests it');
});

test('scan harvests `value` only where it is a label, not where it is data', () => {
    // `value` is absent from TRANSLATABLE_ATTRIBUTES and handled by a separate
    // rule: <button>, and <input> of type submit or button. A checker keyed on
    // that constant alone drops every submit button in the app; one keyed on the
    // attribute name alone sends an agent to translate an email address.
    const dir = project({ react: '18.2.0' }, {
        'src/A.tsx': `export const A = () => (
  <form>
    <input type="submit" value="Search now" />
    <input type="button" value="Reset form" />
    <button value="Confirm order">Go</button>
    <input type="text" value="user at example dot com" />
    <input type="hidden" value="Do not translate me" />
    <select value="Pending review"><option>a</option></select>
  </form>
);
`,
    });
    const j = scan(dir);
    const values = j.sites.filter((s) => s.kind === 'attribute' && s.sample.startsWith('value='))
        .map((s) => s.sample);
    assert.deepEqual(values.sort(),
        ['value="Confirm order"', 'value="Reset form"', 'value="Search now"']);
});

test('NEGATIVE: scan does not confuse data-error with data-error-message', () => {
    // Alternation order is load-bearing: unsorted, `data-error` matches first and
    // the longer attribute is reported under the wrong name with a truncated value.
    const dir = project({ react: '18.2.0' }, {
        'src/A.tsx': 'export const A = () => <span data-validation-message="Pick a date" />;\n',
    });
    const j = scan(dir);
    assert.equal(j.sites.length, 1);
    assert.equal(j.sites[0].sample, 'data-validation-message="Pick a date"');
});

test('doctor flags a base-SDK caret that caps below the verified version', () => {
    // Vue shipped `^0.4.1`, which capped the base SDK at 0.4.3 and made every
    // fix from 0.5.0 on unreachable for its consumers. Nothing in the binding's
    // own docs or tests could reveal it — the binding was correct; the RANGE was
    // not. A caret is part of the API surface.
    const dir = mkdtempSync(join(tmpdir(), 'langsys-caret-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
        name: 'f', dependencies: { vue: '3.4.0', 'langsys-js-vue': '0.2.0' },
    }));
    const mod = (name, pkg) => {
        mkdirSync(join(dir, 'node_modules', name), { recursive: true });
        writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify(pkg));
    };
    mod('vue', { name: 'vue', version: '3.4.0' });
    mod('langsys-js-vue', {
        name: 'langsys-js-vue', version: '0.2.0',
        dependencies: { 'langsys-js-typescript': '^0.4.1' },
    });
    let out = '';
    try {
        out = execFileSync('node', [join(root, 'src/bin/doctor.mjs'), dir],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { out = (e.stdout ?? '') + (e.stderr ?? ''); }
    assert.match(out, /declares langsys-js-typescript \^0\.4\.1, below the verified 0\.6\.5/);
});

test('NEGATIVE: doctor accepts a caret at or above the floor', () => {
    const dir = mkdtempSync(join(tmpdir(), 'langsys-caret-ok-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
        name: 'f', dependencies: { vue: '3.4.0', 'langsys-js-vue': '0.2.0' },
    }));
    const mod = (name, pkg) => {
        mkdirSync(join(dir, 'node_modules', name), { recursive: true });
        writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify(pkg));
    };
    mod('vue', { name: 'vue', version: '3.4.0' });
    mod('langsys-js-vue', {
        name: 'langsys-js-vue', version: '0.2.0',
        dependencies: { 'langsys-js-typescript': '^0.6.5' },
    });
    let out = '';
    try {
        out = execFileSync('node', [join(root, 'src/bin/doctor.mjs'), dir],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { out = (e.stdout ?? '') + (e.stderr ?? ''); }
    assert.doesNotMatch(out, /below the verified/);
    assert.match(out, /declares base \^0\.6\.5/);
});

// ── drift-guard: published artifact vs its own changelog ─────────────────────
//
// drift-guard is network-dependent and otherwise untested. This predicate is
// extracted so it CAN be tested, because a check that silently never fires reads
// as a clean bill of health — the exact failure it was written to catch.

const { selfDescribesUnreleased } = await import(
    new URL('../src/bin/lib/changelog-heading.mjs', import.meta.url));

test('detects a published version whose own changelog says unreleased', () => {
    // langsys-js-vue@0.2.0 shipped this while npm served it as `latest`.
    const txt = '# Changelog\n\n## 0.2.0 - unreleased\n\n### Fixed\n- things\n\n## 0.1.1 - 2026-07-09\n';
    assert.equal(selfDescribesUnreleased('0.2.0', txt), '## 0.2.0 - unreleased');
});

test('NEGATIVE: a dated heading for the published version is clean', () => {
    const txt = '## 0.2.0 - 2026-08-18\n\n## 0.1.1 - 2026-07-09\n';
    assert.equal(selfDescribesUnreleased('0.2.0', txt), null);
});

test('NEGATIVE: an unreleased heading for a FUTURE version is correct, not a defect', () => {
    // The whole point: `unreleased` is the RIGHT value until publication. Firing
    // here would push authors toward dating unpublished versions — the opposite
    // error, and the one the Vue agent had deliberately avoided.
    const txt = '## 0.3.0 - unreleased\n\n## 0.2.0 - 2026-08-18\n';
    assert.equal(selfDescribesUnreleased('0.2.0', txt), null);
});

test('NEGATIVE: version matching does not bleed across similar numbers', () => {
    // `0.2.0` must not match a `## 0.2.01` or `## 0.2.0-rc.1` heading, and
    // `0.1.1` must not match `0.1.10`.
    assert.equal(selfDescribesUnreleased('0.2.0', '## 0.2.01 - unreleased\n'), null);
    assert.equal(selfDescribesUnreleased('0.1.1', '## 0.1.10 - unreleased\n'), null);
    assert.equal(selfDescribesUnreleased('0.2.0', '## v0.2.0 — unreleased\n'), '## v0.2.0 — unreleased');
});

test('NEGATIVE: no section for this version is a DIFFERENT defect, not this one', () => {
    // Covered by the released-tags check. Reporting it here too would double-bill
    // one defect as two.
    assert.equal(selfDescribesUnreleased('0.1.2', '## 0.2.0 - 2026-08-18\n## 0.1.1 - 2026-07-09\n'), null);
});

test('global install never writes into the home root', () => {
    // The rule was commented on codex() and gemini() and missing from generic()
    // — which is the shim MOST likely to hit it, because `generic` is the
    // fallback when no host is detected, i.e. a fresh machine running --global.
    // It wrote ~/AGENTS.md: the user's filesystem, not a project.
    const fakeHome = mkdtempSync(join(tmpdir(), 'langsys-home-'));
    const run = (args) => execFileSync('node', [join(root, 'src/bin/install.mjs'), ...args],
        { encoding: 'utf8', env: { ...process.env, HOME: fakeHome }, stdio: ['ignore', 'pipe', 'pipe'] });

    run(['--global', '--host=generic']);
    assert.ok(!existsSync(join(fakeHome, 'AGENTS.md')),
        'global install must not drop AGENTS.md in the home root');
    assert.ok(existsSync(join(fakeHome, '.langsys', 'AGENTS.md')),
        'the generic entry doc belongs beside the payload');

    for (const [host, file] of [['codex', '.codex/AGENTS.md'], ['gemini', '.agents/skills/langsys/SKILL.md']]) {
        const out = run(['--global', '--dry-run', `--host=${host}`]);
        assert.match(out, new RegExp(file.replace(/\./g, '\\.')), `${host} global path`);
        if (host === 'gemini') {
            assert.doesNotMatch(out, /GEMINI\.md/, 'gemini global install must not plan to write GEMINI.md');
        }
    }
    rmSync(fakeHome, { recursive: true, force: true });
});

test('project install still writes AGENTS.md at the project root', () => {
    // The counterpart. Moving the file in PROJECT scope would be the opposite
    // bug — that is exactly where Codex expects to find it.
    const dir = mkdtempSync(join(tmpdir(), 'langsys-proj-'));
    execFileSync('node', [join(root, 'src/bin/install.mjs'), `--dir=${dir}`, '--host=generic'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.ok(existsSync(join(dir, 'AGENTS.md')), 'project scope keeps AGENTS.md at the project root');
    rmSync(dir, { recursive: true, force: true });
});

test('scan blocks a recommendation the project cannot install', () => {
    // Found by dogfooding on a real Svelte 3 project. scan runs BEFORE doctor and
    // is what produces the recommendation, so it recommended langsys-js-svelte to
    // a project that cannot install it — sending an agent to `npm install` and a
    // failure, with the profile reading as a clean route the whole way.
    const dir = project({ svelte: '^3.55.0' }, {
        'src/A.svelte': '<h1>Dashboard</h1>\n',
    });
    const j = scan(dir);
    assert.ok(j.profile.blocker, 'a Svelte 3 project must be flagged');
    assert.equal(j.profile.blocker.framework, 'svelte');
    assert.equal(j.profile.blocker.floor, '5.0.0');
    assert.equal(j.totals.sites, 1, 'scope is still reported — it just is not actionable yet');
});

test('NEGATIVE: a project meeting the floor is not blocked', () => {
    const dir = project({ svelte: '^5.0.0', vite: '^5.0.0' }, { 'src/A.svelte': '<h1>Dashboard</h1>\n' });
    assert.equal(scan(dir).profile.blocker, null);
});

test('scan does not claim "none required" for a bundler with no env convention', () => {
    // Rollup and webpack inject nothing. Reporting "none required" reads as
    // "process.env just works", and process.env does not exist in a browser
    // bundle — the key silently resolves to undefined with no build error.
    const dir = project({ svelte: '^5.0.0', rollup: '^3.15.0' }, { 'src/A.svelte': '<h1>Hi there</h1>\n' });
    const out = execFileSync('node', [join(root, 'src/bin/scan.mjs'), dir],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(out, /rollup \(no convention\)/);
    assert.match(out, /process\.env does NOT exist/);
    assert.doesNotMatch(out, /none required/);
});

test('doctor checks the DECLARED framework range, not only the installed one', () => {
    // The check used to read node_modules and skip when absent — so on a fresh
    // clone, or any project scoped before install, it silently did nothing and
    // reported zero errors. That is exactly when the answer matters most.
    const dir = mkdtempSync(join(tmpdir(), 'langsys-floor-'));
    writeFileSync(join(dir, 'package.json'),
        JSON.stringify({ name: 'f', dependencies: { svelte: '^3.55.0' } }));
    let out = '';
    try {
        out = execFileSync('node', [join(root, 'src/bin/doctor.mjs'), dir],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { out = (e.stdout ?? '') + (e.stderr ?? ''); }
    assert.match(out, /declared as \^3\.55\.0, which cannot satisfy the required 5\.0\.0/);
    assert.match(out, /installing will not fix it/i);
    rmSync(dir, { recursive: true, force: true });
});

test('installer accepts -g and -n as well as the long flags', () => {
    // The README used `-g`, which the parser did not handle. Documenting a flag
    // that does nothing is the same class of defect this repo audits others for.
    const fakeHome = mkdtempSync(join(tmpdir(), 'langsys-short-'));
    const out = execFileSync('node', [join(root, 'src/bin/install.mjs'), '-g', '-n', '--host=generic'],
        { encoding: 'utf8', env: { ...process.env, HOME: fakeHome }, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(out, /global install \(dry run\)/);
    assert.ok(!existsSync(join(fakeHome, '.langsys')), '-n must not write');
    rmSync(fakeHome, { recursive: true, force: true });
});

test('scan reports content modules as a magnitude, not as sites', () => {
    // Reported from a real static site: scan counted 71 sites while the largest
    // body of copy — a typed content module of taglines, blurbs and feature
    // bodies — went unmentioned because bare .ts literals are not sites. The
    // blind spot was correctly declared and still understated the job by half.
    //
    // The fix looks, reports magnitude, and refuses precision: these must NEVER
    // be folded into the site totals, because scan cannot tell a tagline from a
    // log line and a wrong total is worse than an honest range.
    const dir = project({ svelte: '^5.0.0' }, {
        'src/lib/products.ts': `export const products = [
  { slug: 'a', tagline: 'Mission control for your worlds.',
    blurb: 'Game server hosting that lives in your pocket.',
    features: [{ title: 'Provisioned with ownership at birth', body: 'Every world is yours from the first boot.' }] },
];
`,
    });
    const j = scan(dir);
    assert.ok(j.contentModules.length >= 1, 'the content module must be surfaced');
    assert.match(j.contentModules[0].file, /products\.ts$/);
    assert.ok(j.contentModules[0].count >= 4);
    assert.equal(j.totals.sites, 0, 'and must NOT inflate the site count');
});

test('NEGATIVE: ordinary code is not reported as a content module', () => {
    // The guardrail. Paths, class lists, identifiers and log lines are not copy.
    const dir = project({ svelte: '^5.0.0' }, {
        'src/api.ts': `const BASE = '/api/v1/users';
const CLS = 'flex items-center gap-2';
const URL2 = 'https://example.com/a/b';
const KEY = 'user_id';
const TPL = \`<div>\${x}</div>\`;
`,
    });
    assert.deepEqual(scan(dir).contentModules, []);

    // CONTROL. Every absence assertion needs a paired presence, in the SAME
    // test — otherwise it passes just as happily when the detector is broken,
    // never runs, or is deleted. The pairing lived in a neighbouring test,
    // which is a pairing that survives only as long as nobody edits that test.
    const withProse = project({ svelte: '^5.0.0' }, {
        'src/copy.ts': `export const COPY = {
  a: 'Welcome to your dashboard',
  b: 'Choose a plan that fits your team',
  c: 'Your trial ends in three days',
  d: 'Contact support for help with billing',
};
`,
    });
    assert.ok(scan(withProse).contentModules.length >= 1,
        'control: the same scan must detect prose, or the absence above means nothing');
});

test('scan flags a prerendered site before routing it to the SSR track', () => {
    // A fully prerendered SvelteKit site has no server at runtime, so the SSR
    // track's per-request Accept-Language seeding cannot run. scan routes to that
    // track from the meta-framework alone, so without this it sends people to a
    // recipe their deployment cannot execute.
    const dir = project({ svelte: '^5.0.0', '@sveltejs/kit': '^2.0.0', '@sveltejs/adapter-static': '^3.0.0' }, {
        'src/routes/+layout.ts': 'export const prerender = true;\n',
    });
    const j = scan(dir);
    assert.ok(j.profile.prerender, 'prerendered posture must be detected');
    assert.match(j.profile.prerender.staticAdapter, /adapter-static/);
    const out = execFileSync('node', [join(root, 'src/bin/scan.mjs'), dir],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(out, /PRERENDERED \/ STATIC/);
    assert.match(out, /CANNOT run here/);
});

test('NEGATIVE: a server-rendered SvelteKit app is not flagged as prerendered', () => {
    const dir = project({ svelte: '^5.0.0', '@sveltejs/kit': '^2.0.0', '@sveltejs/adapter-node': '^5.0.0' }, {
        'src/routes/+layout.server.ts': 'export async function load() { return {}; }\n',
    });
    assert.equal(scan(dir).profile.prerender, null);
});

test('the rendering-mode decision is routed to before any SSR track', () => {
    // The guidance is about Langsys, not about a framework: only SSR puts
    // CURRENT translations in crawlable HTML, so a realtime translation manager
    // behind a prerendered site is indexed as a build-time snapshot. Living in
    // one framework's track would leave the other three teaching the trap.
    const core = join(root, 'src/skill/pinned/core-0.6/rendering-mode.md');
    assert.ok(existsSync(core), 'the rendering-mode decision must still be reachable');
    const txt = readFileSync(core, 'utf8');
    assert.match(txt, /snapshot/i, 'must name the staleness, not just prefer SSR');
    assert.match(txt, /ready gate|loader/i, 'must give apps the client-only answer');

    // Only the SSR tracks still in this payload. The SvelteKit and PHP ones moved
    // into their SDKs' own skills, which own that routing now.
    for (const f of ['pinned/ssr-nextjs.md', 'pinned/ssr-nuxt.md']) {
        const t = readFileSync(join(root, 'src/skill', f), 'utf8');
        assert.match(t, /rendering-mode\.md/, `${f} must route to the decision first`);
    }
});

test('scan explains WHY prerendering is a trap, not just that it was detected', () => {
    // "No server at runtime" is true and useless on its own — prerendering emits
    // translated HTML, so it passes the obvious check. The failure is that the
    // snapshot goes stale invisibly, because every human sees the corrected page.
    const dir = project({ svelte: '^5.0.0', '@sveltejs/kit': '^2.0.0', '@sveltejs/adapter-static': '^3.0.0' }, {
        'src/routes/+layout.ts': 'export const prerender = true;\n',
    });
    const out = execFileSync('node', [join(root, 'src/bin/scan.mjs'), dir],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(out, /snapshot/i);
    assert.match(out, /nobody reports it/i);
    assert.match(out, /langsys-svelte sveltekit\.md/);
});

// ── Langsys MCP awareness ────────────────────────────────────────────────────

test('the MCP doc states what it unlocks and stays optional', () => {
    // The MCP changes what the skill can DO — create the org, project and keys —
    // so it has to be routed to from preflight. But it must never become a
    // prerequisite: someone who already has a project ID and key needs none of it,
    // and stalling an integration on an optional convenience is worse than the
    // copy-paste it removes.
    const doc = join(root, 'src/skill/mcp.md');
    assert.ok(existsSync(doc), 'mcp.md must exist');
    const txt = readFileSync(doc, 'utf8');
    assert.match(txt, /--scope=user/, 'must recommend user scope');
    assert.match(txt, /mcp\.langsys\.dev\/mcp/, 'must carry the endpoint');
    assert.match(txt, /two API keys|two keys/i, 'must require a write key AND a read-only key');
    assert.match(txt, /Do not stall/i, 'must state that it is optional');

    const skill = readFileSync(join(root, 'src/skill/SKILL.md'), 'utf8');
    assert.match(skill, /\(\.\/mcp\.md\)/, 'preflight must route to it');
    assert.match(skill, /--scope=user/, 'the add command must be in the router');
});

test('doctor reports MCP scope from config, distinguishing user from project', () => {
    // Read from config, not `claude mcp list` — that health-checks every server
    // over the network and took 7.3s here. A preflight check costing seven
    // seconds gets skipped, and a skipped check is not a check.
    //
    // Scope is reported rather than a boolean because "registered for THIS
    // project only" is the case worth flagging: the next project silently lacks it.
    const mk = (claudeJson) => {
        const home = mkdtempSync(join(tmpdir(), 'langsys-mcp-'));
        const proj = join(home, 'proj');
        mkdirSync(proj, { recursive: true });
        writeFileSync(join(proj, 'package.json'), JSON.stringify({ name: 'p', dependencies: {} }));
        if (claudeJson) writeFileSync(join(home, '.claude.json'), JSON.stringify(claudeJson(proj)));
        let out = '';
        try {
            out = execFileSync('node', [join(root, 'src/bin/doctor.mjs'), proj],
                { encoding: 'utf8', env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) { out = (e.stdout ?? '') + (e.stderr ?? ''); }
        rmSync(home, { recursive: true, force: true });
        return out;
    };

    assert.match(mk(() => ({ mcpServers: { langsys: { type: 'http' } } })),
        /registered at user scope/, 'user scope');

    assert.match(mk((proj) => ({ projects: { [proj]: { mcpServers: { langsys: { type: 'http' } } } } })),
        /THIS project only/, 'project scope must be called out, not treated as fine');

    const absent = mk(() => ({ mcpServers: {} }));
    assert.match(absent, /claude mcp add --scope=user/, 'absent must give the command');
    assert.match(absent, /read-only/, 'and must say two keys, not one');
});

test('phantom-helpers: catches invented SDK helpers, stays quiet on real ones', async () => {
    // Three times in three commits a track called a locale helper that does not
    // exist. This guard exists for that; these are the actual regressions.
    const { phantomsIn, sdkExports } = await import('../src/lint/phantom-helpers.mjs');

    const known = new Set(['canonicalizeLocale', 'interpolate', 'detectPreferredLocale', 'getLocalesFlat', 't']);

    // POSITIVE — the three that shipped.
    assert.deepEqual(phantomsIn(`const l = resolveLocale(header);`, known), ['resolveLocale'],
        'resolveLocale shipped twice and must be caught');
    assert.deepEqual(phantomsIn(`const l = negotiate(header, OFFERED);`, known), [],
        'negotiate is not domain-shaped — documents the guard\'s real blind spot');
    assert.deepEqual(phantomsIn(`const x = pickTranslationFor(u);`, known), ['pickTranslationFor'],
        'domain-shaped invented helper');

    // NEGATIVE — the ones that would make the guard worse than useless.
    assert.deepEqual(phantomsIn(`import { canonicalizeLocale } from 'langsys-js-typescript';
canonicalizeLocale('en_us');`, known), [], 'real SDK export must not fire');
    assert.deepEqual(phantomsIn(`LangsysApp.detectPreferredLocale(h, S);`, known), [],
        'method call on an object is not a bare call');
    assert.deepEqual(phantomsIn(`const resolveLocale = (h) => h;\nresolveLocale('x');`, known), [],
        'defined in the same sample is fine');
    assert.deepEqual(phantomsIn(`// do not use getLocalesFlat() here\nconst a = 1;`, known), [],
        'comments describe, they do not call');
    assert.deepEqual(phantomsIn(`/* resolveLocale() is wrong */\nconst a = 1;`, known), [],
        'block comments too');
    assert.deepEqual(phantomsIn(`useEffect(() => {}, []);\nsetReady(true);`, known), [],
        'non-domain identifiers are out of scope by design');

    // The allowlist must come from the artifact, and must include class METHODS.
    const dts = join(root, 'node_modules/langsys-js-typescript/dist/index.d.ts');
    if (existsSync(dts)) {
        const real = sdkExports(dts);
        assert.ok(real.has('detectPreferredLocale'),
            'methods are not in the export line — an allowlist without them flags the real API');
    }
});

test('phantom-helpers: an unreadable allowlist must fail, not pass quietly', async () => {
    const { sdkExports } = await import('../src/lint/phantom-helpers.mjs');
    assert.equal(sdkExports('/nonexistent/index.d.ts'), null,
        'must return null so the caller can exit non-zero rather than report clean');
});

test('phantom-helpers: the allowlist parser must handle every export form', async () => {
    // The Svelte SDK agent hit this and warned me: their guard reported five
    // REAL re-exported types as invented, because their regex matched
    // `export { … }` but not `export type { … }`. Mine had the same bug plus a
    // worse one — it read only the LAST export statement. That is the failure
    // that gets a new checker deleted rather than debugged: a long list of
    // confident findings, all wrong, against the real API.
    const { sdkExports } = await import('../src/lint/phantom-helpers.mjs');
    const dir = mkdtempSync(join(tmpdir(), 'langsys-dts-'));
    const write = (body) => {
        const p = join(dir, `${Math.random().toString(36).slice(2)}.d.ts`);
        writeFileSync(p, body);
        return p;
    };

    // Shape of langsys-js-svelte: many statements, types behind `export type`.
    const multi = sdkExports(write(`
export { currentlyLoadedLocale, sTranslations, tSignal as t, } from 'langsys-js-typescript';
export { canonicalizeLocale } from 'langsys-js-typescript';
export { default as Translate } from './components/Translate.svelte';
export type { iCountryList, iCategories, TFunction, };
export declare const LangsysApp: LangsysAppSvelte;
export type TStore = Readable<TFunction>;
declare class C {
    detectPreferredLocale(h?: string): string | false;
}
`));
    for (const n of ['currentlyLoadedLocale', 'canonicalizeLocale', 'Translate', 't',
                     'iCountryList', 'iCategories', 'LangsysApp', 'TStore', 'detectPreferredLocale']) {
        assert.ok(multi.has(n), `${n} must be recognised — reporting the real API as invented is the worse failure`);
    }
    assert.ok(!multi.has('tSignal'), '`tSignal as t` exports the alias, not the local name');

    // Shape of langsys-js-typescript: one combined statement, inline `type`.
    const single = sdkExports(write(`export { type EncodedRichText, LangsysApp, interpolate, t };`));
    assert.ok(single.has('EncodedRichText') && single.has('interpolate'),
        'inline `type` markers must be stripped');

    // A file with no exports must return null so the caller exits non-zero.
    assert.equal(sdkExports(write('declare const x: number;\n')), null,
        'no exports found must be null, not an empty allowlist that flags everything');

    rmSync(dir, { recursive: true, force: true });
});

test('install: unknown options are rejected, not silently ignored', () => {
    // `--target=claude` looks like a real flag (the real one is `--host=`), and
    // used to install to EVERY detected host while reporting success.
    const run = (extra) => {
        const dir = mkdtempSync(join(tmpdir(), 'langsys-inst-'));
        let out = '', code = 0;
        try {
            out = execFileSync('node', [join(root, 'src/bin/install.mjs'), '-n', '--dir=' + dir, ...extra],
                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) { out = (e.stdout ?? '') + (e.stderr ?? ''); code = e.status; }
        rmSync(dir, { recursive: true, force: true });
        return { out, code };
    };

    // POSITIVE — the typo that motivated this.
    const bad = run(['--target=claude']);
    assert.equal(bad.code, 2, 'an unknown option must be a non-zero exit, not a wider install');
    assert.match(bad.out, /unknown option --target=claude/);
    assert.match(bad.out, /--host=/, 'must show the flag they probably meant');
    // Match the install SUMMARY ("6 written, 0 unchanged."), not the word
    // "written" — which appears in --dry-run's own help text.
    assert.doesNotMatch(bad.out, /\d+ written/, 'must not report an install it did not scope');
    assert.doesNotMatch(bad.out, /hosts:/, 'must not proceed far enough to resolve hosts');

    assert.equal(run(['--wibble']).code, 2, 'unknown bare flag');
    assert.equal(run(['--no-such=1']).code, 2, 'unknown valued flag');

    // NEGATIVE — every real option must still be accepted.
    for (const ok of [[], ['--host=claude'], ['--host=claude,codex'], ['-n']]) {
        assert.equal(run(ok).code, 0, `real option must be accepted: ${ok.join(' ') || '(none)'}`);
    }
    // -g cannot be combined with the --dir this helper uses for isolation, so
    // it is exercised on its own against a throwaway HOME.
    for (const g of [['-g'], ['--global']]) {
        const h = mkdtempSync(join(tmpdir(), 'langsys-g-'));
        const r = execFileSync('node', [join(root, 'src/bin/install.mjs'), '-n', ...g],
            { encoding: 'utf8', env: { ...process.env, HOME: h }, stdio: ['ignore', 'pipe', 'pipe'] });
        assert.match(r, /global install/, `real option must be accepted: ${g[0]}`);
        rmSync(h, { recursive: true, force: true });
    }
});

test('drift-guard: brace-placeholder classifier separates the defect from correct mentions', async () => {
    // `%n%` ENCODES to `Based on {n} {m0o}reviews{m0c}` — so `{n}` in a stored
    // phrase is what a RIGHT integration produces. The defect is `{n}` in source
    // markup. A bare /Based on \{n\}/ cannot tell them apart, and reported a
    // resolved defect as open the moment the Svelte SDK improved its docs.
    const { bracePlaceholderHits } = await import('../src/bin/drift-guard.mjs');
    const surf = (text) => [{ label: 'README', text }];

    // POSITIVE — the actual defect: source markup in a fenced block.
    const bad = bracePlaceholderHits(surf('```svelte\n<Phrase>Based on {n} <strong>reviews</strong></Phrase>\n```\n'));
    assert.equal(bad.defects.length, 1, 'source markup in a fence is the defect');
    assert.equal(bad.mentions.length, 0);

    // NEGATIVE — an encoded phrase string. Correct output, and it legitimately
    // lives inside a fence, which is why position alone cannot decide this.
    const enc = bracePlaceholderHits(surf('```\n"Based on {n} {m0o}reviews{m0c}"\n```\n'));
    assert.deepEqual(enc.defects, [], 'an encoded phrase is correct, not a defect');
    assert.deepEqual(enc.mentions, [], 'and it is not a mention either — it is right');

    // NEGATIVE — prose warning. Demoted, never dropped.
    const prose = bracePlaceholderHits(surf('Do not write `Based on {n}` in markup; use `%n%`.\n'));
    assert.deepEqual(prose.defects, [], 'prose must not fail the guard');
    assert.equal(prose.mentions.length, 1, 'but must stay visible — demote, never drop');

    // NEGATIVE — clean docs produce nothing at all.
    assert.deepEqual(bracePlaceholderHits(surf('Use `%n%` in markup.\n')), { defects: [], mentions: [] });

    // CONTROL for the two absence assertions above: the same classifier, on the
    // same shape of input, must still be able to report a defect. Without this,
    // "no defects" passes just as happily when the matcher is broken.
    assert.equal(
        bracePlaceholderHits(surf('```svelte\n<Phrase>Based on {n} reviews</Phrase>\n```\n')).defects.length,
        1, 'control: the classifier must still detect a real defect');
});

test('drift-guard: a recorded fix that comes back is a regression, one that holds asks for nothing', async () => {
    // Before resolvedIn, every fixed defect printed "FIXED … mark resolved" on every
    // run, forever, and a fixed defect that came BACK printed "still open", the same
    // words as one that never left. The guard was quietest on exactly the case it
    // exists for.
    const { classifyDefect, DEFECTS } = await import('../src/bin/drift-guard.mjs');
    assert.equal(classifyDefect({ present: true, resolvedIn: '3.6.3' }), 'regression');
    assert.equal(classifyDefect({ present: false, resolvedIn: '3.6.3' }), 'confirmed');
    assert.equal(classifyDefect({ present: true, resolvedIn: null }), 'open');
    assert.equal(classifyDefect({ present: false, resolvedIn: null }), 'resolved');

    // Every recorded defect says which it is. A missing key would fall through to
    // "open"/"resolved" and silently bring back the old behaviour for that entry.
    for (const d of DEFECTS) {
        assert.ok('resolvedIn' in d, `${d.id} must state resolvedIn (a version, or null while open)`);
    }

    // End to end through a real entry: the Svelte ISO 8601 claim, fixed in 3.6.3.
    const iso = DEFECTS.find((d) => /ISO 8601/.test(d.id));
    const readme = (text) => [{ label: 'README', text }];
    const back = iso.test(readme('Dates serialize to ISO 8601 strings.\n'));
    assert.equal(classifyDefect({ present: back, resolvedIn: iso.resolvedIn }), 'regression',
        're-injecting the recorded defect must fail the run');
    const held = iso.test(readme('Dates render in CLDR medium style (previously ISO 8601).\n'));
    assert.equal(classifyDefect({ present: held, resolvedIn: iso.resolvedIn }), 'confirmed',
        'a clean README must count as a confirmation, not a new resolution');
});

test('drift-guard: a defect whose file is not in the package is unchecked, not still fixed', async () => {
    // Entry D's test returned false when dist/index.d.ts was missing, and false
    // means "absent", so a header that moved counted as a fix still holding.
    const { DEFECTS, missingSurface } = await import('../src/bin/drift-guard.mjs');
    for (const d of DEFECTS) {
        assert.ok(d.surface?.what && typeof d.surface.in === 'function',
            `${d.id} must say which file its check reads`);
        // No surfaces at all: every check is unchecked, none can pass.
        assert.ok(missingSurface(d, []), `${d.id} must be unchecked when the package ships nothing`);
    }
    const D = DEFECTS.find((d) => d.id.startsWith('D —'));
    const readmeOnly = [{ label: 'README', text: '# x\n' }];
    assert.equal(missingSurface(D, readmeOnly), 'dist/index.d.ts');
    // NEGATIVE: with the header present, D is checkable.
    const hdr = [{ label: 'dist/index.d.ts', text: '/**\n *   - `Translate`\n *   - `Phrase`\n */\nimport x from "y";\n' }];
    assert.equal(missingSurface(D, hdr), null);
    assert.equal(D.test(hdr), false, 'a header that lists Phrase is the fix holding');

    // A nested index.d.ts must not answer for the top-level one. langsys-js-svelte
    // 4.2.1 ships dist/preprocess/index.d.ts beside dist/index.d.ts, and with
    // bare-filename labels a missing top-level header still read STILL FIXED.
    const { docSurfaces } = await import('../src/bin/drift-guard.mjs');
    const pkg = mkdtempSync(join(tmpdir(), 'langsys-surface-'));
    try {
        mkdirSync(join(pkg, 'dist/preprocess'), { recursive: true });
        writeFileSync(join(pkg, 'dist/preprocess/index.d.ts'), 'export {};\n');
        const nestedOnly = docSurfaces(pkg);
        assert.deepEqual(nestedOnly.map((x) => x.label), ['dist/preprocess/index.d.ts']);
        assert.equal(missingSurface(D, nestedOnly), 'dist/index.d.ts');
        // NEGATIVE: with the top-level header back, D is checkable again.
        writeFileSync(join(pkg, 'dist/index.d.ts'), hdr[0].text);
        assert.equal(missingSurface(D, docSurfaces(pkg)), null);
    } finally {
        rmSync(pkg, { recursive: true, force: true });
    }

    // README checks go unchecked without a README, and checkable with one.
    for (const d of DEFECTS.filter((x) => x.surface.what === 'README.md')) {
        assert.equal(missingSurface(d, [{ label: 'dist/index.d.ts', text: '' }]), 'README.md');
        assert.equal(missingSurface(d, readmeOnly), null);
    }
});

test('drift-guard: release notes come from the CHANGELOG at the tag, never the checked-out branch', async () => {
    // On 2026-12-05 ../langsys-js-vue sat on a feature branch without `## 0.3.0`,
    // and the guard called a documented release undocumented.
    const { taggedChangelogVersions, releasedTags } = await import('../src/bin/drift-guard.mjs');
    const repo = mkdtempSync(join(tmpdir(), 'langsys-tagnotes-'));
    const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
        { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
        git('init', '-q', '-b', 'main');
        writeFileSync(join(repo, 'CHANGELOG.md'), '# Changelog\n\n## 0.3.0 - 2026-11-14\n\n## 0.2.0 - 2026-08-18\n');
        git('add', '.'); git('commit', '-qm', 'release'); git('tag', 'v0.3.0');
        git('checkout', '-qb', 'feature');
        writeFileSync(join(repo, 'CHANGELOG.md'), '# Changelog\n\n## 0.2.0 - 2026-08-18\n');
        git('commit', '-qam', 'branch drops the heading');

        const { tags, source } = releasedTags(repo);
        assert.deepEqual(tags, ['v0.3.0']);
        assert.equal(source, 'local', 'no origin: the local tags are the fallback');
        const versions = taggedChangelogVersions(repo, tags);
        assert.ok(versions.has('0.3.0'), 'the tag documents 0.3.0 even though the working tree does not');
    } finally {
        rmSync(repo, { recursive: true, force: true });
    }
});

test('drift-guard: tags on origin the clone has not fetched are set aside, never classified', async () => {
    // Tags came from origin while CHANGELOGs were read at local tags, so an
    // unfetched tag read as undocumented, and with gh signed out as "no GitHub
    // release" too. Only held tags are classified; the rest are listed as behind.
    const { clonedTags, taggedChangelogVersions, releaseNotesCoverage } = await import('../src/bin/drift-guard.mjs');
    const base = mkdtempSync(join(tmpdir(), 'langsys-behind-'));
    const up = join(base, 'up'), clone = join(base, 'clone');
    const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
        { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
        mkdirSync(up);
        git(up, 'init', '-q', '-b', 'main');
        writeFileSync(join(up, 'CHANGELOG.md'), '## 1.0.0 - 2026-12-01\n');
        git(up, 'add', '.'); git(up, 'commit', '-qm', 'r1'); git(up, 'tag', 'v1.0.0');
        execFileSync('git', ['clone', '-q', up, clone], { stdio: ['ignore', 'pipe', 'pipe'] });
        writeFileSync(join(up, 'CHANGELOG.md'), '## 1.1.0 - 2026-12-10\n\n## 1.0.0 - 2026-12-01\n');
        git(up, 'commit', '-qam', 'r2'); git(up, 'tag', 'v1.1.0');

        // A tag only the clone has (never pushed, or withdrawn upstream and not
        // pruned) is not a release, and must not be judged as one.
        git(clone, 'tag', 'v0.9.9');

        const { local, behind, localOnly, source } = clonedTags(clone);
        assert.equal(source, 'origin');
        assert.deepEqual(local, ['v1.0.0']);
        assert.deepEqual(behind, ['v1.1.0'], 'the unfetched tag is reported as behind');
        assert.deepEqual(localOnly, ['v0.9.9'], 'a tag origin lacks is set aside, not classified');
        // With gh unreadable, the held tag is judged on its own CHANGELOG and the
        // unfetched one appears in no verdict at all.
        const cov = releaseNotesCoverage({ versions: local.map((t) => t.slice(1)),
            changelog: taggedChangelogVersions(clone, local), releases: null });
        assert.deepEqual(cov, { inChangelog: ['1.0.0'], inRelease: [], missing: [], unchecked: [] });
    } finally {
        rmSync(base, { recursive: true, force: true });
    }
});

test('drift-guard: the release-notes report says what it skipped and never passes on nothing', async () => {
    const { releaseNotesReport } = await import('../src/bin/drift-guard.mjs');
    const none = { inChangelog: [], inRelease: [], missing: [], unchecked: [] };
    const tags = (o) => ({ local: [], behind: [], localOnly: [], source: 'origin', ...o });

    // Every local tag is local-only (never pushed): the ignored line still prints.
    const pushedNothing = releaseNotesReport({ name: 'x', tags: tags({ localOnly: ['v1.0.0'] }), coverage: none });
    assert.equal(pushedNothing.length, 1);
    assert.match(pushedNothing[0], /ignored 1 tag/);

    // Held tags all predate the CHANGELOG's first heading: judged nothing, so no pass line.
    const judgedNothing = releaseNotesReport({ name: 'x', tags: tags({ local: ['v1.0.0'] }), coverage: none });
    assert.deepEqual(judgedNothing, []);

    // Only unfetched tags: NOT FETCHED, and no "all … have notes".
    const onlyBehind = releaseNotesReport({ name: 'x', tags: tags({ behind: ['v2.0.0'] }), coverage: none });
    assert.equal(onlyBehind.length, 1);
    assert.match(onlyBehind[0], /NOT FETCHED 1 tag/);

    // A missing verdict while behind says a later tag may settle it.
    const behindMissing = releaseNotesReport({ name: 'x', tags: tags({ local: ['v1.0.0'], behind: ['v1.0.1'] }),
        coverage: { ...none, missing: ['1.0.0'] } });
    assert.match(behindMissing.find((l) => /no CHANGELOG section/.test(l)), /may document them/);

    // gh unreadable: UNCHECKED carries the reason, and there is no pass line.
    const blind = releaseNotesReport({ name: 'x', tags: tags({ local: ['v1.0.0', 'v1.1.0'] }),
        coverage: { ...none, inChangelog: ['1.0.0'], unchecked: ['1.1.0'] }, ghError: 'not logged in' });
    assert.deepEqual(blind.length, 1);
    assert.match(blind[0], /UNCHECKED 1 .*not logged in/);

    // The clean case passes, with the split between sources.
    const clean = releaseNotesReport({ name: 'x', tags: tags({ local: ['v1.0.0', 'v1.1.0'] }),
        coverage: { ...none, inChangelog: ['1.0.0'], inRelease: ['1.1.0'] } });
    assert.deepEqual(clean, ['x: all 2 fetched release tags have notes: 1 in a tagged CHANGELOG, 1 only as a GitHub release']);
});

test('drift-guard: a GitHub release counts as notes, and an unreadable GitHub is unchecked, not missing', async () => {
    // From 2026-12-12 the JS SDKs write notes into GitHub releases and froze
    // CHANGELOG.md at 0.7.7. A CHANGELOG-only check called every 1.x release
    // undocumented.
    const { releaseNotesCoverage } = await import('../src/bin/drift-guard.mjs');
    const changelog = new Set(['0.7.6', '0.7.7']);
    const versions = ['0.7.5', '0.7.6', '0.7.7', '0.7.8', '1.7.9'];

    const withReleases = releaseNotesCoverage({ versions, changelog, releases: new Set(['0.7.8', '1.7.9']) });
    assert.deepEqual(withReleases.inRelease, ['0.7.8', '1.7.9']);
    assert.deepEqual(withReleases.missing, []);
    assert.deepEqual(withReleases.inChangelog, ['0.7.6', '0.7.7']);
    // 0.7.5 predates the CHANGELOG's earliest heading: where a changelog starts is a choice.
    assert.ok(![...withReleases.inChangelog, ...withReleases.missing].includes('0.7.5'));

    // NEGATIVE: a release with neither is still reported missing.
    const gap = releaseNotesCoverage({ versions, changelog, releases: new Set(['0.7.8']) });
    assert.deepEqual(gap.missing, ['1.7.9']);

    // gh signed out or offline: nothing is called missing, the gap is UNCHECKED.
    const blind = releaseNotesCoverage({ versions, changelog, releases: null });
    assert.deepEqual(blind.missing, []);
    assert.deepEqual(blind.unchecked, ['0.7.8', '1.7.9']);

});

test('a tool piped into a slow reader delivers all of its output', () => {
    // On macOS, Node writes to a pipe asynchronously, and process.exit() quit
    // before the pipe took it all: `scan --json` on 300 components delivered 512
    // of ~70,000 bytes to a reader that started 0.3 s late. Agents read these
    // tools through a pipe. flush-stdio.mjs makes stdout synchronous.
    // It can only fail on macOS: Linux pipes are already synchronous, so on a
    // Linux CI runner it passes either way. The first-import test below is the
    // guard there.
    const dir = mkdtempSync(join(tmpdir(), 'langsys-pipe-'));
    try {
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { react: '^18.0.0' } }));
        mkdirSync(join(dir, 'src'));
        for (let i = 0; i < 300; i++) {
            writeFileSync(join(dir, `src/c${i}.jsx`), `export const A${i} = () => <p>Hello world number ${i}</p>;\n`);
        }
        const out = execFileSync('sh', ['-c', `node "${join(root, 'src/bin/scan.mjs')}" "${dir}" --json | (sleep 0.3; cat)`],
            { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
        assert.ok(out.length > 65536, `the fixture must outgrow a pipe buffer to test anything (got ${out.length} bytes)`);
        assert.doesNotThrow(() => JSON.parse(out), `scan --json arrived cut off at ${out.length} bytes`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('every executable that calls process.exit() loads flush-stdio first', () => {
    // A tool added later without it would cut off piped output again, and only
    // on macOS, under a slow reader: the pipe test above cannot cover every tool.
    for (const sub of ['src/bin', 'src/lint']) {
        for (const name of readdirSync(join(root, sub)).filter((n) => n.endsWith('.mjs'))) {
            const text = readFileSync(join(root, sub, name), 'utf8');
            if (!/process\.exit\(/.test(text)) continue;
            const first = text.match(/^import\s+['"][^'"]+['"]|^import\s.+$/m)?.[0] ?? '';
            assert.match(first, /flush-stdio\.mjs/, `${sub}/${name}: the first import must be flush-stdio.mjs`);
        }
    }
});

test('install: embedded tool paths resolve for the scope they were installed into', () => {
    // The markdown LINKS were rewritten per scope; the COMMANDS were not. So a
    // global install told the agent to run `node .langsys/bin/doctor.mjs`, which
    // resolves against the PROJECT cwd and does not exist — the skill's very
    // first instruction failed with "Cannot find module", while every doc link
    // resolved correctly. Correct-looking and non-functional.
    const run = (home, args) => {
        execFileSync('node', [join(root, 'src/bin/install.mjs'), ...args],
            { encoding: 'utf8', env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    };
    const home = mkdtempSync(join(tmpdir(), 'langsys-scope-'));
    const proj = join(home, 'proj');
    mkdirSync(proj, { recursive: true });

    // ALL hosts, not just claude. Scoping originally lived in
    // writeManagedBlock(), which codex/gemini/cursor never call — so three of
    // five hosts shipped the bug this test was written to prevent, and a
    // claude-only test reported green.
    const HOSTS = '--host=claude,codex,gemini,cursor,generic';
    run(home, ['-g', HOSTS]);
    run(home, [`--dir=${proj}`, HOSTS]);

    const projectRelative = /(?<![\w~./-])\.langsys\/(bin|lint)/;
    for (const [label, root_, bad] of [['global', home, projectRelative], ['project', proj, /~\/\.langsys\/(bin|lint)/]]) {
        for (const f of walkFiles(root_).filter((x) => /\.(md|toml|mdc)$/.test(x) && !x.startsWith(proj))) {
            assert.doesNotMatch(readFileSync(f, 'utf8'), bad,
                `${label}: ${f.slice(root_.length)} emits the wrong scope's tool path`);
        }
    }

    const g = readFileSync(join(home, '.claude/skills/langsys/SKILL.md'), 'utf8');
    const p = readFileSync(join(proj, '.claude/skills/langsys/SKILL.md'), 'utf8');

    // POSITIVE — each scope points at a path that exists for that scope.
    assert.match(g, /node ~\/\.langsys\/bin\/doctor\.mjs/, 'global must use the home payload');
    assert.match(p, /node \.langsys\/bin\/doctor\.mjs/, 'project must stay project-relative');

    // NEGATIVE — the failure is the wrong scope's path appearing, so assert both ways.
    assert.doesNotMatch(g, /node \.langsys\/bin/, 'global must not emit a project-relative command');
    assert.doesNotMatch(p, /~\/\.langsys\/bin/, 'project must not emit a home-absolute command');

    // The path each shim names must actually exist — the check the original bug survived.
    assert.ok(existsSync(join(home, '.langsys/bin/doctor.mjs')), 'global payload present');
    assert.ok(existsSync(join(proj, '.langsys/bin/doctor.mjs')), 'project payload present');

    rmSync(home, { recursive: true, force: true });
});

test('install: the standalone scan and doctor skills are installed and scope-correct', () => {
    const home = mkdtempSync(join(tmpdir(), 'langsys-shim-'));
    const proj = join(home, 'proj');
    mkdirSync(proj, { recursive: true });
    const run = (args) => execFileSync('node', [join(root, 'src/bin/install.mjs'), ...args],
        { encoding: 'utf8', env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });

    run(['-g', '--host=claude']);
    run([`--dir=${proj}`, '--host=claude']);

    for (const [label, dir, want, avoid] of [
        ['global', join(home, '.claude/skills'), /node ~\/\.langsys\/bin\//, /node \.langsys\/bin\//],
        ['project', join(proj, '.claude/skills'), /node \.langsys\/bin\//, /~\/\.langsys\/bin\//],
    ]) {
        for (const n of ['langsys-scan', 'langsys-doctor']) {
            const f = join(dir, n, 'SKILL.md');
            assert.ok(existsSync(f), `${label}: ${n} must be installed`);
            const t = readFileSync(f, 'utf8');
            assert.match(t, /^---\nname: /, `${label}/${n}: needs frontmatter or it will not be listed`);
            assert.match(t, new RegExp(`name: ${n}\\n`), `${label}/${n}: name must match the directory`);
            assert.match(t, want, `${label}/${n}: command must resolve for its scope`);
            assert.doesNotMatch(t, avoid, `${label}/${n}: must not emit the other scope's path`);
        }
    }

    // The shims must ROUTE, not duplicate. A second copy of the guidance is a
    // second thing to go stale — the stranding mechanism, self-inflicted.
    const scan = readFileSync(join(home, '.claude/skills/langsys-scan/SKILL.md'), 'utf8');
    assert.ok(scan.length < 4000, 'a shim that grew past ~4kB is probably duplicating the payload');
    assert.match(scan, /\/langsys/, 'must hand off to the integration skill');

    // CONTROL: the main skill is still installed and still distinct from the shims.
    const main = join(home, '.claude/skills/langsys/SKILL.md');
    assert.ok(existsSync(main), 'control: the router skill must still be installed');
    assert.notEqual(readFileSync(main, 'utf8'), scan, 'control: shims must not be copies of the router');

    rmSync(home, { recursive: true, force: true });
});

/** Every file under a directory, recursively. */
function walkFiles(dir, out = []) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walkFiles(p, out);
        else out.push(p);
    }
    return out;
}

test('install: runs from the PACKED TARBALL, not just the working tree', () => {
    // `src/shims/` was added without adding it to package.json "files", so the
    // shim sources never reached the tarball and the installer died with an
    // uncaught ENOENT — after writing the payload, so a partial install. Every
    // test passed, because they all run against the working tree where the
    // files exist. This is the project's own "verify against the published
    // artifact" rule, applied to its own installer.
    const w = mkdtempSync(join(tmpdir(), 'langsys-pack-'));
    execFileSync('npm', ['pack', '--pack-destination', w], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    const tgz = readdirSync(w).find((f) => f.endsWith('.tgz'));
    assert.ok(tgz, 'npm pack must produce a tarball');
    execFileSync('tar', ['-xzf', join(w, tgz), '-C', w]);
    const pkgDir = join(w, 'package');

    // Every file the installer reads at runtime must be IN the tarball.
    for (const f of ['src/shims/scan.md', 'src/shims/doctor.md', 'src/skill/SKILL.md', 'src/bin/doctor.mjs']) {
        assert.ok(existsSync(join(pkgDir, f)), `${f} must ship — the installer reads it`);
    }

    const home = join(w, 'home');
    const proj = join(home, 'proj');
    mkdirSync(proj, { recursive: true });
    const out = execFileSync('node', [join(pkgDir, 'src/bin/install.mjs'), `--dir=${proj}`, '--host=claude'],
        { encoding: 'utf8', env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });

    assert.match(out, /written/, 'must complete and report a summary, not die mid-install');
    for (const n of ['langsys', 'langsys-scan', 'langsys-doctor']) {
        assert.ok(existsSync(join(proj, '.claude/skills', n, 'SKILL.md')), `${n} must install from the tarball`);
    }
    rmSync(w, { recursive: true, force: true });
});

test('install: scopePaths is idempotent and covers bin and lint', async () => {
    // Not idempotent, `.langsys/skill/../bin` became `~/~/.langsys/bin` on a
    // second pass — reachable because claude() rewrites doc links to `~/…`
    // BEFORE scoping, so any payload link into bin/ would have produced it.
    const home = mkdtempSync(join(tmpdir(), 'langsys-idem-'));
    execFileSync('node', [join(root, 'src/bin/install.mjs'), '-g', '--host=claude'],
        { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });

    for (const f of walkFiles(home).filter((x) => x.endsWith('.md'))) {
        const t = readFileSync(f, 'utf8');
        assert.doesNotMatch(t, /~\/~\//, `${f}: double-rewritten path`);
        assert.doesNotMatch(t, /\.\.\/~\//, `${f}: relative prefix onto an absolute path`);
    }
    // CONTROL: the rewrite genuinely fired, so the assertions above mean something.
    const verify = readFileSync(join(home, '.langsys/skill/verify.md'), 'utf8');
    assert.match(verify, /~\/\.langsys\/lint\/sgconfig\.yml/, 'control: lint path must be scoped');
    rmSync(home, { recursive: true, force: true });
});

test('install: --global and --dir are mutually exclusive', () => {
    const home = mkdtempSync(join(tmpdir(), 'langsys-excl-'));
    let code = 0, out = '';
    try {
        execFileSync('node', [join(root, 'src/bin/install.mjs'), '-g', `--dir=${join(home, 'elsewhere')}`],
            { encoding: 'utf8', env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { code = e.status; out = (e.stdout ?? '') + (e.stderr ?? ''); }
    assert.equal(code, 2, 'silently ignoring --dir is the failure the flag guard exists to prevent');
    assert.match(out, /mutually exclusive/);
    assert.ok(!existsSync(join(home, 'elsewhere')), 'must not write anywhere before erroring');
    rmSync(home, { recursive: true, force: true });
});

test('scopePaths: idempotent, and covers both directories and both spellings', async () => {
    // Asserting on installed output could not catch this. The double-rewrite is
    // LATENT — no current input produces it — so removing the guard changes
    // nothing observable until a payload link points into bin/, at which point
    // it silently emits `~/~/.langsys/…`. Mutation-tested: dropping the
    // lookbehind leaves every output-level assertion green and fails this one.
    const { scopePaths } = await import('../src/bin/lib/scope-paths.mjs');

    // POSITIVE — both directories, both spellings, both scopes.
    assert.equal(scopePaths('node .langsys/bin/doctor.mjs', true), 'node ~/.langsys/bin/doctor.mjs');
    assert.equal(scopePaths('node .langsys/skill/../bin/scan.mjs', true), 'node ~/.langsys/bin/scan.mjs');
    assert.equal(scopePaths('-c .langsys/skill/../lint/sgconfig.yml', true), '-c ~/.langsys/lint/sgconfig.yml');
    assert.equal(scopePaths('-c .langsys/lint/sgconfig.yml', true), '-c ~/.langsys/lint/sgconfig.yml');

    // IDEMPOTENCE — the property with no observable consequence today.
    const once = scopePaths('node .langsys/skill/../bin/doctor.mjs', true);
    assert.equal(scopePaths(once, true), once, 'running twice must not double-rewrite');
    assert.equal(scopePaths('node ~/.langsys/bin/doctor.mjs', true), 'node ~/.langsys/bin/doctor.mjs');

    // NEGATIVE — must not paste a scope onto a path that already has one.
    assert.equal(scopePaths('](../../../.langsys/bin/x.mjs)', true), '](../../../.langsys/bin/x.mjs)',
        'a relative-prefixed path is already anchored — leave it alone');
    assert.equal(scopePaths('node /opt/.langsys/bin/x.mjs', true), 'node /opt/.langsys/bin/x.mjs',
        'an absolute path is not ours to rewrite');
    assert.equal(scopePaths('see my.langsys/bin/x', true), 'see my.langsys/bin/x',
        'must not match mid-identifier');

    // Project scope is a no-op on the direct form, and still tidies the ../ form.
    assert.equal(scopePaths('node .langsys/bin/doctor.mjs', false), 'node .langsys/bin/doctor.mjs');
    assert.equal(scopePaths('node .langsys/skill/../bin/doctor.mjs', false), 'node .langsys/bin/doctor.mjs');

    // Not every `.langsys/` is a tool path — the payload and VERIFIED.md are not.
    assert.equal(scopePaths('](.langsys/skill/core/invariants.md)', true), '](.langsys/skill/core/invariants.md)',
        'skill/ is documentation, resolved by the link rewriter, not by this');
});

test('skill: every internal markdown link resolves IN THE INSTALLED LAYOUT', () => {
    // Validating the source tree is the wrong check. The payload's links are
    // written for where the files LIVE — `.langsys/skill/` beside
    // `.langsys/VERIFIED.md` — so a link can resolve in the repo and dangle for
    // every reader, or the reverse. Both existed: SKILL.md resolved in source
    // and pointed outside .langsys/ once installed; rendering-mode.md was the
    // mirror image. Install, then check.
    const home = mkdtempSync(join(tmpdir(), 'langsys-links-'));
    const proj = join(home, 'proj');
    mkdirSync(proj, { recursive: true });
    execFileSync('node', [join(root, 'src/bin/install.mjs'), `--dir=${proj}`, '--host=claude'],
        { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });

    const walk = (d, out = []) => {
        for (const e of readdirSync(d, { withFileTypes: true })) {
            const p = join(d, e.name);
            if (e.isDirectory()) walk(p, out);
            else if (e.name.endsWith('.md')) out.push(p);
        }
        return out;
    };

    let checked = 0;
    for (const f of walk(join(proj, '.langsys/skill'))) {
        // Any relative target, not just ones ending `.md`.
        //
        // The previous pattern required the `.md` suffix, so it was structurally
        // incapable of seeing a link to a DIRECTORY — and seven of those existed,
        // three of them written by the restructure. Docs serves this payload over
        // HTTP, where a directory link dead-ends; on disk an agent can list the
        // directory, so the defect is invisible exactly where this test runs.
        // Hence both halves below: exists, AND is a file.
        for (const m of readFileSync(f, 'utf8').matchAll(/\]\((\.[^)#\s]+)(#[^)]*)?\)/g)) {
            const target = resolve(dirname(f), m[1]);
            const where = f.slice(proj.length);
            assert.ok(existsSync(target),
                `${where} links to ${m[1]}, which does not exist once installed`);
            assert.ok(statSync(target).isFile(),
                `${where} links to ${m[1]}, which is a DIRECTORY. On disk an agent can list it; `
                + `over HTTP the link dead-ends. Name the page it means.`);
            checked++;
        }
    }
    // CONTROL: without this, "all links resolve" passes vacuously on zero links.
    assert.ok(checked > 30, `expected many internal links, checked ${checked}`);
    // CONTROL 2: a nested document must actually land, and the router must reach
    // the pinned set — the restructure moved every guide one level deeper, which
    // is exactly the shape of change that breaks an installed layout while the
    // source tree still looks right.
    assert.ok(existsSync(join(proj, '.langsys/skill/pinned/core-0.6/invariants.md')),
        'a nested pinned document must install');
    assert.match(readFileSync(join(proj, '.langsys/skill/SKILL.md'), 'utf8'), /pinned\//,
        'and the pinned set must be reachable from the router');
    rmSync(home, { recursive: true, force: true });
});

// ── The skill tree: per-SDK skills, the manifest, and the cross-repo contract ──
//
// 0.3.0 makes this package the ENTRY skill plus the installer for the skills
// that ship inside each SDK. Three new failure modes come with that, and each
// one is silent without a test:
//
//   - an SDK ships a skill and the installer does not copy it, so the agent
//     reads this package's pinned guide for a version it does not describe;
//   - a copy goes stale or is edited, and nothing says so;
//   - a rename here breaks a link in an SDK skill that is already published and
//     cannot be edited.

const install = (dir, extra = []) => {
    try {
        return execFileSync('node', [join(root, 'src/bin/install.mjs'), `--dir=${dir}`, '--host=generic', ...extra],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
        return (e.stdout ?? '') + (e.stderr ?? '');
    }
};

// Declared with the other tree helpers, and above every test that calls it.
//
// This file has a top-level `await import` at the `selfDescribesUnreleased` test.
// After a top-level await, node:test runs each subsequent top-level `test()`
// body SYNCHRONOUSLY at registration rather than after the module finishes
// evaluating — so every test below that await sees only the helpers declared
// above it, and one declared further down is in its temporal dead zone. The
// ReferenceError reads as a flake, because the tests above the await pass.
const doctorOn = (d, extra = []) => {
    try {
        return execFileSync('node', [join(root, 'src/bin/doctor.mjs'), d, ...extra],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { return (e.stdout ?? '') + (e.stderr ?? ''); }
};

/** A project with one Langsys package that ships a skill. */
const projectWithSkill = ({ pkg = 'langsys-js-typescript', version = '0.7.0', declares = version,
                            name = 'langsys-typescript', nested = null } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'langsys-tree-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app' }));
    const put = (base, p, v, n) => {
        mkdirSync(join(base, 'skill'), { recursive: true });
        writeFileSync(join(base, 'package.json'), JSON.stringify({ name: p, version: v }));
        writeFileSync(join(base, 'skill', 'SKILL.md'),
            `---\nname: ${n}\ndescription: test\nmetadata:\n  package: ${p}\n  version: ${declares}\n---\n\n# ${n}\n\nbody\n`);
        writeFileSync(join(base, 'skill', 'extra.md'), '# extra\n\nmore\n');
    };
    put(join(dir, 'node_modules', pkg), pkg, version, name);
    if (nested) {
        put(join(dir, 'node_modules', nested.parent, 'node_modules', pkg), pkg, nested.version, name);
        writeFileSync(join(dir, 'node_modules', nested.parent, 'package.json'),
            JSON.stringify({ name: nested.parent, version: '0.6.7' }));
    }
    return dir;
};

test('tree: the installer copies an SDK\'s own skill and records what it copied', () => {
    const dir = projectWithSkill();
    const out = install(dir);

    assert.match(out, /SDK skills: langsys-typescript@0\.7\.0/, 'the install must say what it found');
    for (const f of ['SKILL.md', 'extra.md']) {
        assert.ok(existsSync(join(dir, '.langsys/skills/langsys-typescript', f)),
            `${f} must be copied, not just SKILL.md`);
    }

    const m = JSON.parse(readFileSync(join(dir, '.langsys/skills.json'), 'utf8'));
    const rec = m.skills.find((s) => s.name === 'langsys-typescript');
    assert.ok(rec, 'the manifest must record the skill');
    assert.equal(rec.package, 'langsys-js-typescript');
    assert.equal(rec.declares, '0.7.0');
    assert.equal(rec.installed, '0.7.0');
    // Per-file hashes are what let doctor tell "stale" from "edited". Without
    // them an edited copy is indistinguishable from an up-to-date one.
    assert.equal(Object.keys(rec.files).length, 2, 'every copied file needs a hash');

    rmSync(dir, { recursive: true, force: true });
});

test('tree: a project with no SDK skills says so rather than passing quietly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'langsys-tree-'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app' }));
    const out = install(dir);
    // "none found" and "all installed" must not look the same: the first means
    // the agent falls back to this package's pinned guides, which is a different
    // situation to reason about.
    assert.match(out, /SDK skills: none found/, 'absence must be stated, not implied');
    assert.match(out, /pinned guides/, 'and it must say what the agent will read instead');
    rmSync(dir, { recursive: true, force: true });
});

test('tree: two versions of one core are reported as a project hazard', () => {
    const dir = projectWithSkill({ nested: { parent: 'langsys-js-react', version: '0.6.5' } });
    const out = install(dir);

    assert.match(out, /Two versions of langsys-typescript/, 'the conflict must be named');
    assert.match(out, /0\.7\.0/);
    assert.match(out, /0\.6\.5/);
    assert.match(out, /separate module instances/, 'and explained as a runtime hazard, not a tool quirk');

    const m = JSON.parse(readFileSync(join(dir, '.langsys/skills.json'), 'utf8'));
    assert.equal(m.conflicts.length, 1, 'and recorded for doctor');
    rmSync(dir, { recursive: true, force: true });
});

test('tree: doctor separates a matching skill from a stale one and an edited one', () => {
    const dir = projectWithSkill();
    install(dir);
    const doctor = (d) => {
        try {
            return execFileSync('node', [join(root, 'src/bin/doctor.mjs'), d],
                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (e) { return (e.stdout ?? '') + (e.stderr ?? ''); }
    };

    assert.match(doctor(dir), /skill langsys-typescript@0\.7\.0 matches/, 'a fresh copy must read as matching');

    // STALE: the package moved on, the copy did not.
    const pj = join(dir, 'node_modules/langsys-js-typescript/package.json');
    writeFileSync(pj, JSON.stringify({ name: 'langsys-js-typescript', version: '0.7.1' }));
    const stale = doctor(dir);
    assert.match(stale, /describes 0\.7\.0, but langsys-js-typescript 0\.7\.1 is installed/);
    assert.match(stale, /Re-run/, 'stale must name its fix');

    // EDITED: the copy is no longer the SDK's text. Re-installing would discard
    // the edit, so this must NOT be reported as merely stale.
    writeFileSync(join(dir, '.langsys/skills/langsys-typescript/extra.md'), '# extra\n\ntampered\n');
    const edited = doctor(dir);
    assert.match(edited, /no longer match what was installed/);
    assert.match(edited, /will discard these edits/, 'edited must warn before the fix destroys work');

    rmSync(dir, { recursive: true, force: true });
});

/**
 * A Composer project with one Langsys package that ships a skill.
 *
 * Laid out the way Composer really lays it out, which is the whole point of the
 * fixture: the package's own composer.json has NO `version` key, and the
 * installed version exists only in vendor/composer/installed.json, recorded as
 * the git tag — so with a leading `v` that the skill's frontmatter does not have.
 */
const composerProjectWithSkill = ({ pkg = 'langsys/langsys-php', recorded = 'v2.0.1',
                                    declares = '2.0.1', name = 'langsys-php' } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'langsys-vendor-'));
    writeFileSync(join(dir, 'composer.json'),
        JSON.stringify({ name: 'app/app', require: { [pkg]: `^${declares}` } }));
    const base = join(dir, 'vendor', ...pkg.split('/'));
    mkdirSync(join(base, 'skill'), { recursive: true });
    writeFileSync(join(base, 'composer.json'), JSON.stringify({ name: pkg, type: 'library' }));
    writeFileSync(join(base, 'skill', 'SKILL.md'),
        `---\nname: ${name}\ndescription: test\nmetadata:\n  package: ${pkg}\n  version: ${declares}\n---\n\n# ${name}\n\nbody\n`);
    writeFileSync(join(base, 'skill', 'extra.md'), '# extra\n\nmore\n');
    mkdirSync(join(dir, 'vendor', 'composer'), { recursive: true });
    const setRecorded = (v) => writeFileSync(join(dir, 'vendor', 'composer', 'installed.json'),
        JSON.stringify({ packages: [{ name: pkg, version: v, version_normalized: `${v.replace(/^v/, '')}.0` }],
                         dev: false, 'dev-package-names': [] }));
    setRecorded(recorded);
    return { dir, setRecorded };
};

test('tree: a Composer package\'s installed version is read from installed.json', () => {
    // The package's own composer.json carries no version, so this is the only
    // place it exists. Reading it from the manifest instead left `installed`
    // null and doctor announced a match against nothing — a pass that could not
    // have failed, on the one comparison the check exists to make.
    const { dir } = composerProjectWithSkill();
    try {
        const out = install(dir);
        // Reads the SKILL's declared version, so it holds with or without the
        // installed.json read — it is here to pin the report line, not the fix.
        assert.match(out, /SDK skills: langsys-php@2\.0\.1/, 'the install must name the skill it found');

        const m = JSON.parse(readFileSync(join(dir, '.langsys/skills.json'), 'utf8'));
        const rec = m.skills.find((s) => s.name === 'langsys-php');
        assert.ok(rec, 'the manifest must record the skill');
        assert.equal(rec.package, 'langsys/langsys-php');
        assert.equal(rec.installed, '2.0.1',
            'the installed version must come from installed.json, and without Composer\'s `v`');

        // Both sides bare: Composer records the TAG, so an unstripped `v` would
        // make this line read `matches langsys/langsys-php v2.0.1`. (Doctor's
        // Packagist line quotes the tag as Packagist gives it, `v2.0.1`, which
        // is correct there — so this assertion is on the skill line only.)
        const skillLine = doctorOn(dir).split('\n').find((l) => /skill langsys-php/.test(l)) ?? '';
        assert.match(skillLine, /skill langsys-php@2\.0\.1 matches langsys\/langsys-php 2\.0\.1$/,
            'a correct install must read as matching, with a bare version on both sides');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('tree: doctor flags a Composer skill left behind by its package', () => {
    const { dir, setRecorded } = composerProjectWithSkill();
    try {
        install(dir);
        // The package moved on, the copy did not. Only installed.json changes —
        // which is exactly what `composer update` does to a vendor tree.
        setRecorded('v2.0.2');
        const stale = doctorOn(dir);
        assert.match(stale, /describes 2\.0\.1, but langsys\/langsys-php 2\.0\.2 is installed/,
            'a stale PHP skill must be named, not passed over for want of a version to compare');
        assert.match(stale, /Re-run/, 'stale must name its fix');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('tree: a Composer skill shipped out of step with its own package is flagged', () => {
    // installed.json and SKILL.md disagree at install time: the SDK tagged a
    // release whose skill declares another version. That is the SDK's bug, not
    // the project's, so it must not read as "re-run the installer".
    const { dir } = composerProjectWithSkill({ recorded: 'v2.0.2', declares: '2.0.1' });
    try {
        install(dir);
        const d = doctorOn(dir);
        assert.match(d, /declares 2\.0\.1 but ships inside langsys\/langsys-php 2\.0\.2/);
        assert.match(d, /Trust the package, report the skill/, 'and it must say whose bug it is');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('tree: composerInstalledVersions reads every shape Composer writes', () => {
    // The fixture above exercises one shape. These are the others, and two of
    // them changed behaviour in this file: a bare version must not be mangled by
    // the `v` strip, and `dev-main` must survive it intact so the caller can see
    // that it is not a version at all.
    const dir = mkdtempSync(join(tmpdir(), 'langsys-cv-'));
    const write = (obj) => {
        mkdirSync(join(dir, 'vendor', 'composer'), { recursive: true });
        writeFileSync(join(dir, 'vendor', 'composer', 'installed.json'),
            typeof obj === 'string' ? obj : JSON.stringify(obj));
    };
    try {
        assert.equal(composerInstalledVersions(dir).size, 0, 'no file at all must read as empty, not throw');

        write('{ not json');
        assert.equal(composerInstalledVersions(dir).size, 0, 'unparseable must read as empty, not throw');

        // Composer 2.
        write({ packages: [{ name: 'langsys/langsys-php', version: 'v2.0.1' }], dev: false });
        assert.equal(composerInstalledVersions(dir).get('langsys/langsys-php'), '2.0.1');

        // Composer 1 wrote a bare array.
        write([{ name: 'langsys/langsys-php', version: 'v1.3.1' }]);
        assert.equal(composerInstalledVersions(dir).get('langsys/langsys-php'), '1.3.1',
            'Composer 1\'s bare array must be read too');

        // Shapes the strip must leave alone.
        write({ packages: [
            { name: 'a/bare', version: '2.0.1' },
            { name: 'a/dev', version: 'dev-main' },
            { name: 'a/devv', version: 'dev-v2' },
            { name: 'a/rc', version: 'v1.0.0-rc1' },
            { name: 'a/pre', version: '1.0.0-beta.1' },
            { name: 'a/alias', version: '9999999-dev' },
            { name: 'a/nameless' },
        ] });
        const m = composerInstalledVersions(dir);
        assert.equal(m.get('a/bare'), '2.0.1');
        assert.equal(m.get('a/dev'), 'dev-main', 'a branch install is not a version and must not be rewritten');
        assert.equal(m.get('a/devv'), 'dev-v2', 'the strip anchors on a leading v, not any v');
        assert.equal(m.get('a/rc'), '1.0.0-rc1');
        assert.equal(m.get('a/pre'), '1.0.0-beta.1');
        assert.equal(m.get('a/alias'), '9999999-dev');
        assert.ok(!m.has('a/nameless'), 'an entry with no version must be skipped, not stored as undefined');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('tree: a Composer dev checkout is not reported as the SDK shipping a bad skill', () => {
    // `dev-main` is what Composer records for a branch or path install, which is
    // how the PHP SDK's own lane works locally. It carries no version, so
    // cmpVersion reads it as 0 and the out-of-step branch fires — telling the
    // agent to report a bug in the SDK that does not exist.
    const { dir } = composerProjectWithSkill({ recorded: 'dev-main' });
    try {
        install(dir);
        const d = doctorOn(dir);
        assert.ok(!/out of step|report the skill/.test(d),
            'a dev checkout must not be reported as the SDK shipping a mismatched skill');
        assert.match(d, /development checkout \(dev-main\)/, 'it must say what it saw');
        assert.match(d, /treat the skill as unverified/, 'and that the comparison did not happen');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('tree: doctor says so when it cannot read the installed version at all', () => {
    // A hand-vendored tree, a custom `config.vendor-dir`, or an unreadable file:
    // the version is unknown. Reporting "matches" there asserts agreement
    // between a version and an absence, which is a pass that cannot fail.
    const { dir } = composerProjectWithSkill();
    try {
        install(dir);
        rmSync(join(dir, 'vendor', 'composer', 'installed.json'));
        const d = doctorOn(dir);
        assert.ok(!/skill langsys-php@2\.0\.1 matches/.test(d),
            'an unknown version must not be reported as a match');
        assert.match(d, /could not read the installed version of langsys\/langsys-php/);
        assert.match(d, /NOT checked against it/, 'and it must say the comparison did not happen');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('tree: a manifest that recorded no version is told to re-install, not called a match', () => {
    // The upgrade path from 0.3.0, which could not read a Composer version: the
    // manifest on disk has `installed: null` while the package is readable now.
    const { dir } = composerProjectWithSkill();
    try {
        install(dir);
        const p = join(dir, '.langsys', 'skills.json');
        const m = JSON.parse(readFileSync(p, 'utf8'));
        m.skills.find((s) => s.name === 'langsys-php').installed = null;
        writeFileSync(p, JSON.stringify(m));
        const d = doctorOn(dir);
        assert.match(d, /copied without recording which version/);
        assert.match(d, /Re-run/, 'and it must name the fix');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('the installer rejects a bare path instead of writing to the current directory', () => {
    // `doctor <path>` and `scan <path>` both work, so `install <path>` is the
    // natural thing to type. It used to be dropped and the payload written to
    // cwd — which installed this repo's own payload into this repo during a
    // review. The tool that writes files must not guess where.
    const dir = mkdtempSync(join(tmpdir(), 'langsys-stray-'));
    try {
        let code = 0, out = '';
        try {
            execFileSync('node', [join(root, 'src/bin/install.mjs'), dir],
                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], cwd: dir });
        } catch (e) { code = e.status; out = (e.stdout ?? '') + (e.stderr ?? ''); }

        assert.equal(code, 2, 'a bare path must be an error, not a silent default to cwd');
        assert.match(out, /unexpected argument/);
        assert.match(out, new RegExp(`--dir=${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
            'and it must show the command the user meant');
        assert.ok(!existsSync(join(dir, '.langsys')),
            'nothing may be written when the target was ambiguous');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('tree: the preamble source exists, and the entry skill does not carry a copy', () => {
    const src = readFileSync(join(root, 'src/skill/preamble.md'), 'utf8');
    assert.match(src, /<!-- langsys-skill-preamble:start -->/);
    assert.match(src, /<!-- langsys-skill-preamble:end -->/);
    assert.match(src, /docs\.langsys\.dev\/skill\/langsys\//, 'the template must embed the entry skill URL');
    assert.match(src, /npx langsys-skill install/, 'and the fallback command');

    // The preamble says "read `langsys` first". The entry skill IS langsys, so a
    // copy here would tell an agent already reading it to go and read it.
    const skill = readFileSync(join(root, 'src/skill/SKILL.md'), 'utf8');
    assert.ok(!/langsys-skill-preamble:start/.test(skill),
        'the entry skill must not carry the preamble it is the destination of');
});

test('tree: the contract check catches a drifted preamble and a dangling inbound link', () => {
    // `--source` so this asserts OUR checker against OUR fixture.
    //
    // The aggregate run also walks sibling working trees, which made two things
    // wrong at once: a drift in another repo turned this repo's suite red for a
    // change nobody here can make, and a failing assertion mid-test left the
    // fixture on disk, so every later `npm run contract` and the CI step
    // reported a violation with no connection to the code. Hence --source, and
    // hence try/finally.
    const contract = (sourceDir) => {
        try {
            return { out: execFileSync('node',
                [join(root, 'src/bin/skill-contract.mjs'), `--source=${sourceDir}`],
                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), code: 0 };
        } catch (e) { return { out: (e.stdout ?? '') + (e.stderr ?? ''), code: e.status }; }
    };

    const sdk = mkdtempSync(join(tmpdir(), 'langsys-fixture-sdk-'));
    try {
        const canonical = readFileSync(join(root, 'src/skill/preamble.md'), 'utf8')
            .match(/<!-- langsys-skill-preamble:start -->[\s\S]*?<!-- langsys-skill-preamble:end -->/)[0];

        // 1. Good copy, and a link with sentence-ending punctuation — the shape
        //    the preamble itself uses, and the one a greedy URL match gets wrong.
        writeFileSync(join(sdk, 'SKILL.md'),
            `---\nname: langsys-fixture\n---\n\n${canonical}\n\nSee https://docs.langsys.dev/skill/langsys/projects-and-keys.md.\n`);
        let r = contract(sdk);
        assert.equal(r.code, 0, 'a correct copy and a punctuated link must pass');
        assert.match(r.out, /0 violation/);

        // 2. Drifted preamble.
        writeFileSync(join(sdk, 'SKILL.md'), `---\nname: langsys-fixture\n---\n\n${canonical.replace('never skip a step', 'skip as you like')}\n`);
        r = contract(sdk);
        assert.equal(r.code, 1, 'a drifted copy must fail');
        assert.match(r.out, /differs from this package's source/);

        // 3. A link into a path this payload does not have. This is the one that
        //    matters most: the SDK skill is published and cannot be edited, so
        //    the rename has to be caught here.
        writeFileSync(join(sdk, 'SKILL.md'),
            `---\nname: langsys-fixture\n---\n\n${canonical}\n\nSee https://docs.langsys.dev/skill/langsys/renamed-away.md\n`);
        r = contract(sdk);
        assert.equal(r.code, 1, 'a dangling inbound link must fail');
        assert.match(r.out, /does not exist in src\/skill/);

        // 4. Nothing to check must NOT read as a pass, in either output format.
        //    The JSON branch used to exit 0 here, which is the green-run-that-
        //    verified-nothing this whole check exists to prevent.
        const empty = mkdtempSync(join(tmpdir(), 'langsys-empty-'));
        try {
            assert.equal(contract(empty).code, 2, 'zero sources must exit 2, not 0');
            let code = 0;
            try {
                execFileSync('node', [join(root, 'src/bin/skill-contract.mjs'), '--json', `--source=${empty}`],
                    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
            } catch (e) { code = e.status; }
            assert.equal(code, 2, '--json must exit 2 on zero sources too');
        } finally {
            rmSync(empty, { recursive: true, force: true });
        }
    } finally {
        // Unconditional: a fixture left in the tree by a failing assertion makes
        // every later run report a violation that has nothing to do with the code.
        rmSync(sdk, { recursive: true, force: true });
    }
});

test('tree: every pinned guide names the version it was verified against', () => {
    // The folder's whole purpose. A guide without a pin reads as current, and
    // "current" is exactly what it is not.
    const dir = join(root, 'src/skill/pinned');
    const walk = (d, out = []) => {
        for (const e of readdirSync(d, { withFileTypes: true })) {
            const p = join(d, e.name);
            if (e.isDirectory()) walk(p, out);
            else if (e.name.endsWith('.md') && e.name !== 'README.md') out.push(p);
        }
        return out;
    };
    for (const f of walk(dir)) {
        const txt = readFileSync(f, 'utf8');
        assert.match(txt, /\*\*Pinned guide\.\*\*/, `${f} must carry the pinned banner`);
        assert.match(txt, /\d+\.\d+(\.\d+)?/, `${f} must name a version`);
    }
});

test('tree: the payload keeps React and Vue on one core, and routes them by the core they resolve', () => {
    // Measured: React 0.6.7 + a direct core 0.7.0 install yields TWO cores, two
    // catalogs and two registration queues, with nothing erroring; so does React
    // 0.7.0 beside a direct core 0.7.3. React 0.7 and Vue 0.3 resolve core 0.7,
    // so the blanket "never route React/Vue to langsys-typescript" became wrong
    // for them, and stays right for React 0.6 and Vue 0.2.
    const txt = readFileSync(join(root, 'src/skill/sdk-versions.md'), 'utf8');
    assert.match(txt, /keep one copy of the core/i);
    assert.match(txt, /separate module instances/i);
    assert.match(txt, /deduped/, 'must say how to check for one copy');
    assert.match(txt, /`langsys-js-react` \*\*0\.7\.x or 1\.x\*\* \| `langsys-typescript`/,
        'React 0.7 and 1.x must be routed to the core skill');
    assert.match(txt, /exactly \*\*0\.6\.7\*\* \| \[pinned\/react\.md\]/,
        'React 0.6.7 must stay on its pinned guide');
    assert.match(txt, /Never mix the two cores' guidance/);
});

// ── Review fixes: each of these fails without its fix ─────────────────────────

test('tree: uninstalling an SDK removes its copied skill', () => {
    // Without pruning the copy is wrong in BOTH directions at once: the agent
    // can still read a skill for a package the project does not have, and doctor
    // cannot see it, because its orphan check walks the manifest and the manifest
    // no longer lists it. Simultaneously live and invisible is the exact inverse
    // of "a copy goes stale visibly", which the copy-not-link design rests on.
    const dir = projectWithSkill();
    install(dir);
    const copied = join(dir, '.langsys/skills/langsys-typescript');
    assert.ok(existsSync(copied), 'precondition: the skill was copied');

    rmSync(join(dir, 'node_modules/langsys-js-typescript'), { recursive: true, force: true });
    const out = install(dir);

    assert.ok(!existsSync(copied),
        'the copy must be removed when its package is gone — a manifest with no entry for it '
        + 'means doctor can never report it');
    assert.match(out, /no longer installed/, 'and the removal must be reported, not silent');

    const m = JSON.parse(readFileSync(join(dir, '.langsys/skills.json'), 'utf8'));
    assert.deepEqual(m.skills, [], 'and the manifest must agree');
    rmSync(dir, { recursive: true, force: true });
});

test('tree: pruning only removes copies this installer recorded', () => {
    // The manifest is the record of what we wrote, so it is the only safe licence
    // to delete. A directory under skills/ that we never claimed could be someone
    // else's skill, and guessing from the name would eventually delete one.
    const dir = projectWithSkill();
    install(dir);
    const theirs = join(dir, '.langsys/skills/somebody-elses-skill');
    mkdirSync(theirs, { recursive: true });
    writeFileSync(join(theirs, 'SKILL.md'), '# not ours\n');

    rmSync(join(dir, 'node_modules/langsys-js-typescript'), { recursive: true, force: true });
    install(dir);

    assert.ok(existsSync(join(theirs, 'SKILL.md')),
        'a skill directory this installer never wrote must survive a prune');
    rmSync(dir, { recursive: true, force: true });
});

test('tree: doctor finds the manifest a --global install wrote', () => {
    // install --global writes the manifest under HOME, and the installer's own
    // closing line runs doctor with no argument — so reading only the project
    // path made the documented happy path report "no skill has been installed"
    // and advise re-running the installer that had just succeeded.
    const home = mkdtempSync(join(tmpdir(), 'langsys-home-'));
    const proj = projectWithSkill();
    try {
        execFileSync('node', [join(root, 'src/bin/install.mjs'), '--global', '--host=generic'],
            { encoding: 'utf8', cwd: proj, env: { ...process.env, HOME: home },
              stdio: ['ignore', 'pipe', 'pipe'] });
        assert.ok(existsSync(join(home, '.langsys/skills.json')), 'precondition: manifest is under HOME');

        const out = execFileSync('node', [join(root, 'src/bin/doctor.mjs'), proj],
            { encoding: 'utf8', env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });

        assert.match(out, /skill langsys-typescript@0\.7\.0 matches/,
            'doctor must resolve the globally-installed manifest');
        assert.ok(!/ship a skill, but none has been installed/.test(out),
            'and must not advise re-running an install that already succeeded');
    } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(proj, { recursive: true, force: true });
    }
});

test('tree: doctor checks the pins that are not npm bindings, and never stays silent', () => {
    // PINNED carried entries for langsys-js-server and the Laravel package that
    // nothing read: the only lookup sat inside a loop over four hardcoded binding
    // names. So the two packages whose guides claim an exact version got no check
    // at all, while those guides ship as authoritative.
    const dir = mkdtempSync(join(tmpdir(), 'langsys-pins-'));
    try {
        writeFileSync(join(dir, 'package.json'), JSON.stringify({
            name: 'app', dependencies: { 'langsys-js-server': '^0.1.0' },
        }));
        mkdirSync(join(dir, 'node_modules/langsys-js-server'), { recursive: true });
        writeFileSync(join(dir, 'node_modules/langsys-js-server/package.json'),
            JSON.stringify({ name: 'langsys-js-server', version: '0.2.0' }));

        const out = doctorOn(dir);
        assert.match(out, /langsys-js-server@0\.2\.0 is outside the pinned guide \(0\.1\.0\)/,
            'a pinned package that is not a binding must still be checked');
        assert.match(out, /README/, 'and must be routed to the package README');

        // Laravel, which lives in composer and whose resolved version is in the lock.
        writeFileSync(join(dir, 'composer.json'), JSON.stringify({
            require: { 'langsys/langsys-php-laravel': '^1.0' },
        }));
        writeFileSync(join(dir, 'composer.lock'), JSON.stringify({
            packages: [{ name: 'langsys/langsys-php-laravel', version: 'v1.0.0' }],
        }));
        assert.match(doctorOn(dir), /langsys-php-laravel@1\.0\.0 matches the pinned guide/,
            'the Laravel pin must be read from the lock file');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

/**
 * A React project laid out on disk: the binding at `react`, declaring `declares`
 * on the core, with the core hoisted at `top` and, optionally, nested at `nested`.
 */
const reactOnCore = ({ react, declares, top, nested = null }) => {
    const dir = mkdtempSync(join(tmpdir(), 'langsys-react-core-'));
    const put = (rel, json) => {
        mkdirSync(join(dir, rel), { recursive: true });
        writeFileSync(join(dir, rel, 'package.json'), JSON.stringify(json));
    };
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
        name: 'app', dependencies: { react: '^18.0.0', 'langsys-js-react': `^${react}` },
    }));
    put('node_modules/react', { name: 'react', version: '18.3.1' });
    put('node_modules/langsys-js-react', {
        name: 'langsys-js-react', version: react, dependencies: { 'langsys-js-typescript': declares },
    });
    if (top) put('node_modules/langsys-js-typescript', { name: 'langsys-js-typescript', version: top });
    if (nested) put('node_modules/langsys-js-react/node_modules/langsys-js-typescript',
        { name: 'langsys-js-typescript', version: nested });
    return dir;
};

test('tree: a React binding past its pin on core 0.7 is routed to langsys-typescript, one on 0.6 is not', () => {
    // React 0.7.0 and Vue 0.3.0 resolve core 0.7, whose skill the installer copies
    // in. Telling such a project only "read the README" leaves the core half of
    // the guidance unnamed; telling a 0.6 project to read langsys-typescript is
    // the silent cross-core substitution the pinned guides exist to prevent.
    const on07 = reactOnCore({ react: '0.7.0', declares: '^0.7.4', top: '0.7.5' });
    const on06 = reactOnCore({ react: '0.6.8', declares: '^0.6.5', top: '0.6.5' });
    try {
        const a = doctorOn(on07);
        assert.match(a, /langsys-js-react@0\.7\.0 is outside the pinned guide \(0\.6\.7\)/);
        assert.match(a, /runs on core 0\.7\.5: read the langsys-typescript skill for the core/,
            'a binding past its pin on core 0.7 must be sent to the core skill');
        assert.match(a, /The langsys-typescript skill describes this core/);

        const b = doctorOn(on06);
        assert.match(b, /langsys-js-react@0\.6\.8 is outside the pinned guide/);
        assert.doesNotMatch(b, /read the langsys-typescript skill for the core/,
            'a binding on core 0.6 must never be sent to the 0.7 core skill');
        assert.match(b, /Do not read the langsys-typescript skill for this app/);
    } finally {
        rmSync(on07, { recursive: true, force: true });
        rmSync(on06, { recursive: true, force: true });
    }
});

test('tree: two copies of the core get the fix their ranges allow', () => {
    // Measured: react 0.7.0 beside a direct core 0.7.3 nests its own 0.7.5, and a
    // range both accept dedupes them. A 0.6 binding beside core 0.7 cannot share
    // one, so there the only fix is dropping the direct dependency.
    const same = reactOnCore({ react: '0.7.0', declares: '^0.7.4', top: '0.7.3', nested: '0.7.5' });
    const cross = reactOnCore({ react: '0.6.7', declares: '^0.6.5', top: '0.7.0', nested: '0.6.5' });
    // Measured 2026-12-12: react 1.7.1 (^1.7.9) beside a direct ^0.7.6 nests 1.7.9
    // over a hoisted 0.7.8. Different minors, yet the fix is the binding's range.
    const onex = reactOnCore({ react: '1.7.1', declares: '^1.7.9', top: '0.7.8', nested: '1.7.9' });
    try {
        const c = doctorOn(onex);
        assert.match(c, /runs on core 1\.7\.9 while the project also has core 0\.7\.8/);
        assert.match(c, /a range langsys-js-react's own \^1\.7\.9 accepts/,
            'an older direct core across the 1.x renumbering is fixed by the binding\'s range');
        assert.doesNotMatch(c, /not reachable from a binding/,
            'dropping the core is the wrong fix when the direct copy is the older one');

        const a = doctorOn(same);
        assert.match(a, /runs on core 0\.7\.5 while the project also has core 0\.7\.3/);
        assert.match(a, /a range langsys-js-react's own \^0\.7\.4 accepts/,
            'within one minor the fix is a range that dedupes');
        assert.doesNotMatch(a, /not reachable from a binding/);

        const b = doctorOn(cross);
        assert.match(b, /runs on core 0\.6\.5 while the project also has core 0\.7\.0/);
        assert.match(b, /not reachable from a binding on core 0\.6\.5/,
            'across minors the direct dependency has to go');
        assert.doesNotMatch(b, /accepts, so that/);
    } finally {
        rmSync(same, { recursive: true, force: true });
        rmSync(onex, { recursive: true, force: true });
        rmSync(cross, { recursive: true, force: true });
    }
});

test('tree: a package with no pinned guide here is told so, not met with silence', () => {
    // Dropping the old `ok()` left bindings absent from PINNED with no output at
    // all, and the nested-core loop skips the core itself — so a vanilla-TS
    // project learned nothing about which guidance applies. Silence is the state
    // every check in that file exists to prevent, and the one that looks like a pass.
    const dir = projectWithSkill();
    try {
        writeFileSync(join(dir, 'package.json'), JSON.stringify({
            name: 'app', dependencies: { 'langsys-js-typescript': '^0.7.0' },
        }));
        const out = doctorOn(dir);
        assert.match(out, /langsys-js-typescript@0\.7\.0: no pinned guide here/);
        assert.match(out, /read its own skill/i, 'and must say where guidance comes from instead');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('tree: a non-UTF-8 asset in an SDK skill survives the copy', () => {
    // filesUnder copies every file, not just markdown, so a diagram or image goes
    // with it. Reading those as UTF-8 replaces bytes with U+FFFD, and since the
    // manifest hashes raw bytes the copy could never match — doctor would report
    // it as EDITED forever, on a file nobody touched, and advise a re-install that
    // cannot fix it.
    const dir = projectWithSkill();
    try {
        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xd8, 0x00, 0x01]);
        writeFileSync(join(dir, 'node_modules/langsys-js-typescript/skill/diagram.png'), png);
        install(dir);

        const copy = readFileSync(join(dir, '.langsys/skills/langsys-typescript/diagram.png'));
        assert.ok(copy.equals(png), 'the asset must be copied byte for byte');
        assert.ok(!/no longer match what was installed/.test(doctorOn(dir)),
            'and must not read as edited on a copy nobody touched');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('drift: the type surface follows re-exports under either quote style', () => {
    // The regression this guards is the one that prompted the fix: 0.7.0's build
    // moved TFunction into a content-hashed chunk, the guard read only the entry
    // file, and it reported the t() signature as changed when it was identical.
    //
    // Quote style is a bundler formatting setting, not an API fact. Keying on one
    // would put that false alarm a config change away — and it would come back
    // naming the most load-bearing claim in the skill, which is the fastest way
    // to teach a reader to ignore the guard.
    const mk = (quote) => {
        const d = mkdtempSync(join(tmpdir(), 'langsys-dts-'));
        mkdirSync(join(d, 'dist'), { recursive: true });
        writeFileSync(join(d, 'dist/index.d.ts'),
            `import { K as TFunction } from ${quote}./pure-ABC123.js${quote};\nexport { TFunction };\n`);
        writeFileSync(join(d, 'dist/pure-ABC123.d.ts'),
            'interface TFunction {\n  <P extends string>(phrase: P, category: string, ...args: TArgs<P>): string;\n}\n');
        return d;
    };

    for (const quote of ["'", '"']) {
        const d = mk(quote);
        try {
            const surface = typeSurface(d);
            assert.match(surface, /\(phrase: P, category: string/,
                `a re-export written with ${quote} must be followed`);
        } finally {
            rmSync(d, { recursive: true, force: true });
        }
    }

    // CONTROL: the walk must not claim to have found a type that is absent, or
    // the assertion above would pass on an empty surface.
    const bare = mkdtempSync(join(tmpdir(), 'langsys-dts-'));
    try {
        mkdirSync(join(bare, 'dist'), { recursive: true });
        writeFileSync(join(bare, 'dist/index.d.ts'), 'export {};\n');
        assert.doesNotMatch(typeSurface(bare), /\(phrase: P, category: string/);
    } finally {
        rmSync(bare, { recursive: true, force: true });
    }
});

test('lint: a correct-code negative tolerates a WARNING but not an error', () => {
    // `no-init-apiurl` is a warning precisely because it cannot see which core an
    // app resolved, so it fires on code that is correct on 0.7. The negatives mean
    // "nothing here is wrong", which is a claim about errors — so they must read
    // an advisory warning as clean, or the first such rule turns a dozen
    // correct-code assertions red.
    //
    // This also pins the helper: severity appears only on the HEADER line, with a
    // dozen lines of source context and note text after it, so a per-line filter
    // keeps the body and compares non-empty against ''.
    const warnOnly = fixture('w', "LangsysApp.init({ projectid: 'p', apiUrl: 'http://x' });\n", '.ts');
    const raw = sg([warnOnly.file]);
    assert.match(raw, /^warning\[langsys-no-init-apiurl/m, 'precondition: this fixture warns');
    assert.ok(raw.split('\n').length > 3, 'precondition: a finding spans several lines');
    assert.equal(sgErrors([warnOnly.file]), '', 'a warning alone must read as clean');

    const alsoWrong = fixture('e', "const x = t('Based on <strong>5</strong> reviews');\n", '.ts');
    assert.match(sgErrors([alsoWrong.file]), /^error\[/m, 'but an error must still come through');
});

test('the write-answer symptom tree distinguishes unset from the three ways it is false', () => {
    // Corrected after the TypeScript lane's branch review, and re-measured here
    // on published core 0.7.0 with the network stubbed: in a browser a refused or
    // unconfigured init() sets the answer to FALSE, not unset. The first version
    // of this tree read an unset answer as "init never authorized", which sent a
    // reader to check an allow-list for a fault that was actually a missing key.
    //
    // The load-bearing part is that `false` alone is ambiguous between three
    // faults, so the tree must name a discriminator rather than a verdict.
    const txt = readFileSync(join(root, 'src/skill/projects-and-keys.md'), 'utf8');

    assert.match(txt, /isConfigured\(\)/,
        'the tree must name the discriminator that separates the three false cases');
    assert.match(txt, /authorization was REFUSED/i,
        'a refused init must be its own branch, not folded into the server refusing a key');
    // Tolerant of the tree's gutter: this sentence wraps across two lines with a
    // `│` and padding between them, so an exact phrase match would be asserting
    // the line width rather than the claim.
    assert.match(txt, /only[\s│]*ever set in a browser/i,
        'and the server case must say the answer is permanently unset there');

    // The unset branch must NOT claim init failed — that was the defect.
    const unsetBranch = txt.slice(txt.indexOf('UNSET'), txt.indexOf('is FALSE'));
    assert.match(unsetBranch, /has not been called, or has not finished/,
        'unset means init has not finished, not that it failed');
    assert.ok(!/never authorized/i.test(unsetBranch),
        'unset must not be described as a failed authorization');

    // And the measured table has to be present, since the three-way ambiguity is
    // the kind of claim that gets "simplified" back out by a later editor.
    assert.match(txt, /no credentials\s+false\s+false\s+false/,
        'the measured states must be recorded, not just described');
    assert.match(txt, /credentials, authorization refused\s+false\s+false\s+true/);
});

test('tree: a directory link fails the pre-release gate and is reported in the sweep', () => {
    // Severity by MODE, because the mode says whether the link can still be
    // fixed. --source is a lane gating its own skill before it ships, so the gate
    // should make it fail; the aggregate sweep looks at packages already
    // published and uneditable, where Docs' per-directory index backstops it.
    // A missing path is nothing's to backstop, so it fails in both.
    const canonical = readFileSync(join(root, 'src/skill/preamble.md'), 'utf8')
        .match(/<!-- langsys-skill-preamble:start -->[\s\S]*?<!-- langsys-skill-preamble:end -->/)[0];
    const skillFor = (link) =>
        `---\nname: langsys-fixture\n---\n\n${canonical}\n\nSee ${link}\n`;
    const run = (args) => {
        try {
            return { out: execFileSync('node', [join(root, 'src/bin/skill-contract.mjs'), ...args],
                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), code: 0 };
        } catch (e) { return { out: (e.stdout ?? '') + (e.stderr ?? ''), code: e.status }; }
    };

    // ── Mode 1: --source, a lane gating its own unreleased skill ──────────────
    const sdk = mkdtempSync(join(tmpdir(), 'langsys-dirlink-'));
    try {
        writeFileSync(join(sdk, 'SKILL.md'), skillFor('https://docs.langsys.dev/skill/langsys/pinned/'));
        let r = run([`--source=${sdk}`]);
        assert.equal(r.code, 1, 'a directory link must FAIL the pre-release gate');
        assert.match(r.out, /a DIRECTORY/);
        assert.match(r.out, /has not shipped yet, so fix it here/,
            'and must say why this mode is strict');

        // A missing path: a violation here too.
        writeFileSync(join(sdk, 'SKILL.md'), skillFor('https://docs.langsys.dev/skill/langsys/not-a-real-page.md'));
        assert.equal(run([`--source=${sdk}`]).code, 1, 'a missing path must fail the gate');

        // CONTROL: a link naming a real page must pass, or the two above would be
        // indistinguishable from the mode refusing everything.
        writeFileSync(join(sdk, 'SKILL.md'), skillFor('https://docs.langsys.dev/skill/langsys/projects-and-keys.md'));
        assert.equal(run([`--source=${sdk}`]).code, 0, 'a link naming a page must pass');
    } finally {
        rmSync(sdk, { recursive: true, force: true });
    }

    // ── Mode 2: the aggregate sweep over already-published packages ───────────
    // Planted where the sweep looks. try/finally unconditionally: a fixture left
    // in the tree makes every later contract run report an unrelated violation.
    const planted = join(root, 'node_modules', 'langsys-fixture-published', 'skill');
    try {
        mkdirSync(planted, { recursive: true });
        writeFileSync(join(planted, 'SKILL.md'), skillFor('https://docs.langsys.dev/skill/langsys/pinned/'));
        let r = run([]);
        assert.equal(r.code, 0, 'a directory link must NOT fail the sweep over published packages');
        assert.match(r.out, /a DIRECTORY/, 'but it must still be reported');
        assert.match(r.out, /worth raising with that lane/i);

        // A missing path still fails, even in the lenient mode.
        writeFileSync(join(planted, 'SKILL.md'), skillFor('https://docs.langsys.dev/skill/langsys/not-a-real-page.md'));
        r = run([]);
        assert.equal(r.code, 1, 'a missing path must be a violation in the sweep too');
        assert.match(r.out, /does not exist in src\/skill/);
    } finally {
        rmSync(join(root, 'node_modules', 'langsys-fixture-published'), { recursive: true, force: true });
    }
});

test('install: gemini installs SKILL.md skills under .agents/skills and routes /langsys to them', () => {
    const home = mkdtempSync(join(tmpdir(), 'langsys-gemini-'));
    const proj = projectWithSkill();
    const run = (args, cwd = proj) => execFileSync('node', [join(root, 'src/bin/install.mjs'), ...args],
        { encoding: 'utf8', cwd, env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });

    try {
        run(['-g', '--host=gemini']);
        run([`--dir=${proj}`, '--host=gemini']);

        for (const [label, rootDir, skillBase, wantBin, avoidBin, wantSkillsRoot] of [
            ['global', home, join(home, '.agents/skills'), /node ~\/\.langsys\/bin\//, /node \.langsys\/bin\//, '~/.agents/skills'],
            ['project', proj, join(proj, '.agents/skills'), /node \.langsys\/bin\//, /~\/\.langsys\/bin\//, '.agents/skills'],
        ]) {
            // Entry skill + standalone scan/doctor shims + discovered SDK skill.
            for (const n of ['langsys', 'langsys-scan', 'langsys-doctor', 'langsys-typescript']) {
                const f = join(skillBase, n, 'SKILL.md');
                assert.ok(existsSync(f), `${label}: ${n} must be installed under .agents/skills`);
                const t = readFileSync(f, 'utf8');
                assert.match(t, new RegExp(`^---\\nname: ${n}\\n`), `${label}/${n}: frontmatter name must match dir`);
            }
            assert.ok(existsSync(join(skillBase, 'langsys-typescript/extra.md')),
                `${label}: SDK skill companion files must also be copied`);

            for (const n of ['langsys', 'langsys-scan', 'langsys-doctor']) {
                const t = readFileSync(join(skillBase, n, 'SKILL.md'), 'utf8');
                assert.match(t, wantBin, `${label}/${n}: tool paths must match install scope`);
                assert.doesNotMatch(t, avoidBin, `${label}/${n}: must not leak the other scope`);

                // Custom slash command routes to SKILL.md rather than duplicating CORE() or shims.
                const tomlPath = join(rootDir, '.gemini/commands', `${n}.toml`);
                assert.ok(existsSync(tomlPath), `${label}: ${n}.toml slash command must be installed`);
                const toml = readFileSync(tomlPath, 'utf8');
                assert.ok(toml.includes(`(${wantSkillsRoot}/${n}/SKILL.md)`),
                    `${label}: ${n}.toml must point at (${wantSkillsRoot}/${n}/SKILL.md)`);
                assert.ok(toml.length < 600, `${label}: ${n}.toml must stay a thin router, not inline CORE()`);
            }

            // Fresh install must not create always-on GEMINI.md rules anywhere.
            assert.ok(!existsSync(join(rootDir, 'GEMINI.md')), `${label}: must not create GEMINI.md at root`);
            if (label === 'global') {
                assert.ok(!existsSync(join(home, '.gemini/GEMINI.md')), 'global: must not create ~/.gemini/GEMINI.md on fresh install');
            }
        }

        // Every relative markdown link in the project-scoped .agents/skills/langsys/SKILL.md must resolve to a file.
        const projSkill = join(proj, '.agents/skills/langsys/SKILL.md');
        let checked = 0;
        for (const m of readFileSync(projSkill, 'utf8').matchAll(/\]\((\.[^)#\s]+)(#[^)]*)?\)/g)) {
            const target = resolve(dirname(projSkill), m[1]);
            assert.ok(existsSync(target) && statSync(target).isFile(),
                `.agents/skills/langsys/SKILL.md link ${m[1]} must resolve to an installed file`);
            checked++;
        }
        assert.ok(checked >= 10, `expected router links to be checked, got ${checked}`);

        // Idempotent on re-run.
        assert.match(run([`--dir=${proj}`, '--host=gemini']), /0 written/, 're-run must write nothing');
        assert.match(run(['-g', '--host=gemini']), /0 written/, 'global re-run must write nothing');
    } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(proj, { recursive: true, force: true });
    }
});

test('install: gemini strips legacy GEMINI.md managed block on upgrade without touching user content', () => {
    const home = mkdtempSync(join(tmpdir(), 'langsys-gemini-upg-'));
    const proj = mkdtempSync(join(tmpdir(), 'langsys-gemini-proj-'));
    const run = (args) => execFileSync('node', [join(root, 'src/bin/install.mjs'), ...args],
        { encoding: 'utf8', env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });

    const legacyBlock = '<!-- langsys:skill:start v0.3.0 -->\n## Langsys — critical rules\nold stuff\n<!-- langsys:skill:end -->\n';

    try {
        // 1. Global ~/.gemini/GEMINI.md with user memories + legacy managed block.
        mkdirSync(join(home, '.gemini'), { recursive: true });
        const globalGemini = join(home, '.gemini/GEMINI.md');
        writeFileSync(globalGemini, `## Gemini Added Memories\n- Read CLAUDE.md\n\n${legacyBlock}`);

        run(['-g', '--host=gemini']);
        assert.equal(readFileSync(globalGemini, 'utf8'), '## Gemini Added Memories\n- Read CLAUDE.md\n',
            'user content must survive and legacy managed block must be stripped');
        assert.match(run(['-g', '--host=gemini']), /0 written/, 'subsequent run must be a no-op');

        // 2. Project GEMINI.md containing ONLY our legacy block: dry-run preserves it, real run removes it.
        const projGemini = join(proj, 'GEMINI.md');
        writeFileSync(projGemini, legacyBlock);
        const dryOut = run([`--dir=${proj}`, '--host=gemini', '--dry-run']);
        assert.ok(existsSync(projGemini), '--dry-run must not delete block-only GEMINI.md');
        assert.match(dryOut, /- GEMINI\.md \(replaced by skills\)/, '--dry-run must report the removal');

        const realOut = run([`--dir=${proj}`, '--host=gemini']);
        assert.ok(!existsSync(projGemini), 'block-only GEMINI.md must be removed on upgrade');
        assert.match(realOut, /- GEMINI\.md \(replaced by skills\)/);
        assert.match(run([`--dir=${proj}`, '--host=gemini']), /0 written/, 're-run after removal writes nothing');

        // 3. User-authored GEMINI.md with no markers must be completely untouched.
        const userOnly = '# Project instructions\n\nKeep this exact spacing.\n\n';
        writeFileSync(projGemini, userOnly);
        run([`--dir=${proj}`, '--host=gemini']);
        assert.equal(readFileSync(projGemini, 'utf8'), userOnly, 'unmarked GEMINI.md must not be modified');
    } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(proj, { recursive: true, force: true });
    }
});

test('install: uninstalling an SDK prunes its copied skill from .agents/skills without touching third-party skills', () => {
    const dir = projectWithSkill();
    const run = () => execFileSync('node', [join(root, 'src/bin/install.mjs'), `--dir=${dir}`, '--host=gemini'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

    try {
        run();
        const copied = join(dir, '.agents/skills/langsys-typescript');
        assert.ok(existsSync(copied), 'precondition: SDK skill installed under .agents/skills');

        const theirs = join(dir, '.agents/skills/somebody-elses-skill');
        mkdirSync(theirs, { recursive: true });
        writeFileSync(join(theirs, 'SKILL.md'), '# not ours\n');

        rmSync(join(dir, 'node_modules/langsys-js-typescript'), { recursive: true, force: true });
        const out = run();

        assert.ok(!existsSync(copied), 'removed SDK skill must be pruned from .agents/skills');
        assert.ok(existsSync(join(theirs, 'SKILL.md')), 'third-party skill under .agents/skills must survive');
        assert.match(out, /\.agents\/skills\/langsys-typescript/, 'removal from .agents/skills must be reported');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
