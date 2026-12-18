# Post-mortem: pedidos confirmados sem cobrança

## Resumo

Durante a reproducao do `cenario-a`, pedidos de clientes cujo identificador termina em `7` produziram falhas no processador de pagamento, mas o worker manteve o pedido como confirmado. O fluxo externo respondeu com sucesso e a cobranca nao ocorreu.

## Impacto

Na reprodução entre `2026-12-18T12:51:12.338Z` e `2026-12-18T12:54:14.494Z`, a telemetria registrou **131 falhas de cobrança**: contei 131 linhas JSON de erro do worker, correspondentes a 131 `pedido_id` distintos. Essa é a contagem exata das falhas registradas nesse período e, neste cenário, dos pedidos afetados. O valor financeiro foi apurado separadamente no PostgreSQL, somando os pedidos confirmados de clientes cujo identificador termina em `7` e que foram criados no mesmo intervalo:

```sql
SELECT coalesce(sum(valor_total), 0) AS valor_afetado
  FROM pedidos
 WHERE status = 'confirmado'
    AND cliente_id LIKE '%7'
   AND criado_em >= TIMESTAMPTZ '2026-12-18T12:51:12.3382935+00:00'
   AND criado_em <= TIMESTAMPTZ '2026-12-18T12:54:14.4937316+00:00';
```

Resultado observado para o valor: `124236.05` (**R$ 124.236,05**). A quantidade vem dos logs de telemetria; o valor vem do banco, com o mesmo intervalo de criação dos pedidos.

## Detecção

Hoje, o problema é descoberto pelo financeiro no fechamento do mês, fora do sistema: a equipe compara os pedidos que aparecem como confirmados com os valores que efetivamente entraram e encontra a divergência. Como o fluxo mantém o status confirmado e as respostas externas são bem-sucedidas, a aplicação não revela essa diferença financeira por conta própria.

Na reprodução, a primeira falha ocorreu em `2026-12-18T12:51:14.308Z` e o receptor recebeu `FalhaEmCobrancas status=firing` em `2026-12-18T12:52:16.747Z`: **62,4 segundos** entre a primeira falha observada e o webhook do alerta. Esse intervalo inclui a janela de `rate(3m)`, o `for` de 45 segundos e o `group_wait` de 10 segundos do Alertmanager. O alerta oferece um sinal técnico automático em cerca de um minuto, enquanto a descoberta atual depende de reconciliação financeira manual no fechamento mensal. Ele sinaliza aumento de falhas de cobrança, mas não reconcilia pedidos com recebimentos nem identifica diretamente o valor faltante.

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

- `trace_id` observado no Jaeger: `b69ca1b4d9ab75826cb330076921c3b8`. O trace do pedido `993` contém `pedido.criar` na API, `pedido.processar` no worker e `otel.status_code=ERROR` no span do worker.
- Contagem exata pela telemetria: comando usado:

```powershell
docker compose logs --no-color --no-log-prefix worker |
  Select-String '"level":"error".*"msg":"falha ao processar pagamento:' |
  Measure-Object
```

Resultado: `Count: 131`; os 131 registros tinham `pedido_id` distintos.

- Query PromQL usada como comparação (a função extrapola a janela e não é a contagem exata):

```promql
sum(increase(cobrancas_processadas_total{resultado="falha"}[30m]))
```

Resultado observado às `2026-12-18T12:54:15.779Z`: `129.9812565063769` falhas estimadas em 30 minutos.

- Comando de busca no log pelo trace:

```powershell
docker compose logs --no-color --no-log-prefix api worker |
  Select-String "b69ca1b4d9ab75826cb330076921c3b8"
```

Resultado observado: linhas JSON da API e do worker com o mesmo `trace_id` e `pedido_id`:

```text
{"timestamp":"2026-12-18T12:51:14.258Z","level":"info","service":"api","msg":"pedido 993 criado para cli-0367","trace_id":"b69ca1b4d9ab75826cb330076921c3b8","span_id":"7cfdfb71a39219ff","pedido_id":993}
{"timestamp":"2026-12-18T12:51:14.308Z","level":"error","service":"worker","msg":"falha ao processar pagamento: gateway respondeu de forma inesperada","trace_id":"b69ca1b4d9ab75826cb330076921c3b8","span_id":"c70ad8593e99c049","pedido_id":993}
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
| Alterar o fluxo para que uma excecao de cobranca nao resulte em pedido confirmado (correcao proposta, nao executada neste desafio) | Evitar | P0 |
| Separar estados de falha tecnica, recusada e aprovada no fluxo de conciliacao | Evitar | P0 |
| Cobrir clientes terminados em `7` e outros modos de falha em testes automatizados | Evitar | P1 |
| Manter alerta de falhas de cobranca com runbook de investigacao | Mitigar | P1 |
| Adicionar trilha de pagamento autorizada entre pedido confirmado e valor recebido | Mitigar | P1 |

## Timeline

1. A stack foi iniciada com os volumes existentes; confirmei a saúde dos processos, os contadores em zero e a regra Prometheus carregada.
2. Reiniciei o receptor de alertas e mantive `normal` por 186 segundos; não houve webhook de alerta.
3. Executei `cenario-a` entre `12:51:12.338Z` e `12:54:14.494Z`.
4. Em `12:51:14.308Z`, o worker registrou a primeira falha; o trace `b69ca1b4d9ab75826cb330076921c3b8` correlacionou API e worker para o pedido `993`.
5. Em `12:52:16.747Z`, o receptor recebeu `FalhaEmCobrancas status=firing`, 62,4 segundos após a primeira falha.
6. A contagem exata dos logs foi 131 falhas em 131 pedidos distintos; o Prometheus estimou 129,981 falhas na janela de 30 minutos.
7. A consulta ao PostgreSQL apurou R$124.236,05 para os pedidos confirmados de clientes terminados em `7` criados no intervalo da reprodução.
