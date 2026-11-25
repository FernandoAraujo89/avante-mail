import { NextRequest, NextResponse } from "next/server";
import { count, eq } from "drizzle-orm";

import {
  contacts,
  getDb,
  leadScoreRules,
  leadStages,
  lists,
  type LeadScoreRule,
} from "@/lib/db";
import { listarEtapas, slugDaEtapa } from "@/lib/leads/etapas";
import { recalcularTodos } from "@/lib/leads/score";
import { lerFunisDaUltimaPassada } from "@/lib/pipedrive/funis";
import { errorMessage } from "@/lib/utils";

export const dynamic = "force-dynamic";

/**
 * As etapas do funil do Pipedrive, espelhadas aqui.
 *
 * Cadastro pela tela porque o funil é do comercial: cada etapa nova lá viraria
 * um deploy nosso se a lista morasse no código, e até o deploy sair o webhook
 * do agente chegaria com uma etapa que o sistema recusa.
 *
 * Os PONTOS de cada etapa são regras de `lead_score_rules` (event_type
 * `lead_stage_changed`, condition por `para`) — esta rota as edita por
 * conveniência, como a de qualificações faz com as dela. O mecanismo é o da
 * tela de Pontuação.
 */

function regraDaEtapa(
  regras: LeadScoreRule[],
  slug: string
): LeadScoreRule | null {
  return (
    regras.find(
      (r) =>
        r.eventType === "lead_stage_changed" &&
        (r.condition as Record<string, unknown> | null)?.para === slug
    ) ?? null
  );
}

async function regrasDeEtapa(): Promise<LeadScoreRule[]> {
  return getDb()
    .select()
    .from(leadScoreRules)
    .where(eq(leadScoreRules.eventType, "lead_stage_changed"));
}

