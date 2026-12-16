# MBA Arquitetura Full Cycle - Observabilidade e DevOps/SRE

## Como rodar

1. Clone o fork e entre no diretorio:

```powershell
git clone <URL_DO_SEU_FORK>
cd mba-arch-desafio-observabilidade
```

2. Crie o arquivo de ambiente:

```powershell
Copy-Item .env.example .env
```

3. Suba toda a stack:

```powershell
docker compose up -d --build
```

4. Confirme os endpoints principais:

```powershell
curl http://localhost:8080/health
curl http://localhost:8081/health
curl http://localhost:9090/targets
```

URLs locais:

- API: http://localhost:8080
- Worker: http://localhost:8081
- Prometheus: http://localhost:9090
- Grafana: http://localhost:3000
- Jaeger: http://localhost:16686
- Alertmanager: http://localhost:9093
- Receptor de alertas: http://localhost:9099

Gerar carga normal:

```powershell
docker compose run --rm carga normal
```

Gerar a carga que reproduz o incidente:

```powershell
docker compose run --rm carga cenario-a
```

Para um roteiro completo, execute primeiro o repositorio com o ambiente limpo e rode os dois cenarios em processos separados. Mudancas em `src/` exigem reiniciar API e worker:

```powershell
docker compose restart api worker
```

Depois de reiniciar ou derrubar a stack, o dashboard provisionado volta sem configuracao manual.

## Equivalências com o curso

| Tema | Java no curso | TypeScript neste projeto |
| --- | --- | --- |
| Metricas | Spring Boot Actuator, Micrometer e contadores/histogramas | `prom-client`, `Registry`, `Counter` e `Histogram` |
| Tracing | Spring/AOT e bridge Micrometer-OpenTelemetry, com spans no Jaeger | OpenTelemetry Node SDK, API manual (`getTracer`, `startActiveSpan`) e Jaeger por OTLP HTTP |
| Logs estruturados | Logging framework com encoder JSON e MDC para correlacao | JSON escrito em `process.stdout`; o logger acrescenta `trace_id`, `span_id` e `pedido_id` |
| Propagacao de contexto | OpenTelemetry/Trace Context em headers HTTP propagados pelo framework | `propagation.inject` na publicacao Redis e `propagation.extract` no consumo |

## Decisões técnicas

### Cardinalidade

O histograma HTTP usava `requisicao.path` como label `route`. Em rotas com ID, isso cria uma serie por pedido ou produto concreto, como `/produtos/42`, em vez de reutilizar o template `/produtos/:id`. A correcao usa o template da rota durante o evento `finish`; com isso, o numero de series permanece limitado pelas rotas conhecidas e nao cresce com IDs. Em producao, essa cardinalidade alta aumenta memoria e custo de indexacao do Prometheus, pode elevar o volume de amostras e causar instabilidade ou degradacao da consulta.

Nenhum identificador de pedido ou cliente foi usado como label em metricas.

### Metricas de negocio

- `pedidos_criados_total`: mede quantos pedidos foram persistidos pela API e publicados no fluxo de processamento.
- `pedidos_confirmados_total`: mede quantos pedidos o worker finalizou com status `confirmado`.
- `cobrancas_processadas_total{resultado="..."}`: mede a quantidade de tentativas de cobranca por resultado. Os valores iniciados sao `aprovada`, `recusada` e `falha`.

Os tres contadores sao inicializados na subida dos processos, incluindo as tres series de resultado da cobranca.

### Dashboard

- **Sistema com erro: respostas HTTP 5xx** responde **o sistema esta com erro?**, usando a taxa de respostas 5xx por rota.
- **Sistema lento: latencia p95 por rota** responde **o sistema esta lento?**, usando o percentil 95 do histograma HTTP.
- **Dinheiro entrando: cobrancas por resultado** responde **o dinheiro esta entrando?**, separando cobrancas aprovadas, recusadas e falhas.

O dashboard provisionado possui exatamente tres paineis em um unico arquivo JSON versionado.

## SLO e alerta

**SLI:** porcentagem de cobrancas processadas sem falha inesperada.

```promql
1 - (
  sum(rate(cobrancas_processadas_total{resultado="falha"}[3m]))
/
  sum(rate(cobrancas_processadas_total[3m]))
)
```

**SLO:** 99% das cobrancas sem falha inesperada em uma janela movel de 30 minutos. Nessa janela, o error budget implicito e 1% das cobrancas:

```text
error budget = 1 - 0.99 = 0.01 = 1%
```

**Conta do limiar:** a regra dispara quando a taxa observada de falhas passa de 1%, que e o complemento aritmetico do SLO:

```promql
(
  sum(rate(cobrancas_processadas_total{resultado="falha"}[3m]))
/
  sum(rate(cobrancas_processadas_total[3m]))
) > 0.01
```

A regra Prometheus se chama exatamente `FalhaEmCobrancas` e permanece ativa por `45s`, dentro do intervalo exigido de 30 segundos a 1 minuto. A janela de `3m` foi usada para obter uma taxa suficientemente representativa, sem ocultar imediatamente o incidente.
