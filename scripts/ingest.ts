/**
 * IT documentation ingestion script.
 *
 * Usage:
 *   npm run ingest -- --file ./docs/vpn-guide.pdf
 *   npm run ingest -- --dir ./docs/
 *
 * Reads plain text, Markdown, and PDF files, splits them into chunks,
 * generates embeddings, and upserts into the `documents` table.
 *
 * Install extra deps for this script:
 *   npm install pdf-parse glob
 *   npm install -D @types/pdf-parse
 */

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import db from '../src/db.js';
import { embedDocument } from '../src/rag.js';

const CHUNK_SIZE = 500;      // approximate tokens per chunk
const CHUNK_OVERLAP = 50;    // token overlap between consecutive chunks

// ─── Chunking ─────────────────────────────────────────────────────────────────

function chunkText(text: string): string[] {
  // Rough token approximation: 1 token ≈ 4 chars
  const charSize = CHUNK_SIZE * 4;
  const charOverlap = CHUNK_OVERLAP * 4;

  const chunks: string[] = [];
  let start = 0;

  while (start < text.length) {
    const end = Math.min(start + charSize, text.length);
    chunks.push(text.slice(start, end).trim());
    if (end === text.length) break;
    start += charSize - charOverlap;
  }

  return chunks.filter((c) => c.length > 100); // drop tiny trailing chunks
}

// ─── File reading ─────────────────────────────────────────────────────────────

async function readFile(filePath: string): Promise<string> {
  const ext = path.extname(filePath).toLowerCase();

  if (ext === '.pdf') {
    // Requires: npm install pdf-parse
    const pdfParse = await import('pdf-parse').then((m) => m.default);
    const buffer = fs.readFileSync(filePath);
    const data = await pdfParse(buffer);
    return data.text;
  }

  // Plain text, Markdown, etc.
  return fs.readFileSync(filePath, 'utf-8');
}

// ─── Ingestion ────────────────────────────────────────────────────────────────

async function ingestFile(filePath: string): Promise<void> {
  const absPath = path.resolve(filePath);
  console.log(`\nIngesting: ${absPath}`);

  const text = await readFile(absPath);
  const chunks = chunkText(text);
  console.log(`  ${chunks.length} chunks`);

  // Delete existing chunks from the same source so re-ingestion is idempotent
  await db.query('DELETE FROM documents WHERE source = $1', [absPath]);

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    process.stdout.write(`  Embedding chunk ${i + 1}/${chunks.length}...\r`);

    const embedding = await embedDocument(chunk);

    await db.query(
      `INSERT INTO documents (source, content, embedding)
       VALUES ($1, $2, $3)`,
      [absPath, chunk, `[${embedding.join(',')}]`],
    );
  }

  console.log(`  Done: ${chunks.length} chunks ingested from ${path.basename(absPath)}`);
}

async function ingestDirectory(dirPath: string): Promise<void> {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });

  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await ingestDirectory(full);
    } else if (/\.(txt|md|pdf)$/i.test(entry.name)) {
      await ingestFile(full);
    }
  }
}

// ─── CLI entry point ──────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const fileIdx = args.indexOf('--file');
  const dirIdx = args.indexOf('--dir');

  if (fileIdx !== -1 && args[fileIdx + 1]) {
    await ingestFile(args[fileIdx + 1]);
  } else if (dirIdx !== -1 && args[dirIdx + 1]) {
    await ingestDirectory(args[dirIdx + 1]);
  } else {
    console.error('Usage: npm run ingest -- --file <path> | --dir <path>');
    process.exit(1);
  }

  await db.end();
  console.log('\nIngestion complete.');
}

main().catch((err) => {
  console.error('Ingestion failed:', err);
  process.exit(1);
});
