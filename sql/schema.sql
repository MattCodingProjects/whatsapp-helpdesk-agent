-- Enable pgvector extension
CREATE EXTENSION IF NOT EXISTS vector;

-- IT documentation chunks for RAG
CREATE TABLE IF NOT EXISTS documents (
  id SERIAL PRIMARY KEY,
  source TEXT NOT NULL,           -- filename or URL the chunk came from
  content TEXT NOT NULL,          -- raw text chunk
  embedding vector(1536),         -- OpenAI text-embedding-3-small or equivalent
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS documents_embedding_idx
  ON documents USING ivfflat (embedding vector_cosine_ops)
  WITH (lists = 100);
