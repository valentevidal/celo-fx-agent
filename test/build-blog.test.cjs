const assert = require('node:assert/strict');
const test = require('node:test');

const {
  articleTemplate,
  buildBlog,
  extractFrontmatter,
  parseMarkdown,
  safeSlugFromFilename,
} = require('../build-blog');

test('extracts quoted, array, empty, and missing frontmatter values', () => {
  assert.deepEqual(
    extractFrontmatter('---\ntitle: "Safe: title"\ntags: [one, "two"]\nempty:\n---\nBody'),
    { title: 'Safe: title', tags: ['one', 'two'], empty: '' },
  );
  assert.deepEqual(extractFrontmatter('Body only'), {});
  assert.equal(extractFrontmatter('---\r\ntitle: Windows\r\ntags: [one, two]\r\n---\r\nBody').title, 'Windows');
});

test('renders common markdown structures correctly', () => {
  const html = parseMarkdown([
    '# Heading',
    '',
    '**bold** and *italic* and `inline`',
    '',
    '- one',
    '  - nested',
    '',
    '1. first',
    '',
    '> quote',
    '',
    '| Name | Value |',
    '| --- | --- |',
    '| A | B |',
    '',
    '```html',
    '<script>alert(1)</script>',
    '```',
  ].join('\n'));

  assert.match(html, /<h1>Heading<\/h1>/);
  assert.match(html, /<strong>bold<\/strong>.*<em>italic<\/em>.*<code>inline<\/code>/s);
  assert.match(html, /<ul>.*<ul>.*nested/s);
  assert.match(html, /<ol>.*first/s);
  assert.match(html, /<blockquote>.*quote/s);
  assert.match(html, /<thead>.*<th>Name<\/th>.*<tbody>.*<td>A<\/td>/s);
  assert.match(html, /<pre><code class="language-html">&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('removes raw HTML and unsafe link schemes while preserving safe links', () => {
  const html = parseMarkdown([
    '<img src=x onerror=alert(1)>',
    '[bad](javascript:alert(1))',
    '[web](https://example.com)',
    '[local](/pay)',
  ].join('\n\n'));

  assert.doesNotMatch(html, /<img|onerror=|href="javascript:/i);
  assert.match(html, /href="https:\/\/example\.com"/);
  assert.match(html, /href="\/pay"/);
});

test('escapes article metadata before inserting it into HTML', () => {
  const html = articleTemplate(
    '<script>alert(1)</script>',
    '" onmouseover="alert(2)',
    '<p>already sanitized</p>',
  );
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /content="" onmouseover=/);
  assert.match(html, /content="&quot; onmouseover=&quot;alert\(2\)"/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('build fails with a clear error when the content directory is missing', () => {
  assert.throws(
    () => buildBlog({ contentDir: '/definitely/missing/blog-content', outputDir: '/tmp/unused-blog-output' }),
    /Blog content directory does not exist/,
  );
});

test('rejects filenames that cannot become a safe output slug', () => {
  assert.equal(safeSlugFromFilename('safe-article.md'), 'safe-article');
  assert.throws(() => safeSlugFromFilename('../evil<script>.md'), /Unsafe blog slug/);
});
