import { Migration } from '@mikro-orm/migrations';

/**
 * Tables, keys, CHECK constraints and indexes.
 *
 * Every guarantee of section 6 that can be expressed declaratively lives here:
 * - uniqueness: one wallet per (player, currency); one transaction per idempotency key and per
 *   (provider, external id); one ledger entry per (transaction, wallet); one entry per wallet version;
 *   at most one PROCESSED reversal per referenced transaction;
 * - non-negativity: wallet balance, ledger balances, amounts;
 * - consistency between tables: composite foreign keys force ledger currency = wallet currency and
 *   ledger amount/currency/wallet = transaction amount/currency/wallet, and a reference to belong to
 *   the same wallet.
 * Rules that need to look at other rows (immutability, ledger chain, wallet ⇔ ledger) are triggers,
 * added by the next migration.
 */
export class Migration20261125000001_InitialSchema extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      create table wallets (
        id              uuid           primary key,
        player_id       varchar(128)   not null check (char_length(player_id) > 0),
        currency        char(3)        not null check (currency ~ '^[A-Z]{3}$'),
        balance_amount  numeric(20, 2) not null check (balance_amount >= 0),
        version         integer        not null check (version >= 1),
        created_at      timestamptz    not null,
        updated_at      timestamptz    not null,
        constraint wallets_player_currency_uq unique (player_id, currency),
        constraint wallets_id_currency_uq unique (id, currency)
      );
    `);

    this.addSql(`
      create table wager_transactions (
        id                                 uuid           primary key,
        provider_id                        varchar(64)    not null check (char_length(provider_id) > 0),
        external_transaction_id            varchar(128)   not null check (char_length(external_transaction_id) > 0),
        idempotency_key                    varchar(255)   not null check (char_length(idempotency_key) > 0),
        payload_hash                       char(64)       not null check (payload_hash ~ '^[0-9a-f]{64}$'),
        wallet_id                          uuid           not null references wallets (id),
        player_id                          varchar(128)   not null check (char_length(player_id) > 0),
        round_id                           varchar(128)   not null check (char_length(round_id) > 0),
        game_id                            varchar(128)   not null check (char_length(game_id) > 0),
        kind                               varchar(16)    not null
          check (kind in ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        amount                             numeric(20, 2) not null check (amount >= 0),
        currency                           char(3)        not null check (currency ~ '^[A-Z]{3}$'),
        reference_external_transaction_id  varchar(128)   null,
        reference_transaction_id           uuid           null,
        status                             varchar(24)    not null
          check (status in ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        failure_code                       varchar(64)    null,
        observed_balance_amount            numeric(20, 2) null check (observed_balance_amount >= 0),
        observed_balance_currency          char(3)        null,
        reference_attempts                 integer        not null default 0 check (reference_attempts >= 0),
        next_reference_attempt_at          timestamptz    null,
        created_at                         timestamptz    not null,
        updated_at                         timestamptz    not null,
        processed_at                       timestamptz    null,

        constraint wager_tx_idempotency_key_uq unique (idempotency_key),
        constraint wager_tx_provider_external_uq unique (provider_id, external_transaction_id),
        -- targets of composite foreign keys (id is already unique, these only widen it)
        constraint wager_tx_id_wallet_uq unique (id, wallet_id),
        constraint wager_tx_ledger_match_uq unique (id, wallet_id, amount, currency),

        constraint wager_tx_reference_same_wallet_fk
          foreign key (reference_transaction_id, wallet_id) references wager_transactions (id, wallet_id),
        constraint wager_tx_amount_positive_ck check (amount > 0 or kind = 'LOSS'),
        constraint wager_tx_reference_required_ck
          check (kind not in ('REFUND', 'ROLLBACK') or reference_external_transaction_id is not null),
        constraint wager_tx_reference_forbidden_ck
          check (kind not in ('BET', 'OPENING') or reference_external_transaction_id is null),
        constraint wager_tx_no_self_reference_ck
          check (reference_external_transaction_id is distinct from external_transaction_id
                 and reference_transaction_id is distinct from id),
        constraint wager_tx_internal_namespace_ck check ((kind = 'OPENING') = (provider_id = '__internal__')),
        constraint wager_tx_failure_code_ck check ((status in ('REJECTED', 'FAILED')) = (failure_code is not null)),
        constraint wager_tx_processed_at_ck check ((status = 'PROCESSED') = (processed_at is not null)),
        constraint wager_tx_reference_resolution_ck check (reference_transaction_id is null or status = 'PROCESSED'),
        constraint wager_tx_pending_schedule_ck
          check ((status = 'PENDING_REFERENCE') = (next_reference_attempt_at is not null)),
        constraint wager_tx_observed_balance_ck
          check ((observed_balance_amount is null) = (observed_balance_currency is null))
      );
    `);

    // A referenced transaction can be reversed (REFUND or ROLLBACK) at most once.
    this.addSql(`
      create unique index wager_tx_single_reversal_uq
        on wager_transactions (reference_transaction_id)
        where status = 'PROCESSED' and kind in ('REFUND', 'ROLLBACK');
    `);
    this.addSql(`
      create index wager_tx_pending_reference_due_idx
        on wager_transactions (next_reference_attempt_at)
        where status = 'PENDING_REFERENCE';
    `);
    this.addSql(`
      create index wager_tx_pending_by_reference_idx
        on wager_transactions (wallet_id, provider_id, reference_external_transaction_id)
        where status = 'PENDING_REFERENCE';
    `);
    this.addSql(`create index wager_tx_wallet_created_idx on wager_transactions (wallet_id, created_at);`);

    this.addSql(`
      create table wallet_ledger_entries (
        id                     uuid           primary key,
        wallet_id              uuid           not null,
        transaction_id         uuid           not null,
        direction              varchar(6)     not null check (direction in ('DEBIT', 'CREDIT')),
        amount                 numeric(20, 2) not null check (amount > 0),
        currency               char(3)        not null,
        balance_before_amount  numeric(20, 2) not null check (balance_before_amount >= 0),
        balance_after_amount   numeric(20, 2) not null check (balance_after_amount >= 0),
        wallet_version         integer        not null check (wallet_version >= 1),
        created_at             timestamptz    not null,

        constraint ledger_wallet_currency_fk
          foreign key (wallet_id, currency) references wallets (id, currency),
        constraint ledger_transaction_match_fk
          foreign key (transaction_id, wallet_id, amount, currency)
          references wager_transactions (id, wallet_id, amount, currency),
        constraint ledger_one_entry_per_transaction_uq unique (transaction_id, wallet_id),
        constraint ledger_wallet_version_uq unique (wallet_id, wallet_version),
        constraint ledger_arithmetic_ck check (
          (direction = 'CREDIT' and balance_after_amount = balance_before_amount + amount)
          or (direction = 'DEBIT' and balance_after_amount = balance_before_amount - amount)
        )
      );
    `);

    this.addSql(`
      create table inbox_messages (
        consumer_name  varchar(128) not null,
        message_id     varchar(256) not null,
        payload_hash   char(64)     not null check (payload_hash ~ '^[0-9a-f]{64}$'),
        received_at    timestamptz  not null,
        processed_at   timestamptz  null,
        constraint inbox_messages_pk primary key (consumer_name, message_id)
      );
    `);

    this.addSql(`
      create table outbox_messages (
        id               uuid         primary key,
        aggregate_id     uuid         not null,
        event_type       varchar(128) not null,
        payload          jsonb        not null,
        occurred_at      timestamptz  not null,
        attempts         integer      not null default 0 check (attempts >= 0),
        next_attempt_at  timestamptz  null,
        published_at     timestamptz  null,
        last_error       text         null,
        constraint outbox_schedule_ck check ((published_at is null) = (next_attempt_at is not null))
      );
    `);
    this.addSql(`
      create index outbox_due_idx on outbox_messages (next_attempt_at, occurred_at)
        where published_at is null;
    `);
  }

  override async down(): Promise<void> {
    this.addSql('drop table if exists outbox_messages;');
    this.addSql('drop table if exists inbox_messages;');
    this.addSql('drop table if exists wallet_ledger_entries;');
    this.addSql('drop table if exists wager_transactions;');
    this.addSql('drop table if exists wallets;');
  }
}
