import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";

import { encerrarPercursosDoContato } from "@/lib/automations/engine";
import {
  automationRuns,
  contactEvents,
  contactLists,
  contacts,
  getDb,
  lists,
  pipedriveDeals,
} from "@/lib/db";
import { emLotes } from "@/lib/db/lotes";
import { ehEtapaDeGanho, listarEtapas } from "@/lib/leads/etapas";
import { lerFunisDaUltimaPassada } from "@/lib/pipedrive/funis";
import { getSetting, setSetting } from "@/lib/settings";
import {
  etapasDeGanhoConfiguradas,
  proporDistribuicao,
  temMudanca,
  type GanhoDoContato,
  type PropostaDeDistribuicao,
} from "./distribuicao";

/**
 * A conferência das listas pelos ganhos do CRM (a regra está em
 * `distribuicao.ts`): lê o espelho dos negócios, compara com as listas de cada
 * contato e diz quem precisa mudar.
 *
 * Quem aplica: alguém, na tela `/leads/distribuicao`, ou a própria
 * sincronização com o CRM, a cada passada, quando o acerto automático está
 * LIGADO (desligado por padrão: tirar gente de lista sozinho é escolha de quem
 * administra, não efeito colateral de um deploy). Ligado, o CRM manda: quem tem
 * negócio ganho num funil configurado fica na lista daquele funil, e colocá-lo
 * à mão na lista de outro tipo não dura até a passada seguinte.
 *
 * Só olha PARCEIRO/CLIENTE (`stage` nulo). Lead com negócio ganho é assunto da
 * sincronização, que o converte para a lista certa na passada seguinte.
 */

/** Contatos por consulta: bem abaixo do limite de valores do Postgres. */
const LOTE = 5_000;

/** Marca dos eventos gravados pela conferência (linha do tempo do contato). */
const ORIGEM = "ganhos-por-funil";

/** Valor: quando foi ligado (ISO); ausente = desligado. */
export const CHAVE_ACERTO_AUTOMATICO = "leads_ganhos_por_funil_automatico";

export async function acertoAutomaticoLigadoEm(): Promise<string | null> {
  return (await getSetting(CHAVE_ACERTO_AUTOMATICO)) || null;
}

export async function ligarAcertoAutomatico(agora = new Date()): Promise<void> {
  await setSetting(CHAVE_ACERTO_AUTOMATICO, agora.toISOString());
}

export async function desligarAcertoAutomatico(): Promise<void> {
  await setSetting(CHAVE_ACERTO_AUTOMATICO, null);
}

interface ListaRef {
  id: string;
  name: string;
}

export interface LinhaDaConferencia {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  company: string | null;
  /** O que ele ganhou no CRM, do mais recente para o mais antigo. */
  ganhos: { etapa: string; funil: string }[];
  /** As listas em que está hoje (as de leads ficam de fora). */
  listasHoje: ListaRef[];
  entrar: ListaRef[];
  sair: ListaRef[];
  /** A linha do tempo diz um ganho que não é o dele. */
  corrigirEtapa: { de: string; para: string } | null;
  /** Percursos de automação em andamento (param se ele sair de uma lista). */
  automacoesEmAndamento: number;
}

export interface Conferencia {
  /** Alguma etapa tem funil de ganho E lista de destino. */
  configurada: boolean;
  /** Etapa de ganho → funis → lista, do jeito que está configurado. */
  mapa: { slug: string; etapa: string; funis: string[]; lista: string }[];
  /** Parceiros e clientes com negócio ganho num funil configurado. */
  conferidos: number;
  linhas: LinhaDaConferencia[];
  /** Quantos entram e saem de cada lista gerida. */
  porLista: { id: string; name: string; entram: number; saem: number }[];
}

interface Analise {
  conferencia: Conferencia;
  /** A proposta crua de cada contato com mudança, para quem aplica. */
  propostas: Map<string, PropostaDeDistribuicao>;
}

