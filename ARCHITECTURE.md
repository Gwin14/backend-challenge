# Arquitetura, decisões e trade-offs

> Resumo: **a unidade de concorrência é a linha da wallet**. Toda escrita que move dinheiro acontece numa única transação SQL que trava essa linha (`SELECT … FOR UPDATE`). Inbox, transação, saldo, ledger e outbox são confirmados juntos. O banco é a autoridade final: unicidade, imutabilidade, não-negatividade e a coerência entre saldo e ledger são garantidas por constraints e triggers, não só pelo código.

## Sumário

1. [Visão geral](#1-visão-geral)
2. [Stack e escolha do ORM](#2-stack-e-escolha-do-orm)
3. [Money](#3-money)
4. [Concorrência](#4-concorrência)
5. [Idempotência](#5-idempotência)
6. [Garantias no schema](#6-garantias-no-schema)
7. [Modelo de domínio e regras](#7-modelo-de-domínio-e-regras)
8. [Códigos de falha](#8-códigos-de-falha)
9. [HTTP](#9-http)
10. [Processamento por SQS](#10-processamento-por-sqs)
11. [Transactional outbox](#11-transactional-outbox)
12. [Observabilidade](#12-observabilidade)
13. [Autenticação](#13-autenticação)
14. [Teste de carga](#14-teste-de-carga)
15. [Estratégia de testes](#15-estratégia-de-testes)
16. [Limitações e próximos passos](#16-limitações-e-próximos-passos)

---

## 1. Visão geral

```
            HTTP (3 réplicas atrás do nginx)          SQS wager-transactions.fifo
                       │                                         │
          WageringController / WalletsController       WagerQueueConsumer (inbox)
                       └──────────────┬──────────────────────────┘
                                      ▼
                     SubmitWagerTransactionUseCase  ◄── o MESMO caso de uso para os dois canais
                                      │  UnitOfWork.transactional()  (1 transação SQL)
        ┌───────────────┬─────────────┼───────────────┬────────────────┐
     inbox row     wallet FOR UPDATE   transaction row   ledger entry   outbox events
                                      │ commit
                                      ▼
   PublishOutboxUseCase (FOR UPDATE SKIP LOCKED) ──► SQS wagering-events.fifo
   ResolvePendingReferencesUseCase (backoff)     ──► resolve PENDING_REFERENCE
```

Camadas (hexagonal):

| Camada | Conteúdo | Depende de |
|---|---|---|
| `domain/` | `Money`, `Wallet`, `WalletLedgerEntry`, `WagerTransaction`, `WagerProcessor`, `InboxMessage`, `OutboxMessage`, eventos | nada (sem Nest, sem ORM) |
| `application/` | casos de uso, portas (`UnitOfWork`, repositórios, `Clock`, `IdGenerator`, `Metrics`, `EventPublisher`), hash de payload, retry | domínio |
| `infrastructure/` | MikroORM (records, mapeadores, repositórios, migrations), SQS, workers, pino, Prometheus, config | aplicação e domínio |
| `interfaces/` | controllers HTTP, filtro de erros, guard de auth, consumer SQS, contratos zod compartilhados | aplicação |

O Nest só faz a fiação em `app.module.ts`, com factory providers. Os casos de uso são classes TypeScript puras, testáveis sem o framework.

Cada instância roda os quatro papéis: API, consumer, publisher e worker de pendências, ligados ou desligados por variável de ambiente. Nenhum deles depende de ser instância única: o trabalho é dividido por locks de linha no banco.

## 2. Stack e escolha do ORM

- **Bun 1.4** roda TypeScript direto (sem build). O `tsconfig.json` (com `experimentalDecorators`/`emitDecoratorMetadata`) é lido em runtime para o DI do Nest. A checagem de tipos é feita por `tsc --noEmit` em modo strict, com `noUncheckedIndexedAccess`.
- **NestJS 12**, plataforma Express.
- **MikroORM 7 (PostgreSQL)**, o ORM preferencial. Como é usado:
  - **`EntityManager.transactional()`** define a fronteira transacional (`MikroOrmUnitOfWork`), com isolamento **READ COMMITTED** explícito. Cada unidade de trabalho faz `em.fork({ clear: true })`, então nenhum estado do identity map vaza entre requisições.
  - **`LockMode.PESSIMISTIC_WRITE`** (`em.findOne(..., { lockMode })`) faz o lock da wallet e, no worker, da transação pendente.
  - **Identity map desligado nas leituras** (`disableIdentityMap: true`). Depois de esperar um lock, a transação precisa ver a linha como o detentor anterior a confirmou, nunca uma cópia em cache.
  - **Escritas explícitas em vez de `flush()`.** Uso `em.insert`, `em.nativeUpdate` condicional (`WHERE id = ? AND version = ?` / `AND status = ?`) e SQL nativo onde o Unit of Work não consegue expressar a operação: `INSERT … ON CONFLICT DO NOTHING RETURNING` (inbox), `FOR UPDATE SKIP LOCKED` (outbox) e `SUM … FILTER` (reconciliação). Num fluxo financeiro, a **ordem** das escritas importa: os triggers do ledger conferem status da transação e cadeia de saldos. As **guardas** no `WHERE` também importam. Deixar o UoW decidir a ordem e as condições esconderia exatamente o que precisa ser auditável.
  - **Entidades via `EntitySchema`**, separadas do domínio, com mapeadores nos dois sentidos. O domínio não conhece decorators nem tipos do ORM. A reidratação usa sempre a factory `rehydrate`.
  - **Migrations versionadas e reversíveis** (`@mikro-orm/migrations`), declaradas numa lista explícita (`migrationsList`), sem glob de arquivos. Cada migration tem `up()` e `down()`. A reversão completa é testada (`schema.test.ts`).
- **PostgreSQL 17.**
- **SQS via LocalStack 4.9** (fixado: as versões novas exigem token).

## 3. Money

- Internamente é um **`bigint` de unidades mínimas** (centavos). Nenhuma operação monetária passa por `number`, nem transitoriamente. `0.10 + 0.20 = 0.30` é exato.
- Entrada (`Money.from`): string decimal **não negativa**, sem sinal, sem expoente, sem espaços, sem zeros à esquerda e com **no máximo 2 casas**. `"25"` e `"25.5"` são aceitos e normalizados para `"25.00"` e `"25.50"`. `"25.005"` é **rejeitado, nunca arredondado**. O limite é de 18 dígitos inteiros, para caber em `numeric(20,2)`.
- `Money.fromTrusted` reconstrói valores produzidos pelo próprio sistema (colunas, somas, diferenças), que podem ser negativos. Continua exigindo representação decimal exata.
- Moedas diferentes lançam `CurrencyMismatchError`. O modelo é multi-moeda, e os testes cobrem conflito BRL/USD.
- **Persistência:** `amount numeric(20,2)` + `currency char(3)`. O driver `pg` devolve `numeric` como **string** (`"975.00"`), então a reidratação é exata. Agregações (`SUM`) são convertidas com `::text` no SQL.
- Os eventos carregam `MoneyProps` (`{ amount: "25.00", currency: "BRL" }`), nunca a instância.

## 4. Concorrência

### Estratégia: lock pessimista por wallet, com guarda otimista e constraints como rede final

1. **`SELECT … FOR UPDATE` na linha da wallet** é o primeiro passo de toda escrita que pode mover o saldo (submissão, resolução de pendência, reconciliação). Ele serializa as escritas *daquela* wallet entre todas as instâncias, já que o lock vive no PostgreSQL. Wallets diferentes não disputam nada. **Não existe lock global.**
2. O saldo é calculado em memória pelo agregado e gravado com **`UPDATE … WHERE id = ? AND version = ?`**. Com o lock isso sempre afeta uma linha; se não afetar, é `ConcurrencyConflictError` (defesa em profundidade contra um bug que pule o lock).
3. **Constraints no banco:** `balance_amount >= 0`, trigger de versão (+1 se e somente se o saldo mudar), cadeia do ledger e consistência wallet ⇔ ledger no commit (§6). Mesmo um código errado não consegue gravar um lost update nem um saldo negativo.

**Por que pessimista e não otimista puro?** A carga típica de cassino tem *hot wallets*: o mesmo jogador fazendo apostas rápidas, vários provedores ao mesmo tempo. Com otimismo puro, cada conflito vira rollback mais retry, e sob contenção o número de retries explode (livelock e cauda de latência). Com `FOR UPDATE`, as transações formam fila no lock, cada uma segura o lock por poucos milissegundos, e o throughput da hot wallet fica limitado pelo tempo da transação, não por retries. O `version` continua existindo como guarda e como número de sequência do ledger.

**Por que não SERIALIZABLE?** Ele detectaria os mesmos conflitos, mas abortando transações (mais retries). READ COMMITTED com lock explícito dá a mesma correção para o padrão "ler saldo → decidir → escrever" de uma única linha, com menos abortos. Dentro do lock, cada comando enxerga tudo que já foi confirmado (snapshot por comando no READ COMMITTED). Por isso a checagem de idempotência feita **depois** do lock é definitiva.

**Ordem de locks e deadlock:** cada transação trava no máximo uma wallet e, quando trava a transação pendente, faz isso **depois** da wallet (wallet → transação). Assim não há ciclo. Deadlocks residuais (`40P01`) e falhas de serialização (`40001`) viram `ConcurrencyConflictError` e a unidade de trabalho inteira é refeita, até 4 vezes, com jitter.

**Limites de tempo** (`SET LOCAL` em cada transação): `lock_timeout` (5 s por padrão), `statement_timeout` (15 s) e `idle_in_transaction_session_timeout`. Uma hot wallet extrema responde **503 + Retry-After** em vez de prender conexões indefinidamente. Um worker travado não segura locks para sempre.

### Cenário da seção 8 (100.00, duas apostas de 80.00 simultâneas)

```
T1: lock wallet (v1, 100.00) ─ debit 80 → v2, 20.00 ─ insert tx/ledger/outbox ─ COMMIT ─ unlock
T2:            espera o lock ............................................ lock (v2, 20.00)
                                                                          debit 80 → InsufficientFunds
                                                                          tx REJECTED(INSUFFICIENT_FUNDS), sem ledger
```

O resultado é exatamente um `PROCESSED`, um `REJECTED`, saldo `20.00` e um único `DEBIT`. Isso é verificado em 25 rodadas no mesmo processo e em 15 rodadas espalhadas entre 3 processos.

## 5. Idempotência

| Camada | Mecanismo |
|---|---|
| Header `Idempotency-Key` (HTTP) / `data.idempotencyKey` (SQS) | **fonte da verdade**; `UNIQUE (idempotency_key)` |
| `(providerId, externalTransactionId)` | `UNIQUE`; a mesma operação externa com **outra key** é conflito (`EXTERNAL_TRANSACTION_CONFLICT`) |
| `payloadHash` | SHA-256 do JSON canônico dos campos de negócio |
| Inbox `(consumerName, messageId)` | PK; garante que um redelivery do SQS não tem efeito |

**Algoritmo do `payloadHash`:** pegam-se `providerId, externalTransactionId, playerId, walletId, roundId, gameId, kind, money{amount, currency}, referenceExternalTransactionId` (com `null` quando ausente). O `amount` entra **já normalizado** (`"25"` → `"25.00"`). A serialização é JSON canônico: chaves ordenadas recursivamente, sem espaços, membros `undefined` omitidos e números proibidos (todo valor do contrato é string). O hash é SHA-256 em hexadecimal minúsculo. O header, `correlationId`, timestamps e ids de transporte **não** entram.

**Fluxo:**

1. *Fast path* (HTTP): busca a key sem lock. Se existe, compara o hash: igual → replay; diferente → `409 IDEMPOTENCY_KEY_CONFLICT`.
2. Senão, abre a transação, trava a wallet e **repete a busca sob o lock**. Esse é o ponto definitivo: 50 requisições idênticas entram em fila no lock; a primeira grava, as outras 49 encontram a linha confirmada e respondem replay.
3. Se duas requisições com a mesma key apontam para wallets **diferentes** (locks diferentes), as duas tentam inserir; a `UNIQUE` derruba a segunda (`23505`), a unidade de trabalho é refeita, e a segunda acha a linha e responde 409. O banco decide, não a memória.
4. **Replay devolve o resultado original**, incluindo `balance` = saldo observado quando a transação chegou ao estado atual (coluna `observed_balance_amount`), e o **mesmo status HTTP**. Se uma transação `PENDING_REFERENCE` foi resolvida depois, o replay mostra o estado atual (`PROCESSED`/`REJECTED`) com o saldo daquele momento.

Nenhuma garantia depende de cache em memória nem da deduplicação do SQS FIFO; esta última é só otimização.

## 6. Garantias no schema

Migrations: `Migration20261125000001_InitialSchema` (tabelas, keys, CHECKs, índices) e `Migration20261125000002_IntegrityTriggers` (regras que precisam olhar outras linhas). Todas são testadas com SQL direto, contornando a aplicação, em `test/integration/schema.test.ts`.

| Garantia | Como |
|---|---|
| uma wallet por `playerId + currency` | `UNIQUE (player_id, currency)` |
| saldo nunca negativo | `CHECK (balance_amount >= 0)` + `CHECK` nos saldos do ledger |
| `version` +1 se e somente se o saldo mudar; identidade da wallet imutável; sem DELETE | trigger `wallets_guard_update` |
| toda mudança de saldo tem lançamento **e vice-versa** | constraint trigger **deferida** (`wallets_ledger_consistency` + `wallet_ledger_entries_wallet_consistency`): no commit, `(version, balance)` da wallet tem que ser exatamente `(wallet_version, balance_after)` do último lançamento, sem lançamento além da versão atual |
| ledger append-only | trigger que bloqueia `UPDATE`/`DELETE`/`TRUNCATE` |
| aritmética do lançamento | `CHECK (before ± amount = after)` |
| cadeia do ledger | trigger `wallet_ledger_entries_validate`: `balance_before` = `balance_after` da versão anterior; transação referenciada `PROCESSED`; direção compatível com o `kind` (BET→DEBIT, WIN/REFUND/OPENING→CREDIT, LOSS nunca) |
| no máximo um lançamento por transação/wallet; versões sem buracos | `UNIQUE (transaction_id, wallet_id)`, `UNIQUE (wallet_id, wallet_version)` |
| moeda do lançamento = moeda da wallet | FK composta `(wallet_id, currency) → wallets (id, currency)` |
| valor/moeda/wallet do lançamento = os da transação | FK composta `(transaction_id, wallet_id, amount, currency) → wager_transactions` |
| idempotência | `UNIQUE (idempotency_key)`, `UNIQUE (provider_id, external_transaction_id)` |
| referência na mesma wallet | FK composta `(reference_transaction_id, wallet_id) → wager_transactions (id, wallet_id)` |
| uma referência revertida no máximo uma vez | índice único parcial `(reference_transaction_id) WHERE status='PROCESSED' AND kind IN ('REFUND','ROLLBACK')` |
| estados terminais imutáveis; colunas de negócio imutáveis; sem DELETE | trigger `wager_transactions_guard_update` |
| `OPENING` só interno; REFUND/ROLLBACK exigem referência; BET não referencia; valor > 0 (LOSS ≥ 0) | `CHECK`s |
| coerência de status (`failure_code` ⇔ REJECTED/FAILED, `processed_at` ⇔ PROCESSED, agendamento ⇔ PENDING_REFERENCE) | `CHECK`s |
| inbox/outbox: conteúdo imutável; publicação não pode ser desfeita; outbox pendente não pode ser apagado | triggers |

Índices de suporte: pendências por vencimento (parcial), pendências por referência (parcial), outbox pendente (parcial), `(wallet_id, created_at)`.

## 7. Modelo de domínio e regras

- Construtores `private` e factories estáticas (`create`/`open`/`enqueue`/`receive` e `rehydrate`). `rehydrate` não revalida transições.
- `WalletLedgerEntry` é `Object.freeze`, sem setters nem métodos de transição. `create` valida a aritmética.
- `Wallet.apply()` só altera o estado **depois** de construir um lançamento válido. Uma falha deixa o agregado intacto.

### Transições de `WagerTransaction`

```
PENDING ──► PENDING_REFERENCE ──► PENDING_REFERENCE (reagendamento)
   │               │
   ├───────────────┼──► PROCESSED   (terminal)
   ├───────────────┼──► REJECTED    (terminal)
   └───────────────┴──► FAILED      (terminal)
```

Qualquer transição a partir de um estado terminal lança `InvalidTransactionStateError` (erro de programação). O banco tem a mesma regra via trigger. `PENDING` só existe em memória, dentro da transação SQL.

### Regras (`WagerProcessor`) e interpretações adotadas

| Operação | Efeito | Observações |
|---|---|---|
| BET | DEBIT | saldo insuficiente → `INSUFFICIENT_FUNDS` |
| WIN | CREDIT | referência **opcional**; se presente, tem que ser a BET da mesma rodada |
| LOSS | nenhum | vira `PROCESSED`, sem ledger; aceita valor `0.00`; referência opcional (BET) |
| REFUND | CREDIT | só referencia BET `PROCESSED`, com valor igual |
| ROLLBACK | inverso da referência | referencia BET, WIN ou REFUND `PROCESSED`, com valor igual |

Ordem das validações: player da wallet → moeda → referência (existe? escopo provider/player/wallet/moeda/rodada → tipo permitido → referência `PROCESSED` → já revertida → valor igual) → aplicação no saldo.

Interpretações documentadas:

1. **Uma referência pode ser revertida uma única vez, por qualquer tipo de reversão**, e não "uma vez por tipo". REFUND seguido de ROLLBACK da mesma BET creditaria a aposta duas vezes, violando o invariante de "não duplicar créditos". Isso é aplicado no domínio e pelo índice único parcial.
2. WIN/LOSS que referenciam uma BET já revertida são rejeitados (`REFERENCE_ALREADY_REVERSED`).
3. Uma referência que existe mas está ela mesma em `PENDING_REFERENCE` (por exemplo, ROLLBACK de um REFUND que espera sua BET) faz o dependente continuar esperando.
4. Reversão que deixaria o saldo negativo → `REVERSAL_INSUFFICIENT_FUNDS`, distinto de `INSUFFICIENT_FUNDS`. A transação fica persistida e auditável.
5. Uma wallet inexistente **não** é persistida como rejeição (a FK exige wallet existente): HTTP 404; no SQS vai para a DLQ. Player diferente do dono e moeda diferente **são** persistidos como `REJECTED`.
6. `OPENING`: abrir a wallet com saldo > 0 cria uma transação interna `OPENING` (`provider_id = '__internal__'`, namespace reservado e protegido por CHECK) e um CREDIT na **mesma** transação SQL. Saldo inicial zero: versão 1, sem lançamento; o primeiro movimento é a versão 2.

### Referências fora de ordem (7.1)

- Na primeira ausência, a transação vai para `PENDING_REFERENCE`, com `next_reference_attempt_at = now + base`, e emite `WagerTransactionPendingReference` (HTTP **202**).
- O worker (`ResolvePendingReferencesUseCase`) varre as pendências vencidas. Para cada uma: trava a wallet, depois a transação, **relê** e pula se outra instância já cuidou dela; tenta resolver. Pode rodar em quantas instâncias se quiser.
- O backoff é exponencial: `delay(n) = min(base · 2ⁿ, max)`. Padrão: `base = 1 s`, `max = 5 min`, **10 tentativas**, ou seja, cerca de 17 minutos até desistir. Justificativa: provedores costumam reenviar a operação referenciada em segundos ou poucos minutos. Depois disso, a ausência é mais provavelmente um erro do provedor do que atraso, e segurar o pedido por mais tempo atrasa a resposta definitiva. Tudo é configurável por variável de ambiente.
- **Atalho:** quando a referência chega e é processada, a mesma transação SQL antecipa (`next_reference_attempt_at = now`) as pendências da mesma wallet que esperavam por ela. A latência deixa de depender do backoff.
- Esgotadas as tentativas: `REJECTED` com `REFERENCE_NOT_FOUND`, e o evento `WagerTransactionRejected`.
- Um erro inesperado e não transitório no worker conta como tentativa. Esgotadas, vira `FAILED (PROCESSING_ERROR)` com o evento `WagerTransactionFailed`, terminal e auditável, em vez de ficar em loop para sempre.

## 8. Códigos de falha

| `failureCode` | Status | Significado | O que o provedor faz |
|---|---|---|---|
| `INSUFFICIENT_FUNDS` | REJECTED | BET maior que o saldo | desiste da aposta |
| `REVERSAL_INSUFFICIENT_FUNDS` | REJECTED | ROLLBACK de crédito já gasto | tratamento operacional/manual |
| `CURRENCY_MISMATCH` | REJECTED | moeda ≠ moeda da wallet | corrige o payload (novo id externo) |
| `WALLET_PLAYER_MISMATCH` | REJECTED | wallet de outro jogador | corrige o payload |
| `REFERENCE_NOT_FOUND` | REJECTED | a referência não chegou dentro do prazo | reenviar a referência e depois a reversão com **novo** id |
| `REFERENCE_MISMATCH` | REJECTED | referência de outro provider/player/wallet/moeda/rodada | corrige |
| `REFERENCE_KIND_NOT_ALLOWED` | REJECTED | por exemplo, REFUND de WIN, ROLLBACK de LOSS | corrige |
| `REFERENCE_NOT_PROCESSED` | REJECTED | a referência terminou REJECTED/FAILED | nada a reverter |
| `REFERENCE_ALREADY_REVERSED` | REJECTED | a referência já foi revertida | nada a fazer (efeito já aplicado) |
| `REFERENCE_AMOUNT_MISMATCH` | REJECTED | valor ≠ valor da referência (reversão parcial está fora do escopo) | corrige |
| `PROCESSING_ERROR` | FAILED | falha permanente no processamento assíncrono | investigação |

Erros que não geram transação (o corpo é `{ error: { code, message } }`): `INVALID_PAYLOAD`, `IDEMPOTENCY_KEY_REQUIRED`, `IDEMPOTENCY_KEY_CONFLICT`, `EXTERNAL_TRANSACTION_CONFLICT`, `MESSAGE_ID_CONFLICT`, `WALLET_NOT_FOUND`, `TRANSACTION_NOT_FOUND`, `WALLET_ALREADY_EXISTS`, `SERVICE_UNAVAILABLE`, `UNAUTHENTICATED`, `PROVIDER_FORBIDDEN`, `INTERNAL_ERROR`.

## 9. HTTP

O status HTTP é função **apenas** do status da transação (ou da categoria do erro). Por isso o replay repete exatamente a resposta original.

| Situação | Status |
|---|---|
| `PROCESSED` | 201 |
| `PENDING_REFERENCE` | 202 |
| `REJECTED` / `FAILED` (terminais) | 422, com `status` e `failureCode` no corpo |
| payload inválido / sem `Idempotency-Key` | 400 |
| não encontrado | 404 |
| conflito de idempotência / id externo / wallet duplicada | 409 |
| transitório (banco/fila indisponível, `lock_timeout`, retries esgotados) | 503 + `Retry-After: 1` |
| inesperado | 500 |

Com isso, o provedor decide sem ler mensagem: **só 503/500 justificam reenviar a mesma requisição.** `FAILED` usa 422 de propósito: é terminal, e um 5xx convidaria a um reenvio inútil. O corpo distingue `REJECTED` de `FAILED`.

Ledger: paginação por *keyset* em `wallet_version`, que é única e sem buracos por wallet, então a ordem é estável sob escrita concorrente. O cursor é base64url de `{ w: walletId, v: lastVersion }`: opaco, e um cursor emitido para uma wallet é recusado em outra.

Reconciliação: trava a wallet (par saldo/ledger consistente sem SERIALIZABLE) e calcula `SUM(credits) − SUM(debits)` em `numeric`. Uma divergência **não é corrigida**: gera log `error`, incrementa `wagering_reconciliation_divergences_total` e volta `consistent: false`. Corrigir dinheiro exige decisão humana e lançamento compensatório.

## 10. Processamento por SQS

- **Filas:** `wager-transactions.fifo` (`MessageGroupId = walletId`), `wager-transactions-dlq.fifo` e `wagering-events.fifo` (destino do outbox). A redrive policy (`maxReceiveCount = SQS_MAX_ATTEMPTS + 2`) é só rede de segurança: o consumer move para a DLQ por conta própria, anexando o motivo.
- O consumer usa **o mesmo `SubmitWagerTransactionUseCase`** da API, com `inbox: { consumerName, messageId, payloadHash }`.
- **Inbox na mesma transação SQL:** `INSERT … ON CONFLICT DO NOTHING`. Se a linha já existe, os efeitos já foram confirmados e basta fazer ack. Mesmo `messageId` com conteúdo diferente → `MESSAGE_ID_CONFLICT` (DLQ). O hash do inbox cobre `type + data`, não `occurredAt` nem `correlationId`, porque um produtor que reenvia a mesma mensagem com timestamp regenerado continua mandando a *mesma* mensagem.
- **Ack (`DeleteMessage`) somente após o commit.** Morrer entre o commit e o ack gera um redelivery, que o inbox transforma em no-op. Isso é testado com `SIGKILL` real (`FAULT_INJECTION=crash-after-commit-before-ack`).
- **Classificação de erros:**

| Tipo | Exemplos | Ação |
|---|---|---|
| resultado de negócio | PROCESSED, REJECTED, PENDING_REFERENCE, replay, duplicata do inbox | commit e ack |
| permanente | JSON inválido, schema inválido, wallet inexistente, conflito de idempotência/messageId | cópia para a DLQ com `failureReason`/`failureDetail`, depois delete |
| transitório | banco/fila indisponível, `lock_timeout`, erro inesperado | sem ack; `ChangeMessageVisibility` com backoff `min(base·2^(n−1), max)`; ao atingir `SQS_MAX_ATTEMPTS` recebimentos → DLQ (`max_attempts_exceeded`) |

- **Ordem:** mensagens de um mesmo grupo (wallet) são processadas em sequência; grupos diferentes, em paralelo. Se uma mensagem do grupo falha de forma transitória, as seguintes do lote são devolvidas (visibilidade 0) para não passarem à frente. A correção **não depende** dessa ordem (referências fora de ordem são tratadas no domínio); ela é otimização.
- **Shutdown (SIGTERM):** o polling para; mensagens em andamento terminam; mensagens recebidas e não iniciadas voltam com visibilidade 0. **O long-poll em curso não é abortado.** Os testes mostraram que, ao abortar o `ReceiveMessage`, o SQS continua entregando mensagens à requisição abandonada: elas ficam invisíveis por um visibility timeout inteiro e o `receiveCount` sobe, o que pode empurrá-las para a DLQ cedo demais. O custo é esperar até `WaitTimeSeconds` no desligamento; o `stop_grace_period` do compose é de 30 s. Depois disso o servidor HTTP fecha e, por último, o pool do banco.

## 11. Transactional outbox

- Os eventos são gravados em `outbox_messages` **na mesma transação** que os produz. Nada é publicado antes do commit.
- **Publisher** (`PublishOutboxUseCase`): numa transação, `SELECT … WHERE published_at IS NULL AND next_attempt_at <= now() ORDER BY occurred_at, id LIMIT 10 FOR UPDATE SKIP LOCKED`, depois `SendMessageBatch`, depois marca `published_at` (ou agenda retry com backoff exponencial limitado, gravando `last_error`), depois `COMMIT`.
  - N publishers concorrentes nunca pegam a mesma linha enquanto a reivindicação (a transação) estiver viva. Testado: dois publishers com pools separados sobre o mesmo outbox publicam cada evento exatamente uma vez, dividindo o trabalho.
  - **Cenário exigido:** commit → o processo morre antes de publicar → os locks morrem com a conexão → outra instância publica. Se ele morrer *depois* de publicar e antes do commit, o evento sai de novo. É **at-least-once**, e por isso:
  - **Duplicata segura:** `MessageDeduplicationId = eventId` (o SQS FIFO descarta reenvios em 5 minutos, como otimização), e o consumidor deduplica por `eventId`, que é estável e é a PK do outbox.
  - Não há limite de tentativas: um evento confirmado nunca é descartado. Fica em retry com backoff limitado e aparece na métrica de lag. A connection do publisher tem `statement_timeout`/`idle_in_transaction_session_timeout` e o cliente SQS tem `requestTimeout`, então uma chamada travada não segura locks para sempre.
- **Eventos:** classe abstrata `IntegrationEvent<T>` com `eventType` e `version` **no tipo** (subclasses `WagerTransactionProcessed`, `WagerTransactionRejected`, `WagerTransactionPendingReference`, `WagerTransactionFailed`, `WalletBalanceChanged`). `WalletBalanceChanged` só existe quando há lançamento (um por entrada, com `walletVersion`). `WagerTransactionProcessed` inclui LOSS e OPENING. `correlationId` é o do request/mensagem; `causationId` é o `messageId` (SQS) ou o id da transação (worker).
- **Grupo FIFO** = `walletId`.

## 12. Observabilidade

- **Logs JSON (pino)** em stdout. Toda linha carrega `correlationId`, `messageId`, `transactionId`, `walletId`, `providerId` do contexto atual (AsyncLocalStorage, preenchido conforme o processamento descobre os ids), além de `service` e `instanceId`. Payloads e valores não são logados; chaves sensíveis (`authorization`, `payload`, `body`, `data`, `money`, `balance` etc.) são redigidas. Há um log de acesso por requisição (método, rota, status, duração).
- `X-Correlation-Id` é aceito quando bem formado, senão é gerado; volta no header e no corpo de erro.
- **Métricas Prometheus** (`GET /metrics`, label `instance`):

| Métrica | Cobre |
|---|---|
| `wagering_transactions_total{kind,status,channel,replay}` | transações por status |
| `wagering_duplicates_detected_total{source=idempotency_key\|inbox}` | duplicatas |
| `wagering_idempotency_conflicts_total{type}` | key/messageId/id externo com payload diferente |
| `wagering_retries_total{operation,reason}` | retries (unidade de trabalho, mensagens SQS) |
| `wagering_lock_conflicts_total{kind}` + `wagering_wallet_lock_wait_seconds` | conflitos de lock (lock_timeout, deadlock, serialization, unique_race, version) e espera pelo lock |
| `wagering_sqs_messages_total{result}`, `wagering_sqs_dead_lettered_total{reason}` | mensagens e DLQ |
| `wagering_outbox_lag_seconds`, `wagering_outbox_pending`, `wagering_outbox_published_total`, `wagering_outbox_publish_failures_total` | outbox lag |
| `wagering_processing_duration_seconds{channel,outcome}` | latência de processamento |
| `wagering_pending_reference_attempts_total{result}` | worker de pendências |
| `wagering_reconciliations_total`, `wagering_reconciliation_divergences_total` | reconciliação |

- **Health:** `/health/live` (o processo responde, sem checar dependências) e `/health/ready` (PostgreSQL `select 1` e SQS `GetQueueAttributes`, timeout de 2 s cada, 503 se algum falhar). Ambos públicos. O healthcheck do compose usa o `ready`.

## 13. Autenticação

**Decisão: não implementada neste entregável.** Ela não vale pontos, e o tempo foi para correção financeira, concorrência e idempotência. O ponto de extensão existe no código:

- `ProviderIdentityPort` (`interfaces/http/auth/provider-auth.ts`) com a implementação `AllowAllProviderIdentity`, e um `ProviderAuthGuard` global. Health e metrics são marcados `@Public()`.
- `assertActsAsProvider(request, providerId)` já é chamado no POST de transações e na consulta por provider. Com um IdP real, ele impede que o provedor A aja em nome do provedor B.

**Desenho para produção:** Keycloak ou Zitadel no compose. Cada provedor é um *client* OAuth2 com o fluxo **client credentials**. A API valida o JWT localmente (assinatura via JWKS em cache, `iss`, `aud`, `exp`) numa implementação de `ProviderIdentityPort`. O `providerId` vem de um claim (`azp`/`client_id` ou um claim dedicado) e precisa ser igual ao `providerId` do payload. Mensagens da fila são canal interno confiável, mas o `providerId` delas continua passando pelas mesmas validações de domínio. Sem tabela de usuários e sem hash de senha próprio.

## 14. Teste de carga

`bun run test:load` (`scripts/load-test.ts`) contra a stack do compose.

**Ambiente:** MacBook Apple Silicon. Docker via **Colima com 2 vCPU e 2 GiB de RAM**, compartilhados por Postgres, LocalStack, 3 réplicas da app e nginx. O gerador de carga roda no host. Bun 1.4.5, `DB_POOL_MAX=10` por instância.

**Metodologia:** loop fechado com 32 clientes virtuais por 30 s. São 50 wallets com 10.000,00 BRL. Mix: 70% BET (1–20 BRL), 20% WIN e 10% reenvio exato de uma requisição anterior (mesma key). Cada requisição usa uma key nova, exceto os reenvios. Num cenário, 20% do tráfego vai para **uma** wallet (hot wallet); no outro, a distribuição é uniforme. Lag do outbox amostrado a cada 500 ms. No fim, o outbox é drenado e **todas** as wallets são reconciladas.

| Métrica | Hot wallet (20%) | Uniforme |
|---|---|---|
| requisições | 7.052 | 6.452 (20 s) |
| throughput | **234 req/s** | **322 req/s** |
| latência p50 / p95 / p99 | 53 / 642 / 1356 ms | 92 / 201 / 269 ms |
| reenvios idempotentes p50 / p95 | 9 / 86 ms | 11 / 58 ms |
| taxa de erro (5xx + rede) | 0% | 0% |
| espera média pelo lock da wallet | 89 ms | 20 ms |
| conflitos de lock / retries | 0 / 0 | 0 / 0 |
| duplicatas detectadas | 698 | — |
| lag máximo do outbox | 2,1 s (pico de 292 pendentes) | — |
| wallets inconsistentes | **0 / 50** | **0 / 50** |

**Análise honesta:**

- O gargalo é a CPU da VM (2 vCPU). Durante a carga, o Postgres usa a maior parte dela. Os números absolutos dizem pouco sobre produção; o que importa é o comportamento relativo.
- A **hot wallet** mostra o custo esperado do lock pessimista. As requisições daquela wallet entram em fila (espera média de 89 ms), o que puxa o p95/p99 para cima, enquanto a mediana cai (as demais wallets ficam livres). O resultado continua correto, sem retries nem conflitos: a fila no lock substitui o abort e retry que o otimismo teria. Throughput maior para uma única wallet exigiria encurtar a transação (por exemplo, publicar o outbox por `LISTEN/NOTIFY` em vez de polling) ou outra modelagem (sub-saldos). Isso não foi feito por estar fora do escopo.
- Os **reenvios** saem pelo fast path sem lock (p50 ≈ 10 ms).
- O **outbox** acompanha a carga com lag de ~2 s no pico e drena a zero logo em seguida.
- Uma limitação do ambiente aparece nos testes de concorrência, e não no teste de carga (que usa nginx com keep-alive): com mais de ~150 conexões novas simultâneas direto numa instância, o backlog de `accept` do macOS (`somaxconn = 128`) reseta algumas. O cliente de teste reenvia com a mesma key, como um provedor faria.

## 15. Estratégia de testes

| Exigência | Onde |
|---|---|
| Money: escala, arredondamento, entradas inválidas | `test/unit/money.test.ts` |
| invariantes da Wallet / ledger | `test/unit/wallet-and-ledger.test.ts` |
| regras BET/WIN/LOSS/REFUND/ROLLBACK, conflito de moeda | `test/unit/wager-processor.test.ts`, `wager-transaction.test.ts` |
| idempotency key com payload divergente | `test/unit/application.test.ts`, `test/integration/http-api.test.ts` |
| migrations e constraints | `test/integration/schema.test.ts` (down/up completo + violações via SQL) |
| atomicidade wallet/ledger/inbox/outbox | `test/integration/atomicity.test.ts` (falha injetada em 3 pontos) |
| inbox e redelivery, retry, DLQ, shutdown | `test/integration/sqs-consumer.test.ts` |
| publishers concorrentes, publicação duplicada, broker fora do ar | `test/integration/outbox.test.ts` |
| recuperação após reinício, banco indisponível | `test/integration/recovery.test.ts` |
| 50 apostas idênticas em paralelo; seção 8; wallets distintas | `test/concurrency/same-wallet.test.ts` |
| ≥ 3 processos; morto após commit e antes do ack; reversão antes da referência; reinício com consistência final | `test/concurrency/multi-instance.test.ts` (processos `bun src/main.ts` reais, `SIGKILL`) |

Princípios: nada de mock de PostgreSQL ou SQS fora dos testes de unidade (o `InMemoryUnitOfWork` só é usado para a lógica de decisão do caso de uso); paralelismo real (requisições simultâneas, cada uma com sua conexão, e processos separados); toda suíte termina com `wallet.balance == ledger` e cadeia de versões sem buracos.

## 16. Limitações e próximos passos

- **Ordem dos eventos publicados:** com vários publishers, eventos da mesma wallet podem sair fora de ordem entre lotes. O consumidor deve deduplicar por `eventId` e ordenar por `walletVersion` (presente em `WalletBalanceChanged`). Uma ordem estrita exigiria reivindicar só o evento mais antigo de cada agregado.
- **Retenção:** `inbox_messages` e o outbox publicado crescem sem limite. O schema já permite apagar outbox publicado (o trigger só protege os pendentes); falta o job de retenção, e a janela do inbox precisa ser maior que a janela de redelivery do produtor.
- **Reconciliação** é sob demanda. Um job periódico por amostragem seria o próximo passo.
- **Relógio:** os horários de reagendamento vêm do relógio da instância. Uma diferença pequena entre relógios só atrasa ou adianta uma tentativa, sem afetar a correção.
- **Autenticação** fica como ponto de extensão (§13).
- **OpenTelemetry/tracing** não foi implementado (é opcional). O `correlationId` cobre a correlação nos logs.
- **Moeda única** nos fluxos de carga (BRL). O modelo e os testes cobrem multi-moeda e conflito de moeda.
- **LocalStack** fixado em 4.9, porque as versões novas pedem token.
