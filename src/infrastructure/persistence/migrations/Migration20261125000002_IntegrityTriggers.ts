import { Migration } from '@mikro-orm/migrations';

/**
 * Integrity rules that need to look beyond a single row. They make the database the final authority:
 * even a buggy deployment or a manual SQL session cannot break them.
 *
 * 1. Ledger is append-only (no UPDATE / DELETE / TRUNCATE).
 * 2. Ledger chain: each entry starts where the previous entry of the wallet ended, belongs to a
 *    PROCESSED transaction, and its direction matches the transaction kind.
 * 3. Wallet ⇔ ledger (deferred to commit): the wallet's (version, balance) is exactly the last ledger
 *    entry's (wallet_version, balance_after) — "every balance change has an entry and vice versa".
 * 4. Wallet rows: identity columns immutable, version moves by +1 if and only if the balance moves,
 *    no DELETE.
 * 5. Wager transactions: terminal states are final, business columns are immutable, no DELETE.
 * 6. Inbox / outbox: identity and payload immutable; outbox publication cannot be undone.
 */
export class Migration20261125000002_IntegrityTriggers extends Migration {
  override async up(): Promise<void> {
    // 1. append-only ledger --------------------------------------------------------------------
    this.addSql(`
      create function wagering_forbid_mutation() returns trigger language plpgsql as $$
      begin
        raise exception '% on % is not allowed: rows are immutable', tg_op, tg_table_name
          using errcode = 'restrict_violation';
      end;
      $$;
    `);
    this.addSql(`
      create trigger wallet_ledger_entries_append_only
        before update or delete on wallet_ledger_entries
        for each row execute function wagering_forbid_mutation();
    `);
    this.addSql(`
      create trigger wallet_ledger_entries_no_truncate
        before truncate on wallet_ledger_entries
        for each statement execute function wagering_forbid_mutation();
    `);

    // 2. ledger chain -----------------------------------------------------------------------------
    this.addSql(`
      create function wallet_ledger_entries_validate() returns trigger language plpgsql as $$
      declare
        tx_status varchar;
        tx_kind varchar;
        previous_after numeric(20, 2);
      begin
        select status, kind into tx_status, tx_kind from wager_transactions where id = new.transaction_id;
        if tx_status is distinct from 'PROCESSED' then
          raise exception 'ledger entry % references transaction % in status %', new.id, new.transaction_id, tx_status
            using errcode = 'check_violation';
        end if;
        if tx_kind = 'LOSS'
           or (tx_kind = 'BET' and new.direction <> 'DEBIT')
           or (tx_kind in ('WIN', 'REFUND', 'OPENING') and new.direction <> 'CREDIT') then
          raise exception 'ledger direction % is not valid for a % transaction', new.direction, tx_kind
            using errcode = 'check_violation';
        end if;

        select balance_after_amount into previous_after
          from wallet_ledger_entries
         where wallet_id = new.wallet_id and wallet_version = new.wallet_version - 1;
        if found then
          if previous_after <> new.balance_before_amount then
            raise exception 'ledger chain broken for wallet %: version % starts at % but previous ended at %',
              new.wallet_id, new.wallet_version, new.balance_before_amount, previous_after
              using errcode = 'check_violation';
          end if;
        elsif not (
          new.balance_before_amount = 0 and (
            new.wallet_version = 1
            -- wallet opened with zero balance (version 1, no OPENING entry): first entry is version 2
            or (new.wallet_version = 2
                and not exists (select 1 from wallet_ledger_entries where wallet_id = new.wallet_id))
          )
        ) then
          raise exception 'ledger chain broken for wallet %: no entry for version %', new.wallet_id, new.wallet_version - 1
            using errcode = 'check_violation';
        end if;
        return new;
      end;
      $$;
    `);
    this.addSql(`
      create trigger wallet_ledger_entries_validate
        before insert on wallet_ledger_entries
        for each row execute function wallet_ledger_entries_validate();
    `);

    // 3. wallet <=> ledger, checked at commit -----------------------------------------------------
    this.addSql(`
      create function wallets_assert_ledger_consistency(target_wallet uuid) returns void language plpgsql as $$
      declare
        current_version integer;
        current_balance numeric(20, 2);
        has_entries boolean;
      begin
        select version, balance_amount into current_version, current_balance from wallets where id = target_wallet;
        if not found then
          return;
        end if;
        select exists (select 1 from wallet_ledger_entries where wallet_id = target_wallet) into has_entries;
        if not has_entries and current_version = 1 and current_balance = 0 then
          return; -- opened with zero balance, never moved
        end if;
        if not exists (
             select 1 from wallet_ledger_entries
              where wallet_id = target_wallet
                and wallet_version = current_version
                and balance_after_amount = current_balance)
           or exists (
             select 1 from wallet_ledger_entries
              where wallet_id = target_wallet and wallet_version > current_version) then
          raise exception 'wallet % (version %, balance %) is not backed by its ledger',
            target_wallet, current_version, current_balance
            using errcode = 'check_violation';
        end if;
      end;
      $$;
    `);
    this.addSql(`
      create function wallets_ledger_consistency_trigger() returns trigger language plpgsql as $$
      begin
        if tg_table_name = 'wallets' then
          perform wallets_assert_ledger_consistency(new.id);
        else
          perform wallets_assert_ledger_consistency(new.wallet_id);
        end if;
        return null;
      end;
      $$;
    `);
    this.addSql(`
      create constraint trigger wallets_ledger_consistency
        after insert or update on wallets
        deferrable initially deferred
        for each row execute function wallets_ledger_consistency_trigger();
    `);
    this.addSql(`
      create constraint trigger wallet_ledger_entries_wallet_consistency
        after insert on wallet_ledger_entries
        deferrable initially deferred
        for each row execute function wallets_ledger_consistency_trigger();
    `);

    // 4. wallet row guards --------------------------------------------------------------------------
    this.addSql(`
      create function wallets_guard_update() returns trigger language plpgsql as $$
      begin
        if tg_op = 'DELETE' then
          raise exception 'wallets cannot be deleted' using errcode = 'restrict_violation';
        end if;
        if (new.id, new.player_id, new.currency, new.created_at)
           is distinct from (old.id, old.player_id, old.currency, old.created_at) then
          raise exception 'wallet identity columns are immutable' using errcode = 'restrict_violation';
        end if;
        if new.balance_amount <> old.balance_amount and new.version <> old.version + 1 then
          raise exception 'wallet version must increase by exactly one when the balance changes'
            using errcode = 'check_violation';
        end if;
        if new.balance_amount = old.balance_amount and new.version <> old.version then
          raise exception 'wallet version can only change together with the balance'
            using errcode = 'check_violation';
        end if;
        return new;
      end;
      $$;
    `);
    this.addSql(`
      create trigger wallets_guard_update
        before update or delete on wallets
        for each row execute function wallets_guard_update();
    `);

    // 5. wager transaction guards -------------------------------------------------------------------
    this.addSql(`
      create function wager_transactions_guard_update() returns trigger language plpgsql as $$
      begin
        if tg_op = 'DELETE' then
          raise exception 'wager transactions cannot be deleted' using errcode = 'restrict_violation';
        end if;
        if old.status in ('PROCESSED', 'REJECTED', 'FAILED') then
          raise exception 'wager transaction % is % (terminal) and cannot change', old.id, old.status
            using errcode = 'restrict_violation';
        end if;
        if (new.id, new.provider_id, new.external_transaction_id, new.idempotency_key, new.payload_hash,
            new.wallet_id, new.player_id, new.round_id, new.game_id, new.kind, new.amount, new.currency,
            new.reference_external_transaction_id, new.created_at)
           is distinct from
           (old.id, old.provider_id, old.external_transaction_id, old.idempotency_key, old.payload_hash,
            old.wallet_id, old.player_id, old.round_id, old.game_id, old.kind, old.amount, old.currency,
            old.reference_external_transaction_id, old.created_at) then
          raise exception 'wager transaction business columns are immutable' using errcode = 'restrict_violation';
        end if;
        return new;
      end;
      $$;
    `);
    this.addSql(`
      create trigger wager_transactions_guard_update
        before update or delete on wager_transactions
        for each row execute function wager_transactions_guard_update();
    `);
    this.addSql(`
      create trigger wager_transactions_no_truncate
        before truncate on wager_transactions
        for each statement execute function wagering_forbid_mutation();
    `);

    // 6. inbox / outbox guards ----------------------------------------------------------------------
    this.addSql(`
      create function inbox_messages_guard_update() returns trigger language plpgsql as $$
      begin
        if (new.consumer_name, new.message_id, new.payload_hash, new.received_at)
           is distinct from (old.consumer_name, old.message_id, old.payload_hash, old.received_at)
           or (old.processed_at is not null and new.processed_at is distinct from old.processed_at) then
          raise exception 'inbox message identity is immutable' using errcode = 'restrict_violation';
        end if;
        return new;
      end;
      $$;
    `);
    this.addSql(`
      create trigger inbox_messages_guard_update
        before update on inbox_messages
        for each row execute function inbox_messages_guard_update();
    `);
    this.addSql(`
      create function outbox_messages_guard() returns trigger language plpgsql as $$
      begin
        if tg_op = 'DELETE' then
          if old.published_at is null then
            raise exception 'unpublished outbox messages cannot be deleted' using errcode = 'restrict_violation';
          end if;
          return old; -- retention of published events is allowed
        end if;
        if (new.id, new.aggregate_id, new.event_type, new.payload, new.occurred_at)
           is distinct from (old.id, old.aggregate_id, old.event_type, old.payload, old.occurred_at)
           or (old.published_at is not null and new.published_at is distinct from old.published_at) then
          raise exception 'outbox message content is immutable and publication cannot be undone'
            using errcode = 'restrict_violation';
        end if;
        return new;
      end;
      $$;
    `);
    this.addSql(`
      create trigger outbox_messages_guard
        before update or delete on outbox_messages
        for each row execute function outbox_messages_guard();
    `);
  }

