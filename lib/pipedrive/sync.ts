import { and, eq, inArray, lt, ne, sql } from "drizzle-orm";

import {
  contacts,
  getDb,
  pipedriveDeals,
  type LeadQualificationRow,
  type LeadStageRow,
} from "@/lib/db";
import { listarEtapas } from "@/lib/leads/etapas";
import { listarQualificacoes } from "@/lib/leads/qualificacoes";
import {
  acertarListasPelosGanhos,
  acertoAutomaticoLigadoEm,
} from "@/lib/leads/distribuicao-db";
import { aplicarMudancaDoLead } from "@/lib/leads/mudanca";
import { aplicarTagsDePerda, tagsDePerdaLigadasEm } from "@/lib/leads/tags-de-perda-aplicar";
import { contatosPorEnderecos } from "@/lib/contatos/enderecos";
import { normalizePhone } from "@/lib/phone";
import { phoneCandidatesFromWaId } from "@/lib/whatsapp/inbound";
import { getSetting, setSetting } from "@/lib/settings";
import { clienteNrgHub } from "@/lib/nrg/client";
import {
  clientePipedrive,
  type DealDoPipedrive,
  type PipedriveApi,
} from "./client";
import {
  chavesDoCrm,
  crmAtivo,
  lerIdsDosFunis,
  NOME_DO_CRM,
  type ChavesDoCrm,
  type Crm,
  type FunisDaUltimaPassada,
} from "./funis";
import { decidirPelosNegocios, type NegocioDoLead } from "./regra";

/**
 * Reconciliação com o Pipedrive (docs/plano-webhooks-leads.md, seção
 * "Sincronização com o Pipedrive").
 *
 * O sistema tem uma porta de webhook pronta para receber qualificação e etapa
 * — e ela ficou TRÊS SEMANAS esperando um push que nunca foi configurado no
 * Make, sem nenhum erro em lugar nenhum: só um funil parado. Integração por
 * evento falha assim, em silêncio. Este job PUXA: a cada passada, lê os deals
 * dos funis que mudaram desde a última e aplica qualificação, etapa e compra.
 * Converge sozinho, faz o backfill do que já existia, e um push (Make) por
 * cima vira só uma questão de latência, não de correção.
 *
 * MAIS DE UM FUNIL desde 14/09/2026 ("White Label - Inbound" e
 * "SDR-TESTE-NRG"): os dois têm as mesmas etapas, e o funil daqui é um só.
 * Os funis acompanhados moram em app_settings POR ID — renomear um funil no
 * Pipedrive (e um nome com "TESTE" pede para ser renomeado) não pode parar a
 * sincronização em silêncio.
 *
 * Cada funil tem sua marca-d'água (`update_time` do último deal processado
 * dele) em app_settings, então a passada sobrevive a restart e não relê a base
 * inteira. A PRIMEIRA passada de um funil, sem marca, lê tudo — é o backfill.
 *
 * DESDE 15/09/2026 a etapa do lead é decidida por TODOS os negócios dele, não
 * pelo último que mudou (lib/pipedrive/regra.ts). A passada lê só o que mudou,
 * então os negócios lidos ficam num espelho local (`pipedrive_deals`), cada um
 * com o lead que casou; depois, cada lead tocado é decidido de novo pelo
 * conjunto — no máximo uma mudança por lead, e reler não mexe em ninguém.
 */

// As chaves de app_settings (funis, marcas-d'água, releitura) são POR CRM —
// ver chavesDoCrm em ./funis. Desde 23/10/2026 a mesma sincronização lê o
// NRG Hub (lib/nrg/client.ts) quando NRG_HUB_API_TOKEN está no ambiente.

/** De quanto em quanto tempo a passada relê os funis inteiros. */
const HORAS_ENTRE_RELEITURAS = 20;
/** Negócio que não apareceu na releitura: excluído ou movido de funil. */
const STATUS_FORA = "fora";

