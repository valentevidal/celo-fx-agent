-- Audit log: every vault address computed and shown to a user.
-- One row per (code, chain) pair. Upsert-safe: re-requesting the same
-- payment link does not create duplicate rows.
create table if not exists vault_audit (
  id              bigserial primary key,
  code            text        not null,
  vault_address   text        not null,
  chain           text        not null,
  token           text        not null,
  sender_chat_id  bigint,
  created_at      timestamptz not null default now()
);

create unique index if not exists vault_audit_code_chain_idx
  on vault_audit (code, chain);

create index if not exists vault_audit_vault_address_idx
  on vault_audit (lower(vault_address));

create index if not exists vault_audit_sender_chat_id_idx
  on vault_audit (sender_chat_id);
