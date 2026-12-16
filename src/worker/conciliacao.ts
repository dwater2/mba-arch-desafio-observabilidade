import { processarPagamento } from './pagamento';
import { registrarFalhaLegado } from './registro-legado';
import { SpanStatusCode, context, trace } from '@opentelemetry/api';
import { cobrancasProcessadas } from '../telemetria/metricas';
import { log } from '../telemetria/log';

export type StatusDoPedido = 'confirmado' | 'recusado';

export async function decidirStatusDoPedido(
  clienteId: string,
  valorTotal: number,
  pedidoId?: number
): Promise<StatusDoPedido> {
  let recusado = false;

  try {
    const resultado = await processarPagamento(clienteId, valorTotal);
    recusado = !resultado.aprovado;
    cobrancasProcessadas.inc({
      resultado: resultado.aprovado ? 'aprovada' : 'recusada',
    });
  } catch (erro) {
    registrarFalhaLegado(erro);
    cobrancasProcessadas.inc({ resultado: 'falha' });

    const excecao = erro instanceof Error ? erro : new Error(String(erro));
    const span = trace.getSpan(context.active());
    span?.recordException(excecao);
    span?.setStatus({ code: SpanStatusCode.ERROR, message: excecao.message });
    log.error('falha ao processar pagamento: ' + excecao.message, pedidoId);
  }

  return recusado ? 'recusado' : 'confirmado';
}
