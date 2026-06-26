-- Store the vault address (ERC-20 Transfer `to`) on every deposit row so
-- the admin can cross-reference with vault_audit without an on-chain lookup.
alter table deposits add column if not exists vault_address text;
create index if not exists deposits_vault_address_idx on deposits (lower(vault_address));
