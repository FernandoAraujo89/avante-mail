import { asc, eq } from "drizzle-orm";

import { getDb, leadStages, type LeadStageRow } from "@/lib/db";
import {
  ETAPA_DE_COMPRA,
  ETAPA_DE_ENTRADA,
  ETAPA_DE_PERDA,
  slugDaEtapa,
} from "@/components/leads/estagios";

// Reexportados daqui para o servidor ter um lugar só de onde importar.
export { ETAPA_DE_COMPRA, ETAPA_DE_ENTRADA, ETAPA_DE_PERDA, slugDaEtapa };

/**
 * As etapas do funil, que espelham o Pipedrive e chegam por webhook.
 *
 * Ponto único de leitura: a tela, o webhook e o motor precisam concordar sobre
 * quais slugs existem e qual deles encerra a nutrição. Duas listas divergiriam
 * no dia em que alguém cadastrasse uma etapa e esquecesse de um dos lados.
 */

export async function listarEtapas(
  incluirInativas = false
): Promise<LeadStageRow[]> {
  const db = getDb();
  const consulta = db.select().from(leadStages);
  const linhas = await (incluirInativas
    ? consulta
    : consulta.where(eq(leadStages.active, true))
  ).orderBy(asc(leadStages.position), asc(leadStages.label));
  return linhas;
}

export async function etapaPorSlug(
  slug: string
): Promise<LeadStageRow | null> {
  const db = getDb();
  const [linha] = await db
    .select()
    .from(leadStages)
    .where(eq(leadStages.slug, slug))
    .limit(1);
  return linha ?? null;
}

/**
 * Casamento PURO, sobre uma lista já carregada — é o que a sincronização com o
 * Pipedrive usa em lote, sem uma consulta por deal.
 *
 * Três formas, nesta ordem: o slug, o rótulo por extenso, e os APELIDOS —
 * outros nomes da mesma etapa. É por eles que o "Em análise/Agendar
 * apresentação" do funil SDR-TESTE-NRG cai na etapa que o White Label -
 * Inbound chama de "Agendar apresentação parte técnica".
 */
export function casarEtapa(
  etapas: LeadStageRow[],
  valor: string
): LeadStageRow | null {
  const alvo = slugDaEtapa(valor);
  if (!alvo) return null;
  return (
    etapas.find((e) => e.slug === alvo) ??
    etapas.find((e) => slugDaEtapa(e.label) === alvo) ??
    etapas.find((e) =>
      (e.aliases ?? []).some((a) => slugDaEtapa(a) === alvo)
    ) ??
    null
  );
}

/** Um funil do CRM, como a sincronização o viu na última passada. */
export interface FunilDoCrm {
  id: string;
  nome: string;
}

/** A etapa representa um negócio GANHO: a genérica, ou uma com funis próprios. */
export function ehEtapaDeGanho(etapa: LeadStageRow): boolean {
  return etapa.slug === ETAPA_DE_COMPRA || (etapa.funisDeGanho ?? []).length > 0;
}

/**
 * A etapa PRÓPRIA do ganho num funil do CRM ("Virou cliente final" para o
 * funil Cliente Final). Null quando nenhuma etapa declara o funil: quem chama
 * cai na etapa genérica (`comprou`), que é o comportamento de antes.
 *
 * A sincronização manda o ID do funil; o webhook só tem o NOME, resolvido
 * pelos funis da última passada (`conhecidos`). Pura, como `casarEtapa`.
 */
export function etapaDoFunilDeGanho(
  etapas: LeadStageRow[],
  funil: { id?: string | null; nome?: string | null },
  conhecidos: FunilDoCrm[] = []
): LeadStageRow | null {
  const nome = funil.nome ? slugDaEtapa(funil.nome) : "";
  const id =
    funil.id?.trim() ||
    (nome ? conhecidos.find((f) => slugDaEtapa(f.nome) === nome)?.id : "") ||
    "";
  if (!id) return null;
  const candidatas = etapas.filter((e) => (e.funisDeGanho ?? []).includes(id));
  // Desativada só vale se não houver uma ativa com o mesmo funil.
  return candidatas.find((e) => e.active) ?? candidatas[0] ?? null;
}

/**
 * Os degraus do funil, na ordem: as etapas ativas, menos a de perda.
 *
 * "Perdido" é uma saída, não um degrau. Na sequência, com a posição dela no
 * fim, quem perdeu contaria como tendo chegado até "Comprou"; no começo, ela
 * viraria o primeiro degrau do funil.
 */
export function etapasDoFunil(etapas: LeadStageRow[]): LeadStageRow[] {
  return etapas.filter((e) => e.active && e.slug !== ETAPA_DE_PERDA);
}

/**
 * Quantos chegaram PELO MENOS até cada etapa — o funil que só desce.
 *
 * `alcances` traz, por contato, a posição mais funda que ele já alcançou: a
 * etapa de agora ou qualquer "chegou em" da linha do tempo. Contar só quem
 * chegou em cada etapa exata daria um funil que sobe e desce — quem o vendedor
 * arrastou de "Realizar contato" direto para a proposta não teria passado,
 * na conta, pelas etapas do meio, e a taxa de avanço passaria de 100%.
 */
export function passaramPorEtapa(
  posicoes: number[],
  alcances: number[]
): number[] {
  return posicoes.map((posicao) => alcances.filter((a) => a >= posicao).length);
}

/**
 * Acha a etapa que o webhook quis dizer: pelo slug, pelo rótulo escrito por
 * extenso ou por um apelido. Devolve null quando não existe — quem chama
 * decide o que fazer, e a escolha em `entrada.ts` é registrar a recusa sem
 * perder o resto da entrega.
 */
export async function resolverEtapa(
  valor: string
): Promise<LeadStageRow | null> {
  const etapas = await listarEtapas(true);
  return casarEtapa(etapas, valor);
}
