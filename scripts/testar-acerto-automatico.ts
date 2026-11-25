// Conferência do ACERTO AUTOMÁTICO das listas pelos ganhos do CRM, de ponta a
// ponta (lib/leads/distribuicao-db.ts e o passo 4 de lib/pipedrive/sync.ts).
//
// Roda contra o banco do .env.local (o de desenvolvimento) com uma API de CRM
// DE MENTIRA, sem token e sem rede. Cria duas listas, duas etapas de ganho
// (uma por funil) e seis contatos de teste, sincroniza com o interruptor
// desligado e ligado, confere quem mudou de lista e o que ficou na linha do
// tempo, e apaga tudo no fim (inclusive as chaves de app_settings).
//
//   npx tsx scripts/testar-acerto-automatico.ts
//
// Só roda onde NENHUMA etapa de ganho de verdade tem funil e lista: o acerto
// vale para a base inteira, e um teste não mexe em lista de gente de verdade.
//
// Não se chama migrate-* de propósito: o deploy roda todos os migrate-*.ts.

import { config } from "dotenv";
import { and, asc, eq, inArray, like, sql } from "drizzle-orm";

import {
  appSettings,
  contactEvents,
  contactLists,
  contacts,
  getDb,
  leadStages,
  lists,
  pipedriveDeals,
} from "../lib/db";
import { importarEnderecosDasColunasAntigas } from "../lib/contatos/enderecos";
import {
  acertoAutomaticoLigadoEm,
  CHAVE_ACERTO_AUTOMATICO,
  conferirDistribuicao,
  desligarAcertoAutomatico,
  ligarAcertoAutomatico,
} from "../lib/leads/distribuicao-db";
import { listarEtapas } from "../lib/leads/etapas";
import { etapasDeGanhoConfiguradas } from "../lib/leads/distribuicao";
import type { DealDoPipedrive, PessoaDoPipedrive, PipedriveApi } from "../lib/pipedrive/client";
import { sincronizarPipedrive } from "../lib/pipedrive/sync";

config({ path: ".env.local" });

let falhas = 0;
function ok(nome: string, real: unknown, esperado: unknown) {
  const bate = JSON.stringify(real) === JSON.stringify(esperado);
  if (!bate) {
    falhas++;
    console.log(`  X ${nome}: esperado ${JSON.stringify(esperado)}, veio ${JSON.stringify(real)}`);
  } else console.log(`  ok ${nome}`);
}

const MARCA = `teste-acerto-${Date.now()}`;
const email = (quem: string) => `${MARCA}-${quem}@exemplo.invalid`;

// Funis e negócios com ids que não existem em CRM nenhum.
const FUNIL_WL = "9001";
const FUNIL_CF = "9002";
const BASE_DOS_IDS = 900_000_100;
const ETAPA_WL = `${MARCA}-wl`;
const ETAPA_CF = `${MARCA}-cf`;

function ganho(id: number, personId: number, updateTime: string): DealDoPipedrive {
  return {
    id: String(BASE_DOS_IDS + id),
    personId: String(personId),
    stageId: "1",
    updateTime,
    status: "won",
    qualificacaoCrua: null,
  };
}

const DEALS: Record<string, DealDoPipedrive[]> = {
  [FUNIL_WL]: [
    ganho(1, 2, "2026-11-20T10:00:00Z"), // B: parceiro, e está na lista de parceiros
    ganho(2, 4, "2026-11-20T11:00:00Z"), // D: parceiro E cliente
  ],
  [FUNIL_CF]: [
    ganho(3, 1, "2026-11-21T10:00:00Z"), // A: cliente final parado na lista de parceiros
    ganho(4, 4, "2026-11-21T11:00:00Z"), // D
    ganho(5, 5, "2026-11-21T12:00:00Z"), // E: lead que acabou de ganhar
  ],
};

const PESSOAS = new Map<string, PessoaDoPipedrive>(
  ["a", "b", "c", "d", "e"].map((q, i) => [String(i + 1), { emails: [email(q)], phones: [] }])
);

const apiDeMentira: PipedriveApi = {
  async pipelines() {
    return [
      { id: FUNIL_WL, name: "Teste White Label" },
      { id: FUNIL_CF, name: "Teste Cliente Final" },
    ];
  },
  async stages() {
    return new Map([["1", "Pesquisa"]]);
  },
  async campoDeDeal() {
    return null;
  },
  async deals({ pipelineId, updatedSince }) {
    const todos = DEALS[pipelineId] ?? [];
    return {
      deals: updatedSince ? todos.filter((d) => d.updateTime >= updatedSince) : todos,
      nextCursor: null,
    };
  },
  async pessoas(ids) {
    return new Map(ids.filter((id) => PESSOAS.has(id)).map((id) => [id, PESSOAS.get(id)!]));
  },
};

