import client from 'prom-client';

export const registro = new client.Registry();

client.collectDefaultMetrics({ register: registro });

export const pedidosCriados = new client.Counter({
  name: 'pedidos_criados_total',
  help: 'Total de pedidos criados pela API',
  registers: [registro],
});

export const pedidosConfirmados = new client.Counter({
  name: 'pedidos_confirmados_total',
  help: 'Total de pedidos atualizados como confirmados pelo worker',
  registers: [registro],
});

export const cobrancasProcessadas = new client.Counter({
  name: 'cobrancas_processadas_total',
  help: 'Total de tentativas de cobranca processadas pelo worker',
  labelNames: ['resultado'],
  registers: [registro],
});

pedidosCriados.inc(0);
pedidosConfirmados.inc(0);
cobrancasProcessadas.inc({ resultado: 'aprovada' }, 0);
cobrancasProcessadas.inc({ resultado: 'recusada' }, 0);
cobrancasProcessadas.inc({ resultado: 'falha' }, 0);

export const TIPO_DE_CONTEUDO = registro.contentType;

export function coletar(): Promise<string> {
  return registro.metrics();
}
