import { describe, expect, it } from "vitest";

import type { LeadStageRow } from "@/lib/db";

import {
  etapasDeGanhoConfiguradas,
  proporDistribuicao,
  temMudanca,
  type EtapaDeGanhoConfigurada,
} from "./distribuicao";

const WL = "funil-wl";
const OUTBOUND = "funil-outbound";
const INDICADOR = "funil-indicador";
const CLIENTE = "funil-cliente-final";

const L_WL = "lista-parceiros-wl";
const L_IND = "lista-indicadores";
const L_CF = "lista-clientes-finais";
const L_OURO = "lista-ouro";

const ETAPAS: EtapaDeGanhoConfigurada[] = [
  { slug: "comprou", label: "Virou parceiro WL", listId: L_WL, funis: [WL, OUTBOUND] },
  { slug: "virou-parceiro-indicador", label: "Virou parceiro Indicador", listId: L_IND, funis: [INDICADOR] },
  { slug: "virou-cliente-final", label: "Virou cliente final", listId: L_CF, funis: [CLIENTE] },
];

const ganho = (funilId: string, updateTime = "2026-11-20T10:00:00Z") => ({ funilId, updateTime });

describe("proporDistribuicao", () => {
  it("cliente final que foi parar na lista de parceiros WL troca de lista", () => {
    const p = proporDistribuicao({
      ganhos: [ganho(CLIENTE)],
      listasAtuais: [L_WL],
      etapas: ETAPAS,
      etapasRegistradas: ["comprou"],
    });
    expect(p).toEqual({
      etapa: "virou-cliente-final",
      etapas: ["virou-cliente-final"],
      entrar: [L_CF],
      sair: [L_WL],
      corrigirDe: ["comprou"],
    });
  });

  it("indicador na lista de parceiros WL vai para a de indicadores", () => {
    const p = proporDistribuicao({ ganhos: [ganho(INDICADOR)], listasAtuais: [L_WL], etapas: ETAPAS });
    expect(p?.entrar).toEqual([L_IND]);
    expect(p?.sair).toEqual([L_WL]);
  });

  it("parceiro WL na lista certa não muda nada (inbound ou prospecção)", () => {
    for (const funil of [WL, OUTBOUND]) {
      const p = proporDistribuicao({
        ganhos: [ganho(funil)],
        listasAtuais: [L_WL, L_OURO],
        etapas: ETAPAS,
        etapasRegistradas: ["comprou"],
      });
      expect(p && temMudanca(p)).toBe(false);
    }
  });

  it("não mexe nas listas que não são de etapa de ganho", () => {
    const p = proporDistribuicao({
      ganhos: [ganho(CLIENTE)],
      listasAtuais: [L_WL, L_OURO],
      etapas: ETAPAS,
    });
    expect(p?.sair).toEqual([L_WL]);
  });

  it("quem ganhou em dois funis fica nas duas listas", () => {
    const p = proporDistribuicao({
      ganhos: [ganho(INDICADOR, "2026-10-01T10:00:00Z"), ganho(WL, "2026-11-20T10:00:00Z")],
      listasAtuais: [L_WL],
      etapas: ETAPAS,
      etapasRegistradas: ["comprou"],
    });
    expect(p?.etapas).toEqual(["comprou", "virou-parceiro-indicador"]);
    expect(p?.entrar).toEqual([L_IND]);
    expect(p?.sair).toEqual([]);
    expect(p?.corrigirDe).toEqual([]);
  });

  it("sem ganho em funil configurado, não há proposta: o contato fica onde está", () => {
    expect(proporDistribuicao({ ganhos: [], listasAtuais: [L_WL], etapas: ETAPAS })).toBeNull();
    expect(
      proporDistribuicao({ ganhos: [ganho("funil-sdr")], listasAtuais: [L_WL], etapas: ETAPAS })
    ).toBeNull();
  });

  it("quem tem o ganho mas não está em lista nenhuma só entra", () => {
    const p = proporDistribuicao({ ganhos: [ganho(CLIENTE)], listasAtuais: [], etapas: ETAPAS });
    expect(p?.entrar).toEqual([L_CF]);
    expect(p?.sair).toEqual([]);
    expect(p?.corrigirDe).toEqual([]);
  });

  it("lista certa e linha do tempo errada: só corrige o ganho registrado", () => {
    const p = proporDistribuicao({
      ganhos: [ganho(CLIENTE)],
      listasAtuais: [L_CF],
      etapas: ETAPAS,
      etapasRegistradas: ["comprou"],
    });
    expect(p?.entrar).toEqual([]);
    expect(p?.sair).toEqual([]);
    expect(p?.corrigirDe).toEqual(["comprou"]);
    expect(p && temMudanca(p)).toBe(true);
  });

  it("convertido errado e depois certo: a chegada errada ainda é corrigida", () => {
    // O cliente final que foi para parceiros WL, voltou a lead e foi
    // reconvertido certo tem as DUAS chegadas; a de parceiro WL é a errada.
    const p = proporDistribuicao({
      ganhos: [ganho(CLIENTE)],
      listasAtuais: [L_CF],
      etapas: ETAPAS,
      etapasRegistradas: ["comprou", "virou-cliente-final", "comprou"],
    });
    expect(p?.corrigirDe).toEqual(["comprou"]);
  });

  it("chegada certa registrada: nada a corrigir", () => {
    const p = proporDistribuicao({
      ganhos: [ganho(CLIENTE)],
      listasAtuais: [L_CF],
      etapas: ETAPAS,
      etapasRegistradas: ["virou-cliente-final"],
    });
    expect(p && temMudanca(p)).toBe(false);
  });
});

describe("etapasDeGanhoConfiguradas", () => {
  const base = {
    position: 100,
    stopsNurturing: true,
    aliases: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const etapas = [
    { ...base, id: "1", slug: "comprou", label: "Virou parceiro WL", convertListId: L_WL, funisDeGanho: [WL], active: true },
    { ...base, id: "2", slug: "sem-lista", label: "Sem lista", convertListId: null, funisDeGanho: [CLIENTE], active: true },
    { ...base, id: "3", slug: "sem-funil", label: "Sem funil", convertListId: L_CF, funisDeGanho: null, active: true },
    { ...base, id: "4", slug: "desativada", label: "Desativada", convertListId: L_IND, funisDeGanho: [INDICADOR], active: false },
  ] satisfies LeadStageRow[];

  it("só entra a etapa ativa com funil e lista", () => {
    expect(etapasDeGanhoConfiguradas(etapas).map((e) => e.slug)).toEqual(["comprou"]);
  });
});