const CHAVES_DA_PASSADA = [
  "pipedrive_funis",
  "pipedrive_sync_funis",
  "pipedrive_sync_ultima",
  `pipedrive_sync_desde:${FUNIL_WL}`,
  `pipedrive_sync_desde:${FUNIL_CF}`,
  "pipedrive_releitura_ultima",
  `pipedrive_releitura_inicio:${FUNIL_WL}`,
  `pipedrive_releitura_inicio:${FUNIL_CF}`,
  CHAVE_ACERTO_AUTOMATICO,
];

async function main() {
  const db = getDb();

  const deVerdade = etapasDeGanhoConfiguradas(await listarEtapas(true));
  if (deVerdade.length > 0) {
    console.log(
      `Este banco já tem etapa de ganho com funil e lista (${deVerdade.map((e) => e.label).join(", ")}). ` +
        "O acerto vale para a base inteira, então o teste não roda aqui."
    );
    process.exit(1);
  }

  const antes = await db.select().from(appSettings).where(inArray(appSettings.key, CHAVES_DA_PASSADA));

  try {
    await db.delete(appSettings).where(inArray(appSettings.key, CHAVES_DA_PASSADA));
    await db
      .insert(appSettings)
      .values({ key: "pipedrive_funis", value: `[${FUNIL_WL},${FUNIL_CF}]` });

    const [parceiros, clientes, outra] = await db
      .insert(lists)
      .values([
        { name: `${MARCA} parceiros` },
        { name: `${MARCA} clientes` },
        { name: `${MARCA} outra lista` },
      ])
      .returning({ id: lists.id });
    await db.insert(leadStages).values([
      {
        slug: ETAPA_WL,
        label: "Teste virou parceiro",
        position: 900,
        stopsNurturing: true,
        convertListId: parceiros.id,
        funisDeGanho: [FUNIL_WL],
      },
      {
        slug: ETAPA_CF,
        label: "Teste virou cliente",
        position: 901,
        stopsNurturing: true,
        convertListId: clientes.id,
        funisDeGanho: [FUNIL_CF],
      },
    ]);

    const criados = await db
      .insert(contacts)
      .values([
        // Cliente final que o ganho antigo jogou na lista de parceiros.
        { name: "Teste A", email: email("a"), stage: null },
        // Parceiro na lista de parceiros: já está certo.
        { name: "Teste B", email: email("b"), stage: null },
        // Parceiro antigo, sem negócio no CRM: ninguém mexe.
        { name: "Teste C", email: email("c"), stage: null },
        // Ganhou nos dois funis: fica nas duas listas.
        { name: "Teste D", email: email("d"), stage: null },
        // Lead que ganha agora: a conversão já cai na lista certa.
        { name: "Teste E", email: email("e"), stage: "qualificado" },
        // Sem negócio e fora de qualquer lista gerida.
        { name: "Teste F", email: email("f"), stage: null },
      ])
      .returning({ id: contacts.id, email: contacts.email });
    await importarEnderecosDasColunasAntigas(db);
    const id = (quem: string) => criados.find((c) => c.email === email(quem))!.id;

    await db.insert(contactLists).values([
      { contactId: id("a"), listId: parceiros.id },
      { contactId: id("a"), listId: outra.id },
      { contactId: id("b"), listId: parceiros.id },
      { contactId: id("c"), listId: parceiros.id },
      { contactId: id("d"), listId: parceiros.id },
      { contactId: id("f"), listId: outra.id },
    ]);
    // A linha do tempo de A diz que ele virou PARCEIRO (era o que todo ganho dizia).
    await db.insert(contactEvents).values([
      {
        contactId: id("a"),
        type: "lead_stage_changed",
        payload: { de: "qualificado", para: ETAPA_WL, origem: "pipedrive" },
        processedAt: new Date(),
      },
      {
        contactId: id("a"),
        type: "lead_stage_changed",
        payload: { de: ETAPA_WL, para: null, acao: "convertido em parceiro" },
        processedAt: new Date(),
      },
    ]);

    const nome = new Map([
      [parceiros.id, "parceiros"],
      [clientes.id, "clientes"],
      [outra.id, "outra"],
    ]);
    const listasDe = async (quem: string) =>
      (
        await db
          .select({ listId: contactLists.listId })
          .from(contactLists)
          .where(eq(contactLists.contactId, id(quem)))
      )
        .map((l) => nome.get(l.listId) ?? "?")
        .sort();
    const eventosDeLista = async (quem: string) =>
      (
        await db
          .select({
            type: contactEvents.type,
            payload: contactEvents.payload,
            processedAt: contactEvents.processedAt,
          })
          .from(contactEvents)
          .where(
            and(
              eq(contactEvents.contactId, id(quem)),
              inArray(contactEvents.type, ["list_subscribed", "list_unsubscribed"]),
              sql`${contactEvents.payload}->>'origem' = 'ganhos-por-funil'`
            )
          )
          .orderBy(asc(contactEvents.type))
      ).map((e) => {
        const p = e.payload as { listId: string; automatico?: boolean };
        return `${e.type}:${nome.get(p.listId)}:${p.automatico ? "automatico" : "tela"}:${e.processedAt ? "processado" : "PENDENTE"}`;
      });
    const chegadasDe = async (quem: string) =>
      (
        await db
          .select({ payload: contactEvents.payload })
          .from(contactEvents)
          .where(
            and(eq(contactEvents.contactId, id(quem)), eq(contactEvents.type, "lead_stage_changed"))
          )
          .orderBy(asc(contactEvents.createdAt))
      ).map((e) => {
        const p = e.payload as { de?: string | null; para?: string | null };
        const curto = (s?: string | null) => (s ? s.replace(`${MARCA}-`, "") : s ?? null);
        return `${curto(p.de)}>${curto(p.para)}`;
      });
    const passada = () =>
      sincronizarPipedrive({ api: apiDeMentira, intervaloMin: 0, crm: "pipedrive" });

    console.log("— interruptor desligado (o padrão): a passada só converte o lead que ganhou");
    ok("começa desligado", await acertoAutomaticoLigadoEm(), null);
    const r1 = await passada();
    ok("rodou", r1.rodou, true);
    ok("cinco negócios lidos", r1.deals, 5);
    ok("um convertido (o lead E)", r1.convertidos, 1);
    ok("nenhuma lista acertada", r1.listasAcertadas, 0);
    ok("E: entrou direto na lista de clientes", await listasDe("e"), ["clientes"]);
    ok("A: continua na lista de parceiros", await listasDe("a"), ["outra", "parceiros"]);
    const c1 = await conferirDistribuicao();
    ok(
      "a conferência aponta A e D",
      c1.linhas.map((l) => l.name),
      ["Teste A", "Teste D"]
    );

    console.log("— interruptor ligado: a passada acerta sozinha");
    await ligarAcertoAutomatico();
    const r2 = await passada();
    ok("dois contatos acertados", r2.listasAcertadas, 2);
    ok("A: saiu de parceiros, entrou em clientes, a outra lista fica", await listasDe("a"), [
      "clientes",
      "outra",
    ]);
    ok("B: parceiro continua em parceiros", await listasDe("b"), ["parceiros"]);
    ok("C: sem negócio no CRM, ninguém mexe", await listasDe("c"), ["parceiros"]);
    ok("D: ganhou nos dois funis, fica nas duas", await listasDe("d"), ["clientes", "parceiros"]);
    ok("F: fora das listas geridas, ninguém mexe", await listasDe("f"), ["outra"]);
    ok("A: eventos de lista já processados (nenhuma automação dispara)", await eventosDeLista("a"), [
      "list_subscribed:clientes:automatico:processado",
      "list_unsubscribed:parceiros:automatico:processado",
    ]);
    ok("A: a linha do tempo passa a dizer cliente", await chegadasDe("a"), [
      "qualificado>cf",
      "cf>null",
    ]);
    ok("a conferência fica vazia", (await conferirDistribuicao()).linhas.length, 0);

    console.log("— passada seguinte: nada a fazer, nenhum evento novo");
    const r3 = await passada();
    ok("nenhuma lista acertada", r3.listasAcertadas, 0);
    ok("A: os mesmos dois eventos", (await eventosDeLista("a")).length, 2);

    console.log("— com o acerto ligado o CRM manda: A volta à mão para parceiros e sai de novo");
    await db.insert(contactLists).values({ contactId: id("a"), listId: parceiros.id });
    const r4 = await passada();
    ok("um contato acertado", r4.listasAcertadas, 1);
    ok("A: só clientes e a outra", await listasDe("a"), ["clientes", "outra"]);

    console.log("— desligado de novo: a passada para de acertar");
    await desligarAcertoAutomatico();
    await db.insert(contactLists).values({ contactId: id("a"), listId: parceiros.id });
    const r5 = await passada();
    ok("nenhuma lista acertada", r5.listasAcertadas, 0);
    ok("A: fica onde foi posto", await listasDe("a"), ["clientes", "outra", "parceiros"]);
  } finally {
    await db.delete(contacts).where(like(contacts.email, `${MARCA}-%`));
    await db.delete(pipedriveDeals).where(sql`${pipedriveDeals.id} ~ '^9000001[0-9]{2}$'`);
    await db.delete(leadStages).where(like(leadStages.slug, `${MARCA}-%`));
    await db.delete(lists).where(like(lists.name, `${MARCA} %`));
    await db.delete(appSettings).where(inArray(appSettings.key, CHAVES_DA_PASSADA));
    if (antes.length > 0) await db.insert(appSettings).values(antes);
  }

  console.log(falhas === 0 ? "\nTudo certo." : `\n${falhas} falha(s).`);
  process.exit(falhas === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
