/**
 * Which JavaScript SDK a project renders through: 'react', 'vue', 'svelte',
 * 'vanilla' (the TypeScript core alone), or null. scan and doctor both call
 * this so they cannot route the same project differently.
 *
 * Beside a composer.json, a package.json with no UI framework is build tooling:
 * every `laravel new` app ships one for Vite and axios. It counts as a JS SDK
 * only when JavaScript renders text: it declares the core, or a JS i18n library
 * (whose strings move to the JS SDK, not to PHP).
 */
export const JS_I18N = ['i18next', 'react-i18next', 'react-intl', 'vue-i18n', 'next-intl', 'svelte-i18n', '@inlang/paraglide-js'];

export function jsFramework(deps, { hasPackageJson, hasComposer }) {
    const has = (n) => Object.prototype.hasOwnProperty.call(deps, n);
    if (has('react')) return 'react';
    if (has('vue')) return 'vue';
    if (has('svelte')) return 'svelte';
    if (!hasPackageJson) return null;
    const rendersInJs = has('langsys-js-typescript') || JS_I18N.some(has)
        || Object.keys(deps).some((d) => d.startsWith('@formatjs/'));
    return !hasComposer || rendersInJs ? 'vanilla' : null;
}
