const assert = require('node:assert/strict');
const test = require('node:test');
const {
  escapeHtml,
  extractFrontmatter,
  parseMarkdown,
  safeSlugFromFilename,
} = require('./build-blog');

test('blog build strips executable HTML and unsafe URLs', () => {
  const html = parseMarkdown([
    '<script>alert(1)</script>',
    '<img src="data:text/html,bad" onerror="alert(2)">',
    '[unsafe](javascript:alert(3))',
    '[data](data:text/html,bad)',
    '[safe](https://example.com)',
  ].join('\n\n'));

  assert.doesNotMatch(html, /<script|<img|onerror=|href="(?:javascript|data):/i);
  assert.match(html, /href="https:\/\/example\.com"/);
});

test('blog metadata handles CRLF, arrays, missing values, and HTML entities', () => {
  assert.deepEqual(
    extractFrontmatter('---\r\ntitle: "Windows"\r\ntags: [one, two]\r\nempty:\r\n---\r\nBody'),
    { title: 'Windows', tags: ['one', 'two'], empty: '' },
  );
  assert.deepEqual(extractFrontmatter('No frontmatter'), {});
  assert.equal(escapeHtml('&<>"\''), '&amp;&lt;&gt;&quot;&#39;');
});

test('blog filenames cannot escape the generated output directory', () => {
  assert.equal(safeSlugFromFilename('safe-page.md'), 'safe-page');
  assert.throws(() => safeSlugFromFilename('../evil<script>.md'), /Unsafe blog slug/);
});
