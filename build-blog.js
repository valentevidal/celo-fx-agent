#!/usr/bin/env node
/**
 * Build script for SettleySend blog
 * Converts markdown content files to HTML pages matching the site design
 */

const fs = require('fs');
const path = require('path');

// Simple markdown parser (no external deps)
function parseMarkdown(md) {
  let html = md;
  
  // Remove frontmatter
  html = html.replace(/^---\n[\s\S]*?\n---\n/, '');
  
  // Headers
  html = html.replace(/^### (.*$)/gim, '<h3>$1</h3>');
  html = html.replace(/^## (.*$)/gim, '<h2>$1</h2>');
  html = html.replace(/^# (.*$)/gim, '<h1>$1</h1>');
  
  // Bold
  html = html.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
  
  // Italic
  html = html.replace(/\*(.*?)\*/g, '<em>$1</em>');
  
  // Links
  html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
  
  // Tables
  html = html.replace(/^\|(.+)\|$/gm, (match, content) => {
    const cells = content.split('|').map(c => c.trim()).filter(c => c);
    if (cells.every(c => /^[-:]+$/.test(c))) return ''; // separator row
    const isHeader = false; // simplified
    const tag = 'td';
    const row = cells.map(c => `<${tag}>${c}</${tag}>`).join('');
    return `<tr>${row}</tr>`;
  });
  html = html.replace(/(<tr>[\s\S]*?<\/tr>\n?)+/g, '<table>$1</table>');
  
  // Lists
  html = html.replace(/^\- (.*$)/gim, '<li>$1</li>');
  html = html.replace(/(<li>.*<\/li>\n?)+/g, '<ul>$&</ul>');
  
  // Paragraphs
  html = html.replace(/^(?!<[hult]|<table|<tr)(.+)$/gm, '<p>$1</p>');
  
  // Clean up empty lines
  html = html.replace(/<p><\/p>/g, '');
  
  return html;
}

// Extract frontmatter
function extractFrontmatter(md) {
  const match = md.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return {};
  
  const fm = {};
  match[1].split('\n').forEach(line => {
    const [key, ...valueParts] = line.split(':');
    if (key && valueParts.length) {
      let value = valueParts.join(':').trim();
      // Parse arrays
      if (value.startsWith('[') && value.endsWith(']')) {
        value = value.slice(1, -1).split(',').map(v => v.trim().replace(/^["']|["']$/g, ''));
      } else {
        value = value.replace(/^["']|["']$/g, '');
      }
      fm[key.trim()] = value;
    }
  });
  return fm;
}

// HTML template matching existing design
function articleTemplate(title, description, content) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} — SettleySend</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <meta name="description" content="${description}">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&display=swap" rel="stylesheet">
  <style>
    :root {
      --color-ink: #111111;
      --color-muted: #6b6b6b;
      --color-paper: #ffffff;
      --color-accent: #0f6b4b;
      --color-accent-dark: #084b35;
      --color-accent-tint: #f2f8f5;
      --color-line: rgba(0, 0, 0, 0.08);
      --shadow-card: 0 0 0 1px rgba(0,0,0,0.06), 0 1px 2px -1px rgba(0,0,0,0.06), 0 20px 64px rgba(0,0,0,0.09);
      --font-body: "Inter", system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
      --font-display: Georgia, "Times New Roman", serif;
      --ease-out: cubic-bezier(0.2, 0, 0, 1);
    }

    * { box-sizing: border-box; margin: 0; }

    html, body {
      background: var(--color-paper);
      color: var(--color-ink);
      font-family: var(--font-body);
      -webkit-font-smoothing: antialiased;
      line-height: 1.6;
    }

    a { color: var(--color-accent); text-decoration: none; }
    a:hover { text-decoration: underline; }

    .shell {
      width: min(840px, calc(100% - 40px));
      margin: 0 auto;
    }

    .article-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 22px 0;
      border-bottom: 1px solid var(--color-line);
    }

    .article-header img {
      height: 36px;
      width: auto;
      outline: 1px solid rgba(0, 0, 0, 0.1);
      outline-offset: -1px;
      border-radius: 3px;
    }

    .back-link {
      font-size: 14px;
      font-weight: 700;
      color: var(--color-muted);
      min-height: 40px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 0 12px;
      border-radius: 8px;
      transition: background-color 150ms, color 150ms;
    }

    .back-link:hover { background: rgba(0,0,0,0.04); color: var(--color-ink); text-decoration: none; }

    .article-hero {
      padding: 48px 0;
      border-bottom: 1px solid var(--color-line);
    }

    .article-hero h1 {
      font-family: var(--font-display);
      font-size: clamp(36px, 5vw, 56px);
      line-height: 1.05;
      text-wrap: balance;
    }

    .article-hero .lead {
      max-width: 620px;
      margin: 18px 0 0;
      color: var(--color-muted);
      font-size: 18px;
      line-height: 1.55;
      text-wrap: pretty;
    }

    main {
      padding: 48px 0 56px;
    }

    .article-content h2 {
      font-size: 28px;
      margin: 48px 0 16px;
      line-height: 1.2;
    }

    .article-content h3 {
      font-size: 20px;
      margin: 32px 0 12px;
      line-height: 1.3;
    }

    .article-content p {
      margin: 0 0 16px;
      font-size: 16px;
      line-height: 1.7;
      color: var(--color-ink);
    }

    .article-content ul, .article-content ol {
      margin: 0 0 16px 24px;
    }

    .article-content li {
      margin: 0 0 8px;
      font-size: 16px;
      line-height: 1.7;
    }

    .article-content table {
      width: 100%;
      border-collapse: collapse;
      margin: 24px 0;
      font-size: 15px;
    }

    .article-content th, .article-content td {
      padding: 12px;
      text-align: left;
      border-bottom: 1px solid var(--color-line);
    }

    .article-content th {
      font-weight: 600;
      background: var(--color-accent-tint);
    }

    .article-content strong {
      font-weight: 600;
      color: var(--color-ink);
    }

    .cta-box {
      margin: 48px 0 0;
      padding: 32px;
      border-radius: 14px;
      background: var(--color-accent-tint);
      border: 1px solid var(--color-accent);
    }

    .cta-box p {
      margin: 0 0 12px;
      font-size: 18px;
      font-weight: 600;
    }

    .cta-box a {
      display: inline-block;
      padding: 12px 24px;
      background: var(--color-accent);
      color: white;
      border-radius: 8px;
      font-weight: 600;
      transition: background 150ms;
    }

    .cta-box a:hover {
      background: var(--color-accent-dark);
      text-decoration: none;
    }

    @media (max-width: 640px) {
      .article-hero h1 { font-size: 32px; }
      .article-content h2 { font-size: 24px; }
    }
  </style>
</head>
<body>
  <div class="shell">
    <header class="article-header">
      <a href="/">
        <img src="/assets/settleysend-logo.svg" alt="SettleySend">
      </a>
      <a href="/blog" class="back-link">← All articles</a>
    </header>

    <section class="article-hero">
      <h1>${title}</h1>
      <p class="lead">${description}</p>
    </section>

    <main>
      <article class="article-content">
        ${content}
      </article>
    </main>
  </div>
</body>
</html>`;
}

// Index template
function indexTemplate(articles) {
  const articleCards = articles.map(a => `
    <a href="/blog/${a.slug}.html" class="article-card">
      <div class="article-category">${a.category}</div>
      <h2>${a.title}</h2>
      <p>${a.description}</p>
    </a>
  `).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Articles — SettleySend</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <meta name="description" content="Guides, comparisons, and insights on stablecoin remittance, international money transfers, and sending money to Africa.">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&display=swap" rel="stylesheet">
  <style>
    :root {
      --color-ink: #111111;
      --color-muted: #6b6b6b;
      --color-paper: #ffffff;
      --color-accent: #0f6b4b;
      --color-accent-tint: #f2f8f5;
      --color-line: rgba(0, 0, 0, 0.08);
      --font-body: "Inter", system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
      --font-display: Georgia, "Times New Roman", serif;
      --ease-out: cubic-bezier(0.2, 0, 0, 1);
    }

    * { box-sizing: border-box; margin: 0; }

    html, body {
      background: var(--color-paper);
      color: var(--color-ink);
      font-family: var(--font-body);
      -webkit-font-smoothing: antialiased;
      line-height: 1.6;
    }

    a { color: var(--color-accent); text-decoration: none; }
    a:hover { text-decoration: underline; }

    .shell {
      width: min(1180px, calc(100% - 40px));
      margin: 0 auto;
    }

    .blog-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 22px 0;
      border-bottom: 1px solid var(--color-line);
    }

    .blog-header img {
      height: 36px;
      width: auto;
      outline: 1px solid rgba(0, 0, 0, 0.1);
      outline-offset: -1px;
      border-radius: 3px;
    }

    .back-link {
      font-size: 14px;
      font-weight: 700;
      color: var(--color-muted);
      min-height: 40px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 0 12px;
      border-radius: 8px;
      transition: background-color 150ms, color 150ms;
    }

    .back-link:hover { background: rgba(0,0,0,0.04); color: var(--color-ink); text-decoration: none; }

    .blog-hero {
      padding: 48px 0;
      border-bottom: 1px solid var(--color-line);
    }

    .blog-hero h1 {
      font-family: var(--font-display);
      font-size: clamp(40px, 6vw, 68px);
      line-height: 0.98;
      text-wrap: balance;
    }

    .blog-hero p {
      max-width: 620px;
      margin: 18px 0 0;
      color: var(--color-muted);
      font-size: 18px;
      line-height: 1.55;
    }

    main {
      padding: 48px 0 56px;
    }

    .articles-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
      gap: 24px;
    }

    .article-card {
      padding: 28px;
      border-radius: 14px;
      background: var(--color-paper);
      box-shadow: inset 0 0 0 1px var(--color-line);
      transition: box-shadow 180ms, transform 180ms;
      display: block;
    }

    .article-card:hover {
      box-shadow: inset 0 0 0 1px var(--color-accent), 0 6px 20px rgba(15, 107, 75, 0.08);
      transform: translateY(-2px);
      text-decoration: none;
    }

    .article-category {
      display: inline-block;
      padding: 4px 12px;
      border-radius: 6px;
      background: var(--color-accent-tint);
      color: var(--color-accent);
      font-size: 12px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      margin-bottom: 12px;
    }

    .article-card h2 {
      font-size: 22px;
      line-height: 1.25;
      margin: 0 0 12px;
      color: var(--color-ink);
    }

    .article-card p {
      color: var(--color-muted);
      font-size: 15px;
      line-height: 1.55;
    }

    @media (max-width: 640px) {
      .blog-hero h1 { font-size: 36px; }
      .articles-grid { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="shell">
    <header class="blog-header">
      <a href="/">
        <img src="/assets/settleysend-logo.svg" alt="SettleySend">
      </a>
      <a href="/" class="back-link">← Back to home</a>
    </header>

    <section class="blog-hero">
      <h1>Articles</h1>
      <p>Guides, comparisons, and insights on stablecoin remittance and sending money internationally.</p>
    </section>

    <main>
      <div class="articles-grid">
        ${articleCards}
      </div>
    </main>
  </div>
</body>
</html>`;
}

// Build process
const contentDir = path.join(__dirname, 'content');
const outputDir = path.join(__dirname, 'public', 'blog');

// Create output directory
if (!fs.existsSync(outputDir)) {
  fs.mkdirSync(outputDir, { recursive: true });
}

// Collect all articles
const articles = [];

// Recursively find all markdown files
function findMarkdownFiles(dir, category) {
  const files = fs.readdirSync(dir);
  files.forEach(file => {
    const filePath = path.join(dir, file);
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      findMarkdownFiles(filePath, file);
    } else if (file.endsWith('.md')) {
      const md = fs.readFileSync(filePath, 'utf8');
      const fm = extractFrontmatter(md);
      const slug = path.basename(file, '.md');
      const content = parseMarkdown(md);
      
      const article = {
        slug,
        category: fm.category || category,
        title: fm.title || slug,
        description: fm.description || '',
        content
      };
      
      articles.push(article);
      
      // Write individual article page
      const html = articleTemplate(article.title, article.description, article.content);
      fs.writeFileSync(path.join(outputDir, `${slug}.html`), html);
      console.log(`✓ Generated: blog/${slug}.html`);
    }
  });
}

findMarkdownFiles(contentDir, '');

// Write index page
const indexHtml = indexTemplate(articles);
fs.writeFileSync(path.join(outputDir, 'index.html'), indexHtml);
console.log(`✓ Generated: blog/index.html (${articles.length} articles)`);

console.log('\nBlog build complete!');
