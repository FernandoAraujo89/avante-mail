import { NextRequest, NextResponse } from "next/server";

import {
  acertarListasPelosGanhos,
  acertoAutomaticoLigadoEm,
  aplicarDistribuicao,
  conferirDistribuicao,
  desligarAcertoAutomatico,
  ligarAcertoAutomatico,
} from "@/lib/leads/distribuicao-db";
import { errorMessage, normalizeIds } from "@/lib/utils";

export const dynamic = "force-dynamic";

/**
 * Ganhos por funil: quem está na lista errada pelo que ganhou no CRM
 * (lib/leads/distribuicao.ts). GET só confere; POST aplica aos contatos
 * escolhidos na tela; PATCH liga ou desliga o acerto automático, que a
 * sincronização com o CRM roda a cada passada. Só o admin chega aqui
 * (lib/perfis.ts).
 */
async function estado() {
  const [conferencia, automaticoDesde] = await Promise.all([
    conferirDistribuicao(),
    acertoAutomaticoLigadoEm(),
  ]);
  return { ...conferencia, automaticoDesde };
}

export async function GET() {
  try {
    return NextResponse.json(await estado());
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}));
    const ids = normalizeIds(body.ids);
    if (ids.length === 0) {
      return NextResponse.json(
        { error: "Escolha ao menos um contato para redistribuir." },
        { status: 400 }
      );
    }
    const resultado = await aplicarDistribuicao(ids);
    return NextResponse.json({ resultado, conferencia: await estado() });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

/**
 * Liga ou desliga o acerto automático. Ligar acerta na hora TODOS os que a
 * conferência aponta, e daí em diante cada passada da sincronização mantém.
 * Desligar só para de manter: ninguém volta para a lista em que estava.
 */
export async function PATCH(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}));
    if (typeof body.automatico !== "boolean") {
      return NextResponse.json(
        { error: "Informe se o acerto automático fica ligado ou desligado." },
        { status: 400 }
      );
    }
    if (!body.automatico) {
      await desligarAcertoAutomatico();
      return NextResponse.json({ resultado: null, conferencia: await estado() });
    }
    const antes = await conferirDistribuicao();
    if (!antes.configurada) {
      return NextResponse.json(
        { error: "Defina antes o funil e a lista de cada etapa de ganho, em Etapas do funil." },
        { status: 409 }
      );
    }
    // Acerta ANTES de marcar como ligado: se o acerto falhar, o interruptor
    // não fica ligado sobre uma base que ninguém viu ser acertada.
    const resultado = await acertarListasPelosGanhos();
    await ligarAcertoAutomatico();
    return NextResponse.json({ resultado, conferencia: await estado() });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
