#!/usr/bin/env node
/**
 * Drift guard — re-checks the claims in VERIFIED.md against PUBLISHED artifacts.
 *
 * Two lessons are baked into how this works:
 *
 * 1. CHECK ALL THREE DOC SURFACES. Two of the Svelte binding's three known
 *    defects lived outside markdown — a JSDoc block and a type-declaration
 *    header — so a README-only grep would have caught one of three and missed
 *    the two that IDE hover actually shows developers.
 *
 * 2. ENUMERATE EXPORTS FIRST, THEN ASK WHETHER THE DOCS AGREE. Starting from the
 *    docs and asking "do these look complete?" is unfalsifiable by construction.
 *
 * Reports both regressions (a verified claim stopped holding) and resolutions
 * (a recorded defect got fixed), so VERIFIED.md never accumulates stale entries.
 *
 * Usage: node drift-guard.mjs [--offline]
 * Exit: 0 no regressions, 1 regressions found.
 */

import './lib/flush-stdio.mjs';  // first: keeps process.exit() from cutting off piped output
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { selfDescribesUnreleased } from './lib/changelog-heading.mjs';
import { join, dirname, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * Classify `Based on {n}` hits into real defects vs. correct mentions.
 *
 * The bare pattern cannot tell three cases apart, and two of them are correct:
 *
 *   1. `<Phrase>Based on {n} <strong>reviews</strong></Phrase>`   THE DEFECT.
 *      `{n}` in SOURCE MARKUP — the compiler substitutes before Langsys sees it.
 *   2. `"Based on {n} {m0o}reviews{m0c}"`                          CORRECT.
 *      An ENCODED PHRASE STRING. `normalizeMarkupPlaceholders` turns `%n%` into
 *      `{n}` on the way in, so `{n}` here is what a RIGHT integration stores.
 *   3. prose warning against writing `{n}`                         CORRECT.
 *
 * Case 2 is why position alone is not enough: an encoded phrase legitimately
 * appears inside a fenced block. The discriminator is the markup token
 * `{m0o}`/`{m0c}`, which exists ONLY in encoded phrases and never in source
 * markup — a property of the SDK's encoder, not a guess about prose style.
 *
 * Then the documented tiering applies: fenced -> defect, prose -> mention.
 * Demote, never drop; a false negative in a drift guard is a green run that
 * checked nothing.
 *
 * Better docs made the old pattern fire: the Svelte SDK's 3.6.6 README discusses
 * `{n}` more than 3.6.3 did, precisely to warn about it, and a resolved defect
 * started reading as reopened. A guard that penalises a doc for explaining the
 * trap gets ignored, and an ignored guard is worse than none.
 */
export function bracePlaceholderHits(surfaces) {
    const out = { defects: [], mentions: [] };
    for (const s of surfaces) {
        let inFence = false;
        s.text.split('\n').forEach((line, i) => {
            if (/^\s*```/.test(line)) { inFence = !inFence; return; }
            if (!/Based on \{n\}/.test(line)) return;
            if (/\{m\d+[oc]\}/.test(line)) return;          // encoded phrase — correct
            (inFence ? out.defects : out.mentions).push(`${s.label}:${i + 1}`);
        });
    }
    return out;
}

/**
 * The package's type surface, as one string: `dist/index.d.ts` plus every
 * `.d.ts` it re-exports from.
 *
 * A claim about a declared type must not be checked against ONE FILE.
 * `langsys-js-typescript@0.7.0` moved `TFunction` out of `dist/index.d.ts`
 * into a content-hashed chunk (`dist/pure-DkFXdgVa.d.ts`) re-exported from
 * it. The signature was byte-identical, but a check that read only the entry
 * file could not see it and reported "t() signature changed in 0.7.0" — a
 * red run naming the most load-bearing claim in the skill, caused entirely
 * by a bundler's file layout.
 *
 * That failure mode is worse than the one it imitates: a false alarm on the
 * claim everything else rests on trains a reader to disbelieve the guard,
 * and the hash in the filename means it recurs on every rebuild. So the
 * surface is "the types this package declares", gathered by following the
 * re-exports, and never a named file. Reading every `.d.ts` in `dist/` would
 * also work today and would quietly start checking types the package does
 * not export the moment one is added.
 */
export function typeSurface(pkgDir) {
    const entry = join(pkgDir, 'dist/index.d.ts');
    if (!existsSync(entry)) return '';
    const seen = new Set();
    const parts = [];
    const visit = (file) => {
        if (seen.has(file) || !existsSync(file)) return;
        seen.add(file);
        const text = readFileSync(file, 'utf8');
        parts.push(text);
        // `from './pure-DkFXdgVa.js'` in a .d.ts means the sibling .d.ts.
        //
        // Both quote styles. Which one a bundler emits is a formatting
        // setting, not an API fact — and if a config change flipped it, this
        // walk would silently collapse to `dist/index.d.ts` alone and
        // resurrect the very false "t() signature changed" alarm the
        // function was added to kill. Keying on a quote character would make
        // that a one-line config change away.
        for (const m of text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
            const base = join(dirname(file), m[1]).replace(/\.(d\.)?[cm]?[jt]s$/, '');
            for (const ext of ['.d.ts', '.d.mts']) visit(base + ext);
        }
    };
    visit(entry);
    return parts.join('\n');
}

// ── Recorded defects: are they still present? ────────────────────────────────

/**
 * The defects VERIFIED.md records against the published SDKs. `resolvedIn` is
 * the version its Defect status table records the fix in, or `null` while the
 * defect is still open. It is what lets the guard tell apart three cases that
 * used to print alike: a fix it already knew about (a confirmation, no action),
 * a fix it did not (actionable), and a recorded fix whose defect is back (a
 * REGRESSION, which used to read as "still open", that is, as no news).
 */
export const DEFECTS = [
    {
        id: 'B — Svelte <Phrase> doc example uses {n}',
        resolvedIn: '3.5.0',
        pkg: 'langsys-js-svelte',
        // Present in a JSDoc block inside a .svelte file: NOT findable in the README.
        surface: { what: 'a .svelte component in dist/', in: (ss) => ss.some((x) => /^dist\/.*\.svelte$/.test(x.label)) },
        classify: bracePlaceholderHits,
    },
    {
        id: 'C — Vue <Phrase> doc example uses {n}',
        resolvedIn: '0.2.0',
        pkg: 'langsys-js-vue',
        surface: { what: 'a component module in dist/', in: (ss) => ss.some((x) => /^dist\/.*\.m?js$/.test(x.label)) },
        classify: bracePlaceholderHits,
    },
    {
        id: 'D — Svelte declaration header omits Phrase/DontTranslate',
        resolvedIn: '3.5.0',
        pkg: 'langsys-js-svelte',
        surface: { what: 'dist/index.d.ts', in: (ss) => ss.some((x) => x.label === 'dist/index.d.ts') },
        test: (surfaces) => {
            const hdr = surfaces.find((s) => s.label === 'dist/index.d.ts');
            const summary = hdr.text.slice(0, hdr.text.indexOf('import'));
            // Match only DOCUMENTED EXPORT BULLETS (` *   - \`Name\``), not any
            // occurrence of the word. The header contains `{$t('Phrase','Cat')}`
            // as an unrelated usage example, and a bare /Phrase/ test matched it
            // — reporting a live defect as fixed, the worst possible failure for
            // a drift guard.
            const bullets = [...summary.matchAll(/^\s*\*\s+-\s+`([A-Za-z]+)`/gm)].map((m) => m[1]);
            return bullets.includes('Translate') && !bullets.includes('Phrase');
        },
    },
    {
        id: 'Vue README documents apiUrl on init()',
        resolvedIn: '0.2.0',
        pkg: 'langsys-js-vue',
        // A defect only while Vue sits on core 0.6, where init() drops the
        // field. From langsys-js-vue 0.3.0 its range is `^0.7.4`, the config
        // inherits core 0.7's `apiUrl`, and the README is right to document it.
        appliesTo: (p) => coreRangeBelow07(p.dir),
        notApplicable: 'it runs on core 0.7, where apiUrl is a real init() field',
        surface: { what: 'README.md', in: (ss) => ss.some((x) => x.label === 'README') },
        test: (surfaces) => surfaces.some((s) => s.label === 'README' && /init\(\{[^}]*apiUrl/s.test(s.text)),
    },
    {
        id: 'Svelte README claims Dates serialize to ISO 8601',
        resolvedIn: '3.6.3',
        pkg: 'langsys-js-svelte',
        surface: { what: 'README.md', in: (ss) => ss.some((x) => x.label === 'README') },
        // "previously ISO 8601" / "was ISO 8601" is CORRECT prose describing the
        // change. Only an unqualified claim is the defect — React's README says
        // the former and a naive /ISO 8601/ test flagged it wrongly.
        test: (surfaces) => surfaces.some((s) =>
            s.label === 'README' &&
            /ISO 8601/.test(s.text) &&
            !/(previously|formerly|was|before \S+)\s+ISO 8601/i.test(s.text)),
    },
];

/**
 * Every doc surface a developer might meet in a package. A file in `dist/` is
 * labelled by its path in the package (`dist/preprocess/index.d.ts`), never its
 * bare name: with bare names a nested `index.d.ts` answered for the top-level
 * one, and a check for the moved header read the wrong file and passed.
 */
export function docSurfaces(pkgDir) {
    const surfaces = [];
    const add = (label, p) => { if (existsSync(p)) surfaces.push({ label, text: readFileSync(p, 'utf8') }); };

    add('README', join(pkgDir, 'README.md'));
    add('CHANGELOG', join(pkgDir, 'CHANGELOG.md'));

    const distDir = join(pkgDir, 'dist');
    if (existsSync(distDir)) {
        const walk = (d) => {
            for (const e of readdirSync(d, { withFileTypes: true })) {
                const p = join(d, e.name);
                if (e.isDirectory()) walk(p);
                // .d.ts carries declaration headers; component sources carry JSDoc.
                else if (/\.(d\.ts|svelte|mjs|js)$/.test(e.name)) {
                    add(relative(pkgDir, p).split(sep).join('/'), p);
                }
            }
        };
        walk(distDir);
    }
    return surfaces;
}

/**
 * What a defect's check would have read and the package does not ship, or null
 * when it can be checked. A test returns false on a missing file, and false
 * reads as "absent": a header that moved or a README that went missing used to
 * count as a fix still holding. So the surface is checked first, and a defect
 * without one is UNCHECKED, never STILL FIXED.
 */
export function missingSurface(defect, surfaces) {
    return defect.surface.in(surfaces) ? null : defect.surface.what;
}

/** Whether a binding's declared core range sits below 0.7 (a 0.x caret pins the minor). */
function coreRangeBelow07(dir) {
    let range;
    try { range = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dependencies?.['langsys-js-typescript']; }
    catch { return true; }
    const m = String(range ?? '').match(/(\d+)\.(\d+)/);
    return !m || (Number(m[1]) === 0 && Number(m[2]) < 7);
}

/**
 * Classify one recorded defect against one published version.
 *
 *   present, not recorded resolved -> 'open'        still open, a note
 *   present, recorded resolved     -> 'regression'  the fix came undone: fail the run
 *   absent,  recorded resolved     -> 'confirmed'   counted, asks for nothing
 *   absent,  not recorded resolved -> 'resolved'    newly fixed: record it in VERIFIED.md
 */
export function classifyDefect({ present, resolvedIn }) {
    if (present) return resolvedIn ? 'regression' : 'open';
    return resolvedIn ? 'confirmed' : 'resolved';
}

// ── Release notes: tagged CHANGELOGs and GitHub releases ─────────────────────
//
// Two sources count as a release's notes, and neither is a working tree:
//   1. a CHANGELOG heading at a TAG (`git show <tag>:CHANGELOG.md`). The sibling
//      checkout can sit on any branch: on 2026-12-05 ../langsys-js-vue was on a
//      feature branch without `## 0.3.0`, and the guard called a documented
//      release undocumented.
//   2. a GitHub release for the tag. From 2026-12-12 the JS SDKs publish on every
//      merge, write notes into the GitHub release, and froze CHANGELOG.md at
//      0.7.7, so a CHANGELOG-only check calls every 1.x release undocumented.

const VERSION_TAG = /^v?\d+\.\d+\.\d+$/;
const gitOut = (repo, args) => execFileSync('git', ['-C', repo, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

/** Versions a CHANGELOG text has a heading for (any heading format: `## [1.2.3]`, `## v1.2.3 — date`). */
export function changelogVersions(text) {
    return new Set([...String(text).matchAll(/^#{1,4}\s.*?(\d+\.\d+\.\d+)/gm)].map((m) => m[1]));
}

/** The repo's released version tags: the remote's when reachable, else the local clone's. */
export function releasedTags(repo) {
    for (const [args, source] of [[['ls-remote', '--tags', '--refs', 'origin'], 'origin'], [['tag'], 'local']]) {
        try {
            const tags = gitOut(repo, args).split('\n')
                .map((l) => l.trim().split(/\s+/).pop()?.replace(/^refs\/tags\//, '') ?? '')
                .filter((t) => VERSION_TAG.test(t));
            return { tags, source };
        } catch { /* try the next source */ }
    }
    return { tags: [], source: null };
}

/**
 * Which version tags can be judged. `local`: released tags the clone holds, that
 * is, on origin too when origin is reachable. `behind`: on origin, not in the
 * clone. `localOnly`: in the clone, not on origin (never pushed, or withdrawn and
 * not pruned), so not a release. With origin unreachable, every local tag counts.
 */
export function clonedTags(repo) {
    let local = [];
    try { local = gitOut(repo, ['tag']).split('\n').map((t) => t.trim()).filter((t) => VERSION_TAG.test(t)); } catch { /* none */ }
    const { tags: origin, source } = releasedTags(repo);
    if (source !== 'origin') return { local, behind: [], localOnly: [], source };
    const held = new Set(local), released = new Set(origin);
    return {
        local: local.filter((t) => released.has(t)),
        behind: origin.filter((t) => !held.has(t)),
        localOnly: local.filter((t) => !released.has(t)),
        source,
    };
}

/** Union of the CHANGELOG headings at every tag the local clone holds. Never reads the working tree. */
export function taggedChangelogVersions(repo, tags) {
    const versions = new Set();
    for (const tag of tags) {
        let text;
        try { text = gitOut(repo, ['show', `${tag}:CHANGELOG.md`]); } catch { continue; }
        for (const v of changelogVersions(text)) versions.add(v);
    }
    return versions;
}

/** Versions with a published (non-draft) GitHub release, or `{ error }` when they could not be read. */
export function githubReleaseVersions(repo) {
    try {
        const out = execFileSync('gh', ['release', 'list', '--limit', '500', '--json', 'tagName,isDraft'],
            { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        return { versions: new Set(JSON.parse(out).filter((r) => !r.isDraft).map((r) => r.tagName.replace(/^v/, ''))) };
    } catch (e) {
        return { error: String(e.stderr || e.message).trim().split('\n')[0] || 'gh failed' };
    }
}

/**
 * Decide which released versions lack notes.
 *
 * `releases` is a Set, or null when GitHub could not be read. A version with no
 * CHANGELOG heading is then UNCHECKED, not missing: calling it missing would
 * flag every 1.x release whenever `gh` is signed out.
 *
 * `versions` must be tags the local clone HOLDS, so every verdict comes from one
 * snapshot. Tags only on origin are the caller's to report, as not checked.
 *
 * A CHANGELOG may deliberately START partway through history (Svelte's begins at
 * 1.2.1); versions older than its earliest heading are not reported.
 */
export function releaseNotesCoverage({ versions, changelog, releases }) {
    const cmp = (a, b) => {
        const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
        for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
        return 0;
    };
    const earliest = [...changelog].sort(cmp)[0];
    const inScope = [...new Set(versions)].filter((v) => !earliest || cmp(v, earliest) >= 0).sort(cmp);
    const inChangelog = [], inRelease = [], missing = [], unchecked = [];
    for (const v of inScope) {
        if (changelog.has(v)) inChangelog.push(v);
        else if (releases?.has(v)) inRelease.push(v);
        else (releases ? missing : unchecked).push(v);
    }
    return { inChangelog, inRelease, missing, unchecked };
}

/**
 * The notes one sibling's release-notes check prints. Pure, so every branch is
 * tested: the wiring around it went wrong four times in review while the pieces
 * it joins were each correct.
 */
export function releaseNotesReport({ name, tags, coverage, ghError }) {
    const { behind, localOnly, source } = tags;
    const { inChangelog, inRelease, missing, unchecked } = coverage;
    const strip = (vs) => vs.map((t) => t.replace(/^v/, ''));
    const list = (vs) => `${vs.slice(0, 6).join(', ')}${vs.length > 6 ? '…' : ''}`;
    const from = source === 'local' ? ' (origin was unreachable: only the local clone\'s tags were checked)' : '';
    const stale = behind.length ? ' A later tag the clone has not fetched may document them.' : '';
    const out = [];
    if (localOnly.length) {
        out.push(`${name}: ignored ${localOnly.length} tag(s) the clone holds that origin does not — ${list(localOnly)}. Not a release (never pushed, or withdrawn); \`git -C ../${name} fetch --prune --prune-tags\` drops withdrawn ones.`);
    }
    if (behind.length) {
        out.push(`${name}: NOT FETCHED ${behind.length} tag(s) on origin that the local clone lacks — ${list(strip(behind))}. Not checked; run \`git -C ../${name} fetch --tags\` and re-run.`);
    }
    if (missing.length) {
        out.push(`${name}: ${missing.length} released tag(s) with no CHANGELOG section at any tag and no GitHub release — ${list(missing)}${from}.${stale} A missing entry is a doc defect that causes others: nothing prompts CLAUDE.md/README updates.`);
    }
    if (unchecked.length) {
        out.push(`${name}: UNCHECKED ${unchecked.length} released tag(s) with no CHANGELOG section — ${list(unchecked)}. GitHub releases could not be read (${ghError}), so whether they have notes is unknown, not missing${from}.`);
    }
    // A pass line only when something was judged and nothing failed: "all 0 have
    // notes" reads as a pass when nothing was checked.
    const judged = inChangelog.length + inRelease.length;
    if (judged && !missing.length && !unchecked.length) {
        const split = inRelease.length ? `: ${inChangelog.length} in a tagged CHANGELOG, ${inRelease.length} only as a GitHub release` : '';
        out.push(`${name}: all ${judged} fetched release tags have notes${split}${from}`);
    }
    return out;
}

// ── Executable body ─────────────────────────────────────────────────────────
//
// Everything below runs only when this file is invoked directly. The helper
// above is pure and exported so the suite can exercise it in both directions.
// Importing a SCRIPT runs it: the first attempt at this silently replaced the
// whole test suite with a single drift-guard run, and the suite still reported
// green. A module that cannot be imported without side effects cannot be
// unit-tested, and an untestable classifier is precisely what this guard exists
// to stop shipping.

if (import.meta.url === `file://${process.argv[1]}`) {

    const PACKAGES = [
        'langsys-js-typescript',
        'langsys-js-react',
        'langsys-js-svelte',
        'langsys-js-vue',
    ];

    const regressions = [];
    const resolutions = [];
    // Recorded fixes that still hold: counted, never asked about again.
    const confirmations = [];
    // Defects whose surface is missing from the tarball: neither fixed nor open.
    const unchecked = [];
    const notes = [];
    // Matches demoted by position rather than dropped — auditable, non-failing.
    const suppressed = [];

    function fetchPackage(name, dir) {
        try {
            const out = execFileSync('npm', ['pack', name, '--silent', '--pack-destination', dir],
                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').pop();
            const tgz = join(dir, out);
            const dest = join(dir, name);
            execFileSync('mkdir', ['-p', dest]);
            execFileSync('tar', ['xzf', tgz, '-C', dest]);
            return join(dest, 'package');
        } catch {
            return null;
        }
    }

    const dir = mkdtempSync(join(tmpdir(), 'langsys-drift-'));
    const pkgs = {};
    for (const name of PACKAGES) {
        const p = fetchPackage(name, dir);
        if (!p) { notes.push(`could not fetch ${name} — offline?`); continue; }
        pkgs[name] = { dir: p, version: JSON.parse(readFileSync(join(p, 'package.json'), 'utf8')).version };
    }

    if (Object.keys(pkgs).length === 0) {
        console.log('drift-guard: no packages fetched (offline). Skipping.');
        process.exit(0);
    }

    // ── Claim 1: t() argument order ──────────────────────────────────────────────

    {
        const p = pkgs['langsys-js-typescript'];
        if (p) {
            const dts = typeSurface(p.dir);
            if (!/\(phrase: P, \.\.\.args|\(phrase: P, category: string/.test(dts)) {
                regressions.push(`t() signature changed in ${p.version} — VERIFIED.md claim 1 and every track assume t(phrase, category?, params?)`);
            }
        }
    }

    // ── Claim 2: apiUrl is not a config field ────────────────────────────────────

    {
        const p = pkgs['langsys-js-typescript'];
        if (p) {
            const dts = typeSurface(p.dir);
            // RESOLVED as of 0.7.0: `apiUrl` is a real init() field, and the
            // preferred way to point at another host. The pinned React/Vue
            // guides still correctly say it does NOT exist, because React 0.6.7
            // and Vue 0.2.1 install core 0.6.5 — so this is a boundary to keep, not
            // a correction to apply everywhere. What would be a regression now
            // is the field DISAPPEARING, or the core 0.6.x half going missing.
            if (!/apiUrl/.test(dts)) {
                regressions.push(`apiUrl is absent from langsys-js-typescript@${p.version} — it was an init() field in 0.7.0, and the core>=0.7 guidance assumes it`);
            }
        }
    }

    // ── Claim 4: unmatched-params warning floor ──────────────────────────────────

    {
        const p = pkgs['langsys-js-typescript'];
        if (p) {
            const mjs = existsSync(join(p.dir, 'dist/index.mjs')) ? readFileSync(join(p.dir, 'dist/index.mjs'), 'utf8') : '';
            if (!/warnUnmatchedParams/.test(mjs)) {
                regressions.push(`warnUnmatchedParams absent from langsys-js-typescript@${p.version} — verify.md step 3a and doctor's >=0.4.3 gate assume it exists`);
            }
        }
    }

    // ── Claim 5: component parity across all three bindings ──────────────────────

    for (const name of ['langsys-js-react', 'langsys-js-svelte', 'langsys-js-vue']) {
        const p = pkgs[name];
        if (!p) continue;
        const dts = typeSurface(p.dir);
        for (const comp of ['Translate', 'Phrase', 'DontTranslate']) {
            if (!new RegExp(`\\b${comp}\\b`).test(dts)) {
                regressions.push(`${name}@${p.version} no longer exports ${comp} — choosing-primitives.md claims full parity`);
            }
        }
    }

    function report(d, p, present, where) {
        const at = `${d.pkg}@${p.version}: ${d.id}`;
        switch (classifyDefect({ present, resolvedIn: d.resolvedIn })) {
            case 'open': notes.push(`still open in ${at}${where}`); break;
            case 'regression': regressions.push(`${at} is back${where}; VERIFIED.md records it fixed in ${d.resolvedIn}`); break;
            case 'confirmed': confirmations.push(`${at} (fixed in ${d.resolvedIn})`); break;
            case 'resolved': resolutions.push(`FIXED in ${at}. Record it in VERIFIED.md and set resolvedIn: '${p.version}' in DEFECTS`); break;
        }
    }

    for (const d of DEFECTS) {
        const p = pkgs[d.pkg];
        if (!p) continue;
        if (d.appliesTo && !d.appliesTo(p)) {
            notes.push(`not a defect in ${d.pkg}@${p.version}: ${d.id} — ${d.notApplicable}`);
            continue;
        }
        const surfaces = docSurfaces(p.dir);
        const gone = missingSurface(d, surfaces);
        if (gone) {
            unchecked.push(`${d.pkg}@${p.version}: ${d.id} — the package ships no ${gone}, so the check read nothing. Find where that text moved and point the check there.`);
            continue;
        }

        if (d.classify) {
            const { defects, mentions } = d.classify(surfaces);
            for (const w of mentions) {
                suppressed.push(`${d.pkg}/${w} mentions \`Based on {n}\` outside a code block — likely a warning ABOUT the trap; confirm it is not an example to copy`);
            }
            report(d, p, defects.length > 0, defects.length ? ` (${defects.join(', ')})` : '');
            continue;
        }

        report(d, p, d.test(surfaces), '');
    }

    // ── Agent-facing repo docs — the highest-consequence surface ─────────────────
    //
    // CLAUDE.md / AGENTS.md are not shipped in the tarball, so this checks sibling
    // working trees when they are present. Worth doing despite that, because it is
    // the surface where a wrong claim does the most damage: an agent treats these
    // files as authoritative AND has no user in the loop to sanity-check them, so a
    // stale line converts directly into wrong code with nothing in between.
    //
    // This is exactly how the "Svelte lacks <Phrase>" error entered this project.
    {
        const SIBLINGS = {
            'langsys-js-typescript': '../langsys-js-typescript',
            'langsys-js-react': '../langsys-js-react',
            'langsys-js-svelte': '../langsys-js-svelte',
            'langsys-js-vue': '../langsys-js-vue',
            'langsys-php': '../langsys-php',
        };

        for (const [name, rel] of Object.entries(SIBLINGS)) {
            // DOCUMENT CLASS decides whether a correctness check applies AT ALL.
            //
            // Some documents make PRESENT-TENSE claims — CLAUDE.md, AGENTS.md,
            // READMEs, API reference. Checking those for current correctness is
            // exactly right.
            //
            // Others deliberately PRESERVE SUPERSEDED TRUTH — changelogs, migration
            // guides, ADRs. A changelog entry for v0.1.0 documenting
            // `t(category, phrase)` is CORRECT: 0.1.0 really shipped that. Flagging
            // it is a category error, independent of how the check is implemented,
            // and any changelog covering a breaking API change necessarily contains
            // the superseded form.
            //
            // This is a second axis on top of "heuristics on detection, never on
            // suppression": before asking whether a claim is right, ask whether the
            // document is claiming anything about the present.
            const PRESENT_TENSE_DOCS = ['CLAUDE.md', 'AGENTS.md'];
            for (const docName of PRESENT_TENSE_DOCS) {
                const p = join(process.cwd(), rel, docName);
                if (!existsSync(p)) continue;
                const txt = readFileSync(p, 'utf8');

                // 1. Reversed t() signature — the single most-copied error, and one
                //    the base SDK's own CLAUDE.md carried for a long time.
                //
                // Report EVERY instance with its line number, not just the first.
                // A boolean .test() here missed a second occurrence in an invariants
                // section — the place most likely to be treated as normative, since
                // CLAUDE.md is PRESCRIPTIVE: a wrong signature there doesn't only
                // produce wrong calls, it can get the correct one "fixed" into the
                // wrong one by a future maintainer.
                //
                // The pattern must also match a bare generic signature
                // `<P extends string>(category, phrase: P, …)`, which has no `t(`
                // prefix — the other reason that second instance was invisible.
                // A doc that WARNS against the reversed order must spell it out, so a
                // naive grep flags the sentence that teaches the right thing. Without
                // handling that, the better a doc explains a trap, the more
                // regressions it appears to have — a perverse incentive.
                //
                // The first fix was a negation guard (`don't`/`never`/…) that DROPPED
                // matching lines. That was wrong for the reason this project keeps
                // relearning: it put a TEXT HEURISTIC on the SUPPRESSION side, where
                // failure is silent. Two ways it bit:
                //   - "t(category, phrase, params?) is not deprecated" — a real defect
                //     containing an unrelated negation, silently dropped.
                //   - a warning sentence followed by a fenced block showing the wrong
                //     form: no negation on the MATCHING line, so still a false positive.
                // A false positive costs a reader thirty seconds; a false negative in
                // a drift guard is a green run that checked nothing.
                //
                // So: decide by POSITION, and DEMOTE rather than drop.
                //   - inside a fenced code block  → regression. Code blocks are what
                //     people copy, and prose ABOUT the trap does not live there.
                //   - anywhere else (prose)       → suppressed tier: still reported,
                //     just not failing. Auditable instead of invisible.
                // Same spelling-to-position shift that fixed the `{ident}` rule.
                let inFence = false;
                txt.split('\n').forEach((line, i) => {
                    if (/^\s*```/.test(line)) { inFence = !inFence; return; }
                    if (!/\(\s*category\s*,\s*phrase\b/.test(line)) return;
                    const where = `${name}/${docName}:${i + 1}`;
                    if (inFence) {
                        regressions.push(`${where} shows (category, phrase) in a code block — the real signature is t(phrase, category?, params?)`);
                    } else {
                        suppressed.push(`${where} mentions (category, phrase) in prose — likely a warning ABOUT the reversal; confirm it is not asserting it`);
                    }
                });

                // NOTE: a "lists Translate but not Phrase" heuristic was tried here
                // and REMOVED. It fired on all five repos, and the hits were noise:
                // the PHP SDK has no Phrase component at all, and Svelte's mentions
                // are a filename in a directory tree plus the placeholder word in
                // `$t('Phrase', 'Cat')`. That is the same word-vs-API-listing
                // ambiguity that once made this guard report a live defect as fixed
                // — reintroduced in reverse.
                //
                // Five notes of which ~four are spurious trains a reader to ignore
                // the guard, which is the "a linter that fires on correct code gets
                // bypassed" failure applied to advisory output. Detecting a MISSING
                // mention is not reliably a text problem across differently
                // structured documents; the checks kept here assert the presence of
                // something specific and wrong, which is decidable.

                // 2. Stale exports. contentBlocks was removed after Svelte 3.0.0.
                if (name === 'langsys-js-svelte' && /\bcontentBlocks\b/.test(txt)) {
                    notes.push(`${name}/${docName}: references contentBlocks, removed after 3.0.0`);
                }
            }
        }
    }

    // ── Every released tag has notes ─────────────────────────────────────────────
    //
    // The highest-leverage check here, and it exists because of a real incident:
    // langsys-js-typescript v0.2.0 flipped t(category, phrase) → t(phrase, category?)
    // — the most consequential API change in the package's history — and shipped with
    // NO changelog entry. The file jumped 0.1.0 → 0.2.1.
    //
    // The downstream damage is the point: no entry meant no prompt to update
    // CLAUDE.md, no prompt to update the README (not fixed until 0.5.0), and no
    // signal to this guard when it was written. The reversed signature I reported as
    // a defect was never a typo — it was correct when written and then stranded.
    //
    // So: a missing changelog entry is a doc defect that CAUSES other doc defects.
    // This check is decidable from the tags, the CHANGELOG at each tag and the
    // GitHub releases (see releaseNotesCoverage above), and would have caught that
    // one many releases earlier.
    {
        const SIBLINGS = ['langsys-js-typescript', 'langsys-js-react',
                          'langsys-js-svelte', 'langsys-js-vue', 'langsys-php'];

        for (const name of SIBLINGS) {
            const repo = join(process.cwd(), '..', name);
            if (!existsSync(join(repo, '.git'))) continue;

            // Classify only the tags this clone holds: their CHANGELOGs can be read,
            // so every verdict comes from one snapshot. Tags only on origin are
            // reported once, as not checked. (Mixing the two views made each
            // partial state, such as unfetched plus gh signed out, a guess.)
            const tags = clonedTags(repo);
            if (!tags.local.length && !tags.behind.length && !tags.localOnly.length) continue;
            const gh = githubReleaseVersions(repo);
            const coverage = releaseNotesCoverage({
                versions: tags.local.map((t) => t.replace(/^v/, '')),
                changelog: taggedChangelogVersions(repo, tags.local),
                releases: gh.versions ?? null,
            });
            notes.push(...releaseNotesReport({ name, tags, coverage, ghError: gh.error }));
        }
    }

    // ── CHANGELOG vs README disagreement (a cheap drift signature) ───────────────

    for (const [name, p] of Object.entries(pkgs)) {
        const surfaces = docSurfaces(p.dir);
        const readme = surfaces.find((s) => s.label === 'README')?.text ?? '';
        const changelog = surfaces.find((s) => s.label === 'CHANGELOG')?.text ?? '';
        const unqualifiedIso = /ISO 8601/.test(readme) && !/(previously|formerly|was|before \S+)\s+ISO 8601/i.test(readme);
        if (unqualifiedIso && /CLDR|Intl\.DateTimeFormat/.test(changelog)) {
            notes.push(`${name}@${p.version}: README says ISO 8601 while CHANGELOG documents CLDR — classic stale-README signature`);
        }
    }

    // ── A published artifact must not describe itself as unreleased ──────────────
    //
    // `langsys-js-vue@0.2.0` shipped `## 0.2.0 - unreleased` in its tarball while npm
    // served it as `latest`. The value was not wrong when written — dating an
    // unpublished version is the opposite error, and the author avoided it
    // deliberately. It became wrong at the instant of publication, with nothing
    // watching the boundary.
    //
    // This check exists because ENFORCEMENT MUST BE PROPORTIONAL TO REACH. Of the
    // four repos, Svelte also warns-and-continues on a missed stamp — and that is
    // correct there, because Svelte publishes only `dist/` and a missed stamp cannot
    // reach anyone. The condition is therefore "ships the file AND the shipped file
    // contradicts the registry", not "the script lacks a guard": keying on the
    // script would fire on Svelte, where there is nothing to fix.

    for (const [name, p] of Object.entries(pkgs)) {
        const changelog = docSurfaces(p.dir).find((s) => s.label === 'CHANGELOG');
        if (!changelog) continue;                       // not shipped → cannot reach a consumer
        const heading = selfDescribesUnreleased(p.version, changelog.text);
        if (heading) {
            regressions.push(
                `${name}@${p.version}: the PUBLISHED CHANGELOG heading reads "${heading}" ` +
                `while npm serves this version as a release. A shipped artifact describing itself as ` +
                `unreleased is a value with a correctness window and nothing watching the boundary — ` +
                `the release step must stamp the date, and must fail rather than warn when it cannot.`);
        }
    }

    rmSync(dir, { recursive: true, force: true });

    // ── Report ───────────────────────────────────────────────────────────────────

    console.log('\ndrift-guard — published artifacts vs VERIFIED.md\n');
    for (const [name, p] of Object.entries(pkgs)) console.log(`  · ${name}@${p.version}`);
    console.log();

    for (const r of regressions) console.log(`  ✗ REGRESSION  ${r}`);
    for (const r of resolutions) console.log(`  ↑ RESOLVED    ${r}`);
    for (const c of confirmations) console.log(`  ✓ STILL FIXED ${c}`);
    for (const u of unchecked) console.log(`  ? UNCHECKED   ${u}`);
    for (const n of notes) console.log(`  · ${n}`);
    for (const s2 of suppressed) console.log(`  ~ SUPPRESSED  ${s2}`);

    console.log(`\n${regressions.length} regression(s), ${resolutions.length} new resolution(s), ${confirmations.length} recorded fix(es) still holding, ${unchecked.length} unchecked, ${suppressed.length} suppressed.`);
    if (unchecked.length) console.log('Unchecked = the file a check reads is not in the package. It does not fail the run, and it is not a pass: until the check is pointed at the new place, that defect is unwatched.');
    if (suppressed.length) console.log('Suppressed = matched but positioned as prose. Not failures; skim them — a long or surprising list is a signal about the guard, not the docs.');
    if (resolutions.length) console.log('New resolutions are not failures. Record each in VERIFIED.md and set its resolvedIn, so the next run counts it as confirmed.\n');

    // exitCode, not exit(): on macOS stdout to a pipe is asynchronous, and
    // process.exit() cut `drift-guard | tail` off before the summary line.
    process.exitCode = regressions.length > 0 ? 1 : 0;
}
