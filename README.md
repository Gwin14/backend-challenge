# Distributed Wagering Processor

Serviço financeiro distribuído que processa transações de apostas (`BET → WIN | LOSS | REFUND | ROLLBACK`) recebidas de múltiplos provedores via **HTTP** e **SQS**. Ele se mantém correto com mensagens duplicadas, fora de ordem ou processadas simultaneamente por várias instâncias.

- Enunciado original: [`docs/CHALLENGE.md`](docs/CHALLENGE.md)
- Decisões, trade-offs e limitações: [`ARCHITECTURE.md`](ARCHITECTURE.md)

**Stack:** Bun 1.4 · TypeScript (strict) · NestJS 12 · MikroORM 7 · PostgreSQL 17 · SQS (LocalStack 4.9) · Docker Compose · Prometheus metrics · logs JSON (pino).

---

## Pré-requisitos

| Ferramenta | Versão usada |
|---|---|
| Bun | 1.4.x |
| Docker + Docker Compose v2 | Docker 29 / Compose 5 |

> **LocalStack:** a imagem `localstack/localstack:latest` passou a exigir `LOCALSTACK_AUTH_TOKEN`. O compose fixa **`localstack/localstack:4.9`**, a última versão que roda sem token. O MiniStack (`ministackorg/ministack`) também funciona como substituto direto na porta 4566.

## Subir tudo (3 instâncias + load balancer)

```bash
bun install
```

```bash
bun run stack:up
```

Isso sobe:

| Serviço | Papel |
|---|---|
| `postgres` | banco (também cria o banco `wagering_test` para a suíte de testes) |
| `localstack` | SQS (`wager-transactions.fifo`, `wager-transactions-dlq.fifo`, `wagering-events.fifo`) |
| `migrate` | one-shot: aplica migrations e provisiona as filas antes das instâncias |
| `app` × 3 | API HTTP + consumer SQS + publisher do outbox + worker de referências pendentes |
| `gateway` | nginx round-robin em `http://localhost:3000` |

```bash
curl -s localhost:3000/health/ready
```

```bash
bun run stack:down
```

## Rodar localmente (uma instância, fora do Docker)

```bash
bun run infra:up
```

```bash
bun run db:migrate && bun run sqs:setup
```

```bash
bun run dev
```

As variáveis têm defaults para esse cenário (veja [`.env.example`](.env.example) e `src/infrastructure/config/app-config.ts`).

## Comandos

| Comando | O que faz |
|---|---|
| `bun run start` / `bun run dev` | inicia a aplicação (dev com watch) |
| `bun run typecheck` | `tsc --noEmit` em modo strict |
| `bun run db:migrate` | aplica migrations pendentes |
| `bun run db:migrate:down` | reverte a última migration (`bun scripts/migrate.ts down --all` reverte todas) |
| `bun run db:migrate:status` | lista migrations executadas/pendentes |
| `bun run sqs:setup` | cria as filas (idempotente) |
| `bun run infra:up` / `infra:down` | só Postgres + LocalStack |
| `bun run stack:up` / `stack:down` | stack completa com 3 réplicas |
| `bun run test` | unidade + integração + concorrência |
| `bun run test:unit` | testes de unidade (sem infraestrutura) |
| `bun run test:integration` | Postgres e LocalStack reais (exige `infra:up`) |
| `bun run test:concurrency` | paralelismo real, 3 processos, kill -9 (exige `infra:up`) |
| `bun run test:load` | teste de carga contra a stack (exige `stack:up`) |

## Testes

```bash
bun run infra:up
```

```bash
bun run test
```

- **Unidade (90):** `Money` (escala, entradas inválidas, ausência de arredondamento), invariantes de `Wallet` e do ledger, regras de BET/WIN/LOSS/REFUND/ROLLBACK, conflito de moeda, idempotency key com payload divergente, transições de estado, eventos.
- **Integração (46):** migrations reversíveis, constraints e triggers violados diretamente via SQL, atomicidade entre wallet/ledger/inbox/outbox (com falha injetada), inbox e redelivery, retry com backoff, DLQ, publishers concorrentes no outbox, publicação duplicada, SQS fora do ar, recuperação após reinício, banco fora do ar (503), contrato HTTP.
- **Concorrência (9):** 50 apostas idênticas em paralelo, cenário da seção 8 (25 rodadas), hot wallet com 200 operações simultâneas, wallets distintas em paralelo, **3 processos reais** (HTTP + SQS), worker morto com `SIGKILL` depois do commit e antes do ack, `ROLLBACK`/`REFUND` antes da referência entre instâncias, todas as instâncias mortas no meio da carga e reiniciadas.