async function analisar(ids?: string[]): Promise<Analise> {
  const db = getDb();
  const vazia: Analise = {
    conferencia: { configurada: false, mapa: [], conferidos: 0, linhas: [], porLista: [] },
    propostas: new Map(),
  };

  const todasAsEtapas = await listarEtapas(true);
  const etapas = etapasDeGanhoConfiguradas(todasAsEtapas);
  if (etapas.length === 0) return vazia;

  const [todasAsListas, funisDoCrm] = await Promise.all([
    db.select({ id: lists.id, name: lists.name, kind: lists.kind }).from(lists),
    lerFunisDaUltimaPassada(),
  ]);
  const lista = new Map(todasAsListas.map((l) => [l.id, l]));
  const nomeDoFunil = new Map((funisDoCrm?.funis ?? []).map((f) => [f.id, f.nome]));
  const ref = (id: string): ListaRef => ({
    id,
    name: lista.get(id)?.name ?? "lista removida",
  });

  const mapa = etapas.map((e) => ({
    slug: e.slug,
    etapa: e.label,
    funis: e.funis.map((f) => nomeDoFunil.get(f) ?? `#${f}`),
    lista: ref(e.listId).name,
  }));
  const rotuloDaEtapa = new Map(todasAsEtapas.map((e) => [e.slug, e.label]));

  if (ids && ids.length === 0) {
    return { ...vazia, conferencia: { ...vazia.conferencia, configurada: true, mapa } };
  }

  // 1. Os ganhos de quem já é parceiro/cliente, nos funis com etapa própria.
  const funis = [...new Set(etapas.flatMap((e) => e.funis))];
  const ganhosLidos: {
    id: string;
    name: string;
    email: string | null;
    phone: string | null;
    company: string | null;
    funilId: string;
    updateTime: string;
  }[] = [];
  for (const lote of ids ? emLotes(ids, LOTE) : [null]) {
    ganhosLidos.push(
      ...(await db
        .select({
          id: contacts.id,
          name: contacts.name,
          email: contacts.email,
          phone: contacts.phone,
          company: contacts.company,
          funilId: pipedriveDeals.pipelineId,
          updateTime: pipedriveDeals.updateTime,
        })
        .from(pipedriveDeals)
        .innerJoin(contacts, eq(contacts.id, pipedriveDeals.contactId))
        .where(
          and(
            eq(pipedriveDeals.status, "won"),
            inArray(pipedriveDeals.pipelineId, funis),
            isNull(contacts.stage),
            ...(lote ? [inArray(contacts.id, lote)] : [])
          )
        ))
    );
  }

  const pessoas = new Map<string, (typeof ganhosLidos)[number]>();
  const ganhos = new Map<string, GanhoDoContato[]>();
  for (const g of ganhosLidos) {
    pessoas.set(g.id, g);
    const doContato = ganhos.get(g.id) ?? [];
    doContato.push({ funilId: g.funilId, updateTime: g.updateTime });
    ganhos.set(g.id, doContato);
  }
  const contatos = [...pessoas.keys()];

  // 2. As listas de cada um e a etapa de ganho que a linha do tempo registra.
  const slugsDeGanho = todasAsEtapas.filter(ehEtapaDeGanho).map((e) => e.slug);
  const para = sql<string>`${contactEvents.payload}->>'para'`;
  const listasDe = new Map<string, string[]>();
  const registradas = new Map<string, Set<string>>();
  for (const lote of emLotes(contatos, LOTE)) {
    const [associacoes, chegadas] = await Promise.all([
      db
        .select({ contactId: contactLists.contactId, listId: contactLists.listId })
        .from(contactLists)
        .where(inArray(contactLists.contactId, lote)),
      slugsDeGanho.length > 0
        ? db
            .select({ contactId: contactEvents.contactId, para })
            .from(contactEvents)
            .where(
              and(
                eq(contactEvents.type, "lead_stage_changed"),
                inArray(contactEvents.contactId, lote),
                inArray(para, slugsDeGanho)
              )
            )
            .orderBy(asc(contactEvents.createdAt))
        : [],
    ]);
    for (const a of associacoes) {
      const doContato = listasDe.get(a.contactId) ?? [];
      doContato.push(a.listId);
      listasDe.set(a.contactId, doContato);
    }
    // Todas as chegadas em etapa de ganho, não só a última: a errada de
    // antes continua contando no filtro da etapa enquanto existir.
    for (const c of chegadas) {
      const doContato = registradas.get(c.contactId) ?? new Set<string>();
      doContato.add(c.para);
      registradas.set(c.contactId, doContato);
    }
  }

  // 3. A proposta de cada um.
  const propostas = new Map<string, PropostaDeDistribuicao>();
  for (const id of contatos) {
    const proposta = proporDistribuicao({
      ganhos: ganhos.get(id) ?? [],
      listasAtuais: listasDe.get(id) ?? [],
      etapas,
      etapasRegistradas: [...(registradas.get(id) ?? [])],
    });
    if (proposta && temMudanca(proposta)) propostas.set(id, proposta);
  }

  // 4. Quem sai de lista e tem automação em andamento (ela é encerrada).
  const emAndamento = new Map<string, number>();
  const saem = [...propostas].filter(([, p]) => p.sair.length > 0).map(([id]) => id);
  for (const lote of emLotes(saem, LOTE)) {
    const percursos = await db
      .select({ contactId: automationRuns.contactId })
      .from(automationRuns)
      .where(
        and(
          inArray(automationRuns.contactId, lote),
          inArray(automationRuns.status, ["running", "waiting"])
        )
      );
    for (const p of percursos) {
      emAndamento.set(p.contactId, (emAndamento.get(p.contactId) ?? 0) + 1);
    }
  }

  const etapaDoFunil = new Map(etapas.flatMap((e) => e.funis.map((f) => [f, e] as const)));
  const linhas: LinhaDaConferencia[] = [...propostas].map(([id, p]) => {
    const pessoa = pessoas.get(id)!;
    return {
      id,
      name: pessoa.name,
      email: pessoa.email,
      phone: pessoa.phone,
      company: pessoa.company,
      ganhos: [...(ganhos.get(id) ?? [])]
        .sort((a, b) => b.updateTime.localeCompare(a.updateTime))
        .map((g) => ({
          etapa: etapaDoFunil.get(g.funilId)?.label ?? "",
          funil: nomeDoFunil.get(g.funilId) ?? `#${g.funilId}`,
        })),
      listasHoje: (listasDe.get(id) ?? [])
        .filter((l) => lista.get(l)?.kind !== "leads")
        .map(ref)
        .sort((a, b) => a.name.localeCompare(b.name, "pt-BR")),
      entrar: p.entrar.map(ref),
      sair: p.sair.map(ref),
      corrigirEtapa:
        p.corrigirDe.length > 0
          ? {
              de: p.corrigirDe.map((s) => rotuloDaEtapa.get(s) ?? s).join(" e "),
              para: rotuloDaEtapa.get(p.etapa) ?? p.etapa,
            }
          : null,
      automacoesEmAndamento: emAndamento.get(id) ?? 0,
    };
  });
  linhas.sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));

  const porLista = [...new Set(etapas.map((e) => e.listId))].map((id) => ({
    ...ref(id),
    entram: linhas.filter((l) => l.entrar.some((x) => x.id === id)).length,
    saem: linhas.filter((l) => l.sair.some((x) => x.id === id)).length,
  }));

  return {
    conferencia: { configurada: true, mapa, conferidos: contatos.length, linhas, porLista },
    propostas,
  };
}

