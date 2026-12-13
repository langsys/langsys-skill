# Versions: which core your binding brings, and which skill describes it

Two version questions decide whether the guidance you are about to follow is true for the
project in front of you. Both are answered mechanically — `doctor` prints them — and both are
wrong often enough to check every time.

1. **Which core SDK does this binding actually install?** A framework package is a thin layer
   over a language core, and the core's version is what decides behavior.
2. **Does the skill you are reading describe the version installed here?** Each SDK's skill
   declares the package and version it was written against, in its frontmatter.

---

## 1. The core a binding brings

Measured by installing each published binding into an empty project and reading the resolved
`langsys-js-typescript/package.json` (2026-12-12). The SDKs moved to 1.x on 2026-12-12: the core
went from 0.7.8 to **1.7.9**, keeping its patch line, and each binding's next release moved with
it.

| You install | Published | Declares | **Resolves core** |
|---|---|---|---|
| `langsys-js-typescript` | 1.7.9 | — | **1.7.9** |
| `langsys-js-svelte` | 4.2.1 | `^1.7.9` | **1.7.9** |
| `langsys-js-react` | 1.7.1 | `^1.7.9` | **1.7.9** |
| `langsys-js-vue` | 1.3.3 | `^1.7.9` | **1.7.9** |
| `langsys-js-svelte` | 4.1.0, 4.2.0 | `^0.7.3`, `^0.7.4` | **0.7.8** |
| `langsys-js-react` | 0.7.0 | `^0.7.4` | **0.7.8** |
| `langsys-js-vue` | 0.3.0 to 0.3.2 | `^0.7.4` | **0.7.8** |
| `langsys-js-react` | 0.6.7 | `^0.6.5` | **0.6.5** |
| `langsys-js-vue` | 0.2.1 | `^0.6.5` | **0.6.5** |
| `langsys-js-svelte` 3.x | 3.6.17 | `^0.6.4` | **0.6.5** |

**A caret on a `0.x` version pins the minor, and on 1.x the major.** `^0.6.5` means `>=0.6.5
<0.7.0` and `^0.7.4` means `>=0.7.4 <0.8.0`, so `npm update` never takes an app from 0.6 to 0.7,
or from 0.7 to 1.x. An app on `langsys-js-react` 0.7.0, `langsys-js-vue` 0.3.x or
`langsys-js-svelte` 4.1/4.2.0 stays on core **0.7.8** until the binding is upgraded to React
1.7.1, Vue 1.3.3 or Svelte 4.2.1. What 0.7.8 lacks matters: a number passed as text to a phrase
the server made a plural renders `NaN` below 1.7.9 ([SKILL.md](./SKILL.md) rule 2). A lockfile
can also hold a core older than a fresh install gets: Svelte 4.1.0's `^0.7.3` admits 0.7.3,
which lacks 0.7.4's number formatting.

**Do not read a binding's own version as a core version.** `langsys-js-react@1.7.1` and
`langsys-js-svelte@4.2.1` tell you nothing about the core underneath. Only the resolved
dependency does:

```bash
npm ls langsys-js-typescript         # the resolved core, and where each copy came from
composer show langsys/langsys-php    # the resolved PHP SDK
```

### In a React or Vue app, keep one copy of the core

**Use the core the binding brings.** Adding the core as a direct dependency does not upgrade
the binding. When the direct range and the binding's own range cannot meet, it gives the app
**two cores**. Measured:

```
npm i langsys-js-react@0.6.7 langsys-js-typescript@0.7.0

node_modules/langsys-js-typescript                           -> 0.7.0   your imports
node_modules/langsys-js-react/node_modules/
                            langsys-js-typescript            -> 0.6.5   the binding's
```

npm satisfies the binding's own `^0.6.5` with a nested copy, so both versions are present and
loaded. They are separate module instances: two locale subscriptions, two in-memory catalogs
and two registration queues over one project, with neither aware of the other. `useT()` and
`<Translate>` run on 0.6.5 while anything you import directly runs on 0.7.0. **Nothing
errors**, and the base language renders correctly throughout. The same split happens on 0.7:
`langsys-js-react@0.7.0` beside a direct `langsys-js-typescript@0.7.3` nests its own, newer 0.7.
It is now the common case: an app that added the core directly as `^0.7.x` and upgrades to
`langsys-js-react@1.7.1` nests 1.7.9 over its own 0.7.8. Move the direct range to `^1.7.9`.

So import from `langsys-js-react` / `langsys-js-vue`. The 0.7 and later bindings' READMEs name one thing
to import from the core directly (the raw `writeEnabled` signal); if you do, give the direct
dependency a range the binding's own accepts, and check that `npm ls langsys-js-typescript`
shows a single version (`deduped`). On a 0.6 binding no direct 0.7 dependency can meet its
range: a core 0.7 feature is not reachable there until the binding is upgraded.

