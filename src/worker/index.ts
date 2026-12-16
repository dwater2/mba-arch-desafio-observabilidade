import http from 'node:http';
import {
  ROOT_CONTEXT,
  SpanStatusCode,
  context,
  defaultTextMapGetter,
  propagation,
  trace,
} from '@opentelemetry/api';
import { atualizarStatusPedido } from '../db/consultas';
import { esperarBanco, fecharPool } from '../db/pool';
import { migrar } from '../db/migracao';
import { consumirPedido, criarConexaoRedis } from '../fila/fila';
import { log } from '../telemetria/log';
import {
  TIPO_DE_CONTEUDO,
  coletar,
  pedidosConfirmados,
} from '../telemetria/metricas';
import { decidirStatusDoPedido } from './conciliacao';

const porta = Number(process.env.WORKER_PORT ?? process.env.PORT ?? 8081);
const tracer = trace.getTracer('loja-pedidos-worker');

let rodando = true;

function iniciarServidorDeSaude(): http.Server {
  const servidor = http.createServer(async (requisicao, resposta) => {
    if (requisicao.url === '/health') {
      resposta.writeHead(200, { 'content-type': 'application/json' });
      resposta.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (requisicao.url === '/metrics') {
      resposta.writeHead(200, { 'content-type': TIPO_DE_CONTEUDO });
      resposta.end(await coletar());
      return;
    }

    resposta.writeHead(404, { 'content-type': 'application/json' });
    resposta.end(JSON.stringify({ erro: 'rota nao encontrada' }));
  });

  servidor.listen(porta, () => {
    log.info('worker ouvindo na porta ' + porta);
  });

  return servidor;
}

async function processarMensagem(mensagem: Record<string, unknown>): Promise<void> {
  const pedidoId = Number(mensagem.pedido_id);
  const clienteId = String(mensagem.cliente_id);
  const valorTotal = Number(mensagem.valor_total);
  const traceContext =
    mensagem.trace_context && typeof mensagem.trace_context === 'object'
      ? (mensagem.trace_context as Record<string, string>)
      : {};
  const contextoExtraido = propagation.extract(
    ROOT_CONTEXT,
    traceContext,
    defaultTextMapGetter
  );

  await context.with(contextoExtraido, () =>
    tracer.startActiveSpan('pedido.processar', async (span) => {
      try {
        span.setAttribute('pedido_id', pedidoId);
        span.setAttribute('cliente_id', clienteId);
        span.setAttribute('valor_total', valorTotal);

        log.info('mensagem do pedido ' + pedidoId + ' recebida da fila', pedidoId);

        const status = await decidirStatusDoPedido(
          clienteId,
          valorTotal,
          pedidoId
        );
        await atualizarStatusPedido(pedidoId, status);

        span.setAttribute('pedido_status', status);
        if (status === 'confirmado') {
          pedidosConfirmados.inc();
        }

        log.info('pedido ' + pedidoId + ' ficou ' + status, pedidoId);
      } catch (erro) {
        const excecao = erro instanceof Error ? erro : new Error(String(erro));
        span.recordException(excecao);
        span.setStatus({ code: SpanStatusCode.ERROR, message: excecao.message });
        log.error('erro ao processar pedido: ' + excecao.message, pedidoId);
        throw excecao;
      } finally {
        span.end();
      }
    })
  );
}

async function iniciar(): Promise<void> {
  await esperarBanco();
  await migrar();

  const redis = criarConexaoRedis();
  const servidor = iniciarServidorDeSaude();

  const encerrar = () => {
    rodando = false;
    servidor.close(async () => {
      redis.disconnect();
      await fecharPool();
      process.exit(0);
    });
  };

  process.on('SIGINT', encerrar);
  process.on('SIGTERM', encerrar);

  log.info('worker consumindo a fila de pedidos');

  while (rodando) {
    try {
      const mensagem = await consumirPedido(redis);

      if (mensagem) {
        await processarMensagem(mensagem);
      }
    } catch (erro) {
      log.error('erro ao ler a fila: ' + (erro as Error).message);
      await new Promise((resolver) => setTimeout(resolver, 1000));
    }
  }
}

iniciar().catch((erro) => {
  log.error('worker nao conseguiu iniciar: ' + erro.message);
  process.exit(1);
});