/** Pontos vindos do corpo: número inteiro, ou undefined quando não veio. */
function pontosDoCorpo(valor: unknown): number | undefined {
  if (valor === undefined || valor === null || valor === "") return undefined;
  const n = Number(valor);
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

export async function GET() {
  try {
    const db = getDb();
    const [etapas, porEtapa, regras, funis] = await Promise.all([
      listarEtapas(true),
      // Quantos leads em cada etapa — é o que impede apagar uma etapa cheia
      // sem perceber, e o que mostra se a sincronização está mesmo trazendo.
      db
        .select({ stage: contacts.stage, total: count() })
        .from(contacts)
        .groupBy(contacts.stage),
      regrasDeEtapa(),
      lerFunisDaUltimaPassada(),
    ]);

    return NextResponse.json({
      etapas,
      uso: Object.fromEntries(
        porEtapa.filter((r) => r.stage).map((r) => [r.stage as string, r.total])
      ),
      pontos: Object.fromEntries(
        etapas
          .map((e) => [e.slug, regraDaEtapa(regras, e.slug)?.points])
          .filter(([, pontos]) => pontos !== undefined)
      ),
      // Quais funis do Pipedrive alimentam esta lista. `ligada` diz se este
      // ambiente tem o token — sem ele, nada sincroniza e a tela precisa dizer.
      sincronizacao: {
        ligada: Boolean(
          process.env.NRG_HUB_API_TOKEN || process.env.PIPEDRIVE_API_TOKEN
        ),
        ...(funis ?? { funis: [], ausentes: [], quando: null }),
      },
    });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const db = getDb();
    const body = await request.json().catch(() => ({}));

    const label = typeof body.label === "string" ? body.label.trim() : "";
    if (!label) {
      return NextResponse.json(
        { error: "Dê um nome à etapa — o mesmo que ela tem no Pipedrive." },
        { status: 400 }
      );
    }

    // O slug sai do rótulo, e não de um campo separado: é ele que o webhook
    // manda, e pedir os dois seria pedir para o operador manter duas coisas em
    // sincronia. `resolverEtapa` casa pelas duas formas de qualquer jeito.
    const slug =
      typeof body.slug === "string" && body.slug.trim()
        ? slugDaEtapa(body.slug)
        : slugDaEtapa(label);
    if (!slug) {
      return NextResponse.json(
        { error: "O nome precisa ter ao menos uma letra ou número." },
        { status: 400 }
      );
    }

    const [existente] = await db
      .select({ id: leadStages.id })
      .from(leadStages)
      .where(eq(leadStages.slug, slug));
    if (existente) {
      return NextResponse.json(
        { error: `Já existe uma etapa com o identificador "${slug}".` },
        { status: 409 }
      );
    }

    const [criada] = await db
      .insert(leadStages)
      .values({
        slug,
        label,
        position: Number.isFinite(Number(body.position))
          ? Math.round(Number(body.position))
          : 0,
        stopsNurturing: body.stopsNurturing === true,
      })
      .returning();

    // Pontos junto da criação, como nas qualificações: mandar o operador a
    // outra tela para dar peso ao que acabou de criar é perder o peso no
    // caminho. Sem recálculo: etapa recém-criada não tem ninguém dentro.
    const pontos = pontosDoCorpo(body.pontos);
    if (pontos !== undefined) {
      await db.insert(leadScoreRules).values({
        eventType: "lead_stage_changed",
        condition: { para: slug },
        points: pontos,
        description: `Chegou em ${label}`,
      });
    }

    return NextResponse.json({ etapa: criada });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const db = getDb();
    const body = await request.json().catch(() => ({}));
    const id = typeof body.id === "string" ? body.id : "";
    if (!id) {
      return NextResponse.json({ error: "Etapa não informada." }, { status: 400 });
    }

    const [atual] = await db
      .select()
      .from(leadStages)
      .where(eq(leadStages.id, id));
    if (!atual) {
      return NextResponse.json(
        { error: "Etapa não encontrada." },
        { status: 404 }
      );
    }

    const patch: Record<string, unknown> = { updatedAt: new Date() };
    if (typeof body.label === "string" && body.label.trim()) {
      patch.label = body.label.trim();
    }
    if (Number.isFinite(Number(body.position))) {
      patch.position = Math.round(Number(body.position));
    }
    if (typeof body.stopsNurturing === "boolean") {
      patch.stopsNurturing = body.stopsNurturing;
    }
    if (typeof body.active === "boolean") patch.active = body.active;

    // Apelidos: outros nomes que resolvem para esta etapa — a mesma etapa com
    // outro nome em outro funil, ou o nome antigo depois de um renomear lá.
    if (Array.isArray(body.aliases)) {
      patch.aliases = [
        ...new Set(
          body.aliases
            .filter((a: unknown): a is string => typeof a === "string")
            .map((a: string) => a.trim())
            .filter(Boolean)
        ),
      ];
    }

    // Conversão automática: chegar aqui converte o lead em parceiro para a
    // lista escolhida. As validações são as MESMAS da conversão manual — uma
    // lista de leads como destino não converteria nada.
    if (body.convertListId === null || body.convertListId === "") {
      patch.convertListId = null;
    } else if (typeof body.convertListId === "string") {
      const [destino] = await db
        .select({ id: lists.id, kind: lists.kind })
        .from(lists)
        .where(eq(lists.id, body.convertListId));
      if (!destino) {
        return NextResponse.json(
          { error: "Lista de destino da conversão não encontrada." },
          { status: 400 }
        );
      }
      if (destino.kind === "leads") {
        return NextResponse.json(
          {
            error:
              "A conversão precisa apontar para uma lista de parceiros, clientes ou colaboradores — não para a própria lista de leads.",
          },
          { status: 400 }
        );
      }
      patch.convertListId = destino.id;
    }

    // Funis de ganho: negócio GANHO num destes funis do CRM cai nesta etapa
    // (em vez da genérica). Um funil pertence a UMA etapa só — em duas, a
    // escolha entre "virou parceiro" e "virou cliente final" seria um sorteio.
    if (Array.isArray(body.funisDeGanho)) {
      const funis: string[] = [
        ...new Set<string>(
          body.funisDeGanho
            .filter((f: unknown): f is string => typeof f === "string")
            .map((f: string) => f.trim())
            .filter(Boolean)
        ),
      ];
      if (funis.length > 0) {
        const outras = (await listarEtapas(true)).filter(
          (e) => e.id !== id && (e.funisDeGanho ?? []).some((f) => funis.includes(f))
        );
        if (outras.length > 0) {
          return NextResponse.json(
            {
              error: `O ganho de um funil cai em uma etapa só, e um dos funis escolhidos já está em "${outras[0].label}". Tire de lá antes.`,
            },
            { status: 409 }
          );
        }
      }
      patch.funisDeGanho = funis.length > 0 ? funis : null;
    }

    // O slug NÃO se edita: é o que o webhook do agente manda. Trocá-lo faria
    // toda entrega seguinte cair na recusa, e o sintoma ("o lead parou de
    // andar") não apontaria para cá.
    await db.update(leadStages).set(patch).where(eq(leadStages.id, id));

    // Pontos: edita (ou cria) a regra de pontuação desta etapa, e recalcula a
    // base na hora — a pontuação é derivada, e sem recalcular a tela mostraria
    // o peso novo com números velhos. O nome da regra acompanha o da etapa:
    // "Chegou em <nome antigo>" na conta aberta confundiria quem lê.
    let recalculados: number | undefined;
    const pontos = pontosDoCorpo(body.pontos);
    const regra = regraDaEtapa(await regrasDeEtapa(), atual.slug);
    const nome = (patch.label as string | undefined) ?? atual.label;

    if (pontos !== undefined && regra && regra.points !== pontos) {
      await db
        .update(leadScoreRules)
        .set({ points: pontos, updatedAt: new Date() })
        .where(eq(leadScoreRules.id, regra.id));
      recalculados = await recalcularTodos();
    } else if (pontos !== undefined && !regra) {
      await db.insert(leadScoreRules).values({
        eventType: "lead_stage_changed",
        condition: { para: atual.slug },
        points: pontos,
        description: `Chegou em ${nome}`,
      });
      recalculados = await recalcularTodos();
    }
    if (regra && patch.label && regra.description === `Chegou em ${atual.label}`) {
      await db
        .update(leadScoreRules)
        .set({ description: `Chegou em ${nome}`, updatedAt: new Date() })
        .where(eq(leadScoreRules.id, regra.id));
    }

    return NextResponse.json({
      ok: true,
      ...(recalculados !== undefined ? { recalculados } : {}),
    });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const db = getDb();
    const id = request.nextUrl.searchParams.get("id") ?? "";
    if (!id) {
      return NextResponse.json({ error: "Etapa não informada." }, { status: 400 });
    }

    const [etapa] = await db
      .select()
      .from(leadStages)
      .where(eq(leadStages.id, id));
    if (!etapa) {
      return NextResponse.json({ ok: true, jaNaoExistia: true });
    }

    // Apagar uma etapa com leads dentro deixaria contatos apontando para um
    // slug que não existe: eles sumiriam de toda contagem do funil sem erro
    // nenhum. Desativar mantém o histórico legível e tira das escolhas.
    const [{ total }] = await db
      .select({ total: count() })
      .from(contacts)
      .where(eq(contacts.stage, etapa.slug));

    if (total > 0) {
      await db
        .update(leadStages)
        .set({ active: false, updatedAt: new Date() })
        .where(eq(leadStages.id, id));
      return NextResponse.json({ ok: true, desativada: true, leads: total });
    }

    await db.delete(leadStages).where(eq(leadStages.id, id));

    // A regra de pontos vai junto: sem a etapa, ela viraria uma linha órfã na
    // tela de Pontuação. Ninguém está na etapa, então não há o que recalcular.
    const regra = regraDaEtapa(await regrasDeEtapa(), etapa.slug);
    if (regra) {
      await db.delete(leadScoreRules).where(eq(leadScoreRules.id, regra.id));
    }

    return NextResponse.json({ ok: true, apagada: true });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
