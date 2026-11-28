/**
 * The deployed demo's contract, asserted in Node.
 *
 * GitHub Pages serves `dist/web` from a subpath (`/<repo>/`), sends no
 * COOP/COEP headers and runs Jekyll unless told not to. Each of those is a
 * silent failure at runtime — a 404 for `/main.js`, a page that is quietly not
 * cross-origin isolated, `_`-prefixed files dropped — so they are pinned here
 * instead. `web/test/browser.ts` covers the runtime behaviour once the build
 * exists; this covers the files it is built from.
 */

import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';

const read = (path: string): Promise<string> => readFile(new URL(path, import.meta.url), 'utf8');

describe('GitHub Pages hostability', () => {
  it('references its assets relatively, so a project-page subpath works', async () => {
    const html = await read('../index.html');
    expect(html).toContain('src="./main.js"');
    // `href="https://..."` is fine (external docs); `href="/..."` is not.
    expect(html).not.toMatch(/(?:src|href)="\/(?!\/)/);
  });

  it('registers the cross-origin-isolation worker the host cannot replace', async () => {
    const html = await read('../index.html');
    expect(html).toContain("register('./coi-serviceworker.js')");
    const worker = await read('../coi-serviceworker.js');
    expect(worker).toContain("'Cross-Origin-Opener-Policy'");
    expect(worker).toContain("'Cross-Origin-Embedder-Policy'");
    expect(worker).toContain("'require-corp'");
  });

  it('ships the worker and .nojekyll in the build', async () => {
    const build = await read('../build.ts');
    for (const asset of ['index.html', 'coi-serviceworker.js', '.nojekyll']) {
      expect(build).toContain(`'${asset}'`);
    }
  });
});

describe('Pages deployment policy', () => {
  // Deploying to a Pages site that does not exist fails with a 404 that has
  // nothing to do with the demo, and `GITHUB_TOKEN` cannot create one (that
  // needs admin rights), so the failure was permanent and the build's real
  // verdict was buried under it. The workflow now asks first and skips the
  // deploy instead of failing it. These assertions keep it that way.
  const workflow = (): Promise<string> => read('../../.github/workflows/pages.yml');

  it('publishes whether a Pages site exists as a build output', async () => {
    const yml = await workflow();
    expect(yml).toMatch(/^\s+outputs:\n\s+pages-enabled: \$\{\{ steps\.pages-state\.outputs\.enabled \}\}/m);
    expect(yml).toContain('id: pages-state');
  });

  it('runs the deploy only when that output says Pages is enabled', async () => {
    const yml = await workflow();
    expect(yml).toContain("if: needs.build.outputs.pages-enabled == 'true'");
  });

  it('validates the build even when there is nowhere to deploy it', async () => {
    const yml = await workflow();
    // The build and its path-relative checks must not be gated on Pages.
    expect(yml).toMatch(/^\s+- name: Build the static demo$/m);
    const buildStep = yml.slice(yml.indexOf('- name: Build the static demo'));
    const pathCheck = buildStep.slice(
      buildStep.indexOf('- name: Check the output is path-relative'),
      buildStep.indexOf('- name: Check whether GitHub Pages is enabled'),
    );
    expect(pathCheck).not.toMatch(/^\s+if:/m);
  });

  it('does not try to create the Pages site with a token that cannot', async () => {
    const yml = await workflow();
    // `enablement: true` needs admin rights and always fails with HTTP 403
    // under `GITHUB_TOKEN`; the check above replaces it. (The narrative
    // comments may mention the input; no step may set it.)
    expect(yml).not.toMatch(/^\s+enablement:/m);
  });
});