  override async down(): Promise<void> {
    this.addSql('drop trigger if exists outbox_messages_guard on outbox_messages;');
    this.addSql('drop function if exists outbox_messages_guard();');
    this.addSql('drop trigger if exists inbox_messages_guard_update on inbox_messages;');
    this.addSql('drop function if exists inbox_messages_guard_update();');
    this.addSql('drop trigger if exists wager_transactions_no_truncate on wager_transactions;');
    this.addSql('drop trigger if exists wager_transactions_guard_update on wager_transactions;');
    this.addSql('drop function if exists wager_transactions_guard_update();');
    this.addSql('drop trigger if exists wallets_guard_update on wallets;');
    this.addSql('drop function if exists wallets_guard_update();');
    this.addSql('drop trigger if exists wallet_ledger_entries_wallet_consistency on wallet_ledger_entries;');
    this.addSql('drop trigger if exists wallets_ledger_consistency on wallets;');
    this.addSql('drop function if exists wallets_ledger_consistency_trigger();');
    this.addSql('drop function if exists wallets_assert_ledger_consistency(uuid);');
    this.addSql('drop trigger if exists wallet_ledger_entries_validate on wallet_ledger_entries;');
    this.addSql('drop function if exists wallet_ledger_entries_validate();');
    this.addSql('drop trigger if exists wallet_ledger_entries_no_truncate on wallet_ledger_entries;');
    this.addSql('drop trigger if exists wallet_ledger_entries_append_only on wallet_ledger_entries;');
    this.addSql('drop function if exists wagering_forbid_mutation();');
  }
}
