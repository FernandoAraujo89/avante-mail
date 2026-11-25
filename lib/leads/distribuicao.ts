import type { LeadStageRow } from "@/lib/db";

/**
 * Em qual lista cada contato deve estar, pelo que ele GANHOU no CRM.
 *
 * O ganho de cada funil tem a sua etapa e a sua lista (`lead_stages`:
 * `funisDeGanho` + `convertListId`): White Label vira parceiro WL, Indicador
 * vira parceiro indicador, Cliente Final vira cliente final. Daqui para a
 * frente a conversão já cai na lista certa (lib/pipedrive/regra.ts). Esta
 * regra serve a quem foi convertido ANTES, quando todo ganho ia para a lista
 * de parceiros White Label, e a quem foi parar numa lista à mão.
 *
 * Pura. O banco fica em `distribuicao-db.ts`.
 *
 * Duas escolhas de propósito:
 * - Só fala de quem tem negócio GANHO num funil com etapa e lista definidas.
 *   Contato sem ganho no CRM (parceiro antigo, importado de planilha) não é
 *   tocado: a ausência de negócio não diz que ele está na lista errada.
 * - Só tira de lista GERIDA (a de uma etapa de ganho). As outras listas do
 *   contato (Diamante, Ouro, colaboradores) não são assunto desta regra.
 */

/** Etapa de ganho pronta para distribuir: tem funis E lista de destino. */
export interface EtapaDeGanhoConfigurada {
  slug: string;
  label: string;
  listId: string;
  funis: string[];
}

export function etapasDeGanhoConfiguradas(
  etapas: LeadStageRow[]
): EtapaDeGanhoConfigurada[] {
  return etapas
    .filter((e) => e.active && e.convertListId && (e.funisDeGanho ?? []).length > 0)
    .map((e) => ({
      slug: e.slug,
      label: e.label,
      listId: e.convertListId as string,
      funis: e.funisDeGanho ?? [],
    }));
}

export interface GanhoDoContato {
  funilId: string;
  updateTime: string;
}

export interface PropostaDeDistribuicao {
  /** A etapa do ganho mais recente: o que a linha do tempo deve dizer. */
  etapa: string;
  /** Todas as etapas de ganho do contato (ele pode ser parceiro E cliente). */
  etapas: string[];
  /** Listas em que ele deve entrar. */
  entrar: string[];
  /** Listas geridas em que ele está e não deveria. */
  sair: string[];
  /** A linha do tempo registra o ganho nesta outra etapa (a corrigir). */
  corrigirDe: string | null;
}

export function temMudanca(p: PropostaDeDistribuicao): boolean {
  return p.entrar.length > 0 || p.sair.length > 0 || p.corrigirDe !== null;
}

/**
 * O que precisa mudar para o contato ficar nas listas dos funis que ganhou.
 * Null = nenhum ganho em funil configurado: nada a dizer sobre ele.
 */
export function proporDistribuicao(args: {
  ganhos: GanhoDoContato[];
  listasAtuais: string[];
  etapas: EtapaDeGanhoConfigurada[];
  /** Em qual etapa de ganho a linha do tempo diz que ele chegou, se diz. */
  etapaRegistrada?: string | null;
}): PropostaDeDistribuicao | null {
  const { listasAtuais, etapas } = args;

  // Do ganho mais recente para o mais antigo, cada um com a etapa do funil.
  const doContato: EtapaDeGanhoConfigurada[] = [];
  for (const ganho of [...args.ganhos].sort((a, b) =>
    b.updateTime.localeCompare(a.updateTime)
  )) {
    const etapa = etapas.find((e) => e.funis.includes(ganho.funilId));
    if (etapa && !doContato.includes(etapa)) doContato.push(etapa);
  }
  if (doContato.length === 0) return null;

  const alvos = [...new Set(doContato.map((e) => e.listId))];
  const geridas = new Set(etapas.map((e) => e.listId));
  const atuais = new Set(listasAtuais);

  const slugs = doContato.map((e) => e.slug);
  const registrada = args.etapaRegistrada ?? null;

  return {
    etapa: slugs[0],
    etapas: slugs,
    entrar: alvos.filter((id) => !atuais.has(id)),
    sair: [...atuais].filter((id) => geridas.has(id) && !alvos.includes(id)),
    // Só corrige a linha do tempo quando ela diz um tipo que o contato NÃO é.
    // Quem ganhou em dois funis e tem um deles registrado está certo.
    corrigirDe: registrada && !slugs.includes(registrada) ? registrada : null,
  };
}