/** Quem está na lista errada pelos ganhos do CRM. Só lê. */
export async function conferirDistribuicao(): Promise<Conferencia> {
  return (await analisar()).conferencia;
}

export interface ResultadoDaDistribuicao {
  contatos: number;
  entradas: number;
  saidas: number;
  etapasCorrigidas: number;
  percursosEncerrados: number;
}

/**
 * Aplica a redistribuição aos contatos informados. A proposta é RECALCULADA
 * aqui (a tela manda só os ids): entre conferir e aplicar o CRM pode ter
 * mudado, e o que vale é o estado de agora.
 *
 * É CORREÇÃO, não entrada: os eventos de lista ficam na linha do tempo já
 * marcados como processados, então nenhuma automação de "entrou na lista"
 * dispara para quem só está sendo arrumado. E quem SAI de uma lista tem os
 * percursos em andamento encerrados: eles nasceram do público errado (o
 * cliente final que estava recebendo a trilha de parceiro).
 */
export async function aplicarDistribuicao(ids: string[]): Promise<ResultadoDaDistribuicao> {
  if (ids.length === 0) return resultadoVazio();
  return aplicar(await analisar(ids), false);
}

/**
 * O acerto automático: aplica a conferência INTEIRA, sem ninguém escolher. É o
 * que a sincronização com o CRM chama no fim de cada passada, com o
 * interruptor ligado, e o que roda na hora em que alguém liga. Não olha o
 * interruptor: quem chama decide. Sem nada a acertar, só lê.
 */