/** Páginas de 500 deals por funil a cada passada — o resto fica para a próxima. */
const PAGINAS_POR_FUNIL = 4;
/** Deals aplicados por vez: uma consulta de pessoas e duas de contatos por lote. */
const TAMANHO_DO_LOTE = 500;

export interface ResultadoDaSincronizacao {
  rodou: boolean;
  motivo?: string;
  funis?: number;
  deals?: number;
  etapasAplicadas?: number;
  qualificacoesAplicadas?: number;
  convertidos?: number;
  semContato?: number;
  recusas?: number;
  /** Parceiros e clientes levados à lista do funil que ganharam (acerto automático). */
  listasAcertadas?: number;
}

// Avisos que só fazem sentido uma vez por processo — sem isto o worker
// repetiria "sem token" a cada 10 segundos no log.
let avisouSemToken = false;
let avisouConfig: string | null = null;
let avisouTelefone = false;

/**
 * Todas as formas E.164 sob as quais os telefones da pessoa podem estar
 * cadastrados aqui: CADA número dela (e cada número de um campo com dois, "37
 * 99947-2264 / 37 3241-0000"), não só o primeiro, e cada um com e sem o nono
 * dígito — a mesma regra que casa a resposta do WhatsApp com o contato.
 *
 * Até 15/09/2026 o telefone não casava nada: a biblioteca morria sob tsx, que
 * é como o worker roda (lib/phone.ts explica e corrige). O `try` fica como rede
 * de segurança — o telefone é o segundo critério, e se a biblioteca voltar a
 * falhar a passada segue casando por e-mail, com um aviso, em vez de parar.
 */
function telefonesDaPessoa(textos: string[]): string[] {
  const formas = new Set<string>();
  try {
    for (const texto of textos) {
      for (const pedaco of texto.split(/[,;/|\r\n]+/)) {
        const e164 = normalizePhone(pedaco);
        if (!e164) continue;
        for (const forma of phoneCandidatesFromWaId(e164)) formas.add(forma);
      }
    }
  } catch {
    if (!avisouTelefone) {
      avisouTelefone = true;
      console.error(
        "[PIPEDRIVE] telefone indisponível neste runtime — casando leads só por e-mail."
      );
    }
  }
  return [...formas];
}

function normalizado(texto: string): string {
  return texto.trim().toLowerCase();
}

/** Data ISO do CRM → Date; vazia ou inválida → null (nunca "Invalid Date" no banco). */
function dataDoCrm(texto: string | null | undefined): Date | null {
  if (!texto) return null;
  const data = new Date(texto);
  return Number.isNaN(data.getTime()) ? null : data;
}

/** Mesma data, comparando o instante (null só é igual a null). */
function mesmaData(a: Date | null, b: Date | null): boolean {
  return a === null || b === null ? a === b : a.getTime() === b.getTime();
}

/** O rótulo da opção escolhida no campo de qualificação, das formas que a API manda. */
function rotuloDaOpcao(
  cru: unknown,
  opcoes: Map<string, string>
): string | null {
  if (cru === null || cru === undefined || cru === "") return null;
  if (typeof cru === "number") return opcoes.get(String(cru)) ?? null;
  if (typeof cru === "string") {
    // Id da opção (Pipedrive) ou o próprio rótulo (NRG Hub).
    return opcoes.get(cru.trim()) ?? cru.trim();
  }
  if (typeof cru === "object" && "id" in (cru as Record<string, unknown>)) {
    return opcoes.get(String((cru as { id: unknown }).id)) ?? null;
  }
  return null;
}