Toda suíte termina verificando `wallet.balance == saldo reconstruído pelo ledger` (e que a cadeia de versões do ledger não tem buracos).

Os testes usam o banco `wagering_test`, recriado a partir das migrations a cada execução, e filas próprias. Por isso podem rodar com a stack no ar.

## API

| Método | Rota | Sucesso |
|---|---|---|
| `POST` | `/wallets` | 201 |
| `GET` | `/wallets/:walletId` | 200 |
| `GET` | `/wallets/:walletId/ledger?cursor=&limit=` | 200 (cursor opaco, `limit` ≤ 200) |
| `POST` | `/wallets/:walletId/reconciliation` | 200 (`consistent: false` sinaliza divergência) |
| `POST` | `/wagering/transactions` (header `Idempotency-Key` obrigatório) | 201 / 202 / 422 |
| `GET` | `/wagering/transactions/:transactionId` | 200 |
| `GET` | `/providers/:providerId/wagering/transactions/:externalTransactionId` | 200 |
| `GET` | `/health/live`, `/health/ready` | 200 / 503 |
| `GET` | `/metrics` | formato Prometheus |

Mapeamento de status, igual em todos os endpoints:

| Situação | Status | Reenviar? |
|---|---|---|
| transação aplicada (`PROCESSED`) | 201 | — |
| aceita, aguardando referência (`PENDING_REFERENCE`) | 202 | não; consultar depois |
| rejeição de negócio (`REJECTED`, com `failureCode`) / `FAILED` | 422 | não (terminal) |
| payload inválido, `Idempotency-Key` ausente | 400 | não; corrigir |
| recurso inexistente | 404 | não |
| conflito de idempotência / `externalTransactionId` / wallet duplicada | 409 | não |
| falha transitória de infraestrutura | 503 + `Retry-After` | **sim**, com a mesma key |

Um replay idêntico devolve o mesmo status e o mesmo corpo, com `idempotentReplay: true` (e o header `Idempotent-Replay: true`).

Exemplo:

```bash
curl -s -X POST localhost:3000/wallets -H 'content-type: application/json' \
  -d '{"playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","initialBalance":{"amount":"1000.00","currency":"BRL"}}'
```

```bash
curl -s -X POST localhost:3000/wagering/transactions -H 'content-type: application/json' \
  -H 'Idempotency-Key: provider-a:transaction-123' \
  -d '{"providerId":"provider-a","externalTransactionId":"transaction-123","playerId":"0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1","walletId":"<id da wallet>","roundId":"round-987","gameId":"fortune-chimp","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
```

## Estrutura

```
src/
  domain/          Money, Wallet, WalletLedgerEntry, WagerTransaction, WagerProcessor, Inbox/Outbox, eventos
  application/     casos de uso, portas (repositórios, UoW, métricas, relógio), idempotência, retry
  infrastructure/  MikroORM (entidades, repositórios, migrations), SQS, workers, logs, métricas, config
  interfaces/      HTTP (controllers, filtro de erros, auth) e consumer SQS; contratos zod compartilhados
  app.module.ts    composição (Nest só faz a fiação; domínio e aplicação não dependem do framework)
test/
  unit/  integration/  concurrency/  support/
scripts/           migrate, setup-sqs, load-test
```

## Teste de carga (resumo)

`bun run test:load` contra as 3 réplicas, num Colima de 2 vCPU / 2 GiB (Apple Silicon), 32 clientes concorrentes por 30 s:

| Cenário | req/s | p50 | p95 | p99 | erros | reconciliação |
|---|---|---|---|---|---|---|
| 20% do tráfego numa única wallet quente | 234 | 53 ms | 642 ms | 1356 ms | 0% | 50/50 consistentes |
| sem wallet quente | 322 | 92 ms | 201 ms | 269 ms | 0% | 50/50 consistentes |

Metodologia, análise e limitações estão em [`ARCHITECTURE.md` §14](ARCHITECTURE.md#14-teste-de-carga).