### Which guidance a React or Vue app reads

Neither binding ships a skill of its own yet. Which guidance applies depends on the binding's
version, because that decides the core:

| App | Read |
|---|---|
| React, `langsys-js-react` **0.7.x or 1.x** | `langsys-typescript`, then `langsys-js-react`'s README and README-SSR |
| Vue / Nuxt, `langsys-js-vue` **0.3.x or 1.x** | `langsys-typescript`, then `langsys-js-vue`'s README and README-SSR |
| React, `langsys-js-react` exactly **0.6.7** | [pinned/react.md](./pinned/react.md), which describes core 0.6.5 |
| Vue / Nuxt, `langsys-js-vue` exactly **0.2.1** | [pinned/vue.md](./pinned/vue.md), which describes core 0.6.5 |
| React or Vue, any other version | that package's README for the installed version |
| Svelte 4.0+, or plain TypeScript on core 0.7 or 1.x | `langsys-typescript`, then `langsys-svelte` if present |
| Svelte 3.x, or plain TypeScript on core 0.6 | that package's README for the installed version, with [pinned/core-0.6/](./pinned/core-0.6/invariants.md); neither ships a skill |
| PHP, any framework but Laravel | `langsys-php` (Packagist latest **2.3.2**, 2026-12-13 UTC) |
| Laravel | [pinned/laravel.md](./pinned/laravel.md) — **not** `langsys-php` |

**Never mix the two cores' guidance.** The `langsys-typescript` skill describes core **0.7 and
1.x**, the version in its frontmatter;
the pinned React and Vue guides and their `core-0.6/` rules describe core **0.6.5**. Read for
the other core, each is wrong in ways that fail silently: locale case, the no-match answer
from `detectPreferredLocale`, who decides registration, whether `apiUrl` exists. A React 0.7
app installs `langsys-typescript` through the installer, because the core it resolves ships
that skill; it is the right one there. `doctor` prints which core each binding runs on.
The installer copies the skill of the core at the top of `node_modules`, so in a two-core app it
is the direct copy's, not the binding's: one more reason to keep one copy.

**A Laravel app is the same trap one language over.** `langsys-php-laravel@1.0.0` constrains
the core to `^1.3`, so it installs **PHP SDK 1.3.x**, while the `langsys-php` skill describes
2.0. Route a Laravel app to the pinned guide, not to the core skill.

---

## 2. Does this skill describe what is installed?

Every core and child skill carries its package and version in frontmatter:

```yaml
metadata:
  package: langsys-js-typescript
  version: 0.7.1
```

**Compare that against the installed package before relying on the skill.** They can differ
for two ordinary reasons: the project upgraded the SDK without re-running the installer, or
the skill was copied from a different project.

```bash
node .langsys/bin/doctor.mjs      # compares every installed skill against its package
```

`doctor` reports one of these per copied skill. Only the first means the skill you are reading
is the right one:

| State | Meaning |
|---|---|
| **match** | The skill describes the installed version. Proceed |
| **stale** | The versions differ. Re-run `npx langsys-skill install`, and until then treat the skill as a guide to a version you do not have |
| **edited** | A copied skill's contents no longer match the package's own. Someone edited the copy; the SDK's own copy is authoritative |
| **package gone** | A skill is installed for a package the project no longer has. Re-run the installer to drop it |
| **version unreadable** | Nothing was compared. The skill is unverified here — confirm the version by hand before relying on it |
| **development checkout** | The package is installed from a branch or a path, so it carries no version to compare. Also unverified |
| **out of step** | The skill declares a different version than the release it ships inside. Trust the package; that one is the SDK's bug to report |

The last three are the ones to read carefully, because none of them is a failure of the
project — and none of them is a match either. **An unverified skill is not a verified one.**

A skill is **copied, not linked**, so an upgrade never silently rewrites it — which is why the
stale state exists at all, and why re-running the installer is the fix.

### If a package ships no skill

Not every SDK has had a release carrying one yet. Two cases, and only one of them is safe:

- **The installed version is inside a pinned guide's range** — use that guide, in
  [pinned/README.md](./pinned/README.md). Each one names the single published version it was verified against.
- **It is outside that range** — **read that package's own README instead**, and tell the user
  which you used and why. Do not use a guide verified against a different version. A guide
  that is one minor behind looks authoritative and is wrong in exactly the places that fail
  silently.

Every package that ships no skill today has a pinned guide here — React, Vue, Laravel and the
JS server SDK. So the second case is what a project on some *other* version of one of those
lands in, and the answer there is the package's README. React 0.7 and Vue 0.3 are the common
case of it: their core ships `langsys-typescript`, so read that for the core and the README for
the binding's components and hooks.
