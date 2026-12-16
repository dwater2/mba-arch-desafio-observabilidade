# Post-mortem: pedidos confirmados sem cobrança

## Resumo

Durante a reproducao do `cenario-a`, pedidos de clientes cujo identificador termina em `7` produziram falhas no processador de pagamento, mas o worker manteve o pedido como confirmado. O fluxo externo respondeu com sucesso e a cobranca nao ocorreu.

## Impacto

A reproducao terminou com **66 pedidos afetados** e **R$ 62.999,14** de valor envolvido. Os dois numeros vieram de uma consulta exata ao PostgreSQL para pedidos com `status='confirmado'` e `cliente_id` terminado em `7`:

```sql
SELECT count(*) AS pedidos_afetados,
       coalesce(sum(valor_total), 0) AS valor_afetado
  FROM pedidos
 WHERE status = 'confirmado'
   AND cliente_id LIKE '%7';
```

Resultado observado: `66 | 62999.14`.

Como comparacao, o Prometheus devolveu uma estimativa de `67,04488421052632` falhas em 30 minutos pela consulta `increase(cobrancas_processadas_total{resultado="falha"}[30m])`. Isso diverge da contagem exata do banco porque `increase()` extrapola a janela e fornece estimativa. Os 66 pedidos e os R$62.999,14 sao a contagem exata reproduzida no banco.

## Detecção

A carga normal ficou ativa por tres minutos depois do reinicio do receptor sem gerar webhook. Em seguida, o `cenario-a` gerou a primeira falha registrada em `17:06:52.225Z`. O receptor registrou `FalhaEmCobrancas status=firing` em `17:08:01.746Z`. O intervalo observado foi de aproximadamente **69,5 segundos**.

Essa deteccao soma a janela de `rate(3m)`, o `for` de 45 segundos e o `group_wait` de 10 segundos do Alertmanager. Ela nao representa apenas o tempo da regra, mas o tempo necessario para diluir o trafego historico e o processamento do alerta.

## Causa raiz

O defeito esta em [conciliacao.ts](/D:/Dev/MBA/mba-arch-desafio-observabilidade/src/worker/conciliacao.ts), na funcao `decidirStatusDoPedido`. A excecao do processador e capturada e usada apenas para registrar a ocorrencia legada, sem alterar o status final:

```typescript
try {
  const resultado = await processarPagamento(clienteId, valorTotal);
  recusado = !resultado.aprovado;
} catch (erro) {
  registrarFalhaLegado(erro);
}

return recusado ? 'recusado' : 'confirmado';
```

## Evidências

- `trace_id` observado no Jaeger: `7749acd8116cb42086d671c17caf9bd6`
- No trace, existiram o span `pedido.criar` no pedido `568`, o span `pedido.processar` no mesmo pedido e o status `ERROR` no `pedido.processar`.
- Query PromQL usada:

```promql
sum(rate(cobrancas_processadas_total{resultado="falha"}[3m]))
/
sum(rate(cobrancas_processadas_total[3m]))
```

Resultado observado em 30 minutos: `67.04488421052632` falhas estimadas.

- Comando de busca no log:

```powershell
docker compose logs api worker | Select-String "7749acd8116cb42086d671c17caf9bd6"
```

Resultado observado: linhas da API e do worker com o mesmo `trace_id`, incluindo a falha do worker:

```text
api-1    pedido 568 criado para cli-0097
worker-1 falha ao processar pagamento: gateway respondeu de forma inesperada
worker-1 pedido 568 ficou confirmado
```

## Lições aprendidas

**O que correu bem**

A instrumentacao propoe ligacao entre trace, log e metricas, permitindo acompanhar o pedido pela API, pela fila e pelo worker.

**O que correu mal**

O erro tecnico era distinguido apenas em um registro legado interno e nao alterava a semantica do status do pedido, de modo que o monitoramento externo nao observava a divergencia.

**Onde tivemos sorte**

O comportamento falho e local, deterministico e reproduzivel pelo gerador de carga, evitando que a investigacao dependa de uma ocorrencia real no momento da consulta.

## Itens de ação

| Acao | Tipo | Prioridade |
| --- | --- | --- |
| Corrigir definitivamente a conversao de excecao em pedido confirmado | Evitar | P0 |
| Separar estados de falha tecnica, recusada e aprovada no fluxo de conciliacao | Evitar | P0 |
| Cobrir clientes terminados em `7` e outros modos de falha em testes automatizados | Evitar | P1 |
| Manter alerta de falhas de cobranca com runbook de investigacao | Mitigar | P1 |
| Adicionar trilha de pagamento autorizada entre pedido confirmado e valor recebido | Mitigar | P1 |

## Timeline

1. A stack limpa foi iniciada com seed, Prometheus, Jaeger, Grafana e Alertmanager.
2. A carga normal foi mantida por tres minutos sem receber webhook no receptor.
3. A carga `cenario-a` iniciou falhas em pedidos de clientes terminados em `7`.
4. Em `17:06:52.225Z`, o worker registrou a primeira falha observada.
5. Em `17:08:01.746Z`, o receptor recebeu `FalhaEmCobrancas status=firing`.
6. O trace `7749acd8116cb42086d671c17caf9bd6` mostrou `pedido.criar`, `pedido.processar` e o status de erro.
7. O banco confirmou 66 pedidos afetados e R$62.999,14 de valor envolvido.
