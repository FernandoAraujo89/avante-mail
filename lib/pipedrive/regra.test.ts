import { describe, expect, it } from "vitest";

import type { LeadQualificationRow, LeadStageRow } from "@/lib/db";

import { decidirPelosNegocios, type NegocioDoLead } from "./regra";

function etapa(slug: string, label: string, position: number): LeadStageRow {
  return {
    id: slug,
    slug,
    label,
    position,
    stopsNurturing: false,
    aliases: [],
    convertListId: null,
    funisDeGanho: null,
    active: true,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

const ETAPAS: LeadStageRow[] = [
  etapa("qualificado", "Lead captado", 10),
  etapa("realizar-contato", "Realizar contato", 30),
  etapa("qualificar-lead", "Qualificar lead", 40),
  etapa("apresentar-proposta-comercial", "Apresentar proposta comercial", 70),
  etapa("analisando-proposta", "Analisando proposta", 80),
  etapa("comprou", "Comprou", 100),
  etapa("perdido", "Perdido", 110),
];

const QUALIFICACOES = [
  { slug: "experiente", label: "Sim: Experiente" },
  { slug: "iniciante", label: "Sim: Iniciante" },
] as LeadQualificationRow[];

function negocio(
  status: string,
  stageName: string | null,
  updateTime: string,
  qualificacao: string | null = null
): NegocioDoLead {
  return { status, stageName, updateTime, qualificacao };
}

const decidir = (negocios: NegocioDoLead[], etapas = ETAPAS) =>
  decidirPelosNegocios(negocios, etapas, QUALIFICACOES);

describe("decidirPelosNegocios", () => {
  it("negócio aberto vence o perdido, mesmo o perdido sendo mais novo", () => {
    const d = decidir([
      negocio("open", "Realizar contato ", "2026-09-15T10:00:00Z"),
      negocio("lost", "Qualificar lead", "2026-09-15T12:00:00Z"),
    ]);
    expect(d.etapa?.slug).toBe("realizar-contato");
  });

  it("a decisão não depende da ordem em que os negócios chegam", () => {
    const a = negocio("open", "Realizar contato", "2026-09-15T10:00:00Z");
    const b = negocio("lost", "Qualificar lead", "2026-09-15T12:00:00Z");
    expect(decidir([a, b]).etapa?.slug).toBe(decidir([b, a]).etapa?.slug);
  });

  it("perdido só quando todos estão perdidos", () => {
    const d = decidir([
      negocio("lost", "Realizar contato", "2026-09-15T10:00:00Z"),
      negocio("lost", "Analisando proposta", "2026-09-15T12:00:00Z"),
    ]);
    expect(d.etapa?.slug).toBe("perdido");
  });

  it("sem a etapa Perdido cadastrada, todos perdidos não mexe", () => {
    const semPerdido = ETAPAS.filter((e) => e.slug !== "perdido");
    const d = decidir(
      [negocio("lost", "Realizar contato", "2026-09-15T10:00:00Z")],
      semPerdido
    );
    expect(d.etapa).toBeNull();
    expect(d.recusas).toBe(0);
  });

  it("ganho vence tudo, inclusive um aberto ao lado", () => {
    const d = decidir([
      negocio("open", "Analisando proposta", "2026-09-15T13:00:00Z"),
      negocio("won", "Analisando proposta", "2026-09-15T10:00:00Z"),
    ]);
    expect(d.etapa?.slug).toBe("comprou");
  });

  it("entre abertos vale o mais adiantado no funil", () => {
    const d = decidir([
      negocio("open", "Apresentar proposta comercial", "2026-09-15T10:00:00Z"),
      negocio("open", "Realizar contato", "2026-09-15T13:00:00Z"),
    ]);
    expect(d.etapa?.slug).toBe("apresentar-proposta-comercial");
  });

  it("aberto com etapa desconhecida não vira Perdido: não mexe e conta a recusa", () => {
    const d = decidir([
      negocio("open", "Follow-up 3", "2026-09-15T13:00:00Z"),
      negocio("lost", "Realizar contato", "2026-09-15T10:00:00Z"),
    ]);
    expect(d.etapa).toBeNull();
    expect(d.recusas).toBe(1);
  });

  it("excluído ou fora do funil não conta", () => {
    expect(
      decidir([
        negocio("fora", "Analisando proposta", "2026-09-15T13:00:00Z"),
        negocio("deleted", "Analisando proposta", "2026-09-15T13:00:00Z"),
      ]).etapa
    ).toBeNull();
    expect(
      decidir([
        negocio("fora", "Analisando proposta", "2026-09-15T13:00:00Z"),
        negocio("lost", "Realizar contato", "2026-09-15T10:00:00Z"),
      ]).etapa?.slug
    ).toBe("perdido");
  });

  it("qualificação vem do negócio que decidiu; se ele não tem, do mais recente que tem", () => {
    expect(
      decidir([
        negocio("open", "Realizar contato", "2026-09-15T10:00:00Z", "Sim: Iniciante"),
        negocio("lost", "Qualificar lead", "2026-09-15T12:00:00Z", "Sim: Experiente"),
      ]).qualificacao?.slug
    ).toBe("iniciante");
    expect(
      decidir([
        negocio("open", "Realizar contato", "2026-09-15T10:00:00Z"),
        negocio("lost", "Qualificar lead", "2026-09-15T12:00:00Z", "Sim: Experiente"),
      ]).qualificacao?.slug
    ).toBe("experiente");
  });

  it("sem negócio vivo, não mexe em nada", () => {
    expect(decidir([])).toEqual({ etapa: null, qualificacao: null, recusas: 0, funil: null, perda: null });
  });

  describe("motivo da perda", () => {
    const perdido = (
      updateTime: string,
      motivoPerda: string | null,
      fechadoEm: string | null = updateTime
    ): NegocioDoLead => ({
      status: "lost",
      stageName: "Qualificar lead",
      qualificacao: null,
      updateTime,
      motivoPerda,
      fechadoEm: fechadoEm ? new Date(fechadoEm) : null,
    });

    it("todos perdidos: motivo e data da perda mais recente", () => {
      const d = decidir([
        perdido("2026-10-01T10:00:00Z", "Sem perfil"),
        perdido("2026-10-05T10:00:00Z", "Preço"),
      ]);
      expect(d.etapa?.slug).toBe("perdido");
      expect(d.perda).toEqual({ motivo: "Preço", em: new Date("2026-10-05T10:00:00Z") });
    });

    it("última perda sem motivo: vale o motivo da anterior, com a data da última", () => {
      const d = decidir([
        perdido("2026-10-01T10:00:00Z", "Sem perfil"),
        perdido("2026-10-05T10:00:00Z", "  "),
      ]);
      expect(d.perda).toEqual({ motivo: "Sem perfil", em: new Date("2026-10-05T10:00:00Z") });
    });

    it("perdido sem motivo nenhum: motivo nulo, data mantida", () => {
      const d = decidir([perdido("2026-10-05T10:00:00Z", null)]);
      expect(d.perda).toEqual({ motivo: null, em: new Date("2026-10-05T10:00:00Z") });
    });

    it("com negócio aberto ao lado: limpa (o lead não está perdido)", () => {
      const d = decidir([
        perdido("2026-10-05T10:00:00Z", "Preço"),
        negocio("open", "Realizar contato", "2026-10-01T10:00:00Z"),
      ]);
      expect(d.etapa?.slug).toBe("realizar-contato");
      expect(d.perda).toEqual({ motivo: null, em: null });
    });

    it("com negócio ganho: limpa (comprou vence tudo)", () => {
      const d = decidir([
        perdido("2026-10-05T10:00:00Z", "Preço"),
        negocio("won", "Qualificar lead", "2026-10-01T10:00:00Z"),
      ]);
      expect(d.perda).toEqual({ motivo: null, em: null });
    });

    it("negócio excluído ou fora do funil não entra no motivo", () => {
      const d = decidir([
        { ...perdido("2026-10-09T10:00:00Z", "Concorrente"), status: "fora" },
        perdido("2026-10-05T10:00:00Z", "Preço"),
      ]);
      expect(d.perda?.motivo).toBe("Preço");
    });
  });

  it("devolve o funil do negócio que decidiu a etapa", () => {
    const d = decidir([
      { status: "lost", stageName: "Pesquisa", qualificacao: null, updateTime: "2026-10-02", funil: "Leads" },
      { status: "open", stageName: "Qualificar lead", qualificacao: null, updateTime: "2026-10-01", funil: "White Label - Inbound" },
    ]);
    expect(d.etapa?.slug).toBe("qualificar-lead");
    expect(d.funil).toBe("White Label - Inbound");
  });
});

describe("ganho separado por funil", () => {
  const WL = "funil-wl";
  const OUTBOUND = "funil-outbound";
  const INDICADOR = "funil-indicador";
  const CLIENTE = "funil-cliente-final";
  const SDR = "funil-sdr";

  const comFunis = (e: LeadStageRow, funis: string[]): LeadStageRow => ({
    ...e,
    funisDeGanho: funis,
  });
  const POR_FUNIL: LeadStageRow[] = [
    ...ETAPAS.filter((e) => e.slug !== "comprou"),
    comFunis(etapa("comprou", "Virou parceiro WL", 100), [WL, OUTBOUND]),
    comFunis(etapa("virou-parceiro-indicador", "Virou parceiro Indicador", 101), [INDICADOR]),
    comFunis(etapa("virou-cliente-final", "Virou cliente final", 102), [CLIENTE]),
  ];

  const ganho = (funilId: string, updateTime: string): NegocioDoLead => ({
    ...negocio("won", "Qualquer etapa", updateTime),
    funilId,
    funil: funilId,
  });

  it("cada funil leva o ganho para a etapa dele", () => {
    expect(decidir([ganho(WL, "2026-11-20T10:00:00Z")], POR_FUNIL).etapa?.slug).toBe("comprou");
    expect(decidir([ganho(OUTBOUND, "2026-11-20T10:00:00Z")], POR_FUNIL).etapa?.slug).toBe("comprou");
    expect(decidir([ganho(INDICADOR, "2026-11-20T10:00:00Z")], POR_FUNIL).etapa?.slug).toBe(
      "virou-parceiro-indicador"
    );
    expect(decidir([ganho(CLIENTE, "2026-11-20T10:00:00Z")], POR_FUNIL).etapa?.slug).toBe(
      "virou-cliente-final"
    );
  });

  it("ganho em funil sem etapa própria cai na genérica, como antes", () => {
    const d = decidir([ganho(SDR, "2026-11-20T10:00:00Z")], POR_FUNIL);
    expect(d.etapa?.slug).toBe("comprou");
  });

  it("sem nenhuma etapa com funil declarado, todo ganho é comprou", () => {
    for (const funil of [WL, INDICADOR, CLIENTE]) {
      expect(decidir([ganho(funil, "2026-11-20T10:00:00Z")]).etapa?.slug).toBe("comprou");
    }
  });

  it("ganho mais novo em funil sem etapa não apaga o tipo do outro ganho", () => {
    const d = decidir(
      [ganho(CLIENTE, "2026-11-10T10:00:00Z"), ganho(SDR, "2026-11-20T10:00:00Z")],
      POR_FUNIL
    );
    expect(d.etapa?.slug).toBe("virou-cliente-final");
    expect(d.funil).toBe(CLIENTE);
  });

  it("com ganho em dois funis com etapa, vale o mais recente", () => {
    const d = decidir(
      [ganho(INDICADOR, "2026-11-10T10:00:00Z"), ganho(WL, "2026-11-20T10:00:00Z")],
      POR_FUNIL
    );
    expect(d.etapa?.slug).toBe("comprou");
  });

  it("o ganho continua vencendo o negócio aberto, com a etapa do funil dele", () => {
    const d = decidir(
      [
        ganho(CLIENTE, "2026-11-10T10:00:00Z"),
        { ...negocio("open", "Realizar contato", "2026-11-22T10:00:00Z"), funilId: WL },
      ],
      POR_FUNIL
    );
    expect(d.etapa?.slug).toBe("virou-cliente-final");
  });
});
