import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import { PAGES, files } from '../../scripts/build-pages.mjs';

const root = new URL('../../', import.meta.url), read = path => readFile(new URL(path, root), 'utf8');
test('the search pages match their source; run npm run build:pages after a change', async () => {
  for (const [path, text] of files()) assert.equal(await read(path), text, path);
});
test('every search page can be reached from the app, links only to what exists and asks for a real format', async () => {
  const index = await read('index.html'), formats = [...index.matchAll(/<option value="([\w-]+)"/g)].map(match => match[1]);
  for (const page of PAGES) {
    assert.ok(index.includes(`./convert/${page.slug}.html`), page.slug); assert.ok(formats.includes(page.format), page.format);
    // Longer ones are cut off in search results.
    assert.ok(page.title.length <= 60 && page.description.length <= 175, `${page.slug}: ${page.title.length}, ${page.description.length}`);
    const html = await read(`convert/${page.slug}.html`); for (const [, link] of html.matchAll(/(?:href|src)="([^"#:]+)"/g)) await access(new URL(link.endsWith('/') ? `${link}index.html` : link, new URL('convert/', root)));
    // Labels the text puts in bold must be there to click.
    const app = `${index}${await read('src/app.js')}`; for (const [, label] of JSON.stringify([page.steps, page.facts]).matchAll(/<b>(.+?)<\/b>/g)) assert.ok(app.includes(label), `${page.slug}: ${label}`);
  }
});
