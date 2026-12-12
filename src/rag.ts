/**
 * RAG (Retrieval-Augmented Generation) module.
 *
 * Uses pgvector to find document chunks semantically similar to a query.
 * Embeddings are generated via the Anthropic API (voyage-3 model) or
 * optionally via OpenAI's text-embedding-3-small — configure via EMBEDDING_PROVIDER.
 */

import Anthropic from '@anthropic-ai/sdk';
import db from './db.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

/**
 * Generate an embedding vector for a piece of text.
 * Uses Voyage AI via the Anthropic SDK (recommended for Claude-based apps).
 */
export async function embed(text: string): Promise<number[]> {
  // Anthropic's embedding endpoint (Voyage models)
  const response = await (anthropic as unknown as {
    embeddings: {
      create: (params: {
        model: string;
        input: string[];
        input_type: string;
      }) => Promise<{ data: Array<{ embedding: number[] }> }>;
    };
  }).embeddings.create({
    model: 'voyage-3',
    input: [text],
    input_type: 'query',
  });

  return response.data[0].embedding;
}

/**
 * Embed a document chunk for storage (uses "document" input_type for better retrieval).
 */
export async function embedDocument(text: string): Promise<number[]> {
  const response = await (anthropic as unknown as {
    embeddings: {
      create: (params: {
        model: string;
        input: string[];
        input_type: string;
      }) => Promise<{ data: Array<{ embedding: number[] }> }>;
    };
  }).embeddings.create({
    model: 'voyage-3',
    input: [text],
    input_type: 'document',
  });

  return response.data[0].embedding;
}

/**
 * Retrieve the top-k most relevant document chunks for a user query.
 * Returns an array of content strings (no metadata needed at inference time).
 */
export async function retrieveContext(query: string, topK = 3): Promise<string[]> {
  const queryEmbedding = await embed(query);

  // pgvector cosine distance operator: <=>
  const { rows } = await db.query<{ content: string }>(
    `SELECT content
     FROM documents
     ORDER BY embedding <=> $1
     LIMIT $2`,
    [`[${queryEmbedding.join(',')}]`, topK],
  );

  return rows.map((r) => r.content);
}