async function resolverFunis(
  api: PipedriveApi,
  chaves: ChavesDoCrm
): Promise<{ funis: { id: string; name: string }[]; ausentes: string[] }> {
  const pipelines = await api.pipelines();
  const ids = lerIdsDosFunis(await getSetting(chaves.funis));

  if (ids) {
    return {
      funis: ids
        .map((id) => pipelines.find((p) => p.id === id))
        .filter((p): p is { id: string; name: string } => Boolean(p)),
      ausentes: ids
        .filter((id) => !pipelines.some((p) => p.id === id))
        .map((id) => `#${id}`),
    };
  }

  // Sem ids guardados, os funis vêm por NOME do ambiente: CRM_FUNIS (vários,
  // separados por vírgula) ou o PIPEDRIVE_PIPELINE de sempre.
  const nomes = (process.env.CRM_FUNIS ?? process.env.PIPEDRIVE_PIPELINE ?? "White Label - Inbound")
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
  const funis: { id: string; name: string }[] = [];
  const ausentes: string[] = [];
  for (const nome of nomes) {
    const funil = pipelines.find((p) => normalizado(p.name) === normalizado(nome));
    if (funil) funis.push(funil);
    else ausentes.push(`"${nome}"`);
  }
  return { funis, ausentes };
}

interface Contagem {
  etapasAplicadas: number;
  qualificacoesAplicadas: number;
  convertidos: number;
  semContato: number;
  recusas: number;
}