export async function acertarListasPelosGanhos(): Promise<ResultadoDaDistribuicao> {
  return aplicar(await analisar(), true);
}

function resultadoVazio(): ResultadoDaDistribuicao {
  return { contatos: 0, entradas: 0, saidas: 0, etapasCorrigidas: 0, percursosEncerrados: 0 };
}

async function aplicar(
  { conferencia, propostas }: Analise,
  automatico: boolean
): Promise<ResultadoDaDistribuicao> {
  const db = getDb();
  const resultado = resultadoVazio();
  // Na linha do tempo fica dito se foi alguém na tela ou a sincronização.
  const marca = automatico ? { origem: ORIGEM, automatico: true } : { origem: ORIGEM };
  const nomeDaLista = new Map(
    conferencia.linhas.flatMap((l) => [...l.entrar, ...l.sair].map((x) => [x.id, x.name] as const))
  );
  const agora = new Date();

  for (const [contactId, p] of propostas) {
    // Entra ANTES de sair: uma falha no meio deixa o contato nas duas listas
    // (a conferência seguinte acerta), nunca em nenhuma.
    if (p.entrar.length > 0) {
      await db
        .insert(contactLists)
        .values(p.entrar.map((listId) => ({ contactId, listId })))
        .onConflictDoNothing();
    }
    if (p.sair.length > 0) {
      await db
        .delete(contactLists)
        .where(and(eq(contactLists.contactId, contactId), inArray(contactLists.listId, p.sair)));
    }

    const eventos = [
      ...p.entrar.map((listId) => ({ type: "list_subscribed" as const, listId })),
      ...p.sair.map((listId) => ({ type: "list_unsubscribed" as const, listId })),
    ];
    if (eventos.length > 0) {
      await db.insert(contactEvents).values(
        eventos.map((e) => ({
          contactId,
          type: e.type,
          payload: { listId: e.listId, ...marca },
          processedAt: agora,
        }))
      );
    }

    for (const errada of p.corrigirDe) {
      // A chegada na etapa de ganho passa a dizer o tipo certo; o que estava
      // escrito fica em `paraAntes`. A conversão (`para` nulo) acompanha.
      await db
        .update(contactEvents)
        .set({
          payload: sql`jsonb_set(${contactEvents.payload}, '{para}', to_jsonb(${p.etapa}::text)) || jsonb_build_object('paraAntes', ${errada}::text, 'corrigidoPor', ${ORIGEM}::text)`,
        })
        .where(
          and(
            eq(contactEvents.contactId, contactId),
            eq(contactEvents.type, "lead_stage_changed"),
            sql`${contactEvents.payload}->>'para' = ${errada}`
          )
        );
      await db
        .update(contactEvents)
        .set({
          payload: sql`jsonb_set(${contactEvents.payload}, '{de}', to_jsonb(${p.etapa}::text))`,
        })
        .where(
          and(
            eq(contactEvents.contactId, contactId),
            eq(contactEvents.type, "lead_stage_changed"),
            sql`${contactEvents.payload}->>'de' = ${errada}`,
            sql`${contactEvents.payload}->>'para' is null`
          )
        );
    }
    if (p.corrigirDe.length > 0) resultado.etapasCorrigidas++;

    if (p.sair.length > 0) {
      const listas = p.sair.map((l) => `"${nomeDaLista.get(l) ?? l}"`).join(", ");
      resultado.percursosEncerrados += await encerrarPercursosDoContato(
        contactId,
        `saiu da lista ${listas} na conferência dos ganhos por funil`
      );
    }

    resultado.contatos++;
    resultado.entradas += p.entrar.length;
    resultado.saidas += p.sair.length;
  }

  return resultado;
}
