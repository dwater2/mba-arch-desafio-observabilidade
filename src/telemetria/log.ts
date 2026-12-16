import { NOME_DO_SERVICO } from './servico';
import { context, trace } from '@opentelemetry/api';

type Nivel = 'info' | 'warn' | 'error';

function escrever(level: Nivel, msg: string, pedidoId?: number): void {
  const span = trace.getSpan(context.active());
  const spanContext = span?.spanContext();

  const linha = {
    timestamp: new Date().toISOString(),
    level,
    service: NOME_DO_SERVICO,
    msg,
    trace_id: spanContext?.traceId ?? '',
    span_id: spanContext?.spanId ?? '',
    ...(pedidoId !== undefined ? { pedido_id: pedidoId } : {}),
  };

  process.stdout.write(JSON.stringify(linha) + '\n');
}

export const log = {
  info(msg: string, pedidoId?: number): void {
    escrever('info', msg, pedidoId);
  },
  warn(msg: string, pedidoId?: number): void {
    escrever('warn', msg, pedidoId);
  },
  error(msg: string, pedidoId?: number): void {
    escrever('error', msg, pedidoId);
  },
};
