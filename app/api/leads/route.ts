import { NextRequest, NextResponse } from "next/server";
import {
  and,
  count,
  countDistinct,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  or,
  sql,
  isNull,
  type SQL,
} from "drizzle-orm";

import {
  contactEvents,
  contacts,
  getDb,
  LEAD_SCORE_BANDS,
  type LeadScoreBand,
} from "@/lib/db";
import { ehLead, naoEhLead } from "@/lib/leads";
import { lerFunisDaUltimaPassada } from "@/lib/pipedrive/funis";
import { ETAPA_DE_PERDA, listarEtapas } from "@/lib/leads/etapas";
import { listarQualificacoes } from "@/lib/leads/qualificacoes";
import { lerConfiguracao } from "@/lib/leads/score";
import { errorMessage, normalizeIds } from "@/lib/utils";

export const dynamic = "force-dynamic";

/**
 * A área de Leads (docs/plano-webhooks-leads.md, seção 8).
 *
 * Rota própria, e não um filtro de /api/contacts, porque a gestão de lead é
 * separada da base de parceiros: o público das campanhas é parceiro, cliente e
 * colaborador; lead vive aqui. Manter as duas listagens separadas evita que um
 * filtro esquecido numa tela vaze lead para a outra.
 */
export async function GET(request: NextRequest) {
  try {
    const db = getDb();
    const params = request.nextUrl.searchParams;

    const busca = params.get("busca")?.trim();
    const estagio = params.get("estagio")?.trim();
    const canal = params.get("canal")?.trim();
    const faixa = params.get("faixa")?.trim();
    const qualificacao = params.get("qualificacao")?.trim();
    const funil = params.get("funil")?.trim();
    const motivo = params.get("motivo")?.trim();

    // Etapas e qualificações válidas vêm de tabela, não de constante: elas
    // espelham o Pipedrive (funil e campo "Lead qualificado") e mudam sem
    // passar por deploy.
    const [etapas, qualificacoesLista] = await Promise.all([
      listarEtapas(true),
      listarQualificacoes(true),
    ]);

    // Ser lead é a condição de base — com UMA exceção deliberada: o filtro por
    // etapa que CONVERTE. Quem chegou nela virou parceiro e saiu do funil, mas
    // "quem comprou" é uma pergunta que a gestão precisa responder — a
    // resposta vive na linha do tempo, e este filtro puxa por ela.
    const etapaFiltrada = etapas.find((e) => e.slug === estagio);
    const filtroPorConvertida = Boolean(etapaFiltrada?.convertListId);

    const condicoes: SQL[] = [];
    if (filtroPorConvertida) {
      condicoes.push(
        inArray(
          contacts.id,
          db
            .select({ id: contactEvents.contactId })
            .from(contactEvents)
            .where(
              and(
                eq(contactEvents.type, "lead_stage_changed"),
                sql`${contactEvents.payload}->>'para' = ${estagio}`
              )
            )
        )
      );
      // E continua convertido: quem chegou no ganho e depois teve o negócio
      // reaberto no CRM voltou a ser lead, e não é parceiro nem cliente.
      condicoes.push(naoEhLead());
    } else {
      condicoes.push(ehLead());
    }

    if (busca) {
      const termo = `%${busca}%`;
      const alvo = or(
        ilike(contacts.name, termo),
        ilike(contacts.email, termo),
        ilike(contacts.company, termo),
        ilike(contacts.phone, termo)
      );
      if (alvo) condicoes.push(alvo);
    }
    if (estagio && etapaFiltrada && !filtroPorConvertida) {
      condicoes.push(eq(contacts.stage, estagio));
    }
    if (
      qualificacao &&
      qualificacoesLista.some((q) => q.slug === qualificacao)
    ) {
      condicoes.push(eq(contacts.qualification, qualificacao));
    }
    if (canal) condicoes.push(eq(contacts.sourceChannel, canal));
    // "__sem__" = lead sem funil conhecido (ainda não casou com negócio no CRM).
    if (funil) condicoes.push(funil === "__sem__" ? isNull(contacts.crmFunil) : eq(contacts.crmFunil, funil));
    // Motivo da perda no CRM, para o remarketing. "__sem__" = está perdido
    // aqui e o CRM não disse por quê (perdido sem motivo preenchido lá).
    if (motivo) {
      const alvo =
        motivo === "__sem__"
          ? and(eq(contacts.stage, ETAPA_DE_PERDA), isNull(contacts.crmMotivoPerda))
          : eq(contacts.crmMotivoPerda, motivo);
      if (alvo) condicoes.push(alvo);
    }
    if (faixa && LEAD_SCORE_BANDS.includes(faixa as LeadScoreBand)) {
      condicoes.push(eq(contacts.leadScoreBand, faixa as LeadScoreBand));
    }

    const leads = await db
      .select({
        id: contacts.id,
        name: contacts.name,
        email: contacts.email,
        phone: contacts.phone,
        company: contacts.company,
        tags: contacts.tags,
        stage: contacts.stage,
        subscribed: contacts.subscribed,
        whatsappSubscribed: contacts.whatsappSubscribed,
        sourceChannel: contacts.sourceChannel,
        utmSource: contacts.utmSource,
        utmMedium: contacts.utmMedium,
        utmCampaign: contacts.utmCampaign,
        landingPage: contacts.landingPage,
        sourceDetail: contacts.sourceDetail,
        acquiredAt: contacts.acquiredAt,
        createdAt: contacts.createdAt,
        leadScore: contacts.leadScore,
        leadScoreBand: contacts.leadScoreBand,
        stageChangedAt: contacts.stageChangedAt,
        qualification: contacts.qualification,
        crmFunil: contacts.crmFunil,
        crmMotivoPerda: contacts.crmMotivoPerda,
        crmPerdidoEm: contacts.crmPerdidoEm,
      })
      .from(contacts)
      .where(and(...condicoes))
      // Mais quente primeiro: a lista existe para dizer com quem falar AGORA.
      // NULLS LAST porque lead recém-criado ainda não passou pelo worker, e ele
      // não pode encabeçar a lista só por não ter nota.
      .orderBy(
        sql`${contacts.leadScore} DESC NULLS LAST`,
        desc(contacts.acquiredAt),
        desc(contacts.createdAt)
      );

    // Contagem por estágio do funil INTEIRO, não do filtro: é o painel de "onde
    // estão meus leads", e ele encolher junto com a busca não responderia isso.
    const porEstagio = await db
      .select({ stage: contacts.stage, total: count() })
      .from(contacts)
      .where(ehLead())
      .groupBy(contacts.stage);

    // Distribuição por qualificação — "quem são os meus leads", que é a
    // pergunta que a nutrição precisa responder para escolher a trilha.
    const porQualificacao = await db
      .select({ qualificacao: contacts.qualification, total: count() })
      .from(contacts)
      .where(ehLead())
      .groupBy(contacts.qualification);

    // Canais existentes, para o filtro só oferecer o que existe de verdade.
    const canais = await db
      .select({ canal: contacts.sourceChannel, total: count() })
      .from(contacts)
      .where(ehLead())
      .groupBy(contacts.sourceChannel)
      .orderBy(desc(count()));

    // Funis do CRM: os que a sincronização acompanha (mesmo sem lead ainda)
    // e os que aparecem nos leads — o Campanhas espelha os funis do Hub.
    const [porFunil, ultimaPassada] = await Promise.all([
      db
        .select({ funil: contacts.crmFunil, total: count() })
        .from(contacts)
        .where(ehLead())
        .groupBy(contacts.crmFunil)
        .orderBy(desc(count())),
      lerFunisDaUltimaPassada(),
    ]);
    const funisDoCrm = porFunil.map((r) => ({ funil: r.funil, total: r.total }));
    for (const f of ultimaPassada?.funis ?? []) {
      if (!funisDoCrm.some((x) => x.funil === f.nome)) funisDoCrm.push({ funil: f.nome, total: 0 });
    }

    // Motivos da perda, do mais comum para o menos — é a pergunta do
    // remarketing ("por que estamos perdendo?"), e o filtro só oferece motivo
    // que existe. Mais os perdidos sem motivo no CRM, para a lacuna aparecer.
    const [porMotivo, [perdidosSemMotivo]] = await Promise.all([
      db
        .select({ motivo: contacts.crmMotivoPerda, total: count() })
        .from(contacts)
        .where(and(ehLead(), isNotNull(contacts.crmMotivoPerda)))
        .groupBy(contacts.crmMotivoPerda)
        .orderBy(desc(count())),
      db
        .select({ total: count() })
        .from(contacts)
        .where(
          and(
            ehLead(),
            eq(contacts.stage, ETAPA_DE_PERDA),
            isNull(contacts.crmMotivoPerda)
          )
        ),
    ]);

    // Distribuição por faixa — o "quantos estão quentes" do painel.
    const porFaixa = await db
      .select({ faixa: contacts.leadScoreBand, total: count() })
      .from(contacts)
      .where(ehLead())
      .groupBy(contacts.leadScoreBand);

    // Etapa que CONVERTE em parceiro esvazia na hora — quem chega vira
    // parceiro e sai do funil. A contagem "ao vivo" dela seria um zero eterno
    // mentindo que ninguém comprou; o painel mostra o ACUMULADO de quem já
    // passou por ela, contado na linha do tempo.
    const comConversao = etapas.filter((e) => e.convertListId);
    const acumulado: Record<string, number> = {};
    if (comConversao.length > 0) {
      const para = sql<string>`${contactEvents.payload}->>'para'`;
      const chegadas = await db
        .select({ para, total: countDistinct(contactEvents.contactId) })
        .from(contactEvents)
        .innerJoin(contacts, eq(contacts.id, contactEvents.contactId))
        .where(
          and(
            eq(contactEvents.type, "lead_stage_changed"),
            inArray(para, comConversao.map((e) => e.slug)),
            // O mesmo recorte do filtro: só quem continua convertido.
            naoEhLead()
          )
        )
        .groupBy(para);
      for (const r of chegadas) acumulado[r.para] = r.total;
    }

    // A barra de calor precisa saber onde fica o "quente" para desenhar a
    // escala. Vem daqui e não de uma constante: o limiar é editável em
    // /leads/pontuacao, e uma barra com escala fixa mentiria no dia seguinte.
    const config = await lerConfiguracao();

    return NextResponse.json({
      leads,
      config,
      etapas,
      qualificacoesLista,
      acumulado,
      funil: Object.fromEntries(porEstagio.map((r) => [r.stage, r.total])),
      funisDoCrm,
      motivosDePerda: porMotivo.map((r) => ({
        motivo: r.motivo as string,
        total: r.total,
      })),
      perdidosSemMotivo: perdidosSemMotivo?.total ?? 0,
      qualificacoes: Object.fromEntries(
        porQualificacao
          .filter((r) => r.qualificacao)
          .map((r) => [r.qualificacao as string, r.total])
      ),
      faixas: Object.fromEntries(
        porFaixa.filter((r) => r.faixa).map((r) => [r.faixa as string, r.total])
      ),
      canais: canais
        .filter((c) => c.canal)
        .map((c) => ({ canal: c.canal as string, total: c.total })),
    });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

/**
 * Excluir vários leads de uma vez, da listagem.
 *
 * O `isNotNull(stage)` no WHERE não é redundante com a tela: a lista só mostra
 * lead, mas o corpo da requisição é um id qualquer, e sem essa condição um id
 * de parceiro apagaria da base de campanha alguém que a área de Leads nem
 * enxerga. Quem não passou pela condição volta em `recusados` — some da conta
 * seria pior do que a recusa, porque a tela diria "5 excluídos" tendo apagado 3.
 */
export async function DELETE(request: NextRequest) {
  try {
    const db = getDb();
    const body = await request.json().catch(() => ({}));
    const ids = normalizeIds(body.ids);

    if (ids.length === 0) {
      return NextResponse.json(
        { error: "Nenhum lead selecionado." },
        { status: 400 }
      );
    }

    const excluidos = await db
      .delete(contacts)
      .where(and(inArray(contacts.id, ids), isNotNull(contacts.stage)))
      .returning({ id: contacts.id });

    return NextResponse.json({
      excluidos: excluidos.length,
      recusados: ids.length - excluidos.length,
    });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
