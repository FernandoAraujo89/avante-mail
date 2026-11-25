import { NextRequest, NextResponse } from "next/server";

import {
  aplicarDistribuicao,
  conferirDistribuicao,
} from "@/lib/leads/distribuicao-db";
import { errorMessage, normalizeIds } from "@/lib/utils";

export const dynamic = "force-dynamic";

/**
 * Ganhos por funil: quem está na lista errada pelo que ganhou no CRM
 * (lib/leads/distribuicao.ts). GET só confere; POST aplica aos contatos
 * escolhidos na tela. Só o admin chega aqui (lib/perfis.ts).
 */
export async function GET() {
  try {
    return NextResponse.json(await conferirDistribuicao());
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
    return NextResponse.json({
      resultado,
      conferencia: await conferirDistribuicao(),
    });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
