-- FlakeHound result store, PostgreSQL 14 or newer.
-- Sizing (docs/PLAN.md budgets about 1 KB per result): one `results` row per test case per
-- upload holds only ids, status and duration unless the case failed, errored or was skipped;
-- then it holds the message and trace, which normaliseJunit has already cut. Suite, class,
-- name and file are stored once per repository in `tests`.

CREATE TABLE IF NOT EXISTS uploads (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repo        text        NOT NULL,
  run_id      bigint      NOT NULL,
  attempt     integer     NOT NULL,
  job         text        NOT NULL,
  os          text        NOT NULL,
  workflow    text        NOT NULL,
  sha         text        NOT NULL,
  branch      text        NOT NULL,
  started_at  timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repo, run_id, attempt, job, os)
);

-- history(): one repository's runs in a time window.
CREATE INDEX IF NOT EXISTS uploads_repo_started_at ON uploads (repo, started_at);
-- testsOnSha(): one repository's runs on a commit.
CREATE INDEX IF NOT EXISTS uploads_repo_sha ON uploads (repo, sha);

CREATE TABLE IF NOT EXISTS tests (
  repo      text NOT NULL,
  test_id   text NOT NULL,
  suite     text NOT NULL,
  classname text,
  name      text NOT NULL,
  file      text,
  PRIMARY KEY (repo, test_id)
);

CREATE TABLE IF NOT EXISTS results (
  upload_id      bigint  NOT NULL REFERENCES uploads (id) ON DELETE CASCADE,
  position       integer NOT NULL,
  test_id        text    NOT NULL,
  status         text    NOT NULL CHECK (status IN ('passed', 'failed', 'error', 'skipped')),
  duration_ms    bigint  NOT NULL, -- normaliseJunit allows any safe integer, past int4
  rerun_failures integer,
  message        text,
  stack          text,
  output         text,
  PRIMARY KEY (upload_id, position)
);

-- history() with testIds: one test's results across uploads.
CREATE INDEX IF NOT EXISTS results_test_id ON results (test_id, upload_id);
