import type { MigrationInterface, QueryRunner } from 'typeorm';
export class WebsiteAssistant1796256063000 implements MigrationInterface {
  async up(q: QueryRunner) {
    await q.query(`
 CREATE TABLE website_assistant_settings (
 id int PRIMARY KEY CHECK(id=1), version int NOT NULL DEFAULT 1, assistant boolean NOT NULL DEFAULT false,
 imports boolean NOT NULL DEFAULT false, vectors boolean NOT NULL DEFAULT false,
 workspace text NOT NULL DEFAULT '', region text NOT NULL DEFAULT 'cn-beijing', encrypted_key text,
 model text NOT NULL DEFAULT 'qwen3.7-text-embedding', dimensions int NOT NULL DEFAULT 1024 CHECK(dimensions>0),
 checks jsonb NOT NULL DEFAULT '{}', installed_at timestamptz NOT NULL DEFAULT now(),
 cutover timestamptz NOT NULL DEFAULT (((now() AT TIME ZONE 'Asia/Shanghai')::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai'));
 INSERT INTO website_assistant_settings(id) VALUES (1);
 CREATE TABLE website_kb_files (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL, digest text NOT NULL, filename text NOT NULL, original bytea, created_at timestamptz NOT NULL DEFAULT now());
 CREATE UNIQUE INDEX kb_digest ON website_kb_files(digest) WHERE original IS NOT NULL;
 CREATE TABLE website_kb_parts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), file_id uuid NOT NULL REFERENCES website_kb_files, ordinal int NOT NULL,
 location text NOT NULL, body text, warning text NOT NULL, state text NOT NULL DEFAULT 'new' CHECK(state IN ('new','failed','done','skipped')), UNIQUE(file_id,ordinal));
 CREATE TABLE website_kb_candidates (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), part_id uuid NOT NULL REFERENCES website_kb_parts, version int NOT NULL DEFAULT 1,
 kind text NOT NULL CHECK(kind IN ('resource','knowledge','question','archive')), content jsonb NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','ignored','saved')), config_version int NOT NULL, result_id uuid, reviewer uuid, updated_at timestamptz NOT NULL DEFAULT now());
 CREATE INDEX kb_part_idx ON website_kb_candidates(part_id);
 CREATE TABLE website_kb_entries (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL, version int NOT NULL DEFAULT 1, published int,
 draft jsonb, state text NOT NULL CHECK(state IN ('draft','submitted','approved','returned','published','disabled','review')),
 reason text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now());
 CREATE TABLE website_kb_history (
 entry_id uuid NOT NULL REFERENCES website_kb_entries, version int NOT NULL, action text NOT NULL, actor uuid NOT NULL, content jsonb, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(entry_id,version));
 CREATE TABLE website_kb_vectors (
 entry_id uuid NOT NULL, version int NOT NULL, model text NOT NULL, dimensions int NOT NULL, embedding real[] NOT NULL,
 CHECK(cardinality(embedding)=dimensions), PRIMARY KEY(entry_id,version,model,dimensions), FOREIGN KEY(entry_id,version) REFERENCES website_kb_history);
 CREATE TABLE website_ai_sessions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL, identity_id uuid NOT NULL, scope text NOT NULL, title text NOT NULL,
 archived boolean NOT NULL DEFAULT false, deleted boolean NOT NULL DEFAULT false, version int NOT NULL DEFAULT 1,
 rounds int NOT NULL DEFAULT 0 CHECK(rounds BETWEEN 0 AND 100), tokens int NOT NULL DEFAULT 0 CHECK(tokens>=0),
 summary jsonb, covered int NOT NULL DEFAULT 0, failed_summary int, continued uuid REFERENCES website_ai_sessions,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
 CREATE INDEX ai_sessions_owner ON website_ai_sessions(identity_id,updated_at DESC);
 CREATE TABLE website_ai_turns (
 id uuid PRIMARY KEY, session_id uuid NOT NULL REFERENCES website_ai_sessions, seq int NOT NULL, kind text NOT NULL,
 question text NOT NULL, answer text NOT NULL DEFAULT '', refs uuid[] NOT NULL DEFAULT '{}', sources jsonb NOT NULL DEFAULT '[]',
 state text NOT NULL CHECK(state IN ('running','done','failed','stopped')), feedback text, attempts int NOT NULL DEFAULT 1,
 metrics jsonb NOT NULL DEFAULT '{}', started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz, UNIQUE(session_id,seq));
 CREATE TABLE website_ai_forms (
 id uuid PRIMARY KEY, session_id uuid NOT NULL REFERENCES website_ai_sessions, version int NOT NULL DEFAULT 1, owner_id uuid NOT NULL, identity_id uuid NOT NULL,
 state text NOT NULL CHECK(state IN ('incomplete','ready','created','cancelled')), payload jsonb, result jsonb, questioned boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
 CREATE INDEX ai_forms_session ON website_ai_forms(session_id);
 CREATE TABLE website_ai_calls (
 id uuid PRIMARY KEY, started_at timestamptz NOT NULL, elapsed_ms int NOT NULL, user_id uuid, session_id uuid, turn_id uuid, feature text NOT NULL, step text NOT NULL,
 model text NOT NULL, outcome text NOT NULL, retry int NOT NULL, usage jsonb, context_tokens int);
 CREATE INDEX ai_calls_time ON website_ai_calls(started_at);
 CREATE INDEX ai_calls_session ON website_ai_calls(session_id,turn_id);
 `);
  }
  down(): Promise<void> {
    return Promise.reject(
      new Error('Preserve assistant conversations on rollback'),
    );
  }
}