export async function sincronizarPipedrive(args?: {
  api?: PipedriveApi;
  intervaloMin?: number;
  agora?: Date;
  /** Qual CRM (e quais chaves de app_settings). Padrão: o do ambiente. */
  crm?: Crm;
}): Promise<ResultadoDaSincronizacao> {
  const agora = args?.agora ?? new Date();
  const crm = args?.crm ?? crmAtivo();
  const chaves = chavesDoCrm(crm);
  const ROTULO = crm === "nrg" ? "[NRG-HUB]" : "[PIPEDRIVE]";

  let api = args?.api;
  if (!api) {
    if (crm === "nrg") {
      api = clienteNrgHub(process.env.NRG_HUB_API_TOKEN as string, process.env.NRG_HUB_URL || undefined);
    } else {
      const token = process.env.PIPEDRIVE_API_TOKEN;
      if (!token) {
        if (!avisouSemToken) {
          avisouSemToken = true;
          console.log(
            "[PIPEDRIVE] PIPEDRIVE_API_TOKEN (ou NRG_HUB_API_TOKEN) não definido — sincronização desligada."
          );
        }
        return { rodou: false, motivo: "sem-token" };
      }
      api = clientePipedrive(token);
    }
  }

  // Regula a si mesma, como a passagem diária do score: o worker chama a cada
  // ciclo e ela decide se já passou o intervalo.
  const intervaloMin = args?.intervaloMin ?? 5;
  const ultima = await getSetting(chaves.ultima);
  if (ultima) {
    const minutos = (agora.getTime() - new Date(ultima).getTime()) / 60_000;
    if (Number.isFinite(minutos) && minutos < intervaloMin) {
      return { rodou: false, motivo: "aguardando-intervalo" };
    }
  }

  // A passada se marca ANTES de trabalhar: uma falha no meio (API fora, token
  // errado) espera o intervalo como uma passada boa, em vez de martelar a API
  // a cada ciclo de 10 segundos do worker. As marcas-d'água dos deals são
  // outra coisa — elas só avançam no fim, então nada processado se perde.
  await setSetting(chaves.ultima, agora.toISOString());

  const nomeDoCampo =
    process.env.PIPEDRIVE_CAMPO_QUALIFICACAO ?? "Lead qualificado";

  const { funis, ausentes } = await resolverFunis(api, chaves);
  await setSetting(
    chaves.funisDaUltima,
    JSON.stringify({
      funis: funis.map((f) => ({ id: f.id, nome: f.name })),
      ausentes,
    } satisfies FunisDaUltimaPassada)
  );
  if (ausentes.length > 0) {
    // Um funil que sumiu não para os outros — mas precisa aparecer no log.
    const aviso = `funil ${ausentes.join(", ")} não encontrado no Pipedrive`;
    if (avisouConfig !== aviso) {
      avisouConfig = aviso;
      console.error(
        `${ROTULO} ${aviso} — confira ${chaves.funis} em app_settings (ou PIPEDRIVE_PIPELINE).`
      );
    }
  }
  if (funis.length === 0) {
    return { rodou: false, motivo: "funil-nao-encontrado" };
  }

  const [etapasPorFunil, campo, etapas, qualificacoes] = await Promise.all([
    Promise.all(funis.map((f) => api.stages(f.id))),
    api.campoDeDeal(nomeDoCampo),
    listarEtapas(true),
    listarQualificacoes(true),
  ]);
  // Id de etapa é único na conta inteira: um mapa só serve a todos os funis.
  const nomesDasEtapasPd = new Map(etapasPorFunil.flatMap((m) => [...m]));
  if (!campo && avisouConfig !== "sem-campo") {
    avisouConfig = "sem-campo";
    console.error(
      `${ROTULO} campo "${nomeDoCampo}" não existe no ${NOME_DO_CRM[crm]} — sincronizando só as etapas.`
    );
  }

  // Uma vez por dia a passada relê os funis inteiros: é o que tira da conta o
  // negócio excluído ou movido para um funil que não é acompanhado (a leitura
  // incremental nunca mais o vê), e o que acha o lead que chegou DEPOIS do
  // negócio dele parar de mudar.
  const ultimaReleitura = await getSetting(chaves.ultimaReleitura);
  const horasDesdeReleitura = ultimaReleitura
    ? (agora.getTime() - new Date(ultimaReleitura).getTime()) / 3_600_000
    : Number.POSITIVE_INFINITY;
  if (!(horasDesdeReleitura < HORAS_ENTRE_RELEITURAS)) {
    for (const funil of funis) {
      await setSetting(`${chaves.desde}:${funil.id}`, null);
    }
    await setSetting(chaves.ultimaReleitura, agora.toISOString());
  }

  // Cada funil a partir da sua marca-d'água.
  const lidos = new Map<string, { deal: DealDoPipedrive; funilId: string }>();
  const marcas = new Map<string, string>();
  const chegaramAoFim = new Set<string>();
  for (const funil of funis) {
    const desde =
      (await getSetting(`${chaves.desde}:${funil.id}`)) || undefined;
    // Sem marca-d'água é leitura completa. O começo fica guardado: quando ela
    // chegar ao fim — nesta passada ou numa seguinte, se o funil for grande —
    // o negócio lido antes disso e que não apareceu de novo saiu do funil.
    const chaveInicio = `${chaves.inicioDaReleitura}:${funil.id}`;
    if (!desde && !(await getSetting(chaveInicio))) {
      await setSetting(chaveInicio, agora.toISOString());
    }
    let cursor: string | undefined;
    for (let pagina = 0; pagina < PAGINAS_POR_FUNIL; pagina++) {
      const { deals, nextCursor } = await api.deals({
        pipelineId: funil.id,
        campoKey: campo?.key ?? null,
        updatedSince: desde,
        cursor,
      });
      for (const deal of deals) {
        // O mesmo negócio pode vir duas vezes (mudou de funil no meio da
        // leitura): fica a versão mais nova.
        const anterior = lidos.get(deal.id);
        if (!anterior || anterior.deal.updateTime <= deal.updateTime) {
          lidos.set(deal.id, { deal, funilId: funil.id });
        }
        // A API devolve em ordem de update_time: o último é a marca nova.
        if (deal.updateTime) marcas.set(funil.id, deal.updateTime);
      }
      if (deals.length === 0 || !nextCursor) {
        chegaramAoFim.add(funil.id);
        break;
      }
      cursor = nextCursor;
    }
  }

  const contagem: Contagem = {
    etapasAplicadas: 0,
    qualificacoesAplicadas: 0,
    convertidos: 0,
    semContato: 0,
    recusas: 0,
  };

  // 1. Guarda os negócios lidos, cada um com o lead que casou.
  const afetados = new Set<string>();
  const todos = [...lidos.values()];
  for (let i = 0; i < todos.length; i += TAMANHO_DO_LOTE) {
    await espelharLote(todos.slice(i, i + TAMANHO_DO_LOTE), {
      api,
      campo,
      nomesDasEtapasPd,
      agora,
      afetados,
      contagem,
    });
  }

  // 2. Releitura que chegou ao fim: o que não apareceu saiu do funil.
  const db = getDb();
  for (const funilId of chegaramAoFim) {
    const chaveInicio = `${chaves.inicioDaReleitura}:${funilId}`;
    const inicio = await getSetting(chaveInicio);
    if (!inicio) continue;
    const sairam = await db
      .update(pipedriveDeals)
      .set({ status: STATUS_FORA })
      .where(
        and(
          eq(pipedriveDeals.pipelineId, funilId),
          lt(pipedriveDeals.lidoEm, new Date(inicio)),
          ne(pipedriveDeals.status, STATUS_FORA)
        )
      )
      .returning({ contactId: pipedriveDeals.contactId });
    for (const saiu of sairam) {
      if (saiu.contactId) afetados.add(saiu.contactId);
    }
    await setSetting(chaveInicio, null);
  }

  // 3. Decide cada lead afetado por todos os negócios dele.
  await recalcularLeads([...afetados], {
    funis: funis.map((f) => f.id),
    nomesDosFunis: new Map(funis.map((f) => [f.id, f.name])),
    etapas,
    qualificacoes,
    contagem,
    // Tags de motivo de perda: só com o interruptor de /leads/motivos-de-perda
    // ligado (desligado por padrão — lib/leads/tags-de-perda-aplicar.ts).
    tagsDePerda: Boolean(await tagsDePerdaLigadasEm()),
  });

  for (const [funilId, marca] of marcas) {
    await setSetting(`${chaves.desde}:${funilId}`, marca);
  }

  // 4. Quem JÁ é parceiro ou cliente fica na lista do funil que ganhou. O lead
  // que ganha entra direto na lista certa (passo 3); isto cuida de quem foi
  // convertido antes de o ganho ser separado por funil, de quem ganhou em outro
  // funil depois e de quem foi parar à mão na lista de outro tipo. Só com o
  // interruptor de /leads/distribuicao ligado (desligado por padrão), e com
  // try próprio: uma falha aqui não desfaz a passada que já foi gravada.
  let listasAcertadas = 0;
  if (await acertoAutomaticoLigadoEm()) {
    try {
      const acerto = await acertarListasPelosGanhos();
      listasAcertadas = acerto.contatos;
      if (acerto.contatos > 0) {
        console.log(
          `${ROTULO} ganhos por funil: ${acerto.contatos} contato(s) acertado(s), ${acerto.entradas} entrada(s) em lista, ${acerto.saidas} saída(s), ${acerto.etapasCorrigidas} ganho(s) corrigido(s) na linha do tempo, ${acerto.percursosEncerrados} automação(ões) encerrada(s)`
        );
      }
    } catch (error) {
      console.error(
        `${ROTULO} acerto das listas pelos ganhos falhou: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  return {
    rodou: true,
    funis: funis.length,
    deals: lidos.size,
    listasAcertadas,
    ...contagem,
  };
}

/**
 * Casa os negócios de um lote com os leads (e-mail primeiro, depois telefone)
 * e grava no espelho. Junta em `afetados` o lead de cada negócio — e também o
 * lead ANTIGO, quando o negócio deixou de casar com ele.
 */
async function espelharLote(
  lote: { deal: DealDoPipedrive; funilId: string }[],
  ctx: {
    api: PipedriveApi;
    campo: { key: string; opcoes: Map<string, string> } | null;
    nomesDasEtapasPd: Map<string, string>;
    agora: Date;
    afetados: Set<string>;
    contagem: Contagem;
  }
): Promise<void> {
  const { api, campo, nomesDasEtapasPd, agora, afetados, contagem } = ctx;

  // Identidades do lote inteiro de uma vez: uma consulta por lote, não duas
  // por deal.
  const idsDePessoas = [
    ...new Set(
      lote
        .map(({ deal }) => deal.personId)
        .filter((id): id is string => id !== null)
    ),
  ];
  const pessoas = await api.pessoas(idsDePessoas);

  const emails = new Set<string>();
  const telefones = new Set<string>();
  const telefonesPorPessoa = new Map<string, string[]>();
  for (const [idDaPessoa, pessoa] of pessoas) {
    for (const e of pessoa.emails) emails.add(e.toLowerCase());
    const formas = telefonesDaPessoa(pessoa.phones);
    telefonesPorPessoa.set(idDaPessoa, formas);
    for (const forma of formas) telefones.add(forma);
  }

  // Pelos endereços do contato (todos os e-mails e telefones dele, não só o
  // principal), em lote. Traz também parceiro (`stage` nulo): o negócio casa
  // com ele e fica guardado, e a decisão é que o deixa de fora — parceiro não
  // volta a lead.
  const db = getDb();
  const [{ porEmail, porTelefone }, anteriores] = await Promise.all([
    contatosPorEnderecos(db, {
      emails: [...emails],
      phones: [...telefones],
    }),
    db
      .select({ id: pipedriveDeals.id, contactId: pipedriveDeals.contactId })
      .from(pipedriveDeals)
      .where(
        inArray(
          pipedriveDeals.id,
          lote.map(({ deal }) => deal.id)
        )
      ),
  ]);
  const contatoAnterior = new Map(anteriores.map((a) => [a.id, a.contactId]));

  const linhas = lote.map(({ deal, funilId }) => {
    const pessoa = deal.personId === null ? null : pessoas.get(deal.personId);
    const contactId = pessoa
      ? (pessoa.emails
          .map((e) => porEmail.get(e.toLowerCase()))
          .find(Boolean) ??
        (telefonesPorPessoa.get(deal.personId as string) ?? [])
          .map((forma) => porTelefone.get(forma))
          .find(Boolean) ??
        null)
      : null;
    if (!contactId) contagem.semContato++;

    if (contactId) afetados.add(contactId);
    const antes = contatoAnterior.get(deal.id);
    if (antes && antes !== contactId) afetados.add(antes);

    return {
      id: deal.id,
      pipelineId: funilId,
      stageName: nomesDasEtapasPd.get(deal.stageId) ?? null,
      status: deal.status,
      personId: deal.personId,
      contactId,
      qualificacao: campo
        ? rotuloDaOpcao(deal.qualificacaoCrua, campo.opcoes)
        : null,
      // Só negócio perdido carrega motivo: um reaberto que ainda traga o
      // motivo antigo no CRM não pode marcar o lead como perdido por isso.
      motivoPerda: deal.status === "lost" ? (deal.motivoPerda?.trim() || null) : null,
      fechadoEm: dataDoCrm(deal.fechadoEm),
      updateTime: deal.updateTime,
      lidoEm: agora,
    };
  });

  if (linhas.length === 0) return;
  await db
    .insert(pipedriveDeals)
    .values(linhas)
    .onConflictDoUpdate({
      target: pipedriveDeals.id,
      set: {
        pipelineId: sql`excluded.pipeline_id`,
        stageName: sql`excluded.stage_name`,
        status: sql`excluded.status`,
        personId: sql`excluded.person_id`,
        contactId: sql`excluded.contact_id`,
        qualificacao: sql`excluded.qualificacao`,
        motivoPerda: sql`excluded.motivo_perda`,
        fechadoEm: sql`excluded.fechado_em`,
        updateTime: sql`excluded.update_time`,
        lidoEm: sql`excluded.lido_em`,
      },
    });
}

/**
 * Decide cada lead pelos negócios dele que estão guardados (só dos funis
 * acompanhados) e aplica a mudança — no máximo uma por lead por passada.
 */
async function recalcularLeads(
  ids: string[],
  ctx: {
    funis: string[];
    /** id → nome, para gravar no lead o funil do negócio que decidiu a etapa. */
    nomesDosFunis: Map<string, string>;
    etapas: LeadStageRow[];
    qualificacoes: LeadQualificationRow[];
    contagem: Contagem;
    /** Manter a tag "perda: <motivo>" dos leads (interruptor ligado). */
    tagsDePerda?: boolean;
  }
): Promise<void> {
  const { funis, nomesDosFunis, etapas, qualificacoes, contagem } = ctx;
  const db = getDb();

  for (let i = 0; i < ids.length; i += TAMANHO_DO_LOTE) {
    const lote = ids.slice(i, i + TAMANHO_DO_LOTE);
    const [leads, negocios] = await Promise.all([
      db
        .select({
          id: contacts.id,
          stage: contacts.stage,
          qualification: contacts.qualification,
          crmFunil: contacts.crmFunil,
          crmMotivoPerda: contacts.crmMotivoPerda,
          crmPerdidoEm: contacts.crmPerdidoEm,
        })
        .from(contacts)
        .where(inArray(contacts.id, lote)),
      db
        .select({
          contactId: pipedriveDeals.contactId,
          status: pipedriveDeals.status,
          stageName: pipedriveDeals.stageName,
          qualificacao: pipedriveDeals.qualificacao,
          updateTime: pipedriveDeals.updateTime,
          pipelineId: pipedriveDeals.pipelineId,
          motivoPerda: pipedriveDeals.motivoPerda,
          fechadoEm: pipedriveDeals.fechadoEm,
        })
        .from(pipedriveDeals)
        .where(
          and(
            inArray(pipedriveDeals.contactId, lote),
            inArray(pipedriveDeals.pipelineId, funis)
          )
        ),
    ]);

    const porContato = new Map<string, NegocioDoLead[]>();
    for (const n of negocios) {
      if (!n.contactId) continue;
      const lista = porContato.get(n.contactId) ?? [];
      lista.push({
        ...n,
        funil: nomesDosFunis.get(n.pipelineId) ?? null,
        // É pelo id do funil que o ganho acha a etapa própria (regra.ts).
        funilId: n.pipelineId,
      });
      porContato.set(n.contactId, lista);
    }

    for (const lead of leads) {
      // Parceiro não é lead: a regra única de mudança recusaria de todo jeito,
      // e a decisão contaria recusas que não são problema de ninguém.
      if (lead.stage === null) continue;

      const decisao = decidirPelosNegocios(
        porContato.get(lead.id) ?? [],
        etapas,
        qualificacoes
      );
      contagem.recusas += decisao.recusas;

      // O funil é só informação na ficha: muda sem evento e sem régua.
      if (decisao.funil && decisao.funil !== lead.crmFunil) {
        await db.update(contacts).set({ crmFunil: decisao.funil }).where(eq(contacts.id, lead.id));
      }

      // O motivo da perda também: informação para o remarketing, sem evento.
      // Grava só quando muda, para a releitura não reescrever a base inteira.
      const perda = decisao.perda;
      if (
        perda &&
        (perda.motivo !== lead.crmMotivoPerda || !mesmaData(perda.em, lead.crmPerdidoEm))
      ) {
        await db
          .update(contacts)
          .set({ crmMotivoPerda: perda.motivo, crmPerdidoEm: perda.em })
          .where(eq(contacts.id, lead.id));
      }

      const aplicado = await aplicarMudancaDoLead(lead, {
        qualificacao: decisao.qualificacao?.slug ?? null,
        etapa: decisao.etapa,
        origem: "pipedrive",
      });
      if (aplicado.mudouQualificacao) contagem.qualificacoesAplicadas++;
      if (aplicado.mudouEtapa) contagem.etapasAplicadas++;
      if (aplicado.convertidoPara) contagem.convertidos++;
      if (aplicado.conversaoRecusada) contagem.recusas++;
    }

    // Depois do lote decidido: a tag segue o motivo que acabou de ser gravado
    // (entra com a perda, troca com o motivo, sai quando o lead reabre ou
    // compra). Grava só quem muda, então a releitura diária não gera evento.
    if (ctx.tagsDePerda) await aplicarTagsDePerda(lote);
  }
}
